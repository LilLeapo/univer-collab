/**
 * Round 27 of the Univer adapters: family 2 again (docs/reviews/2026-12-19-r27-triage-adapters.md). R27A-A1 (lane A) is a
 * recurrence of the cause round 26 fixed: REQ-AD234 completed only a calculation whose argument named cell work
 * (`cellWork`), and the engine computes formulas in a calculation for reasons its argument does not carry (ASM-AD179: it
 * compares the sheet order and every sheet's size with those of its last completed calculation and, on a change, computes
 * every `INDIRECT`, `OFFSET`, `SHEETS`, `SHEET` and three-dimensional formula and every reference that reaches a changed
 * bound; ASM-AD180: volatile functions in every calculation, the targets of address functions before it). A sheet move
 * names the unit's references only: the readers of a text member that it makes dirty read the member's empty cell
 * (LIM-AD73), and what a present client showed at rest depended on whether its calculation of the move named anything else.
 * The constraint, as held now (REQ-AD234, round 27): every formula that reads a text member reads the member as computed
 * in the same calculation, on every client, however the operations fell into calculations; held in one place, `watchReads`
 * (`kept.ts` `completes`): EVERY calculation that is not a full one is completed with the text members, whatever its
 * argument names (no predicate on the argument: ASM-AD176 as corrected). R27A-A2 (lane A, the coordinator's follow-up A2)
 * is the same root: the members it completes with were told by a test of their own (`f` a text but no formula), where the
 * sheets plugin drops the result of every member whose `f` is not none, null or "" (ASM-AD181: `0`, `false`, `true`, `1`,
 * which the model takes); the member set is now the plugin's own decision (`engine.ts` `dropsResult`), in
 * `textMembersOf` and in REQ-AD229's `resultsDropped`.
 * Each shape: the author A (whose host runs Univer's commands), B (applies A's operations), a joiner C and a fresh Univer
 * of the model (the stable oracle) compared at rest after every step; a bare Univer given the same commands is logged.
 * Undo policy 'structure' (the production default). Worlds: no array, and one with `=SEQUENCE(2)` (the run at rest covers
 * the rest there, REQ-AD122).
 *  - R27A-A1: Tab3's readers of the text member Tab1!D2 that a sheet order change makes the engine compute (INDIRECT,
 *    OFFSET, a three-dimensional reference, SHEETS, SHEET), each alone and all together; the host's
 *    SetWorksheetOrderCommand with its undo and redo, and a peer's `sheet.move`; the control: a formula INDIRECTs D2 (the
 *    engine computes D2 before every calculation then, ASM-AD180), and a reader no order change makes dirty;
 *  - R27A-A1's two timings (the move in a calculation of its own, or with a write), the author's and a peer's operations,
 *    in both role assignments;
 *  - the siblings of ASM-AD179 from the oracle's state: a row or column count set (kept, flushed at once or after the
 *    engine's own calculation; whole-column, `ROWS`, `OFFSET` and `INDIRECT` readers of the resized sheet), set and set back
 *    within the tick; a sheet move set back within the tick; a sheet inserted, removed, hidden (host and peer); rows and
 *    columns inserted by a peer at a sheet's end;
 *  - R27A-A2: the member Tab1!D2 written as `{f: X, si: 'g'}` for X 0, false, true, 1 (controls: 'B1', '7', ''), loaded,
 *    written by a peer, written by the host; the author's two writes in one calculation or two, both roles; through
 *    sessions (a hub, an in-memory net, a model-only peer that sends the member: lane A's a02t (a), (b)); the siblings
 *    (REQ-AD229 with R23A-A1's p03 shapes, REQ-AD224, REQ-AD125, REQ-AD228, REQ-AD90, the host writing the member);
 *  - R27A-A1's variant (lane A's a01v, the coordinator's follow-up A3): a volatile reader (`RAND`, `NOW`, `TODAY`) of the
 *    text member, and a row or column count set and back, or a sheet moved and back, within one tick (nothing goes out,
 *    or two moves); a count set that goes out is the control;
 *  - a randomised tick-grouping check that also draws sheet moves (host and peer), count sets, rows inserted and the
 *    member written with an `f` that is not a text, in a world with a volatile reader (seeds fixed; it finds R27A-A1 and
 *    R27A-A2 on the round-27 code);
 *  - R27A-B1 (lane B; LIM-AD83, 10 LIM-243; pinned): LIM-AD77's state reached by a peer's A3 = 5 and a second peer write
 *    J10 = 3 that nothing reads: the client that takes both in one calculation keeps the member D3 empty, the client that
 *    takes them in two shows 300 (REQ-AD234 completes the second); two bare Univers both keep it empty; the next peer
 *    write brings both to 300; no split with an array;
 *  - LIM-AD82 (pinned, widened in round 27): a count set set back within one tick hands nothing out; Univer's own
 *    calculation of it runs on the author alone and is now completed too: in LIM-AD77's state the author alone is healed.
 *    A sheet move set back hands out two moves: both clients complete their calculation;
 *  - R27A-D1 (lane D's d43; the coordinator's follow-up D1; LIM-AD82, pinned): a row shown that is shown already, or hidden
 *    and shown within one tick, hands out `rows.set {hd: 0}`, which changes nothing on the receiver: Univer's own
 *    calculation of `set-row-visible` runs on the author alone and is completed (it names dirty ranges: round 26 did too);
 *    in LIM-AD77's state the author alone is healed; P26A-A5's state and a row hidden for good are the controls;
 *  - R27A-C1 (LIM-AD84, LIM-244, pinned), R27A-B3 (a host's flush at a mutation's report: the three commands of
 *    `ENGINE_SKIPS`, seven windows), its siblings, lane D's QD2 (a load drops the notes), R27A-C2 (seed 1066, pinned),
 *    R27A-A4 and R27A-C3 (members in 33 columns, a reader of every member), REQ-AD235's strayed names (lane D's d34);
 *  - the coordinator's follow-ups B4 and C3: R27A-B1 through real Sessions (whichever client takes the two edits in fewer
 *    calculations keeps the member empty, the author included; pinned), `countsOut` spent at its flush (lane B's n09),
 *    and R26A-C4 (lane C's c07: a peer's structure operation through an array, read before the stable run);
 *  - the coordinator's follow-up F1 (lane F): R27A-F1 (REQ-AD200: a parked editor's capture starts no engine calculation
 *    and tells the engine nothing; lane F's PK1, the three `ENGINE_SKIPS` commands, a row data mutation, the tells that
 *    joined the formula plugin's own calculation; taken back, the stable result), R27A-F2 (LIM-AD80, pinned: the member's
 *    row hidden and shown in LIM-AD77's state), R27A-F4 (lane F's Q14: c07, c13, c14), R27A-F5 (lane F's Q5: c08, c22),
 *    R27A-F6 (lane F's PK2: c01; `watchReads` driven by a fake engine: k03, k07);
 *  - the coordinator's follow-up E1 (lane E): R27A-E1 (REQ-AD239): after a ReorderRange that leaves an `OFFSET` formula
 *    read by a text member an `INDIRECT` reads, a write no formula reads (four calls) left A and B at 0 where a fresh, a
 *    bare and a joining Univer show 500: the completion made the calculation compute the member, and the engine writes the
 *    records of its address functions' pre-calculation with any calculation that computes a formula (ASM-AD169). The same
 *    without the reorder (the state it leaves, loaded). The gate: a completed calculation computes nothing when the engine
 *    selects no formula for its own cells. Controls: a volatile formula inside the completed span, a write a formula reads
 *    (completed as before; the pre-calculation's record written as on a bare Univer, LIM-AD85). The gate cures the splits
 *    pinned in R27A-B1 (both forms), R27A-D1 and `adapters.r26.test.ts` "LIM-AD82": those expectations changed.
 *  - the coordinator's follow-ups E2 and E3 (lane E): R27A-E2 (REQ-AD224, ASM-AD163): Univer's undo or redo of a style on
 *    a text member that shows a value was judged against the cell as the formula plugin's own rewrite left it, and the
 *    value was taken away; now judged against the cell before that rewrite (`rewriteOf`, `keepRewritten`). The undo of a
 *    write, a clear, a range write or a reorder puts the member's value back: kept where the member's group has a formula
 *    cell (`undoWrites`). The undo in the next tick and a host's write of the member as it is are Univer's own (LIM-AD77
 *    (iv), 10 LIM-241; pinned);
 *  - the coordinator's follow-up Q1 (lane E's QE1, `sim.univer` seed 12363): LIM-AD86 (10 LIM-246; pinned): a formula
 *    cell that still carries rich text `p`, read by a range formula, shows #VALUE! after a later recalculation on every
 *    client and on a bare Univer; a freshly loaded Univer and the oracle show the number.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { RedoCommand, UndoCommand } from '@univerjs/core';
import { ClearSelectionContentCommand, ClearSelectionFormatCommand, DeleteRangeMoveUpCommand, InsertSheetCommand, MoveColsCommand, MoveRangeCommand, MoveRowsCommand, RemoveSheetCommand, ReorderRangeCommand, SetBorderBasicCommand, SetBorderCommand, SetRangeValuesCommand, SetRowHiddenCommand, SetSpecificRowsVisibleCommand, SetStyleCommand, SetTabColorCommand, SetWorkbookNameCommand, SetWorksheetActiveOperation, SetWorksheetColumnCountCommand, SetWorksheetHideCommand, SetWorksheetNameCommand, SetWorksheetOrderCommand, SetWorksheetRowCountCommand } from '@univerjs/sheets';
import { afterEach, describe, expect, it } from 'vitest';
import { cloneBook, digestBook, emptyBook, extractBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { ModelEditor, readBook, Session, UniverEditor } from '../src/index';
import { watchReads } from '../src/univer/kept';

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
type Cells = Record<number, Record<number, unknown>>;

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}
function joiner(book: Book, name: string, quiet = 8): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'structure', rest: quiet });
    open.push(ed);
    ed.onDirty(() => {});
    ed.load(cloneBook(book));
    return { h, ed, name };
}
function bare(book: Book): Headless {
    const h = headless(cloneBook(book), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    return h;
}
const rest = (...hs: Headless[]): Promise<boolean> => engineSettled(hs, 4000);
const turn = () => new Promise<void>((r) => setTimeout(r, 0));
function pass(from: Side, ...to: Side[]): Op[] {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(structuredClone(ops));
    return ops;
}
/** Flushed both ways until two rounds in a row hand out nothing (a late report comes a turn later, REQ-AD151). */
async function settle(A: Side, B: Side): Promise<void> {
    let quiet = 0;
    for (let i = 0; i < 10 && quiet < 2; i++) {
        const ops = pass(A, B);
        await rest(A.h, B.h);
        await turn();
        await turn();
        const back = pass(B, A);
        quiet = ops.length || back.length ? 0 : quiet + 1;
        if (ops.length || back.length) await rest(A.h, B.h);
    }
}
async function compareSides(sides: Side[], max = 3): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    const { h: o } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), max)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), max)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}
/** At rest: a joiner C from A's model; A, B, C compared with each other and with a fresh Univer of the model. */
async function check(A: Side, B: Side): Promise<string[]> {
    await settle(A, B);
    const C = joiner(A.ed.model, 'C');
    await rest(A.h, B.h, C.h);
    return compareSides([A, B, C]);
}
/** Present clients only: A and B (and their models) differ, or a Univer is not its model. */
const present = (d: string) => d.startsWith('A~B') || d === 'digests differ' || d.endsWith('Univer is not its model');

const ex = (h: Headless, id: string, params?: Record<string, unknown>) => h.commands.executeCommand(id, params ? { unitId: 'wb', ...params } : undefined);
const sx = (h: Headless, id: string, params?: Record<string, unknown>) => h.commands.syncExecuteCommand(id, params ? { unitId: 'wb', ...params } : undefined);
const rng = (r0: number, c0: number, r1 = r0, c1 = c0) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const put = (h: Headless, sheet: string, r: number, c: number, cell: unknown) => ex(h, SetRangeValuesCommand.id, { subUnitId: sheet, range: rng(r, c), value: { [r]: { [c]: cell } } });
const shown = (h: Headless, sheet: string, r: number, c: number): unknown => (h.instances.getUnit<Workbook>('wb') as unknown as { getSheetBySheetId(id: string): { getCell(r: number, c: number): { v?: unknown } | null } | null } | null)?.getSheetBySheetId(sheet)?.getCell(r, c)?.v ?? null;
const num = (v: number) => ({ v, t: 2 });
const cellsOp = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;
const moveOp = (sheet: string, to: number): Op => ({ t: 'sheet.move', sheet, to }) as unknown as Op;
const order = (h: Headless, sheet: string, to: number) => ex(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: to });
function bookOf(sheets: Array<[string, string, Cells]>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const [id, name, cells] of sheets) {
        b.sheets.set(id, extractSheet({ name, rowCount: 24, columnCount: 14, cellData: cells } as never));
        b.order.push(id);
    }
    return b;
}
const WORLDS: Array<[string, boolean]> = [['no array', false], ['array', true]];

// ---- the worlds ----
/**
 * The readers of R27A-A1 (lane A's a01): each reads the text member Tab1!D2 statically, and has a node that the engine
 * counts as affected by a sheet order change (ASM-AD179): `INDIRECT` or `OFFSET` anywhere, a three-dimensional reference,
 * a function that reads the sheets' order (`SHEETS`, `SHEET`).
 */
const KINDS: Array<[string, string]> = [
    ['INDIRECT', '=Tab1!D2+INDIRECT("Tab2!A1")'],
    ['OFFSET', '=Tab1!D2+OFFSET(Tab2!A1,0,0)'],
    ['a 3-D reference', '=SUM(Tab1:Tab2!D2)+1'],
    ['SHEETS', '=SHEETS()*1000+Tab1!D2'],
    ['SHEET', '=SHEET()*1000+Tab1!D2'],
];
/** the readers of the count-set siblings (ASM-AD179: a resized sheet): a whole column of Tab2, `ROWS` of it, `OFFSET`, `INDIRECT` */
const BOUNDS: string[] = ['=SUM(Tab2!A:A)+Tab1!D2', '=ROWS(Tab2!A:A)+Tab1!D2', '=Tab1!D2+OFFSET(Tab2!A1,0,0)', '=Tab1!D2+INDIRECT("Tab2!A1")', '=COLUMNS(Tab2!1:1)+Tab1!D2'];
/** the reader no order change or resize makes dirty: computed with D2 in any calculation that computes it */
const PLAIN = '=Tab1!D2+1';
/**
 * P26A-E2's plain world (lane A's a01): Tab1 H1..H20 = 100..2000, the text member D2 `{f:'B1', si:'g'}` computed by D15's
 * formula `=H15*2` moved up (=H2*2 = 400; the sheets plugin drops its result, ASM-AD159); Tab2 A1 = 1; Tab3 the readers
 * from row 5, the plain reader at (12,2), with `guard` `=INDIRECT("Tab1!D2")+1` at (13,2) (the engine computes D2 before
 * every calculation, ASM-AD180), with `array` `=SEQUENCE(2)` at Tab3 (20,0).
 */
