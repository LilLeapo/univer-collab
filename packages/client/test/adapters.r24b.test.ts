/**
 * Round 24 of the Univer adapters, reviewer B's findings (docs/reviews/2026-12-17-r24-triage-adapters.md), each shape as
 * the reviewer checked it: the author, another client, a joiner and a fresh Univer of the model show the same at rest,
 * after each step, a peer's operations included.
 *
 *  - R24A-B1 (REQ-AD225, REQ-AD226, REQ-AD227; ASM-AD21, ASM-AD167): a text member of a group (`{f:'=', si}`,
 *    `{f:'B1', si}`) in the way of an array it blocks holds the engine's blank, which a fresh Univer shows. `droppedResults`
 *    cleared it as if it were a reference result of before (B's seed 509, its second step), and REQ-AD227 dropped the
 *    engine's copy of such a cell when the group had no primary (the seed's first step, in this round's fix);
 *  - R24A-B2 (REQ-AD228; ASM-AD168): the host moves a group's primary with MoveRange, undoes, redoes; Univer's own write
 *    had given a member a formula of its own, and the redo moves the primary out with its `si` and in without it, by a
 *    `move-range`: the author's engine was not told of the members, which kept the result of before (B's z01);
 *  - R24A-B3 (REQ-AD228): a formula cell leaves a group of several formula cells (a peer's write, the host's row move, a
 *    rename of a sheet to its own name, a plain formula written over it): the engine computes the members by the formula
 *    cell left (ASM-AD153), and a client that applied the write, or every client, was not told of them (B's seed 430, y02);
 *  - LIM-AD75 (10 LIM-239): the same leaving on a bare Univer, the formula cell left =#REF!: Univer alone keeps the
 *    member's result (B's y03), pinned as it is;
 *  - R24A-B4 (LIM-238, LIM-AD74): the trigger of LIM-AD74 as its corrected text says it (B's t04, the corrected
 *    predictions): the primaries in the moved rows, columns or rectangle, on every sheet, the columns (rows) bounded by
 *    the width (height) of the sheet the command acts on;
 *    MoveCols, MoveRange, InsertRangeMoveDown/Right and the row form under InsertCol trigger too; not every member loses
 *    its formula;
 *  - R24A-B5: killers of B's mutants y11, y22, y23, y24, y31, y32 (B's v01 shapes N1 to N5) and y01, y02 (B's q02: names
 *    with a `!` at either end) [REQ-AD223, REQ-AD224, REQ-AD225, REQ-AD222, REQ-AD221].
 *
 * Every step settles both ways (B's operations to A and A's to B) until two rounds bring none, each after a turn of the
 * event loop: a report that comes late (REQ-AD151) is waited for before the comparison (B's QB9). B's q02 shapes use B's
 * flow, a joiner that loads before the last step and takes it (`playJoined`).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { RedoCommand, UndoCommand } from '@univerjs/core';
import { InsertColCommand, InsertRangeMoveDownCommand, InsertRangeMoveRightCommand, InsertRowCommand, MoveColsCommand, MoveRangeCommand, MoveRowsCommand, SetRangeValuesCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet, precheckOps, validateOps } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';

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

const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h), 4000);
const turn = () => new Promise<void>((r) => setTimeout(r, 0));
const num = (v: number) => ({ v, t: 2 });
type Cells = Record<number, Record<number, unknown>>;
const shown = (h: Headless, sheet: string, r: number, c: number) => h.instances.getUnit<Workbook>('wb')?.getSheetBySheetId(sheet)?.getCell(r, c)?.v ?? null;
const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const ROW = (x: number, to = 13) => ({ startRow: x, endRow: x, startColumn: 0, endColumn: to, rangeType: 1 });
const COL = (x: number) => ({ startRow: 0, endRow: 23, startColumn: x, endColumn: x, rangeType: 2 });
const run = (s: Side, id: string, params?: Record<string, unknown>) => s.h.commands.executeCommand(id, params ? { unitId: 'wb', ...params } : undefined);
const setCell = (s: Side, sheet: string, r: number, c: number, cell: unknown) => run(s, SetRangeValuesCommand.id, { subUnitId: sheet, range: at(r, c), value: { [r]: { [c]: cell } } });
const setRow = (s: Side, sheet: string, r: number, c: number, cells: unknown[]) =>
    run(s, SetRangeValuesCommand.id, { subUnitId: sheet, range: { startRow: r, endRow: r, startColumn: c, endColumn: c + cells.length - 1 }, value: { [r]: Object.fromEntries(cells.map((x, i) => [c + i, x])) } });
const rename = (s: Side, sheet: string, name: string) => run(s, SetWorksheetNameCommand.id, { subUnitId: sheet, name });
const cellsSet = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;
const sheetSet = (sheet: string, name: string): Op => ({ t: 'sheet.set', sheet, props: { name } }) as unknown as Op;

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
/**
 * B's world: Tab1, 'Tab 2', Tab3 (s1, s2, s3), values where (r + c + i) % 3 is not 0 in rows 0-15 and columns 0-9; with
 * `array`, `=SEQUENCE(2)` at 'Tab 2'!I15 (s2 (14,8)); `extra` cells by sheet.
 */
function bBook(array: boolean, extra: Record<string, Cells> = {}, cols: number | Record<string, number> = 14, rows = 24): Book {
    const b = emptyBook();
    b.props.name = 'B';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = num(((r * 5 + c * 3 + i) % 9) + 1);
        if (array && id === 's2') (d[14] ??= {})[8] = { f: '=SEQUENCE(2)' };
        for (const [r, row] of Object.entries(extra[id] ?? {})) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: rows, columnCount: typeof cols === 'number' ? cols : (cols[id] ?? 14), cellData: d } as never));
        b.order.push(id);
    }
    return b;
}

