/**
 * Round 22 of the Univer adapters (docs/reviews/2026-12-17-r22-triage-adapters.md), the reads of REQ-AD211 and the
 * members of shared formulas, each shape as the reviewers checked it: the author, another client, a joiner and a fresh
 * Univer of the model show the same at rest, a peer's operations included.
 *
 *  - R22A-A1 (REQ-AD217, ASM-AD157): a whole-row or whole-column range is one range in the engine (`unionBy`): after its
 *    two ends are sorted, the start is anchored by the `$` of the end written first and the end by the `$` of the end
 *    written second (the first's when the second has none). `5:$3` and `F:$D` in a member moved its start, which the
 *    reading took for anchored: a write the member read was judged unread and REQ-AD127 put the old value back
 *    (A's q01, q03). A cell range's ends move each by its own `$` before they are sorted (the reading kept that);
 *  - R22A-A2, R22A-B1 (REQ-AD218, ASM-AD158): a quoted sheet name and a text are read in one pass, each whole, as the
 *    engine's lexer reads them: a `"` inside a quoted name is no text, an error literal inside one is no error. Before,
 *    every `"…"` of the whole formula was taken out first and `'a"'!H1+'a"'!B1` was read as `'a""'!B1` (A's q04, q05;
 *    B's t02, t04);
 *  - R22A-A3 (REQ-AD219, ASM-AD153, ASM-AD159): a group's cell counts as its formula (`orphanResults`, `membersOf`) only
 *    when its `f` is formula text (`{f:'=', si}`, `{f:'B1', si}` are members); a member whose `f` is a text but no
 *    formula has its cached result taken away when its group's formula is written (Univer writes such a member's result
 *    only from a reference, so the result of the formula of before stayed). A's q07, q07b;
 *  - R22A-A4 (REQ-AD220, ASM-AD160): a sheet is looked up as the engine looks it up, by its exact name first, then by the
 *    runtime's lower case (`toLocaleLowerCase()`), the first sheet in the workbook's order. The Turkish runtime of A's
 *    q13 is in `adapters.r22b.test.ts` (its own worker: it replaces `String.prototype.toLocaleLowerCase`).
 *
 * The engine's own faults that round 22 found (R22A-B2, R22A-B9, R22A-B3: LIM-AD71 to LIM-AD73, 10 LIM-238) are pinned
 * at the end, as they are, on a bare Univer: a client cannot be asked to show what its own engine does not compute.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { SetRangeValuesCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet, precheckOps, validateOps } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { formulaReads } from '../src/univer/reads';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed already
        }
    }
});

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function joiner(book: Book, name: string): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
    open.push(ed);
    ed.onDirty(() => {});
    ed.load(cloneBook(book));
    return { h, ed, name };
}

async function compareSides(sides: Side[], max = 4): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    const { h: o, run } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    if (!run.converged) out.push(`(oracle: ${run.passes} passes, not converged)`);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), max)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), max)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}

const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h));
const num = (v: number) => ({ v, t: 2 });
type Cells = Record<number, Record<number, unknown>>;
const shown = (h: Headless, sheet: string, r: number, c: number) => h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId(sheet)?.getCell(r, c)?.v;
const setCells = (s: Side, sheet: string, cells: Cells) => {
    const rows = Object.keys(cells).map(Number);
    const cols = Object.values(cells).flatMap((row) => Object.keys(row).map(Number));
    return s.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: { startRow: Math.min(...rows), endRow: Math.max(...rows), startColumn: Math.min(...cols), endColumn: Math.max(...cols) }, value: cells });
};

interface SheetSpec {
    id: string;
    name: string;
    rows?: number;
    cols?: number;
    cells: Cells;
}
function bookOf(sheets: SheetSpec[]): Book {
    const raw: Record<string, unknown> = {};
    for (const s of sheets) raw[s.id] = { id: s.id, name: s.name, rowCount: s.rows ?? 20, columnCount: s.cols ?? 12, cellData: s.cells };
    return extractBook({ id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: sheets.map((s) => s.id), sheets: raw } as never);
}
/** With `array`, `=SEQUENCE(2)` at the last sheet's J1: every edit a formula reads brings a run of the stable result (REQ-AD122 item 2). */
function withArray(sheets: SheetSpec[], array: boolean): SheetSpec[] {
    const out = structuredClone(sheets);
    if (array) (out[out.length - 1]!.cells[0] ??= {})[9] = { f: '=SEQUENCE(2)' };
    return out;
}