function oBook(array: boolean, readers: readonly string[], guard = false): Book {
    const t1: Cells = {};
    for (let r = 0; r < 20; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
    t1[1]![3] = { f: 'B1', si: 'g' };
    t1[14]![3] = { f: '=H15*2', si: 'g' };
    const t3: Cells = {};
    for (const [i, f] of readers.entries()) t3[4 + i] = { 2: { f } };
    t3[12] = { 2: { f: PLAIN } };
    if (guard) t3[13] = { 2: { f: '=INDIRECT("Tab1!D2")+1' } };
    if (array) t3[20] = { 0: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', { 0: { 0: num(1) } }], ['s3', 'Tab3', t3]]);
}
const readersOf = (h: Headless, n: number) => JSON.stringify([...Array.from({ length: n }, (_, i) => shown(h, 's3', 4 + i, 2)), shown(h, 's3', 12, 2)]);

type Step = [string, (s: { A: Side; B: Side; b: Headless }) => Promise<unknown>];
/** a host command, run on the author and on the bare Univer */
const host = (name: string, go: (h: Headless) => unknown): Step => [name, async ({ A, b }) => {
    await go(A.h);
    try {
        await go(b);
    } catch {
        // the bare Univer is logged only
    }
}];
/** a peer's operations, applied on A and on B (after A's own went to B); the bare Univer runs `cmd` */
const peerStep = (name: string, ops: Op[], cmd?: (h: Headless) => unknown): Step => [name, async ({ A, B, b }) => {
    pass(A, B);
    for (const s of [A, B]) s.ed.apply(structuredClone(ops));
    if (cmd) {
        try {
            await cmd(b);
        } catch {
            // logged only
        }
    }
}];
async function steps(world: () => Book, list: Step[], log: (A: Side, B: Side, b: Headless) => string, tag: string): Promise<string> {
    const A = joiner(world(), 'A');
    const B = joiner(world(), 'B');
    const b = bare(world());
    await rest(A.h, B.h, b);
    const start = await check(A, B);
    const out: string[] = [`load: ${log(A, B, b)}${start.length ? ` | ${start.join(' ; ')}` : ''}`];
    let first = start.length ? `load: ${start.join(' ; ')}` : '';
    for (const [name, go] of list) {
        await go({ A, B, b });
        await rest(b);
        const diffs = await check(A, B);
        await rest(b);
        out.push(`${name}: ${log(A, B, b)}${diffs.length ? ` | ${diffs.join(' ; ')}` : ''}`);
        if (diffs.length && !first) first = `${name}: ${diffs.join(' ; ')}`;
    }
    console.log(`R27 ${tag} | ${out.join(' | ')} | ${first ? 'FIRST ' + first : 'agree'}`);
    return first;
}

describe('R27A-A1 (REQ-AD234, ASM-AD179): a sheet order change, by the host or by a peer, makes the engine compute readers of a text member; the author, a peer, a joiner and a fresh Univer agree at rest after every step', () => {
    const SETS: Array<[string, string[], boolean]> = [
        ...KINDS.map(([k, f]): [string, string[], boolean] => [k, [f], false]),
        ['every kind together', KINDS.map(([, f]) => f), false],
        ['control: a formula INDIRECTs D2 (the engine computes D2 before every calculation, ASM-AD180)', KINDS.map(([, f]) => f), true],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [kname, readers, guard] of SETS) {
            const world = () => oBook(array, readers, guard);
            const log = (A: Side, B: Side, b: Headless) => `A ${readersOf(A.h, readers.length)} B ${readersOf(B.h, readers.length)} bare ${readersOf(b, readers.length)}`;
            it(`the host's SetWorksheetOrderCommand (Tab3 to the front), its undo and its redo: ${kname} [${wname}]`, async () => {
                const first = await steps(world, [host('Tab3 to 0', (h) => order(h, 's3', 0)), host('undo', (h) => ex(h, UndoCommand.id)), host('redo', (h) => ex(h, RedoCommand.id)), host('Tab1 to 2', (h) => order(h, 's1', 2))], log, `host move ${kname} [${wname}]`);
                expect(first).toBe('');
            }, 300_000);
            it(`a peer's sheet.move (Tab3 to the front, then Tab1 to the end): ${kname} [${wname}]`, async () => {
                const first = await steps(world, [peerStep('peer: Tab3 to 0', [moveOp('s3', 0)], (h) => order(h, 's3', 0)), peerStep('peer: Tab1 to 2', [moveOp('s1', 2)], (h) => order(h, 's1', 2))], log, `peer move ${kname} [${wname}]`);
                expect(first).toBe('');
            }, 300_000);
        }
    }
});

describe('R27A-A1 (REQ-AD234): the same operations, a write and a sheet move, in one calculation or in two, show the same (both role assignments)', () => {
    const all = KINDS.map(([, f]) => f);
    const WRITE = cellsOp('s2', { 5: { 4: num(7) } });
    for (const [wname, array] of WORLDS) {
        const world = () => oBook(array, all);
        // the author's own: a value no formula reads (Tab2 E6), then the move; the author flushes each
        for (const authorIsA of [true, false]) {
            for (const authorSplits of [true, false]) {
                it(`the author ${authorIsA ? 'A' : 'B'} ${authorSplits ? 'takes the write and the move in two calculations, the other client in one' : 'takes them in one calculation, the other client in two'} [${wname}]`, async () => {
                    const A = joiner(world(), 'A');
                    const B = joiner(world(), 'B');
                    await rest(A.h, B.h);
                    const [X, Y] = authorIsA ? [A, B] : [B, A];
                    await put(X.h, 's2', 5, 4, num(7));
                    const op1 = X.ed.flush();
                    if (authorSplits) await rest(X.h);
                    await order(X.h, 's3', 0);
                    const op2 = X.ed.flush();
                    await rest(X.h);
                    Y.ed.apply(structuredClone(op1));
                    if (!authorSplits) {
                        await rest(Y.h);
                        await turn();
                    }
                    Y.ed.apply(structuredClone(op2));
                    await rest(Y.h);
                    await turn();
                    const diffs = await check(A, B);
                    console.log(`R27 timing author ${X.name} ${authorSplits ? 'splits' : 'merges'} [${wname}] | ops ${JSON.stringify(op1.map((o) => o.t))} ${JSON.stringify(op2.map((o) => o.t))} | A ${readersOf(A.h, all.length)} B ${readersOf(B.h, all.length)} | ${diffs.join(' ; ') || 'agree'}`);
                    expect(diffs).toEqual([]);
                }, 300_000);
            }
        }
        // a peer's: the same two operations, back to back on one client and with a calculation between on the other
        for (const [oname, ops] of [['the write, then the move', [WRITE, moveOp('s3', 0)]], ['the move, then the write', [moveOp('s3', 0), WRITE]]] as Array<[string, Op[]]>) {
            for (const fastIsA of [true, false]) {
                it(`a peer's ${oname}: ${fastIsA ? 'A in one calculation, B in two' : 'B in one calculation, A in two'} [${wname}]`, async () => {
                    const A = joiner(world(), 'A');
                    const B = joiner(world(), 'B');
                    await rest(A.h, B.h);
                    const [fast, slow] = fastIsA ? [A, B] : [B, A];
                    fast.ed.apply(structuredClone([ops[0]!]));
                    fast.ed.apply(structuredClone([ops[1]!]));
                    slow.ed.apply(structuredClone([ops[0]!]));
                    await rest(A.h, B.h);
                    await turn();
                    slow.ed.apply(structuredClone([ops[1]!]));
                    await rest(A.h, B.h);
                    await turn();
                    const diffs = await check(A, B);
                    console.log(`R27 timing peer ${oname} [${fastIsA ? 'A fast' : 'B fast'}; ${wname}] | A ${readersOf(A.h, all.length)} B ${readersOf(B.h, all.length)} | ${diffs.join(' ; ') || 'agree'}`);
                    expect(diffs).toEqual([]);
                }, 300_000);
            }
        }
    }
});

describe('ASM-AD179 siblings (REQ-AD234): a resized sheet, a sheet inserted, removed or hidden, a change set back within the tick; from the oracle\'s state every party agrees at rest after every step', () => {
    const SIB: Array<[string, readonly string[], Step[]]> = [
        ["the host sets Tab2's row count to 30 and flushes at once (rows.insert, REQ-AD235 countsOut)", BOUNDS, [host('rows 30', (h) => sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 30 }))]],
        ["the host cuts Tab2's row count to 20 and flushes only after the engine's own calculation of it (a host whose flush is later than the debounce)", BOUNDS, [['rows 20, late flush', async ({ A, b }) => {
            sx(A.h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 20 });
            sx(b, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 20 });
            await rest(A.h);
            await turn();
        }]]],
        ["the host sets Tab2's column count to 20, then to 10, flushing late", BOUNDS, [['cols 20, late flush', async ({ A, b }) => {
            sx(A.h, SetWorksheetColumnCountCommand.id, { subUnitId: 's2', columnCount: 20 });
            sx(b, SetWorksheetColumnCountCommand.id, { subUnitId: 's2', columnCount: 20 });
            await rest(A.h);
            await turn();
        }], host('cols 10', (h) => sx(h, SetWorksheetColumnCountCommand.id, { subUnitId: 's2', columnCount: 10 }))]],
        ["the host sets Tab2's row count to 30 and back within the tick (nothing goes out)", BOUNDS, [host('rows 30 and back', (h) => { sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 30 }); sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 24 }); })]],
        ['the host moves Tab3 to the front and back within the tick (nothing goes out)', KINDS.map(([, f]) => f), [host('move and back', (h) => { sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }); sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 2 }); })]],
        ['a peer inserts rows at the end of Tab2, then columns at the end of Tab2', BOUNDS, [peerStep('peer rows.insert', [{ t: 'rows.insert', sheet: 's2', at: 24, n: 4 } as unknown as Op]), peerStep('peer cols.insert', [{ t: 'cols.insert', sheet: 's2', at: 14, n: 2 } as unknown as Op])]],
        ['the host inserts a sheet between Tab1 and Tab2, then removes it', KINDS.map(([, f]) => f), [host('insert', (h) => ex(h, InsertSheetCommand.id, { index: 1, sheet: { id: 's9', name: 'Mid' } })), host('remove', (h) => ex(h, RemoveSheetCommand.id, { subUnitId: 's9' }))]],
        ['the host hides Tab2 (no calculation), then writes Tab2 E6', KINDS.map(([, f]) => f), [host('hide', (h) => ex(h, SetWorksheetHideCommand.id, { subUnitId: 's2' })), host('write', (h) => put(h, 's2', 5, 4, num(3)))]],
        ['the host removes Tab2 (the readers read #REF!)', KINDS.map(([, f]) => f), [host('remove Tab2', (h) => ex(h, RemoveSheetCommand.id, { subUnitId: 's2' }))]],
        ['a peer hides Tab2, then moves it to the front', KINDS.map(([, f]) => f), [peerStep('peer hide', [{ t: 'sheet.set', sheet: 's2', props: { hidden: 1 } } as unknown as Op]), peerStep('peer move', [moveOp('s2', 0)])]],
        ['the host moves Tab3, then a style on a reader (a calculation with no cell work, then one the style command does not pass on)', KINDS.map(([, f]) => f), [host('Tab3 to 1', (h) => order(h, 's3', 1)), host('bold', (h) => ex(h, SetStyleCommand.id, { subUnitId: 's3', range: rng(4, 2), style: { type: 'bl', value: 1 } }))]],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [sname, readers, list] of SIB) {
            it(`${sname} [${wname}]`, async () => {
                const log = (A: Side, B: Side, b: Headless) => `A ${readersOf(A.h, readers.length)} B ${readersOf(B.h, readers.length)} bare ${readersOf(b, readers.length)}`;
                const first = await steps(() => oBook(array, readers), list, log, `sibling ${sname} [${wname}]`);
                expect(first).toBe('');
            }, 300_000);
        }
    }
});

/**
 * The same siblings in FOLLOWUP-E1's world (round 28, FOLLOWUP-D2; R28A-A1, REQ-AD239 (ii)): `e1Book(moved)`, where any
 * calculation the engine computes a formula in writes the pre-calculation's record of D6 (ASM-AD169). The worlds above
 * have no such hazard: there round 27's code was right and round 28's main too; here round 28's main left every present
 * client at D6 0 for a change set back within the tick (lane D's d54, d62b), where the bare Univer, a joiner and the
 * oracle show 500. Every party agrees at rest after every step, and the bare Univer shows what the oracle shows.
 */
describe('ASM-AD179 siblings in FOLLOWUP-E1\'s world (round 28, FOLLOWUP-D2; REQ-AD239 (ii)): a change set back within the tick, by the host or in a peer\'s batch, makes no calculation compute; every party and the bare Univer agree with the oracle at rest', () => {
    const E1SIB: Array<[string, Step[]]> = [
        ["the host sets Tab2's row count to 30 and back within the tick (nothing goes out)", [host('rows 30 and back', (h) => { sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 30 }); sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 24 }); })]],
        ['the host moves Tab3 to the front and back within the tick (two `sheet.move` go out)', [host('move and back', (h) => { sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }); sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 2 }); })]],
        ['the host moves Tab2 to the front and undoes it within the tick', [host('move and undo', (h) => { sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's2', order: 0 }); sx(h, UndoCommand.id); })]],
        ['a peer moves Tab1 to the end and back in one batch', [peerStep('peer move and back', [moveOp('s1', 2), moveOp('s1', 0)], (h) => { sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's1', order: 2 }); sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's1', order: 0 }); })]],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [sname, list] of E1SIB) {
            it(`${sname} [${wname}]`, async () => {
                const log = (A: Side, B: Side, b: Headless) => `D6 A ${String(shown(A.h, 's1', 5, 3))} B ${String(shown(B.h, 's1', 5, 3))} bare ${String(shown(b, 's1', 5, 3))}`;
                const bareD6: unknown[] = [];
                const first = await steps(() => e1Book(true, false, array), list, (A, B, b) => {
                    bareD6.push(shown(b, 's1', 5, 3));
                    return log(A, B, b);
                }, `sibling E1 ${sname} [${wname}]`);
                expect(first).toBe('');
                // the bare Univer given the same commands: the step changes nothing on it (with the array its own load's
                // calculation computes and writes D6's record, 0: LIM-AD85, the engine's own, before any step)
                expect(new Set(bareD6).size).toBe(1);
                if (!array) expect(bareD6[0]).toBe(500);
            }, 300_000);
        }
    }
});

/**
 * R27A-A1's variant (lane A's a01v; the coordinator's follow-up A3): a volatile reader of the text member. The engine
 * computes every formula that calls `RAND`, `RANDBETWEEN`, `NOW` or `TODAY` in every calculation (ASM-AD180, ASM-AD166),
 * whatever its argument names; a count set and set back, or a sheet moved and back, within one tick changes nothing in the
 * model, hands out nothing (the move: two moves), and Univer's own calculation of it names the unit's references only. On
 * the round-27 code (`cellWork` false) the author left the oracle from a state where every client showed it.
 */
describe('R27A-A1 variant (REQ-AD234, ASM-AD180): a volatile reader of a text member, and a change set back within one tick; from the oracle\'s state every party agrees at rest after every step', () => {
    const VOLATILE: Array<[string, string]> = [
        ['RAND', '=Tab1!D2+RAND()*0+1'],
        ['NOW', '=Tab1!D2+NOW()*0+1'],
        ['TODAY', '=Tab1!D2+TODAY()*0+1'],
    ];
    const ONE_TICK: Array<[string, Step[]]> = [
        ["Tab2's row count 24 -> 30 -> 24 in one tick (nothing goes out)", [host('rows 30 and back', (h) => { sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 30 }); sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 24 }); })]],
        ["Tab2's column count 14 -> 20 -> 14 in one tick (nothing goes out)", [host('cols 20 and back', (h) => { sx(h, SetWorksheetColumnCountCommand.id, { subUnitId: 's2', columnCount: 20 }); sx(h, SetWorksheetColumnCountCommand.id, { subUnitId: 's2', columnCount: 14 }); })]],
        ['Tab3 to the front and back in one tick (two moves go out)', [host('move and back', (h) => { sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }); sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 2 }); })]],
        ["control: Tab2's row count 24 -> 30 (rows.insert goes out: the full calculation of REQ-AD102 on both)", [host('rows 30', (h) => sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 30 }))]],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [vname, f] of VOLATILE) {
            for (const [sname, list] of ONE_TICK) {
                it(`${sname}: reader ${vname} [${wname}]`, async () => {
                    const log = (A: Side, B: Side, b: Headless) => `A ${readersOf(A.h, 1)} B ${readersOf(B.h, 1)} bare ${readersOf(b, 1)}`;
                    const first = await steps(() => oBook(array, [f]), list, log, `A1 volatile ${vname}: ${sname} [${wname}]`);
                    expect(first).toBe('');
                }, 300_000);
            }
        }
    }
});

// ---- a randomised check: the same sequence, split into calculations at random points, with sheet moves and count sets ----
function rand(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
type Item = { peer: Op[] } | { host: (h: Headless) => Promise<unknown>; label: string; ops?: Op[] };
/** the randomised world: every reader kind, a group reader, a SUM of the members' column and a volatile reader (R27A-A1's variant); Tab2 B1 `=A1*2` */
function rBook(): Book {
    return bookOf([
        ['s1', 'Tab1', Object.fromEntries(Array.from({ length: 20 }, (_, r) => [r, { 7: num(100 * (r + 1)), ...(r === 1 ? { 3: { f: 'B1', si: 'g' } } : {}), ...(r === 14 ? { 3: { f: '=H15*2', si: 'g' } } : {}) }]))],
        ['s2', 'Tab2', { 0: { 0: num(1), 1: { f: '=A1*2' } } }],
        ['s3', 'Tab3', { ...Object.fromEntries(KINDS.map(([, f], i) => [4 + i, { 2: { f } }])), 10: { 2: { f: '=SUM(Tab1!D1:D10)' } }, 12: { 2: { f: PLAIN } }, 14: { 2: { f: '=Tab1!D2+RAND()*0+1' } } }],
    ]);
}
function sequence(seed: number): { items: Item[]; text: string[] } {
    const r = rand(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const items: Item[] = [];
    const text: string[] = [];
    for (let i = 0; i < 8; i++) {
        const k = 1 + Math.floor(r() * 9);
        const kind = pick(['input', 'unread', 'reader', 'head', 'member', 'nontext', 'nontext', 'rows', 'pmove', 'pmove', 'hmove', 'hmove', 'hcount', 'hinput', 'hmoveback'] as const);
        const sheet = ['s1', 's2', 's3'][k % 3]!;
        const to = (k >> 1) % 3;
        if (kind === 'input') items.push({ peer: [cellsOp('s2', { 0: { 0: num(k) } })] });
        else if (kind === 'unread') items.push({ peer: [cellsOp('s2', { 5: { 4: num(k) } })] });
        else if (kind === 'reader') items.push({ peer: [cellsOp('s3', { 11: { 2: { f: `=Tab1!D2*${k}+INDIRECT("Tab2!A1")` } } })] });
        else if (kind === 'head') items.push({ peer: [cellsOp('s1', { 14: { 3: { f: `=H${10 + k}*2`, si: 'g' } } })] });
        else if (kind === 'member') items.push({ peer: [cellsOp('s1', { 3: { 3: { f: 'B1', si: 'g' } } })] });
        // R27A-A2: the member every reader reads, written with an `f` that is not a text (or back to a text one)
        else if (kind === 'nontext') items.push({ peer: [cellsOp('s1', { 1: { 3: { f: [0, false, true, 1, 'B1'][k % 5], si: 'g' } } })] });
        else if (kind === 'rows') items.push({ peer: [{ t: 'rows.insert', sheet: 's1', at: 20 + (k % 3), n: 1 } as unknown as Op] });
        else if (kind === 'pmove') items.push({ peer: [moveOp(sheet, to)] });
        else if (kind === 'hmove') items.push({ host: (h) => order(h, sheet, to), label: `host ${sheet} to ${to}` });
        else if (kind === 'hcount') items.push({ host: async (h) => sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 20 + k }), label: `host Tab2 rows ${20 + k}` });
        else if (kind === 'hmoveback') items.push({ host: async (h) => { sx(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: to }); sx(h, UndoCommand.id); }, label: `host ${sheet} to ${to} and undone` });
        else items.push({ host: (h) => put(h, 's2', 1, 0, num(k)), label: `host Tab2!A2 = ${k}` });
        const last = items[items.length - 1]!;
        text.push('peer' in last ? JSON.stringify(last.peer[0]).slice(0, 48) : last.label);
    }
    return { items, text };
}
/** Apply `items` to `s` in ticks cut at random points (`cut`): within a tick the operations go in back to back, between ticks the engine comes to rest. */
async function run(s: Side, items: Item[], cut: () => boolean, isHost: boolean): Promise<void> {
    let pending: Op[] = [];
    const go = async () => {
        if (pending.length) s.ed.apply(structuredClone(pending));
        pending = [];
        await rest(s.h);
        await turn();
    };
    for (const it of items) {
        if ('peer' in it) pending.push(...it.peer);
        else if (isHost) {
            if (pending.length) s.ed.apply(structuredClone(pending));
            pending = [];
            await it.host(s.h);
            it.ops = s.ed.flush();
        } else pending.push(...(it.ops ?? []));
        if (cut()) await go();
    }
    await go();
}
/**
 * Fixed seeds (R27_SEEDS, a comma list, runs others). Chosen by a scan of seeds 1..64 (`logs/seed-scan2-r27.log`,
 * `logs/seed-scan2-fixed.log`): on the round-27 code 21 of 64 differ (9, 17, 33, 46, 50 with sheet moves and no member
 * written with an `f` that is not a text: R27A-A1; 27 with such a member and no move: R27A-A2; 1, 2, 15, 44 with both);
 * on the fixed code 64 of 64 agree. 3 and 4 agree on both.
 */
const SEEDS = process.env.R27_SEEDS ? process.env.R27_SEEDS.split(',').map(Number) : [1, 2, 3, 4, 9, 15, 17, 27, 33, 44, 46, 50];
describe('REQ-AD234: a randomised check of the constraint with sheet moves and count sets (fixed seeds)', () => {
    for (const seed of SEEDS) {
        it(`seed ${seed}: three clients take in one sequence in calculations cut at random points and show the same at rest, and what a fresh Univer shows`, async () => {
            const { items, text } = sequence(seed);
            const r = rand(seed * 7919 + 1);
            const sides = ['A', 'B', 'C'].map((n) => joiner(rBook(), n));
            await rest(...sides.map((s) => s.h));
            for (const [i, s] of sides.entries()) {
                await run(s, items, () => r() < 0.45, i === 0);
                if (i > 0) continue;
                // what the author hands out late (REQ-AD151) goes to the others last
                await turn();
                await turn();
                const tail = s.ed.flush();
                if (tail.length) items.push({ peer: tail });
            }
            await rest(...sides.map((s) => s.h));
            const diffs = await compareSides(sides);
            console.log(`R27 random seed ${seed} | ${text.join(' ; ')} | readers: ${sides.map((s) => `${s.name} ${readersOf(s.h, KINDS.length)}`).join(' ')} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
        }, 300_000);
    }
});

// ---- R27A-A2 (lane A's a02, a02t; the coordinator's follow-up A2): a member whose `f` is not a text ----
/**
 * Lane A's a02 world: Tab1 H1..H20 = 100..2000, D15 `{f:'=H15*2', si:'g'}`, D2 `member` (when given: `{f: X, si:'g'}`,
 * which the engine computes by D15's formula moved up, =H2*2 = 400); Tab2 A1 = 1; Tab3 C5 `=Tab1!D2+Tab2!A1`, C6
 * `=SUM(Tab1!D1:D3)`; with `array` `=SEQUENCE(2)` at Tab3 (20,0). The oracle shows 401 in C5 (405 after A1 = 5).
 */
function a2Book(array: boolean, member?: unknown): Book {
    const t1: Cells = {};
    for (let r = 0; r < 20; r++) t1[r] = { 7: num(100 * (r + 1)) };
    if (member !== undefined) t1[1]![3] = member;
    t1[14]![3] = { f: '=H15*2', si: 'g' };
    const t3: Cells = { 4: { 2: { f: '=Tab1!D2+Tab2!A1' } }, 5: { 2: { f: '=SUM(Tab1!D1:D3)' } } };
    if (array) t3[20] = { 0: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', { 0: { 0: num(1) } }], ['s3', 'Tab3', t3]]);
}
/** `f` of the finding (the sheets plugin drops the member's result, the round-26 test did not take it for a text member) */
const NONTEXT: Array<[string, unknown]> = [['0', 0], ['false', false], ['true', true], ['1', 1]];
/** the controls: a text member (dropped, taken before), a number-like text (dropped, taken before), `""` (a member whose result is kept) */
const FCONTROLS: Array<[string, unknown]> = [['"B1" (control: a text member)', 'B1'], ['"7" (control: a number-like text)', '7'], ['"" (control: the result is kept)', '']];
const a2Shown = (h: Headless) => `${String(shown(h, 's3', 4, 2))}/${String(shown(h, 's3', 5, 2))}`;
const A1 = (h: Headless, v = 5) => put(h, 's2', 0, 0, num(v));

describe('R27A-A2 (REQ-AD234, ASM-AD181): a member whose `f` is not a text (0, false, true, 1) is dropped by the sheets plugin as a text member is; its readers agree on every client at rest, however the operations fell into calculations', () => {
    for (const [wname, array] of WORLDS) {
        for (const [fname, X] of [...NONTEXT, ...FCONTROLS]) {
            const member = { f: X, si: 'g' };
            it(`f: ${fname}: loaded, then the host writes the reader's other input Tab2!A1 [${wname}]`, async () => {
                const A = joiner(a2Book(array, member), 'A');
                const B = joiner(a2Book(array, member), 'B');
                const b = bare(a2Book(array, member));
                await rest(A.h, B.h, b);
                const d0 = await check(A, B);
                const log = [`load A ${a2Shown(A.h)} B ${a2Shown(B.h)} bare ${a2Shown(b)} ${d0.join(' ; ') || 'agree'}`];
                await A1(A.h);
                await A1(b);
                await rest(b);
                const d = await check(A, B);
                log.push(`A1 = 5: A ${a2Shown(A.h)} B ${a2Shown(B.h)} bare ${a2Shown(b)} | ${d.join(' ; ') || 'agree'}`);
                console.log(`R27 A2 load f ${fname} [${wname}] | ${log.join(' | ')}`);
                expect(d0).toEqual([]);
                expect(d).toEqual([]);
            }, 300_000);
            it(`f: ${fname}: a peer writes the member, then the host writes Tab2!A1 [${wname}]`, async () => {
                const A = joiner(a2Book(array), 'A');
                const B = joiner(a2Book(array), 'B');
                const b = bare(a2Book(array, member));
                await rest(A.h, B.h, b);
                for (const s of [A, B]) s.ed.apply(structuredClone([cellsOp('s1', { 1: { 3: member } })]));
                await rest(A.h, B.h);
                const d0 = await check(A, B);
                await A1(A.h);
                await A1(b);
                await rest(b);
                const d = await check(A, B);
                console.log(`R27 A2 peer f ${fname} [${wname}] | after the peer: A ${a2Shown(A.h)} B ${a2Shown(B.h)} ${d0.join(' ; ') || 'agree'} | A1 = 5: A ${a2Shown(A.h)} B ${a2Shown(B.h)} bare ${a2Shown(b)} | ${d.join(' ; ') || 'agree'}`);
                expect(d0).toEqual([]);
                expect(d).toEqual([]);
            }, 300_000);
            // the author writes H2 (the member's input), then A1; one client takes them in one calculation, the other in two
            for (const authorIsA of [true, false]) {
                for (const authorSplits of [true, false]) {
                    it(`f: ${fname}: the author ${authorIsA ? 'A' : 'B'} writes H2 then A1, ${authorSplits ? 'in two calculations; the other client in one' : 'in one calculation; the other client in two'} [${wname}]`, async () => {
                        const A = joiner(a2Book(array, member), 'A');
                        const B = joiner(a2Book(array, member), 'B');
                        const b = bare(a2Book(array, member));
                        await rest(A.h, B.h, b);
                        const [X0, Y] = authorIsA ? [A, B] : [B, A];
                        await put(X0.h, 's1', 1, 7, num(300));
                        await put(b, 's1', 1, 7, num(300));
                        const op1 = X0.ed.flush();
                        if (authorSplits) await rest(X0.h);
                        await A1(X0.h);
                        await A1(b);
                        const op2 = X0.ed.flush();
                        await rest(X0.h, b);
                        Y.ed.apply(structuredClone(op1));
                        if (!authorSplits) {
                            await rest(Y.h);
                            await turn();
                        }
                        Y.ed.apply(structuredClone(op2));
                        await rest(Y.h);
                        await turn();
                        const mid = `A ${a2Shown(A.h)} B ${a2Shown(B.h)} bare ${a2Shown(b)}`;
                        const d = await check(A, B);
                        console.log(`R27 A2 timing f ${fname} author ${X0.name} ${authorSplits ? 'splits' : 'merges'} [${wname}] | ${mid} | ${d.join(' ; ') || 'agree'}`);
                        expect(d).toEqual([]);
                    }, 300_000);
                }
            }
        }
    }
});

