/**
 * Regressions for the fifth-round review of the Univer adapters (docs/reviews/2026-12-07-impl-r5-adapters-a.md and
 * -b.md, R5A-A1..A7, R5A-B1..B4). Each test is a reviewer's probe (.review-scratch/r5-adapters-a/, -b/) turned into an
 * assertion; the triage record (docs/reviews/2026-12-07-r5-triage-adapters.md) says how each one failed before the fix.
 *
 * Requirements of spec 04 checked here: REQ-AD76 (what `load` keeps on cells, rows and columns: R5A-A1, A2, A4),
 * REQ-AD77 and ASM-AD31 (sheets by their key: R5A-A3), REQ-AD69 and LIM-AD16 (the active sheet after a replacement:
 * R5A-A5), REQ-AD78 and ASM-AD28 (the author's formula engine after a style command: R5A-A6), REQ-AD79, ASM-AD29 and
 * LIM-AD19 (an edit the model's limits do not admit: R5A-A7), REQ-AD72 (the instance of a sheet an exclusive ran on:
 * R5A-B1), REQ-AD80 (the engine's transient blank: R5A-B2), REQ-AD81, ASM-AD30 and LIM-AD20 (shared formulas: R5A-B3),
 * LIM-AD18 (cached results), the killers of the reviewers' surviving mutants (R5A-B4, A's M4, M5 with ASM-AD32, the
 * coordinator's A25). After the round-6 protocol fix: REQ-AD82 (`UniverEditor.onRefused`), REQ-AD83 and LIM-AD21 (no
 * unbounded spread; many mutations in flight).
 * Spec 10: LIM-5, LIM-13, LIM-56, LIM-57, LIM-60, LIM-61, LIM-64.
 */
import type { Book, Json, JsonObject, Op } from '@univer-collab/ot';
import type { EditRefusal, Editor, Refusal, ResyncInfo, UniverEditorOptions, UniverHandle } from '../src/index';
import type { CommandListener, ICommandInfo, IExecutionOptions } from '@univerjs/core';
import { config as rxjsConfig } from 'rxjs';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, emptyBook, extractBook, extractSheet, limitCheck, MAX_COLS, MAX_ROWS, MAX_SHEETS, normalizeBook, precheck, validateOp } from '@univer-collab/ot';
import { Direction, mergeWorksheetSnapshotWithDefault } from '@univerjs/core';
import { AutoFillCommand, ClearSelectionContentCommand, InsertColByRangeCommand, InsertRowByRangeCommand, SetRangeValuesCommand, SetStyleCommand } from '@univerjs/sheets';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, headless, headlessFromData, type Headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { AdapterError, readBook, Session, UniverEditor } from '../src/index';
import { appendAll } from '../src/univer/arrays';

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};
const full = (b: Book) => canon(bookToJson(b));
const pause = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
/** Wait until the formula engines of this test's Univers are idle (`engineSettled`), not for a number of milliseconds (R6A-B6, QA4). */
const calm = async (): Promise<void> => {
    expect(await engineSettled(open), 'the formula engines came to rest').toBe(true);
};
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);

/** Workbook data: sheets 10 x 6 by default, named after their id in capitals. */
function data(sheets: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}): JsonObject {
    const order = Object.keys(sheets);
    const out: Record<string, unknown> = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order, styles: {}, sheets: {}, ...extra };
    for (const id of order) (out.sheets as Record<string, unknown>)[id] = { id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData: {}, ...sheets[id] };
    return out as JsonObject;
}

function start(d: JsonObject, opts: { formula?: boolean } = {}): Headless {
    const h = headlessFromData(d, opts);
    open.push(h);
    return h;
}

function fresh(b: Book, opts: { formula?: boolean } = {}): Headless {
    const h = headless(b, opts);
    open.push(h);
    return h;
}

