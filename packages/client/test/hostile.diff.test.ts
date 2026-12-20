/**
 * R2A-2 / R2A-5: operations and states that are hostile but valid. The contract (spec 04 §1.2, REQ-AD66): every
 * operation the model accepts (`validateOp`, `precheck`, `limitCheck`) is applied by a Univer replica without
 * error and reads back equal to the model, and Univer shows what a Univer built from the model shows; every
 * state the server can hold (a normalised snapshot) can be loaded. Each case below either is refused by the
 * model or must pass; the cases are the reviewer's probes (p01-p04) plus random distortions of generated
 * operations. A failure names the class, so that the triage can list what still passes validation and fails
 * in Univer.
 */
import type { Book, Json, JsonObject, Op } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, extractBook, extractSheet, limitCheck, normalizeBook, precheck, sheetToRaw, validateOp } from '@univer-collab/ot';
import { genBook, genOp } from '../../testkit/src/gen';
import { headless, headlessFromData, type Headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { pick, seeded } from '../../testkit/src/rng';
import { readBook, UniverEditor } from '../src/index';

const RUNS = Number(process.env.DIFF_RUNS ?? 150);

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};

function base(): JsonObject {
    const sheet = (id: string) => ({ id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 'a', t: 1 } } }, mergeData: [{ startRow: 4, endRow: 5, startColumn: 0, endColumn: 1 }] });
    return { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1', 's2'], styles: {}, sheets: { s1: sheet('s1'), s2: sheet('s2') } };
}

const cs = (patch: Json, r = 0, c = 0): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: patch } } } as Op);
const rs = (props: Json, i = 1): Op => ({ t: 'rows.set', sheet: 's1', rows: { [i]: props } } as Op);
const cl = (props: Json, i = 1): Op => ({ t: 'cols.set', sheet: 's1', cols: { [i]: props } } as Op);
const ss = (props: Json): Op => ({ t: 'sheet.set', sheet: 's1', props } as Op);
/** A sheet insert carries a sheet in normal form (REQ-M25; `validateOp` refuses anything else): the hostile raw, normalised. */
const ins = (raw: Json, sheet = 'n1', index = 2): Op => ({ t: 'sheet.insert', sheet, index, raw: sheetToRaw(extractSheet(raw as JsonObject), sheet) } as Op);

