/**
 * Round 23 of the Univer adapters (docs/reviews/2026-12-17-r23-triage-adapters.md), each shape as the reviewers checked
 * it: the author, another client, a joiner and a fresh Univer of the model show the same at rest, a peer's operations
 * included.
 *
 *  - R23A-A3 (REQ-AD221, ASM-AD162): a quoted sheet name that holds `!`. The engine splits a reference at its first `!`:
 *    `'a!b'!A1` reads the sheet `'a`, cell BA1. The reading took the sheet `a!b`, cell A1, and a write to `'a`!BA1 was
 *    judged unread (A's p06). Such a name now reads as a sheet the workbook does not have: everything;
 *  - R23A-B1 (REQ-AD222): the members of a group whose formula cells REQ-AD144 all hides kept the results the hidden
 *    formula computed (B's p01, T1: a host renames the sheet a primary names in another case; k01, T3: three formula
 *    cells with one `si` and a host rename). They are taken away with the primary's;
 *  - R23A-B2, the display (REQ-AD223, ASM-AD163): the formula plugin's own write after MoveRowsCommand (and InsertRowCommand
 *    under a whole-column range with one `$`) sets a primary's `si` to null; its members kept their old results (B's s01,
 *    n01). The loss of the members' formulas is LIM-AD74 (10 LIM-238 item 4);
 *  - R23A-A2, R22A-B4 (REQ-AD224): a host write of a cell that is formula content and no formula (`{f:'B1'}`, `{f:'='}`, a
 *    bare `{si}`) over a value: Univer kept the value, which the model does not hold (A's p04, B's q-m03);
 *  - R23A-A1 (REQ-AD225, ASM-AD164): a member whose `f` is a text and no formula, whose group's result stops being a
 *    reference without a formula written (a peer's `sheet.remove`, `sheet.set` name, `rows.insert`, `rows.move`; a host
 *    value write under OFFSET, CHOOSE, INDIRECT): Univer dropped the engine's result and the old one stayed (A's p02, p03).
 *
 * At the end, the killers of the reviewers' surviving mutants that round 23 showed to matter (A's m09, m15; B's z10, z11).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { InsertRowCommand, MoveRowsCommand, SetRangeValuesCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet, precheckOps, validateOps } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { formulaReads, Unread } from '../src/univer/reads';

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
const txt = (v: string) => ({ v, t: 1 });
type Cells = Record<number, Record<number, unknown>>;
const shown = (h: Headless, sheet: string, r: number, c: number) => h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId(sheet)?.getCell(r, c)?.v;
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const setCell = (s: Side, sheet: string, r: number, c: number, cell: unknown) =>
    s.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: at(r, c), value: { [r]: { [c]: cell } } });
const rename = (s: Side, sheet: string, name: string) => s.h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: sheet, name });
const cellsSet = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;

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
/** A's books: Tab1 with H1..H6 the powers of 2 and `cells`, Tab2 with `tab2`; with `array`, `=SEQUENCE(2)` at Tab2!J1. */
function aBook(cells: Cells, array: boolean, tab2: Cells = {}): Book {
    const t1: Cells = {};
    for (let r = 0; r < 6; r++) t1[r] = { 7: num(2 ** r) };
    for (const [r, row] of Object.entries(cells)) for (const [c, x] of Object.entries(row)) (t1[Number(r)] ??= {})[Number(c)] = x;
    const t2 = structuredClone(tab2);
    if (array) (t2[0] ??= {})[9] = { f: '=SEQUENCE(2)' };
    return bookOf([{ id: 's1', name: 'Tab1', cells: t1 }, { id: 's2', name: 'Tab2', cells: t2 }]);
}
/** B's books: Tab1, 'Tab 2', Tab3, values where (r + c + i) % 3 is not 0 in rows 0-15 and columns 0-9; with `array`, `=SEQUENCE(2)` at 'Tab 2'!I15. */
function bBook(array: boolean, rows = 24): Book {
    const b = emptyBook();
    b.props.name = 'B';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = num(((r * 5 + c * 3 + i) % 9) + 1);
        if (array && id === 's2') (d[14] ??= {})[8] = { f: '=SEQUENCE(2)' };
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: rows, columnCount: 14, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}