function editor(h: Headless, opts: UniverEditorOptions = {}): UniverEditor {
    const ed = new UniverEditor(h, { undo: 'never', ...opts });
    editors.push(ed);
    return ed;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** A joiner as an application makes one: a placeholder workbook, loaded with the document (07). */
function joiner(doc: Book, opts: { formula?: boolean } = {}): { h: Headless; ed: UniverEditor } {
    const h = fresh(placeholder(), opts);
    const ed = editor(h);
    ed.load(doc);
    return { h, ed };
}

/** The document a creator's Univer makes (what a host hands to `Hub.create`), normalised as the server keeps it. */
const documentOf = (h: Headless): Book => normalizeBook(readBook(h));

function tryRun(fn: () => void): string | null {
    try {
        fn();
        return null;
    } catch (e) {
        return `${(e as AdapterError).code ?? ''} ${(e as Error).message}`;
    }
}

function opsInvalid(before: Book, ops: readonly Op[]): string | null {
    const model = cloneBook(before);
    for (const [i, op] of ops.entries()) {
        const why = validateOp(op) ?? precheck(model, op) ?? limitCheck(model, op);
        if (why) return `op ${i} (${op.t}): ${why}`;
        applyOp(model, op);
    }
    return null;
}

function replay(before: Book, ops: readonly Op[]): Book {
    const model = cloneBook(before);
    for (const op of ops) applyOp(model, op);
    return model;
}

const wbOf = (h: Headless) => h.instances.getUnit<any>('wb');
const raw = (h: Headless, r: number, c: number, sheet = 's1') => wbOf(h).getSheetBySheetId(sheet)?.getCellRaw(r, c);
const shownNames = (h: Headless) => (wbOf(h).getSheets() as { getName(): string }[]).map((s) => s.getName());

/** Sort the keys of a value, styles referred to by id resolved: a raw entry as JSON text. */
function sorted(x: unknown): Json {
    if (x === undefined) return null;
    if (x === null || typeof x !== 'object') return x as Json;
    if (Array.isArray(x)) return x.map(sorted);
    const out: JsonObject = {};
    for (const k of Object.keys(x).sort()) {
        const v = (x as Record<string, unknown>)[k];
        if (v !== undefined && v !== null) out[k] = sorted(v);
    }
    return out;
}

/**
 * Every cell, row and column entry of every sheet, with ALL its keys as Univer holds them (a style id resolved), for
 * REQ-AD76: written here without the functions of apply.ts.
 */
function entries(h: Headless): string {
    const wb = wbOf(h);
    const styles = wb.getStyles();
    const resolve = (e: Record<string, unknown>) => (typeof e.s === 'string' ? { ...e, s: styles.get(e.s) } : e);
    const out: Record<string, Json> = {};
    for (const id of wb.getSheetOrders() as string[]) {
        const ws = wb.getSheetBySheetId(id);
        const cells: JsonObject = {};
        const matrix = ws.getCellMatrix().getMatrix() as Record<string, Record<string, Record<string, unknown>>>;
        for (const r of Object.keys(matrix)) for (const c of Object.keys(matrix[r] ?? {})) if (matrix[r]![c]) cells[`${r},${c}`] = sorted(resolve(matrix[r]![c]!));
        const bag = (b: Record<string, Record<string, unknown>>) => Object.fromEntries(Object.keys(b).filter((k) => b[k]).map((k) => [k, sorted(resolve(b[k]!))]));
        out[id] = { cells, rows: bag(ws.getRowManager().getRowData()), cols: bag(ws.getColumnManager().getColumnData()), id: ws.getSheetId() } as JsonObject;
    }
    return canon(out as JsonObject);
}

/** Two or three sessions against a hub on the in-memory network the test moves (spec 07); the creator may hold raw data. */
function world(initial: () => Book, opts: { formula?: boolean; creator?: JsonObject } = {}) {
    const storage = new MemoryStorage();
    const clock = new FakeClock();
    const creatorH = opts.creator ? start(opts.creator, { formula: opts.formula }) : undefined;
    let doc: Book | undefined;
    const hub = new Hub({ anonymousWriters: true, storage, create: () => (doc ??= creatorH ? documentOf(creatorH) : initial()), room: { clientId: (key) => key }, now: () => clock.t });
    const net = new Net(hub);
    const join = (name: string, o: { creator?: boolean; editor?: UniverEditorOptions } = {}) => {
        const h = o.creator && creatorH ? creatorH : fresh(placeholder(), { formula: opts.formula });
        const ed = editor(h, o.editor);
        let n = 0;
        const session = new Session({ unit: 'doc', editor: ed, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
        const resyncs: ResyncInfo[] = [];
        const errors: unknown[] = [];
        session.on('resync', (i) => resyncs.push(i));
        session.on('error', (e) => errors.push(e));
        session.start();
        return { name, h, editor: ed, session, resyncs, errors };
    };
    // rounds of: the reports due, the messages in flight, the formula engines (not a number of milliseconds, R6A-B6)
    const settle = async (_ms = 0, rounds = 3) => {
        for (let k = 0; k < rounds; k++) {
            await endOfTask();
            await net.settle();
            await calm();
        }
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    return { net, clock, join, settle, committed };
}

const DEFECT = new Set(['capture-failed', 'apply-failed', 'diverged', 'protocol', 'LOAD_FAILED', 'INVALID']);

// ---------------------------------------------------------------------------------------------------------------
// D1: what the creator keeps after `load` (R5A-A1, A2, A4): REQ-AD76
// ---------------------------------------------------------------------------------------------------------------

/** a document in `p`, the way the cell editor writes one */
const DOC = { id: 'd1', documentStyle: {}, body: { dataStream: 'ab\r\n', textRuns: [{ st: 0, ed: 1, ts: { bl: 1 } }], paragraphs: [{ startIndex: 2 }] } };

/**
 * Every key Univer 1.6.3 knows on a cell (ICellData and the interceptor's ICellDataForSheetInterceptor, except the two
 * functions, which no snapshot can carry), on a row (IRowData) and on a column (IColumnData): core
 * `lib/types/sheets/typedef.d.ts`.
 */
const EVERY_KEY = data({
    s1: {
        cellData: {
            0: {
                0: {
                    v: 'ab', t: 1, p: DOC, s: { bl: 1 }, custom: { k: 1 }, ref: 'A1', xf: 'x1',
                    themeStyle: { bl: 1, cl: { rgb: '#ff0000' } }, interceptorStyle: { it: 1 }, isInArrayFormulaRange: true, isPercentFormat: true,
                    markers: { tl: { color: '#00f', size: 4 } }, customRender: [], coverable: false, linkUrl: 'https://example.org', linkId: 'l1',
                    fontRenderExtension: { leftOffset: 3, isSkip: true },
                },
                1: { f: '=A2+1', si: 'g1', ft: 1, fd: 1, v: 99, t: 2 },
                2: { si: 'g1', v: 98, t: 2 },
            },
            1: { 0: { v: 3, t: 2, themeStyle: { it: 1 } } },
            2: { 0: { v: 'x' } },
        },
        rowData: { 0: { h: 30, ia: 0, ah: 50, hd: 0, s: { it: 1 }, custom: { r: 1 } }, 1: { ah: 40 }, 2: { ia: 1, ah: 70 } },
        columnData: { 0: { w: 80, hd: 0, s: { bl: 1 }, custom: { c: 1 } }, 1: { w: 90 } },
    },
});

describe('R5A-A1 / A2 / A4 / REQ-AD76: after `load`, the creator holds on cells, rows and columns what a joiner holds', () => {
    it('a raw workbook with every key Univer 1.6.3 knows on a cell, a row and a column: key for key what a Univer made from the document holds', () => {
        const h = start(EVERY_KEY);
        const ed = editor(h);
        const doc = documentOf(h);
        const ws = wbOf(h).getSheetBySheetId('s1');
        expect(tryRun(() => ed.load(doc))).toBe(null);
        // repaired in place (REQ-AD68): a replacement would lose what Univer keeps for the sheet besides (LIM-AD16)
        expect(wbOf(h).getSheetBySheetId('s1'), 'the sheet is not replaced').toBe(ws);
        const j = fresh(doc);
        expect(entries(h)).toBe(entries(j));
        expect(viewDiff(viewOf(h), viewOf(j))).toEqual([]);
        // nothing to send, and a second load replaces nothing either
        expect(ed.flush()).toEqual([]);
        ed.load(doc);
        expect(wbOf(h).getSheetBySheetId('s1')).toBe(ws);
        expect(entries(h)).toBe(entries(j));
    });

    it('R5A-A1: rows with a measured automatic height (ah): the creator shows the heights a joiner shows (viewOf, REQ-AD66 point 2)', () => {
        const h = start(data({ s1: { rowData: { 0: { ah: 50 }, 1: { h: 30, ah: 60 }, 2: { ia: 0, h: 30, ah: 60 }, 3: { ia: 1, ah: 70 } } } }));
        const ed = editor(h);
        const doc = documentOf(h);
        const ws = wbOf(h).getSheetBySheetId('s1');
        ed.load(doc);
        expect(wbOf(h).getSheetBySheetId('s1'), 'the sheet is not replaced').toBe(ws);
        const j = joiner(doc);
        expect(viewDiff(viewOf(h), viewOf(j.h))).toEqual([]);
        expect([0, 1, 2, 3].map((r) => wbOf(h).getSheetBySheetId('s1').getRowHeight(r))).toEqual([24, 30, 30, 24]);
    });

    it('R5A-A4: a cell with a theme style: the creator composes the style a joiner composes', () => {
        const h = start(data({ s1: { cellData: { 0: { 0: { v: 1, t: 2, themeStyle: { bl: 1, cl: { rgb: '#ff0000' } } } } } } }));
        const ed = editor(h);
        const doc = documentOf(h);
        const ws = wbOf(h).getSheetBySheetId('s1');
        ed.load(doc);
        expect(wbOf(h).getSheetBySheetId('s1'), 'the sheet is not replaced').toBe(ws);
        const j = joiner(doc);
        const composed = (x: Headless) => canon(sorted(wbOf(x).getSheetBySheetId('s1').getComposedCellStyle(0, 0)));
        expect(composed(h)).toBe(composed(j.h));
        expect(raw(h, 0, 0)?.themeStyle).toBe(undefined);
    });

    it('R5A-A2: formulas with cached results (formula plugin): the creator shows what the joiner computes; no loop, no echo', async () => {
        const h = start(data({ s1: { cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1', v: 99, t: 2 }, 2: { f: '=UNKNOWNFN(A1)', v: 7, t: 2 }, 3: { f: '=A1*2', v: '#REF!', t: 1 } } } } }), { formula: true });
        const ed = editor(h);
        await calm();
        const doc = documentOf(h);
        ed.load(doc);
        const j = joiner(doc, { formula: true });
        await calm();
        const results = (x: Headless) => [1, 2, 3].map((c) => canon(sorted([raw(x, 0, c)?.v ?? null, raw(x, 0, c)?.t ?? null])));
        expect(results(h)).toEqual(results(j.h));
        expect(raw(h, 0, 1)?.v, 'the engine computed =A1+1').toBe(2);
        // the results the engine writes back are no edit: nothing to send, and loading again replaces nothing
        expect(ed.flush()).toEqual([]);
        expect(state(readBook(h))).toBe(state(ed.model));
        const ws = wbOf(h).getSheetBySheetId('s1');
        ed.load(doc);
        await calm();
        expect(wbOf(h).getSheetBySheetId('s1')).toBe(ws);
        expect(ed.flush()).toEqual([]);
        expect(results(h)).toEqual(results(j.h));
    });

    it('LIM-AD18 / LIM-57: a document whose formulas nobody computes (no formula plugin) shows no cached result at the creator either', () => {
        const h = start(data({ s1: { cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1', v: 99, t: 2 } } } } }));
        const ed = editor(h);
        const doc = documentOf(h);
        ed.load(doc);
        const j = joiner(doc);
        expect(raw(h, 0, 1)?.v).toBe(undefined);
        expect(raw(j.h, 0, 1)?.v).toBe(undefined);
        expect(entries(h)).toBe(entries(j.h));
    });

    it('in real sessions: creator and joiner show the same row heights, styles and results (p03)', async () => {
        const creator = data({ s1: { rowData: { 0: { ah: 50 }, 2: { h: 30, ah: 60 } }, cellData: { 0: { 0: { v: 1, t: 2, themeStyle: { bl: 1 } }, 1: { f: '=A1+1', v: 99, t: 2 } } } } });
        const w = world(() => book(1, 4, 4), { formula: true, creator });
        const a = w.join('A', { creator: true });
        await w.settle(80);
        const b = w.join('B');
        await w.settle(80);
        await calm();
        expect([...a.resyncs, ...b.resyncs].filter((r) => DEFECT.has(r.reason))).toEqual([]);
        expect(a.editor.digest()).toBe(b.editor.digest());
        expect(viewDiff(viewOf(a.h), viewOf(b.h))).toEqual([]);
        expect(raw(a.h, 0, 1)?.v).toBe(raw(b.h, 0, 1)?.v);
        expect(canon(sorted(wbOf(a.h).getSheetBySheetId('s1').getComposedCellStyle(0, 0)))).toBe(canon(sorted(wbOf(b.h).getSheetBySheetId('s1').getComposedCellStyle(0, 0))));
    });
});

// ---------------------------------------------------------------------------------------------------------------
// D2: a sheet whose configured id differs from its key (R5A-A3): REQ-AD77
// ---------------------------------------------------------------------------------------------------------------

function withIds(d: JsonObject, ids: Record<string, string | undefined>): JsonObject {
    for (const [key, id] of Object.entries(ids)) {
        const sheet = (d.sheets as JsonObject)[key] as JsonObject;
        if (id === undefined) delete sheet.id;
        else sheet.id = id;
    }
    return d;
}

const ODD_IDS: Array<[string, () => JsonObject]> = [
    ['a sheet without an id in its configuration', () => withIds(data({ s1: { cellData: { 0: { 0: { v: 'a', t: 1 } } } } }), { s1: undefined })],
    ['two sheets without an id', () => withIds(data({ s1: { cellData: { 0: { 0: { v: 'a', t: 1 } } } }, s2: {} }), { s1: undefined, s2: undefined })],
    ['a sheet whose id differs from its key', () => withIds(data({ s1: { cellData: { 0: { 0: { v: 'a', t: 1 } } } }, s2: {} }), { s1: 's9' })],
];

describe('R5A-A3 / REQ-AD77 / ASM-AD31: sheets are what Univer holds under their key; one whose configured id differs is replaced', () => {
    for (const [name, make] of ODD_IDS) {
        it(`${name}: load does not throw, every sheet answers to its key afterwards, and the first edit is captured`, async () => {
            const h = start(make());
            const ed = editor(h);
            const doc = documentOf(h);
            expect(tryRun(() => ed.load(doc))).toBe(null);
            for (const id of wbOf(h).getSheetOrders() as string[]) expect(wbOf(h).getSheetBySheetId(id).getSheetId()).toBe(id);
            expect(state(readBook(h))).toBe(state(doc));
            expect(entries(h)).toBe(entries(fresh(doc)));
            // Univer's commands address the sheet by its configured id: they reach it now
            const ok = await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 0), value: { v: 'typed' } });
            expect(ok).toBe(true);
            const ops = ed.flush();
            expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        });
    }

    it('in a real session the creator of such a workbook stays live (p03)', async () => {
        const w = world(() => book(1, 4, 4), { creator: ODD_IDS[2]![1]() });
        const a = w.join('A', { creator: true });
        await w.settle();
        const b = w.join('B');
        await w.settle();
        expect(a.errors).toEqual([]);
        expect(a.session.phase).toBe('live');
        expect(a.editor.digest()).toBe(b.editor.digest());
        expect(viewDiff(viewOf(a.h), viewOf(b.h))).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// D3: the active sheet after a whole-sheet replacement (R5A-A5): REQ-AD69, LIM-AD16
// ---------------------------------------------------------------------------------------------------------------

describe('R5A-A5 / REQ-AD69 / LIM-AD16: the active sheet after a replacement is one Univer would activate', () => {
    it('a joiner of a document whose first sheet is hidden ends on the first visible sheet', () => {
        const h = start(data({ s1: { hidden: 1, cellData: { 0: { 0: { v: 'hidden', t: 1 } } } }, s2: {}, s3: {} }));
        const doc = documentOf(h);
        const j = joiner(doc);
        const active = wbOf(j.h).getActiveSheet();
        expect(active.getSheetId()).toBe('s2');
        expect(active.isSheetHidden()).toBeFalsy();
    });

    it('every sheet hidden (LIM-AD11): the first sheet, as before', () => {
        const h = start(data({ s1: { hidden: 1 }, s2: { hidden: 1 } }));
        const doc = documentOf(h);
        const j = joiner(doc);
        expect(wbOf(j.h).getActiveSheet().getSheetId()).toBe('s1');
    });

    it('in a real session what the joiner types lands on a visible sheet (p03)', async () => {
        const w = world(() => book(1, 4, 4), { creator: data({ s1: { hidden: 1 }, s2: {} }) });
        w.join('A', { creator: true });
        await w.settle();
        const b = w.join('B');
        await w.settle();
        const ws = wbOf(b.h).getActiveSheet();
        expect(ws.isSheetHidden()).toBeFalsy();
        expect(ws.getSheetId()).toBe('s2');
    });
});

// ---------------------------------------------------------------------------------------------------------------
// D4: a number format that changes a value's type (R5A-A6): REQ-AD78, ASM-AD28
// ---------------------------------------------------------------------------------------------------------------

describe('R5A-A6 / REQ-AD78 / ASM-AD28: the author\'s formula engine learns of a type a style command changed', () => {
    const CASES: Array<[string, JsonObject, string]> = [
        ['text "3.5" formatted as 0.00', { v: '3.5', t: 1 }, '0.00'],
        ['number 3.5 formatted as text (@)', { v: 3.5, t: 2 }, '@'],
    ];
    for (const [name, value, pattern] of CASES) {
        it(`${name}: author and replica show the same results, and nothing more is sent`, async () => {
            const a = fresh(book(1, 6, 6), { formula: true });
            const r = fresh(book(1, 6, 6), { formula: true });
            const ea = editor(a);
            const er = editor(r);
            await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 0), value });
            await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 5), value: { f: '=SUM(A1:B2)' } });
            await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(2, 5), value: { f: '=ISNUMBER(A2)' } });
            await calm();
            er.apply(ea.flush());
            await calm();
            await a.commands.executeCommand(SetStyleCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 0), style: { type: 'n', value: { pattern } } });
            const ops = ea.flush();
            expect(ops.map((o) => o.t), 'one content write, as before').toEqual(['cells.set']);
            er.apply(ops);
            await calm();
            expect([raw(a, 1, 5)?.v, raw(a, 2, 5)?.v]).toEqual([raw(r, 1, 5)?.v, raw(r, 2, 5)?.v]);
            expect(ea.flush(), 'the engine\'s results are no edit (no echo)').toEqual([]);
            expect(er.flush()).toEqual([]);
            expect(ea.digest()).toBe(er.digest());
        });
    }

    it('in real sessions: the creator formats a text number, the joiner sees the same sum (p06)', async () => {
        const w = world(() => book(1, 4, 4), { formula: true, creator: data({ s1: { cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: '3.5', t: 1 } } } } }) });
        const c = w.join('C', { creator: true });
        await w.settle(80);
        const j = w.join('J');
        await w.settle(80);
        await c.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 3), value: { f: '=SUM(A1:A2)' } });
        await w.settle(80);
        await c.h.commands.executeCommand(SetStyleCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(1, 0), style: { type: 'n', value: { pattern: '0.00' } } });
        await w.settle(80, 4);
        expect([...c.resyncs, ...j.resyncs]).toEqual([]);
        expect(raw(c.h, 0, 3)?.v).toBe(4.5);
        expect(raw(j.h, 0, 3)?.v).toBe(4.5);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// D5: an edit the model's limits do not admit (R5A-A7): REQ-AD79, ASM-AD29, LIM-AD19