/** Hostile raw sheets (R2A-5: p03, p04), as [class, raw]: inserted after normalisation, and put into snapshots as they are. */
const RAWS: [string, JsonObject][] = [
    ['{}', {}],
    ['name number', { name: 5 }],
    ['name empty', { name: '' }],
    ['rowCount fraction', { name: 'x', rowCount: 1.5 }],
    ['rowCount text', { name: 'x', rowCount: 'abc' }],
    ['1 x 1', { name: 'x', rowCount: 1, columnCount: 1 }],
    ['hidden 7', { name: 'x', hidden: 7 }],
    ['freeze garbage', { name: 'x', freeze: 'x' }],
    ['freeze split without start', { name: 'x', freeze: { xSplit: 3, ySplit: 2 } }],
    ['freeze not normal', { name: 'x', freeze: { xSplit: 0, ySplit: 0, startRow: 3, startColumn: 3 } }],
    ['tabColor number', { name: 'x', tabColor: 5 }],
    ['cell garbage', { name: 'x', cellData: { 0: { 0: 5, 1: 'x', 2: [1], 3: null, 4: {} } } }],
    ['cell beyond the counts', { name: 'x', rowCount: 3, columnCount: 3, cellData: { 50: { 50: { v: 1, t: 2 } } } }],
    ['negative cell keys', { name: 'x', cellData: { '-1': { '-1': { v: 1, t: 2 } } } }],
    ['non-numeric cell keys', { name: 'x', cellData: { a: { b: { v: 1, t: 2 } } } }],
    ['style id', { name: 'x', cellData: { 0: { 0: { v: 1, t: 2, s: 'abc' } } } }],
    ['cell not normal', { name: 'x', cellData: { 0: { 0: { v: 1, t: 2, zz: 1, s: { cl: 'red' } } } } }],
    ['formula with a result', { name: 'x', cellData: { 0: { 0: { f: '=1+1', v: 2, t: 2 }, 1: { si: 'q', f: '=A1', v: '#SPILL!', t: 1 } } } }],
    ['overlapping merges', { name: 'x', rowCount: 5, columnCount: 5, mergeData: [{ startRow: 0, endRow: 2, startColumn: 0, endColumn: 2 }, { startRow: 1, endRow: 3, startColumn: 1, endColumn: 3 }] }],
    ['merge beyond the sheet', { name: 'x', rowCount: 3, columnCount: 3, mergeData: [{ startRow: 0, endRow: 20, startColumn: 0, endColumn: 20 }] }],
    ['merge reversed', { name: 'x', rowCount: 5, columnCount: 5, mergeData: [{ startRow: 3, endRow: 1, startColumn: 3, endColumn: 1 }] }],
    ['duplicate merges', { name: 'x', rowCount: 5, columnCount: 5, mergeData: [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }, { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }] }],
    ['row height negative', { name: 'x', rowData: { 0: { h: -5 } } }],
    ['row height text', { name: 'x', rowData: { 0: { h: 'x' } } }],
    ['row beyond the count', { name: 'x', rowCount: 3, rowData: { 99: { h: 30 } } }],
    ['row custom empty', { name: 'x', rowData: { 0: { custom: {} } } }],
    ['row auto height', { name: 'x', rowData: { 0: { ah: 40, ia: 0 } } }],
    ['column width negative', { name: 'x', columnData: { 0: { w: -1 } } }],
    ['defaultRowHeight 0', { name: 'x', defaultRowHeight: 0 }],
    ['defaultColumnWidth negative', { name: 'x', defaultColumnWidth: -3 }],
    ['defaultRowHeight text', { name: 'x', defaultRowHeight: 'a' }],
    ['rightToLeft', { name: 'x', rightToLeft: 1 }],
    ['defaultStyle empty', { name: 'x', defaultStyle: {} }],
    ['defaultStyle id', { name: 'x', defaultStyle: 'nope' }],
    ['other id inside', { name: 'x', id: 'other' }],
    ['unreplicated fields', { name: 'x', zoomRatio: 2, status: 1, selections: ['A1'], scrollTop: 100 }],
];