/**
 * The reviewers' flow (A's q03, q05): A and B load `model`; B's host writes `setup` (or a peer's operations `peer` are
 * applied on A and B: no host on either); a joiner C loads what the server holds now; B's host writes `write` (or a
 * peer's `peerWrite`), A and C only apply. The differences at rest after the setup and after the write.
 */
async function flow(model: Book, o: { setup?: (b: Side) => Promise<unknown>; peer?: Op[]; write?: (b: Side) => Promise<unknown>; peerWrite?: Op[] }): Promise<{ before: string[]; after: string[]; sides: Side[] }> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    await rest(A, B);
    if (o.setup) {
        await o.setup(B);
        await rest(B);
        A.ed.apply(B.ed.flush());
    }
    if (o.peer) {
        expect([validateOps(o.peer), precheckOps(A.ed.model, o.peer)], 'the model accepts the peer\'s operations').toEqual([null, null]);
        A.ed.apply(structuredClone(o.peer));
        B.ed.apply(structuredClone(o.peer));
    }
    await rest(A, B);
    const C = joiner(cloneBook(A.ed.model), 'C');
    await rest(A, B, C);
    const before = await compareSides([A, B, C]);
    if (o.write) {
        await o.write(B);
        await rest(B);
        const ops = B.ed.flush();
        A.ed.apply(ops);
        C.ed.apply(ops);
    }
    if (o.peerWrite) for (const s of [A, B, C]) s.ed.apply(structuredClone(o.peerWrite));
    await rest(A, B, C);
    return { before, after: await compareSides([A, B, C]), sides: [A, B, C] };
}

const NAMES = new Map([['Tab1', 's1'], ['Tab2', 's2']]);
type Fixed = [boolean, boolean, boolean, boolean];
const read = (f: string, names: ReadonlyMap<string, string> = NAMES) => {
    const x = formulaReads(f, 's1', names);
    return x === 'all' ? 'all' : x.map((g) => ({ sheet: g.sheet, r0: g.r0, r1: g.r1, c0: g.c0, c1: g.c1, fixed: g.fixed }));
};
const INF = Number.POSITIVE_INFINITY;