/**
 * The siblings of R27A-A2: every other place that tells a member whose result the sheets plugin drops by the type of its
 * `f` (the record's list), each with `f` 0 and true: REQ-AD229's run when such a member's result stops being a reference
 * (`resultsDropped`; R23A-A1's p03 shapes), a value written over it (REQ-AD224 `valueWins`), its group's formula cell
 * rewritten (REQ-AD125, REQ-AD228) or written as a value (REQ-AD90 `orphanResults`), the host writing it itself.
 */
describe('R27A-A2 siblings (REQ-AD229, REQ-AD224, REQ-AD125, REQ-AD228, REQ-AD90): a member whose `f` is not a text, wherever the adapters tell such a member; every party agrees at rest after every step', () => {
    const log = (A: Side, B: Side, b: Headless) => `D2 A ${String(shown(A.h, 's1', 1, 3))} B ${String(shown(B.h, 's1', 1, 3))} bare ${String(shown(b, 's1', 1, 3))}; C5/C6 A ${a2Shown(A.h)} B ${a2Shown(B.h)} bare ${a2Shown(b)}`;
    const P03: Array<[string, Cells, number, number, unknown]> = [
        ['D1 =OFFSET(H1,G1,0), G2 = -5', { 0: { 3: { f: '=OFFSET(H1,G1,0)', si: 'g' } } }, 1, 6, num(-5)],
        ['D1 =CHOOSE(G1,H1,5), G2 = 2', { 0: { 3: { f: '=CHOOSE(G1,H1,5)', si: 'g' }, 6: num(1) }, 1: { 6: num(1) }, 2: { 6: num(1) } }, 1, 6, num(2)],
    ];
    /** R23A-A1's p03 world with D2 `{f: X, si: g}` and D3 `{si: g}`, the readers of a2Book */
    const p03 = (array: boolean, extra: Cells, X: unknown): Book => {
        const cells: Cells = structuredClone(extra);
        for (let r = 0; r < 20; r++) (cells[r] ??= {})[7] = num(100 * (r + 1));
        cells[1]![3] = { f: X, si: 'g' };
        cells[2]![3] = { si: 'g' };
        const t3: Cells = { 4: { 2: { f: '=Tab1!D2+Tab2!A1' } }, 5: { 2: { f: '=SUM(Tab1!D1:D3)' } } };
        if (array) t3[20] = { 0: { f: '=SEQUENCE(2)' } };
        return bookOf([['s1', 'Tab1', cells], ['s2', 'Tab2', { 0: { 0: num(1) } }], ['s3', 'Tab3', t3]]);
    };
    for (const [wname, array] of WORLDS) {
        for (const [fname, X] of [['0', 0], ['true', true]] as Array<[string, unknown]>) {
            for (const [what, extra, r, c, cell] of P03) {
                it(`REQ-AD229: ${what} by the host, D2 f: ${fname} [${wname}]`, async () => {
                    const first = await steps(() => p03(array, extra, X), [host(`G2 ${JSON.stringify(cell)}`, (h) => put(h, 's1', r, c, cell)), host('A1 = 5', (h) => A1(h))], log, `A2 sibling REQ-AD229 host ${what} f ${fname} [${wname}]`);
                    expect(first).toBe('');
                }, 300_000);
                it(`REQ-AD229: ${what} by a peer, D2 f: ${fname} [${wname}]`, async () => {
                    const first = await steps(() => p03(array, extra, X), [peerStep(`peer G2 ${JSON.stringify(cell)}`, [cellsOp('s1', { [r]: { [c]: cell } })], (h) => put(h, 's1', r, c, cell)), host('A1 = 5', (h) => A1(h))], log, `A2 sibling REQ-AD229 peer ${what} f ${fname} [${wname}]`);
                    expect(first).toBe('');
                }, 300_000);
            }
            const world = () => a2Book(array, { f: X, si: 'g' });
            const OTHER: Array<[string, Step[]]> = [
                ['REQ-AD224: the host writes a value over D2, then A1', [host('D2 = 7', (h) => put(h, 's1', 1, 3, num(7))), host('A1 = 5', (h) => A1(h))]],
                ['REQ-AD125, REQ-AD228: a peer rewrites the group\'s formula cell D15, then the host writes A1', [peerStep('peer D15 =H15*3', [cellsOp('s1', { 14: { 3: { f: '=H15*3', si: 'g' } } })], (h) => put(h, 's1', 14, 3, { f: '=H15*3', si: 'g' })), host('A1 = 5', (h) => A1(h))]],
                ['REQ-AD90, REQ-AD228: the host writes the group\'s formula cell D15 as a value, then A1', [host('D15 = 9', (h) => put(h, 's1', 14, 3, num(9))), host('A1 = 5', (h) => A1(h))]],
            ];
            for (const [what, list] of OTHER) {
                it(`${what}, D2 f: ${fname} [${wname}]`, async () => {
                    const first = await steps(world, list, log, `A2 sibling ${what} f ${fname} [${wname}]`);
                    expect(first).toBe('');
                }, 300_000);
            }
            it(`the host writes D2 as \`{f: ${fname}, si: g}\` itself, then A1 [${wname}]`, async () => {
                const first = await steps(() => a2Book(array), [host('D2 member', (h) => put(h, 's1', 1, 3, { f: X, si: 'g' })), host('A1 = 5', (h) => A1(h))], log, `A2 sibling host member f ${fname} [${wname}]`);
                expect(first).toBe('');
            }, 300_000);
        }
    }
});

/**
 * The last sibling place: `keepResultsOnFormulas` (REQ-AD227) keeps the engine's copy of a cell in a blocked array's way
 * (ASM-AD21, ASM-AD167) by a test of a text `f` (and the D1217 ruling on QB1's text primaries); R24A-B1's shapes (B's
 * seed 509) with the member written over the spill cell as `{f: X, si: 'g3'}`, X 0 and true, and the text control.
 */
describe('R27A-A2 siblings (REQ-AD227, ASM-AD167): a member whose `f` is not a text written over a blocked array\'s spill cell, with and without its group\'s formula cell; every party agrees at rest after every step', () => {
    const spillBook = (): Book => {
        const t1: Cells = {};
        for (let r = 0; r < 5; r++) t1[r] = { 2: num(r + 1), 3: num(10 * (r + 1)), 4: num(100 * (r + 1)) };
        return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab 2', { 14: { 8: { f: '=SEQUENCE(2)' } } }]]);
    };
    const PRIMARY: Cells = { 2: { 0: { f: '=SUM(Tab1!C1:E5)', si: 'g3' } } };
    const log = (A: Side, B: Side, b: Headless) => `I16 A ${JSON.stringify(shown(A.h, 's2', 15, 8))} B ${JSON.stringify(shown(B.h, 's2', 15, 8))} bare ${JSON.stringify(shown(b, 's2', 15, 8))}`;
    for (const [fname, X] of [['0', 0], ['true', true], ['"=" (control: a text member)', '=']] as Array<[string, unknown]>) {
        const member = { f: X, si: 'g3' };
        const CASES: Array<[string, Step[]]> = [
            ['the host writes the member over the spill, a peer writes the group\'s formula cell', [host('member', (h) => put(h, 's2', 15, 8, member)), peerStep('peer primary', [cellsOp('s2', PRIMARY)], (h) => put(h, 's2', 2, 0, PRIMARY[2]![0]))]],
            ['a peer writes the member over the spill, the host writes the group\'s formula cell', [peerStep('peer member', [cellsOp('s2', { 15: { 8: member } })], (h) => put(h, 's2', 15, 8, member)), host('primary', (h) => put(h, 's2', 2, 0, PRIMARY[2]![0]))]],
            ['the host writes the member over the spill, no formula cell of its group', [host('member', (h) => put(h, 's2', 15, 8, member))]],
            ['a peer writes the member over the spill, no formula cell of its group', [peerStep('peer member', [cellsOp('s2', { 15: { 8: member } })], (h) => put(h, 's2', 15, 8, member))]],
        ];
        for (const [what, list] of CASES) {
            it(`f: ${fname}: ${what}`, async () => {
                const first = await steps(spillBook, list, log, `A2 sibling spill f ${fname}: ${what}`);
                expect(first).toBe('');
            }, 300_000);
        }
    }
});

// ---- R27A-A2 through sessions: a hub, an in-memory net, a model-only peer (lane A's a02t, lane D's `Cluster`) ----
interface Live extends Side {
    session: Session;
}
class Room {
    readonly storage = new MemoryStorage();
    readonly clock = new FakeClock();
    readonly hub: Hub;
    readonly net: Net;
    readonly clients: Live[] = [];
    ghost?: ModelEditor;
    private keys = 0;
    constructor(readonly initial: Book) {
        this.hub = new Hub({ anonymousWriters: true, storage: this.storage, create: () => cloneBook(initial), room: { clientId: (key: string) => key } as never, now: () => this.clock.t });
        this.net = new Net(this.hub);
    }
    private session(name: string, editor: unknown): Session {
        let n = 0;
        const s = new Session({ unit: 'doc', editor: editor as never, connect: this.net.connector(name), clock: this.clock, random: () => 0.5, newKey: () => (n++ === 0 ? `${name}${this.keys++}` : `${name}${this.keys++}#${n}`), firstSeq: () => 0 });
        open.push({ dispose: () => void s.close() });
        return s;
    }
    join(name: string): Live {
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'structure', rest: 8 });
        open.push(ed);
        const session = this.session(name, ed);
        session.start();
        const c: Live = { name, h, ed, session };
        this.clients.push(c);
        return c;
    }
    joinGhost(): void {
        this.ghost = new ModelEditor(this.initial);
        this.session('ghost', this.ghost).start();
    }
    peer(op: Op): string | null {
        return this.ghost!.local(structuredClone(op));
    }
    /** frames moved, engines idle, sessions settled, twice in a row */
    async settle(): Promise<boolean> {
        let calm = 0;
        for (let i = 0; i < 40; i++) {
            await this.net.settle();
            await rest(...this.clients.map((c) => c.h));
            await turn();
            await turn();
            await this.net.settle();
            const live = this.clients.every((c) => c.session.phase === 'live' && c.session.settled);
            calm = live ? calm + 1 : 0;
            if (calm >= 2) return true;
            if (!live) this.clock.advance(1000);
        }
        return false;
    }
}
describe('R27A-A2 through sessions (lane A\'s a02t): a model-only peer sends the member `{f: X, si: g}`, the hub takes it; (a) the host then writes Tab2!A1 only; (b) the host writes H2 and A1 a calculation apart, the frames reach the other client together', () => {
    for (const [wname, array] of WORLDS) {
        for (const [fname, X] of [...NONTEXT, FCONTROLS[0]!]) {
            for (const shape of ['a', 'b'] as const) {
                it(`(${shape}) f: ${fname} [${wname}]`, async () => {
                    const w = new Room(a2Book(array));
                    w.joinGhost();
                    const A = w.join('A');
                    const B = w.join('B');
                    const b = bare(a2Book(array, { f: X, si: 'g' }));
                    expect(await w.settle()).toBe(true);
                    const refused = w.peer(cellsOp('s1', { 1: { 3: { f: X, si: 'g' } } }));
                    expect(await w.settle()).toBe(true);
                    const log = [`peer: refused ${JSON.stringify(refused)} A ${a2Shown(A.h)} B ${a2Shown(B.h)}`];
                    if (shape === 'b') {
                        await put(A.h, 's1', 1, 7, num(300));
                        await put(b, 's1', 1, 7, num(300));
                        await rest(A.h);
                        await turn();
                        await rest(A.h);
                        log.push(`A after H2 ${a2Shown(A.h)}`);
                    }
                    await A1(A.h);
                    await A1(b);
                    await rest(A.h, b);
                    expect(await w.settle()).toBe(true);
                    const C = joiner(cloneBook(A.ed.model), 'C');
                    await rest(A.h, B.h, C.h);
                    const d = await compareSides([A, B, C]);
                    log.push(`rest A ${a2Shown(A.h)} B ${a2Shown(B.h)} C ${a2Shown(C.h)} bare ${a2Shown(b)} | ${d.join(' ; ') || 'agree'}`);
                    console.log(`R27 A2 session (${shape}) f ${fname} [${wname}] | ${log.join(' | ')}`);
                    expect(refused).toBe(null);
                    expect(d).toEqual([]);
                }, 300_000);
            }
        }
    }
});

// ---- R27A-B1 (lane B's p02; LIM-AD83, 10 LIM-243): pinned ----
/**
 * LIM-AD77's world (`adapters.r26.test.ts` `w77`): A3 = 5 leaves the text member D3 showing nothing on every client present
 * (the oracle 300). `boldD3`: D3 bold from the load (for a format cleared, R27A-B3's other forms).
 */
function w77(array: boolean, boldD3 = false): Book {
    const t1: Cells = { 0: { 3: { f: '=CHOOSE(IF(N($C$3)=5,1,2),H1,5)', si: 'g' }, 4: { f: '=INDIRECT("D3")' } } };
    for (let r = 0; r < 6; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
    t1[0]![7] = { v: 100, t: 2, s: { bl: 1 } };
    t1[2]![0] = num(1);
    t1[2]![2] = { f: '=A3' };
    t1[2]![3] = boldD3 ? { f: 'B1', si: 'g', s: { bl: 1 } } : { f: 'B1', si: 'g' };
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    if (array) t2[14] = { 8: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2]]);
}
describe('R27A-B1 (LIM-AD83, 10 LIM-243; pinned): in LIM-AD77\'s state, whether the member is healed depends on how a later write fell into calculations', () => {
    const OP1 = cellsOp('s1', { 2: { 0: num(5) } });
    const OP2 = cellsOp('s1', { 9: { 9: num(3) } });
    const OP3 = cellsOp('s1', { 10: { 10: num(4) } });
    for (const fastIsA of [true, false]) {
        it(`a peer's A3 = 5, then J10 = 3 (nothing reads it): ${fastIsA ? 'A in one calculation, B in two' : 'B in one calculation, A in two'}; no split since R27A-E1, and K11 = 4 heals neither [no array]`, async () => {
            const A = joiner(w77(false), 'A');
            const B = joiner(w77(false), 'B');
            await rest(A.h, B.h);
            const [fast, slow] = fastIsA ? [A, B] : [B, A];
            fast.ed.apply(structuredClone([OP1]));
            fast.ed.apply(structuredClone([OP2]));
            slow.ed.apply(structuredClone([OP1]));
            await rest(A.h, B.h);
            await turn();
            const mid = [shown(fast.h, 's1', 2, 3), shown(slow.h, 's1', 2, 3)];
            slow.ed.apply(structuredClone([OP2]));
            await rest(A.h, B.h);
            await turn();
            await settle(A, B);
            const split = [shown(fast.h, 's1', 2, 3), shown(slow.h, 's1', 2, 3)];
            const splitDiffs = shownDiff(shownState(A.h), shownState(B.h), 4);
            for (const s of [A, B]) s.ed.apply(structuredClone([OP3]));
            await rest(A.h, B.h);
            await turn();
            const healed = await check(A, B);
            const after = [shown(fast.h, 's1', 2, 3), shown(slow.h, 's1', 2, 3)];
            console.log(`R27 R27A-B1 [${fastIsA ? 'A fast' : 'B fast'}] | after A3 = 5: fast ${String(mid[0])} slow ${String(mid[1])} | after J10: fast ${String(split[0])} slow ${String(split[1])} | ${splitDiffs.join(' ; ') || 'agree'} | after K11: fast ${String(after[0])} slow ${String(after[1])} | ${healed.join(' ; ') || 'agree'}`);
            // R27A-E1 (REQ-AD239): the calculation of J10 alone (nothing reads it) computes nothing, as a bare Univer's: the
            // split is cured in this shape (it was [null, 300]); K11 (nothing reads it either) heals neither client (it was
            // [300, 300]): LIM-AD77's state stays, alike on the present clients, and the joiner shows the oracle
            expect(split).toEqual([null, null]);
            expect(after).toEqual([null, null]);
            expect(healed.filter(present)).toEqual([]);
        }, 300_000);
    }
    it('the bare control: two bare Univers, the same two writes, the same two timings: both keep D3 empty', async () => {
        const fast = bare(w77(false));
        const slow = bare(w77(false));
        await rest(fast, slow);
        await Promise.all([put(fast, 's1', 2, 0, num(5)), put(fast, 's1', 9, 9, num(3))]);
        await put(slow, 's1', 2, 0, num(5));
        await rest(fast, slow);
        await turn();
        await put(slow, 's1', 9, 9, num(3));
        await rest(fast, slow);
        await turn();
        const got = [shown(fast, 's1', 2, 3), shown(slow, 's1', 2, 3)];
        console.log(`R27 R27A-B1 bare control | fast ${String(got[0])} slow ${String(got[1])}`);
        expect(got).toEqual([null, null]);
    }, 300_000);
    it('the array world: the run at rest brings both clients to the oracle (no split)', async () => {
        const A = joiner(w77(true), 'A');
        const B = joiner(w77(true), 'B');
        await rest(A.h, B.h);
        A.ed.apply(structuredClone([OP1]));
        A.ed.apply(structuredClone([OP2]));
        B.ed.apply(structuredClone([OP1]));
        await rest(A.h, B.h);
        await turn();
        B.ed.apply(structuredClone([OP2]));
        await rest(A.h, B.h);
        await turn();
        const diffs = await check(A, B);
        console.log(`R27 R27A-B1 array | A ${String(shown(A.h, 's1', 2, 3))} B ${String(shown(B.h, 's1', 2, 3))} | ${diffs.join(' ; ') || 'agree'}`);
        expect(diffs).toEqual([]);
    }, 300_000);
});

// ---- R27A-B1 through sessions (lane B's (d), r27b1-session2; the coordinator's follow-up B4; LIM-AD83, 10 LIM-243): pinned ----
/**
 * LIM-AD77's state through real Sessions, a Hub and the in-memory net: the host P writes Tab1!A3 = 5 and Tab1!J10 = 3
 * (nothing reads J10), F and S take P's two entries, a joiner J comes last; then F writes K11 = 4 (nothing reads it).
 * Delivery 'stepped' (lane B's r27b1-session2, unchanged in substance): P's entries go up, F's frames are stepped as they
 * come, S's first frame is stepped and its engine comes to rest before the rest; each of F and S takes the two entries in
 * two calculations. Delivery 'together': the net settles at once, F and S take both entries back to back, in one
 * calculation. P takes its two edits in one calculation when they fall within one debounce window ('fast', 'macrotask'),
 * in two when its engine comes to rest between them ('rest'). Whichever client took them in fewer calculations keeps D3
 * empty; the joiner shows 300 (the oracle); the digests are equal; K11 = 4 brings every client to 300.
 */