// ---------------------------------------------------------------------------------------------------------------

describe('R5A-A7 / REQ-AD79 / ASM-AD29 / LIM-AD19 / LIM-13: capture refuses only what breaks a limit, before Univer executes it', () => {
    it('a row inserted into a sheet at MAX_ROWS: refused and reported; the cell edit of the same flush is captured', async () => {
        const h = fresh(book(1, MAX_ROWS, 4));
        const refused: Refusal[] = [];
        const ed = editor(h, { onRefused: (r) => refused.push(r) });
        const before = cloneBook(ed.model);
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 'mine' } });
        const ok = await h.commands.executeCommand(InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.UP, range: range(2, 2, 0, 3) });
        await endOfTask();
        let ops: Op[] = [];
        expect(tryRun(() => (ops = ed.flush()))).toBe(null);
        expect(ok, 'Univer did not insert the row').toBe(false);
        expect(wbOf(h).getSheetBySheetId('s1').getRowCount()).toBe(MAX_ROWS);
        expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        expect(opsInvalid(before, ops)).toBe(null);
        expect(state(readBook(h))).toBe(state(ed.model));
        expect(refused.map((r) => [r.mutation, r.op?.t, r.reason])).toEqual([['sheet.mutation.insert-row', 'rows.insert', 'too many rows']]);
        // the sheet takes edits afterwards
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(3, 0), value: { v: 'later' } });
        expect(ed.flush().map((o) => o.t)).toEqual(['cells.set']);
    });

    it('a column inserted into a sheet at MAX_COLS: refused and reported', async () => {
        const h = fresh(book(1, 4, MAX_COLS));
        const refused: Refusal[] = [];
        const ed = editor(h, { onRefused: (r) => refused.push(r) });
        const ok = await h.commands.executeCommand(InsertColByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.LEFT, range: range(0, 3, 1, 1) });
        await endOfTask();
        expect(tryRun(() => ed.flush())).toBe(null);
        expect(ok).toBe(false);
        expect(wbOf(h).getSheetBySheetId('s1').getColumnCount()).toBe(MAX_COLS);
        expect(refused.map((r) => [r.op?.t, r.reason])).toEqual([['cols.insert', 'too many columns']]);
    });

    it('a row count set beyond MAX_ROWS by its mutation: refused', async () => {
        const h = fresh(book(1, MAX_ROWS - 1, 4));
        const refused: Refusal[] = [];
        const ed = editor(h, { onRefused: (r) => refused.push(r) });
        const ok = h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: MAX_ROWS + 1 });
        expect(ok).toBe(false);
        expect(tryRun(() => ed.flush())).toBe(null);
        expect(wbOf(h).getSheetBySheetId('s1').getRowCount()).toBe(MAX_ROWS - 1);
        // reported a microtask later, outside Univer's listener
        expect(refused.length).toBe(0);
        await Promise.resolve();
        expect(refused.map((r) => [r.mutation, r.reason])).toEqual([['sheet.mutation.set-worksheet-row-count', 'too many rows']]);
    });

    it('a sheet inserted by its mutation into a workbook of MAX_SHEETS sheets, or with no rows or no columns: refused; one within the limits is captured', async () => {
        const h = fresh(book(MAX_SHEETS, 2, 2));
        const refused: Refusal[] = [];
        const ed = editor(h, { onRefused: (r) => refused.push(r) });
        const before = cloneBook(ed.model);
        const sheet = (id: string, rowCount: number, columnCount: number) => mergeWorksheetSnapshotWithDefault({ id, name: id, rowCount, columnCount });
        const insert = (id: string, rows: number, cols: number) => h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 0, sheet: sheet(id, rows, cols) });
        expect(insert('x1', 2, 2), 'one sheet too many').toBe(false);
        expect(h.commands.syncExecuteCommand('sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's2', subUnitName: 'Tab2' })).toBe(true);
        expect(insert('x2', 0, 2), 'no rows').toBe(false);
        expect(insert('x3', 2, 0), 'no columns').toBe(false);
        expect(insert('x4', 2, 2)).toBe(true);
        await Promise.resolve();
        expect(refused.map((r) => [r.mutation, r.sheet, r.reason])).toEqual([
            ['sheet.mutation.insert-sheet', undefined, 'too many sheets'],
            ['sheet.mutation.insert-sheet', 'x2', 'sheet row count out of range'],
            ['sheet.mutation.insert-sheet', 'x3', 'sheet column count out of range'],
        ]);
        let ops: Op[] = [];
        expect(tryRun(() => (ops = ed.flush()))).toBe(null);
        expect(ops.map((o) => o.t)).toEqual(['sheet.remove', 'sheet.insert']);
        expect(opsInvalid(before, ops)).toBe(null);
        expect(state(readBook(h))).toBe(state(ed.model));
    });

    it('REQ-AD82 / LIM-60: `onRefused(cb)` subscribes; each subscriber and the option hear each refusal once; the unsubscribe and dispose end it', async () => {
        const h = fresh(book(1, MAX_ROWS - 1, 4));
        const opt: Refusal[] = [];
        const a: EditRefusal[] = [];
        const b: EditRefusal[] = [];
        const ed = editor(h, { onRefused: (r) => opt.push(r) });
        const asEditor: Editor = ed;
        const offA = asEditor.onRefused?.((r) => a.push(r));
        const offB = ed.onRefused((r) => b.push(r));
        expect(typeof offA).toBe('function');
        const tooMany = () => h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: MAX_ROWS + 1 });
        expect(tooMany()).toBe(false);
        expect([opt.length, a.length, b.length], 'reported a microtask later, outside Univer\'s listener').toEqual([0, 0, 0]);
        await Promise.resolve();
        expect(opt.map((r) => [r.mutation, r.reason])).toEqual([['sheet.mutation.set-worksheet-row-count', 'too many rows']]);
        expect(a).toEqual(opt);
        expect(b).toEqual(opt);
        offA!();
        offA!();
        expect(tooMany()).toBe(false);
        await Promise.resolve();
        expect([opt.length, a.length, b.length]).toEqual([2, 1, 2]);
        // refused, then disposed before the refusal is handed over: nobody hears it
        expect(tooMany()).toBe(false);
        ed.dispose();
        await Promise.resolve();
        expect([opt.length, a.length, b.length], 'a disposed editor reports nothing').toEqual([2, 1, 2]);
        expect(h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: MAX_ROWS + 1 })).toBe(true);
        await Promise.resolve();
        expect([opt.length, a.length, b.length]).toEqual([2, 1, 2]);
        offB();
    });

    it('in a session: no resync, the other edit is committed (p07)', async () => {
        const w = world(() => book(1, MAX_ROWS, 4));
        const refused: Refusal[] = [];
        const a = w.join('A', { editor: { onRefused: (r) => refused.push(r) } });
        await w.settle();
        void a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 'mine' } });
        void a.h.commands.executeCommand(InsertRowByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', direction: Direction.UP, range: range(2, 2, 0, 3) });
        await w.settle();
        expect(a.resyncs).toEqual([]);
        expect(JSON.stringify(await w.committed())).toContain('mine');
        expect(refused.length).toBe(1);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// D6: an unnamed mutation in flight when its sheet is removed and inserted again under the same id (R5A-B1): REQ-AD72
// ---------------------------------------------------------------------------------------------------------------

function traced(h: Headless, log: string[]) {
    h.commands.registerCommand({
        id: 'test.mutation.trace',
        type: 2,
        handler: (_a: unknown, p: { tag: string; subUnitId?: string }) => {
            const ws = p.subUnitId === undefined ? undefined : wbOf(h).getSheetBySheetId(p.subUnitId);
            log.push(`${p.tag}|${ws ? `${ws.getName()} ${ws.getRowCount()}x${ws.getColumnCount()} c20=${ws.getCellRaw(2, 0)?.v ?? '-'}` : 'nosheet'}`);
            return true;
        },
    });
}

describe('R5A-B1 / REQ-AD72: an exclusive goes where its sheet instance was', () => {
    it('E1 async on s2, s2 removed and inserted again under the same id in its gap: the replica runs E1 where the author ran it', async () => {
        const mk = () => data({ s1: {}, s2: { cellData: { 2: { 0: { v: 'old', t: 1 } } } } });
        const a = start(mk());
        const alog: string[] = [];
        traced(a, alog);
        const ed = editor(a);
        const before = readBook(a);
        const p1 = a.commands.executeCommand('test.mutation.trace', { unitId: 'wb', subUnitId: 's2', tag: 'E1' });
        a.commands.syncExecuteCommand('sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's2', subUnitName: 'S2' });
        a.commands.syncExecuteCommand('sheet.mutation.insert-sheet', {
            unitId: 'wb', index: 1,
            sheet: mergeWorksheetSnapshotWithDefault({ id: 's2', name: 'S2', rowCount: 5, columnCount: 3, cellData: { 2: { 0: { v: 'new', t: 1 } } } }),
        });
        await p1;
        await pause();
        const ops = ed.flush();
        expect(opsInvalid(before, ops)).toBe(null);
        const r = fresh(before);
        const rlog: string[] = [];
        traced(r, rlog);
        editor(r).apply(ops);
        expect(rlog, 'the replica ran E1 in the state the author ran it in').toEqual(alog);
        expect(state(readBook(r))).toBe(state(readBook(a)));
        expect(full(replay(before, ops)), 'the author\'s chains are what applying the operations gives').toBe(full(ed.model));
        // the instance it ran on is gone: not scoped to the new sheet of that id
        expect(ops.filter((o) => o.t === 'exclusive').map((o) => (o as { sheet?: string }).sheet)).toEqual([undefined]);
    });

    it('control: the sheet is not touched in the gap, the exclusive stays scoped to it', async () => {
        const a = start(data({ s1: {}, s2: {} }));
        const alog: string[] = [];
        traced(a, alog);
        const ed = editor(a);
        const p1 = a.commands.executeCommand('test.mutation.trace', { unitId: 'wb', subUnitId: 's2', tag: 'E1' });
        a.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 2, sheet: mergeWorksheetSnapshotWithDefault({ id: 's3', name: 'S3', rowCount: 4, columnCount: 4 }) });
        await p1;
        await pause();
        const ops = ed.flush();
        expect(ops.map((o) => (o.t === 'exclusive' ? `exclusive ${(o as { sheet?: string }).sheet}` : o.t))).toEqual(['exclusive s2', 'sheet.insert']);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// D7: the engine's transient blank (R5A-B2): REQ-AD80
// ---------------------------------------------------------------------------------------------------------------

const ws1 = (h: Headless) => wbOf(h).getSheetBySheetId('s1');
/** The engine's first step by hand: `v: ""` on the cell object; its second, the result mutation with its copy, is returned. */
function blankThenResult(h: Headless, r: number, c: number) {
    const cell = ws1(h).getCellMatrix().getValue(r, c) as Record<string, unknown>;
    cell.v = '';
    const write = { ...cell };
    return () => h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { [r]: { [c]: write } } }, { onlyLocal: true, applyFormulaCalculationResult: true });
}

describe('R5A-B2 / REQ-AD80: apply meets the engine\'s transient blank', () => {
    const WRITES: Array<[string, Op[]]> = [
        ['a style of the cell', [{ t: 'cells.set', sheet: 's1', cells: { 3: { 1: { s: { bl: 1, it: 1 } } } } }]],
        ['the style removed', [{ t: 'cells.set', sheet: 's1', cells: { 3: { 1: { s: null } } } }]],
        ['custom data of the cell', [{ t: 'cells.set', sheet: 's1', cells: { 3: { 1: { x: { k: 1 } } } } }]],
        ['a style of the cell and a neighbour\'s value', [{ t: 'cells.set', sheet: 's1', cells: { 3: { 1: { s: { it: 1 } }, 2: { c: { v: 1, t: 2 } } } } }]],
        ['a style over a range that includes the cell', [{ t: 'cells.set', sheet: 's1', cells: { 2: { 1: { s: { bl: 1 } }, 2: { s: { bl: 1 } } }, 3: { 1: { s: { bl: 1 } }, 2: { s: { bl: 1 } } } } }]],
    ] as unknown as Array<[string, Op[]]>;
    const startStyled = () => start(data({ s1: { cellData: { 3: { 1: { s: { bl: 1 } } } } } }));
    for (const [label, ops] of WRITES) {
        it(`${label}: applied; the result mutation afterwards changes nothing`, () => {
            const h = startStyled();
            const ed = editor(h);
            const result = blankThenResult(h, 3, 1);
            expect(tryRun(() => ed.apply(ops))).toBe(null);
            result();
            expect(ed.flush()).toEqual([]);
            expect(state(readBook(h))).toBe(state(ed.model));
        });
    }

    const REAL: Array<[string, Record<string, unknown>]> = [
        ['a typed empty text', { v: '', t: 1 }],
        ['an untyped value that is not empty', { v: 'x' }],
        ['an empty text on a cell the model holds a value for elsewhere', { v: '', t: 2 }],
    ];
    for (const [label, put] of REAL) {
        it(`a real value sitting there (${label}) still fails the read-back`, () => {
            const h = startStyled();
            const ed = editor(h);
            Object.assign(ws1(h).getCellMatrix().getValue(3, 1) as Record<string, unknown>, put);
            const err = tryRun(() => ed.apply(WRITES[0]![1]));
            expect(err).toMatch(/apply-mismatch/);
        });
    }

    it('nothing in between: the result mutation takes the blank back with it (ASM-AD21), Univer holds the model', () => {
        const h = startStyled();
        const ed = editor(h);
        blankThenResult(h, 3, 1)();
        expect(raw(h, 3, 1)?.v).toBe(undefined);
        expect(ed.flush()).toEqual([]);
        expect(state(readBook(h))).toBe(state(ed.model));
    });

    it('C11: an editor attached to raw data with an untyped empty text, then a whole-sheet comparison: nothing is taken for an edit', () => {
        const h = start(data({ s1: { cellData: { 2: { 1: { v: '' } } } } }));
        const ed = editor(h);
        expect(ed.model.sheets.get('s1')!.cells.get(2)?.get(1)?.c).toEqual({ v: '', t: 1 });
        // a count set to what it is: the whole sheet is compared (WHOLE_SHEET)
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: 'wb', subUnitId: 's1', rowCount: 10 });
        expect(ed.flush()).toEqual([]);
        expect(raw(h, 2, 1)?.v).toBe('');
    });
});

