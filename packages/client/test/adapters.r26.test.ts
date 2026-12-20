/**
 * Round 26 of the Univer adapters: family 2 again, "a compensation that only some clients run"
 * (docs/reviews/2026-12-19-r26-triage-adapters.md). The constraint held: what a client present shows at rest does not
 * depend on its own history (who authored a change, what netted out within a tick, how operations fell into ticks and
 * calculations). The places that hold it:
 *  - REQ-AD234 (ASM-AD174, ASM-AD176): every calculation that computes cells and is not a full one brings every text
 *    member in, on every client, whatever made it start. REQ-AD231's tell, keyed on one client's own write, is gone.
 *    Round 27 (R27A-A1, R27A-A2; `adapters.r27.test.ts`): every calculation that is not a full one, whatever its argument
 *    names (ASM-AD179), and every member whose result the sheets plugin drops (ASM-AD181); one sibling below changes with
 *    it (Tab2's row count set and back in LIM-AD77's state: LIM-AD82 widened);
 *  - REQ-AD235 (ASM-AD175, ASM-AD176, ASM-AD177): the author's own compensations that have a counterpart on the receiving
 *    side (a rename's full calculation, REQ-AD93; a workbook rename's run, REQ-AD134; the extents judged, REQ-AD183; a
 *    count set handed out as rows or columns, REQ-AD102; a style command's cells, REQ-AD78) are decided at the flush from
 *    what goes out;
 *  - REQ-AD237: rows or columns inserted and removed again within the author's tick go out, and the peer writes them as
 *    what they make of the sheet, nothing (REQ-AD191): the full calculation of a structure mutation follows there too.
 * Each shape: the author A (whose host runs Univer's commands), B (applies A's operations), a joiner C and a fresh
 * Univer of the model (the stable oracle) compared at rest after every step, in a workbook with no array formula and in
 * one with an array (where the run at rest covers the rest, REQ-AD122). A bare Univer given the same commands is logged.
 * Undo policy 'structure' (the production default).
 *  - R26A-A1 (lane A's a01): a reader of a text member written by the host without a change of its formula; from the
 *    oracle's state and from the stale state of c01;
 *  - R26A-A2 (lane A's a02): the reader moved onto a cell with the same formula, the mirror, the controls;
 *  - R26A-B1 (lane B's c01): a tick that nets out (no operation goes out), six shapes, MoveRange onto itself awaited;
 *  - R26A-B2 (lane B's e01): the same two peer operations, in one tick or two, roles swapped; the bare control;
 *  - R26A-F1 and F1b (lane F's e2-style and head-style): style commands on a stale reader, a group reader, a head and an
 *    `INDIRECT` reader of LIM-AD77's state;
 *  - R26A-D3 (lane D's d27): a row count cut that drops a group's cells; R26A-C1 (lane C): a command with no model effect on
 *    a read range (the E3 class, LIM-AD73: now agree);
 *  - the siblings of REQ-AD235 in two worlds where the present clients agree on what the engine itself left (LIM-AD77,
 *    10 LIM-238 (5): P26A-A5): a rename and back, a workbook rename and back, a count set and back, a style command;
 *  - LIM-AD80 (10 LIM-242; pinned): a style and its undo in one tick, Univer's own calculation of the undo on the author alone;
 *  - LIM-AD82 (10 LIM-243; pinned): a tick that hands nothing out, in LIM-AD77's state, where nothing reads the cells of the tick
 *    (a value written and cleared, a value cell written as it is, H12 moved and undone): REQ-AD234 completes Univer's own
 *    calculation of them, on the author alone, and the author's member is healed;
 *  - R26A-F7, R26A-F8 (lane F's UN and RN): a host command that renames a sheet to its own name and writes a cell in the
 *    same execution (`unchangedOut` took the write out on the author alone);
 *  - R26A-C3 (lane C's r26c02): a host sort that makes the formula plugin write one of a group's formula cells as a plain
 *    formula, in a workbook with an error-valued text member;
 *  - R26A-E2 (lane E's p22 and lane C's c02 seed 12152): a host row-count shrink in a workbook with a chain of text
 *    members read by INDIRECT, and after a peer's `cols.move`: after the flush A, B, a joiner and a fresh Univer agree
 *    (LIM-AD68; REQ-AD235 `countsOut`);
 *  - R26A-E3 (lane E's p25, seed 29886; a variant of P26A-QE1, seed 196): a peer clears one formula cell of a group in a
 *    workbook whose INDIRECT readers read a chain of text members; the group's other formula cell reads the value Tab1!D2
 *    (p25) or the text member D3 (first, last, middle of three; the group on the text members' sheet or on another), and
 *    the host does: A, B, a joiner and a fresh Univer agree, and again after an unrelated host write (REQ-AD234);
 *  - R26A-E5 (lane E's final record): its shrunk seeds that the round-26 code cured, replayed in its n01 world: R26A-E1's
 *    range commands that move no cell and its same-value write in a write of several cells, the QE3 seeds, and R26A-E4
 *    (lane C's c02 seed 11075, a merge over a peer's text member): A, B, a joiner and a fresh Univer agree (REQ-AD234);
 *  - a randomised check of the constraint: one sequence of peer operations and host steps, split into ticks at random
 *    points on three clients (seeds fixed).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { CommandType, ICommandService, RedoCommand, UndoCommand } from '@univerjs/core';
import { AddWorksheetMergeCommand, ClearSelectionContentCommand, ClearSelectionFormatCommand, DeleteRangeMoveLeftCommand, DeleteRangeMoveUpCommand, InsertRangeMoveDownCommand, InsertRangeMoveRightCommand, InsertRowCommand, MoveRangeCommand, MoveRowsCommand, RemoveColCommand, RemoveRowCommand, ReorderRangeCommand, SetRangeValuesCommand, SetStyleCommand, SetWorkbookNameCommand, SetWorksheetColumnCountCommand, SetWorksheetNameCommand, SetWorksheetRowCountCommand } from '@univerjs/sheets';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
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
type Cells = Record<number, Record<number, unknown>>;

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
    const ed = new UniverEditor(h, { undo: 'structure', rest: 8 });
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
const rowsAt = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: 13, rangeType: 1 });
const put = (h: Headless, sheet: string, r: number, c: number, cell: unknown) => ex(h, SetRangeValuesCommand.id, { subUnitId: sheet, range: rng(r, c), value: { [r]: { [c]: cell } } });
const sput = (h: Headless, sheet: string, r: number, c: number, cell: unknown) => sx(h, SetRangeValuesCommand.id, { subUnitId: sheet, range: rng(r, c), value: { [r]: { [c]: cell } } });
const shown = (h: Headless, sheet: string, r: number, c: number): unknown => (h.instances.getUnit<Workbook>('wb') as unknown as { getSheetBySheetId(id: string): { getCell(r: number, c: number): { v?: unknown } | null } | null } | null)?.getSheetBySheetId(sheet)?.getCell(r, c)?.v ?? null;
const num = (v: number) => ({ v, t: 2 });
const cellsOp = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;
function bookOf(sheets: Array<[string, string, Cells]>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const [id, name, cells] of sheets) {
        b.sheets.set(id, extractSheet({ name, rowCount: 24, columnCount: 14, cellData: cells } as never));
        b.order.push(id);
    }
    return b;
}

// ---- the worlds ----
const R = '=Tab1!D2+Tab2!A1';
/**
 * The text-member world (P26A-E2's `e2book`, the readers of lanes A, B, C, D and F together): Tab1 H1..H20 = 100..2000; D2 a
 * text member `{f:'B1', si:'g'}` of g, whose formula cell D15 `=H15*2` makes the engine compute it as 400 (the sheets plugin
 * drops it: D2 shows nothing, ASM-AD159); Tab2 A1 = 1, B1 `=A1*2`; Tab3 (4,2) and (5,2) `=Tab1!D2+Tab2!A1` (401), the group
 * reader (6,2) `{f: R, si:'h'}` with its member (7,2), (10,2) `=SUM(Tab1!D1:D10)` (400, lane C's reader of a read range);
 * and group k (lane D's shapes): Tab3 H8 a text member `{f:'B1', si:'k'}`, its formula cell Tab3 (11,2) `=H12*2+1`, which
 * the engine computes for H8 as `=M8*2+1` with M8 = 50 (101). With `array`, `=SEQUENCE(2)` on Tab2 J1.
 */