/** a peer's operations, applied on A and B; or B's host commands, whose operations A applies */
type Step = { peer: Op[] } | { host: (b: Side) => unknown };

/** B's operations to A and A's to B, until two rounds in a row bring none, each after a turn of the event loop */
async function settle(A: Side, B: Side): Promise<void> {
    let quiet = 0;
    for (let i = 0; i < 12 && quiet < 2; i++) {
        expect(await rest(A, B), 'at rest').toBe(true);
        await turn();
        await turn();
        const fromB = B.ed.flush();
        if (fromB.length) A.ed.apply(structuredClone(fromB));
        const fromA = A.ed.flush();
        if (fromA.length) B.ed.apply(structuredClone(fromA));
        quiet = fromA.length || fromB.length ? 0 : quiet + 1;
    }
    expect(quiet, 'no operation left to pass').toBe(2);
}

/** every side's operations to the others, until two rounds in a row bring none, each after a turn of the event loop */
async function settleAll(sides: Side[]): Promise<void> {
    let quiet = 0;
    for (let i = 0; i < 12 && quiet < 2; i++) {
        expect(await rest(...sides), 'at rest').toBe(true);
        await turn();
        await turn();
        let any = false;
        for (const s of sides) {
            const ops = s.ed.flush();
            if (!ops.length) continue;
            any = true;
            for (const o of sides) if (o !== s) o.ed.apply(structuredClone(ops));
        }
        quiet = any ? 0 : quiet + 1;
    }
    expect(quiet, 'no operation left to pass').toBe(2);
}

/**
 * B's flow (the project's p06 flow): as `play`, but the joiner C loads what A's model holds before the last step and
 * takes the last step too (a peer's operations, or B's, which A and C apply); A, B, C compared before and after it.
 */
async function playJoined(model: Book, steps: Step[]): Promise<{ diffs: string[]; sides: Side[] }> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    await settle(A, B);
    const diffs: string[] = [];
    const take = async (s: Step, sides: Side[], i: number) => {
        if ('peer' in s) {
            expect([validateOps(s.peer), precheckOps(B.ed.model, s.peer)], 'the model accepts the peer\'s operations').toEqual([null, null]);
            for (const x of sides) x.ed.apply(structuredClone(s.peer));
        } else {
            expect(await s.host(B), `step ${i}: the host's command`).not.toBe(false);
        }
    };
    for (const [i, s] of steps.slice(0, -1).entries()) {
        await take(s, [A, B], i);
        await settle(A, B);
    }
    const C = joiner(cloneBook(A.ed.model), 'C');
    expect(await rest(A, B, C), 'at rest with the joiner').toBe(true);
    for (const d of await compareSides([A, B, C])) diffs.push(`joined: ${d}`);
    if (steps.length) {
        await take(steps[steps.length - 1]!, [A, B, C], steps.length - 1);
        await settleAll([A, B, C]);
        for (const d of await compareSides([A, B, C])) diffs.push(`last: ${d}`);
    }
    return { diffs: diffs.filter((d) => !d.includes('(oracle:')), sides: [A, B, C] };
}

/**
 * A and B load `model`; each step, then both settle and are compared with a fresh Univer of the model (`step i: …`);
 * after the last, a joiner C loads what A's model holds and the three are compared (`joined: …`).
 */
async function play(model: Book, steps: Step[]): Promise<{ diffs: string[]; sides: Side[] }> {
    const A = joiner(model, 'A');
    const B = joiner(model, 'B');
    await settle(A, B);
    const diffs = (await compareSides([A, B])).map((d) => `load: ${d}`);
    for (const [i, s] of steps.entries()) {
        if ('peer' in s) {
            expect([validateOps(s.peer), precheckOps(B.ed.model, s.peer)], 'the model accepts the peer\'s operations').toEqual([null, null]);
            for (const x of [A, B]) x.ed.apply(structuredClone(s.peer));
        } else {
            expect(await s.host(B), `step ${i}: the host's command`).not.toBe(false);
        }
        await settle(A, B);
        for (const d of await compareSides([A, B])) diffs.push(`step ${i}: ${d}`);
    }
    const C = joiner(cloneBook(A.ed.model), 'C');
    expect(await rest(A, B, C), 'at rest with the joiner').toBe(true);
    for (const d of await compareSides([A, B, C])) diffs.push(`joined: ${d}`);
    return { diffs: diffs.filter((d) => !d.includes('(oracle:')), sides: [A, B, C] };
}