/** The reviewer's poison probes (R2A-2: p01, p02; R2A-5: p03, p04), as [class, operations]. */
const CASES: [string, Op[]][] = [
    ['content: unknown key', [cs({ c: { v: 1, t: 2, zz: 5 } })]],
    ['content: only an unknown key', [cs({ c: { zz: 5 } })]],
    ['content: ref on a value', [cs({ c: { v: 1, t: 2, ref: 'A1:A3' } })]],
    ['content: f as a number', [cs({ c: { f: 5 } })]],
    ['content: p as a number', [cs({ c: { p: 5 } })]],
    ['content: p empty', [cs({ c: { p: {} } })]],
    ['content: ft/fd', [cs({ c: { f: '=1', ft: 'x', fd: 'y' } })]],
    ['content: v object', [cs({ c: { v: { a: 1 }, t: 1 } })]],
    ['content: v -0', [cs({ c: { v: -0, t: 2 } })]],
    ['content: huge number text t2', [cs({ c: { v: '12345678901234567890', t: 2 } })]],
    ['content: t 4', [cs({ c: { v: '007', t: 4 } })]],
    ['style: unknown key', [cs({ s: { zz: 1 } })]],
    ['style: bl object', [cs({ s: { bl: { a: 1 } } })]],
    ['style: fs string', [cs({ s: { fs: 'big' } })]],
    ['style: cl flat string', [cs({ s: { cl: 'red' } })]],
    ['style: bg extra key', [cs({ s: { bg: { rgb: '#f00', extra: 1 } } })]],
    ['style: bg empty', [cs({ s: { bg: {} } })]],
    ['style: $tx not an object', [cs({ s: { $tx: 5 } })]],
    ['style: $tx unknown member', [cs({ s: { $tx: { zz: 1 } } })]],
    ['style: bd.t not an object', [cs({ s: { 'bd.t': 5 } })]],
    ['style: bd.t empty', [cs({ s: { 'bd.t': {} } })]],
    ['style: bd.zz', [cs({ s: { 'bd.zz': { s: 1 } } })]],
    ['style: bd not flattened', [cs({ s: { bd: { t: { s: 1 } } } })]],
    ['style: n pattern number', [cs({ s: { n: { pattern: 5 } } })]],
    ['style: n string', [cs({ s: { n: 'x' } })]],
    ['style: pd extra key', [cs({ s: { pd: { t: 5, z: 1 } } })]],
    ['style: ff object', [cs({ s: { ff: { x: 1 } } })]],
    ['style: tr invalid', [cs({ s: { tr: { a: 'x' } } })]],
    ['custom: empty object', [cs({ x: {} })]],
    ['custom: nested null', [cs({ x: { a: [1, { b: null }] } })]],
    ['custom: number', [cs({ x: 5 })]],
    ['row: negative height', [rs({ h: -5 })]],
    ['row: height text', [rs({ h: 'x' })]],
    ['row: huge height', [rs({ h: 1e7 })]],
    ['row: hd 2', [rs({ hd: 2 })]],
    ['row: ia 5', [rs({ ia: 5 })]],
    ['row: ah', [rs({ ah: 40 })]],
    ['row: custom empty', [rs({ custom: {} })]],
    ['row: custom with null', [rs({ custom: { a: null } })]],
    ['row: style unknown key', [rs({ s: { zz: 1 } })]],
    ['row: style empty', [rs({ s: {} })]],
    ['col: negative width', [cl({ w: -1 })]],
    ['col: custom empty member', [cl({ custom: { b: {} } })]],
    ['sheet: freeze not normal', [ss({ freeze: { xSplit: 0, ySplit: 0, startRow: 3, startColumn: 3 } })]],
    ['sheet: freeze beyond the sheet', [ss({ freeze: { xSplit: 50, ySplit: 50, startRow: 50, startColumn: 50 } })]],
    ['sheet: defaultStyle empty', [ss({ defaultStyle: {} })]],
    ['sheet: defaultStyle unknown key', [ss({ defaultStyle: { zz: 1 } })]],
    ['sheet: hidden 2', [ss({ hidden: 2 })]],
    ['sheet: gridlinesColor empty', [ss({ gridlinesColor: '' })]],
    ['sheet: tabColor long', [ss({ tabColor: 'x'.repeat(1000) })]],
    ['sheet: name with control characters', [ss({ name: '\u0000‮' })]],
    ['sheet: defaultRowHeight 0', [ss({ defaultRowHeight: 0 })]],
    ['sheet: defaultRowHeight huge', [ss({ defaultRowHeight: 1e9 })]],
    ['sheet: defaultColumnWidth', [ss({ defaultColumnWidth: 40 })]],
    ['sheet: rightToLeft', [ss({ rightToLeft: 1 })]],
    ['sheet: rightToLeft 2', [ss({ rightToLeft: 2 })]],
    ['book: long name', [{ t: 'book.set', props: { name: 'x'.repeat(1024) } } as Op]],
    ['insert: id __proto__', [ins({ name: 'x' }, '__proto__')]],
    ['insert: id constructor', [ins({ name: 'x' }, 'constructor')]],
    ['insert: id toString', [ins({ name: 'x' }, 'toString')]],
    ['insert: id hasOwnProperty', [ins({ name: 'x' }, 'hasOwnProperty')]],
    ['insert: odd ids', [ins({ name: 'x' }, 'a/b'), ins({ name: 'y' }, ' ', 3), ins({ name: 'z' }, '0', 4)]],
    ...RAWS.map(([what, raw]): [string, Op[]] => [`insert: raw ${what}`, [ins(raw)]]),
    ['insert: two sheets with one name', [ins({ name: 'x' }, 'n1'), ins({ name: 'x' }, 'n2')]],
    ['insert: then the others removed', [ins({ name: 'x' }, 'n1'), { t: 'sheet.remove', sheet: 's1', index: 0 } as Op, { t: 'sheet.remove', sheet: 's2', index: 0 } as Op]],
    ['merges: overlapping in one op', [{ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 2, c1: 3 }, { r0: 1, r1: 2, c0: 3, c1: 4 }] } as Op]],
    ['merges: over an existing one', [{ t: 'merges.add', sheet: 's1', rects: [{ r0: 5, r1: 6, c0: 1, c1: 2 }] } as Op]],
    ['structure: many rows', [{ t: 'rows.insert', sheet: 's1', at: 10, n: 1_048_000 } as Op]],
    ['structure: all rows removed', [{ t: 'rows.remove', sheet: 's1', at: 0, n: 10 } as Op]],
    ['structure: move onto itself', [{ t: 'rows.move', sheet: 's1', from: 2, n: 2, to: 3 } as Op]],
];