function tm(array: boolean): Book {
    const t1: Cells = {};
    for (let r = 0; r < 20; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
    t1[1]![3] = { f: 'B1', si: 'g' };
    t1[14]![3] = { f: '=H15*2', si: 'g' };
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    if (array) t2[0]![9] = { f: '=SEQUENCE(2)' };
    const t3: Cells = { 4: { 2: { f: R } }, 5: { 2: { f: R } }, 6: { 2: { f: R, si: 'h' } }, 7: { 2: { si: 'h' }, 7: { f: 'B1', si: 'k' }, 12: num(50) }, 10: { 2: { f: '=SUM(Tab1!D1:D10)' } }, 11: { 2: { f: '=H12*2+1', si: 'k' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
/** LIM-AD77's world (`adapters.r25.test.ts`, lane F's head-style): A3 = 5 leaves the text member D3 showing nothing on every client present (the oracle 300) until the next calculation of formulas. H1, which the head D1 reads, is bold. */
function w77(array: boolean): Book {
    const t1: Cells = { 0: { 3: { f: '=CHOOSE(IF(N($C$3)=5,1,2),H1,5)', si: 'g' }, 4: { f: '=INDIRECT("D3")' } } };
    for (let r = 0; r < 6; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
    t1[0]![7] = { v: 100, t: 2, s: { bl: 1 } };
    t1[2]![0] = num(1);
    t1[2]![2] = { f: '=A3' };
    t1[2]![3] = { f: 'B1', si: 'g' };
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    if (array) t2[14] = { 8: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2]]);
}
/** P26A-A5's world (10 LIM-238 (5)): group g's head rewritten to `=OFFSET(H1,G1,0)` leaves group h's primary D2 showing 500 on every client present (the oracle 300); an incremental calculation does not change it, a full one does. H1 is bold. */
function wA5(array: boolean): Book {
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
        if (id === 's2' && array) d[14] = { 9: { f: '=SEQUENCE(2)' } };
        sheets.push([id, name, d]);
    }
    return bookOf(sheets);
}
const WORLDS: Array<[string, boolean]> = [['no array', false], ['array', true]];

// ---- the table of host steps ----
type Step = [string, (h: Headless) => unknown];
const bold = (sheet: string, r: number, c: number): Step[1] => (h) => ex(h, SetStyleCommand.id, { subUnitId: sheet, range: rng(r, c), style: { type: 'bl', value: 1 } });
const background = (sheet: string, r: number, c: number): Step[1] => (h) => ex(h, SetStyleCommand.id, { subUnitId: sheet, range: rng(r, c), style: { type: 'bg', value: { rgb: '#ff0000' } } });
const move = (fr: number, tr: number, n = 1): Step[1] => (h) => ex(h, MoveRangeCommand.id, { subUnitId: 's3', fromSubUnitId: 's3', toSubUnitId: 's3', fromRange: rng(fr, 2, fr + n - 1, 2), toRange: rng(tr, 2, tr + n - 1, 2) });
const undo: Step = ['undo', (h) => ex(h, UndoCommand.id)];
const redo: Step = ['redo', (h) => ex(h, RedoCommand.id)];
/** a peer's write of the reader's other input: Tab2!A1 = 5 (c01's stale state on r26: present 5, the oracle 405) */
const STALE = cellsOp('s2', { 0: { 0: num(5) } });

interface Case {
    name: string;
    starts: Array<'oracle' | 'stale'>;
    steps: Step[];
    /** a peer's operations before the steps */
    peer?: Op[];
    /** the cell logged */
    at: [string, number, number];
}
const TM_CASES: Case[] = [
    // R26A-A1
    { name: 'R26A-A1: a raw SetRangeValuesCommand {s} on the reader', starts: ['oracle', 'stale'], at: ['s3', 4, 2], steps: [['write', (h) => put(h, 's3', 4, 2, { s: { bl: 1 } })]] },
    { name: 'R26A-A1: a raw SetRangeValuesCommand {f: the same, s} on the reader', starts: ['oracle', 'stale'], at: ['s3', 4, 2], steps: [['write', (h) => put(h, 's3', 4, 2, { f: R, s: { bl: 1 } })]] },
    { name: 'R26A-A1: SetStyleCommand bold on the reader, its undo, its redo', starts: ['oracle', 'stale'], at: ['s3', 4, 2], steps: [['bold', bold('s3', 4, 2)], undo, redo] },
    { name: "R26A-A1 (lane A's a04): SetStyleCommand bold on the reader, then ClearSelectionFormatCommand", starts: ['oracle', 'stale'], at: ['s3', 4, 2], steps: [['bold', bold('s3', 4, 2)], ['clear format', (h) => ex(h, ClearSelectionFormatCommand.id, { subUnitId: 's3', ranges: [rng(4, 2)] })]] },
    { name: 'R26A-A1 control (AD25-N4, the E3 class): the reader written again unchanged (no operation)', starts: ['oracle', 'stale'], at: ['s3', 4, 2], steps: [['write', (h) => put(h, 's3', 4, 2, { f: R })]] },
    { name: 'R26A-A1 control: a peer writes a style on the reader', starts: ['oracle', 'stale'], at: ['s3', 4, 2], peer: [{ t: 'cells.set', sheet: 's3', cells: { 4: { 2: { s: { bl: 1 } } } } } as unknown as Op], steps: [] },
    // R26A-A2
    { name: 'R26A-A2: the reader moved onto (5,2), which holds the same formula; undo; redo', starts: ['stale', 'oracle'], at: ['s3', 5, 2], steps: [['move', move(4, 5)], undo, redo] },
    { name: 'R26A-A2 control: the reader moved to an empty cell (15,2); undo; redo', starts: ['stale'], at: ['s3', 15, 2], steps: [['move', move(4, 15)], undo, redo] },
    { name: 'R26A-A2 control: the block (4,2):(5,2) moved down one row; undo; redo', starts: ['stale'], at: ['s3', 6, 2], steps: [['move', move(4, 5, 2)], undo, redo] },
    // R26A-B1 (c01): one synchronous stretch, nothing goes out
    { name: 'R26A-B1: a formula reading D2 written into an empty cell, then cleared (one tick)', starts: ['stale'], at: ['s3', 4, 2], steps: [['batch', (h) => { sput(h, 's3', 9, 2, { f: '=Tab1!D2*2' }); sput(h, 's3', 9, 2, { f: null, v: null }); }]] },
    { name: 'R26A-B1: a formula reading D2 written, then undone (one tick)', starts: ['stale'], at: ['s3', 4, 2], steps: [['batch', (h) => { sput(h, 's3', 9, 2, { f: '=Tab1!D2*2' }); sx(h, UndoCommand.id); }]] },
    { name: 'R26A-B1: Tab1 renamed to Zed and back (one tick)', starts: ['stale'], at: ['s3', 4, 2], steps: [['batch', (h) => { sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Zed' }); sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Tab1' }); }]] },
    { name: 'R26A-B1: Tab1 renamed to Zed, then undone (one tick)', starts: ['stale'], at: ['s3', 4, 2], steps: [['batch', (h) => { sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Zed' }); sx(h, UndoCommand.id); }]] },
    { name: 'R26A-B1: one command writes the formula beyond the row count (row 40 of 24)', starts: ['stale'], at: ['s3', 4, 2], steps: [['write', (h) => sput(h, 's3', 40, 2, { f: '=Tab1!D2*2' })]] },
    { name: 'R26A-B1: one command writes the formula beyond the column count (column 30 of 14)', starts: ['stale'], at: ['s3', 4, 2], steps: [['write', (h) => sput(h, 's3', 9, 30, { f: '=Tab1!D2*2' })]] },
    { name: 'R26A-B1: MoveRange of the reader onto itself (awaited)', starts: ['stale'], at: ['s3', 4, 2], steps: [['move', move(4, 4)]] },
    { name: 'R26A-B1 control: the formula written and kept', starts: ['stale'], at: ['s3', 9, 2], steps: [['write', (h) => put(h, 's3', 9, 2, { f: '=Tab1!D2*2' })]] },
    { name: 'R26A-B1 control: a value written into an empty cell and cleared (one tick)', starts: ['stale'], at: ['s3', 4, 2], steps: [['batch', (h) => { sput(h, 's3', 9, 2, { v: 7, t: 2 }); sput(h, 's3', 9, 2, { v: null }); }]] },
    // R26A-F1
    { name: 'R26A-F1: SetStyleCommand background on the reader', starts: ['stale'], at: ['s3', 4, 2], steps: [['background', background('s3', 4, 2)]] },
    { name: 'R26A-F1: SetStyleCommand bold on the group reader (6,2)', starts: ['stale'], at: ['s3', 6, 2], steps: [['bold', bold('s3', 6, 2)]] },
    { name: 'R26A-F1: SetStyleCommand background on the group reader (6,2)', starts: ['stale'], at: ['s3', 6, 2], steps: [['background', background('s3', 6, 2)]] },
    { name: 'R26A-F1: a raw SetRangeValuesCommand {s} on the group reader (6,2)', starts: ['stale'], at: ['s3', 6, 2], steps: [['write', (h) => put(h, 's3', 6, 2, { s: { bl: 1 } })]] },
    // REQ-AD234's ranges: a column's span from its first text member to its last (`textMembersOf`)
    { name: 'REQ-AD234: a peer writes a second text member D4 of g; the host writes Tab1!D1, which the SUM reader reads with both members', starts: ['oracle'], at: ['s3', 10, 2], peer: [cellsOp('s1', { 3: { 3: { f: 'B1', si: 'g' } } })], steps: [['write D1', (h) => put(h, 's1', 0, 3, num(5))]] },
    // R26A-D3 (lane D's d27): a peer writes a new head of k reading k's text member; the host cuts Tab3 to 5 rows (k's formula cell beyond: REQ-AD61's drop)
    { name: "R26A-D3: a peer writes k's head `=Tab3!H8+1` at Tab3 (3,3); the host cuts Tab3 to 5 rows; undo", starts: ['oracle', 'stale'], at: ['s3', 3, 3], peer: [cellsOp('s3', { 3: { 3: { f: '=Tab3!H8+1', si: 'k' } } })], steps: [['cut', (h) => ex(h, SetWorksheetRowCountCommand.id, { subUnitId: 's3', rowCount: 5 })], undo] },
    { name: 'R26A-D3: a peer writes a reader `=Tab3!H8+1` (no group) at Tab3 (3,3); the host cuts Tab3 to 8 rows; undo', starts: ['oracle'], at: ['s3', 3, 3], peer: [cellsOp('s3', { 3: { 3: { f: '=Tab3!H8+1' } } })], steps: [['cut', (h) => ex(h, SetWorksheetRowCountCommand.id, { subUnitId: 's3', rowCount: 8 })], undo] },
    { name: 'R26A-D3 control: the host cuts Tab3 to 5 rows (no new head); undo', starts: ['oracle'], at: ['s3', 4, 2], steps: [['cut', (h) => ex(h, SetWorksheetRowCountCommand.id, { subUnitId: 's3', rowCount: 5 })], undo] },
    // R26A-C1 and lane D's d31, d32 (the E3 class: no operation, or none that names the reader; only the author's engine computes): now every client computes as a fresh Univer
    { name: 'R26A-C1: a "Delete" on the empty cell Tab1!D5 of the read range (no operation)', starts: ['oracle', 'stale'], at: ['s3', 10, 2], steps: [['delete', (h) => ex(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(4, 3)] })]] },
    { name: 'R26A-C1: SetRangeValues of null on the empty cell Tab1!D7 of the read range', starts: ['oracle'], at: ['s3', 10, 2], steps: [['write', (h) => put(h, 's1', 6, 3, { v: null })]] },
    { name: 'R26A-C1: MoveRange of the empty cell Tab1!D6 to Tab1!M20', starts: ['oracle'], at: ['s3', 10, 2], steps: [['move', (h) => ex(h, MoveRangeCommand.id, { subUnitId: 's1', fromSubUnitId: 's1', toSubUnitId: 's1', fromRange: rng(5, 3), toRange: rng(19, 12) })]] },
    { name: "lane D's d31: a reader `=Tab3!H8+1` written at Tab3 (8,3), then ReorderRange of Tab3 rows 3 and 11 (k's formula cell)", starts: ['oracle'], at: ['s3', 8, 3], steps: [['write', (h) => put(h, 's3', 8, 3, { f: '=Tab3!H8+1' })], ['reorder', (h) => ex(h, ReorderRangeCommand.id, { subUnitId: 's3', range: rng(3, 2, 11, 3), order: { 3: 11, 11: 3 } })]] },
    { name: "lane D's d32: a reader `=Tab3!H8+1` written at Tab1 (9,11), an empty cell moved from Tab3 (3,2) to Tab2 (3,2), DeleteRangeMoveLeft at Tab2 (12,2)", starts: ['oracle'], at: ['s1', 9, 11], steps: [['write', (h) => put(h, 's1', 9, 11, { f: '=Tab3!H8+1' })], ['move', (h) => ex(h, MoveRangeCommand.id, { subUnitId: 's3', fromSubUnitId: 's3', toSubUnitId: 's2', fromRange: rng(3, 2), toRange: rng(3, 2) })], ['delete left', (h) => ex(h, DeleteRangeMoveLeftCommand.id, { subUnitId: 's2', range: rng(12, 2) })]] },
];

describe('R26A-A1, R26A-A2, R26A-B1, R26A-F1, R26A-D3, R26A-C1 (REQ-AD234, REQ-AD235): the author, a peer, a joiner and a fresh Univer agree at rest after every step', () => {
    for (const [wname, array] of WORLDS) {
        for (const c of TM_CASES) {
            for (const start of c.starts) {
                it(`${c.name} [from the ${start} state; ${wname}]`, async () => {
                    const A = joiner(tm(array), 'A');
                    const B = joiner(tm(array), 'B');
                    const b = bare(tm(array));
                    await rest(A.h, B.h, b);
                    expect(await check(A, B)).toEqual([]);
                    const peerOps = [...(start === 'stale' ? [STALE] : []), ...(c.peer ?? [])];
                    if (peerOps.length) {
                        pass(A, B);
                        for (const s of [A, B]) s.ed.apply(structuredClone(peerOps));
                        for (const op of peerOps) {
                            const cells = (op as { cells: Record<string, Record<string, { c?: unknown; s?: unknown }>> }).cells;
                            for (const [r, row] of Object.entries(cells)) for (const [col, x] of Object.entries(row)) await put(b, (op as { sheet: string }).sheet, Number(r), Number(col), x.c ?? (x.s ? { s: x.s } : { v: null }));
                        }
                        await settle(A, B);
                        await rest(b);
                        expect((await check(A, B)).filter(present), 'the peer operations: present clients alike').toEqual([]);
                    }
                    const [sheet, r, col] = c.at;
                    const log: string[] = [`start A ${String(shown(A.h, sheet, r, col))} B ${String(shown(B.h, sheet, r, col))} bare ${String(shown(b, sheet, r, col))}`];
                    let first = '';
                    for (const [step, go] of c.steps) {
                        await go(A.h);
                        try {
                            await go(b);
                        } catch {
                            // the bare Univer is logged only
                        }
                        await rest(b);
                        const diffs = await check(A, B);
                        log.push(`${step}: A ${String(shown(A.h, sheet, r, col))} B ${String(shown(B.h, sheet, r, col))} bare ${String(shown(b, sheet, r, col))}`);
                        if (diffs.length && !first) first = `${step}: ${diffs.join(' ; ')}`;
                    }
                    console.log(`R26 ${c.name} [${start}; ${wname}] | ${log.join(' | ')} | ${first || 'agree'}`);
                    expect(first).toBe('');
                }, 300_000);
            }
        }
    }
});

// ---- REQ-AD235's siblings, in the worlds where the engine itself leaves the present clients stale alike ----
interface Sib {
    name: string;
    step: (h: Headless) => unknown;
}
const SIBS: Sib[] = [
    { name: 'Tab1 renamed to Zed and back in one tick (REQ-AD93: no full calculation on the author alone)', step: (h) => { sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Zed' }); sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Tab1' }); } },
    { name: 'Tab1 renamed to Zed and undone in one tick (REQ-AD93)', step: (h) => { sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Zed' }); sx(h, UndoCommand.id); } },
    { name: 'Tab1 renamed to the name it has (P26A-E2, REQ-AD93)', step: (h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Tab1' }) },
    { name: 'the workbook renamed and back in one tick (REQ-AD134: no run on the author alone)', step: (h) => { sx(h, SetWorkbookNameCommand.id, { name: 'Zed' }); sx(h, SetWorkbookNameCommand.id, { name: 'Book' }); } },
    { name: "Tab2's row count set to 20 and back in one tick (REQ-AD183, ASM-AD176, ASM-AD179: Univer's own calculation computes the readers the reference context names)", step: (h) => { sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 20 }); sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 24 }); } },
    { name: "SetStyleCommand bold on D2 (P26A-A5's head of h; an empty cell in LIM-AD77's world) (REQ-AD235, REQ-AD78, R26A-F1b)", step: bold('s1', 1, 3) },
    { name: 'SetStyleCommand bold on the text member D3 (R26A-F1b)', step: bold('s1', 2, 3) },
    { name: 'SetStyleCommand bold on H1, which is bold already (no operation: REQ-AD235 tells nothing; REQ-AD78 told it on the author alone)', step: bold('s1', 0, 7) },
    { name: 'SetStyleCommand bold on the head D1 (R26A-F1b)', step: bold('s1', 0, 3) },
    { name: "SetStyleCommand bold on the INDIRECT readers E1:F1 (LIM-AD77's E1, P26A-A5's F1; R26A-F1b)", step: (h) => ex(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(0, 4, 0, 5), style: { type: 'bl', value: 1 } }) },
    { name: 'SetStyleCommand bold on a value cell H6 (R26A-F1b)', step: bold('s1', 5, 7) },
    { name: 'control: a raw SetRangeValuesCommand {s} on D2', step: (h) => put(h, 's1', 1, 3, { s: { bl: 1 } }) },
    { name: 'control: Tab2 renamed and kept (REQ-AD93 at the flush)', step: (h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's2', name: 'Other' }) },
    { name: 'control: the workbook renamed and kept (REQ-AD134 at the flush)', step: (h) => sx(h, SetWorkbookNameCommand.id, { name: 'Zed' }) },
    { name: "control: Tab2's row count cut to 20 (handed out as rows removed: REQ-AD102 at the flush)", step: (h) => sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 20 }) },
    { name: "control: Tab2's row count grown to 30 (rows inserted: REQ-AD102 at the flush)", step: (h) => sx(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 30 }) },
    // the sibling audit's s05: rows inserted and taken back within the tick go out as `rows.insert` and `rows.remove`, which
    // the peer writes as what they make of the sheet, nothing (REQ-AD191): the full calculation of a structure mutation then
    // follows on the peer as on the author (REQ-AD237)
    { name: 'a row inserted at 21 and undone in one tick (REQ-AD237: the run comes to nothing on the peer)', step: async (h) => { await ex(h, InsertRowCommand.id, { subUnitId: 's1', range: rowsAt(20), direction: 0, cellValue: {} }); sx(h, UndoCommand.id); } },
    { name: 'a row inserted at 21 and removed in one tick (REQ-AD237)', step: async (h) => { await ex(h, InsertRowCommand.id, { subUnitId: 's1', range: rowsAt(20), direction: 0, cellValue: {} }); await ex(h, RemoveRowCommand.id, { subUnitId: 's1', range: rowsAt(20) }); } },
    { name: "a row inserted at 2 and undone in one tick (REQ-AD237: the groups' rows move and back)", step: async (h) => { await ex(h, InsertRowCommand.id, { subUnitId: 's1', range: rowsAt(1), direction: 0, cellValue: {} }); sx(h, UndoCommand.id); } },
    { name: 'row 20 moved to 23 and undone in one tick (MoveRows)', step: async (h) => { await ex(h, MoveRowsCommand.id, { subUnitId: 's1', fromRange: rowsAt(19), toRange: rowsAt(22) }); sx(h, UndoCommand.id); } },
    { name: 'control: a row inserted at 21 and kept (REQ-AD102)', step: (h) => ex(h, InsertRowCommand.id, { subUnitId: 's1', range: rowsAt(20), direction: 0, cellValue: {} }) },
];
const STALE_WORLDS: Array<[string, (array: boolean) => Book, (h: Headless) => Promise<unknown>, [string, number, number]]> = [
    ['LIM-AD77 (A3 = 5)', w77, (h) => put(h, 's1', 2, 0, num(5)), ['s1', 2, 3]],
    ['P26A-A5 (10 LIM-238 (5): the OFFSET head)', wA5, (h) => put(h, 's1', 0, 3, { f: '=OFFSET(H1,G1,0)', si: 'g' }), ['s1', 1, 3]],
];
describe('REQ-AD235: the author compensates for what goes out, not for its own mutations (in worlds the engine leaves stale alike: present clients agree)', () => {
    for (const [wname, world, stale, at] of STALE_WORLDS) {
        for (const [aname, array] of WORLDS) {
            for (const s of SIBS) {
                it(`${s.name} [${wname}; ${aname}]`, async () => {
                    const A = joiner(world(array), 'A');
                    const B = joiner(world(array), 'B');
                    await rest(A.h, B.h);
                    await stale(A.h);
                    await settle(A, B);
                    expect((await check(A, B)).filter(present), 'the stale state: present clients alike').toEqual([]);
                    const [sheet, r, c] = at;
                    const before = `A ${String(shown(A.h, sheet, r, c))} B ${String(shown(B.h, sheet, r, c))}`;
                    await s.step(A.h);
                    const out = pass(A, B);
                    await rest(A.h, B.h);
                    await turn();
                    const diffs = await check(A, B);
                    console.log(`R26 sibling ${s.name} [${wname}; ${aname}] | before ${before} | ops ${out.map((o) => o.t).join(',') || '-'} | after A ${String(shown(A.h, sheet, r, c))} B ${String(shown(B.h, sheet, r, c))} | ${diffs.join(' ; ') || 'agree'}`);
                    // round 27 (R27A-A1): Univer's own calculation of the count set and back, on the author alone, was completed
                    // with the text members too, and in LIM-AD77's state without an array healed the author alone (LIM-AD82
                    // widened). Round 28 (R28A-A1, REQ-AD239 as corrected, REQ-AD240): the engine selects no formula in that
                    // calculation (the sheet's size is the one of its last calculation), so the completion adds none: the
                    // author shows what the peer and the bare author show (pinned in `adapters.r27.test.ts` "LIM-AD82")
                    if (s.name.startsWith("Tab2's row count set to 20 and back") && wname.startsWith('LIM-AD77') && !array) {
                        expect(out).toEqual([]);
                        expect([shown(A.h, sheet, r, c), shown(B.h, sheet, r, c)]).toEqual([null, null]);
                    }
                    expect(diffs.filter(present)).toEqual([]);
                }, 300_000);
            }
        }
    }
    // a count set handed out as rows or columns (`countsOut`): in the two worlds above Univer's own calculation after the
    // count set computes their OFFSET and INDIRECT formulas anew (the reference context changed, ASM-AD176), which heals
    // the author without `countsOut`. Here the stale state of LIM-AD71 (10 LIM-238 (1): `=SUM(Tab1!B12:$C$4)` and its
    // member 13 rows below, B12 written: the present clients 81, the oracle 205), and Tab3's count set: nothing but
    // `countsOut` brings the author the full calculation the peer has when it applies the rows (REQ-AD102). Round 27
    // (R27A-C4, lane C's mc3 and x01): the column count too (14 columns: cut to 10, grown to 20)
    for (const [axis, cname, rows] of [['row', 'cut to 30', 30], ['row', 'grown to 50', 50], ['column', 'cut to 10', 10], ['column', 'grown to 20', 20]] as const) {
        it(`REQ-AD235 countsOut: Tab3's ${axis} count ${cname} in LIM-AD71's stale state (no array)`, async () => {
            const world = () => c3BookRows(40, { s2: { 0: { 7: { f: '=SUM(Tab1!B12:$C$4)', si: 'g3' } }, 13: { 7: { si: 'g3' } } } });
            const A = joiner(world(), 'A');
            const B = joiner(world(), 'B');
            await rest(A.h, B.h);
            await put(A.h, 's1', 11, 1, num(124));
            await settle(A, B);
            const stale = (await check(A, B)).filter(present);
            const before = `A ${String(shown(A.h, 's2', 13, 7))} B ${String(shown(B.h, 's2', 13, 7))}`;
            if (axis === 'row') sx(A.h, SetWorksheetRowCountCommand.id, { subUnitId: 's3', rowCount: rows });
            else sx(A.h, SetWorksheetColumnCountCommand.id, { subUnitId: 's3', columnCount: rows });
            const out = pass(A, B);
            await rest(A.h, B.h);
            await turn();
            const diffs = await check(A, B);
            console.log(`R26 countsOut ${axis} ${cname} | before ${before} (present ${stale.length ? 'DIFF' : 'alike'}) | ops ${out.map((o) => o.t).join(',') || '-'} | after A ${String(shown(A.h, 's2', 13, 7))} B ${String(shown(B.h, 's2', 13, 7))} | ${diffs.join(' ; ') || 'agree'}`);
            expect(stale).toEqual([]);
            expect(out.map((o) => o.t)).toEqual([axis === 'row' ? (rows < 40 ? 'rows.remove' : 'rows.insert') : rows < 14 ? 'cols.remove' : 'cols.insert']);
            expect(diffs.filter(present)).toEqual([]);
        }, 300_000);
    }
    for (const [wname, world, stale, at] of STALE_WORLDS) {
        it(`LIM-AD80 (pinned): a style and its undo in one tick on the cell checked (no operation goes out): Univer's own calculation of the undo runs on the author alone, as two bare Univers show [${wname}]`, async () => {
            const A = joiner(world(false), 'A');
            const B = joiner(world(false), 'B');
            const a = bare(world(false));
            const b = bare(world(false));
            await rest(A.h, B.h, a, b);
            for (const h of [A.h, a, b]) await stale(h);
            await settle(A, B);
            await rest(a, b);
            const [sheet, r, c] = at;
            const step = async (h: Headless) => {
                const p = ex(h, SetStyleCommand.id, { subUnitId: sheet, range: rng(r, c), style: { type: 'bl', value: 1 } });
                sx(h, UndoCommand.id);
                await p;
            };
            await step(A.h);
            await step(a);
            const out = pass(A, B);
            await rest(A.h, B.h, a, b);
            await settle(A, B);
            await rest(a, b);
            const got = [shown(A.h, sheet, r, c), shown(B.h, sheet, r, c)];
            const bareGot = [shown(a, sheet, r, c), shown(b, sheet, r, c)];
            console.log(`R26 LIM-AD80 style+undo [${wname}]: ops ${out.length} | A ${String(got[0])} B ${String(got[1])} | bare A ${String(bareGot[0])} bare B ${String(bareGot[1])}`);
            expect(out).toEqual([]);
            expect(got).toEqual(bareGot);
        }, 300_000);
    }
    // A tick that hands nothing out: Univer's own calculation of its cells runs on the author alone (ASM-AD176), and
    // REQ-AD234 completes it as every calculation that computes cells. Where a cell of the tick is a text member's group cell
    // or is read, a bare author heals too (LIM-AD80). Where nothing reads the tick's cells, in LIM-AD77's state, only the
    // completion computes the member, on the author alone: pinned (LIM-AD82; s04's control, s05's MoveRange and its undo,
    // which hands nothing out: without the completion, mutant A960, the author is not healed either). Not completing such a
    // calculation (the fix's REQ-AD236 prototype) broke AD25-N4's reader written again unchanged from a state every client
    // and the oracle shared (`adapters.r25b.test.ts` "P26A-E2" stale item: A 5, B 405), so it is not taken.
    // Round 27 (R27A-E1, REQ-AD239): a completed calculation in which the engine selects no formula for the calculation's own
    // cells computes nothing (the engine's own selection decides, not the cells' owner: P26A-E2's reader is selected, so its
    // calculation is completed as before). The pinned items here (nothing reads the tick's cells) now compute nothing on the
    // author, as on the bare author: the author is not healed alone any more, LIM-AD77's state stays alike.
    const QUIET: Array<[string, (h: Headless) => unknown, boolean]> = [
        ["H12 moved to L20 and undone in one tick (MoveRange; the sibling audit's s05): Univer's own calculation of the move and its undo", async (h) => { await ex(h, MoveRangeCommand.id, { subUnitId: 's1', fromSubUnitId: 's1', toSubUnitId: 's1', fromRange: rng(11, 7), toRange: rng(19, 11) }); sx(h, UndoCommand.id); }, true],
        ['a value into the empty cell J10 and cleared in one tick (s04 control)', (h) => { sput(h, 's1', 9, 9, num(7)); sput(h, 's1', 9, 9, { v: null, t: null }); }, true],
        ['a formula `=1+1` into J10 and cleared in one tick', (h) => { sput(h, 's1', 9, 9, { f: '=1+1' }); sput(h, 's1', 9, 9, { v: null, t: null, f: null }); }, true],
        ['the value cell H2 written as it is', (h) => sput(h, 's1', 1, 7, num(200)), true],
        ["the text member D3 `{f:'B1', si:g}` written as a value and back in one tick (the tells name the group's members; LIM-AD80 where a bare author heals as well)", (h) => { sput(h, 's1', 2, 3, num(9)); sput(h, 's1', 2, 3, { v: null, t: null, f: 'B1', si: 'g' }); }, false],
    ];
    for (const [wname, world, stale, at] of STALE_WORLDS) {
        for (const [qname, step, unread] of QUIET) {
            const pinned = unread && wname.startsWith('LIM-AD77');
            it(`${pinned ? 'LIM-AD82 (cured in round 27, R27A-E1): the author shows what the bare author shows, the member not healed' : 'LIM-AD80: the author shows what a bare author shows, the peer what a bare peer shows'}: ${qname} [${wname}]`, async () => {
                const A = joiner(world(false), 'A');
                const B = joiner(world(false), 'B');
                const a = bare(world(false));
                const b = bare(world(false));
                await rest(A.h, B.h, a, b);
                for (const h of [A.h, a, b]) await stale(h);
                await settle(A, B);
                await rest(a, b);
                const [sheet, r, c] = at;
                await step(A.h);
                await step(a);
                const out = pass(A, B);
                await rest(A.h, B.h, a, b);
                await settle(A, B);
                await rest(a, b);
                const got = [shown(A.h, sheet, r, c), shown(B.h, sheet, r, c)];
                const bareGot = [shown(a, sheet, r, c), shown(b, sheet, r, c)];
                console.log(`R26 quiet tick ${qname} [${wname}]: ops ${out.length} | A ${String(got[0])} B ${String(got[1])} | bare A ${String(bareGot[0])} bare B ${String(bareGot[1])}`);
                expect(out).toEqual([]);
                if (pinned) {
                    // round 27, R27A-E1 (REQ-AD239): the author's calculation of cells nothing reads computes nothing, as the
                    // bare author's: the author is no longer healed alone (it was [300, null]); LIM-AD82's part here goes
                    expect(got).toEqual([null, null]);
                    expect(bareGot).toEqual([null, null]);
                } else expect(got).toEqual(bareGot);
            }, 300_000);
        }
    }
});