/** a peer's operations, applied on A and B (no host); or a host's commands on B, whose operations A applies */
type Step = { peer: Op[] } | { host: (b: Side) => Promise<unknown> };

/**
 * The reviewers' flow: A and B load `model`; each step is a peer's operations (applied on A and B) or B's host commands
 * (A applies B's operations); after the steps before the last, a joiner C loads what the server holds; the last step is
 * then applied on C as well. The differences at rest before the last step (A, B, C) and after it.
 */
async function play(model: Book, steps: Step[]): Promise<{ before: string[]; after: string[]; sides: Side[] }> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    await rest(A, B);
    const one = async (s: Step, others: Side[]) => {
        if ('peer' in s) {
            expect([validateOps(s.peer), precheckOps(B.ed.model, s.peer)], 'the model accepts the peer\'s operations').toEqual([null, null]);
            for (const x of [B, ...others]) x.ed.apply(structuredClone(s.peer));
        } else {
            await s.host(B);
            await rest(B);
            const ops = B.ed.flush();
            for (const x of others) x.ed.apply(structuredClone(ops));
        }
    };
    for (const s of steps.slice(0, -1)) {
        await one(s, [A]);
        await rest(A, B);
    }
    const C = joiner(cloneBook(A.ed.model), 'C');
    await rest(A, B, C);
    const before = await compareSides([A, B, C]);
    if (steps.length) await one(steps[steps.length - 1]!, [A, C]);
    await rest(A, B, C);
    return { before, after: await compareSides([A, B, C]), sides: [A, B, C] };
}