describe('R27A-B1 through sessions (LIM-AD83, 10 LIM-243; pinned): in LIM-AD77\'s state every present client keeps D3 empty since R27A-E1, however it takes the host\'s two edits; the next write that nothing reads heals none', () => {
    const MODES: Array<['fast' | 'macrotask' | 'rest', string]> = [
        ['fast', 'A3 = 5 and J10 = 3 with no turn between them'],
        ['macrotask', 'A3 = 5, a turn, J10 = 3 (within the debounce window still)'],
        ['rest', 'the engine at rest between the two'],
    ];
    // D3 at rest on P, F, S, J (pinned). Round 27 before R27A-E1: the client that took the two in one calculation kept it
    // empty, one that took J10 in a calculation of its own showed 300 (stepped: fast and macrotask [null, 300, 300, 300],
    // rest [300, 300, 300, 300]; together: rest [300, null, null, 300]). Since R27A-E1 (REQ-AD239) J10's calculation
    // computes nothing on any client, as a bare Univer's: every present client keeps it empty, the joiner shows 300
    const SPLIT: Record<string, Record<string, unknown[]>> = {
        stepped: { fast: [null, null, null, 300], macrotask: [null, null, null, 300], rest: [null, null, null, 300] },
        together: { fast: [null, null, null, 300], macrotask: [null, null, null, 300], rest: [null, null, null, 300] },
    };
    // present clients: P, F and S with each other (the joiner J and the oracle show 300: LIM-AD77)
    const presentPFS = (d: string) => /^P~[FS] /.test(d) || d === 'digests differ' || d.endsWith('Univer is not its model');
    for (const delivery of ['stepped', 'together'] as const) {
        for (const [mode, mname] of MODES) {
            it(`${mname}; delivery ${delivery} (no array)`, async () => {
                const w = new Room(w77(false));
                const P = w.join('P');
                const F = w.join('F');
                const S = w.join('S');
                expect(await w.settle()).toBe(true);
                await put(P.h, 's1', 2, 0, num(5));
                if (mode === 'rest') await rest(P.h);
                if (mode !== 'fast') await turn();
                await put(P.h, 's1', 9, 9, num(3));
                if (mode === 'rest') await rest(P.h);
                await turn();
                if (delivery === 'stepped') {
                    const link = (n: string) => w.net.live(n)[0]!;
                    while (await w.net.stepUp(link('P'))) {
                        // P's entries reach the hub
                    }
                    const queued = (n: string) => link(n).down.filter((e) => e.kind === 'frame').length;
                    while (queued('F') > 0 && (await w.net.stepDown(link('F')))) {
                        // F: the frames there are, back to back
                    }
                    let first = true;
                    while (queued('S') > 0) {
                        await w.net.stepDown(link('S'));
                        if (first) {
                            first = false;
                            await rest(S.h);
                            await turn();
                        }
                    }
                }
                expect(await w.settle()).toBe(true);
                const J = w.join('J');
                expect(await w.settle()).toBe(true);
                const all = [P, F, S, J];
                const d3 = () => all.map((c) => shown(c.h, 's1', 2, 3));
                const split = d3();
                const digests = new Set(all.map((c) => digestBook(c.ed.model))).size;
                await put(F.h, 's1', 10, 10, num(4));
                expect(await w.settle()).toBe(true);
                const healed = d3();
                const diffs = await compareSides(all);
                console.log(`R27 R27A-B1 session [${delivery} ${mode}] | D3 P,F,S,J at rest ${JSON.stringify(split)} | digests ${digests === 1 ? 'equal' : 'differ'} | after K11 from F ${JSON.stringify(healed)} | ${diffs.join(' ; ') || 'agree'}`);
                // pinned: no split since R27A-E1; K11 (nothing reads it) heals no present client (it healed every one before)
                expect(digests).toBe(1);
                expect(split).toEqual(SPLIT[delivery]![mode]);
                expect(healed).toEqual([null, null, null, 300]);
                expect(diffs.filter(presentPFS)).toEqual([]);
            }, 300_000);
        }
    }
});

// ---- LIM-AD82 (pinned; widened in round 27, narrowed again in round 28): Univer's own calculation of a change set back within the tick, on the author alone ----
describe('LIM-AD82 (pinned, round 27; round 28): a count set set back within one tick hands nothing out; Univer\'s own calculation of it, on the author alone, computes nothing since R28A-A1 (REQ-AD240), as the bare author\'s. A sheet move set back goes out as two moves: every client shows the same', () => {
    const QUIET: Array<[string, (h: Headless) => unknown, boolean]> = [
        ["Tab2's row count set to 20 and back", (h) => { sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 20 }); sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 24 }); }, true],
        ['Tab2 moved to the front and back (two `sheet.move` go out; the peer takes them in one calculation)', (h) => { sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's2', order: 0 }); sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's2', order: 1 }); }, false],
    ];
    for (const [qname, step, alone] of QUIET) {
        it(`${qname} in LIM-AD77's state (no array): ${alone ? 'nothing goes out; the author shows what the peer and the bare author show (round 27: the author alone healed)' : 'both present clients show the same'}`, async () => {
            const A = joiner(w77(false), 'A');
            const B = joiner(w77(false), 'B');
            const a = bare(w77(false));
            const b = bare(w77(false));
            await rest(A.h, B.h, a, b);
            for (const h of [A.h, a, b]) await put(h, 's1', 2, 0, num(5));
            await settle(A, B);
            await rest(a, b);
            expect((await check(A, B)).filter(present), 'the stale state: present clients alike').toEqual([]);
            await step(A.h);
            await step(a);
            const out = pass(A, B);
            await rest(A.h, B.h, a, b);
            await settle(A, B);
            await rest(a, b);
            const got = [shown(A.h, 's1', 2, 3), shown(B.h, 's1', 2, 3)];
            const bareGot = [shown(a, 's1', 2, 3), shown(b, 's1', 2, 3)];
            console.log(`R27 LIM-AD82 ${qname}: ops ${out.map((o) => o.t).join(',') || '-'} | A ${String(got[0])} B ${String(got[1])} | bare A ${String(bareGot[0])} bare B ${String(bareGot[1])}`);
            expect(bareGot).toEqual([null, null]);
            if (alone) {
                expect(out).toEqual([]);
                // round 27 pinned [300, null] here (the author alone healed: the completion made the engine compute in a
                // calculation it selected nothing in). Round 28 (R28A-A1): present clients alike, as the bare ones
                expect(got).toEqual([null, null]);
                expect((await check(A, B)).filter(present)).toEqual([]);
            } else {
                expect(out.map((o) => o.t)).toEqual(['sheet.move', 'sheet.move']);
                expect(got[0]).toEqual(got[1]);
                expect((await check(A, B)).filter(present)).toEqual([]);
            }
        }, 300_000);
    }
});

// ---- R27A-D1 (lane D's d42, d43; the coordinator's follow-up D1; LIM-AD82, 10 LIM-242, LIM-243): pinned ----
/** P26A-A5's world (lane D's d43 `wA5`): two sheets alike, groups g (`CHOOSE` head) and h (`OFFSET` head) with text members */
function wA5(): Book {
    const sheets: Array<[string, string, Cells]> = [];
    for (const [id, name] of [['s1', 'Tab1'], ['s2', 'Tab2']] as const) {
        const d: Cells = {};
        for (let r = 0; r < 12; r++) d[r] = { 7: num(100 * (r + 1)), 6: num(r % 3) };
        d[0]![7] = { v: 100, t: 2, s: { bl: 1 } };
        d[2]![0] = num(1);
        d[2]![2] = { f: '=A3' };
        d[0]![3] = { f: '=CHOOSE(IF(OR($A$3=$C$3,N($C$3)=0),1,2),H1,5)', si: 'g' };
        for (const r of [2, 4, 6]) d[r]![3] = { f: 'B1', si: 'g' };
        d[8]![3] = { si: 'g' };
        d[1]![3] = { f: '=OFFSET(H2,G2,0)', si: 'h' };
        d[3]![3] = { f: '=', si: 'h' };
        d[0]![5] = { f: '=INDIRECT("D3")' };
        d[1]![5] = { f: '=OFFSET(D4,1,0)' };
        d[2]![5] = { f: '=INDIRECT("D"&(ROW()+4))' };
        d[3]![5] = { f: '=SUM(OFFSET(D1,0,0,3,1))' };
        sheets.push([id, name, d]);
    }
    return bookOf(sheets);
}
describe('R27A-D1 (LIM-AD82, pinned): a row shown that is shown already, or hidden and shown in one tick, hands out `rows.set {hd: 0}`; Univer\'s own calculation of it runs on the author alone; since R27A-E1 it computes nothing there (nothing reads the row), as the bare author\'s', () => {
    const row = { startRow: 3, endRow: 3, startColumn: 0, endColumn: 13, rangeType: 1 };
    const STEPS: Array<[string, (h: Headless) => void, string]> = [
        ['show-only (row 4 is shown already)', (h) => { sx(h, SetSpecificRowsVisibleCommand.id, { subUnitId: 's1', ranges: [row] }); }, 'split'],
        ['hide-show in one tick', (h) => { sx(h, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [row] }); sx(h, SetSpecificRowsVisibleCommand.id, { subUnitId: 's1', ranges: [row] }); }, 'split'],
        ['control: hide (a change: every receiver tells the row)', (h) => { sx(h, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [row] }); }, 'alike'],
    ];
    const WORLDS_D1: Array<[string, () => Book, (h: Headless) => Promise<unknown>, [number, number]]> = [
        ["LIM-AD77's", () => w77(false), (h) => put(h, 's1', 2, 0, num(5)), [2, 3]],
        ["control: P26A-A5's (10 LIM-238 (5))", wA5, (h) => put(h, 's1', 0, 3, { f: '=OFFSET(H1,G1,0)', si: 'g' }), [1, 3]],
    ];
    for (const [wname, world, stale, [r, c]] of WORLDS_D1) {
        for (const [sname, step, expect77] of STEPS) {
            if (!wname.startsWith('LIM') && expect77 === 'alike') continue;
            it(`${sname} in ${wname} state (no array)`, async () => {
                const A = joiner(world(), 'A');
                const B = joiner(world(), 'B');
                const a = bare(world());
                const b = bare(world());
                await rest(A.h, B.h, a, b);
                for (const h of [A.h, a, b]) await stale(h);
                await settle(A, B);
                await rest(a, b);
                expect((await check(A, B)).filter(present), 'the stale state: present clients alike').toEqual([]);
                step(A.h);
                step(a);
                const out = pass(A, B);
                await rest(A.h, B.h, a, b);
                await turn();
                await settle(A, B);
                await rest(a, b);
                const got = [shown(A.h, 's1', r, c), shown(B.h, 's1', r, c)];
                const bareGot = [shown(a, 's1', r, c), shown(b, 's1', r, c)];
                const diffs = await check(A, B);
                console.log(`R27 R27A-D1 ${sname} [${wname}] | ops ${JSON.stringify(out)} | A ${String(got[0])} B ${String(got[1])} | bare A ${String(bareGot[0])} bare B ${String(bareGot[1])} | ${diffs.join(' ; ') || 'agree'}`);
                expect(out.map((o) => o.t)).toEqual(['rows.set']);
                if (wname.startsWith('LIM') && expect77 === 'split') {
                    expect(bareGot).toEqual([null, null]);
                    // R27A-E1 (REQ-AD239): the author's calculation of the shown row (nothing reads row 4) computes nothing, as
                    // the bare author's: the split is cured (it was [300, null]); LIM-AD77's state stays, alike
                    expect(got).toEqual([null, null]);
                    expect(diffs.filter(present)).toEqual([]);
                } else {
                    expect(got[0]).toEqual(got[1]);
                    expect(diffs.filter(present)).toEqual([]);
                }
            }, 300_000);
        }
    }
});

// ---- R27A-C1 (lane C's c12; the coordinator's follow-up C1; LIM-AD84, 10 LIM-244; pinned) ----
/**
 * Lane C's c12 world: on each of Tab1, Tab 2, Tab3 a group g (its formula cell (7,2) `=1+1`, a member (20,5) `{si:'g'}`)
 * and a value 777 the move shifts onto the formula cell's old cell: (6,2) for a row move 8 -> 3, (7,3) for a column move
 * 3 -> 9. 30 rows, 14 columns.
 */
function wC1(axis: 'rows' | 'cols'): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const [vr, vc] = axis === 'cols' ? [7, 3] : [6, 2];
    for (const [id, name] of [['s1', 'Tab1'], ['s2', 'Tab 2'], ['s3', 'Tab3']] as const) {
        const cells: Cells = { 7: { 2: { f: '=1+1', si: 'g' } }, 20: { 5: { si: 'g' } } };
        (cells[vr] ??= {})[vc] = num(777);
        b.sheets.set(id, extractSheet({ name, rowCount: 30, columnCount: 14, cellData: cells } as never));
        b.order.push(id);
    }
    return b;
}
const cellIn = (b: Book, sheet: string, r: number, c: number): string => JSON.stringify(b.sheets.get(sheet)?.cells.get(r)?.get(c)?.c ?? null);
describe('R27A-C1 (LIM-AD84, 10 LIM-244, ASM-AD182; pinned): MoveRowsCommand or MoveColsCommand on a sheet that is not the active one: the formula plugin writes the active sheet\'s move into the formula data of every sheet, the command\'s own included, over constants; undo does not bring them back; the bare Univer the same, every party agrees', () => {
    const AXES: Array<['rows' | 'cols', string, Record<string, unknown>, [number, number], [number, number]]> = [
        // [axis, command, params, the formula cell's new cell (the command's sheet), where the value was]
        ['rows', MoveRowsCommand.id, { range: { ...rng(7, 0, 7, 13), rangeType: 1 }, fromRange: { ...rng(7, 0, 7, 13), rangeType: 1 }, toRange: { ...rng(2, 0, 2, 13), rangeType: 1 } }, [2, 2], [6, 2]],
        ['cols', MoveColsCommand.id, { range: { ...rng(0, 2, 29, 2), rangeType: 2 }, fromRange: { ...rng(0, 2, 29, 2), rangeType: 2 }, toRange: { ...rng(0, 8, 29, 8), rangeType: 2 } }, [7, 7], [7, 3]],
    ];
    const SCEN: Array<[string, string]> = [['Tab1 active (the ghost)', 's1'], ['control: Tab 2 active', 's2']];
    const F = JSON.stringify({ f: '=1+1' });
    const V777 = JSON.stringify(num(777));
    const TWO = JSON.stringify(num(2));
    for (const [axis, id, params, [nr, nc], [vr, vc]] of AXES) {
        for (const [sname, active] of SCEN) {
            it(`${axis}: the command on Tab 2, ${sname} (no array)`, async () => {
                const A = joiner(wC1(axis), 'A');
                const B = joiner(wC1(axis), 'B');
                const b = bare(wC1(axis));
                await rest(A.h, B.h, b);
                expect((await check(A, B)), 'load').toEqual([]);
                for (const h of [A.h, b]) {
                    await ex(h, SetWorksheetActiveOperation.id, { subUnitId: active });
                    await ex(h, id, { subUnitId: 's2', ...params });
                }
                const ops = pass(A, B);
                await rest(A.h, B.h, b);
                const diffs = await check(A, B);
                await rest(b);
                // the cells read: the command's sheet (the formula cell's new and old cell, where the value was, the member),
                // the active sheet Tab1 and Tab3 (the formula cell (7,2), where Tab1's move would put it, the member)
                const cells: Array<[string, number, number]> = [['s2', nr, nc], ['s2', 7, 2], ['s2', vr, vc], ['s2', 20, 5], ['s1', nr, nc], ['s1', 7, 2], ['s1', 20, 5], ['s1', 20, 4], ['s3', 7, 2], ['s3', 20, 5]];
                const at = (x: Book) => cells.map(([s, r, c]) => `${s}(${r},${c}) ${cellIn(x, s, r, c)}`).join(' ');
                const moved = { bare: at(readBook(b)), A: at(A.ed.model), B: at(B.ed.model) };
                const aMoved = (s: string, r: number, c: number) => cellIn(A.ed.model, s, r, c);
                const after = { s2new: aMoved('s2', nr, nc), s2old: aMoved('s2', 7, 2), s1new: aMoved('s1', nr, nc), s1old: aMoved('s1', 7, 2) };
                console.log(`R27 R27A-C1 ${axis} [${sname}] | ops ${ops.map((o) => o.t).join(',')} | bare ${moved.bare} | A ${moved.A} | ${diffs.join(' ; ') || 'agree'}`);
                sx(A.h, UndoCommand.id);
                sx(b, UndoCommand.id);
                const undoOps = pass(A, B);
                await rest(A.h, B.h, b);
                const d2 = await check(A, B);
                await rest(b);
                const undone = { bare: at(readBook(b)), A: at(A.ed.model) };
                console.log(`R27 R27A-C1 ${axis} [${sname}] undo | ops ${undoOps.map((o) => o.t).join(',')} | bare ${undone.bare} | A ${undone.A} | ${d2.join(' ; ') || 'agree'}`);
                // every party agrees; the bare Univer given the same commands holds the same cells, after the move and after undo
                expect(diffs).toEqual([]);
                expect(d2).toEqual([]);
                expect(moved.A).toBe(moved.bare);
                expect(moved.B).toBe(moved.A);
                expect(undone.A).toBe(undone.bare);
                expect(ops.slice(0, 1).map((o) => o.t)).toEqual([axis === 'rows' ? 'rows.move' : 'cols.move']);
                if (active === 's1') {
                    // pinned: fails when Univer stops doing it. The command's own sheet: the formula cell moved intact (its `si`
                    // kept), the group's formula without `si` written at its OLD cell, over the value 777 the move shifted there
                    expect(after.s2new, 'Tab 2: the formula cell moved intact').toBe(JSON.stringify({ f: '=1+1', si: 'g' }));
                    expect(after.s2old, 'Tab 2: the ghost at the old cell').toBe(F);
                    // the active sheet, whose rows or columns did not move: its formula cell (7,2) left its value, a constant;
                    // the formula without `si` written where the move would have put it
                    expect(after.s1old, 'Tab1: the formula cleared, its value left').toBe(TWO);
                    expect(after.s1new, 'Tab1: the ghost where the move would put the formula cell').toBe(F);
                    // undo: the value 777 is not back (a formula where it was), and Tab1 keeps a constant 2 at the ghost's cell
                    expect(cellIn(A.ed.model, 's2', vr, vc), 'after undo the value is not back').toBe(F);
                    expect(cellIn(A.ed.model, 's1', nr, nc), 'after undo Tab1 keeps a constant').toBe(TWO);
                } else {
                    // the control: the value the move shifted is kept, and undo brings it back; Tab1 untouched at the cells
                    // the ghost would take (its formula cell loses `si` there: LIM-AD74 (a))
                    expect(after.s2old).toBe(V777);
                    expect(after.s1new).toBe('null');
                    expect(cellIn(A.ed.model, 's2', vr, vc), 'undo brings the value back').toBe(V777);
                    expect(cellIn(A.ed.model, 's1', nr, nc)).toBe('null');
                }
            }, 300_000);
        }
    }
});

// ---- R27A-B3 (lane B's p10; the coordinator's follow-up B3; REQ-AD235, ASM-AD183) ----
type Where = 'none' | 'ahead' | 'after' | 'dirty' | 'cmdahead' | 'cmdafter' | 'before';
const WHERE: Array<[string, Where]> = [
    ['c0 control: the host flushes after the command', 'none'],
    ['l1 a listener ahead of capture\'s flushes at the mutation\'s report', 'ahead'],
    ['l2 a listener after capture\'s flushes at the mutation\'s report', 'after'],
    ['l3 control: an onDirty subscriber flushes at once', 'dirty'],
    ['l4 control: a listener after capture\'s flushes at the command\'s report', 'cmdafter'],
    ['l5 control: a listener ahead of capture\'s flushes at the command\'s report', 'cmdahead'],
    ['l6 a before-listener after capture\'s flushes as the mutation is about to run (REQ-AD172)', 'before'],
];
type Listener = (info: { id: string; params?: unknown }) => void;
/**
 * The host's flush, installed on the author: in an `onCommandExecuted` listener ahead of every other or after them, at the
 * report of a mutation `at` takes or of the command `command`; in a before-listener after capture's; in an `onDirty`
 * subscriber. What it hands out is kept in `held`, in order, for B. 04 LIM-AD60 (1): a synchronous host flush in any of
 * these windows postpones, loses nothing.
 */