// ---- R26A-F1 (lane F's style sweep, compact): a style command on every kind of cell, in the text-member world and in LIM-AD77's state ----
const SWEEP: Array<[string, (array: boolean) => Book, ((h: Headless) => Promise<unknown>) | null, Array<[string, string, number, number, number?, number?]>]> = [
    ['the text-member world (after Tab2!A1 = 5)', tm, (h) => put(h, 's2', 0, 0, num(5)), [['the text member D2', 's1', 1, 3], ["g's formula cell D15", 's1', 14, 3], ['H15, read by it', 's1', 14, 7], ['the input Tab2!A1', 's2', 0, 0], ['Tab2!B1 (a formula)', 's2', 0, 1], ['the reader Tab3 (4,2)', 's3', 4, 2], ["the group reader's head (6,2)", 's3', 6, 2], ['all of Tab1', 's1', 0, 0, 19, 13], ['all of Tab3', 's3', 0, 0, 23, 13]]],
    ["LIM-AD77's state (A3 = 5)", w77, (h) => put(h, 's1', 2, 0, num(5)), [['the head D1', 's1', 0, 3], ['the INDIRECT reader E1', 's1', 0, 4], ['the member D3', 's1', 2, 3], ['C3 `=A3`', 's1', 2, 2], ['the input A3', 's1', 2, 0], ['the value H2', 's1', 1, 7], ['Tab2!A1 (another sheet)', 's2', 0, 0], ['Tab2!B1', 's2', 0, 1], ['all of Tab1', 's1', 0, 0, 23, 13], ['all of Tab2', 's2', 0, 0, 23, 13]]],
];
describe("R26A-F1 (REQ-AD235, ASM-AD176; lane F's style sweep): a style command, and one cleared again, on every kind of cell: the present clients compute alike", () => {
    for (const [wname, world, stale, targets] of SWEEP) {
        for (const [tname, sheet, r0, c0, r1, c1] of targets) {
            for (const how of ['bold', 'bold, then ClearSelectionFormatCommand'] as const) {
                it(`${wname}: ${how} on ${tname}`, async () => {
                    const A = joiner(world(false), 'A');
                    const B = joiner(world(false), 'B');
                    await rest(A.h, B.h);
                    if (stale) await stale(A.h);
                    await settle(A, B);
                    expect((await check(A, B)).filter(present), 'before: present clients alike').toEqual([]);
                    const range = rng(r0, c0, r1 ?? r0, c1 ?? c0);
                    await ex(A.h, SetStyleCommand.id, { subUnitId: sheet, range, style: { type: 'bl', value: 1 } });
                    const first = (await check(A, B)).filter(present);
                    let second: string[] = [];
                    if (how !== 'bold') {
                        await ex(A.h, ClearSelectionFormatCommand.id, { subUnitId: sheet, ranges: [range] });
                        second = (await check(A, B)).filter(present);
                    }
                    console.log(`R26 sweep ${wname} | ${how} | ${tname} | ${[...first, ...second].join(' ; ') || 'present alike'}`);
                    expect([...first, ...second]).toEqual([]);
                }, 300_000);
            }
        }
    }
});