describe('R22A-A1: a whole-row or whole-column range is anchored as the engine anchors it (`formulaReads`) [REQ-AD217, ASM-AD157, ASM-AD154]', () => {
    // [formula, rows or columns of the range, the anchors: start then end]
    const ROWS: Array<[string, number, number, boolean, boolean]> = [
        ['=SUM(5:$3)', 2, 4, false, true],
        ['=SUM(3:$5)', 2, 4, false, true],
        ['=SUM($5:3)', 2, 4, true, true],
        ['=SUM($3:5)', 2, 4, true, true],
        ['=SUM(5:3)', 2, 4, false, false],
        ['=SUM($5:$3)', 2, 4, true, true],
        ['=SUM(5:$5)', 4, 4, false, false],
        ['=SUM($5:5)', 4, 4, true, true],
    ];
    for (const [f, r0, r1, a, b] of ROWS) {
        it(`rows ${f}: the start ${a ? 'anchored' : 'moves'}, the end ${b ? 'anchored' : 'moves'}`, () => {
            expect(read(f)).toEqual([{ sheet: 's1', r0, r1, c0: 0, c1: INF, fixed: [a, true, b, true] as Fixed }]);
        });
    }
    const COLS: Array<[string, number, number, boolean, boolean]> = [
        ['=SUM(Tab1!F:$D)', 3, 5, false, true],
        ['=SUM(D:$F)', 3, 5, false, true],
        ['=SUM($F:D)', 3, 5, true, true],
        ['=SUM(F:D)', 3, 5, false, false],
        ['=SUM(F:$F)', 5, 5, false, false],
    ];
    for (const [f, c0, c1, a, b] of COLS) {
        it(`columns ${f}: the start ${a ? 'anchored' : 'moves'}, the end ${b ? 'anchored' : 'moves'}`, () => {
            expect(read(f)).toEqual([{ sheet: 's1', r0: 0, r1: INF, c0, c1, fixed: [true, a, true, b] as Fixed }]);
        });
    }
    it('a cell range moves each end by its own `$`, then sorts them (as before): =SUM(H5:$H$3), rows H3 anchored and H5 moving, the column of H5 moving and of $H$3 anchored', () => {
        expect(read('=SUM(H5:$H$3)')).toEqual([{ sheet: 's1', r0: 2, r1: 4, c0: 7, c1: 7, fixed: [true, false, false, true] as Fixed }]);
    });

    // A's q03: the peer B writes the group with Univer's command, a joiner C, B writes the cell only the member reads
    const B_COL: Cells = {};
    for (let r = 0; r < 10; r++) B_COL[r] = { 1: num(2 ** r) };
    const ROW1: Cells = { 0: {} };
    for (let c = 0; c < 12; c++) ROW1[0]![c] = num(2 ** c);
    const SHAPES: Array<[string, SheetSpec[], string, Cells, [string, number, number]]> = [
        ['whole rows: C9 {=SUM(5:$3), si g}, C8 {si g}; B3, read by C8 alone', [{ id: 's1', name: 'Tab1', rows: 20, cols: 4, cells: B_COL }, { id: 's2', name: 'Tab2', cells: {} }], 's1', { 7: { 2: { si: 'g' } }, 8: { 2: { f: '=SUM(5:$3)', si: 'g' } } }, ['s1', 1, 1]],
        ['whole columns: Tab2!F1 {=SUM(Tab1!F:$D), si g}, Tab2!E1 {si g}; Tab1!C1', [{ id: 's1', name: 'Tab1', rows: 4, cols: 12, cells: ROW1 }, { id: 's2', name: 'Tab2', cells: {} }], 's2', { 0: { 4: { si: 'g' }, 5: { f: '=SUM(Tab1!F:$D)', si: 'g' } } }, ['s1', 0, 2]],
    ];
    for (const [what, sheets, groupSheet, group, [ws, wr, wc]] of SHAPES) {
        for (const array of [false, true]) {
            it(`A's q03, ${what}${array ? ', an array in the workbook' : ''}: B's host writes, A and the joiner apply; the same at rest`, async () => {
                const { before, after } = await flow(bookOf(withArray(sheets, array)), { setup: (b) => setCells(b, groupSheet, group), write: (b) => setCells(b, ws, { [wr]: { [wc]: num(1000) } }) });
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
            it(`${what}${array ? ', an array in the workbook' : ''}: a peer's operations alone`, async () => {
                const cells: Record<string, Record<string, { c: unknown }>> = {};
                for (const [r, row] of Object.entries(group)) for (const [c, x] of Object.entries(row)) (cells[r] ??= {})[c] = { c: x };
                const { before, after } = await flow(bookOf(withArray(sheets, array)), {
                    peer: [{ t: 'cells.set', sheet: groupSheet, cells } as unknown as Op],
                    peerWrite: [{ t: 'cells.set', sheet: ws, cells: { [wr]: { [wc]: { c: num(1000) } } } } as unknown as Op],
                });
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
});

describe('R22A-A2, R22A-B1: quoted sheet names and texts are read in one pass, each whole (`formulaReads`) [REQ-AD218, ASM-AD158]', () => {
    const QN = new Map([['Tab1', 's1'], ['Tab2', 's2'], ['a"', 's3'], ['a""', 's4'], ['a"b"c', 's5'], ['a""c', 's6'], ['#N/A', 's7'], ['0', 's8'], ["it's", 's9']]);
    const cell = (sheet: string, r: number, c: number) => ({ sheet, r0: r, r1: r, c0: c, c1: c, fixed: [false, false, false, false] as Fixed });
    const CASES: Array<[string, string, ReturnType<typeof read>]> = [
        ["A's q04: a `\"` in two quoted names (sheets a\" and a\"\" both there)", `='a"'!H1+'a"'!B1`, [cell('s3', 0, 7), cell('s3', 0, 1)]],
        ["B's t02: two `\"` in one quoted name (sheets a\"b\"c and a\"\"c)", `='a"b"c'!D4`, [cell('s5', 3, 3)]],
        ['an error literal in a quoted name reads everything (a `#` is never read)', `='#N/A'!H1*1`, 'all'],
        ['a text holding a `\'` before a quoted name', `="x'"&'a"'!B1`, [cell('s3', 0, 1)]],
        ['a doubled `\'` in a quoted name', `='it''s'!A1`, [cell('s9', 0, 0)]],
        ['a text holding a quoted name is a text', `=LEN("'a""'!B1")+Tab2!A1`, [cell('s2', 0, 0)]],
        ["A's q04: an INDIRECT between two quoted names is still seen", `='a"'!B1+INDIRECT("Tab2!H3")+'a"'!B1`, 'all'],
        ['an error literal outside the quotes is a value', `=IFERROR(#N/A,'a"'!B1)`, [cell('s3', 0, 1)]],
        ['a quoted name not closed reads everything', `='a"!B1`, 'all'],
        ['a text not closed reads everything', `='a"'!B1&"x`, 'all'],
    ];
    for (const [what, f, want] of CASES) it(`${what}: ${f}`, () => expect(read(f, QN)).toEqual(want));

    // A's q05: the peer B renames two sheets with Univer's own command; a joiner C; B writes the sheet the formula reads
    const VALUES: Cells = {};
    for (let r = 0; r < 4; r++) VALUES[r] = { 1: num(10 + r), 7: num(2 ** r) };
    for (const [what, f, n2, n3] of [
        ['quotes in sheet names', `='a"'!H1+'a"'!B1`, 'a"', 'a""'],
        ['two quotes in one sheet name', `='a"b"c'!H1*1`, 'a"b"c', 'a""c'],
        ['an error literal in a sheet name', `='#N/A'!H1*1`, '#N/A', '0'],
    ] as Array<[string, string, string, string]>) {
        for (const array of [false, true]) {
            it(`A's q05, ${what}: ${f}, B renames Tab2 and Tab3 to ${n2} and ${n3}, a joiner, B writes ${n2}!H1${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
                const sheets = withArray([{ id: 's1', name: 'Tab1', cells: { 0: { 3: { f } } } }, { id: 's2', name: 'Tab2', cells: structuredClone(VALUES) }, { id: 's3', name: 'Tab3', cells: structuredClone(VALUES) }], array);
                const { before, after } = await flow(bookOf(sheets), {
                    setup: async (b) => {
                        expect(await b.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's2', name: n2 })).toBe(true);
                        expect(await b.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's3', name: n3 })).toBe(true);
                    },
                    write: (b) => setCells(b, 's2', { 0: { 7: num(1000) } }),
                });
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
    for (const array of [false, true]) {
        it(`B's t02, a peer's operations alone: sheets a"b"c and a""c, Zed!A1 ='a"b"c'!D4, a peer writes a"b"c!D4${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
            const sheets = withArray([{ id: 'sx', name: 'a"b"c', cells: { 3: { 3: num(21) } } }, { id: 'sy', name: 'a""c', cells: { 3: { 3: num(33) } } }, { id: 'sz', name: 'Zed', cells: {} }], array);
            const { before, after } = await flow(bookOf(sheets), {
                peer: [{ t: 'cells.set', sheet: 'sz', cells: { 0: { 0: { c: { f: `='a"b"c'!D4` } } } } } as unknown as Op],
                peerWrite: [{ t: 'cells.set', sheet: 'sx', cells: { 3: { 3: { c: num(12345) } } } } as unknown as Op],
            });
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
});

describe('R22A-A3: a cell of a group is its formula only when its `f` is formula text (`orphanResults`, `membersOf`) [REQ-AD219, REQ-AD90, REQ-AD125, ASM-AD153, ASM-AD159]', () => {
    const H: Cells = { 0: { 1: num(7), 7: num(1) }, 1: { 1: num(8), 7: num(2) }, 2: { 1: num(9), 7: num(4) } };
    const tabs = (cells: Cells, array: boolean) => bookOf(withArray([{ id: 's1', name: 'Tab1', cells }, { id: 's2', name: 'Tab2', cells: {} }], array));
    const merge = (a: Cells, b: Cells): Cells => {
        const out = structuredClone(a);
        for (const [r, row] of Object.entries(b)) for (const [c, x] of Object.entries(row)) (out[Number(r)] ??= {})[Number(c)] = x;
        return out;
    };
    // A's q07: the group's only cell with a formula written by a peer with an `f` that is no formula text
    for (const [what, d1] of [
        ["{f:'=', si:'g'}", { f: '=', si: 'g' }],
        ["{f:'B1', si:'g'}", { f: 'B1', si: 'g' }],
        ["control: {f:'=H1*10', si:'g'}", { f: '=H1*10', si: 'g' }],
    ] as Array<[string, Record<string, unknown>]>) {
        for (const array of [false, true]) {
            it(`A's q07: a peer writes D1, the group's only formula, as ${what}${array ? ', an array in the workbook' : ''}: its members show what a fresh Univer shows`, async () => {
                const model = tabs(merge(H, { 0: { 3: { f: '=H1', si: 'g' } }, 1: { 3: { si: 'g' } }, 2: { 3: { si: 'g' } } }), array);
                const { before, after } = await flow(model, { peer: [{ t: 'cells.set', sheet: 's1', cells: { 0: { 3: { c: d1 } } } } as unknown as Op] });
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
    // A's q07b: a member whose `f` is a text but no formula, and a peer rewrites the group's formula
    for (const [what, d2] of [
        ["D2 {f:'=', si:'g'}", { f: '=', si: 'g' }],
        ["D2 {f:'B1', si:'g'}", { f: 'B1', si: 'g' }],
        ["control: D2 {si:'g'}", { si: 'g' }],
    ] as Array<[string, Record<string, unknown>]>) {
        for (const [now, label] of [['=H1*10', 'computed'], ['=B1', 'a reference (Univer writes its result)']] as const) {
            it(`A's q07b: ${what}, a peer rewrites D1 =H1 to ${now} (${label}): the same at rest`, async () => {
                const model = tabs(merge(H, { 0: { 3: { f: '=H1', si: 'g' } }, 1: { 3: d2 }, 2: { 3: { si: 'g' } } }), false);
                const { before, after } = await flow(model, { peer: [{ t: 'cells.set', sheet: 's1', cells: { 0: { 3: { c: { f: now, si: 'g' } } } } } as unknown as Op] });
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
        it(`${what}: B's host rewrites D1 with its own si (FRange.setValue({f, si}), REQ-AD125), A and the joiner apply; the same at rest`, async () => {
            const model = tabs(merge(H, { 0: { 3: { f: '=H1', si: 'g' } }, 1: { 3: d2 }, 2: { 3: { si: 'g' } } }), false);
            const { before, after } = await flow(model, { write: (b) => setCells(b, 's1', { 0: { 3: { f: '=H1*10', si: 'g' } } }) });
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
    // the host writes a cell that holds a value as a member whose `f` is a text: Univer's command keeps the old value
    // (the model does not: formula content holds no value), and the write itself names the group with an `f`
    for (const [what, d2] of [["{f:'=', si:'g'}", { f: '=', si: 'g' }], ["{f:'B1', si:'g'}", { f: 'B1', si: 'g' }]] as Array<[string, Record<string, unknown>]>) {
        for (const array of [false, true]) {
            it(`B's host writes D2 (a value) as ${what}, the group's formula =H1 in D1${array ? ', an array in the workbook' : ''}: its old value goes, the same at rest`, async () => {
                const model = tabs(merge(H, { 0: { 3: { f: '=H1', si: 'g' } }, 1: { 3: num(55) }, 2: { 3: { si: 'g' } } }), array);
                const { before, after } = await flow(model, { write: (b) => setCells(b, 's1', { 1: { 3: d2 } }) });
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
    // only the members lose their cached result: a second cell of the group with a formula of its own (the one its members
    // compute, the last in the engine's order, ASM-AD153) keeps its result
    it("a member {f:'=', si:'g'} between two cells of the group with formulas; a peer rewrites the first: the second keeps its result, the same at rest", async () => {
        const model = tabs(merge(H, { 0: { 3: { f: '=H1', si: 'g' } }, 1: { 3: { f: '=', si: 'g' } }, 2: { 3: { f: '=H3*2', si: 'g' } }, 3: { 3: { si: 'g' } } }), false);
        const { before, after, sides } = await flow(model, { peer: [{ t: 'cells.set', sheet: 's1', cells: { 0: { 3: { c: { f: '=H1*10', si: 'g' } } } } } as unknown as Op] });
        expect(before).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => [shown(s.h, 's1', 0, 3), shown(s.h, 's1', 2, 3)]), 'D1, D3').toEqual([[10, 8], [10, 8], [10, 8]]);
    }, 120_000);
});

describe('R22A-A4: a sheet is looked up as the engine looks it up (`formulaReads`, `indexOf`) [REQ-AD220, ASM-AD160, REQ-AD197]', () => {
    const cell = (sheet: string) => [{ sheet, r0: 0, r1: 0, c0: 7, c1: 7, fixed: [false, false, false, false] as Fixed }];
    it('the exact name first, before a name the same in lower case', () => {
        expect(read("='TAB'!H1", new Map([['tab', 's1'], ['TAB', 's2']]))).toEqual(cell('s2'));
        expect(read("='tab'!H1", new Map([['TAB', 's2'], ['tab', 's1']]))).toEqual(cell('s1'));
    });
    it('else the first sheet in the workbook\'s order whose name is the same in lower case', () => {
        expect(read("='Tab'!H1", new Map([['tab', 's1'], ['TAB', 's2']]))).toEqual(cell('s1'));
        expect(read("='Tab'!H1", new Map([['TAB', 's2'], ['tab', 's1']]))).toEqual(cell('s2'));
    });
    it('in the default runtime, `I` is `i`: sheets ı and i, =\'I\'!H1 reads i (the Turkish runtime: adapters.r22b)', () => {
        expect('I'.toLocaleLowerCase()).toBe('i');
        expect(read("='I'!H1", new Map([['Tab1', 's1'], ['ı', 's3'], ['i', 's4']]))).toEqual(cell('s4'));
    });
    it('a name the workbook does not hold reads everything (as before)', () => {
        expect(read("='Nope'!H1", NAMES)).toBe('all');
    });
});

/**
 * The engine's own faults of round 22 (the diagnosis of R22A-B9, R22A-B2, R22A-B3, `.review-scratch/r22-adapters-fix/
 * probes/d01-bare.test.ts`): replayed on a bare Univer (no adapters, the same unitId, locale and plugins), the live Univer
 * shows a value a fresh Univer of its own model does not. The clients present show what their engine computed; a joiner
 * shows the stable result (LIM-AD71, LIM-AD72, LIM-AD73; 10 LIM-238). Pinned as they are: when Univer computes these as a
 * fresh Univer does, these tests fail and the limitations go.
 */
describe('LIM-AD71 to LIM-AD73 (10 LIM-238): the engine\'s own incremental faults with shared formulas, on a bare Univer [ASM-AD161, ASM-AD159]', () => {
    const TRIGGER = 'formula.mutation.set-trigger-formula-calculation-start';
    const RESET = { v: null, t: null, f: null, si: null, p: null, ref: null, xf: null, ft: null, fd: null };
    function bBook(rows: number, extra: Record<string, Cells> = {}): Book {
        const b = emptyBook();
        b.props.name = 'B';
        for (const [i, id] of ['s1', 's2', 's3'].entries()) {
            const d: Cells = {};
            for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = { v: ((r * 5 + c * 3 + i) % 9) + 1, t: 2 };
            for (const [r, row] of Object.entries(extra[id] ?? {})) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
            b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: rows, columnCount: 14, cellData: d } as never));
            b.order.push(id);
        }
        return b;
    }
    async function bare(book: Book): Promise<Headless> {
        const h = headless(cloneBook(book), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        await engineSettled([h]);
        h.commands.syncExecuteCommand(TRIGGER, { forceCalculation: true }, { onlyLocal: true });
        await engineSettled([h]);
        return h;
    }
    const peer = (h: Headless, sheet: string, r: number, c: number, cell: Record<string, unknown>) =>
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: sheet, cellValue: { [r]: { [c]: { ...RESET, ...cell } } }, isOverrideStyle: true }, { fromCollab: true });
    const tell = (h: Headless, sheet: string, r: number, c: number) =>
        h.commands.syncExecuteCommand(TRIGGER, { dirtyRanges: [{ unitId: 'wb', sheetId: sheet, range: { startRow: r, endRow: r, startColumn: c, endColumn: c } }] }, { onlyLocal: true });
    async function fresh(h: Headless, sheet: string, r: number, c: number): Promise<unknown> {
        const { h: o } = await stableFresh(readBook(h));
        open.push(o);
        return shown(o, sheet, r, c);
    }

    it('LIM-AD71 (R22A-B9): a member whose moved range runs past its anchored end (=SUM(Tab1!B12:$C$4), the member 13 rows below) is not computed again when a cell of its range is written', async () => {
        const h = await bare(bBook(40, { s2: { 0: { 7: { f: '=SUM(Tab1!B12:$C$4)', si: 'g3' } }, 13: { 7: { si: 'g3' } } } }));
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 11, endRow: 11, startColumn: 1, endColumn: 1 }, value: { 11: { 1: num(124) } } });
        await engineSettled([h]);
        expect([shown(h, 's2', 13, 7), await fresh(h, 's2', 13, 7)], 'the live bare Univer keeps the old sum; a fresh one adds the 124').toEqual([81, 205]);
    }, 120_000);

    it('LIM-AD72 (R22A-B2): a member whose moved range holds itself keeps its old error when its group\'s formula gives another (#REF! to #NAME?), the members told (REQ-AD125)', async () => {
        const h = await bare(bBook(24));
        peer(h, 's3', 10, 3, { si: 'g2' });
        peer(h, 's3', 3, 6, { f: "=MAX('Tab 2'!$B$2:B11,Tab1!H$6)", si: 'g2' });
        tell(h, 's3', 10, 3);
        await engineSettled([h]);
        peer(h, 's3', 9, 6, { f: "=MAX(H12:G$11,'Tab 2'!C$3)", si: 'g2' });
        tell(h, 's3', 10, 3);
        await engineSettled([h]);
        expect([shown(h, 's3', 10, 3), await fresh(h, 's3', 10, 3)]).toEqual(['#REF!', '#NAME?']);
    }, 120_000);

    it('LIM-AD73 (R22A-B3): a member whose `f` is a text but no formula: Univer drops its result, and a reader computed later reads nothing where a fresh Univer reads the member\'s value', async () => {
        const h = await bare(bBook(24));
        peer(h, 's3', 11, 3, { f: '=B10*2', si: 'g2' });
        await engineSettled([h]);
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's3', range: { startRow: 3, endRow: 3, startColumn: 6, endColumn: 6 }, value: { 3: { 6: { f: '=', si: 'g2' } } } });
        await engineSettled([h]);
        peer(h, 's1', 2, 4, { f: '=SUM(Tab3!$C9:H4)' });
        await engineSettled([h]);
        expect([shown(h, 's3', 3, 6), shown(h, 's1', 2, 4), await fresh(h, 's1', 2, 4)]).toEqual([undefined, 111, 115]);
    }, 120_000);
});