describe('R24A-B1: the engine\'s blank on a text member in a blocked array\'s way stays (`droppedResults`, `keepResultsOnFormulas`) [REQ-AD225, REQ-AD226, REQ-AD227, ASM-AD21, ASM-AD167]', () => {
    // B's seed 509: 'Tab 2' holds =SEQUENCE(2) at (14,8), spilling into (15,8); a text member of g3 is written over the
    // spill cell, then the group's primary (2,0) {=SUM(Tab1!C1:E5), g3}: a scalar, which the sheets plugin drops on the
    // member (ASM-AD159). The member holds the engine's blank (ASM-AD21) before and after the primary
    const PRIMARY = cellsSet('s2', { 2: { 0: { f: '=SUM(Tab1!C1:E5)', si: 'g3' } } });
    const CASES: Array<[string, Record<string, unknown>, 'host' | 'peer', 'host' | 'peer' | 'none', boolean, unknown]> = [
        ["seed 509 as shrunk: the host writes {f:'=', si:'g3'} over the spill, a peer writes the primary", { f: '=', si: 'g3' }, 'host', 'peer', true, ''],
        ["the host writes {f:'B1', si:'g3'} over the spill, a peer writes the primary", { f: 'B1', si: 'g3' }, 'host', 'peer', true, ''],
        ["a peer writes {f:'=', si:'g3'} over the spill, the host writes the primary", { f: '=', si: 'g3' }, 'peer', 'host', true, ''],
        ["a peer writes {f:'B1', si:'g3'} over the spill and the primary", { f: 'B1', si: 'g3' }, 'peer', 'peer', true, ''],
        ["the host writes {f:'=', si:'g3'} over the spill, no primary (REQ-AD227's orphan: the engine's copy kept)", { f: '=', si: 'g3' }, 'host', 'none', true, ''],
        ["a peer writes {f:'B1', si:'g3'} over the spill, no primary", { f: 'B1', si: 'g3' }, 'peer', 'none', true, ''],
        ["control: a bare member {si:'g3'} over the spill, a peer writes the primary (its result, 0)", { si: 'g3' }, 'host', 'peer', true, 0],
        ["control: {f:'=', si:'g3'}, no array in the workbook", { f: '=', si: 'g3' }, 'host', 'peer', false, null],
    ];
    for (const [what, member, by, primary, array, expected] of CASES) {
        it(`B's seed 509: ${what}: the same at rest after each step`, async () => {
            const steps: Step[] = [by === 'host' ? { host: (b) => setCell(b, 's2', 15, 8, member) } : { peer: [cellsSet('s2', { 15: { 8: member } })] }];
            if (primary === 'peer') steps.push({ peer: [PRIMARY] });
            if (primary === 'host') steps.push({ host: (b) => setCell(b, 's2', 2, 0, { f: '=SUM(Tab1!C1:E5)', si: 'g3' }) });
            const { diffs, sides } = await play(bBook(array), steps);
            expect(diffs).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's2', 15, 8)), "'Tab 2'!I16").toEqual([expected, expected, expected]);
        }, 120_000);
    }
    // B's e01 seed 540 (step 3): a bare member {si:'g2'} written over the spill, g2 with a text member (14,3) {f:'B1'} and
    // no formula cell. The engine copies the member (`{ ...cell }`, ASM-AD21) and the merge types its blank; the copy keeps
    // to a group with a cell whose `f` is any text, as the other primaries are counted (the D1217 ruling on QB1). With no
    // such cell the member is an orphan whose copy goes (R8A-B2)
    const S540: Array<[string, 'host' | 'peer', Cells, unknown]> = [
        ["B's seed 540: a peer writes a bare {si:'g2'} over the spill, g2 having a text member (14,3) {f:'B1', si:'g2'} only", 'peer', { 14: { 3: { f: 'B1', si: 'g2' } } }, ''],
        ["the host writes the bare {si:'g2'} over the spill, g2 having a text member only", 'host', { 14: { 3: { f: 'B1', si: 'g2' } } }, ''],
        ["control: a peer writes the bare {si:'g2'}, g2 having no cell with an `f` (an orphan, R8A-B2)", 'peer', { 4: { 3: { si: 'g2' } } }, null],
    ];
    for (const [what, by, g2, expected] of S540) {
        it(`${what}: the same at rest after each step`, async () => {
            const steps: Step[] = [{ peer: [cellsSet('s2', g2)] }, by === 'host' ? { host: (b) => setCell(b, 's2', 15, 8, { si: 'g2' }) } : { peer: [cellsSet('s2', { 15: { 8: { si: 'g2' } } })] }];
            const { diffs, sides } = await play(bBook(true), steps);
            expect(diffs).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's2', 15, 8)), "'Tab 2'!I16").toEqual([expected, expected, expected]);
        }, 120_000);
    }
    // the member shows a reference over the spill cell, then the group's result turns into a scalar: round 24's
    // `droppedResults` cleared the reference and told the member (REQ-AD226), and the engine computed the blocked array
    // again with it, its blank back (ASM-AD167, observed); since round 25 the plugin's drop on the member that shows the
    // reference makes a run due (REQ-AD229), whose passes compute the array from no state as a fresh Univer does
    const x03 = (member: Record<string, unknown>): Book => {
        const t1: Cells = { 0: { 7: num(100), 10: num(1) }, 13: { 15: num(42) } };
        t1[2] = { 0: { f: '=CHOOSE($K$1,H1,5)', si: 'g' } };
        t1[14] = { 8: { f: '=SEQUENCE(2)' } };
        t1[15] = { 8: member };
        return bookOf([{ id: 's1', name: 'Tab1', cols: 20, cells: t1 }]);
    };
    for (const member of [{ f: 'B1', si: 'g' }, { f: '=', si: 'g' }]) {
        for (const who of ['host', 'peer'] as const) {
            it(`a text member ${JSON.stringify(member)} over the spill of =SEQUENCE(2) shows the reference P14 (42); ${who === 'host' ? 'the host' : 'a peer'} writes K1 = 2 (the result 5): the blank everywhere`, async () => {
                const step: Step = who === 'host' ? { host: (b) => setCell(b, 's1', 0, 10, num(2)) } : { peer: [cellsSet('s1', { 0: { 10: num(2) } })] };
                const { diffs, sides } = await play(x03(member), [step]);
                expect(diffs).toEqual([]);
                expect(sides.map((s) => shown(s.h, 's1', 15, 8)), 'I16').toEqual(['', '', '']);
            }, 120_000);
        }
    }
});