/** Random distortions of a generated operation, in the directions of the cases above. */
const DISTORT: [string, (op: Op) => Op | undefined][] = [
    ['random: unknown content key', (op) => (op.t === 'cells.set' ? mapCells(op, (p) => (p.c ? { ...p, c: { ...(p.c as JsonObject), zz: 1 } } : p)) : undefined)],
    ['random: style key out of the vocabulary', (op) => (op.t === 'cells.set' ? mapCells(op, (p) => ({ ...p, s: { ...((p.s as JsonObject | undefined) ?? {}), zz: 1 } })) : undefined)],
    ['random: style value of the wrong type', (op) => (op.t === 'cells.set' ? mapCells(op, (p) => ({ ...p, s: { bl: 'yes' } })) : undefined)],
    ['random: empty custom', (op) => (op.t === 'cells.set' ? mapCells(op, (p) => ({ ...p, x: {} })) : undefined)],
    ['random: row height out of range', (op) => (op.t === 'rows.set' ? { ...op, rows: Object.fromEntries(Object.keys(op.rows).map((k) => [k, { h: -1 }])) } : undefined)],
    ['random: column custom with null', (op) => (op.t === 'cols.set' ? { ...op, cols: Object.fromEntries(Object.keys(op.cols).map((k) => [k, { custom: { a: null } }])) } : undefined)],
    ['random: freeze not normal', (op) => (op.t === 'sheet.set' ? { ...op, props: { freeze: { xSplit: 0, ySplit: 2, startRow: 5, startColumn: 4 } } } : undefined)],
    ['random: inserted sheet not normal', (op) => (op.t === 'sheet.insert' ? { ...op, raw: { ...op.raw, rowData: { 0: { h: -3, custom: {} } }, freeze: { xSplit: 0, ySplit: 0, startRow: 2, startColumn: 2 } } } : undefined)],
    ['random: inserted hostile sheet, normalised', (op) => {
        if (op.t !== 'sheet.insert') return undefined;
        const hostile = RAWS[(op.index * 7 + op.sheet.length) % RAWS.length]![1];
        return { ...op, raw: sheetToRaw(extractSheet({ ...hostile, name: (op.raw as JsonObject).name ?? 'x' }), op.sheet) };
    }],
    ['random: row height at the limit', (op) => (op.t === 'rows.set' ? { ...op, rows: Object.fromEntries(Object.keys(op.rows).map((k) => [k, { h: 1e6, hd: 1 }])) } : undefined)],
];