// ---- REQ-AD235: a calculation that starts before the flush with a name the model does not hold ----
/**
 * The flush comes after the engine's debounce (ASM-AD175) when the host's `schedule` is later, or when a report still to
 * come holds the operations back (REQ-AD83): a calculation then starts with the names Univer holds, which the model does
 * not hold yet. A formula written meanwhile that names the sheet's or the workbook's name of before is computed as `#REF!`,
 * and the engine gets no work when the name comes back (ASM-AD39, ASM-AD86): the author kept it, where a client that
 * applies the formula computes it by the name the model holds. The flush calculates in full, or makes a run due.
 */
describe('REQ-AD235: a calculation that starts before the flush with a sheet name or a workbook name the model does not hold (ASM-AD177)', () => {
    const CASES: Array<[string, (h: Headless) => unknown, (h: Headless) => unknown, unknown]> = [
        ['Tab1 renamed to Zed; `=Tab1!H1` written and computed; Tab1 named back', (h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Zed' }), (h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Tab1' }), { f: '=Tab1!H1' }],
        ['the workbook renamed to Zed; `=[Book]Tab1!H1` written and computed; named back', (h) => sx(h, SetWorkbookNameCommand.id, { name: 'Zed' }), (h) => sx(h, SetWorkbookNameCommand.id, { name: 'Book' }), { f: '=[Book]Tab1!H1' }],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [name, away, back, cell] of CASES) {
            for (const comeBack of [true, false]) {
                it(`${name}${comeBack ? '' : ' (control: not named back)'} [${wname}]`, async () => {
                    const A = joiner(tm(array), 'A');
                    const B = joiner(tm(array), 'B');
                    await rest(A.h, B.h);
                    await away(A.h);
                    await put(A.h, 's2', 5, 5, cell);
                    await rest(A.h);
                    await turn();
                    const during = shown(A.h, 's2', 5, 5);
                    if (comeBack) await back(A.h);
                    const out = pass(A, B);
                    await rest(A.h, B.h);
                    const diffs = await check(A, B);
                    console.log(`R26 strayed ${name} [${comeBack ? 'back' : 'kept'}; ${wname}] | during A ${String(during)} | ops ${out.map((o) => o.t).join(',')} | after A ${String(shown(A.h, 's2', 5, 5))} B ${String(shown(B.h, 's2', 5, 5))} | ${diffs.join(' ; ') || 'agree'}`);
                    expect(diffs).toEqual([]);
                }, 300_000);
            }
        }
    }
    // round 28 (lane F's PN1, R28A-F4; the killer of its m14): a FULL calculation the host asks for before the flush (the
    // shape of REQ-AD93's author-side calculation) starts with the sheet name the model does not hold yet, while formulas
    // read the sheet by a name in a text (`INDIRECT("Tab2!A1")`); the sheet is named back and the tick flushed. A stray
    // name is noted for every calculation, a full one too (`atCalculation`); else the author keeps the results of the
    // other name (lane F: A `[null, 2]`, B `[1, 2]`)
    // and the workbook's twin (R28A-F4's m15). A reader `[Book]Tab2!A1` in the workbook is rewritten by the workbook's rename
    // itself (Univer's reference update names it `[Other]…`, and writes every formula cell of a group as a cell of its own:
    // rows 16-18 go out as a `cells.set`), and a full calculation with a workbook name no unit has keeps the value of a
    // reader that holds its formula and a value (the engine's own rule for a unit it cannot resolve, engine-formula 1.6.3
    // 10661-10667): rows 16-18 and (16, 3) show what they showed. A reader written after the rename holds no value yet: the
    // host's write and its full calculation fall into one calculation (Univer merges the dirty data of one debounce, and a
    // forced one is full, 45244), which computes the new readers with the name the model does not hold (`#REF!`). Named
    // back and flushed, only a full calculation at the flush gives the author what the peer and the oracle compute
    const BOOK_GROUP = { 16: { 2: { f: '=INDIRECT("[Book]Tab2!A1")', si: 'gb' }, 3: { f: '=INDIRECT("[Book]Tab2!B5")' } }, 17: { 2: { si: 'gb' } }, 18: { 2: { si: 'gb' } } };
    const pn1Plain = () => bookOf([['s1', 'Tab1', { 13: { 2: { f: '=INDIRECT("Tab2!A1")' }, 3: { f: '=INDIRECT("Tab2!A1")+Tab2!A1' } }, ...BOOK_GROUP }], ['s2', 'Tab2', { 0: { 0: num(1) }, 1: { 0: num(2) }, 2: { 0: num(3) } }]]);
    const pn1Tm = () => {
        const b = tm(false);
        applyOp(b, cellsOp('s3', { 13: { 2: { f: '=INDIRECT("Tab2!A1")' }, 3: { f: '=INDIRECT("Tab2!A1")+Tab2!A1' } }, ...BOOK_GROUP }));
        return b;
    };
    for (const [wname, mk, sheet] of [['plain', pn1Plain, 's1'], ['text members, no array', pn1Tm, 's3']] as const) {
        it(`R28A-F4 (m15): the workbook renamed to Other, readers of [Book] written and a full calculation in one calculation, named back, a flush: every party agrees [${wname}]`, async () => {
            const A = joiner(mk(), 'A');
            const B = joiner(mk(), 'B');
            await rest(A.h, B.h);
            const at = (h: Headless) => [shown(h, sheet, 16, 2), shown(h, sheet, 17, 2), shown(h, sheet, 18, 2), shown(h, sheet, 16, 3), shown(h, sheet, 20, 2), shown(h, sheet, 20, 3)];
            const before = at(A.h);
            sx(A.h, SetWorkbookNameCommand.id, { name: 'Other' });
            sx(A.h, SetRangeValuesCommand.id, { subUnitId: sheet, range: { startRow: 20, endRow: 20, startColumn: 2, endColumn: 3 }, value: { 20: { 2: { f: '=[Book]Tab2!A1' }, 3: { f: '=INDIRECT("[Book]Tab2!A1")' } } } });
            A.h.commands.syncExecuteCommand('formula.mutation.set-trigger-formula-calculation-start', { forceCalculation: true }, { onlyLocal: true });
            await rest(A.h, B.h);
            await turn();
            const mid = at(A.h);
            sx(A.h, SetWorkbookNameCommand.id, { name: 'Book' });
            const out = pass(A, B);
            await rest(A.h, B.h);
            await turn();
            await rest(A.h, B.h);
            const diffs = await check(A, B);
            console.log(`R26 strayed PN3 [${wname}] | before ${JSON.stringify(before)} | mid A ${JSON.stringify(mid)} | ops ${out.map((o) => o.t).join(',') || '-'} | A ${JSON.stringify(at(A.h))} B ${JSON.stringify(at(B.h))} | ${diffs.join(' ; ') || 'agree'}`);
            expect(before).toEqual([1, 1, 1, 0, null, null]);
            expect(diffs).toEqual([]);
            expect(at(A.h)).toEqual([1, 1, 1, 0, 1, 1]);
            expect(at(B.h)).toEqual([1, 1, 1, 0, 1, 1]);
        }, 300_000);
    }
    for (const [wname, mk, sheet] of [['plain', pn1Plain, 's1'], ['text members, no array', pn1Tm, 's3']] as const) {
        it(`R28A-F4 (lane F's PN1): Tab2 renamed to T2, a full calculation, Tab2 named back, a flush: every party agrees [${wname}]`, async () => {
            const A = joiner(mk(), 'A');
            const B = joiner(mk(), 'B');
            await rest(A.h, B.h);
            const at = (h: Headless) => [shown(h, sheet, 13, 2), shown(h, sheet, 13, 3)];
            sx(A.h, SetWorksheetNameCommand.id, { subUnitId: 's2', name: 'T2' });
            A.h.commands.syncExecuteCommand('formula.mutation.set-trigger-formula-calculation-start', { forceCalculation: true }, { onlyLocal: true });
            await rest(A.h, B.h);
            await turn();
            const mid = at(A.h);
            sx(A.h, SetWorksheetNameCommand.id, { subUnitId: 's2', name: 'Tab2' });
            const out = pass(A, B);
            await rest(A.h, B.h);
            await turn();
            await rest(A.h, B.h);
            const diffs = await check(A, B);
            console.log(`R26 strayed PN1 [${wname}] | mid A ${JSON.stringify(mid)} | ops ${out.map((o) => o.t).join(',') || '-'} | A ${JSON.stringify(at(A.h))} B ${JSON.stringify(at(B.h))} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
            expect(at(A.h)).toEqual([1, 2]);
            expect(at(B.h)).toEqual([1, 2]);
        }, 300_000);
    }
});

// ---- R26A-B2 (e01): the same two peer operations, in one tick on one client and in two on the other ----
const OP2 = cellsOp('s2', { 0: { 0: num(5) } });
const OP1S: Array<[string, Op[], (h: Headless) => Promise<unknown>]> = [
    ['a reader of D2 written (Tab3 (9,2) `=Tab1!D2*2`, REQ-AD231 before)', [cellsOp('s3', { 9: { 2: { f: '=Tab1!D2*2' } } })], (h) => put(h, 's3', 9, 2, { f: '=Tab1!D2*2' })],
    ["group g's head rewritten (D15 `=H14*2`, REQ-AD125)", [cellsOp('s1', { 14: { 3: { f: '=H14*2', si: 'g' } } })], (h) => put(h, 's1', 14, 3, { f: '=H14*2', si: 'g' })],
    ['rows inserted on Tab1 (REQ-AD102)', [{ t: 'rows.insert', sheet: 's1', at: 6, n: 1 } as unknown as Op], (h) => ex(h, InsertRowCommand.id, { subUnitId: 's1', range: { startRow: 6, endRow: 6, startColumn: 0, endColumn: 13, rangeType: 1 }, direction: 0, cellValue: {} })],
    // a peer's rename comes with its formula plugin's rewrites of the formulas that name the sheet
    ['Tab1 renamed (REQ-AD93)', [{ t: 'sheet.set', sheet: 's1', props: { name: 'TabOne' } } as unknown as Op, cellsOp('s3', { 4: { 2: { f: '=TabOne!D2+Tab2!A1' } }, 5: { 2: { f: '=TabOne!D2+Tab2!A1' } }, 6: { 2: { f: '=TabOne!D2+Tab2!A1', si: 'h' } }, 10: { 2: { f: '=SUM(TabOne!D1:D10)' } } })], (h) => ex(h, SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'TabOne' })],
];
describe('R26A-B2 (REQ-AD234): two clients that take in the same two operations in one tick or in two show the same', () => {
    for (const [wname, array] of WORLDS) {
        for (const [name, op1] of OP1S) {
            for (const fastFirst of [true, false]) {
                it(`${name}, then Tab2!A1 = 5: ${fastFirst ? 'A in one tick, B in two' : 'B in one tick, A in two'} [${wname}]`, async () => {
                    const A = joiner(tm(array), 'A');
                    const B = joiner(tm(array), 'B');
                    await rest(A.h, B.h);
                    const [fast, slow] = fastFirst ? [A, B] : [B, A];
                    fast.ed.apply(structuredClone(op1));
                    fast.ed.apply(structuredClone([OP2]));
                    slow.ed.apply(structuredClone(op1));
                    await rest(A.h, B.h);
                    await turn();
                    slow.ed.apply(structuredClone([OP2]));
                    await rest(A.h, B.h);
                    await turn();
                    const diffs = await check(A, B);
                    console.log(`R26 e01 ${name} [${fastFirst ? 'A fast' : 'B fast'}; ${wname}] | reader (4,2): A ${String(shown(A.h, 's3', 4, 2))} B ${String(shown(B.h, 's3', 4, 2))} | ${diffs.join(' ; ') || 'agree'}`);
                    expect(diffs).toEqual([]);
                }, 300_000);
            }
        }
    }
    it('the bare control: two bare Univers, the same two mutations, the same two timings (logged)', async () => {
        const out: string[] = [];
        for (const [name, , cmd] of OP1S) {
            const fast = bare(tm(false));
            const slow = bare(tm(false));
            await rest(fast, slow);
            const p = cmd(fast);
            const q = put(fast, 's2', 0, 0, num(5));
            await Promise.all([p, q]);
            await cmd(slow);
            await rest(fast, slow);
            await turn();
            await put(slow, 's2', 0, 0, num(5));
            await rest(fast, slow);
            out.push(`${name}: fast ${String(shown(fast, 's3', 4, 2))} slow ${String(shown(slow, 's3', 4, 2))}`);
        }
        console.log(`R26 e01 bare control | ${out.join(' | ')}`);
        expect(out.length).toBe(OP1S.length);
    }, 300_000);
});

// ---- a randomised check of the constraint: the same sequence, split into ticks at random points ----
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
function sequence(seed: number): { items: Item[]; text: string[] } {
    const r = rand(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const items: Item[] = [];
    const text: string[] = [];
    let renamed = 0;
    for (let i = 0; i < 7; i++) {
        const k = 1 + Math.floor(r() * 9);
        const kind = pick(['input', 'input', 'reader', 'head', 'rows', 'rename', 'member', 'hoststyle', 'hostinput'] as const);
        if (kind === 'input') items.push({ peer: [cellsOp('s2', { 0: { 0: num(k) } })] });
        else if (kind === 'reader') items.push({ peer: [cellsOp('s3', { 9: { 2: { f: `=Tab1!D2*${k}` } } })] });
        else if (kind === 'head') items.push({ peer: [cellsOp('s1', { 14: { 3: { f: `=H${10 + k}*2`, si: 'g' } } })] });
        else if (kind === 'rows') items.push({ peer: [{ t: 'rows.insert', sheet: 's1', at: 16 + (k % 3), n: 1 } as unknown as Op] });
        else if (kind === 'rename') items.push({ peer: [{ t: 'sheet.set', sheet: 's3', props: { name: `T${++renamed}` } } as unknown as Op] });
        else if (kind === 'member') items.push({ peer: [cellsOp('s1', { 3: { 3: { f: 'B1', si: 'g' } } })] });
        else if (kind === 'hoststyle') items.push({ host: (h) => ex(h, SetStyleCommand.id, { subUnitId: 's3', range: rng(4, 2), style: { type: 'bl', value: k % 2 } }), label: `host bold ${k % 2}` });
        else items.push({ host: (h) => put(h, 's2', 1, 0, num(k)), label: `host Tab2!A2 = ${k}` });
        const last = items[items.length - 1]!;
        text.push('peer' in last ? JSON.stringify(last.peer[0]).slice(0, 60) : last.label);
    }
    return { items, text };
}
/** Apply `items` to `s` in ticks cut at random points (`cut`): within a tick the operations go in back to back, between ticks the engine comes to rest. */
async function run(s: Side, items: Item[], cut: () => boolean, host: boolean): Promise<void> {
    let pending: Op[] = [];
    const go = async () => {
        if (pending.length) s.ed.apply(structuredClone(pending));
        pending = [];
        await rest(s.h);
        await turn();
    };
    for (const it of items) {
        if ('peer' in it) pending.push(...it.peer);
        else if (host) {
            if (pending.length) s.ed.apply(structuredClone(pending));
            pending = [];
            await it.host(s.h);
            it.ops = s.ed.flush();
        } else pending.push(...(it.ops ?? []));
        if (cut()) await go();
    }
    await go();
}
const SEEDS = [3, 7, 11, 19, 23, 42];
describe('REQ-AD234, REQ-AD235: a randomised check of the constraint (fixed seeds)', () => {
    for (const seed of SEEDS) {
        it(`seed ${seed}: three clients take in one sequence in ticks cut at random points and show the same at rest, and what a fresh Univer shows`, async () => {
            const { items, text } = sequence(seed);
            const r = rand(seed * 7919 + 1);
            const sides = ['A', 'B', 'C'].map((n) => joiner(tm(false), n));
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
            console.log(`R26 random seed ${seed} | ${text.join(' ; ')} | reader (4,2): ${sides.map((s) => `${s.name} ${String(shown(s.h, 's3', 4, 2))}`).join(' ')} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
        }, 300_000);
    }
});