describe('R23A-A3: a quoted sheet name that holds `!` reads everything (`formulaReads`) [REQ-AD221, ASM-AD162, LIM-AD70]', () => {
    const NAMES = new Map([['Tab1', 's1'], ['a!b', 's2'], ["'a", 's3'], ['Tab 4', 's4']]);
    for (const f of ["='a!b'!A1+0", "=SUM('a!b'!A1:B2)", "='x!y z'!B2+0", "=Tab1!H1+'a!b'!A1", "='a!b'!A:A"]) {
        it(`${f}: everything`, () => {
            expect(formulaReads(f, 's1', NAMES)).toBe('all');
        });
    }
    it("control: a quoted name with no `!` ('Tab 4'!B2), and a `!` in a text only, read as before", () => {
        expect(formulaReads("='Tab 4'!B2+0", 's1', NAMES)).toEqual([{ sheet: 's4', r0: 1, r1: 1, c0: 1, c1: 1, fixed: [false, false, false, false] }]);
        expect(formulaReads('=Tab1!H1&"\'x!y\'!A1"', 's1', NAMES)).toEqual([{ sheet: 's1', r0: 0, r1: 0, c0: 7, c1: 7, fixed: [false, false, false, false] }]);
    });

    // A's p06 (2): the names made by Univer's own rename command; B writes 'a!BA1, which the engine reads for D1
    const p06 = (array: boolean): Book => {
        const t2: Cells = { 0: { 0: num(1), 1: num(2) }, 1: { 0: num(4), 1: num(8) } };
        if (array) (t2[3] ??= {})[9] = { f: '=SEQUENCE(2)' };
        return bookOf([
            { id: 's1', name: 'Tab1', cells: { 0: { 3: { f: "='a!b'!A1+0" } } } },
            { id: 's2', name: 'Tab2', cells: t2 },
            { id: 's3', name: 'Tab3', rows: 20, cols: 60, cells: { 0: { 52: num(1000), 53: num(2000) }, 1: { 1: num(16), 52: num(4000) } } },
        ]);
    };
    for (const array of [false, true]) {
        it(`A's p06 (2): B renames Tab2 to a!b and Tab3 to 'a with Univer's command, a joiner, B writes 'a!BA1${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
            const { before, after, sides } = await play(p06(array), [
                {
                    host: async (b) => {
                        expect(await rename(b, 's2', 'a!b')).toBe(true);
                        expect(await rename(b, 's3', "'a")).toBe(true);
                    },
                },
                { host: (b) => setCell(b, 's3', 0, 52, num(5000)) },
            ]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's1', 0, 3))).toEqual([5000, 5000, 5000]);
        }, 120_000);
        it(`the same by a peer's operations only (sheet.set names, cells.set 'a!BA1)${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
            const { before, after } = await play(p06(array), [
                { peer: [{ t: 'sheet.set', sheet: 's2', props: { name: 'a!b' } }, { t: 'sheet.set', sheet: 's3', props: { name: "'a" } }] as unknown as Op[] },
                { peer: [cellsSet('s3', { 0: { 52: num(5000) } })] },
            ]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
});

describe('R23A-B1: the members of a group whose formula cells are all hidden show no result (`hideKept`) [REQ-AD222, REQ-AD144, REQ-AD90]', () => {
    // B's p01 (T1): the host types the group on 'Tab 2' with a sheet name in another case, then renames Tab1
    const T1: Array<[string, string, 'rename' | 'raw']> = [
        ['tab1 (lower case), the host renames Tab1 to Tab9', '=SUM(tab1!$B$1:$E$8)', 'rename'],
        ["'TAB1' (upper case, quoted), the host renames Tab1 to Tab9", "=SUM('TAB1'!B1:E8)", 'rename'],
        ['Tab1 (the same case), a peer renames Tab1 with a sheet.set (no formula rewritten)', '=SUM(Tab1!$B$1:$E$8)', 'raw'],
    ];
    for (const [what, f, how] of T1) {
        for (const array of [false, true]) {
            it(`B's p01 (T1): the host types 'Tab 2'!E15 {${f}, si g2}, G15 {si g2}; ${what}${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
                const { before, after, sides } = await play(bBook(array), [
                    { host: (b) => setCell(b, 's2', 14, 4, { f, si: 'g2' }) },
                    { host: (b) => setCell(b, 's2', 14, 6, { si: 'g2' }) },
                    how === 'raw' ? { peer: [{ t: 'sheet.set', sheet: 's1', props: { name: 'Tab9' } }] as unknown as Op[] } : { host: (b) => rename(b, 's1', 'Tab9') },
                ]);
                expect(before).toEqual([]);
                expect(after).toEqual([]);
                expect(sides.map((s) => shown(s.h, 's2', 14, 6)), 'the member').toEqual([undefined, undefined, undefined]);
            }, 120_000);
        }
    }
    it("T1 with a text member: 'Tab 2'!E15 {=SUM(tab1!$B$1:$E$8), si g2}, G15 {si g2}, H15 {f:'B1', si g2} (no formula: the group's formula cell is E15 alone); the host renames Tab1 to Tab9: the same at rest", async () => {
        const { before, after, sides } = await play(bBook(false), [
            { host: (b) => setCell(b, 's2', 14, 4, { f: '=SUM(tab1!$B$1:$E$8)', si: 'g2' }) },
            { host: (b) => setCell(b, 's2', 14, 6, { si: 'g2' }) },
            { host: (b) => setCell(b, 's2', 14, 7, { f: 'B1', si: 'g2' }) },
            { host: (b) => rename(b, 's1', 'Tab9') },
        ]);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => [shown(s.h, 's2', 14, 6), shown(s.h, 's2', 14, 7)]), 'the members').toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined]]);
    }, 120_000);
    it("control: two plain formulas (no group), tab1 (lower case), the host renames Tab1 to Tab9: the same at rest", async () => {
        const { before, after } = await play(bBook(false), [
            { host: (b) => setCell(b, 's2', 14, 4, { f: '=SUM(tab1!$B$1:$E$8)' }) },
            { host: (b) => setCell(b, 's2', 14, 6, { f: '=SUM(tab1!$B$1:$E$8)' }) },
            { host: (b) => rename(b, 's1', 'Tab9') },
        ]);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
    }, 120_000);

    // B's k01 (T3, seed 125): three formula cells with one `si` (the model takes them, 02 REQ-M49), the host renames Tab1
    const F1 = '=Tab1!H1*2';
    const F2 = '=LEN("it\'s ""q"" #REF! \'")+SUM(tab1!D$5:G$8)';
    const F3 = '=LEN("it\'s ""q"" #REF! \'")+SUM(tab1!A3:H11)';
    for (const [name, array] of [['#N/A', false], ['Tab9', false], ["it's", false], ['#N/A', true]] as Array<[string, boolean]>) {
        it(`B's k01 (T3): a peer writes Tab3!E4 {${F1}, si g1} and I4 {F2, si g1}, the host G12 {F3, si g1}, then renames Tab1 to ${name}${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
            const { before, after } = await play(bBook(array), [
                { peer: [cellsSet('s2', { 14: { 8: num(3) } })] },
                { peer: [cellsSet('s3', { 3: { 4: { f: F1, si: 'g1' }, 8: { f: F2, si: 'g1' } } })] },
                { host: (b) => setCell(b, 's3', 11, 6, { f: F3, si: 'g1' }) },
                { host: (b) => rename(b, 's1', name) },
            ]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
    it("control: a group of which one formula cell is hidden and another is not keeps its members' results, through a later calculation that does not compute them", async () => {
        const { before, after, sides } = await play(bBook(false), [
            { peer: [cellsSet('s2', { 14: { 4: { f: '=SUM(tab1!$B$1:$E$8)', si: 'g2' }, 6: { si: 'g2' }, 8: { f: '=SUM(Tab3!$B$1:$E$8)', si: 'g2' } } })] },
            { host: (b) => rename(b, 's1', 'Tab9') },
            { host: (b) => setCell(b, 's3', 19, 0, num(5)) },
        ]);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => typeof shown(s.h, 's2', 14, 6)), 'the member computes from I15').toEqual(['number', 'number', 'number']);
    }, 120_000);
});

describe('R23A-B2: a primary whose `si` the formula plugin\'s own write takes away leaves its members no result [REQ-AD223, ASM-AD163, REQ-AD90, LIM-AD74]', () => {
    const MOVE = (sheet: string, from: number, to: number) => (b: Side) => {
        const ROW = (x: number) => ({ startRow: x, endRow: x, startColumn: 0, endColumn: 13, rangeType: 1 });
        return b.h.commands.executeCommand(MoveRowsCommand.id, { unitId: 'wb', subUnitId: sheet, range: ROW(from), fromRange: ROW(from), toRange: ROW(to) });
    };
    const INSERT = (sheet: string, row: number) => (b: Side) =>
        b.h.commands.executeCommand(InsertRowCommand.id, { unitId: 'wb', subUnitId: sheet, range: { startRow: row, endRow: row, startColumn: 0, endColumn: 13, rangeType: 1 }, direction: 0, cellValue: {} });
    // B's s01 (seed 1157): a group on Tab3, the host moves rows on 'Tab 2', a sheet the group neither reads nor is on
    for (const f of ['=B1', '=1+1', '=SUM(Tab1!A1:B2)']) {
        for (const sheet of ['s2', 's3']) {
            it(`B's s01: a peer writes Tab3!A6 {si g4}, H8 {${f}, si g4}; the host moves row 8 of ${sheet} to row 6: the same at rest`, async () => {
                const { before, after } = await play(bBook(false), [
                    { peer: [cellsSet('s3', { 5: { 0: { si: 'g4' } } })] },
                    { peer: [cellsSet('s3', { 7: { 7: { f, si: 'g4' } } })] },
                    { host: MOVE(sheet, 7, 5) },
                ]);
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
    // B's n01 (seed 376): a whole-column range with `$` on one end, the host inserts a row on the sheet it reads
    for (const [f, mr, mc] of [['=COUNTA(Tab1!$G:H)', 15, 1], ['=COUNTA(Tab1!H:$G)', 15, 1], ['=COUNTA(Tab1!$G:H)', 15, 7]] as Array<[string, number, number]>) {
        it(`B's n01: a peer writes 'Tab 2'!${String.fromCharCode(65 + mc)}${mr + 1} {si g3}, E11 {${f}, si g3}; the host inserts row 3 of Tab1: the same at rest`, async () => {
            const { before, after } = await play(bBook(false), [
                { peer: [cellsSet('s2', { [mr]: { [mc]: { si: 'g3' } } })] },
                { peer: [cellsSet('s2', { 10: { 4: { f, si: 'g3' } } })] },
                { host: INSERT('s1', 2) },
            ]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
    // LIM-AD74 (10 LIM-238 item 4): the formulas of the members are lost, in the model, for every client and every later load
    const modelCell = (b: Book, sheet: string, r: number, c: number) => (b.sheets.get(sheet)?.cells.get(r)?.get(c) as { c?: unknown } | undefined)?.c ?? null;
    for (const array of [false, true]) {
        it(`LIM-AD74: after the host's MoveRowsCommand on 'Tab 2', the primary Tab3!H8 is a plain formula in the model and its member A6 computes nothing${array ? ', an array in the workbook' : ''} (as on a bare Univer)`, async () => {
            const { after, sides } = await play(bBook(array), [
                { peer: [cellsSet('s3', { 5: { 0: { si: 'g4' } } })] },
                { peer: [cellsSet('s3', { 7: { 7: { f: '=1+1', si: 'g4' } } })] },
                { host: MOVE('s2', 7, 5) },
            ]);
            expect(after).toEqual([]);
            expect(sides.map((s) => [modelCell(s.ed.model, 's3', 7, 7), modelCell(s.ed.model, 's3', 5, 0)])).toEqual(Array(3).fill([{ f: '=1+1' }, { si: 'g4' }]));
            expect(sides.map((s) => shown(s.h, 's3', 5, 0))).toEqual([undefined, undefined, undefined]);
        }, 120_000);
    }
    it('control: a group whose primary keeps its `si` (=COUNTA(Tab1!G:H), no `$`), the host inserts row 3 of Tab1: the member computes, the same at rest', async () => {
        const { before, after, sides } = await play(bBook(false), [
            { peer: [cellsSet('s2', { 15: { 1: { si: 'g3' } } })] },
            { peer: [cellsSet('s2', { 10: { 4: { f: '=COUNTA(Tab1!G:H)', si: 'g3' } } })] },
            { host: INSERT('s1', 2) },
        ]);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => typeof shown(s.h, 's2', 15, 1))).toEqual(['number', 'number', 'number']);
    }, 120_000);
});

describe('R23A-A2, R22A-B4: a host write of formula content that is no formula over a value leaves no value (`ownResults`) [REQ-AD224, ASM-AD36, ASM-AD153]', () => {
    // A's p04: Tab1 F1 =H2*10 reads H2 (the value 2); group g: D1 {=H1, si g}, D2 {si g}, D3 {si g}
    const P04 = aBook({ 0: { 5: { f: '=H2*10' }, 3: { f: '=H1', si: 'g' } }, 1: { 3: { si: 'g' } }, 2: { 3: { si: 'g' } } }, false);
    const WRITES: Array<[string, number, number, Record<string, unknown>]> = [
        ["H2 {f:'B1'}", 1, 7, { f: 'B1' }],
        ["H2 {f:'='}", 1, 7, { f: '=' }],
        ["H2 {f:'B1', si:'zz'}", 1, 7, { f: 'B1', si: 'zz' }],
        ["H2 {si:'zz'}", 1, 7, { si: 'zz' }],
        ["H2 {si:'zz', v:9, t:2}", 1, 7, { si: 'zz', v: 9, t: 2 }],
        ["D2 (a member) {f:'B1', si:'g'}", 1, 3, { f: 'B1', si: 'g' }],
        ["D2 (a member) {f:'B1'}", 1, 3, { f: 'B1' }],
        ["control: H2 {f:'=H3'}", 1, 7, { f: '=H3' }],
        ['control: H2 {v:9}', 1, 7, num(9)],
    ];
    for (const [what, r, c, cell] of WRITES) {
        it(`A's p04: B's host writes ${what}: the same at rest`, async () => {
            const { before, after } = await play(P04, [{ host: (b) => setCell(b, 's1', r, c, cell) }]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
        // the model takes no value with formula content (02 `normContent`): a peer cannot send `{si, v}`
        if ('v' in cell && 'si' in cell) continue;
        it(`A's p04: a peer writes ${what}: the same at rest`, async () => {
            const { before, after } = await play(P04, [{ peer: [cellsSet('s1', { [r]: { [c]: cell } })] }]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
    // B's q-m03 (R22A-B4): the host writes Tab3!J16 (the value 6) as a member of a group with no primary
    for (const [what, cell, array] of [['{si:g2}', { si: 'g2' }, false], ['{si:g2, v:9, t:2}', { si: 'g2', v: 9, t: 2 }, false], ['{si:g2}', { si: 'g2' }, true]] as Array<[string, Record<string, unknown>, boolean]>) {
        it(`B's q-m03: the host writes Tab3!J16 (a value) as ${what}, no primary${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
            const { before, after, sides } = await play(bBook(array), [{ host: (b) => setCell(b, 's3', 15, 9, cell) }]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's3', 15, 9))).toEqual([undefined, undefined, undefined]);
        }, 120_000);
    }
    it('control: the host writes Tab3!J16 as {si:g2} where Tab3!C3 {=A1+1, si g2} is its primary: the member computes', async () => {
        const { before, after, sides } = await play(bBook(false), [
            { peer: [cellsSet('s3', { 2: { 2: { f: '=A1+1', si: 'g2' } } })] },
            { host: (b) => setCell(b, 's3', 15, 9, { si: 'g2' }) },
        ]);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => typeof shown(s.h, 's3', 15, 9))).toEqual(['number', 'number', 'number']);
    }, 120_000);
});

describe('R23A-A1: a text member whose group\'s result stops being a reference shows none (`droppedResults`) [REQ-AD225, ASM-AD164, ASM-AD159, REQ-AD219]', () => {
    // A's p02: Tab1 D1 {f, si g}, D2 {f:'B1', si g} (a text member), D3 {si g}; Tab2 H1..H3
    const TAB2: Cells = { 0: { 7: num(100) }, 1: { 7: num(200) }, 2: { 7: num(400) } };
    const p02 = (f: string, array: boolean) => aBook({ 0: { 3: { f, si: 'g' } }, 1: { 3: { f: 'B1', si: 'g' } }, 2: { 3: { si: 'g' } } }, array, TAB2);
    for (const array of [false, true]) {
        for (const [what, ops] of [
            ['a peer removes Tab2 (sheet.remove)', [{ t: 'sheet.remove', sheet: 's2', index: 1 }]],
            ['a peer renames Tab2 (sheet.set name)', [{ t: 'sheet.set', sheet: 's2', props: { name: 'Gone' } }]],
        ] as Array<[string, unknown[]]>) {
            it(`A's p02 (1)-(2): D1 =Tab2!H1; ${what}${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
                const { before, after } = await play(p02('=Tab2!H1', array), [{ peer: ops as Op[] }]);
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
    // A's p02 (4)-(5): D3 {=H2, si g} the formula, D2 {f:'B1', si g} (offset -1: =H1, a reference), D4 {si g}
    const p45 = (array: boolean) => aBook({ 2: { 3: { f: '=H2', si: 'g' } }, 1: { 3: { f: 'B1', si: 'g' } }, 3: { 3: { si: 'g' } } }, array, { 0: { 7: num(100) } });
    for (const array of [false, true]) {
        for (const [what, ops] of [
            ['a peer inserts 5 rows at row 3 (rows.insert)', [{ t: 'rows.insert', sheet: 's1', at: 2, n: 5 }]],
            ['a peer moves row 3 below row 12 (rows.move)', [{ t: 'rows.move', sheet: 's1', from: 2, n: 1, to: 12 }]],
        ] as Array<[string, unknown[]]>) {
            it(`A's p02 (4)-(5): ${what}${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
                const { before, after } = await play(p45(array), [{ peer: ops as Op[] }]);
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
    // A's p03: the host writes a value that turns the group's result for the text member from a reference to something else
    const P03: Array<[string, Cells, number, number, unknown]> = [
        ['=OFFSET(H1,G1,0), B writes G2 = -5', { 0: { 3: { f: '=OFFSET(H1,G1,0)', si: 'g' } } }, 1, 6, num(-5)],
        ['=CHOOSE(G1,H1,5), B writes G2 = 2', { 0: { 3: { f: '=CHOOSE(G1,H1,5)', si: 'g' }, 6: num(1) }, 1: { 6: num(1) }, 2: { 6: num(1) } }, 1, 6, num(2)],
        ['=INDIRECT(G1), B writes G2 = "nowhere"', { 0: { 3: { f: '=INDIRECT(G1)', si: 'g' }, 6: txt('H1') }, 1: { 6: txt('H2') }, 2: { 6: txt('H3') } }, 1, 6, txt('nowhere')],
        ['control: =OFFSET(H1,H6,0), B writes H6 = 40', { 0: { 3: { f: '=OFFSET(H1,H6,0)', si: 'g' } } }, 5, 7, num(40)],
        ['control: =IFERROR(H1,0), B writes H1 = #N/A', { 0: { 3: { f: '=IFERROR(H1,0)', si: 'g' } } }, 0, 7, { f: '=NA()' }],
    ];
    for (const [what, extra, r, c, cell] of P03) {
        for (const array of [false, true]) {
            it(`A's p03: D2 {f:'B1', si g}, D1 ${what}${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
                const model = aBook({ ...structuredClone(extra), 1: { ...(extra[1] ?? {}), 3: { f: 'B1', si: 'g' } }, 2: { ...(extra[2] ?? {}), 3: { si: 'g' } } }, array);
                const { before, after } = await play(model, [{ host: (b) => setCell(b, 's1', r, c, cell) }]);
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
            it(`the same value written by a peer: D1 ${what}${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
                const model = aBook({ ...structuredClone(extra), 1: { ...(extra[1] ?? {}), 3: { f: 'B1', si: 'g' } }, 2: { ...(extra[2] ?? {}), 3: { si: 'g' } } }, array);
                const { before, after } = await play(model, [{ peer: [cellsSet('s1', { [r]: { [c]: cell } })] }]);
                expect(before).toEqual([]);
                expect(after).toEqual([]);
            }, 120_000);
        }
    }
    it('a reference result is written as before: D1 =OFFSET(H1,G1,0), B writes G2 = 1 (D2 reads H3)', async () => {
        const model = aBook({ 0: { 3: { f: '=OFFSET(H1,G1,0)', si: 'g' } }, 1: { 3: { f: 'B1', si: 'g' } }, 2: { 3: { si: 'g' } } }, false);
        const { before, after, sides } = await play(model, [{ host: (b) => setCell(b, 's1', 1, 6, num(1)) }]);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
        expect(sides.map((s) => shown(s.h, 's1', 1, 3))).toEqual([4, 4, 4]);
    }, 120_000);
});

describe('the reviewers\' surviving mutants (A\'s m09; B\'s z10, z11 killed here; A\'s m15 equivalent since round 23, its shapes kept) [REQ-AD219, REQ-AD125, ASM-AD153]', () => {
    // A's p09: two groups with text members; B writes the formula of one of them only
    for (const array of [false, true]) {
        it(`A's m09 (p09): groups g (D1 =H1, D2 {f:'B1'}) and h (E1 =H1, E2 {f:'B1'}, E3 {si}); B writes D1 {=H1, si g}, then H2 = 7${array ? ', an array in the workbook' : ''}: the text member of h keeps what it shows`, async () => {
            const model = aBook({ 0: { 3: { f: '=H1', si: 'g' }, 4: { f: '=H1', si: 'h' } }, 1: { 3: { f: 'B1', si: 'g' }, 4: { f: 'B1', si: 'h' } }, 2: { 4: { si: 'h' } } }, array, { 0: { 7: num(100) } });
            const { before, after, sides } = await play(model, [
                { host: (b) => setCell(b, 's1', 0, 3, { f: '=H1', si: 'g' }) },
                { host: (b) => setCell(b, 's1', 1, 7, num(7)) },
            ]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's1', 1, 4)), 'E2').toEqual([7, 7, 7]);
        }, 120_000);
    }
    // A's m15 (heads of REQ-AD125 from formula text only) killed only by p04's shape, which REQ-AD224 now covers on its own;
    // in these shapes (and the record's probe `m15-heads`) the engine computes the members anew when the group's last formula
    // cell becomes a member, and REQ-AD225 takes away what a text member is left with: kept as regression tests of the heads
    for (const [what, cell] of [["{f:'B1', si:'g'}", { f: 'B1', si: 'g' }], ["{f:'=', si:'g'}", { f: '=', si: 'g' }]] as Array<[string, Record<string, unknown>]>) {
        it(`A's m15 shape: group g with two formula cells (D1 =H1, D3 =H3*2; D2 {si g} computes from D3), B writes D3 as ${what}: D2 computes from D1, the same at rest`, async () => {
            const model = aBook({ 0: { 3: { f: '=H1', si: 'g' } }, 1: { 3: { si: 'g' } }, 2: { 3: { f: '=H3*2', si: 'g' } } }, false);
            const { before, after, sides } = await play(model, [{ host: (b) => setCell(b, 's1', 2, 3, cell) }]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's1', 1, 3)), 'D2').toEqual([2, 2, 2]);
        }, 120_000);
    }
    it("A's m15 shape (p04): B's host writes H2 (a value read by F1) as {f:'B1', si:'zz'}: the same at rest", async () => {
        const model = aBook({ 0: { 5: { f: '=H2*10' } } }, false);
        const { before, after } = await play(model, [{ host: (b) => setCell(b, 's1', 1, 7, { f: 'B1', si: 'zz' }) }]);
        expect(before).toEqual([]);
        expect(after).toEqual([]);
    }, 120_000);
    // B's t04 (z10): a text `f` with a `=` that does not start with one is no formula (core `isFormulaString`)
    for (const [text, who, array] of [['B1=1', 'peer', false], ['x=y', 'peer', false], ['B1=1', 'host', false], ['B1=1', 'peer', true], ['B1', 'peer', false]] as Array<[string, 'peer' | 'host', boolean]>) {
        it(`B's z10 (t04): Tab3 D5 {f:'${text}', si g}, D6 {f:'B1', si g}, D7 {si g}, D4 {=H1, si g}; the ${who} rewrites D4 to =H1+1${array ? ', an array in the workbook' : ''}: the same at rest`, async () => {
            const { before, after } = await play(bBook(array, 40), [
                { peer: [cellsSet('s3', { 4: { 3: { f: text, si: 'g' } }, 5: { 3: { f: 'B1', si: 'g' } }, 6: { 3: { si: 'g' } } })] },
                { peer: [cellsSet('s3', { 3: { 3: { f: '=H1', si: 'g' } } })] },
                who === 'peer' ? { peer: [cellsSet('s3', { 3: { 3: { f: '=H1+1', si: 'g' } } })] } : { host: (b) => setCell(b, 's3', 3, 3, { f: '=H1+1', si: 'g' }) },
            ]);
            expect(before).toEqual([]);
            expect(after).toEqual([]);
        }, 120_000);
    }
    it("B's z11: a cell {f:'B1=1'} is no formula, and reads nothing: a value written to B1 is unread (`Unread.unread`)", async () => {
        const d: Cells = {};
        for (let r = 0; r < 10; r++) for (let c = 0; c < 6; c++) (d[r] ??= {})[c] = num(r + c);
        d[8]![4] = { f: 'B1=1' };
        const A = joiner(bookOf([{ id: 's1', name: 'S1', cols: 8, cells: d }]), 'A');
        await rest(A);
        const cap = (A.ed as unknown as { capture: { h: never; arrays: never } }).capture;
        expect(new Unread().unread(cap.h, 's1', { 0: { 1: num(4242) } }, cap.arrays)).toBe(true);
        d[8]![4] = { f: '=B1=1' };
        const A2 = joiner(bookOf([{ id: 's1', name: 'S1', cols: 8, cells: d }]), 'A2');
        await rest(A2);
        const cap2 = (A2.ed as unknown as { capture: { h: never; arrays: never } }).capture;
        expect(new Unread().unread(cap2.h, 's1', { 0: { 1: num(4242) } }, cap2.arrays), 'control: =B1=1 reads B1').toBe(false);
    }, 120_000);
});