// ---------------------------------------------------------------------------------------------------------------
// D8: shared formulas whose primary is written concurrently (R5A-B3): REQ-AD81, ASM-AD30, LIM-AD20, LIM-5, LIM-56
// ---------------------------------------------------------------------------------------------------------------

describe('R5A-B3 / REQ-AD81 / ASM-AD30 / LIM-AD20 / LIM-5 / LIM-56: a write to the primary of a shared formula group', () => {
    const group = () => book(1, 8, 6);
    const groupData = () => data({ s1: { rowCount: 8, cellData: { 0: { 1: { v: 1, t: 2 } }, 1: { 0: { f: '=B1+1', si: 'G1' }, 1: { v: 2, t: 2 } }, 2: { 0: { si: 'G1' }, 1: { v: 3, t: 2 } }, 3: { 0: { si: 'G1' }, 1: { v: 4, t: 2 } } } } });
    void group;

    for (const [label, content] of [['a value', { v: 9, t: 2 }], ['another formula', { f: '=B1+5' }], ['nothing', null]] as const) {
        it(`apply writes ${label} into the primary while the model holds the members as orphans: no mismatch, Univer holds the model`, async () => {
            const h = start(groupData(), { formula: true });
            const ed = editor(h);
            await calm();
            const model = cloneBook(ed.model);
            const op = { t: 'cells.set', sheet: 's1', cells: { 1: { 0: { c: content } } } } as unknown as Op;
            applyOp(model, op);
            expect(tryRun(() => ed.apply([op]))).toBe(null);
            expect(state(readBook(h))).toBe(state(ed.model));
            expect(state(ed.model)).toBe(state(model));
            await calm();
            expect(ed.flush()).toEqual([]);
            expect(state(readBook(h))).toBe(state(ed.model));
        });
    }

    const cell = (r: number, c: number, r2 = r, c2 = c) => range(r, r2, c, c2);
    const B_EDITS: Array<[string, (h: Headless) => Promise<unknown>]> = [
        ['B writes another formula into the primary', (h) => h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: cell(1, 0), value: { f: '=B1+5' } })],
        ['B writes a value into the primary', (h) => h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: cell(1, 0), value: { v: 9, t: 2 } })],
        ['B clears the primary', (h) => h.commands.executeCommand(ClearSelectionContentCommand.id, { unitId: 'wb', subUnitId: 's1', ranges: [cell(1, 0)] })],
    ];
    const doc = () => normalizeBook(extractBook(data({ s1: { rowCount: 8, columnCount: 6, cellData: { 0: { 0: { f: '=B1+1' }, 1: { v: 1, t: 2 } } } } })));
    for (const [label, edit] of B_EDITS) {
        for (const aFirst of [true, false]) {
            it(`in sessions: A fills a formula down while ${label}; ${aFirst ? 'A' : 'B'} first: nobody resyncs for a defect, both show the same (shared2)`, async () => {
                const w = world(doc, { formula: true });
                const a = w.join('A');
                const b = w.join('B');
                await w.settle(30, 8);
                const fill = () => a.h.commands.executeCommand(AutoFillCommand.id, { unitId: 'wb', subUnitId: 's1', sourceRange: cell(0, 0), targetRange: cell(1, 0, 3, 0), applyType: 'COPY' });
                if (aFirst) {
                    await fill();
                    await edit(b.h);
                } else {
                    await edit(b.h);
                    await fill();
                }
                await w.settle(30, 8);
                expect([...a.resyncs, ...b.resyncs].filter((r) => DEFECT.has(r.reason)).map((r) => `${r.reason}: ${r.detail ?? ''}`)).toEqual([]);
                expect(a.editor.digest()).toBe(b.editor.digest());
                expect(state(readBook(a.h))).toBe(state(a.editor.model));
                expect(state(readBook(b.h))).toBe(state(b.editor.model));
                expect(viewDiff(viewOf(a.h), viewOf(b.h))).toEqual([]);
            });
        }
    }
});