function hostFlush(A: Side, where: Where, at: (info: { id: string; params?: unknown }) => boolean, command: string, held: Op[]): () => void {
    const cs = A.h.commands as unknown as { _commandExecutedListeners: Listener[]; _beforeCommandExecutionListeners: Listener[] };
    const take = () => {
        for (const o of A.ed.flush()) held.push(o);
    };
    const l: Listener = (info) => {
        if (at(info)) take();
    };
    const lc: Listener = (info) => {
        if (info.id === command) take();
    };
    if (where === 'ahead') cs._commandExecutedListeners.unshift(l);
    if (where === 'after') cs._commandExecutedListeners.push(l);
    if (where === 'cmdahead') cs._commandExecutedListeners.unshift(lc);
    if (where === 'cmdafter') cs._commandExecutedListeners.push(lc);
    if (where === 'before') cs._beforeCommandExecutionListeners.push(l);
    const off = where === 'dirty' ? A.ed.onDirty(take) : undefined;
    return () => {
        off?.();
        for (const list of [cs._commandExecutedListeners, cs._beforeCommandExecutionListeners]) {
            for (const x of [l, lc]) if (list.includes(x)) list.splice(list.indexOf(x), 1);
        }
    };
}
const styleAt = (info: { id: string; params?: unknown }) => info.id === 'sheet.mutation.set-range-values' && typeof (info.params as { trigger?: unknown } | undefined)?.trigger === 'string' && /style/i.test((info.params as { trigger: string }).trigger);
/** REQ-AD78's own example (lane B's p10): Tab1 A2 the text "3.5", F1 `=SUM(A1:B2)`, F2 `=ISNUMBER(A2)`; no stale state, no array */
const numfmtBook = () => bookOf([['s1', 'Tab1', { 0: { 0: num(1), 5: { f: '=SUM(A1:B2)' } }, 1: { 0: { v: '3.5', t: 1 }, 5: { f: '=ISNUMBER(A2)' } } }]]);
/** the author runs `go` with the host's flush installed `where`; B applies what the host and the author's last flush hand out */
async function withHostFlush(A: Side, B: Side, where: Where, at: (info: { id: string; params?: unknown }) => boolean, command: string, go: () => Promise<unknown>): Promise<Op[]> {
    const held: Op[] = [];
    const off = hostFlush(A, where, at, command, held);
    await go();
    off();
    const ops = [...held.splice(0), ...A.ed.flush()];
    if (ops.length) B.ed.apply(structuredClone(ops));
    await rest(A.h, B.h);
    await turn();
    await settle(A, B);
    await rest(A.h, B.h);
    return ops;
}
/**
 * The other commands of `ENGINE_SKIPS` (the coordinator's follow-up B4; lane B checked SetStyleCommand only): a border
 * (SetBorderBasicCommand sets the border manager's type and runs SetBorderCommand, whose `set-range-values` carries its
 * trigger, core `_setMutationTrigger`), and the format cleared (ClearSelectionFormatCommand) on D3 bold from the load. The
 * host's flush is at the report of the mutation that command triggers (or at that command's report: l4, l5).
 */
const SKIPS: Array<[string, string, boolean, (h: Headless) => Promise<unknown>]> = [
    ['a border (SetBorderBasicCommand, written by SetBorderCommand)', SetBorderCommand.id, false, (h) => ex(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(2, 3)], value: { type: 'all', style: 1, color: '#000000' } })],
    ['the format cleared (ClearSelectionFormatCommand, D3 bold from the load)', ClearSelectionFormatCommand.id, true, (h) => ex(h, ClearSelectionFormatCommand.id, { subUnitId: 's1', ranges: [rng(2, 3)] })],
];
const triggerAt = (command: string) => (info: { id: string; params?: unknown }) => info.id === 'sheet.mutation.set-range-values' && (info.params as { trigger?: unknown } | undefined)?.trigger === command;
describe('R27A-B3 (REQ-AD235, ASM-AD183, LIM-AD60 (1)): a host\'s flush at a mutation\'s report, or in any other window LIM-AD60 (1) allows, changes nothing the author\'s engine is told for what goes out; the author, a peer, a joiner and a fresh Univer agree at rest', () => {
    for (const [wname, where] of WHERE) {
        it(`a number format on a text number (REQ-AD78's example; no stale state, no array): ${wname}`, async () => {
            const A = joiner(numfmtBook(), 'A');
            const B = joiner(numfmtBook(), 'B');
            await rest(A.h, B.h);
            const ops = await withHostFlush(A, B, where, styleAt, SetStyleCommand.id, () => ex(A.h, SetStyleCommand.id, { subUnitId: 's1', range: rng(1, 0), style: { type: 'n', value: { pattern: '0.00' } } }));
            const F = (s: Side) => [shown(s.h, 's1', 0, 5), shown(s.h, 's1', 1, 5)];
            const diffs = await check(A, B);
            console.log(`R27 R27A-B3 numfmt [${wname}] | ops ${ops.map((o) => o.t).join(',') || '-'} | F1,F2 A ${JSON.stringify(F(A))} B ${JSON.stringify(F(B))} | ${diffs.join(' ; ') || 'agree'}`);
            expect(F(A)).toEqual(F(B));
            expect(F(A)).toEqual([4.5, 1]);
            expect(diffs).toEqual([]);
        }, 300_000);
        it(`bold on the text member D3 in LIM-AD77's state (no array): ${wname}`, async () => {
            const A = joiner(w77(false), 'A');
            const B = joiner(w77(false), 'B');
            await rest(A.h, B.h);
            await put(A.h, 's1', 2, 0, num(5));
            await settle(A, B);
            expect((await check(A, B)).filter(present), 'the stale state: present clients alike').toEqual([]);
            const ops = await withHostFlush(A, B, where, styleAt, SetStyleCommand.id, () => ex(A.h, SetStyleCommand.id, { subUnitId: 's1', range: rng(2, 3), style: { type: 'bl', value: 1 } }));
            const got = [shown(A.h, 's1', 2, 3), shown(B.h, 's1', 2, 3)];
            const diffs = await check(A, B);
            console.log(`R27 R27A-B3 LIM-AD77 bold D3 [${wname}] | ops ${ops.map((o) => o.t).join(',') || '-'} | D3 A ${String(got[0])} B ${String(got[1])} | ${diffs.join(' ; ') || 'agree'}`);
            expect(got[0]).toEqual(got[1]);
            expect(diffs.filter(present)).toEqual([]);
        }, 300_000);
        for (const [cname, command, boldD3, go] of SKIPS) {
            it(`${cname} on the text member D3 in LIM-AD77's state (no array): ${wname}`, async () => {
                const A = joiner(w77(false, boldD3), 'A');
                const B = joiner(w77(false, boldD3), 'B');
                await rest(A.h, B.h);
                await put(A.h, 's1', 2, 0, num(5));
                await settle(A, B);
                const before = [shown(A.h, 's1', 2, 3), shown(B.h, 's1', 2, 3)];
                expect((await check(A, B)).filter(present), 'the stale state: present clients alike').toEqual([]);
                const ops = await withHostFlush(A, B, where, triggerAt(command), command, () => go(A.h));
                const got = [shown(A.h, 's1', 2, 3), shown(B.h, 's1', 2, 3)];
                const diffs = await check(A, B);
                console.log(`R27 R27A-B3 LIM-AD77 ${cname} D3 [${wname}] | before A ${String(before[0])} B ${String(before[1])} | ops ${ops.map((o) => o.t).join(',') || '-'} | D3 A ${String(got[0])} B ${String(got[1])} | ${diffs.join(' ; ') || 'agree'}`);
                expect(before, 'LIM-AD77\'s state: D3 shows nothing').toEqual([null, null]);
                expect(ops.map((o) => o.t)).toContain('cells.set');
                expect(got[0]).toEqual(got[1]);
                expect(diffs.filter(present)).toEqual([]);
            }, 300_000);
        }
    }
});
/**
 * The area world (adapters.area.test.ts's `twoBook`): Out (10 x 6) A1 the formula, B1 `=A1+1`; Tab2 and Tab3 (1 000 x 26),
 * Big (170 000 x 26), in that order after Out, each with 1, 2, 3 in A1:A3. The area rule (REQ-AD182) holds a formula whose
 * names reach more than 2^22 cells; a count set or a sheet move changes the verdicts (REQ-AD183).
 */
function areaBook(formula: string): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('out', extractSheet({ name: 'Out', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: formula }, 1: { f: '=A1+1' } } } } as never));
    b.order.push('out');
    for (const [id, name, rows] of [['s2', 'Tab2', 1000], ['s3', 'Tab3', 1000], ['big', 'Big', 170000]] as const) {
        b.sheets.set(id, extractSheet({ name, rowCount: rows, columnCount: 26, cellData: { 0: { 0: num(1) }, 1: { 0: num(2) }, 2: { 0: num(3) } } } as never));
        b.order.push(id);
    }
    return b;
}
const mutationAt = (id: string) => (info: { id: string }) => info.id === id;
describe('R27A-B3 siblings (REQ-AD235\'s other notes: a count set, a sheet moved, a sheet renamed): a host\'s flush at the mutation\'s report or before it runs; the author, a peer, a joiner and a fresh Univer agree at rest', () => {
    const SIBS: Array<[string, string, string, string, (h: Headless) => Promise<unknown>]> = [
        ['Big moved between Tab2 and Tab3 (the verdicts judged, `judgeLater`)', '=SUM(Tab2:Tab3!A:Z)', 'sheet.mutation.set-worksheet-order', SetWorksheetOrderCommand.id, (h) => order(h, 'big', 2)],
        ['Tab2\'s row count set to 170 000 (a count handed out, `countsOut`)', '=SUM(Tab2!A:Z)', 'sheet.mutation.set-worksheet-row-count', SetWorksheetRowCountCommand.id, (h) => ex(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 170000 })],
        ['Tab3 renamed T3 (a rename handed out, `namesStrayed`)', '=INDIRECT("Tab3!A2")', 'sheet.mutation.set-worksheet-name', SetWorksheetNameCommand.id, (h) => ex(h, SetWorksheetNameCommand.id, { subUnitId: 's3', name: 'T3' })],
    ];
    for (const [sname, formula, mutation, command, go] of SIBS) {
        for (const [wname, where] of WHERE.filter(([, w]) => w === 'none' || w === 'ahead' || w === 'after' || w === 'before')) {
            it(`${sname}: ${wname}`, async () => {
                const A = joiner(areaBook(formula), 'A');
                const B = joiner(areaBook(formula), 'B');
                await rest(A.h, B.h);
                const ops = await withHostFlush(A, B, where, mutationAt(mutation), command, () => go(A.h));
                const got = (s: Side) => [shown(s.h, 'out', 0, 0), shown(s.h, 'out', 0, 1)];
                const diffs = await check(A, B);
                console.log(`R27 R27A-B3 sibling ${sname} [${wname}] | ops ${ops.map((o) => o.t).join(',') || '-'} | A1,B1 A ${JSON.stringify(got(A))} B ${JSON.stringify(got(B))} | ${diffs.join(' ; ') || 'agree'}`);
                expect(got(A)).toEqual(got(B));
                expect(diffs).toEqual([]);
            }, 300_000);
        }
    }
});

// ---- lane D's QD2 (REQ-AD235): the notes of a tick whose operations a load drops ----
/**
 * LIM-AD71's stale state (10 LIM-238 (1); `adapters.r26.test.ts` "REQ-AD235 countsOut"): three sheets of numbers (lane C's
 * `book3`, 40 rows), Tab 2 H1 `=SUM(Tab1!B12:$C$4)` (group g3) and its member H14 `{si:'g3'}`; Tab1!B12 written 124: the
 * present clients show 81 at H14, the oracle 205, and only a full calculation brings 205.
 */
function c3Rows40(): Book {
    const b = emptyBook();
    b.props.name = 'B';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = num(((r * 5 + c * 3 + i) % 9) + 1);
        if (id === 's2') {
            d[0]![7] = { f: '=SUM(Tab1!B12:$C$4)', si: 'g3' };
            (d[13] ??= {})[7] = { si: 'g3' };
        }
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: 40, columnCount: 14, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}
describe('lane D\'s QD2 (REQ-AD235): a load drops the tick\'s operations and its notes; the next flush compensates for nothing that never went out (LIM-AD71\'s stale state, 10 LIM-238 (1): present clients alike)', () => {
    const RENAMES: Array<[string, (h: Headless) => unknown]> = [
        ['a sheet renamed (`namesStrayed`)', (h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's3', name: 'Tab3x' })],
        ['the workbook renamed (`bookStrayed`)', (h) => sx(h, SetWorkbookNameCommand.id, { name: 'Other' })],
        ['control: nothing renamed', () => undefined],
    ];
    for (const [rname, rename] of RENAMES) {
        it(`${rname}, a write, a calculation, a load of the model before any flush; then LIM-AD71's state reached (no array)`, async () => {
            const A = joiner(c3Rows40(), 'A');
            const B = joiner(c3Rows40(), 'B');
            await rest(A.h, B.h);
            // the author's tick: a rename and a write nothing reads; the calculation the write brings starts with a name the
            // model does not hold; no flush. A load of the model then drops the tick (a session's resynchronisation)
            rename(A.h);
            await put(A.h, 's1', 30, 0, num(1));
            await rest(A.h);
            A.ed.load(cloneBook(B.ed.model));
            await rest(A.h, B.h);
            // compared without a flush: the first flush after the load is the next write's (a host that flushes on edits)
            expect(await compareSides([A, B]), 'after the load').toEqual([]);
            // LIM-AD71's state, reached by the author's write
            await put(A.h, 's1', 11, 1, num(124));
            await settle(A, B);
            const got = [shown(A.h, 's2', 13, 7), shown(B.h, 's2', 13, 7)];
            const diffs = await check(A, B);
            console.log(`R27 QD2 ${rname} | H14 A ${String(got[0])} B ${String(got[1])} | ${diffs.join(' ; ') || 'agree'}`);
            expect(got[0]).toEqual(got[1]);
            expect(diffs.filter(present)).toEqual([]);
        }, 300_000);
    }
});

// ---- lane B's n09 (REQ-AD235: `countsOut` spent at the flush that decides on it; the coordinator's follow-up B4) ----
describe('REQ-AD235 (`countsOut`; lane B\'s n09 and p12): a count handed out asks the author for one full calculation, at its own flush; a later flush of a write asks for none (LIM-AD71\'s stale state reached after it: present clients alike)', () => {
    const COUNTS: Array<[string, number | undefined]> = [
        ['Tab3\'s rows set to 41 (`rows.insert`)', 41],
        ['Tab3\'s rows cut to 39 (`rows.remove`)', 39],
        ['control: no count set', undefined],
    ];
    for (const [cname, rows] of COUNTS) {
        it(`${cname}, flushed; then the author's write Tab1!B12 = 124 (no array)`, async () => {
            const A = joiner(c3Rows40(), 'A');
            const B = joiner(c3Rows40(), 'B');
            await rest(A.h, B.h);
            if (rows !== undefined) sx(A.h, SetWorksheetRowCountCommand.id, { subUnitId: 's3', rowCount: rows });
            const out = pass(A, B);
            await rest(A.h, B.h);
            await turn();
            await settle(A, B);
            expect(await compareSides([A, B]), 'after the count').toEqual([]);
            // LIM-AD71's state, reached by the author's write: every flush from here on hands out what asks for no full calculation
            await put(A.h, 's1', 11, 1, num(124));
            await settle(A, B);
            const got = [shown(A.h, 's2', 13, 7), shown(B.h, 's2', 13, 7)];
            const diffs = await check(A, B);
            console.log(`R27 n09 ${cname} | ops ${out.map((o) => o.t).join(',') || '-'} | H14 A ${String(got[0])} B ${String(got[1])} | ${diffs.join(' ; ') || 'agree'}`);
            expect(out.map((o) => o.t)).toEqual(rows === undefined ? [] : [rows > 40 ? 'rows.insert' : 'rows.remove']);
            expect(got[0]).toEqual(got[1]);
            expect(diffs.filter(present)).toEqual([]);
        }, 300_000);
    }
});

// ---- R27A-C2 (lane C's x03, seed 1066; the coordinator's follow-up C2; 10 LIM-238 (5), LIM-AD80; pinned) ----
describe('R27A-C2 (10 LIM-238 (5), LIM-AD80, pinned): in P26A-A5\'s state a host command that changes the model and hands operations out (a range deleted and undone in one tick) leaves the present clients different at rest, each showing what its own engine computed on its own path', () => {
    it('lane C\'s seed 1066: delete range move up H8 on Tab1, then undo, in one tick (no array)', async () => {
        const A = joiner(wA5(), 'A');
        const B = joiner(wA5(), 'B');
        const b = bare(wA5());
        await rest(A.h, B.h, b);
        const stale = (h: Headless) => put(h, 's1', 0, 3, { f: '=OFFSET(H1,G1,0)', si: 'g' });
        await stale(A.h);
        await stale(b);
        await settle(A, B);
        await rest(b);
        expect((await check(A, B)).filter(present), 'P26A-A5\'s state: present clients alike').toEqual([]);
        for (const h of [A.h, b]) {
            await ex(h, DeleteRangeMoveUpCommand.id, { subUnitId: 's1', range: rng(7, 7) });
            sx(h, UndoCommand.id);
        }
        const out = pass(A, B);
        await rest(A.h, B.h, b);
        await turn();
        await settle(A, B);
        await rest(b);
        const at: Array<[number, number]> = [[1, 3], [3, 5]];
        const got = at.map(([r, c]) => [shown(A.h, 's1', r, c), shown(B.h, 's1', r, c), shown(b, 's1', r, c)]);
        const diffs = await check(A, B);
        console.log(`R27 R27A-C2 seed 1066 | ops ${out.map((o) => o.t).join(',')} | D2 A/B/bare ${JSON.stringify(got[0])} F4 ${JSON.stringify(got[1])} | ${diffs.join(' ; ') || 'agree'}`);
        expect(digestBook(A.ed.model)).toBe(digestBook(B.ed.model));
        // pinned: fails when the split is cured. The author shows what the bare Univer given the same commands shows; B what
        // its engine computed from the operations applied (lane C: A 300 = bare = fresh, B 500)
        expect(got[0]).toEqual([300, 500, 300]);
        expect(diffs.filter((d) => d.startsWith('A~B')).length).toBeGreaterThan(0);
    }, 300_000);
});

// ---- R27A-A4 and R27A-C3 (lane A's m02 (b), mutant mC; lane C's x04, mutants mb2, mb3, mb6; the coordinator's follow-ups A4, C3; REQ-AD234) ----
/**
 * Text members in more than `MEMBER_COLUMNS` (32) columns: `textMembersOf` names one rectangle that holds them all. Tab1
 * (24 x 44): group g's formula cell (15,40) `=ROW()*100+COLUMN()`, text members `{f:'B1', si:'g'}` at rows 1 and 10 of
 * columns 0..32 (33 columns); Tab2: A1 = 1, B1 `=Tab1!F11+A1` (the member (10,5)), B2 `=Tab1!F2+A1` (the member (1,5)),
 * B3 `=SUM(Tab1!A2:AG11)+A1` (every member). A write of Tab2!A1 computes B1, B2 and B3: each reads a member as computed in
 * the same calculation only when the rectangle holds it (lane A's mC: the rectangle's last row taken from the columns'
 * first rows, so row 10 out; lane C's mb2, mb3: a row edge one off; mb6: the rectangle elsewhere; mb1, mb4, mb8: a column
 * edge one or three off). The members read nothing: no member is computed as a dependant of the rectangle (in lane C's
 * x04 every member read column H, which the rectangle holds: an edge column off still computed them all, QC1).
 */
function wideBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const t1: Cells = { 15: { 40: { f: '=ROW()*100+COLUMN()', si: 'g' } } };
    for (const r of [1, 10]) for (let c = 0; c <= 32; c++) (t1[r] ??= {})[c] = { f: 'B1', si: 'g' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 24, columnCount: 44, cellData: t1 } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 24, columnCount: 14, cellData: { 0: { 0: num(1), 1: { f: '=Tab1!F11+A1' } }, 1: { 1: { f: '=Tab1!F2+A1' } }, 2: { 1: { f: '=SUM(Tab1!A2:AG11)+A1' } } } } as never));
    b.order.push('s1', 's2');
    return b;
}
describe('R27A-A4, R27A-C3 (REQ-AD234; lane A\'s mC, lane C\'s mb2, mb3, mb6): text members in more than 32 columns, named as one rectangle; the readers of its members, of every member, agree with the oracle on every client', () => {
    for (const [who, write] of [['the host', 'host'], ['a peer', 'peer']] as const) {
        it(`${who} writes Tab2!A1 (no array)`, async () => {
            const A = joiner(wideBook(), 'A');
            const B = joiner(wideBook(), 'B');
            await rest(A.h, B.h);
            expect(await check(A, B), 'load').toEqual([]);
            if (write === 'host') await put(A.h, 's2', 0, 0, num(5));
            else for (const s of [A, B]) s.ed.apply([cellsOp('s2', { 0: { 0: num(5) } })]);
            await settle(A, B);
            const got = [shown(A.h, 's2', 0, 1), shown(B.h, 's2', 0, 1), shown(A.h, 's2', 1, 1), shown(B.h, 's2', 1, 1)];
            const all = [shown(A.h, 's2', 2, 1), shown(B.h, 's2', 2, 1)];
            const diffs = await check(A, B);
            console.log(`R27 R27A-A4 wide members, ${who} | B1 A/B ${String(got[0])}/${String(got[1])} B2 A/B ${String(got[2])}/${String(got[3])} B3 A/B ${String(all[0])}/${String(all[1])} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
            expect(got).toEqual([1111, 1111, 211, 211]);
            // rows 2 and 11, columns 1..33: 33 * (200 + 1100) + 2 * 561, and A1
            expect(all).toEqual([44027, 44027]);
        }, 300_000);
    }
});

// ---- R26A-C4 (lane C's c07, mutant c7; the coordinator's follow-up C3; REQ-AD104, REQ-AD210) ----
/**
 * Lane C's `book3` with an array (Tab 2 (14,8) `=SEQUENCE(2)`, spilling into (15,8)) and two readers of it: Tab 2 (20,9)
 * `=SUM(I15:I16)`, Tab3 (2,2) `=SUM('Tab 2'!I15:I16)`; 24 x 14 each.
 */
function c07Book(): Book {
    const b = emptyBook();
    b.props.name = 'B';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = num(((r * 5 + c * 3 + i) % 9) + 1);
        if (id === 's2') {
            d[14]![8] = { f: '=SEQUENCE(2)' };
            d[20] = { 9: { f: '=SUM(I15:I16)' } };
        }
        if (id === 's3') d[2]![2] = { f: "=SUM('Tab 2'!I15:I16)" };
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: 24, columnCount: 14, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}
/**
 * The stable run (REQ-AD117) drops the engine's array state of the whole workbook at its start, so the drop at a remote
 * structure mutation (`dropArraysOf`, REQ-AD104) shows only between the engine's own full calculation and that run: the
 * quiet time is long here (2 000 ms), the display is read when the engine's own calculation is done (300 timer turns),
 * then at rest; both against a fresh Univer's stable result of the model. Without the drop (mutant c7) the author shows
 * the array where it was, and the readers its old values, until the run.
 */
describe('R26A-C4 (REQ-AD104, REQ-AD210; lane C\'s c07, mutant c7): a peer\'s structure operation through an array: after the engine\'s own full calculation, before the run of the stable result, the author shows what a fresh Univer of the model shows', () => {
    const OPS: Array<[string, Op]> = [
        ['rows.remove the anchor row 14', { t: 'rows.remove', sheet: 's2', at: 14, n: 1 } as unknown as Op],
        ['rows.insert above the array (3 rows at 2)', { t: 'rows.insert', sheet: 's2', at: 2, n: 3 } as unknown as Op],
        ['rows.move the anchor row 14 to 3', { t: 'rows.move', sheet: 's2', from: 14, n: 1, to: 3 } as unknown as Op],
        ['cols.remove the array column 8', { t: 'cols.remove', sheet: 's2', at: 8, n: 1 } as unknown as Op],
    ];
    for (const [name, op] of OPS) {
        it(`${name} (array)`, async () => {
            const A = joiner(c07Book(), 'A', 2000);
            await engineSettled([A.h], 60_000);
            A.ed.apply(structuredClone([op]));
            await engineSettled([A.h], 300, true);
            const pre = shownState(A.h);
            const settled = await engineSettled([A.h], 60_000);
            const post = shownState(A.h);
            const { h: o } = await stableFresh(cloneBook(A.ed.model));
            open.push(o);
            const want = shownState(o);
            const dPre = shownDiff(want, pre, 6);
            const dPost = shownDiff(want, post, 6);
            console.log(`R27 R26A-C4 ${name} | before the stable run: ${dPre.join(' ; ') || 'agree'} | at rest (${settled ? 'settled' : 'not settled'}): ${dPost.join(' ; ') || 'agree'}`);
            expect(settled).toBe(true);
            expect(dPost, 'at rest').toEqual([]);
            expect(dPre, 'after the engine\'s own full calculation, before the stable run').toEqual([]);
        }, 300_000);
    }
});

// ---- REQ-AD235's names that strayed (lane D's d34; LIM-AD81 (2)); lane D's ms1, ms2 are round 26's A967, A968 (killer: adapters.r26) ----
describe('REQ-AD235 (`namesStrayed`, `bookStrayed`; lane D\'s d34): a calculation that starts while a local rename is not handed out, the name then set back within the tick; the author computes again what that calculation read by the other name; every party agrees at rest (no stale state)', () => {
    const CASES: Array<[string, string, (h: Headless, back: boolean) => unknown]> = [
        ['the workbook renamed Other and back (`bookStrayed`: a run)', '=INDIRECT("[Book]Tab2!A1")+1', (h, back) => sx(h, SetWorkbookNameCommand.id, { name: back ? 'Book' : 'Other' })],
        ['Tab2 renamed Zed and back (`namesStrayed`: a full calculation)', '=INDIRECT("Tab2!A1")+1', (h, back) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's2', name: back ? 'Tab2' : 'Zed' })],
    ];
    for (const [name, formula, rename] of CASES) {
        for (const [aname, array] of WORLDS) {
            it(`${name} [${aname}]`, async () => {
                const world = () => {
                    const t1: Cells = { 0: { 0: { f: formula } } };
                    if (array) t1[20] = { 0: { f: '=SEQUENCE(2)' } };
                    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', { 0: { 0: num(1) } }]]);
                };
                const A = joiner(world(), 'A');
                const B = joiner(world(), 'B');
                await rest(A.h, B.h);
                // one tick, flushed late (a host's `schedule` later than the engine's debounce, LIM-AD81 (2)): the rename, a write
                // that brings a calculation, the calculation (it reads the other name), the name set back; then the flush
                rename(A.h, false);
                await put(A.h, 's2', 0, 0, num(5));
                await rest(A.h);
                rename(A.h, true);
                const out = pass(A, B);
                await rest(A.h, B.h);
                await turn();
                await settle(A, B);
                const got = [shown(A.h, 's1', 0, 0), shown(B.h, 's1', 0, 0)];
                const diffs = await check(A, B);
                console.log(`R27 strayed ${name} [${aname}] | ops ${out.map((o) => o.t).join(',')} | A1 A ${JSON.stringify(got[0])} B ${JSON.stringify(got[1])} | ${diffs.join(' ; ') || 'agree'}`);
                expect(out.map((o) => o.t)).toEqual(['cells.set']);
                expect(got).toEqual([6, 6]);
                expect(diffs).toEqual([]);
            }, 300_000);
        }
    }
});

// ---- R27A-F1 (lane F's PK1; the coordinator's follow-up F1; REQ-AD200, REQ-AD147 item 2) ----
/**
 * An editor that gave the runtime's place up (REQ-AD147 item 2: subscribed before the load, its subscriber gone after it):
 * its procedure is stopped, and its capture starts no engine calculation (REQ-AD200). R27A-F1: round 26's REQ-AD235 told
 * the engine of a style command's cells at the flush with no look at that, and the formula plugin keeps those cells from
 * the engine (ASM-AD176), so the tell started a calculation of its own where a bare Univer starts none: the cause of
 * R19A-A1 come back. Every tell of capture now goes through `tell`, which sends nothing while the procedure is stopped.
 * The host edits the parked editor and flushes. Counted on it and on a bare Univer given the same command: the
 * calculations the engine starts (`set-formula-calculation-start`) and the tells (the trigger mutation of `dirty` and
 * `rowsShown`). The parked editor starts no more calculations than the bare Univer and sends no tell, also where the
 * tell would have joined the formula plugin's own calculation of the edit (one rule). Taken back (a subscriber), it shows
 * the stable result at rest: the run that comes due computes every formula (REQ-AD200 (1)).
 */
function wF1(): Book {
    return bookOf([['s1', 'Tab1', {
        0: { 0: { v: 1, t: 2, s: { bl: 1 } }, 1: { f: '=A1*2' } },
        1: { 0: num(2), 3: { f: '=A2*2', si: 'g' } },
        2: { 0: num(3), 3: { si: 'g' } },
        3: { 0: num(4), 3: { si: 'g' } },
        16: { 1: { f: '=SUBTOTAL(109,A1:A4)' } },
    }]]);
}
/** an editor parked as REQ-AD147 item 2 parks it: subscribed before the load, the subscriber gone after it */
async function parkedSide(book: Book, name: string): Promise<Side> {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'structure', rest: 8 });
    open.push(ed);
    const off = ed.onDirty(() => {});
    ed.load(cloneBook(book));
    await rest(h);
    ed.flush();
    off();
    return { h, ed, name };
}
const stoppedOf = (s: Side): boolean => (s.ed as unknown as { capture: { stable: { stopped: boolean } } }).capture.stable.stopped;
/** the calculations an engine starts (`start`) and the tells it is sent (`tell`), from now on */
function calcLog(h: Headless): string[] {
    const log: string[] = [];
    h.commands.beforeCommandExecuted((i) => {
        if (i.id === 'formula.mutation.set-formula-calculation-start') log.push('start');
        else if (i.id === 'formula.mutation.set-trigger-formula-calculation-start') log.push('tell');
    });
    return log;
}
describe('R27A-F1 (REQ-AD200, REQ-AD147 item 2; lane F\'s PK1): a parked editor\'s capture starts no engine calculation: after a host edit and its flush it starts no more calculations than a bare Univer given the same command and tells the engine nothing; taken back, it shows the stable result', () => {
    const SHAPES: Array<[string, (h: Headless) => unknown]> = [
        ['lane F\'s PK1: SetStyleCommand bold on the reader B1 (`ENGINE_SKIPS`: the formula plugin keeps its cells from the engine)', (h) => ex(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(0, 1), style: { type: 'bl', value: 1 } })],
        ['lane F\'s PK1: SetRangeValuesCommand {s} on B1 (the formula plugin passes it on and the engine computes it, a bare Univer too)', (h) => ex(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(0, 1), value: { 0: { 1: { s: { bl: 1 } } } } })],
        ['SetBorderBasicCommand on B1 (SetBorderCommand, `ENGINE_SKIPS`)', (h) => ex(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(0, 1)], value: { type: 'all', style: 1, color: '#000000' } })],
        ['ClearSelectionFormatCommand on A1, bold from the load (`ENGINE_SKIPS`)', (h) => ex(h, ClearSelectionFormatCommand.id, { subUnitId: 's1', ranges: [rng(0, 0)] })],
        ['a host\'s row data mutation hiding row 3 (`rowsShown`: the formula plugin does not follow it, ASM-AD51)', (h) => sx(h, 'sheet.mutation.set-row-data', { subUnitId: 's1', rowData: { 2: { hd: 1 } } })],
        ['SetRowHiddenCommand on row 3 (the formula plugin follows it)', (h) => ex(h, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [rng(2, 0, 2, 13)] })],
        ['the group\'s formula cell D2 written with another formula (REQ-AD125\'s tell of the members joined the plugin\'s calculation)', (h) => put(h, 's1', 1, 3, { f: '=A2*3', si: 'g' })],
        ['the group\'s formula cell D2 moved to F2 (REQ-AD228\'s tell of the members on the move)', (h) => ex(h, MoveRangeCommand.id, { fromRange: rng(1, 3), toRange: rng(1, 5) })],
        ['control: SetWorksheetNameCommand (Univer computes nothing; the full calculation of REQ-AD93 is `recalculate`\'s, stopped)', (h) => ex(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Zed' })],
    ];
    for (const [name, act] of SHAPES) {
        it(name, async () => {
            const A = await parkedSide(wF1(), 'A');
            expect(stoppedOf(A), 'the editor is parked').toBe(true);
            const b = bare(wF1());
            await rest(A.h, b);
            const la = calcLog(A.h);
            const lb = calcLog(b);
            await act(A.h);
            await act(b);
            await turn();
            const ops = A.ed.flush();
            await rest(A.h, b);
            await turn();
            await rest(A.h, b);
            const starts = (l: string[]) => l.filter((x) => x === 'start').length;
            const parked = [...la];
            const bareLog = [...lb];
            // taken back: the run that comes due computes every formula from no state (REQ-AD200 (1))
            A.ed.onDirty(() => {});
            await rest(A.h);
            await turn();
            A.ed.flush();
            await rest(A.h);
            const diffs = await compareSides([A]);
            console.log(`R27 R27A-F1 ${name} | ops ${ops.map((o) => o.t).join(',') || '-'} | parked ${parked.join(',') || '-'} | bare ${bareLog.join(',') || '-'} | taken back: ${diffs.join(' ; ') || 'the stable result'}`);
            expect(parked.filter((x) => x === 'tell'), 'the tells the parked editor sent').toEqual([]);
            expect(starts(parked), 'the calculations the parked editor started, against the bare Univer\'s').toBeLessThanOrEqual(starts(bareLog));
            expect(diffs).toEqual([]);
        }, 120_000);
    }
});

// ---- R27A-F2 (lane F; LIM-AD80, 10 LIM-238 (5); pinned) and R27A-F5 (lane F's Q5: c08, c22) ----
/**
 * LIM-AD77's state (A3 = 5: the text member D3 shows nothing on every present client; the oracle 300), no array. R27A-F2:
 * the member's own row hidden and shown in one tick hands out a `rows.set {hd: 0}` that changes nothing shown; Univer's
 * own calculation of the row's change runs on the author, as on the bare author, and heals the member there; the peer
 * applies nothing it calculates for: A 300, B null, the bare author 300 (LIM-AD80: not the adapter's completion, which
 * R27A-D1's row 4 pins under LIM-AD82). Pinned: fails when the split is cured. R27A-F5: a `sheet.set` with no name (Tab2
 * hidden, Tab1's tab colour) brings no full calculation on the author (lane F's c08), and a border's cells are told at the
 * flush as SetStyleCommand's are (lane F's c22): present clients alike.
 */
describe('R27A-F2 (LIM-AD80, pinned) and R27A-F5 (lane F\'s Q5): in LIM-AD77\'s state, the member\'s row hidden and shown in one tick heals the author and the bare author alone; a `sheet.set` with no name and a border leave the present clients alike', () => {
    const STEPS: Array<[string, (h: Headless) => Promise<unknown>, 'split' | 'alike']> = [
        ['R27A-F2: row 3 (the member D3\'s) hidden and shown in one tick', async (h) => {
            await ex(h, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [rng(2, 0, 2, 11)] });
            await ex(h, SetSpecificRowsVisibleCommand.id, { subUnitId: 's1', ranges: [rng(2, 0, 2, 11)] });
        }, 'split'],
        ['R27A-F5 (c08): Tab2 hidden, kept', (h) => ex(h, SetWorksheetHideCommand.id, { subUnitId: 's2' }), 'alike'],
        ['R27A-F5 (c08): Tab1\'s tab colour set, kept', (h) => ex(h, SetTabColorCommand.id, { subUnitId: 's1', value: '#ff0000' }), 'alike'],
        ['R27A-F5 (c22): a border on D2:E3', (h) => ex(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(1, 3, 2, 4)], value: { type: 'all', style: 1, color: { rgb: '#000' } } }), 'alike'],
    ];
    for (const [sname, step, want] of STEPS) {
        it(`${sname} (no array)`, async () => {
            const A = joiner(w77(false), 'A');
            const B = joiner(w77(false), 'B');
            const a = bare(w77(false));
            const b = bare(w77(false));
            await rest(A.h, B.h, a, b);
            for (const h of [A.h, a, b]) await put(h, 's1', 2, 0, num(5));
            await settle(A, B);
            await rest(a, b);
            expect((await check(A, B)).filter(present), 'the stale state: present clients alike').toEqual([]);
            await step(A.h);
            await step(a);
            const out = pass(A, B);
            await rest(A.h, B.h, a, b);
            await turn();
            const got = [shown(A.h, 's1', 2, 3), shown(B.h, 's1', 2, 3)];
            const bareGot = [shown(a, 's1', 2, 3), shown(b, 's1', 2, 3)];
            const diffs = await check(A, B);
            console.log(`R27 ${sname} | ops ${JSON.stringify(out)} | D3 A ${String(got[0])} B ${String(got[1])} | bare A ${String(bareGot[0])} bare B ${String(bareGot[1])} | ${diffs.join(' ; ') || 'agree'}`);
            if (want === 'split') {
                expect(out.map((o) => o.t)).toEqual(['rows.set']);
                expect(bareGot).toEqual([300, null]);
                // pinned: fails when the split is cured
                expect(got).toEqual([300, null]);
            } else {
                expect(diffs.filter(present)).toEqual([]);
            }
        }, 300_000);
    }
});

// ---- R27A-F4 (lane F's Q14: c07, c13, c14) ----
/**
 * A flag of REQ-AD235 that one flush sets is spent at that flush (`outgoing`): left set, a later flush that has nothing to
 * do with it calculated in full (`countsOut`, `namesStrayed`) or made a run due (`bookStrayed`) on the author alone, which
 * in LIM-AD77's state heals the member D3 on the author and not on the peer. Step 1 sets the flag and flushes it out;
 * step 2 writes A3 = 5 and flushes: the present clients agree (as without step 1, the control). World w77, no array.
 */
describe('R27A-F4 (REQ-AD235; lane F\'s Q14: c07, c13, c14): a flag a flush sets is spent at that flush; a later, unrelated flush leaves the present clients alike in LIM-AD77\'s state', () => {
    const CASES: Array<[string, (h: Headless) => Promise<unknown>]> = [
        ['control: nothing before', async () => undefined],
        ['`countsOut` (c07): Tab2\'s row count 24 -> 30, flushed, kept', async (h) => sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 30 })],
        ['`countsOut` (c07): Tab2\'s column count 14 -> 20, flushed, kept', async (h) => sx(h, SetWorksheetColumnCountCommand.id, { subUnitId: 's2', columnCount: 20 })],
        ['`namesStrayed` (c13): Tab1 renamed Zed, `=Tab1!H1` written and computed, named back, flushed', async (h) => {
            sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Zed' });
            await put(h, 's2', 5, 5, { f: '=Tab1!H1' });
            await rest(h);
            await turn();
            sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Tab1' });
        }],
        ['`bookStrayed` (c14): the workbook renamed Zed, `=[Book]Tab1!H1` written and computed, named back, flushed', async (h) => {
            sx(h, SetWorkbookNameCommand.id, { name: 'Zed' });
            await put(h, 's2', 5, 5, { f: '=[Book]Tab1!H1' });
            await rest(h);
            await turn();
            sx(h, SetWorkbookNameCommand.id, { name: 'Book' });
        }],
    ];
    for (const [name, step1] of CASES) {
        it(name, async () => {
            const A = joiner(w77(false), 'A');
            const B = joiner(w77(false), 'B');
            await rest(A.h, B.h);
            await settle(A, B);
            await step1(A.h);
            const out1 = pass(A, B);
            await rest(A.h, B.h);
            await settle(A, B);
            const mid = (await check(A, B)).filter(present);
            await put(A.h, 's1', 2, 0, num(5));
            const out2 = pass(A, B);
            await rest(A.h, B.h);
            await turn();
            const diffs = (await check(A, B)).filter(present);
            console.log(`R27 R27A-F4 ${name} | step 1 ops ${out1.map((o) => o.t).join(',') || '-'} | step 2 ops ${out2.map((o) => o.t).join(',')} | D3 A ${String(shown(A.h, 's1', 2, 3))} B ${String(shown(B.h, 's1', 2, 3))} | ${[...mid, ...diffs].join(' ; ') || 'agree'}`);
            expect(mid).toEqual([]);
            expect(diffs).toEqual([]);
        }, 300_000);
    }
});

// ---- R27A-F6 (lane F's PK2: c01; `watchReads` driven by a fake engine: k03, k07) ----
/**
 * PK2: a parked editor brings no text member into a calculation (`atCalculation` returns nothing while the procedure is
 * stopped, REQ-AD234, REQ-AD200): after the host writes Tab2!A1 = 5, the reader `=Tab1!D2+Tab2!A1` of the text member D2
 * shows what a bare Univer given the same command shows (the engine's read of D2's empty cell, LIM-AD73), not the stable
 * result: the run that comes due when the editor is taken back computes that.
 */
describe('R27A-F6 (REQ-AD234, REQ-AD200; lane F\'s PK2): a parked editor brings no text member into a calculation: the reader shows what a bare Univer shows', () => {
    for (const [wname, array] of WORLDS) {
        it(`the host writes Tab2!A1 = 5; the reader Tab3!C5 =Tab1!D2+Tab2!A1 [${wname}]`, async () => {
            const world = () => oBook(array, ['=Tab1!D2+Tab2!A1']);
            const A = await parkedSide(world(), 'A');
            expect(stoppedOf(A), 'the editor is parked').toBe(true);
            const b = bare(world());
            await rest(A.h, b);
            await put(A.h, 's2', 0, 0, num(5));
            await put(b, 's2', 0, 0, num(5));
            await rest(A.h, b);
            await turn();
            const got = [shown(A.h, 's3', 4, 2), shown(b, 's3', 4, 2)];
            console.log(`R27 R27A-F6 PK2 [${wname}] | parked ${String(got[0])} | bare ${String(got[1])}`);
            expect(got[0]).toBe(got[1]);
        }, 120_000);
    }
});

/**
 * `watchReads` (`kept.ts`, REQ-AD234) driven by a fake engine whose `_calculate` follows ASM-AD174 (it takes the argument's
 * dirty range array out, reads the formulas once, computes with that array): lane F's `wr-unit`, its expectations put to
 * round 27's rule (R27A-A1: every calculation that is not a full one is completed, whatever its argument names). What the
 * Univer-level tests see only through values: the completed calculation gets a copy (the trigger service's own array is
 * untouched: lane F's k03), a full calculation is given as it is and `complete` is told it does not complete (k07), the
 * wrapper's state is restored after a nested or failed call.
 */
describe('R27A-F6 (REQ-AD234; lane F\'s wr-unit, k03, k07): `watchReads` driven by a fake engine', () => {
    interface Calc { ranges: unknown[]; given: unknown }
    const fake = (log: Calc[], inner?: () => void) => {
        const formulas = { getFormulaData: (): unknown => ({ read: true }) };
        const calculation = {
            _calculate(arg?: { dirtyRanges?: unknown[]; forceCalculation?: boolean }): string {
                const ranges = arg?.dirtyRanges ?? [];
                formulas.getFormulaData();
                inner?.();
                log.push({ ranges: [...ranges], given: arg });
                return 'ok';
            },
        };
        return { calculation, formulas };
    };
    const X = { unitId: 'u', sheetId: 's', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 } };
    const M1 = { unitId: 'u', sheetId: 's', range: { startRow: 5, endRow: 9, startColumn: 3, endColumn: 3 } };
    it('a calculation that names dirty ranges gets a copy with the members added; the trigger service\'s array is untouched (k03)', () => {
        const log: Calc[] = [];
        const told: boolean[] = [];
        const e = fake(log);
        const off = watchReads(e, () => undefined, (_d, completing) => {
            told.push(completing);
            return [M1];
        });
        const mine = [X];
        const arg = { dirtyRanges: mine, forceCalculation: false };
        expect(e.calculation._calculate(arg)).toBe('ok');
        expect(told).toEqual([true]);
        expect(log[0]!.ranges).toEqual([X, M1]);
        expect(mine).toEqual([X]);
        expect(log[0]!.given).not.toBe(arg);
        expect((log[0]!.given as { dirtyRanges: unknown[] }).dirtyRanges).not.toBe(mine);
        expect(arg.dirtyRanges).toBe(mine);
        off?.();
    });
    it('a full calculation is given as it is, and `complete` is told it does not complete (k07)', () => {
        const log: Calc[] = [];
        const told: boolean[] = [];
        const e = fake(log);
        watchReads(e, () => undefined, (_d, completing) => {
            told.push(completing);
            return [M1];
        });
        const arg = { dirtyRanges: [X], forceCalculation: true };
        e.calculation._calculate(arg);
        expect(told).toEqual([false]);
        expect(log[0]!.given).toBe(arg);
        expect(log[0]!.ranges).toEqual([X]);
    });
    it.each([
        ['no names at all', {}],
        ['an empty dirty range array', { dirtyRanges: [] }],
        ['the unit\'s references only (a sheet move, a count set: ASM-AD179)', { dirtyRanges: [], dirtyReferenceUnits: ['u'] }],
        ['empty maps of every kind', { dirtyRanges: [], dirtyNameMap: {}, dirtyDefinedNameMap: {}, dirtySuperTableMap: {}, dirtyIterationUnits: [] }],
        ['feature and other-formula maps only', { dirtyRanges: [], dirtyUnitFeatureMap: { u: { s: { f: true } } }, dirtyUnitOtherFormulaMap: { u: { x: true } } }],
        ['sheet names', { dirtyNameMap: { u: { s: 'Zed' } } }],
        ['one range', { dirtyRanges: [X] }],
    ])('a calculation that is not a full one and names %s is completed: a copy of its dirty ranges with the members', (_n, arg) => {
        const log: Calc[] = [];
        const told: boolean[] = [];
        const e = fake(log);
        watchReads(e, () => undefined, (_d, completing) => {
            told.push(completing);
            return [M1];
        });
        const sent = structuredClone(arg) as { dirtyRanges?: unknown[] };
        e.calculation._calculate(sent);
        expect(told).toEqual([true]);
        expect(log[0]!.given).not.toBe(sent);
        expect(log[0]!.ranges).toEqual([...(sent.dirtyRanges ?? []), M1]);
        expect(sent.dirtyRanges).toEqual((arg as { dirtyRanges?: unknown[] }).dirtyRanges);
    });
    it('a calculation nested in another one, a throw, and a read that is no calculation\'s leave no state behind', () => {
        const log: Calc[] = [];
        const told: boolean[] = [];
        let depth = 0;
        const holder: { e?: ReturnType<typeof fake> } = {};
        const e = fake(log, () => {
            // the formula plugin reads the formulas again after the engine's own read: not completed
            if (depth++ === 0) {
                holder.e!.formulas.getFormulaData();
                holder.e!.calculation._calculate({ dirtyRanges: [X], forceCalculation: true });
            }
        });
        holder.e = e;
        watchReads(e, () => undefined, (_d, completing) => {
            told.push(completing);
            return [M1];
        });
        e.calculation._calculate({ dirtyRanges: [X] });
        expect(told).toEqual([true, false]);
        e.formulas.getFormulaData();
        expect(told).toEqual([true, false]);
        const bad = fake(log, () => {
            throw new Error('boom');
        });
        const told2: boolean[] = [];
        watchReads(bad, () => undefined, (_d, c) => {
            told2.push(c);
            return [M1];
        });
        expect(() => bad.calculation._calculate({ dirtyRanges: [X] })).toThrow('boom');
        bad.formulas.getFormulaData();
        expect(told2).toEqual([true]);
    });
    it('the undo function takes both wrappers off', () => {
        const log: Calc[] = [];
        const e = fake(log);
        const before = [e.calculation._calculate, e.formulas.getFormulaData];
        const off = watchReads(e, () => undefined, () => [M1]);
        expect([e.calculation._calculate, e.formulas.getFormulaData]).not.toEqual(before);
        off?.();
        expect([e.calculation._calculate, e.formulas.getFormulaData]).toEqual(before);
    });
});

// ---- R27A-E1 (FOLLOWUP-E1, lane E; REQ-AD239) ----
/**
 * FOLLOWUP-E1's world: Tab1 F1 `=INDIRECT("D7")`, the text members D3 and D7 `{f:'B1', si:'g'}`, H5 = 500, the group's
 * head D15 `=OFFSET(H15,N(D14)-1,0)`; Tab2, Tab3 empty. `moved`: the state the ReorderRange of rows 3 and 6 (columns C:D)
 * leaves, loaded as it is (D6 the plain formula `=OFFSET(H6,N(D5)-1,0)` = 500, the member D7). `k1`: also K1 `=J1*2`.
 */
function e1Book(moved = false, k1 = false, array = false): Book {
    const mem = { f: 'B1', si: 'g' };
    const t1: Cells = { 0: { 5: { f: '=INDIRECT("D7")' }, ...(k1 ? { 10: { f: '=J1*2' } } : {}) }, 4: { 7: num(500) }, 6: { 3: mem }, 14: { 3: { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' } } };
    if (moved) t1[5] = { 3: { f: '=OFFSET(H6,N(D5)-1,0)' } };
    else t1[2] = { 3: mem };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', {}], ['s3', 'Tab3', array ? { 20: { 0: { f: '=SEQUENCE(2)' } } } : {}]]);
}
const E1_REORDER = { subUnitId: 's1', range: rng(2, 2, 5, 3), order: { 2: 5, 5: 2 } };
/** the four calls of FOLLOWUP-E1 after the reorder (lane E's three and the coordinator's peerWriteJ10): none is read by a formula */
const E1_CALLS: Array<[string, (A: Side, B: Side, b: Headless) => Promise<unknown>]> = [
    ['a peer writes Tab2!A1 = 2', async (A, B, b) => {
        for (const s of [A, B]) s.ed.apply([cellsOp('s2', { 0: { 0: num(2) } })]);
        await put(b, 's2', 0, 0, num(2));
    }],
    ['the host writes J10 = 1', async (A, _B, b) => {
        await put(A.h, 's1', 9, 9, num(1));
        await put(b, 's1', 9, 9, num(1));
    }],
    ['a peer writes J10 = 1', async (A, B, b) => {
        for (const s of [A, B]) s.ed.apply([cellsOp('s1', { 9: { 9: num(1) } })]);
        await put(b, 's1', 9, 9, num(1));
    }],
    ['the host clears the empty J10', async (A, _B, b) => {
        await ex(A.h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(9, 9)] });
        await ex(b, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(9, 9)] });
    }],
    // lane E's fifth variant (FOLLOWUP-E3): a peer's `cells.set` that clears the empty J10
    ['a peer clears the empty J10 (lane E\'s peerNoop)', async (A, B, b) => {
        const op = { t: 'cells.set', sheet: 's1', cells: { 9: { 9: { c: null } } } } as unknown as Op;
        for (const s of [A, B]) s.ed.apply(structuredClone([op]));
        await put(b, 's1', 9, 9, { v: null, f: null, si: null });
    }],
];
/** lane E's controls (FOLLOWUP-E3): the reorder alone, and H5 written with the 500 it holds (a write a formula reads) */
const E1_CONTROLS: Array<[string, (A: Side, B: Side, b: Headless) => Promise<unknown>]> = [
    ['nothing after the reorder (lane E\'s none)', async () => undefined],
    ['the host writes H5 = 500 again (lane E\'s writeSameH5)', async (A, _B, b) => {
        await put(A.h, 's1', 4, 7, num(500));
        await put(b, 's1', 4, 7, num(500));
    }],
];

describe('R27A-E1: a completed calculation that computes nothing else writes the engine\'s pre-calculation (REQ-AD239)', () => {
    for (const [name, call] of [...E1_CALLS, ...E1_CONTROLS.map(([n, c]) => [`control: ${n}`, c] as const)]) {
        it(`after the reorder, ${name}: A, B and a joiner show what a fresh Univer shows (D6 = 500)`, async () => {
            const A = joiner(e1Book(), 'A');
            const B = joiner(e1Book(), 'B');
            const b = bare(e1Book());
            await rest(A.h, B.h, b);
            await ex(A.h, ReorderRangeCommand.id, E1_REORDER);
            await ex(b, ReorderRangeCommand.id, E1_REORDER);
            await settle(A, B);
            await rest(b);
            expect(await compareSides([A, B])).toEqual([]);
            expect([shown(A.h, 's1', 5, 3), shown(B.h, 's1', 5, 3), shown(b, 's1', 5, 3)]).toEqual([500, 500, 500]);
            await call(A, B, b);
            await settle(A, B);
            await rest(b);
            const C = joiner(A.ed.model, 'C');
            await rest(A.h, B.h, C.h);
            expect(await compareSides([A, B, C])).toEqual([]);
            expect([shown(A.h, 's1', 5, 3), shown(B.h, 's1', 5, 3), shown(C.h, 's1', 5, 3), shown(b, 's1', 5, 3)]).toEqual([500, 500, 500, 500]);
        }, 60_000);
    }
    for (const [wname, array] of WORLDS) {
        it(`${wname}: no reorder at all, the state it leaves loaded as it is; a peer writes Tab2!A1: every client shows 500`, async () => {
            const A = joiner(e1Book(true, false, array), 'A');
            const B = joiner(e1Book(true, false, array), 'B');
            await rest(A.h, B.h);
            expect(await compareSides([A, B])).toEqual([]);
            for (const s of [A, B]) s.ed.apply([cellsOp('s2', { 0: { 0: num(2) } })]);
            expect(await check(A, B)).toEqual([]);
            expect([shown(A.h, 's1', 5, 3), shown(B.h, 's1', 5, 3)]).toEqual([500, 500]);
        }, 60_000);
    }
    it('a volatile formula between the members (in the completed span) is computed by every calculation, as the engine does without the completion', async () => {
        // D5 lies in the span D3:D7 the completion names; the engine marks it dirty for itself (RAND), not for the span
        const book = () => {
            const b0 = e1Book();
            b0.sheets.get('s1')!.cells.set(4, new Map([[3, { c: { f: '=ROUND(RAND()*1000000000,0)' } }], [7, { c: num(500) }]]) as never);
            return b0;
        };
        const A = joiner(book(), 'A');
        const B = joiner(book(), 'B');
        await rest(A.h, B.h);
        await settle(A, B);
        const before = [shown(A.h, 's1', 4, 3), shown(B.h, 's1', 4, 3)];
        for (const s of [A, B]) s.ed.apply([cellsOp('s2', { 0: { 0: num(2) } })]);
        await settle(A, B);
        const after = [shown(A.h, 's1', 4, 3), shown(B.h, 's1', 4, 3)];
        expect(typeof after[0]).toBe('number');
        expect(after[0]).not.toBe(before[0]);
        expect(after[1]).not.toBe(before[1]);
    }, 60_000);
    it('a calculation that computes a formula of its own is completed as before: the reader of the member computes with it', async () => {
        // K1 reads J1: the peer's write J1 computes K1, so the calculation is completed with the member D7 (REQ-AD234)
        const A = joiner(e1Book(true, true), 'A');
        const B = joiner(e1Book(true, true), 'B');
        const b = bare(e1Book(true, true));
        await rest(A.h, B.h, b);
        for (const s of [A, B]) s.ed.apply([cellsOp('s1', { 0: { 9: num(3) } })]);
        await put(b, 's1', 0, 9, num(3));
        await settle(A, B);
        await rest(b);
        expect([shown(A.h, 's1', 0, 10), shown(B.h, 's1', 0, 10), shown(b, 's1', 0, 10)]).toEqual([6, 6, 6]);
        // pinned (LIM-AD85, 10 LIM-245): the engine writes its pre-calculation of D6 in any calculation that computes a formula
        // (ASM-AD169): the bare Univer given the same write shows 0; a fresh Univer shows 500. Round 28 (R28A-E1, REQ-AD239's
        // (iii), REQ-AD243): the completion brings the formula whose record its member D7 reads, and which is not what the
        // cell shows, into the calculation, so the clients compute D6 as a fresh Univer does (round 27 pinned [0, 0, 0, 500]:
        // the clients as the bare Univer; replaced by this stricter assertion, the clients on the oracle)
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        expect([shown(A.h, 's1', 5, 3), shown(B.h, 's1', 5, 3), shown(b, 's1', 5, 3), shown(o, 's1', 5, 3)]).toEqual([500, 500, 0, 500]);
    }, 60_000);
});

// ---- R27A-E2 (lane E's r27e02, x01 seed 41140; the coordinator's follow-up E2) ----
/**
 * FOLLOWUP-E2's workbook: Tab1 D2 = 1; text members D3 and D4 `{f:'B1', si:'g'}` (D4 shows 0, the reference H4 its group's
 * formula gives it; D3 shows nothing, the sheets plugin drops its 5); E3 `=D3`; F3 `=INDIRECT("D4")`; the group's head
 * D15 `=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)`. `kind`: 'noHead' without D15, 'plain' D4 the number 7. `extra`: H6 = 40, an
 * ordinary member D6 `{si:'g'}` (shows 40), a text member D7 that shows nothing and E7 `=D7+1`. `array`: `=SEQUENCE(2)`
 * at Tab1 A21 (REQ-AD122: a run at rest after every edit).
 */
function e2Book(kind: 'member' | 'noHead' | 'plain' = 'member', extra = false, array = false): Book {
    const t1: Cells = {
        1: { 3: num(1) },
        2: { 3: { f: 'B1', si: 'g' }, 4: { f: '=D3' }, 5: { f: '=INDIRECT("D4")' } },
        3: { 3: kind === 'plain' ? num(7) : { f: 'B1', si: 'g' } },
    };
    if (kind !== 'noHead') t1[14] = { 3: { f: '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)', si: 'g' } };
    if (extra) {
        t1[5] = { 3: { si: 'g' }, 7: num(40) };
        t1[6] = { 3: { f: 'B1', si: 'g' }, 4: { f: '=D7+1' } };
    }
    if (array) t1[20] = { 0: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', {}], ['s3', 'Tab3', {}]]);
}
type E2Act = (h: Headless, r: number, c: number) => unknown;
const E2_ACTS: Record<string, E2Act> = {
    bold: (h, r, c) => sx(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(r, c), style: { type: 'bl', value: 1 } }),
    border: (h, r, c) => sx(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(r, c)], value: { type: 'all', style: 1, color: '#000000' } }),
    'clear format': (h, r, c) => sx(h, ClearSelectionFormatCommand.id, { subUnitId: 's1', ranges: [rng(r, c)] }),
    'write 7': (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: num(7) } } }),
    // the writes FOLLOWUP-E3 names (a value, a range write), and those the fix's audit `probes/e2-double-writes.test.ts` found
    'write D3:D4': (h) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(2, 3, 3, 3), value: { 2: { 3: num(1) }, 3: { 3: num(2) } } }),
    'clear content': (h, r, c) => sx(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(r, c)] }),
    reorder: (h) => sx(h, ReorderRangeCommand.id, { subUnitId: 's1', range: rng(2, 2, 3, 3), order: { 2: 3, 3: 2 } }),
    'as it is': (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: { f: 'B1', si: 'g' } } } }),
    'as it is, with its 0': (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: { f: 'B1', si: 'g', v: 0, t: 2 } } } }),
    undo: (h) => sx(h, UndoCommand.id),
    redo: (h) => sx(h, RedoCommand.id),
};
/** the host's commands, one tick per inner list (a flush to B after each), on the cell (r, c); the bare Univer runs the same */
const e2Ticks = (act: string, ticks: string[][], r: number, c: number): Step[] => ticks.map((tick) => host(tick.map((s) => (s === 'X' ? act : s)).join(' + '), (h) => {
    for (const s of tick) E2_ACTS[s === 'X' ? act : s]!(h, r, c);
}));
const e2Log = (A: Side, B: Side, b: Headless) => `D4 ${JSON.stringify([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3)])} F3 ${JSON.stringify([shown(A.h, 's1', 2, 5), shown(B.h, 's1', 2, 5), shown(b, 's1', 2, 5)])}`;

describe('R27A-E2 (REQ-AD224, ASM-AD163): Univer\'s undo of a style on a text member that shows a value puts the value back; the author keeps it as B, a joiner and a fresh Univer show it', () => {
    // lane E's variants (r27e02: boldUndo, boldThenUndo, boldUndoRedo) and the three `ENGINE_SKIPS` commands; red on the
    // round-27 code: the author's D4 empty, everywhere else 0
    const RED: Array<[string, string, string[][], number, number]> = [
        ['bold and undo in one tick (lane E\'s boldUndo)', 'bold', [['X', 'undo']], 3, 3],
        ['bold, undo in the next tick (boldThenUndo)', 'bold', [['X'], ['undo']], 3, 3],
        ['bold, undo and redo in one tick (boldUndoRedo)', 'bold', [['X', 'undo', 'redo']], 3, 3],
        ['bold, undo, redo in three ticks', 'bold', [['X'], ['undo'], ['redo']], 3, 3],
        ['bold and undo, redo in the next tick', 'bold', [['X', 'undo'], ['redo']], 3, 3],
        ['a border and undo in one tick (SetBorderBasicCommand)', 'border', [['X', 'undo']], 3, 3],
        ['a border, undo in the next tick', 'border', [['X'], ['undo']], 3, 3],
        ['a border, undo and redo in one tick', 'border', [['X', 'undo', 'redo']], 3, 3],
        ['a border on D3 and undo (the border command writes D4\'s top border too)', 'border', [['X', 'undo']], 2, 3],
        ['the format cleared and undo in one tick (ClearSelectionFormatCommand)', 'clear format', [['X', 'undo']], 3, 3],
        ['the format cleared, undo in the next tick', 'clear format', [['X'], ['undo']], 3, 3],
    ];
    for (const [name, act, ticks, r, c] of RED) {
        for (const [world, array] of WORLDS) {
            it(`${name} (${world}): A, B and a joiner show what a fresh Univer shows on every cell`, async () => {
                const first = await steps(() => e2Book('member', false, array), e2Ticks(act, ticks, r, c), e2Log, `E2 ${name} (${world})`);
                expect(first).toBe('');
            }, 60_000);
        }
    }
    it('F3 `=INDIRECT("D4")` after bold and undo: A and B equal a fresh Univer (0); the bare Univer\'s 5 is the engine\'s own (logged, not pinned)', async () => {
        const A = joiner(e2Book(), 'A');
        const B = joiner(e2Book(), 'B');
        const b = bare(e2Book());
        await rest(A.h, B.h, b);
        for (const h of [A.h, b]) {
            E2_ACTS.bold!(h, 3, 3);
            E2_ACTS.undo!(h, 3, 3);
        }
        await settle(A, B);
        await rest(b);
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        console.log(`R27 E2 F3 A, B, fresh, bare ${JSON.stringify([shown(A.h, 's1', 2, 5), shown(B.h, 's1', 2, 5), shown(o, 's1', 2, 5), shown(b, 's1', 2, 5)])}`);
        expect([shown(A.h, 's1', 2, 5), shown(B.h, 's1', 2, 5)]).toEqual([shown(o, 's1', 2, 5), shown(o, 's1', 2, 5)]);
        expect(shown(o, 's1', 2, 5)).toBe(0);
        expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(o, 's1', 3, 3), shown(b, 's1', 3, 3)]).toEqual([0, 0, 0, 0]);
    }, 60_000);
    // the controls (lane E's boldOnly, boldUndoNoHead, boldUndoPlain) and the siblings the follow-up names: a style and its
    // undo on the head D15, on a member that shows a value (D6, ordinary, 40) and on members that show nothing (D3, D7);
    // pass on the round-27 code too
    const CONTROLS: Array<[string, () => Book, string, string[][], number, number]> = [
        ['bold only (lane E\'s boldOnly)', () => e2Book(), 'bold', [['X']], 3, 3],
        ['bold and undo without the head D15 (boldUndoNoHead: the member never showed a value)', () => e2Book('noHead'), 'bold', [['X', 'undo']], 3, 3],
        ['bold and undo on D4 the number 7 (boldUndoPlain)', () => e2Book('plain'), 'bold', [['X', 'undo']], 3, 3],
        ['bold and undo on the head D15', () => e2Book('member', true), 'bold', [['X', 'undo']], 14, 3],
        ['bold, undo, redo on the head D15', () => e2Book('member', true), 'bold', [['X'], ['undo'], ['redo']], 14, 3],
        ['bold and undo on the ordinary member D6 (shows 40)', () => e2Book('member', true), 'bold', [['X', 'undo']], 5, 3],
        ['the format cleared, undo on D6', () => e2Book('member', true), 'clear format', [['X'], ['undo']], 5, 3],
        ['bold and undo on the text member D3 (shows nothing)', () => e2Book('member', true), 'bold', [['X', 'undo']], 2, 3],
        ['a border, undo, redo on the text member D7 (shows nothing)', () => e2Book('member', true), 'border', [['X', 'undo', 'redo']], 6, 3],
        ['a value written over D4, undo, redo in one tick (D4 ends the value)', () => e2Book('member', true), 'write 7', [['X', 'undo', 'redo']], 3, 3],
    ];
    for (const [name, book, act, ticks, r, c] of CONTROLS) {
        it(`control: ${name}`, async () => {
            const first = await steps(book, e2Ticks(act, ticks, r, c), e2Log, `E2 control ${name}`);
            expect(first).toBe('');
        }, 60_000);
    }
});

// REQ-AD224's first change (`rewriteOf`, `keepRewritten`, `valueKeysChanged`'s cells before) apart from the undo: a host's
// write that names the text member D4 as it is, with the 0 it shows (`{f: 'B1', si: 'g', v: 0, t: 2}`). The formula plugin's
// own rewrite takes `f`, `v` and `t` off before capture hears the write; judged against that, every key changed and
// `ownResults` took the 0 away, the calculation's reference for D4 is dropped (ASM-AD164): the author alone showed nothing,
// where B (nothing goes out: the model did not change), a joiner, a fresh and the bare Univer show 0. Univer's undo of a style
// is now covered twice (the undo rule below keeps the value too); this write is not an undo, so only the first change keeps it
// (the fix's audit `probes/e2-double-writes.test.ts`, "D4 written as it is with its 0"; mutants A1020 to A1022)
describe('R27A-E2, a write of a text member as it is, with the value it shows (REQ-AD224 (2), ASM-AD163): judged against the cell before the formula plugin\'s rewrite, it changes nothing; the author shows what B, a joiner and a fresh Univer show', () => {
    for (const [world, array] of WORLDS) {
        for (const [name, ticks] of [['in one tick', [['X']]], ['and undone in the next tick', [['X'], ['undo']]]] as const) {
            it(`D4 written as it is, with its 0, ${name} (${world}): every party shows 0`, async () => {
                const first = await steps(() => e2Book('member', false, array), e2Ticks('as it is, with its 0', ticks.map((t) => [...t]), 3, 3), e2Log, `E2 as it is with 0 ${name} (${world})`);
                expect(first).toBe('');
            }, 60_000);
        }
    }
});

// FOLLOWUP-E3: "check every path that writes one cell more than once in a command: undo and redo of a style, of a value,
// and of a range write". The fix's audit (`probes/e2-double-writes.test.ts`, `logs/e2-double-fix.log`) found the undo of a
// write over the text member D4 that shows 0 (a value, a range of values, the content cleared, rows reordered, D4 written
// as it is): Univer's undo writes back its copy of D4 with the 0 it showed (`f`, `si`, `v`, `t`); the cell held something
// else before the undo, so `ownResults` took the 0 away (REQ-AD224) and the calculation's reference for D4 is dropped
// (ASM-AD164, F3's `INDIRECT`): the author alone showed nothing, where B, a joiner, a fresh and the bare Univer show 0
describe('R27A-E2, the undo of a write (REQ-AD224, FOLLOWUP-E3): Univer\'s undo writes a text member back with the value it showed; the author keeps it where its group has a formula cell, as B, a joiner and a fresh Univer show it', () => {
    const RED: Array<[string, string, string[][]]> = [
        ['a value written over D4 and undone in one tick', 'write 7', [['X', 'undo']]],
        ['values written over D3:D4 and undone in one tick (a range write)', 'write D3:D4', [['X', 'undo']]],
        ['D4\'s content cleared and undone in one tick', 'clear content', [['X', 'undo']]],
        ['rows 3 and 4 of C:D reordered and undone in one tick', 'reorder', [['X', 'undo']]],
        ['D4 written as it is (`{f, si}`) and undone in one tick', 'as it is', [['X', 'undo']]],
    ];
    for (const [name, act, ticks] of RED) {
        for (const [world, array] of WORLDS) {
            it(`${name} (${world}): A, B and a joiner show what a fresh Univer shows on every cell`, async () => {
                const first = await steps(() => e2Book('member', false, array), e2Ticks(act, ticks, 3, 3), e2Log, `E2 undo ${name} (${world})`);
                expect(first).toBe('');
            }, 60_000);
        }
    }
    it('a value written over D4 and undone in one tick: the author, B, the bare Univer and a fresh Univer show 0 (the round-27 pin had the author\'s null)', async () => {
        const A = joiner(e2Book(), 'A');
        const B = joiner(e2Book(), 'B');
        const b = bare(e2Book());
        await rest(A.h, B.h, b);
        for (const h of [A.h, b]) {
            E2_ACTS['write 7']!(h, 3, 3);
            E2_ACTS.undo!(h, 3, 3);
        }
        await settle(A, B);
        await rest(b);
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3), shown(o, 's1', 3, 3)]).toEqual([0, 0, 0, 0]);
    }, 60_000);
    it('D4 written as it is, undone in the next tick: after the undo every party shows 0 (after the write the author shows nothing as the bare Univer does: Univer\'s own, below)', async () => {
        const A = joiner(e2Book(), 'A');
        const B = joiner(e2Book(), 'B');
        const b = bare(e2Book());
        await rest(A.h, B.h, b);
        for (const h of [A.h, b]) E2_ACTS['as it is']!(h, 3, 3);
        await settle(A, B);
        await rest(b);
        expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3)]).toEqual([null, 0, null]);
        for (const h of [A.h, b]) E2_ACTS.undo!(h, 3, 3);
        expect(await check(A, B)).toEqual([]);
        await rest(b);
        expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3)]).toEqual([0, 0, 0]);
    }, 60_000);
});

/** a peer's write as the bare Univer takes it: the mutation alone, so that its undo still undoes the host's command */
const bareMut = (h: Headless, r: number, c: number, cell: unknown) => sx(h, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { [r]: { [c]: cell } } });
const fullCalc = (h: Headless) => h.commands.syncExecuteCommand('formula.mutation.set-trigger-formula-calculation-start', { forceCalculation: true });

describe('R27A-E2, the undo of a write with a peer\'s operation between (REQ-AD224, REQ-AD229): the author keeps the value its undo puts back only where the member\'s group has a formula cell', () => {
    const peerH4 = () => peerStep('peer H4 = 9', [cellsOp('s1', { 3: { 7: num(9) } })], (h) => bareMut(h, 3, 7, num(9)));
    const peerD15 = () => peerStep('peer clears D15', [cellsOp('s1', { 14: { 3: null } })], (h) => bareMut(h, 14, 3, { f: null, si: null, v: null, t: null }));
    // red on the code before: the undo of the bold puts back the 0 of before over the 9 the peer's H4 gave D4, `ownResults`
    // took it away, the calculation's 9 is dropped (ASM-AD164): the author alone showed nothing. Kept now, the 0 is what the
    // bare Univer shows; the dropped 9 makes REQ-AD229's run due, which shows 9 as every other party does
    for (const [world, array] of WORLDS) {
        it(`bold on D4, a peer writes H4 = 9, the host undoes the bold (${world}): A, B and a joiner show what a fresh Univer shows (9)`, async () => {
            const first = await steps(() => e2Book('member', false, array), [host('bold', (h) => E2_ACTS.bold!(h, 3, 3)), peerH4(), host('undo', (h) => E2_ACTS.undo!(h, 3, 3))], e2Log, `E2 bold | peer H4 | undo (${world})`);
            expect(first).toBe('');
        }, 60_000);
    }
    // controls: the peer takes the group's formula cell away between the command and its undo; the engine computes nothing
    // for the member then (ASM-AD153), and the author takes the value the undo puts back away, as before (pass on the code
    // before too)
    for (const [name, act] of [['bold on D4', 'bold'], ['a value written over D4', 'write 7']] as const) {
        for (const [world, array] of WORLDS) {
            it(`control: ${name}, a peer clears the head D15, the host undoes (${world}): every party shows nothing in D4, as a fresh Univer`, async () => {
                const first = await steps(() => e2Book('member', false, array), [host(act, (h) => E2_ACTS[act]!(h, 3, 3)), peerD15(), host('undo', (h) => E2_ACTS.undo!(h, 3, 3))], e2Log, `E2 ${act} | peer D15 | undo (${world})`);
                expect(first).toBe('');
            }, 60_000);
        }
    }
    it('control: a value written over the ordinary member D6 (shows 40), undone in one tick and in the next', async () => {
        for (const ticks of [[['X', 'undo']], [['X'], ['undo']]]) {
            const first = await steps(() => e2Book('member', true), e2Ticks('write 7', ticks, 5, 3), e2Log, `E2 D6 write 7 ${JSON.stringify(ticks)}`);
            expect(first).toBe('');
        }
    }, 60_000);
});

describe('R27A-E2, the undo in the next tick (pinned; LIM-AD77 (iv), 10 LIM-241): B takes the text member back over the value, as a bare Univer given the same writes does, and shows nothing until a reload; the author keeps the value its undo puts back, as the bare author', () => {
    const PINS: Array<[string, string, Array<(h: Headless) => unknown>]> = [
        ['a value written over D4', 'write 7', [(h) => put(h, 's1', 3, 3, num(7)), (h) => put(h, 's1', 3, 3, { f: 'B1', si: 'g' })]],
        ['D4\'s content cleared', 'clear content', [(h) => put(h, 's1', 3, 3, { v: null, t: null, f: null, si: null }), (h) => put(h, 's1', 3, 3, { f: 'B1', si: 'g' })]],
    ];
    for (const [name, act, bWrites] of PINS) {
        it(`${name}, undone in the next tick (no array): A 0, B nothing as the bare B; a later write a formula reads and a full calculation leave it; a joiner shows 0`, async () => {
            const A = joiner(e2Book(), 'A');
            const B = joiner(e2Book(), 'B');
            const b = bare(e2Book());
            const bb = bare(e2Book());
            await rest(A.h, B.h, b, bb);
            for (const step of ['X', 'undo']) {
                for (const h of [A.h, b]) E2_ACTS[step === 'X' ? act : step]!(h, 3, 3);
                await settle(A, B);
                await rest(b);
            }
            for (const go of bWrites) {
                await go(bb);
                await rest(bb);
            }
            const { h: o } = await stableFresh(cloneBook(A.ed.model));
            open.push(o);
            // A, B, the bare author, the bare B (what B was given, as writes), a fresh Univer
            expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3), shown(bb, 's1', 3, 3), shown(o, 's1', 3, 3)]).toEqual([0, null, 0, null, 0]);
            // a later write a formula reads (D3's member formula reads D2), then a full calculation: nothing changes
            for (const h of [A.h, b, bb]) await put(h, 's1', 1, 3, num(1));
            await settle(A, B);
            await rest(b, bb);
            for (const h of [A.h, B.h, b, bb]) fullCalc(h);
            await settle(A, B);
            await rest(b, bb);
            expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3), shown(bb, 's1', 3, 3)]).toEqual([0, null, 0, null]);
            // a reload ends it: a joiner of the model shows 0, as a fresh Univer
            const C = joiner(A.ed.model, 'C');
            await rest(C.h);
            expect(shown(C.h, 's1', 3, 3)).toBe(0);
        }, 60_000);
        it(`${name}, undone in the next tick (array): the run at rest (REQ-AD122) ends it; A, B and a joiner show what a fresh Univer shows`, async () => {
            const first = await steps(() => e2Book('member', false, true), e2Ticks(act, [['X'], ['undo']], 3, 3), e2Log, `E2 pin ${name} (array)`);
            expect(first).toBe('');
        }, 60_000);
    }
    it('a value written over D4, a peer writes H4 = 9, the host undoes (no array): A shows 9 as a fresh Univer; B nothing, as a bare Univer given B\'s writes', async () => {
        const A = joiner(e2Book(), 'A');
        const B = joiner(e2Book(), 'B');
        const bb = bare(e2Book());
        await rest(A.h, B.h, bb);
        E2_ACTS['write 7']!(A.h, 3, 3);
        await settle(A, B);
        for (const s of [A, B]) s.ed.apply([cellsOp('s1', { 3: { 7: num(9) } })]);
        await settle(A, B);
        E2_ACTS.undo!(A.h, 3, 3);
        await settle(A, B);
        for (const go of [(h: Headless) => put(h, 's1', 3, 3, num(7)), (h: Headless) => put(h, 's1', 3, 7, num(9)), (h: Headless) => put(h, 's1', 3, 3, { f: 'B1', si: 'g' })]) {
            await go(bb);
            await rest(bb);
        }
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(bb, 's1', 3, 3), shown(o, 's1', 3, 3)]).toEqual([9, null, null, 9]);
    }, 60_000);
    it('D4 written as it is (`{f, si}`) by the host (no array): the author shows nothing, as the bare Univer given the same command (the formula plugin takes the value off and drops the result, ASM-AD163, ASM-AD164); B keeps 0 (the model did not change: nothing goes out); a later write a formula reads and a full calculation leave it; the host\'s undo or a reload ends it', async () => {
        const A = joiner(e2Book(), 'A');
        const B = joiner(e2Book(), 'B');
        const b = bare(e2Book());
        await rest(A.h, B.h, b);
        for (const h of [A.h, b]) E2_ACTS['as it is']!(h, 3, 3);
        await settle(A, B);
        await rest(b);
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3), shown(o, 's1', 3, 3)]).toEqual([null, 0, null, 0]);
        for (const h of [A.h, b]) await put(h, 's1', 1, 3, num(1));
        await settle(A, B);
        await rest(b);
        for (const h of [A.h, B.h, b]) fullCalc(h);
        await settle(A, B);
        await rest(b);
        expect([shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(b, 's1', 3, 3)]).toEqual([null, 0, null]);
        const C = joiner(A.ed.model, 'C');
        await rest(C.h);
        expect(shown(C.h, 's1', 3, 3)).toBe(0);
    }, 60_000);
});

// ---- LIM-AD86 (lane E's QE1, `sim.univer` seed 12363; the coordinator's q12 and q13; FOLLOWUP-Q1): pinned ----
/**
 * Univer's own (engine-formula 1.6.3): a formula cell that still carries rich text `p`, read by a range formula. Tab "Plan":
 * B1 `=SUM(A2:B2)` with `p` (not circular), H5 `=SUM(A1:B3)`. The first calculation after a load gives H5 a number; any
 * later calculation that computes H5 gives `#VALUE!`. No array, no circular reference: no run is due (REQ-AD122 (3)).
 */
const RICH_P = { id: 'da', documentStyle: {}, body: { dataStream: 'a\r\n', textRuns: [{ st: 0, ed: 1, ts: { bl: 1 } }], paragraphs: [{ startIndex: 1 }] } };
function richBook(withP = true): Book {
    const b1 = withP ? { f: '=SUM(A2:B2)', p: RICH_P } : { f: '=SUM(A2:B2)' };
    return extractBook({ id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', styles: {}, sheetOrder: ['s1'], sheets: { s1: { id: 's1', name: 'Plan', rowCount: 10, columnCount: 8, cellData: { 0: { 1: b1 }, 4: { 7: { f: '=SUM(A1:B3)' } } } } } } as never);
}
describe('LIM-AD86 (10 LIM-246; pinned): a formula cell that still carries rich text `p`, read by a range formula: the reader shows #VALUE! after any later recalculation, on every client and on a bare Univer; a freshly loaded Univer and the oracle show the number', () => {
    it('with editors (the coordinator\'s q13, first line): the host writes B3 := 5; A, B and the bare Univer show #VALUE!, a plain fresh Univer, `stableFresh` and a joiner 5; B1 written again without `p` ends it', async () => {
        const A = joiner(richBook(), 'A');
        const B = joiner(richBook(), 'B');
        const b = bare(richBook());
        await rest(A.h, B.h, b);
        expect([shown(A.h, 's1', 4, 7), shown(B.h, 's1', 4, 7), shown(b, 's1', 4, 7)]).toEqual([0, 0, 0]);
        await put(A.h, 's1', 2, 1, num(5));
        await put(b, 's1', 2, 1, num(5));
        await settle(A, B);
        await rest(b);
        const plain = bare(A.ed.model);
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        const C = joiner(A.ed.model, 'C');
        await rest(plain, C.h);
        // pinned: fails when the engine stops differing (the adapters add nothing: the bare Univer is the same)
        expect([shown(A.h, 's1', 4, 7), shown(B.h, 's1', 4, 7), shown(b, 's1', 4, 7), shown(plain, 's1', 4, 7), shown(o, 's1', 4, 7), shown(C.h, 's1', 4, 7)]).toEqual(['#VALUE!', '#VALUE!', '#VALUE!', 5, 5, 5]);
        // the model keeps `p` on the formula cell (not stripped: the user's call)
        expect(Object.keys((A.ed.model.sheets.get('s1') as unknown as { cells: Map<number, Map<number, { c: Record<string, unknown> }>> }).cells.get(0)!.get(1)!.c).sort()).toEqual(['f', 'p']);
        // what ends it: B1 written again without `p`, on every client
        await put(A.h, 's1', 0, 1, { f: '=SUM(A2:B2)', p: null });
        await settle(A, B);
        expect([shown(A.h, 's1', 4, 7), shown(B.h, 's1', 4, 7)]).toEqual([5, 5]);
    }, 60_000);
    it('the bare control (the coordinator\'s q12, "not circular, rich | edit B3 := 5"): no adapters; the first calculation 0, after the edit #VALUE!, a plain fresh Univer of the final model 5; without `p` 5 after the edit', async () => {
        const got: unknown[] = [];
        for (const withP of [true, false]) {
            const h = bare(richBook(withP));
            await rest(h);
            got.push(shown(h, 's1', 4, 7));
            await put(h, 's1', 2, 1, { v: 5 });
            await rest(h);
            got.push(shown(h, 's1', 4, 7));
            const f = bare(readBook(h));
            await rest(f);
            got.push(shown(f, 's1', 4, 7));
        }
        // pinned: fails when the engine stops differing
        expect(got).toEqual([0, '#VALUE!', 5, 0, 5, 5]);
    }, 60_000);
});