describe('R24A-B2: the host moves a primary with MoveRange, undoes and redoes: the members are told (`engineAfter`, a `move-range`) [REQ-AD228, REQ-AD223, REQ-AD90, ASM-AD168]', () => {
    // B's z01: g4 on Tab3: primary (7,7), members (5,0), (6,6), (9,2). With an unneeded quote in the primary's sheet name
    // the formula plugin gives (5,0) a formula of its own (=SUM(#REF!), its `si` kept, ASM-AD168): after the redo the
    // members compute by it
    const z01 = (f: string, text: boolean): Book => bBook(false, { s3: { 5: { 0: { si: 'g4' } }, 6: { 6: text ? { f: 'B1', si: 'g4' } : { si: 'g4' } }, 7: { 7: { f, si: 'g4' } }, 9: { 2: { si: 'g4' } } } });
    const MOVE = { subUnitId: 's3', fromSubUnitId: 's3', toSubUnitId: 's3', fromRange: at(7, 7), toRange: at(10, 9) };
    const CASES: Array<[string, string, boolean, unknown]> = [
        ["B's z01: =SUM('tab1'!B2:C4), a text member (6,6)", "=SUM('tab1'!B2:C4)", true, '#REF!'],
        ["=SUM('tab1'!B2:C4), (6,6) a bare member", "=SUM('tab1'!B2:C4)", false, '#REF!'],
        ["=SUM('Tab1'!B2:C4), a text member", "=SUM('Tab1'!B2:C4)", true, '#REF!'],
        ['control: =SUM(Tab1!B2:C4) (no second formula cell: the members are orphans, REQ-AD223)', '=SUM(Tab1!B2:C4)', true, null],
    ];
    for (const [what, f, text, expected] of CASES) {
        it(`${what}: the host moves G8 to J11, undoes, redoes: the same at rest after each step`, async () => {
            const { diffs, sides } = await play(z01(f, text), [
                { host: (b) => run(b, MoveRangeCommand.id, MOVE) },
                { host: (b) => run(b, UndoCommand.id) },
                { host: (b) => run(b, RedoCommand.id) },
            ]);
            expect(diffs).toEqual([]);
            expect(sides.map((s) => shown(s.h, 's3', 6, 6)), 'Tab3!G7').toEqual([expected, expected, expected]);
        }, 120_000);
    }
    // the same move undone and redone twice: each redo moves the primary out by a `move-range`
    it("B's z01 twice: move, undo, redo, undo, redo: the same at rest after each step", async () => {
        const { diffs } = await play(z01("=SUM('tab1'!B2:C4)", true), [
            { host: (b) => run(b, MoveRangeCommand.id, MOVE) },
            { host: (b) => run(b, UndoCommand.id) },
            { host: (b) => run(b, RedoCommand.id) },
            { host: (b) => run(b, UndoCommand.id) },
            { host: (b) => run(b, RedoCommand.id) },
        ]);
        expect(diffs).toEqual([]);
    }, 120_000);
});