function mapCells(op: Extract<Op, { t: 'cells.set' }>, f: (p: JsonObject) => JsonObject): Op {
    const cells: Record<string, Record<string, JsonObject>> = {};
    for (const r of Object.keys(op.cells)) for (const c of Object.keys(op.cells[r]!)) (cells[r] ??= {})[c] = f(op.cells[r]![c] as unknown as JsonObject);
    return { ...op, cells } as Op;
}

/** Null when the model refuses `ops` on `book`; otherwise the state after them. */
function accepted(book: Book, ops: readonly Op[]): Book | null {
    const m = cloneBook(book);
    for (const op of ops) {
        if (validateOp(op) ?? precheck(m, op) ?? limitCheck(m, op)) return null;
        applyOp(m, op);
    }
    return m;
}

const REFUSED = 'refused by the model';

/**
 * Apply accepted operations on a replica, then load the resulting state into a second one: the failure, if any,
 * or REFUSED when the model turns the operations down (then Univer never sees them).
 */
function tryOps(data: JsonObject, ops: readonly Op[], formula: boolean): string | undefined {
    const h = headlessFromData(data, { formula });
    open.push(h);
    const editor = new UniverEditor(h);
    const want = accepted(editor.model, ops);
    if (!want) {
        editor.dispose();
        return REFUSED;
    }
    try {
        editor.apply(ops);
    } catch (e) {
        return `apply threw ${(e as { code?: string }).code ?? ''}: ${(e as Error).message.slice(0, 200)}`;
    }
    if (state(readBook(h)) !== state(want)) return 'apply: Univer reads back other than the model';
    if (state(editor.model) !== state(want)) return 'apply: the editor model is not the accepted state';
    const fresh = headless(want, { formula });
    open.push(fresh);
    const shown = viewDiff(viewOf(h), viewOf(fresh));
    if (shown.length) return `apply: shows other than a Univer built from the model: ${shown.join('; ').slice(0, 300)}`;
    if (editor.flush().length) return 'apply: an echo of the remote operations';
    const other = headlessFromData(data, { formula });
    open.push(other);
    const loader = new UniverEditor(other);
    try {
        loader.load(want);
    } catch (e) {
        return `load threw: ${(e as Error).message.slice(0, 200)}`;
    }
    if (state(readBook(other)) !== state(want)) return 'load: Univer reads back other than the state';
    editor.dispose();
    loader.dispose();
    for (const x of open.splice(0)) x.dispose();
    return undefined;
}