// ---------------------------------------------------------------------------------------------------------------
// D9: killers of the reviewers' surviving mutants (R5A-B4, A's M4, M5, the coordinator's A25)
// ---------------------------------------------------------------------------------------------------------------

/** A handle on `h` whose Univer does not execute the mutations `ids` and says it did (as adapters.r3.test.ts `disobedient`). */
function skipping(h: Headless, ...ids: string[]): UniverHandle {
    const real = h.commands;
    const intercept = (id: string, params?: object, options?: IExecutionOptions): boolean => (ids.includes(id) ? true : real.syncExecuteCommand(id, params, options));
    const commands = new Proxy(real, {
        get: (target, key) => {
            if (key === 'syncExecuteCommand') return intercept;
            const v = Reflect.get(target, key, target) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
    });
    return { unitId: h.unitId, commands, instances: h.instances };
}

function traceTag(h: Headless, log: string[]) {
    h.commands.registerCommand({ id: 'test.mutation.trace', type: 2, handler: (_a: unknown, p: { tag: string }) => { log.push(p.tag); return true; } });
}

describe('R5A-B4 / REQ-AD72 / REQ-AD19: exclusives in flight together (C2, C6, C7)', () => {
    for (const [label, sheetOf] of [['both on s1', ['s1', 's1']], ['on s1 and s2', ['s1', 's2']], ['on s2, then s1', ['s2', 's1']]] as const) {
        it(`C2: two async exclusives in flight, ${label}, the first reporting first: the replica runs them in the author's order`, async () => {
            const a = start(data({ s1: {}, s2: {} }));
            const alog: string[] = [];
            traceTag(a, alog);
            const ed = editor(a);
            const before = readBook(a);
            const p1 = a.commands.executeCommand('test.mutation.trace', { unitId: 'wb', subUnitId: sheetOf[0], tag: 'E1' });
            const p2 = a.commands.executeCommand('test.mutation.trace', { unitId: 'wb', subUnitId: sheetOf[1], tag: 'E2' });
            await Promise.all([p1, p2]);
            await pause();
            const ops = ed.flush();
            const r = fresh(before);
            const rlog: string[] = [];
            traceTag(r, rlog);
            editor(r).apply(ops);
            expect(alog).toEqual(['E1', 'E2']);
            expect(rlog).toEqual(alog);
            expect(state(replay(before, ops))).toBe(state(ed.model));
        });
    }

    for (const sheet of ['s1', undefined] as const) {
        it(`C6: Ea async, Eb sync, Ed async, Ec sync (${sheet ? 'on a sheet' : 'on the workbook'}): after two re-chainings the author's chain is the replica's`, async () => {
            const a = start(data({ s1: {}, s2: {} }));
            const alog: string[] = [];
            traceTag(a, alog);
            const ed = editor(a);
            const before = cloneBook(ed.model);
            const params = (tag: string) => ({ unitId: 'wb', ...(sheet ? { subUnitId: sheet } : {}), tag });
            const pa = a.commands.executeCommand('test.mutation.trace', params('Ea'));
            a.commands.syncExecuteCommand('test.mutation.trace', params('Eb'));
            const pd = a.commands.executeCommand('test.mutation.trace', params('Ed'));
            a.commands.syncExecuteCommand('test.mutation.trace', params('Ec'));
            await Promise.all([pa, pd]);
            await pause();
            const ops = ed.flush();
            const r = fresh(before);
            const rlog: string[] = [];
            traceTag(r, rlog);
            const er = editor(r);
            er.apply(ops);
            expect(alog).toEqual(['Ea', 'Eb', 'Ed', 'Ec']);
            expect(ops.filter((o) => o.t === 'exclusive').map((o) => ((o as unknown as { muts: { params: { tag: string } }[] }).muts[0]!.params.tag))).toEqual(alog);
            expect(rlog).toEqual(alog);
            expect(full(ed.model)).toBe(full(replay(before, ops)));
            expect(ed.digest()).toBe(er.digest());
        });
    }

    it('C7: E1 async on s2, s2 removed in its gap: valid, not scoped to the sheet the shadow no longer has, run where the author ran it', async () => {
        const a = start(data({ s1: {}, s2: {} }));
        const alog: string[] = [];
        a.commands.registerCommand({ id: 'test.mutation.trace', type: 2, handler: (_x: unknown, p: { tag: string; subUnitId: string }) => { alog.push(`${p.tag}@${wbOf(a).getSheetBySheetId(p.subUnitId) ? 'present' : 'gone'}`); return true; } });
        const ed = editor(a);
        const before = readBook(a);
        const p1 = a.commands.executeCommand('test.mutation.trace', { unitId: 'wb', subUnitId: 's2', tag: 'E1' });
        a.commands.syncExecuteCommand('sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's2', subUnitName: 'S2' });
        await p1;
        await pause();
        const ops = ed.flush();
        expect(opsInvalid(before, ops)).toBe(null);
        const r = fresh(before);
        const rlog: string[] = [];
        r.commands.registerCommand({ id: 'test.mutation.trace', type: 2, handler: (_x: unknown, p: { tag: string; subUnitId: string }) => { rlog.push(`${p.tag}@${wbOf(r).getSheetBySheetId(p.subUnitId) ? 'present' : 'gone'}`); return true; } });
        editor(r).apply(ops);
        expect(rlog).toEqual(alog);
        expect(state(replay(before, ops))).toBe(state(ed.model));
        expect(ops.filter((o) => o.t === 'exclusive').map((o) => (o as { sheet?: string }).sheet)).toEqual([undefined]);
    });
});

describe('R5A-B4 / REQ-AD65: the repair of sheet names (N1, N2, N5)', () => {
    for (const other of ['sheet1', 'SHEET1', 'sHeEt1']) {
        it(`N1: a sheet renamed to an empty name while another is called ${other}: it takes the name the model makes free`, async () => {
            const d = data({ s1: {}, s2: {} });
            ((d.sheets as JsonObject).s1 as JsonObject).name = other;
            const a = start(d);
            const ed = editor(a);
            const before = cloneBook(ed.model);
            a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: 's2', name: '' });
            await pause();
            const ops = ed.flush();
            const r = fresh(before);
            editor(r).apply(ops);
            expect(shownNames(a)).toEqual(shownNames(r));
            expect(state(replay(before, ops))).toBe(state(ed.model));
            expect(shownNames(a)[1]).toBe('Sheet11');
        });
    }

    it('N2: a renamed sheet whose own name is taken again is numbered within 255 characters', async () => {
        const d = data({ s1: {}, s2: {}, s3: {} });
        ((d.sheets as JsonObject).s1 as JsonObject).name = 'A';
        ((d.sheets as JsonObject).s2 as JsonObject).name = 'Q'.repeat(255);
        ((d.sheets as JsonObject).s3 as JsonObject).name = 'C';
        const a = start(d);
        const ed = editor(a);
        const before = cloneBook(ed.model);
        const rename = (id: string, name: string) => a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: id, name });
        rename('s1', 'q'.repeat(255));
        rename('s3', 'a');
        await pause();
        const ops = ed.flush();
        expect(opsInvalid(before, ops)).toBe(null);
        const r = fresh(before);
        editor(r).apply(ops);
        for (const n of shownNames(a)) expect(n.length >= 1 && n.length <= 255, `name of ${n.length} characters`).toBe(true);
        expect(shownNames(a)).toEqual(shownNames(r));
        expect(state(replay(before, ops))).toBe(state(ed.model));
        expect(new Set(shownNames(a).map((n) => n.toLowerCase())).size).toBe(3);
    });

    it('N5: two sheets renamed in one gap to names that differ in case only: the first keeps its new name, the other goes back', async () => {
        const a = start(data({ s1: {}, s2: {} }));
        const ed = editor(a);
        const before = cloneBook(ed.model);
        const rename = (id: string, name: string) => a.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: id, name });
        rename('s1', 'x');
        rename('s2', 'X');
        await pause();
        const ops = ed.flush();
        expect(opsInvalid(before, ops)).toBe(null);
        const r = fresh(before);
        editor(r).apply(ops);
        expect(shownNames(a)).toEqual(shownNames(r));
        expect(state(replay(before, ops))).toBe(state(ed.model));
        expect(shownNames(a)).toEqual(['x', 'S2']);
    });
});