// ---- R26A-F7, R26A-F8 (lane F's UN and RN): a host command that renames a sheet to its own name and writes a cell in the
// same execution. `unchangedOut` (P26A-E2) took the write out of the host's mutation on the author alone (u06: A empty,
// B, a joiner and a fresh Univer 10); round 26 removed it. Each write must be made on A and sent to B ----
function unBook(): Book {
    return bookOf([['s1', 'Tab1', {
        0: { 0: num(5) },
        1: { 0: num(7) },
        2: { 0: { f: '=A1+1' } },
        3: { 0: { f: '=A1+100', si: 'g' } },
        4: { 0: { si: 'g' } },
        5: { 0: { f: '=A2*2', si: 'k' } },
        6: { 0: num(9) },
        7: { 0: { f: '=A1*5', si: 'm' } },
    }]]);
}
const UN: Array<[string, number, Record<string, unknown>, unknown]> = [
    ['u01: a style written over a value cell', 0, { s: { bl: 1 } }, 5],
    ['u05: a formula cell given another formula text (=A1+2)', 2, { f: '=A1+2' }, 7],
    ['u06: a member of g given another group, k (RN: A empty, B 10 before)', 4, { si: 'k' }, 10],
    ['u06b: a formula cell given another group, same text', 7, { f: '=A1*5', si: 'n' }, 25],
    ['u07: a value cell written with a null value', 6, { v: null }, null],
    ['u08: a type alone written over a formula cell', 2, { t: 2 }, 6],
];
const rawAt = (h: Headless, r: number) => (h.instances.getUnit<Workbook>('wb') as unknown as { getSheetBySheetId(id: string): { getCellMatrix(): { getValue(r: number, c: number): Record<string, unknown> | undefined } } }).getSheetBySheetId('s1').getCellMatrix().getValue(r, 0);
describe('R26A-F7, R26A-F8 (lane F\'s UN and RN): a host command that renames a sheet to its own name and writes a cell in the same execution', () => {
    for (const order of ['rename to itself, then the write', 'the write, then rename to itself', 'rename to Zed, then the write', 'control: the write alone'] as const) {
        for (const [name, r, w, shows] of UN) {
            if (order !== 'rename to itself, then the write' && !name.startsWith('u06:')) continue;
            it(`${name} [${order}]`, async () => {
                const A = joiner(unBook(), 'A');
                const B = joiner(unBook(), 'B');
                const z = bare(unBook());
                await rest(A.h, B.h, z);
                const id = 'r26.rename-and-write';
                const body = (cs: ICommandService) => {
                    const write = () => cs.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { [r]: { 0: structuredClone(w) } } });
                    const rename = (to: string) => cs.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: 's1', name: to });
                    if (order === 'rename to itself, then the write') {
                        rename('Tab1');
                        write();
                    } else if (order === 'the write, then rename to itself') {
                        write();
                        rename('Tab1');
                    } else if (order === 'rename to Zed, then the write') {
                        rename('Zed');
                        write();
                    } else write();
                };
                for (const h of [A.h, z]) open.push(h.commands.registerCommand({ id, type: CommandType.COMMAND, handler: (accessor: { get(t: unknown): unknown }) => { body(accessor.get(ICommandService) as ICommandService); return true; } } as never));
                A.h.commands.syncExecuteCommand(id, {});
                z.commands.syncExecuteCommand(id, {});
                const out = pass(A, B);
                await rest(A.h, B.h, z);
                const diffs = await check(A, B);
                const raw = rawAt(A.h, r);
                console.log(`R26 F7 ${name} [${order}]: ops ${out.map((o) => o.t).join(',') || '-'} | A ${JSON.stringify(shown(A.h, 's1', r, 0))} B ${JSON.stringify(shown(B.h, 's1', r, 0))} bare ${JSON.stringify(shown(z, 's1', r, 0))} | ${diffs.join(' ; ') || 'agree'}`);
                expect(diffs).toEqual([]);
                expect([shown(A.h, 's1', r, 0), shown(B.h, 's1', r, 0)]).toEqual([shows, shows]);
                if ('s' in w) expect(raw?.s, 'the style the host wrote is on A').toBeTruthy();
                if ('si' in w) expect(raw?.si, 'the group the host wrote is on A').toBe(w.si);
                if ('f' in w) expect(raw?.f, 'the formula the host wrote is on A').toBe(w.f);
            }, 300_000);
        }
    }
});

// ---- R26A-C3 (lane C's r26c02): a host sort (ReorderRange) whose range holds one of a group's two formula cells. The
// formula plugin writes that cell again as a plain formula (`si` cleared, LIM-AD74's mechanism), REQ-AD228 tells the
// group's member and the engine computes it again. With an error-valued text member of another group on Tab1 (`{f:'=',
// si}`, LIM-AD73) the author and the peer showed 23 before round 26 and a joiner, a fresh Univer and a bare Univer
// `#NAME?`: the calculation the tell brings now takes every text member in (REQ-AD234) ----
function c3BookRows(rows: number, extra: Record<string, Cells> = {}, array = false): Book {
    const b = emptyBook();
    b.props.name = 'B';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = num(((r * 5 + c * 3 + i) % 9) + 1);
        if (array && id === 's2') (d[14] ??= {})[8] = { f: '=SEQUENCE(2)' };
        for (const [r, row] of Object.entries(extra[id] ?? {})) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: rows, columnCount: 14, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}