describe('R24A-B3: a formula cell leaves a group of several formula cells: the members are told, on every path (`engineAfter`) [REQ-AD228, REQ-AD125, REQ-AD90, LIM-239]', () => {
    // B's seed 430: g2 on 'Tab 2' with the member (3,9) and the formula cell (5,9) =#REF!; the host inserts a column at 7
    // (they move to column 10), renames Tab1, a peer writes a second formula cell (2,5) of g2, the host moves row 5 to 6:
    // the formula plugin writes (5,10) without its `si` (ASM-AD163), the members compute by (2,5)
    const S430 = (name: string, f2: string): Step[] => [
        { peer: [cellsSet('s2', { 3: { 9: { si: 'g2' } }, 5: { 9: { f: '=#REF!', si: 'g2' } } })] },
        { host: (b) => run(b, InsertColCommand.id, { subUnitId: 's2', range: COL(7), direction: 1, cellValue: {} }) },
        { host: (b) => rename(b, 's1', name) },
        { peer: [cellsSet('s2', { 2: { 5: { f: f2, si: 'g2' } } })] },
        { host: (b) => run(b, MoveRowsCommand.id, { subUnitId: 's2', range: ROW(5), fromRange: ROW(5), toRange: ROW(6) }) },
    ];
    for (const [name, f2] of [['a"b"c', "=SUM('a\"b\"c'!G:A)"], ['abc', '=SUM(abc!G:A)']] as const) {
        it(`B's seed 430: Tab1 renamed ${name}, (2,5) {${f2}, si g2}, the host moves row 5 to 6: the same at rest after each step`, async () => {
            const { diffs, sides } = await play(bBook(false), S430(name, f2));
            expect(diffs).toEqual([]);
            const member = sides.map((s) => shown(s.h, 's2', 3, 10));
            expect(member[0], "'Tab 2'!K4 computed by (2,5)").toBe(265);
            expect(member).toEqual([265, 265, 265]);
        }, 120_000);
    }
    // B's y02: g3 on 'Tab 2' with three formula cells, (3,4) =#REF!, (9,9) =OFFSET(..), and (15,4) hidden by REQ-AD144
    // (tab1 in another case, Tab1 renamed), and the member (7,7), computed by the last of them, (9,9). (9,9) then leaves
    const OFF = "=OFFSET('a\"b\"c'!$D12,2,1)";
    const y02 = (hidden: boolean): Step[] => [
        { peer: [cellsSet('s2', { 7: { 7: { si: 'g3' } } })] },
        ...(hidden ? [{ peer: [cellsSet('s2', { 15: { 4: { f: '=INDEX(tab1!$E9:$F10,1,1)', si: 'g3' } } })] }] : []),
        { peer: [cellsSet('s2', { 3: { 4: { f: '=#REF!', si: 'g3' } } })] },
        { peer: [sheetSet('s1', 'a"b"c')] },
        { peer: [cellsSet('s2', { 9: { 9: { f: OFF, si: 'g3' } } })] },
    ];
    const LEAVE: Array<[string, Step]> = [
        ["V1 a peer writes (9,9) as a plain formula (LIM-AD75's shape: Univer alone keeps the member's result)", { peer: [cellsSet('s2', { 9: { 9: { f: OFF } } })] }],
        ['V2 the host writes (9,9) as a plain formula', { host: (b) => setCell(b, 's2', 9, 9, { f: OFF, si: null }) }],
        ['V3 the host renames Tab1 to the name it has (the formula plugin writes (9,9) as a plain formula)', { host: (b) => rename(b, 's1', 'a"b"c') }],
        ['V4 a peer writes (9,9) as a value', { peer: [cellsSet('s2', { 9: { 9: num(8) } })] }],
        // the cell stays in g3 as a text member (B's y03: a bare Univer keeps the member's result here too); a write naming
        // the `si` tells the members as a head (REQ-AD125)
        ["V5 a peer writes (9,9) as a text member {f:'B1', si:'g3'}", { peer: [cellsSet('s2', { 9: { 9: { f: 'B1', si: 'g3' } } })] }],
        ["V6 the host writes (9,9) as a text member {f:'B1', si:'g3'}", { host: (b) => setCell(b, 's2', 9, 9, { f: 'B1', si: 'g3' }) }],
    ];
    for (const hidden of [true, false]) {
        for (const [what, leave] of LEAVE) {
            it(`B's y02, ${hidden ? 'a hidden third formula cell' : 'no third formula cell'}: ${what}: the same at rest after each step`, async () => {
                const { diffs, sides } = await play(bBook(false), [...y02(hidden), leave]);
                expect(diffs).toEqual([]);
                expect(new Set(sides.map((s) => JSON.stringify(shown(s.h, 's2', 7, 7)))).size, "'Tab 2'!H8 the same on A, B, C").toBe(1);
            }, 120_000);
        }
    }
    // the simplest form: Tab1 D1 {=H1, si g}, D5 {=H4*100, si g}, the member D3, computed by D5 (H2*100 = 200); D5 then
    // leaves the group. The engine computes D3 by its own before the fix too where a peer writes D5 (the last formula cell
    // taken away: these three pass on the old code, kept as the simplest regression tests); a host's MoveRange onto D5 did not
    const t1: Cells = { 0: { 0: num(77), 3: { f: '=H1', si: 'g' }, 7: num(1) }, 1: { 7: num(2) }, 2: { 3: { si: 'g' }, 7: num(3) }, 3: { 7: num(4) }, 4: { 3: { f: '=H4*100', si: 'g' }, 7: num(5) }, 5: { 7: num(6) }, 6: { 7: num(7) } };
    const SIMPLE: Array<[string, Step, unknown]> = [
        ['a peer writes D5 as a value: D3 computes by D1 (H3)', { peer: [cellsSet('s1', { 4: { 3: num(9) } })] }, 3],
        ['a peer writes D5 as a plain formula =1+1: D3 by D1', { peer: [cellsSet('s1', { 4: { 3: { f: '=1+1' } } })] }, 3],
        ["a peer writes D5 as a text member {f:'B1', si:'g'}: D3 by D1", { peer: [cellsSet('s1', { 4: { 3: { f: 'B1', si: 'g' } } })] }, 3],
        // D5's formula changed in the group (Univer's merge keeps the `si` the write does not name, ASM-AD36): Univer itself
        // computes D3 anew (`groupsChanged` does not look at it, round 25; passes on the old code), the same everywhere
        ["the host writes D5 {f:'=H4*1000'}, its si kept by Univer's merge", { host: (b) => setCell(b, 's1', 4, 3, { f: '=H4*1000' }) }, undefined],
        // a `move-range` writes over the formula cell (the `to` side, REQ-AD228)
        ['the host moves A1 (77) onto D5 with MoveRange: D3 by D1', { host: (b) => run(b, MoveRangeCommand.id, { subUnitId: 's1', fromSubUnitId: 's1', toSubUnitId: 's1', fromRange: at(0, 0), toRange: at(4, 3) }) }, 3],
    ];
    for (const [what, step, expected] of SIMPLE) {
        it(`Tab1 D1 {=H1, si g}, D5 {=H4*100, si g}, member D3 (200); ${what}`, async () => {
            const { diffs, sides } = await play(bookOf([{ id: 's1', name: 'Tab1', cells: t1 }]), [step]);
            expect(diffs).toEqual([]);
            const d3 = sides.map((s) => shown(s.h, 's1', 2, 3));
            expect(d3, 'D3').toEqual(expected === undefined ? [d3[0], d3[0], d3[0]] : [expected, expected, expected]);
        }, 120_000);
    }
});

describe('LIM-AD75 (10 LIM-239): a formula cell leaves a group of several formula cells and the one left is =#REF!: a bare Univer keeps the member\'s result (B\'s y03) [ASM-AD153, ASM-AD66]', () => {
    // g3 on 'Tab 2': (3,4) =#REF!, (9,9) =OFFSET(Tab1!$D12,2,1), the member (7,7) computed by (9,9) (Tab1 E12, empty: 0);
    // (9,9) then leaves the group by a command, on a Univer with no adapters. A fresh Univer of what it holds computes the
    // member by (3,4): #REF!. Pinned as it is: fails when Univer computes the member again (then LIM-AD75 and LIM-239 go;
    // REQ-AD228 makes the clients present show what a fresh Univer shows, "R24A-B3" above)
    const OFF = '=OFFSET(Tab1!$D12,2,1)';
    const LEAVES: Array<[string, Record<string, unknown>]> = [
        ['a plain formula', { f: OFF, si: null }],
        ["a text member {f:'B1', si:'g3'}", { f: 'B1', si: 'g3' }],
    ];
    for (const [what, leave] of LEAVES) {
        it(`(9,9) written as ${what}: the bare Univer's member keeps 0, a fresh Univer shows #REF!`, async () => {
            const h = headless(cloneBook(bBook(false, { s2: { 3: { 4: { f: '=#REF!', si: 'g3' } }, 7: { 7: { si: 'g3' } }, 9: { 9: { f: OFF, si: 'g3' } } } }, 14, 40)), { formula: true, unitId: 'wb', checkRuntime: false });
            open.push(h);
            expect(await engineSettled([h], 4000), 'at rest').toBe(true);
            expect(shown(h, 's2', 7, 7), 'the member, by (9,9)').toBe(0);
            expect(await setCell({ h } as Side, 's2', 9, 9, leave), 'the command').toBe(true);
            expect(await engineSettled([h], 4000), 'at rest').toBe(true);
            const { h: o } = await stableFresh(readBook(h));
            open.push(o);
            expect([shown(h, 's2', 7, 7), shown(o, 's2', 7, 7)], 'the bare Univer; a fresh one').toEqual([0, '#REF!']);
        }, 120_000);
    }
});