describe('R5A-B4 / REQ-AD69: load (M4, M5, A25)', () => {
    it('M4: a sheet order whose first entry names no sheet', async () => {
        // Univer's own controllers throw for such data inside rxjs subscriptions, which report it a task later
        // (ASM-AD27; see adapters.r4.raw.test.ts): that is Univer's, before any adapter code runs. It is collected
        // here, so that it does not surface in a later test, and nothing else is accepted.
        const own: unknown[] = [];
        rxjsConfig.onUnhandledError = (e: unknown) => {
            own.push(e);
        };
        try {
            const h = start(data({ s1: { cellData: { 0: { 0: { v: 'a', t: 1 } } } }, s2: {} }, { sheetOrder: ['ghost', 's1', 's2'] }));
            const ed = editor(h);
            const doc = documentOf(h);
            expect(tryRun(() => ed.load(doc))).toBe(null);
            expect(wbOf(h).getSheetOrders()).toEqual(['s1', 's2']);
            expect(viewDiff(viewOf(h), viewOf(fresh(doc)))).toEqual([]);
            await calm();
        } finally {
            rxjsConfig.onUnhandledError = null;
        }
        expect(own.filter((e) => !(e instanceof TypeError && e.message.includes("reading 'getSheetId'"))).map(String)).toEqual([]);
    });

    it('M5 / ASM-AD32: a sheet replaced at the second stage while a formula on another sheet refers to it: the formula plugin rewrites nothing (the second matchRaw is gone)', async () => {
        // s2's tab colour is a raw form the model reads otherwise, and this Univer does not write tab colours: matchRaw
        // cannot fix s2 in place, so it is replaced whole after matchRaw (REQ-AD69 step 4)
        const h = start(data({ s1: { cellData: { 0: { 0: { f: '=S2!A1+1' } } } }, s2: { tabColor: 5, cellData: { 0: { 0: { v: 1, t: 2 } } } } }), { formula: true });
        const ed = new UniverEditor(skipping(h, 'sheet.mutation.set-tab-color'), { undo: 'never' });
        editors.push(ed);
        await calm();
        const target = documentOf(h);
        const s2 = wbOf(h).getSheetBySheetId('s2');
        const removed: string[] = [];
        const d = h.commands.onCommandExecuted((info) => {
            if (info.id === 'sheet.mutation.remove-sheet') removed.push((info.params as { subUnitId: string }).subUnitId);
        });
        expect(tryRun(() => ed.load(target))).toBe(null);
        d.dispose();
        expect(removed, 's2 was replaced').toContain('s2');
        expect(wbOf(h).getSheetBySheetId('s2')).not.toBe(s2);
        expect(raw(h, 0, 0)?.f).toBe('=S2!A1+1');
        await calm();
        expect(raw(h, 0, 0)?.v).toBe(2);
        expect(ed.flush()).toEqual([]);
        expect(state(readBook(h))).toBe(state(target));
    });

    it('A25: cells, rows and columns beyond the counts are dropped in place; the sheet is not replaced (REQ-AD61)', () => {
        const h = start(data({ s1: { rowCount: 4, columnCount: 3, cellData: { 0: { 0: { v: 'in', t: 1 }, 5: { v: 'right', t: 1 } }, 7: { 1: { v: 'below', t: 1 } } }, rowData: { 9: { h: 40 } }, columnData: { 8: { w: 90 } } } }));
        const ed = editor(h);
        const ws = wbOf(h).getSheetBySheetId('s1');
        const doc = documentOf(h);
        expect(tryRun(() => ed.load(doc))).toBe(null);
        expect(wbOf(h).getSheetBySheetId('s1'), 'not replaced').toBe(ws);
        expect(raw(h, 0, 5)).toBe(undefined);
        expect(raw(h, 7, 1)).toBe(undefined);
        expect(Object.keys(ws.getRowManager().getRowData())).toEqual([]);
        expect(Object.keys(ws.getColumnManager().getColumnData())).toEqual([]);
        // and it does not come back when the sheet grows
        ed.apply([{ t: 'rows.insert', sheet: 's1', at: 4, n: 6 }, { t: 'cols.insert', sheet: 's1', at: 3, n: 6 }]);
        expect(raw(h, 7, 1)).toBe(undefined);
        expect(raw(h, 0, 5)).toBe(undefined);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// After the round-6 protocol fix (FOLLOWUP-REFUSED item 2): no unbounded spread in capture (05 REQ-P32): REQ-AD83
// ---------------------------------------------------------------------------------------------------------------

/**
 * A handle whose `beforeCommandExecuted` hands the test the listener capture registers, so that the test can announce
 * mutations to capture as Univer does between the before-listeners and the report of a non-awaited `executeCommand`
 * (ASM-AD1), without Univer's own cost of that many commands in flight (its execution stack is searched for each one).
 */
function announcing(h: Headless): { handle: UniverHandle; announce: (info: ICommandInfo) => void } {
    const real = h.commands;
    const listeners: CommandListener[] = [];
    const commands = new Proxy(real, {
        get: (target, key) => {
            if (key === 'beforeCommandExecuted') {
                return (l: CommandListener) => {
                    listeners.push(l);
                    return target.beforeCommandExecuted(l);
                };
            }
            const v = Reflect.get(target, key, target) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
    });
    const announce = (info: ICommandInfo) => {
        for (const l of listeners) l(info, {});
    };
    return { handle: { unitId: h.unitId, commands, instances: h.instances }, announce };
}

/** more than a call takes as arguments on this engine (about 124 000, V8 13.6) */
const BEYOND_ARGS = 150_000;

describe('REQ-AD83 / LIM-61 / LIM-64 / LIM-AD21: capture spreads no array whose length the application decides into a call', () => {
    // the reports of that many mutations are not delivered: each costs capture a pass over those in flight (LIM-AD21,
    // LIM-64), about 25 s for all of them; their registration is linear (REQ-AD83)
    it(`flush with ${BEYOND_ARGS} unnamed mutations announced and not reported yet: no capture failure; what was captured before them is handed out, nothing after`, () => {
        const h = fresh(book(1, 4, 4));
        h.commands.registerCommand({ id: 'test.mutation.noop', type: 2, handler: () => true });
        const { handle, announce } = announcing(h);
        const ed = new UniverEditor(handle, { undo: 'never', later: () => undefined });
        editors.push(ed);
        h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(0, 0), value: { v: 'first' } });
        for (let i = 0; i < BEYOND_ARGS; i++) announce({ id: 'test.mutation.noop', type: 2, params: { unitId: 'wb', subUnitId: 's1', i } });
        let ops: Op[] = [];
        expect(tryRun(() => (ops = ed.flush()))).toBe(null);
        expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        expect(ed.capture.dirty, 'the announced mutations still wait for their reports').toBe(true);
        expect(tryRun(() => (ops = ed.flush()))).toBe(null);
        expect(ops).toEqual([]);
    });

    it(`appendAll appends ${BEYOND_ARGS} items in order (settleMerges: no Univer sequence reaches that many operations)`, () => {
        const into = ['a'];
        const items = Array.from({ length: BEYOND_ARGS }, (_, i) => `x${i}`);
        expect(tryRun(() => appendAll(into, items))).toBe(null);
        expect(into.length).toBe(BEYOND_ARGS + 1);
        expect([into[0], into[1], into[BEYOND_ARGS]]).toEqual(['a', 'x0', `x${BEYOND_ARGS - 1}`]);
        appendAll(into, []);
        expect(into.length).toBe(BEYOND_ARGS + 1);
    });
});

void MAX_COLS;