/** lane C's `book3` (the workbook of the layout fuzz): three sheets of numbers, 24 rows, an array on Tab 2 with `array` */
const c3Book = (array: boolean): Book => c3BookRows(24, {}, array);
const C3_S1: Cells = { 9: { 3: { f: '=', si: 's1g1' } }, 11: { 4: { f: '=B2*2+1', si: 's1g1' } } };
const C3_S2: Cells = { 5: { 2: { f: '=Tab1!$D$3+Tab1!$E$2', si: 's2g0' }, 6: { f: '=SUM(Tab1!B2:C4)', si: 's2g0' } }, 11: { 7: { si: 's2g0' } } };
const C3_SORT = { subUnitId: 's2', range: rng(2, 2, 6, 3), order: { 2: 6, 6: 2 } };
describe("R26A-C3 (REQ-AD234; lane C's r26c02): a host sort that writes one of a group's formula cells again as a plain formula", () => {
    for (const [wname, array] of WORLDS) {
        for (const withS1 of [true, false]) {
            it(`${withS1 ? 'with' : 'without'} the error-valued text member on Tab1 (${wname})`, async () => {
                const A = joiner(c3Book(array), 'A');
                const B = joiner(c3Book(array), 'B');
                const peerOps = [...(withS1 ? [cellsOp('s1', C3_S1)] : []), cellsOp('s2', C3_S2)];
                const zb = c3Book(array);
                for (const op of peerOps) applyOp(zb, structuredClone(op));
                const z = bare(zb); // the bare Univer starts from the workbook with both groups in (lane C's control)
                await rest(A.h, B.h, z);
                A.ed.apply(structuredClone(peerOps));
                B.ed.apply(structuredClone(peerOps));
                expect(await check(A, B)).toEqual([]);
                await rest(z);
                const before = shown(A.h, 's2', 11, 7);
                await ex(A.h, ReorderRangeCommand.id, C3_SORT);
                await ex(z, ReorderRangeCommand.id, C3_SORT);
                const diffs = await check(A, B);
                await rest(z);
                console.log(`R26 C3 ${withS1 ? 'with' : 'without'} Tab1's text member (${wname}): member Tab 2!11,7 before ${JSON.stringify(before)} | A ${JSON.stringify(shown(A.h, 's2', 11, 7))} B ${JSON.stringify(shown(B.h, 's2', 11, 7))} bare ${JSON.stringify(shown(z, 's2', 11, 7))} | ${diffs.join(' ; ') || 'agree'}`);
                expect(diffs).toEqual([]);
            }, 300_000);
        }
    }
});

// ---- R26A-F6 (lane F's FK and TM, the no-array shapes): the host writes, with its own command, a formula or a member
// that reads a text member. The author side of the rule: the calculation the host's write starts takes every text member
// in (REQ-AD234), as the peer's does. Lane F's mutants of REQ-AD231's author path (fk04 on `formulaKeysChanged`; t02,
// t03, t09 on `textMembersRead`) are moot: both functions are gone; A960 is the same defect on this code ----
type Where = 'Tab1' | 'Tab2';
function f6Book(where: Where): Book {
    const member: Cells = {};
    for (let r = 0; r < 20; r++) (member[r] ??= {})[7] = num(100 * (r + 1));
    member[1]![3] = { f: 'B1', si: 'g' };
    member[14]![3] = { f: '=H15*2', si: 'g' };
    const other: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    const t3: Cells = {
        4: { 2: { f: `=${where}!D2+1` } },
        5: { 2: { f: `=${where}!D1+1` } },
        6: { 6: { f: `=${where}!D1+1`, si: 'k' } },
        12: { 6: { f: `=${where}!H1+1`, si: 'h' } },
        14: { 6: { f: `=${where}!D3+1`, si: 'h' } },
    };
    return bookOf(where === 'Tab1' ? [['s1', 'Tab1', member], ['s2', 'Tab2', other], ['s3', 'Tab3', t3]] : [['s1', 'Tab1', other], ['s2', 'Tab2', member], ['s3', 'Tab3', t3]]);
}
const F6: Array<[string, Where[], number, number, (w: Where) => unknown, unknown]> = [
    ["FK 1: a formula written on an empty cell, =W!D2*2", ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=${w}!D2*2` }), 800],
    ['FK 2: a formula written over a formula cell that read D2, another text, =W!D2*3', ['Tab1'], 4, 2, (w) => ({ f: `=${w}!D2*3` }), 1200],
    ['FK 3: a formula written over a formula cell that read D1, now reading D2, =W!D2+5', ['Tab1', 'Tab2'], 5, 2, (w) => ({ f: `=${w}!D2+5` }), 405],
    ['TM: the head of a new group on an empty cell, =W!D2*2 with an si', ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=${w}!D2*2`, si: 'q' }), 800],
    ['TM: a range with D2 in its middle, =SUM(W!D1:D3)', ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=SUM(${w}!D1:D3)` }), 400],
    ['TM: a range with D2 in its first row, =SUM(W!D2:D4)', ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=SUM(${w}!D2:D4)` }), 400],
    ['TM: a range with D2 in its last row, =SUM(W!D1:D2)', ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=SUM(${w}!D1:D2)` }), 400],
    ['TM: a range with D2 in its first column, =SUM(W!D2:F2)', ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=SUM(${w}!D2:F2)` }), 400],
    ['TM: a range with D2 in its last column, =SUM(W!B2:D2)', ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=SUM(${w}!B2:D2)` }), 400],
    ['TM: a read by INDIRECT, =INDIRECT("W!D2")+1', ['Tab1', 'Tab2'], 9, 2, (w) => ({ f: `=INDIRECT("${w}!D2")+1` }), 401],
    ['TM: a member {si: k} below its formula cell (shift +1 row): reads D2', ['Tab1', 'Tab2'], 7, 6, () => ({ si: 'k' }), 401],
    ['TM: a member {si: h} between the two formula cells of h (the last reads D3, shift -1): reads D2', ['Tab1', 'Tab2'], 13, 6, () => ({ si: 'h' }), 401],
    ['TM: a member {si: k} to the right of its formula cell (shift +1 column): reads E1, no text member', ['Tab1', 'Tab2'], 6, 7, () => ({ si: 'k' }), 1],
];
describe("R26A-F6 (REQ-AD234; lane F's FK and TM): the host writes a formula or a member that reads a text member", () => {
    for (const [name, wheres, r, c, cell, value] of F6) {
        for (const where of wheres) {
            it(`${name.replace(/W!/g, `${where}!`)} [the text member on ${where}; no array]`, async () => {
                const A = joiner(f6Book(where), 'A');
                const B = joiner(f6Book(where), 'B');
                await rest(A.h, B.h);
                expect(await check(A, B)).toEqual([]);
                await put(A.h, 's3', r, c, cell(where));
                const diffs = await check(A, B);
                console.log(`R26 F6 ${name.replace(/W!/g, `${where}!`)} [${where}]: A ${String(shown(A.h, 's3', r, c))} B ${String(shown(B.h, 's3', r, c))} want ${String(value)} | ${diffs.join(' ; ') || 'agree'}`);
                expect(diffs).toEqual([]);
                expect([shown(A.h, 's3', r, c), shown(B.h, 's3', r, c)]).toEqual([value, value]);
            }, 300_000);
        }
    }
});

// ---- R26A-E1 (lane E's p21, seeds 29014 and 29041 of its n01 world, no array): one host write of a cell no group reads
// (Tab2!A1 = 1; Tab2!B1 `=A1*2` its only reader), in a workbook with a chain of text members `{f:'B1', si:g}` read by
// INDIRECT and g's formula cell D15 `=OFFSET(H15,N(D14)-1,0)`. Before round 26 A showed what a bare Univer that runs the
// command shows and B what a fresh Univer and a bare Univer that applies the mutation show (29014: Tab1 D5 A 500, B 0).
// The calculation the write starts now takes every text member in (REQ-AD234), on both ----
function e1Book(seed: 29014 | 29041): Book {
    const t1: Cells = { 0: { 5: { f: '=INDIRECT("D6")' } }, 1: { 3: num(seed === 29014 ? 0 : 1), 4: seed === 29014 ? num(0) : { f: '=D2' }, 5: { f: '=INDIRECT("D5")' } } };
    for (let r = 2; r <= 5; r++) {
        t1[r] = { 3: { f: 'B1', si: 'g' }, 4: { f: `=D${r + 1}` }, 7: num(100 * (r + 1)) };
        if (r <= 3) t1[r]![5] = { f: `=INDIRECT("D${7 - r}")` };
    }
    for (let r = 6; r < 20; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
    t1[13]![3] = num(1);
    t1[13]![4] = { f: '=D14' };
    t1[14]![3] = { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' };
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    const t3: Cells = { 2: { 2: { f: '=Tab1!H3*2', si: 'h' }, 4: num(5) }, 4: { 2: { si: 'h' } }, 5: { 2: { f: 'B1', si: 'h' } }, 6: { 2: { f: '=Tab1!D2+1', si: 'h' } }, 8: { 2: { f: 'x', si: 'h' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
describe("R26A-E1 (REQ-AD234; lane E's p21): one host write of a cell no group reads, in a workbook with a chain of text members", () => {
    for (const seed of [29014, 29041] as const) {
        it(`seed ${seed}: Tab2!A1 = 1 written by the host (no array)`, async () => {
            const A = joiner(e1Book(seed), 'A');
            const B = joiner(e1Book(seed), 'B');
            const bc = bare(e1Book(seed));
            const bm = bare(e1Book(seed));
            await rest(A.h, B.h, bc, bm);
            expect((await check(A, B)).filter(present), 'present clients alike before').toEqual([]);
            await put(A.h, 's2', 0, 0, num(1));
            await put(bc, 's2', 0, 0, num(1));
            sx(bm, 'sheet.mutation.set-range-values', { subUnitId: 's2', cellValue: { 0: { 0: num(1) } } });
            const diffs = await check(A, B);
            await rest(bc, bm);
            const at = (h: Headless) => [3, 4, 7].map((r) => String(shown(h, 's1', r, 3))).join('/');
            console.log(`R26 E1 seed ${seed}: Tab1 D4/D5/D8 A ${at(A.h)} B ${at(B.h)} bareCmd ${at(bc)} bareMut ${at(bm)} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
        }, 300_000);
    }
});