describe('R24A-B4: what triggers LIM-AD74, as its corrected text says (B\'s t04) [LIM-238]', () => {
    // four groups on Tab3 (`=1+1`, a primary and a member right below): g1 (0,0), g2 (3,3), g3 (7,7), g4 (12,3); the command
    // on Tab1, where no group is. `lost`: the groups no formula cell of A's model carries the `si` of any more
    const GROUPS: Array<[string, number, number]> = [['g1', 0, 0], ['g2', 3, 3], ['g3', 7, 7], ['g4', 12, 3]];
    type Cmd = { id: string; params: Record<string, unknown> };
    async function lost(groups: Array<[string, number, number, string]>, cmd: Cmd, cols: number | Record<string, number> = 14): Promise<{ lost: string[]; cells: (r: number, c: number) => unknown }> {
        const extra: Cells = {};
        for (const [si, r, c, f] of groups) {
            (extra[r] ??= {})[c] = { f, si };
            (extra[r + 1] ??= {})[c] = { si };
        }
        const A = joiner(bBook(false, { s3: extra }, cols, 40), 'A');
        const B = joiner(bBook(false, { s3: extra }, cols, 40), 'B');
        await settle(A, B);
        expect(await run(A, cmd.id, cmd.params), 'the command').toBe(true);
        await settle(B, A);
        expect(await compareSides([A, B])).toEqual([]);
        const s3 = A.ed.model.sheets.get('s3')!;
        const kept = new Set<string>();
        for (const row of s3.cells.values()) for (const cell of row.values()) if (typeof cell.c?.f === 'string' && cell.c.f.startsWith('=') && typeof cell.c.si === 'string' && cell.c.si !== '') kept.add(cell.c.si);
        return { lost: groups.map((g) => g[0]).filter((si) => !kept.has(si)), cells: (r, c) => s3.cells.get(r)?.get(c)?.c };
    }
    const plain: Array<[string, number, number, string]> = GROUPS.map(([si, r, c]) => [si, r, c, '=1+1']);
    const reads = (f: string): Array<[string, number, number, string]> => [['g3', 7, 7, f]];
    const CELLS = (r0: number, c0: number, r1: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
    const CASES: Array<[string, Array<[string, number, number, string]>, Cmd, string[]]> = [
        ['(a) MoveRows 7 -> 2 on Tab1: the primary in row 7 of every sheet (g3), no other', plain, { id: MoveRowsCommand.id, params: { subUnitId: 's1', range: ROW(7), fromRange: ROW(7), toRange: ROW(2) } }, ['g3']],
        ['(a) MoveRows 2 -> 12 on Tab1: no primary in row 2, none', plain, { id: MoveRowsCommand.id, params: { subUnitId: 's1', range: ROW(2), fromRange: ROW(2), toRange: ROW(12) } }, []],
        ['(a) MoveCols 7 -> 2 on Tab1: the primary in column 7 (g3)', plain, { id: MoveColsCommand.id, params: { subUnitId: 's1', range: COL(7), fromRange: COL(7), toRange: COL(2) } }, ['g3']],
        ['(a) MoveRange (7,7) -> (10,9) on Tab1: the primary in the rectangle (g3)', plain, { id: MoveRangeCommand.id, params: { subUnitId: 's1', fromSubUnitId: 's1', toSubUnitId: 's1', fromRange: CELLS(7, 7, 7, 7), toRange: CELLS(10, 9, 10, 9) } }, ['g3']],
        ['(b) InsertRow 3 on Tab1, =COUNTA(Tab1!$G:H)', reads('=COUNTA(Tab1!$G:H)'), { id: InsertRowCommand.id, params: { subUnitId: 's1', range: ROW(3), direction: 0, cellValue: {} } }, ['g3']],
        ['(b) InsertRangeMoveDown H8 on Tab1, =COUNTA(Tab1!$G:H)', reads('=COUNTA(Tab1!$G:H)'), { id: InsertRangeMoveDownCommand.id, params: { subUnitId: 's1', range: CELLS(7, 7, 7, 7) } }, ['g3']],
        ['(b) InsertRangeMoveRight G8 on Tab1, =COUNTA(Tab1!$G:H)', reads('=COUNTA(Tab1!$G:H)'), { id: InsertRangeMoveRightCommand.id, params: { subUnitId: 's1', range: CELLS(7, 6, 7, 6) } }, ['g3']],
        ['(b) InsertCol 3 on Tab1, the row form =SUM(Tab1!3:$4)', reads('=SUM(Tab1!3:$4)'), { id: InsertColCommand.id, params: { subUnitId: 's1', range: COL(3), direction: 1, cellValue: {} } }, ['g3']],
    ];
    for (const [what, groups, cmd, expected] of CASES) {
        it(`${what}: lost ${expected.join(', ') || 'none'}; A, B and a fresh Univer agree`, async () => {
            expect((await lost(groups, cmd)).lost).toEqual(expected);
        }, 120_000);
    }
    // which columns of the moved row: Tab3 is 20 wide with primaries at (7,7) and (7,16); Tab1 is 14 or 20 wide, the row
    // move's range ends at column 13 or 19
    const WIDE: Array<[string, Record<string, number>, number, string[]]> = [
        ['Tab1 14 wide, the range to column 13', { s1: 14, s2: 14, s3: 20 }, 13, ['g3']],
        ['Tab1 20 wide, the range to column 13', { s1: 20, s2: 14, s3: 20 }, 13, ['g3', 'g5']],
        ['Tab1 20 wide, the range to column 19', { s1: 20, s2: 14, s3: 20 }, 19, ['g3', 'g5']],
    ];
    for (const [what, cols, to, expected] of WIDE) {
        it(`(a) MoveRows 7 -> 2 on Tab1, ${what}; Tab3 (20 wide) has primaries at (7,7) and (7,16): lost ${expected.join(', ')}`, async () => {
            const groups: Array<[string, number, number, string]> = [['g3', 7, 7, '=1+1'], ['g5', 7, 16, '=1+1']];
            expect((await lost(groups, { id: MoveRowsCommand.id, params: { subUnitId: 's1', range: ROW(7, to), fromRange: ROW(7, to), toRange: ROW(2, to) } }, cols)).lost).toEqual(expected);
        }, 120_000);
    }
    // not every member loses its formula: the formula plugin writes some of them as plain formulas (B's c04h, g02)
    it('not every member loses its formula: MoveRows 7 -> 2 on Tab1; g3 =1+1 at Tab3 (7,7), members (5,0), (6,6), (8,7), (9,2)', async () => {
        const extra: Cells = { 5: { 0: { si: 'g3' } }, 6: { 6: { si: 'g3' } }, 7: { 7: { f: '=1+1', si: 'g3' } }, 8: { 7: { si: 'g3' } }, 9: { 2: { si: 'g3' } } };
        const A = joiner(bBook(false, { s3: extra }, 14, 40), 'A');
        const B = joiner(bBook(false, { s3: extra }, 14, 40), 'B');
        await settle(A, B);
        expect(await run(A, MoveRowsCommand.id, { subUnitId: 's1', range: ROW(7), fromRange: ROW(7), toRange: ROW(2) })).toBe(true);
        await settle(B, A);
        expect(await compareSides([A, B])).toEqual([]);
        const s3 = A.ed.model.sheets.get('s3')!;
        const of = (r: number, c: number) => s3.cells.get(r)?.get(c)?.c as { f?: string; si?: string } | undefined;
        const members: Array<[number, number]> = [[5, 0], [6, 6], [8, 7], [9, 2]];
        const withFormula = members.filter(([r, c]) => typeof of(r, c)?.f === 'string');
        const siOnly = members.filter(([r, c]) => of(r, c)?.si === 'g3' && of(r, c)?.f === undefined);
        console.log(`R24A-B4 members after the move: ${members.map(([r, c]) => `(${r},${c}) ${JSON.stringify(of(r, c))}`).join(' ')}`);
        expect(of(7, 7), 'the primary: a plain formula').toEqual({ f: '=1+1' });
        expect(withFormula.length, 'members written as a plain formula').toBeGreaterThan(0);
        expect(siOnly.length, 'members left with their `si` only').toBeGreaterThan(0);
    }, 120_000);
});

describe("R24A-B5: killers of B's y11, y22, y23, y24, y31, y32 (B's v01) [REQ-AD223, REQ-AD224, REQ-AD225, REQ-AD222]", () => {
    const MOVE = (sheet: string, row: number): Step => ({ host: (b) => run(b, MoveRowsCommand.id, { subUnitId: sheet, range: ROW(row), fromRange: ROW(row), toRange: ROW(Math.max(0, row - 2)) }) });
    const CASES: Array<[string, Step[]]> = [
        // y11: `noteUnshared` notes every primary of a row the formula plugin writes without its `si`
        ['N1 (y11): g4, g5 with their primaries in one row of Tab3 (H8, I8); the host moves row 8 of Tab 2', [{ peer: [cellsSet('s3', { 5: { 0: { si: 'g4' }, 1: { si: 'g5' } } })] }, { peer: [cellsSet('s3', { 7: { 7: { f: '=B1', si: 'g4' }, 8: { f: '=B2', si: 'g5' } } })] }, MOVE('s2', 7)]],
        ['N1c (y11): three groups, their primaries in one row', [{ peer: [cellsSet('s3', { 5: { 0: { si: 'g4' }, 1: { si: 'g5' }, 2: { si: 'g6' } } })] }, { peer: [cellsSet('s3', { 7: { 6: { f: '=B1', si: 'g4' }, 7: { f: '=B2', si: 'g5' }, 8: { f: '=B3', si: 'g6' } } })] }, MOVE('s2', 7)]],
        // y23: `ownResults` takes the value from every cell of a row written as formula content with no formula
        ["N2 (y23): the host writes {f:'B1'} over two valued cells of one row", [{ host: (b) => setRow(b, 's3', 5, 0, [{ f: 'B1' }, { f: 'B1' }]) }]],
        ["N2c (y23): the host writes a bare {si:'zz'} over two valued cells of one row", [{ host: (b) => setRow(b, 's3', 5, 0, [{ si: 'zz' }, { si: 'zz' }]) }]],
        ["N2d (y23): the host writes {f:'='} over two valued cells of one row", [{ host: (b) => setRow(b, 's3', 5, 0, [{ f: '=' }, { f: '=' }]) }]],
        // y22: `droppedResults` clears every text member of a row; y24 (A891): of every sheet of a result
        ['N3 (y22): text members of two groups in one row (Tab3 D2, E2) lose their references in one calculation (a peer removes Tab1)', [{ peer: [cellsSet('s3', { 0: { 3: { f: '=Tab1!H1', si: 'g' }, 4: { f: '=Tab1!H2', si: 'h' } }, 1: { 3: { f: 'B1', si: 'g' }, 4: { f: 'B1', si: 'h' } }, 2: { 3: { si: 'g' }, 4: { si: 'h' } } })] }, { peer: [{ t: 'sheet.remove', sheet: 's1', index: 0 } as unknown as Op] }]],
        // with the tells (REQ-AD226) a `droppedResults` that clears one member of a row each calculation still clears a row of
        // up to five in the bounded tells (1 + TELLS_PER_EDIT): eight here (round 25: nothing is cleared, the drop makes a run
        // due, REQ-AD229; the shape stays)
        ['N3b (y22): eight text members of one group in a row of Tab3 (D2 to K2) lose their references in one calculation (a peer removes Tab1)', [{ peer: [cellsSet('s3', { 0: { 3: { f: '=Tab1!H1', si: 'g' } }, 1: Object.fromEntries([3, 4, 5, 6, 7, 8, 9, 10].map((c) => [c, { f: 'B1', si: 'g' }])) })] }, { peer: [{ t: 'sheet.remove', sheet: 's1', index: 0 } as unknown as Op] }]],
        ['N4 (y24): text members on Tab 2 and Tab3 lose their references in one calculation (a peer removes Tab1)', [{ peer: [cellsSet('s2', { 0: { 3: { f: '=Tab1!H1', si: 'g' } }, 1: { 3: { f: 'B1', si: 'g' } }, 2: { 3: { si: 'g' } } }), cellsSet('s3', { 0: { 3: { f: '=Tab1!H1', si: 'h' } }, 1: { 3: { f: 'B1', si: 'h' } }, 2: { 3: { si: 'h' } } })] }, { peer: [{ t: 'sheet.remove', sheet: 's1', index: 0 } as unknown as Op] }]],
        ['N4b (y24): the same with a rename of Tab1', [{ peer: [cellsSet('s2', { 0: { 3: { f: '=Tab1!H1', si: 'g' } }, 1: { 3: { f: 'B1', si: 'g' } }, 2: { 3: { si: 'g' } } }), cellsSet('s3', { 0: { 3: { f: '=Tab1!H1', si: 'h' } }, 1: { 3: { f: 'B1', si: 'h' } }, 2: { 3: { si: 'h' } } })] }, { peer: [sheetSet('s1', 'Gone')] }]],
        // y31, y32: `hideKept` hides every group of a sheet, on every sheet (tab1 in lower case reads no sheet once Tab1 is Tab9)
        ['N5 (y31): two hidden groups on Tab 2; the host renames Tab1 to Tab9', [{ peer: [cellsSet('s2', { 14: { 4: { f: '=SUM(tab1!$B$1:$E$8)', si: 'g2' }, 6: { si: 'g2' } }, 15: { 4: { f: '=SUM(tab1!$B$2:$E$8)', si: 'g3' }, 6: { si: 'g3' } } })] }, { host: (b) => rename(b, 's1', 'Tab9') }]],
        ['N5b (y32): one hidden group on Tab 2 and one on Tab3; the host renames Tab1 to Tab9', [{ peer: [cellsSet('s2', { 14: { 4: { f: '=SUM(tab1!$B$1:$E$8)', si: 'g2' }, 6: { si: 'g2' } } }), cellsSet('s3', { 14: { 4: { f: '=SUM(tab1!$B$1:$E$8)', si: 'g3' }, 6: { si: 'g3' } } })] }, { host: (b) => rename(b, 's1', 'Tab9') }]],
    ];
    for (const [what, steps] of CASES) {
        it(`B's v01 ${what}: the same at rest after each step`, async () => {
            const { diffs } = await play(bBook(false), steps);
            expect(diffs).toEqual([]);
        }, 120_000);
    }
});

describe("R24A-B5: killers of B's y01, y02: a `!` at either end of a quoted sheet name (B's q02) [REQ-AD221]", () => {
    // B's q02 (the project's p06 flow): Tab1 D1 holds the formula; the host renames Tab2 and Tab3; a joiner C loads; the
    // host writes one value, which A and C apply
    const SHAPES: Array<[string, string, string]> = [
        ['!a', "'", "='!a'!A1+0"],
        ['!B', "'", "='!B'!A1+0"],
        ['!', "'", "='!'!A1+0"],
        ['a!', "'a", "='a!'!A1+0"],
        ['a!', "'a", "='a!'!B1+0"],
        ['B!', "'B", "='B!'!A1+0"],
        ['!!', "'", "='!!'!A1+0"],
    ];
    const WRITES: Array<[string, number, number]> = [['s3', 0, 52], ['s3', 0, 0], ['s3', 0, 1], ['s3', 1, 0], ['s2', 0, 0]];
    for (const [n1, n2, f] of SHAPES) {
        it(`${f} (Tab2 -> "${n1}", Tab3 -> "${n2}"), then a value written into each of five cells: the same at rest`, async () => {
            const out: string[] = [];
            for (const [sheet, r, c] of WRITES) {
                const model = bookOf([
                    { id: 's1', name: 'Tab1', cells: { 0: { 3: { f } } } },
                    { id: 's2', name: 'Tab2', cells: { 0: { 0: num(1), 1: num(2) }, 1: { 0: num(4), 1: num(8) } } },
                    { id: 's3', name: 'Tab3', rows: 20, cols: 60, cells: { 0: { 0: num(11), 1: num(12), 52: num(1000), 53: num(2000) }, 1: { 0: num(14), 1: num(16), 52: num(4000) } } },
                ]);
                const { diffs } = await playJoined(model, [
                    { host: async (b) => (await rename(b, 's2', n1)) && (await rename(b, 's3', n2)) },
                    { host: (b) => setCell(b, sheet, r, c, num(5000)) },
                ]);
                if (diffs.length) out.push(`${sheet}(${r},${c}): ${diffs.slice(0, 2).join(' ; ')}`);
            }
            expect(out).toEqual([]);
        }, 300_000);
    }
});