describe('R2A-2 / R2A-5: what the model accepts, Univer applies and loads exactly', () => {
    for (const formula of [false, true]) {
        it(`the reviewer's poison cases (${formula ? 'with' : 'without'} the formula plugin)`, () => {
            const failures: string[] = [];
            const passed: string[] = [];
            for (const [what, ops] of CASES) {
                const why = tryOps(base(), ops, formula);
                if (why === undefined) passed.push(what);
                else if (why !== REFUSED) failures.push(`${what}: ${why}`);
            }
            expect(failures).toEqual([]);
            // every normalised hostile sheet is a valid insert, and so are the cases the model keeps (not vacuous)
            for (const [what] of RAWS) expect(passed).toContain(`insert: raw ${what}`);
            expect(passed.length).toBeGreaterThanOrEqual(RAWS.length + 20);
        });
    }

    it(`random distortions of generated operations (${RUNS} workbooks)`, () => {
        const failures = new Map<string, string>();
        const passed = new Set<string>();
        for (let i = 0; i < RUNS; i++) {
            const rng = seeded(80000 + i);
            const book = genBook(rng);
            book.opaque.clear();
            const data = JSON.parse(JSON.stringify(headlessData(book))) as JsonObject;
            for (let k = 0; k < 4; k++) {
                const op = genOp(rng, book, { weights: { opaque: 0, exclusive: 0 } });
                if (!op) continue;
                const [what, distort] = pick(rng, DISTORT);
                const bad = distort(op);
                if (!bad || failures.has(what)) continue;
                const why = tryOps(data, [bad], i % 4 === 3);
                if (why === undefined) passed.add(what);
                else if (why !== REFUSED) failures.set(what, `seed ${80000 + i}: ${why} ${JSON.stringify(bad).slice(0, 200)}`);
            }
        }
        expect([...failures].map(([k, v]) => `${k}: ${v}`)).toEqual([]);
        // the distortions the model keeps did reach Univer
        for (const what of ['random: empty custom', 'random: inserted hostile sheet, normalised']) expect(passed).toContain(what);
    });

    it(`states the server can hold: normalised hostile snapshots load and show as built (${Math.ceil(RUNS / 3)} snapshots)`, () => {
        const failures: string[] = [];
        for (let i = 0; i < Math.ceil(RUNS / 3); i++) {
            const rng = seeded(85000 + i);
            const raw = base();
            const sheets = raw.sheets as Record<string, JsonObject>;
            let unnamed = false;
            for (const [, hostile] of RAWS) {
                if (rng.int(0, 3) !== 0) continue;
                const id = `h${Object.keys(sheets).length}`;
                // one sheet without a usable name at most: two would share the default name (see the next test)
                const named = hostile.name === 'x';
                if (!named && unnamed) continue;
                unnamed ||= !named;
                sheets[id] = named ? { ...hostile, id, name: `H${id}` } : { ...hostile, id };
                (raw.sheetOrder as string[]).push(id);
            }
            // what the server holds for such a snapshot (07: the initial state is normalised)
            const target = normalizeBook(extractBook(raw));
            target.opaque.clear();
            const h = headlessFromData(base(), { formula: i % 2 === 1 });
            open.push(h);
            const editor = new UniverEditor(h);
            try {
                editor.load(target);
                if (state(readBook(h)) !== state(target)) failures.push(`seed ${85000 + i}: load reads back other than the state`);
                const fresh = headless(target, { formula: i % 2 === 1 });
                open.push(fresh);
                const shown = viewDiff(viewOf(h), viewOf(fresh));
                if (shown.length) failures.push(`seed ${85000 + i}: loaded workbook shows other than one built from the state: ${shown.join('; ').slice(0, 300)}`);
                if (editor.flush().length) failures.push(`seed ${85000 + i}: loading looked like a local edit`);
            } catch (e) {
                failures.push(`seed ${85000 + i}: load threw ${(e as Error).message.slice(0, 200)}`);
            }
            editor.dispose();
            for (const x of open.splice(0)) x.dispose();
        }
        expect(failures).toEqual([]);
    });

    /**
     * States the model's normal form keeps (an initial snapshot can have them; no operation reaches them) that
     * Univer will not create as they are. The adapters must not change them (REQ-AD65): a replica loads them
     * exactly and does not "repair" them into local edits. What Univer cannot hold at all is listed, pinned here
     * so that a change is noticed: it is a gap of the model's normal form (R2A-5, triage).
     */
    describe('states the model keeps that Univer does not create', () => {
        const sheet = (id: string, extra: JsonObject = {}): JsonObject => ({ id, name: id.toUpperCase(), rowCount: 4, columnCount: 3, ...extra });
        const book = (sheets: JsonObject[]): JsonObject => ({ ...base(), sheetOrder: sheets.map((s) => s.id as string), sheets: Object.fromEntries(sheets.map((s) => [s.id as string, s])) });
        const loadInto = (raw: JsonObject): { target: Book; h: Headless; editor: UniverEditor } => {
            const target = normalizeBook(extractBook(raw));
            const h = headlessFromData(base());
            open.push(h);
            const editor = new UniverEditor(h);
            editor.load(target);
            return { target, h, editor };
        };

        // Since the model's names are unique without regard to case (02 INV-M4, R3T-6), a snapshot with such names is
        // no longer one of these states: the model names its sheets as Univer does when it creates the workbook.
        for (const [what, raw] of [
            ['two sheets with one name', book([sheet('s1', { name: 'x' }), sheet('s2', { name: 'x' })])],
            ['two names that differ in case only', book([sheet('s1', { name: 'Data' }), sheet('s2', { name: 'data' })])],
        ] as const) {
            it(`${what} in a snapshot: named as Univer names them (INV-M4), loaded exactly, and not sent back as a repair`, () => {
                const { target, h, editor } = loadInto(raw);
                const names = target.order.map((id) => String(target.sheets.get(id)!.props.name).toLowerCase());
                expect(new Set(names).size).toBe(names.length);
                expect(state(readBook(h))).toBe(state(target));
                expect(editor.flush()).toEqual([]);
                // a local rename still works next to them
                h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: h.unitId, subUnitId: 's2', name: 'y' });
                expect(editor.flush()).toEqual([{ t: 'sheet.set', sheet: 's2', props: { name: 'y' } }]);
                // Univer, creating a workbook from the snapshot or from the state, shows the model's names
                const fromRaw = headlessFromData(raw);
                const fresh = headless(target);
                open.push(fromRaw, fresh);
                expect(state(readBook(fromRaw))).toBe(state(target));
                expect(state(readBook(fresh))).toBe(state(target));
            });
        }

        it('a remote rename or insertion onto a name another sheet has in other case, if the model accepts it, is applied and loaded exactly', () => {
            // the model's name check is exact while Univer's is not (ASM-AD22): such a state is reachable through
            // operations today (LIM-AD11). Should the model refuse it, Univer never sees it, which passes as well.
            const raw = book([sheet('s1', { name: 'Data' }), sheet('s2', { name: 'Other' })]);
            for (const ops of [[{ t: 'sheet.set', sheet: 's2', props: { name: 'DATA' } } as Op], [ins({ name: 'data' }, 'n1')]]) {
                const { target, h, editor } = loadInto(raw);
                const want = accepted(target, ops);
                if (!want) continue;
                editor.apply(ops);
                expect(state(readBook(h))).toBe(state(want));
                expect(editor.flush()).toEqual([]);
                const other = loadInto(raw);
                other.editor.load(want);
                expect(state(readBook(other.h))).toBe(state(want));
                expect(other.editor.flush()).toEqual([]);
            }
        });

        it('a sheet renamed locally onto a name two sheets share is renamed back', () => {
            const { h, editor } = loadInto(book([sheet('s1', { name: 'x' }), sheet('s2', { name: 'x' }), sheet('s3')]));
            h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: h.unitId, subUnitId: 's3', name: 'x' });
            expect(editor.flush()).toEqual([]);
            expect(readBook(h).sheets.get('s3')!.props.name).toBe('S3');
        });

        for (const [what, raw] of [
            ['every sheet hidden', book([sheet('s1', { hidden: 1 }), sheet('s2', { hidden: 1 })])],
            ['no sheet at all', book([])],
        ] as const) {
            it(`${what}: Univer cannot hold it, load fails with apply-failed (a gap of the normal form)`, () => {
                expect(() => loadInto(raw)).toThrow(expect.objectContaining({ code: 'apply-failed' }));
            });
        }

        it('a workbook created with every sheet hidden is not repaired into a local edit', () => {
            const target = normalizeBook(extractBook(book([sheet('s1', { hidden: 1 }), sheet('s2', { hidden: 1 })])));
            const h = headless(target);
            open.push(h);
            expect(state(readBook(h))).toBe(state(target));
            const editor = new UniverEditor(h);
            expect(editor.flush()).toEqual([]);
            editor.dispose();
        });
    });
});

function headlessData(book: Book): JsonObject {
    const h = headless(book);
    const data = JSON.parse(JSON.stringify(h.instances.getUnit(h.unitId)!.getSnapshot())) as JsonObject;
    h.dispose();
    return data;
}