// ---- R26A-E2 (lane E's p22, seeds 29077, 29203, 29259, 29784 of its n01 world, no array; lane C's c02 seed 12152): the
// host makes a sheet's row count smaller. Lane E's world: Tab1 a chain of text members `{f:'B1', si:g}` D3.. read by
// INDIRECT in F1.., E a column of copies `=D(r+1)`, g's formula cell D15 `=IF(N(D14)=N(E14),H15,5)`. Before round 26 the
// author showed what a bare Univer that runs the command shows (Univer's own calculation after a count set computes no
// cell formula, ASM-AD176: the readers 5), B what a fresh Univer shows (500, 800): after the flush the parties differed,
// against LIM-AD68. The count set goes out as rows removed, which every other client follows with a full calculation
// (REQ-AD102); the author now calculates in full at the flush too (REQ-AD235, `countsOut`) ----
function e2Book(L: number, v0: number, e2: number | undefined): Book {
    const t1: Cells = {};
    const at = (r: number, c: number, x: unknown) => ((t1[r] ??= {})[c] = x);
    at(1, 3, num(v0));
    for (let r = 1; r <= 1 + L; r++) at(r, 4, { f: `=D${r + 1}` });
    if (e2 !== undefined) at(1, 4, num(e2));
    for (let r = 2; r <= 1 + L; r++) {
        at(r, 3, { f: 'B1', si: 'g' });
        at(r, 7, num(100 * (r + 1)));
    }
    for (let r = 2 + L; r < 20; r++) at(r, 7, num(100 * (r + 1)));
    at(13, 3, num(1));
    at(13, 4, { f: '=D14' });
    at(14, 3, { f: '=IF(N(D14)=N(E14),H15,5)', si: 'g' });
    for (let i = 0; i < L; i++) at(i, 5, { f: `=INDIRECT("D${2 + L - i}")` });
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    const t3: Cells = { 2: { 2: { f: '=Tab1!H3*2', si: 'h' }, 4: num(5) }, 4: { 2: { si: 'h' } }, 5: { 2: { f: 'B1', si: 'h' } }, 6: { 2: { f: '=Tab1!D2+1', si: 'h' } }, 8: { 2: { f: 'x', si: 'h' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
/** Lane C's c02 world (`book3`, no array): three sheets of small values, Tab1, 'Tab 2', Tab3, 24 x 14. */
function c02Book(): Book {
    const b = emptyBook();
    b.props.name = 'B';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = num(((r * 5 + c * 3 + i) % 9) + 1);
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab 2', 'Tab3'][i]!, rowCount: 24, columnCount: 14, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}
/** Lane C's `groupsSetup(2)` with its text members, as peers' writes: groups g (Tab 2), h (Tab3), a (Tab1). */
const C02_SETUP: Array<[string, Cells]> = [
    ['s2', { 3: { 3: { f: '=SUM(Tab1!$G:H)+B2', si: 'g' } }, 4: { 3: { si: 'g' }, 4: { si: 'g' } }, 8: { 6: { si: 'g' } }, 9: { 2: { f: '=Tab1!$B$3*1000', si: 'g' } }, 5: { 8: { f: "=C3+'Tab 2'!D4" } }, 11: { 1: { f: 'B1', si: 'g' } } }],
    ['s3', { 7: { 7: { f: '=COUNTA(Tab1!$G:H)+D4', si: 'h' } }, 5: { 0: { si: 'h' } }, 6: { 6: { f: 'B1', si: 'h' } }, 9: { 2: { si: 'h' } }, 12: { 5: { si: 'h' } } }],
    ['s1', { 17: { 1: { f: '=B2*2', si: 'a' }, 3: { si: 'a' } }, 19: { 1: { si: 'a' } }, 18: { 5: { f: '=', si: 'a' } } }],
];
describe("R26A-E2 (REQ-AD235 countsOut, LIM-AD68; lane E's p22, lane C's c02 seed 12152): a host row-count shrink, then the flush: every party the same", () => {
    const CASES: Array<[number, number, number, number | undefined, string, number]> = [
        [29077, 3, 0, undefined, 's1', 15],
        [29203, 6, 2, 3, 's2', 12],
        [29259, 5, 1, 0, 's3', 12],
        [29784, 3, 1, undefined, 's3', 16],
    ];
    for (const [seed, L, v0, e2, sheet, rows] of CASES) {
        it(`p22 seed ${seed}: the rows of ${sheet} cut to ${rows} by the host (no array)`, async () => {
            const A = joiner(e2Book(L, v0, e2), 'A');
            const B = joiner(e2Book(L, v0, e2), 'B');
            const bc = bare(e2Book(L, v0, e2));
            await rest(A.h, B.h, bc);
            expect((await check(A, B)).filter(present), 'present clients alike before').toEqual([]);
            await ex(A.h, SetWorksheetRowCountCommand.id, { subUnitId: sheet, rowCount: rows });
            await ex(bc, SetWorksheetRowCountCommand.id, { subUnitId: sheet, rowCount: rows });
            const diffs = await check(A, B);
            await rest(bc);
            const readers = (h: Headless) => Array.from({ length: L }, (_, i) => String(shown(h, 's1', i, 5))).join('/');
            console.log(`R26 E2 p22 seed ${seed}: Tab1 F1..F${L} A ${readers(A.h)} B ${readers(B.h)} bareCmd ${readers(bc)} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
        }, 300_000);
    }
    it("c02 seed 12152: a peer's `cols.move` of Tab1 H to F, then the host cuts the rows of 'Tab 2' to 15 (no array)", async () => {
        const A = joiner(c02Book(), 'A');
        const B = joiner(c02Book(), 'B');
        await rest(A.h, B.h);
        for (const [sheet, cells] of C02_SETUP) {
            A.ed.apply([cellsOp(sheet, cells)]);
            B.ed.apply([cellsOp(sheet, cells)]);
            await settle(A, B);
        }
        const move = { t: 'cols.move', sheet: 's1', from: 7, n: 1, to: 5 } as unknown as Op;
        A.ed.apply([structuredClone(move)]);
        B.ed.apply([structuredClone(move)]);
        expect((await check(A, B)).filter(present), 'present clients alike after the move').toEqual([]);
        await ex(A.h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 15 });
        const diffs = await check(A, B);
        console.log(`R26 E2 c02 12152: 'Tab 2' D4 A ${String(shown(A.h, 's2', 3, 3))} B ${String(shown(B.h, 's2', 3, 3))} | ${diffs.join(' ; ') || 'agree'}`);
        expect(diffs).toEqual([]);
    }, 300_000);
});

// ---- R26A-E3 (lane E's p25, seed 29886 of its n01 world, no array; a variant of P26A-QE1, seed 196, where the last formula
// cell was cleared): a peer clears one formula cell of group h. h's other formula cell reads Tab1!D2, a value in lane E's
// world (lane E's note calls it a text member), or, in the variants, the text member D3. Tab1 holds
// lane E's chain: D3..D6 text members `{f:'B1', si:g}`, g's formula cell D15 `=OFFSET(H15,N(D14)-1,0)` (D3 computes as
// H3 = 300), F1..F4 `=INDIRECT("D3")`..`=INDIRECT("D6")`. Before round 26 the clear's calculation computed the readers
// without the text members on A and on B alike (F1 0), where a joiner and a fresh Univer show 300; an unrelated host
// write later moved them on to another state that is not fresh (F2 400). The common constraint with QE1: whatever starts
// the calculation that follows a group's rewrite (a formula cell taken out of it), every formula that calculation computes
// and that reads a text member reads it computed in the same calculation, on every client: REQ-AD234 brings every text
// member into every calculation that computes cells ----
type E3Pos = 'first' | 'last' | 'middle';
/** Lane E's world for seed 29886 with group h on Tab3 (`where` 'Tab3', as lane E's) or on Tab1 beside the chain (column K). */
function e3Book(where: 'Tab1' | 'Tab3', three: boolean, reads: 'D2' | 'D3'): Book {
    const t1: Cells = {};
    const t3: Cells = {};
    const at = (cells: Cells, r: number, c: number, x: unknown) => ((cells[r] ??= {})[c] = x);
    at(t1, 1, 3, num(1));
    for (let r = 1; r <= 5; r++) at(t1, r, 4, { f: `=D${r + 1}` });
    at(t1, 1, 4, num(0));
    for (let r = 2; r <= 5; r++) at(t1, r, 3, { f: 'B1', si: 'g' });
    for (let r = 2; r < 20; r++) at(t1, r, 7, num(100 * (r + 1)));
    at(t1, 13, 3, num(1));
    at(t1, 13, 4, { f: '=D14' });
    at(t1, 14, 3, { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' });
    for (let i = 0; i < 4; i++) at(t1, i, 5, { f: `=INDIRECT("D${3 + i}")` });
    const [hs, col, pre] = where === 'Tab3' ? [t3, 2, 'Tab1!'] : [t1, 10, ''];
    at(hs, 2, col, { f: `=${pre}H3*2`, si: 'h' });
    at(hs, 4, col, three ? { f: `=${pre}H5*2`, si: 'h' } : { si: 'h' });
    at(hs, 5, col, { f: 'B1', si: 'h' });
    at(hs, 6, col, { f: `=${pre}${reads}+1`, si: 'h' });
    at(hs, 8, col, { f: 'x', si: 'h' });
    at(t3, 2, 4, num(5));
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
describe("R26A-E3 (REQ-AD234; lane E's p25, a variant of P26A-QE1): one formula cell of a group cleared beside a chain of text members read by INDIRECT; the present clients agree with a joiner and a fresh Univer", () => {
    const CASES: Array<[string, 'Tab1' | 'Tab3', boolean, 'D2' | 'D3', E3Pos, 'peer' | 'host']> = [
        ["p25 (seed 29886): the first of h's two formula cells, h on Tab3, its other one `=Tab1!D2+1`", 'Tab3', false, 'D2', 'first', 'peer'],
        ['the first of two, h on Tab3, its other one reading the text member Tab1!D3', 'Tab3', false, 'D3', 'first', 'peer'],
        ['the last of two (QE1\'s position), h on Tab3, reading Tab1!D3', 'Tab3', false, 'D3', 'last', 'peer'],
        ['the middle of three, h on Tab3, reading Tab1!D3', 'Tab3', true, 'D3', 'middle', 'peer'],
        ["the first of two, h on the text members' sheet (Tab1 K), reading D3", 'Tab1', false, 'D3', 'first', 'peer'],
        ["the last of two, h on the text members' sheet, reading D3", 'Tab1', false, 'D3', 'last', 'peer'],
        ["the middle of three, h on the text members' sheet, reading D3", 'Tab1', true, 'D3', 'middle', 'peer'],
        ['p25 cleared by the host (SetRangeValuesCommand) instead of a peer', 'Tab3', false, 'D2', 'first', 'host'],
    ];
    for (const [name, where, three, reads, pos, by] of CASES) {
        it(name, async () => {
            const book = () => e3Book(where, three, reads);
            const [sheet, col] = where === 'Tab3' ? ['s3', 2] : ['s1', 10];
            const row = pos === 'first' ? 2 : pos === 'last' ? 6 : 4;
            const A = joiner(book(), 'A');
            const B = joiner(book(), 'B');
            await rest(A.h, B.h);
            expect((await check(A, B)).filter(present), 'present clients alike before').toEqual([]);
            if (by === 'peer') {
                A.ed.apply([cellsOp(sheet, { [row]: { [col]: null } })]);
                B.ed.apply([cellsOp(sheet, { [row]: { [col]: null } })]);
            } else await put(A.h, sheet, row, col, { v: null, f: null, si: null });
            const F = (h: Headless) => [0, 1, 2, 3].map((r) => String(shown(h, 's1', r, 5))).join('/');
            const diffs = await check(A, B);
            const first = `A ${F(A.h)} B ${F(B.h)}`;
            await put(A.h, 's2', 0, 0, num(7));
            const after = await check(A, B);
            console.log(`R26 E3 ${name}: Tab1 F1..F4 ${first} | ${diffs.join(' ; ') || 'agree'} || after Tab2!A1 = 7: A ${F(A.h)} B ${F(B.h)} | ${after.join(' ; ') || 'agree'}`);
            expect(diffs, 'after the clear').toEqual([]);
            expect(after, 'after an unrelated host write').toEqual([]);
        }, 300_000);
    }
});

// ---- R26A-E5 (lane E's final record: the shapes of its shrunk seeds that the round-26 code cured and no test pinned).
// Lane E's n01 world, no array, as its `world()` draws it for each seed (the parameters taken from its generator), and the
// seed's acts in lane E's notation, replayed on A (the host) and B with a settle after each; at the end A, B, a joiner and a
// fresh Univer agree. Before round 26 every case here failed with lane E's own differences (A and B apart, or both apart
// from a joiner and the fresh Univer), and each fails the same way with REQ-AD234's completion removed (mutant A960, or the
// old `kept.ts` alone): a calculation that is not full computed formulas that read text members without the members ----
/** Lane E's n01 world with `N01_ARRAY=0` (`simple`: `N01_SIMPLE=1`, no INDIRECT readers). */
interface NWorld {
    L: number;
    v0: number;
    e2?: number;
    forward: boolean;
    form: string;
    simple?: boolean;
}
function nBook(p: NWorld): Book {
    const t1: Cells = {};
    const at = (r: number, c: number, x: unknown) => ((t1[r] ??= {})[c] = x);
    at(1, 3, num(p.v0));
    for (let r = 1; r <= 1 + p.L; r++) at(r, 4, { f: `=D${r + 1}` });
    if (p.e2 !== undefined) at(1, 4, num(p.e2));
    for (let r = 2; r <= 1 + p.L; r++) at(r, 3, { f: 'B1', si: 'g' });
    for (let r = 2; r < 20; r++) at(r, 7, num(100 * (r + 1)));
    at(13, 3, num(1));
    at(13, 4, { f: '=D14' });
    at(14, 3, { f: p.form, si: 'g' });
    if (!p.simple) for (let i = 0; i < p.L; i++) at(i, 5, { f: `=INDIRECT("D${p.forward ? 3 + i : 2 + p.L - i}")` });
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    const t3: Cells = { 2: { 2: { f: '=Tab1!H3*2', si: 'h' }, 4: num(5) }, 4: { 2: { si: 'h' } }, 5: { 2: { f: 'B1', si: 'h' } }, 6: { 2: { f: '=Tab1!D2+1', si: 'h' } }, 8: { 2: { f: 'x', si: 'h' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
/** Lane E's acts (its `doN`/`doAct`): the host's commands on A; a peer's operation applied on A and B. */
type NAct =
    | { k: 'host'; sheet: string; row: number; col: number; cell: unknown }
    | { k: 'hostmulti'; sheet: string; row: number; col: number; cells: unknown[] }
    | { k: 'mvr'; from: string; to: string; r0: number; c0: number; r1: number; c1: number; tr: number; tc: number }
    | { k: 'insr' | 'insd' | 'dell' | 'delu'; sheet: string; row: number; col: number }
    | { k: 'struct'; id: string; kind: 0 | 3; at: number }
    | { k: 'undo' }
    | { k: 'rename'; id: string; name: string }
    | { k: 'peer'; op: Record<string, unknown> };
const RANGE_COMMANDS = { insr: InsertRangeMoveRightCommand.id, insd: InsertRangeMoveDownCommand.id, dell: DeleteRangeMoveLeftCommand.id, delu: DeleteRangeMoveUpCommand.id };
async function nAct(A: Side, B: Side, a: NAct): Promise<void> {
    switch (a.k) {
        case 'host':
            return void (await put(A.h, a.sheet, a.row, a.col, a.cell));
        case 'hostmulti':
            return void (await ex(A.h, SetRangeValuesCommand.id, { subUnitId: a.sheet, range: rng(a.row, a.col, a.row + a.cells.length - 1, a.col), value: Object.fromEntries(a.cells.map((c, i) => [a.row + i, { [a.col]: c }])) }));
        case 'mvr':
            return void (await ex(A.h, MoveRangeCommand.id, { subUnitId: a.from, fromSubUnitId: a.from, toSubUnitId: a.to, fromRange: rng(a.r0, a.c0, a.r1, a.c1), toRange: rng(a.tr, a.tc, a.tr + a.r1 - a.r0, a.tc + a.c1 - a.c0) }));
        case 'insr':
        case 'insd':
        case 'dell':
        case 'delu':
            return void (await ex(A.h, RANGE_COMMANDS[a.k], { subUnitId: a.sheet, range: rng(a.row, a.col) }));
        case 'struct':
            if (a.kind === 0) return void (await ex(A.h, InsertRowCommand.id, { subUnitId: a.id, range: rowsAt(a.at), direction: 0, cellValue: {} }));
            return void (await ex(A.h, RemoveColCommand.id, { subUnitId: a.id, range: { startRow: 0, endRow: 23, startColumn: a.at % 8, endColumn: a.at % 8, rangeType: 2 } }));
        case 'undo':
            return void (await ex(A.h, UndoCommand.id));
        case 'rename':
            return void (await ex(A.h, SetWorksheetNameCommand.id, { subUnitId: a.id, name: a.name }));
        case 'peer':
            pass(A, B);
            A.ed.apply([structuredClone(a.op) as unknown as Op]);
            B.ed.apply([structuredClone(a.op) as unknown as Op]);
    }
}
/** What differs between two models: a sheet's name or count, or a cell (by its content), up to 6. */
function modelChanges(x: Book, y: Book): string[] {
    const out: string[] = [];
    if (digestBook(x) === digestBook(y)) return out;
    for (const id of new Set([...x.order, ...y.order])) {
        const [a, b] = [x.sheets.get(id), y.sheets.get(id)];
        if (!a || !b) out.push(`${id} ${a ? 'removed' : 'inserted'}`);
        else {
            if (JSON.stringify(a.props) !== JSON.stringify(b.props) || a.rowCount !== b.rowCount || a.colCount !== b.colCount) out.push(`${id} props or counts`);
            if (JSON.stringify([...a.rows, ...a.cols, ...a.merges]) !== JSON.stringify([...b.rows, ...b.cols, ...b.merges])) out.push(`${id} rows, columns or merges`);
            for (const r of new Set([...a.cells.keys(), ...b.cells.keys()]))
                for (const c of new Set([...(a.cells.get(r)?.keys() ?? []), ...(b.cells.get(r)?.keys() ?? [])]))
                    if (JSON.stringify(a.cells.get(r)?.get(c)) !== JSON.stringify(b.cells.get(r)?.get(c))) out.push(`${id}!${r},${c}`);
        }
    }
    if (JSON.stringify([...x.opaque]) !== JSON.stringify([...y.opaque]) || JSON.stringify(x.props) !== JSON.stringify(y.props)) out.push('the book');
    return out.slice(0, 6);
}
const OFFSET_HEAD = '=OFFSET(H15,N(D14)-1,0)';
const IF_HEAD = '=IF(N(D14)=N(E14),H15,5)';
const headBy = (form: string): NAct => ({ k: 'peer', op: { t: 'cells.set', sheet: 's1', cells: { 14: { 3: { c: { f: form, si: 'g' } } } } } });
describe("R26A-E5 (lane E's final record): its shrunk seeds the round-26 code cured, replayed in its n01 world (no array)", () => {
    const CASES: Array<[string, NWorld, NAct[]]> = [
        // (a) R26A-E1, the range-command form (REQ-AD234): a range command that moves no cell beside the chain
        ['E1 seed 29043: a move of empty cells from Tab3 to Tab2, then InsertRangeMoveRight at Tab2 (15,4)', { L: 7, v0: 1, e2: 3, forward: false, form: OFFSET_HEAD }, [{ k: 'mvr', from: 's3', to: 's2', r0: 1, c0: 3, r1: 3, c1: 3, tr: 9, tc: 3 }, { k: 'insr', sheet: 's2', row: 15, col: 4 }]],
        ['E1 seed 29208: a move of Tab1 (2,2) to Tab2 (13,7), then DeleteRangeMoveLeft at Tab1 (1,3)', { L: 7, v0: 1, e2: 3, forward: false, form: OFFSET_HEAD }, [{ k: 'mvr', from: 's1', to: 's2', r0: 2, c0: 2, r1: 2, c1: 2, tr: 13, tc: 7 }, { k: 'dell', sheet: 's1', row: 1, col: 3 }]],
        ["E1 seed 29722: a peer writes g's formula cell `=OFFSET(…)`, then a move of the empty Tab1 (6,5) to (0,3)", { L: 5, v0: 2, forward: false, form: '=H15' }, [headBy(OFFSET_HEAD), { k: 'mvr', from: 's1', to: 's1', r0: 6, c0: 5, r1: 6, c1: 5, tr: 0, tc: 3 }]],
        ['E1 seed 29728: a move of Tab3 (3..4,7) to Tab2 (14,7), then InsertRangeMoveRight at Tab1 (14,3)', { L: 5, v0: 2, forward: false, form: OFFSET_HEAD }, [{ k: 'mvr', from: 's3', to: 's2', r0: 3, c0: 7, r1: 4, c1: 7, tr: 14, tc: 7 }, { k: 'insr', sheet: 's1', row: 14, col: 3 }]],
        [
            "E1 seed 29754: the host writes {si:g} and `=D2`, moves g's formula cell to Tab2, a peer writes a text member, the host writes g's formula cell again, InsertRangeMoveDown at Tab3 (15,5)",
            { L: 6, v0: 1, e2: 0, forward: false, form: '=SUM(H15:H17)' },
            [{ k: 'hostmulti', sheet: 's1', row: 3, col: 3, cells: [{ si: 'g' }, { f: '=D2' }] }, { k: 'mvr', from: 's1', to: 's2', r0: 14, c0: 3, r1: 15, c1: 3, tr: 1, tc: 7 }, { k: 'peer', op: { t: 'cells.set', sheet: 's1', cells: { 1: { 3: { c: { f: 'B1', si: 'g' } } } } } }, { k: 'host', sheet: 's1', row: 14, col: 3, cell: { f: '=SUM(H15:H17)', si: 'g' } }, { k: 'insd', sheet: 's3', row: 15, col: 5 }],
        ],
        [
            'E1 seed 30102 (N01_SIMPLE=1: no INDIRECT readers): column H removed, a write of three cells, a text member written, InsertRangeMoveDown at Tab1 (15,2)',
            { L: 7, v0: 2, forward: false, form: '=SUM(H15:H17)', simple: true },
            [{ k: 'struct', id: 's1', kind: 3, at: 7 }, { k: 'hostmulti', sheet: 's1', row: 2, col: 3, cells: [num(2), { f: '=D2' }, { si: 'g' }] }, { k: 'host', sheet: 's1', row: 1, col: 3, cell: { f: 'B1', si: 'g' } }, { k: 'insd', sheet: 's1', row: 15, col: 2 }],
        ],
        // (b) R26A-E1, the hostmulti same-value form (REQ-AD234): Tab2!A1 written with the 3 it holds, last
        [
            'E1 seed 29271: Tab2!A1 = 3, a row inserted at 1, a write of three cells, a peer writes a text member and a formula of g, Tab2!A1 = 3 again',
            { L: 3, v0: 1, forward: false, form: '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)' },
            [{ k: 'host', sheet: 's2', row: 0, col: 0, cell: num(3) }, { k: 'struct', id: 's1', kind: 0, at: 0 }, { k: 'hostmulti', sheet: 's1', row: 1, col: 3, cells: [{ v: 7, t: 2, f: null, si: null }, num(2), { f: 'B1', si: 'g' }] }, { k: 'peer', op: { t: 'cells.set', sheet: 's1', cells: { 1: { 3: { c: { f: 'B1', si: 'g' } } }, 2: { 3: { c: { f: '=H15*2', si: 'g' } } } } } }, { k: 'host', sheet: 's2', row: 0, col: 0, cell: num(3) }],
        ],
        // (c) lane E's QE3 seeds (A and B alike, both apart from a joiner and the fresh Univer before round 26)
        [
            "QE3 seed 29261: a write of three cells of g, a peer writes g's formula cell `=IF(…)`, Tab1 renamed to its own name",
            { L: 4, v0: 0, e2: 0, forward: false, form: '=INDIRECT("H"&(ROW()))' },
            [{ k: 'hostmulti', sheet: 's1', row: 2, col: 3, cells: [{ v: 7, t: 2, f: null, si: null }, { f: 'B1', si: 'g' }, { si: 'g' }] }, headBy(IF_HEAD), { k: 'rename', id: 's1', name: 'Tab1' }],
        ],
        ["QE3 seed 29279: Tab2!A1 = 3, a peer writes g's formula cell `=OFFSET(…)`, the host's undo", { L: 6, v0: 1, forward: false, form: '=H15' }, [{ k: 'host', sheet: 's2', row: 0, col: 0, cell: num(3) }, headBy(OFFSET_HEAD), { k: 'undo' }]],
        [
            "QE3 seed 29817: a peer inserts a row at 4, the host writes {si:g} at D2 and a text member over D4 with D5 cleared, a peer writes {si:h} on Tab3",
            { L: 7, v0: 2, e2: 3, forward: false, form: '=CHOOSE(IF(N(D14)>1,1,2),H15,D14)' },
            [{ k: 'peer', op: { t: 'rows.insert', sheet: 's1', at: 3, n: 1 } }, { k: 'host', sheet: 's1', row: 1, col: 3, cell: { si: 'g' } }, { k: 'hostmulti', sheet: 's1', row: 3, col: 3, cells: [{ f: 'B1', si: 'g' }, { f: null, si: null }] }, { k: 'peer', op: { t: 'cells.set', sheet: 's3', cells: { 4: { 2: { c: { si: 'h' } } } } } }],
        ],
        ["QE3 seed 29832: a peer writes g's formula cell `=IF(…)`, the host writes 1 over the text member D6, undo", { L: 5, v0: 0, e2: 3, forward: false, form: '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)' }, [headBy(IF_HEAD), { k: 'host', sheet: 's1', row: 5, col: 3, cell: num(1) }, { k: 'undo' }]],
        [
            "QE3 seed 29856: Tab2!A1 = 2, a move of Tab1 H5 to Tab2 (13,7), a peer writes g's formula cell `=IF(…)`, Tab2!A1 = 1",
            { L: 4, v0: 1, e2: 3, forward: false, form: '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,H16)' },
            [{ k: 'host', sheet: 's2', row: 0, col: 0, cell: num(2) }, { k: 'mvr', from: 's1', to: 's2', r0: 4, c0: 7, r1: 4, c1: 7, tr: 13, tc: 7 }, headBy(IF_HEAD), { k: 'host', sheet: 's2', row: 0, col: 0, cell: num(1) }],
        ],
    ];
    for (const [name, w, acts] of CASES) {
        it(name, async () => {
            const A = joiner(nBook(w), 'A');
            const B = joiner(nBook(w), 'B');
            await rest(A.h, B.h);
            expect((await check(A, B)).filter(present), 'present clients alike before').toEqual([]);
            let before = cloneBook(A.ed.model);
            for (const a of acts) {
                before = cloneBook(A.ed.model);
                await nAct(A, B, a);
                await settle(A, B);
            }
            const changed = modelChanges(before, A.ed.model);
            const diffs = await check(A, B);
            console.log(`R26 E5 ${name}: the last act changed ${changed.join(', ') || 'nothing in the model'} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
        }, 300_000);
    }
    // (d) R26A-E4 (lane C's c02 seed 11075): a peer writes a text member, the host merges cells over it
    it("E4, c02 seed 11075: a peer writes the text member {f:'B1', si:'a'} at Tab1 (1,7), the host merges Tab1 (2..3, 7..8) (no array)", async () => {
        const A = joiner(c02Book(), 'A');
        const B = joiner(c02Book(), 'B');
        await rest(A.h, B.h);
        for (const [sheet, cells] of C02_SETUP) {
            A.ed.apply([cellsOp(sheet, cells)]);
            B.ed.apply([cellsOp(sheet, cells)]);
            await settle(A, B);
        }
        const member = cellsOp('s1', { 1: { 7: { f: 'B1', si: 'a' } }, 17: { 7: { v: 'x', t: 1 } } });
        A.ed.apply([structuredClone(member)]);
        B.ed.apply([structuredClone(member)]);
        expect((await check(A, B)).filter(present), 'present clients alike after the peer write').toEqual([]);
        await ex(A.h, AddWorksheetMergeCommand.id, { subUnitId: 's1', selections: [rng(2, 7, 3, 8)], defaultMerge: true });
        const diffs = await check(A, B);
        const at = (h: Headless) => `${String(shown(h, 's2', 3, 3))}/${String(shown(h, 's2', 5, 8))}`;
        console.log(`R26 E5 E4 c02 11075: 'Tab 2' D4/I6 A ${at(A.h)} B ${at(B.h)} | ${diffs.join(' ; ') || 'agree'}`);
        expect(diffs).toEqual([]);
    }, 300_000);
});

