/**
 * Round 28 (fix ad28): the regression and family tests of the round-28 review's findings, undo policy 'structure', in a
 * world without an array formula and one with one (REQ-AD122: a run at rest after every edit). After every step the
 * author, the peer, a joiner made from the model and a fresh Univer of the model (the oracle) are compared at rest; a
 * bare Univer given the host's commands is logged next to them.
 *
 *  - R28A-A1 (lane A, lane D's R28A-D1; the same cause as R27A-E1): REQ-AD239's gate of round 27 held "the completion adds
 *    no calculation to one that computes nothing" only for a calculation whose argument named cells. A count set and set
 *    back within one tick, a sheet moved and moved back (two `sheet.move` go out), a count set to the value it has, and a
 *    host's own engine trigger with any other kind of dirt name the unit's references or other maps: the engine selects no
 *    formula in them (its reference context is the one of its last calculation), the completion made it compute the text
 *    members, and the engine wrote the records of its address functions' pre-calculation (ASM-AD169): FOLLOWUP-E1's D6 0
 *    on the author (or both), 500 on the bare Univers, a joiner and the oracle. Now (REQ-AD239 as corrected, REQ-AD240,
 *    ASM-AD184, ASM-AD185): the members join the engine's own selection of the calculation, only when it selects at least
 *    one formula, as the engine adds trees for dirty ranges. Every path from the oracle's state below; the paths where the
 *    engine selects by itself (a kept move or count change, a volatile reader, a trigger with iterating units) are still
 *    completed (R27A-A1's readers agree with the oracle); a randomised check in FOLLOWUP-E1's world and R27A-A1's (fixed
 *    seeds); a drift check of the join against the engine's own selection when the members are dirty ranges from the
 *    start. `watchReads` with a fake generator (the join, the exclusions, the array pass, the fallback, (iii)'s records)
 *    is in `adapters.r28.join.test.ts`.
 *  - LIM-AD82's round-27 part (the count set and back in LIM-AD77's state healed the author alone) is gone: every client
 *    and both bare Univers show nothing (pinned; `adapters.r27.test.ts` "LIM-AD82" and `adapters.r26.test.ts` changed).
 *  - R28A-A2 (lane A; FOLLOWUP-A2; the same cause as R27A-A2): a formula cell whose `si` is there and no formula id
 *    (`""`, a number, a boolean): the engine computes it as a plain formula and records no `si`, the sheets plugin drops its
 *    result by the `si` half of its test (ASM-AD186): a text member to every reader (LIM-AD73), which REQ-AD234 did not
 *    complete (it looked at members and their `f` only). Now one predicate, the plugin's whole test on what the engine
 *    records (`dropsResult`, REQ-AD241), for REQ-AD234 and REQ-AD229. Its shapes, both timings in both role assignments,
 *    the controls, and the siblings (a text member, a group's formula cell, an array's anchor, a cell a peer writes over or
 *    clears, an `si` that names no group, a value an undo puts back); a drift check of the predicate against the plugin.
 *  - R28A-C1 (lane C; FOLLOWUP-C1; LIM-AD77 (iv), 10 LIM-241; pinned): a style on a text member, a peer's write over it,
 *    then the host's undo, which writes the whole member back: the receiver shows nothing, as its bare Univer; the author,
 *    a joiner and a reload show the value.
 *  - R28A-A1's further forms: lane D's (FOLLOWUP-D2: a sheet moved and moved back, or moved and undone, by the host in one
 *    tick; a peer's two `sheet.move` in one apply) and lane E's (FOLLOWUP-A1E: seed 62444, the OFFSET head written, D3
 *    cleared, a count set to the one it has), with their controls.
 *  - R28A-E1 (FOLLOWUP-RE1, RE1b, RE1c; a recurrence of R27A-E1; REQ-AD239 (iii), REQ-AD243): after a reorder, a write the
 *    completion takes part in computed a member from the engine's own wrong record (D6) and carried it to every present
 *    client. Now the formulas whose record is not their cell's value and that what the completion adds reads join the
 *    calculation. The host's and a peer's writes, with and without an ordinary reader, the controls, and a randomised
 *    check (fixed seeds); what is left at D6 is the bare Univer's own (LIM-AD85).
 *  - R28A-E3 (a regression from ad27; REQ-AD224, REQ-AD242): a write that keeps a cell's `f` and takes its `si` was taken
 *    for no change of the cell's formula; a cell's formula identity is `(f, si)` everywhere (`sameFormula`).
 *  - R28A-C2, FOLLOWUP-C2b (REQ-AD90, REQ-AD224 as corrected): values taken from members or by the author's compensation
 *    are put back when the tick leaves the cell as it was. R28A-F1 (REQ-AD235): a flush while a mutation is in flight
 *    keeps the tick's notes, here and through real Sessions (FOLLOWUP-F1b).
 *  - Pins: R28A-B1 (LIM-AD83), lane D's QD1 (LIM-AD85, on D7: F1 is now cured); R28A-B2's pin of the first form of this
 *    round is replaced by the stricter assertion that every present client is on the oracle.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Workbook } from '@univerjs/core';
import type { Headless } from '../../testkit/src/headless';
import { RedoCommand, UndoCommand } from '@univerjs/core';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { ClearSelectionAllCommand, ClearSelectionContentCommand, ClearSelectionFormatCommand, DeleteRangeMoveUpCommand, InsertDefinedNameCommand, InsertRangeMoveDownCommand, InsertRowCommand, InsertSheetCommand, MoveRangeCommand, RemoveRowCommand, RemoveSheetCommand, ReorderRangeCommand, SetBorderBasicCommand, SetRangeValuesCommand, SetStyleCommand, SetWorkbookNameCommand, SetWorksheetColumnCountCommand, SetWorksheetHideCommand, SetWorksheetNameCommand, SetWorksheetOrderCommand, SetWorksheetRowCountCommand, SetWorksheetShowCommand } from '@univerjs/sheets';
import { afterEach, describe, expect, it } from 'vitest';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { ModelEditor, readBook, Session, UniverEditor } from '../src/index';
import { dropsResult, MEMBER_COLUMNS, recorded, recordedNow, textMembersOf } from '../src/univer/engine';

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
/**
 * What a Univer holds as a book, with the model's fingerprint chains of `exclusive` operations (02 §4.8, a defined name
 * included), which the model alone keeps and no Univer state holds: compared whole otherwise.
 */
function univerBook(s: Side): Book {
    const b = readBook(s.h);
    for (const [k, v] of s.ed.model.opaque) b.opaque.set(k, v);
    return b;
}
async function compareSides(sides: Side[], max = 3, oracle = true): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(univerBook(s)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    const { h: o } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), max)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        if (oracle) for (const d of shownDiff(os, shownState(s.h), max)) out.push(`stable~${s.name} ${d}`);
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

const TRIGGER = 'formula.mutation.set-trigger-formula-calculation-start';
const SRV = 'sheet.mutation.set-range-values';
const ex = (h: Headless, id: string, params?: Record<string, unknown>) => h.commands.executeCommand(id, params ? { unitId: 'wb', ...params } : undefined);
const sx = (h: Headless, id: string, params?: Record<string, unknown>) => h.commands.syncExecuteCommand(id, params ? { unitId: 'wb', ...params } : undefined);
const rng = (r0: number, c0: number, r1 = r0, c1 = c0) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const put = (h: Headless, sheet: string, r: number, c: number, cell: unknown) => ex(h, SetRangeValuesCommand.id, { subUnitId: sheet, range: rng(r, c), value: { [r]: { [c]: cell } } });
const shown = (h: Headless, sheet: string, r: number, c: number): unknown => (h.instances.getUnit<Workbook>('wb') as unknown as { getSheetBySheetId(id: string): { getCell(r: number, c: number): { v?: unknown } | null } | null } | null)?.getSheetBySheetId(sheet)?.getCell(r, c)?.v ?? null;
const rawCell = (h: Headless, sheet: string, r: number, c: number): unknown => (h.instances.getUnit<Workbook>('wb') as unknown as { getSheetBySheetId(id: string): { getCellMatrix(): { getValue(r: number, c: number): unknown } } | null } | null)?.getSheetBySheetId(sheet)?.getCellMatrix().getValue(r, c) ?? null;
const num = (v: number) => ({ v, t: 2 });
const cellsOp = (sheet: string, cells: Cells): Op => ({ t: 'cells.set', sheet, cells: Object.fromEntries(Object.entries(cells).map(([r, row]) => [r, Object.fromEntries(Object.entries(row).map(([c, x]) => [c, { c: x }]))])) }) as unknown as Op;
const moveOp = (sheet: string, to: number): Op => ({ t: 'sheet.move', sheet, to }) as unknown as Op;
const order = (h: Headless, sheet: string, to: number) => ex(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: to });
const fullCalc = (h: Headless) => h.commands.syncExecuteCommand(TRIGGER, { forceCalculation: true });
/** the engine's own trigger mutation (public in 1.6.3) with one kind of dirt: what a host may execute itself */
const trigger = (h: Headless, dirt: Record<string, unknown>) => h.commands.syncExecuteCommand(TRIGGER, { forceCalculation: false, dirtyRanges: [], dirtyNameMap: {}, dirtyDefinedNameMap: {}, dirtyUnitFeatureMap: {}, dirtyUnitOtherFormulaMap: {}, clearDependencyTreeCache: {}, ...dirt });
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
/**
 * The steps from the load (the oracle's state), each followed by `check`; the first difference, '' when none. `after`,
 * when given, is called after each step's check with the parties and the step's name (assertions on the bare Univer).
 */
async function steps(world: () => Book, list: Step[], log: (A: Side, B: Side, b: Headless) => string, tag: string, after?: (name: string, s: { A: Side; B: Side; b: Headless }) => Promise<void>): Promise<string> {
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
        await after?.(name, { A, B, b });
    }
    console.log(`R28 ${tag} | ${out.join(' | ')} | ${first ? 'FIRST ' + first : 'agree'}`);
    return first;
}

// ---- R28A-A1: FOLLOWUP-E1's world, every path from the oracle's state ----
/**
 * FOLLOWUP-E1's world as the reorder of R27A-E1 leaves it, loaded as it is (`adapters.r27.test.ts` `e1Book(true)`, the
 * coordinator's p01 `e1World`): Tab1 F1 `=INDIRECT("D7")`, H5 = 500, D6 the plain formula `=OFFSET(H6,N(D5)-1,0)` (500),
 * the text member D7 `{f:'B1', si:'g'}`, the group's head D15 `=OFFSET(H15,N(D14)-1,0)`; Tab2 and Tab3 empty. Any
 * calculation that computes a formula writes the pre-calculation's record D6 = 0 (ASM-AD169; LIM-AD85, the engine's own);
 * one that computes none writes nothing. `array`: `=SEQUENCE(2)` at Tab3 A21.
 */
function e1World(array = false, extra: Cells = {}): Book {
    const mem = { f: 'B1', si: 'g' };
    const t1: Cells = { 0: { 5: { f: '=INDIRECT("D7")' } }, 4: { 7: num(500) }, 5: { 3: { f: '=OFFSET(H6,N(D5)-1,0)' } }, 6: { 3: mem }, 14: { 3: { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' } } };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (t1[Number(r)] ??= {})[Number(c)] = x;
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', {}], ['s3', 'Tab3', array ? { 20: { 0: { f: '=SEQUENCE(2)' } } } : {}]]);
}
const d6Log = (A: Side, B: Side, b: Headless) => `D6 A ${String(shown(A.h, 's1', 5, 3))} B ${String(shown(B.h, 's1', 5, 3))} bare ${String(shown(b, 's1', 5, 3))}`;
const rows = (sheet: string, n: number) => (h: Headless) => sx(h, SetWorksheetRowCountCommand.id, { subUnitId: sheet, rowCount: n });
const cols = (sheet: string, n: number) => (h: Headless) => sx(h, SetWorksheetColumnCountCommand.id, { subUnitId: sheet, columnCount: n });
const both = (...xs: Array<(h: Headless) => unknown>) => (h: Headless) => {
    for (const x of xs) x(h);
};

/** R28A-A1's shapes (lane A's and lane D's, the coordinator's p01) and every other path from the oracle's state the round found */
const A1_PATHS: Step[] = [
    host('control: the host writes J10 = 1 (cells nothing reads; round 27 gated it)', (h) => put(h, 's1', 9, 9, num(1))),
    host("Tab2's row count 24 -> 30 -> 24 in one tick (nothing goes out)", both(rows('s2', 30), rows('s2', 24))),
    host("Tab3's column count 14 -> 20 -> 14 in one tick", both(cols('s3', 20), cols('s3', 14))),
    host("Tab1's row count 24 -> 30 -> 24 in one tick", both(rows('s1', 30), rows('s1', 24))),
    host("Tab1's column count 14 -> 20 -> 14 in one tick", both(cols('s1', 20), cols('s1', 14))),
    // lane D's forms (FOLLOWUP-D1): a count set to the value it has, on the sheet of the readers and on another one
    host("Tab1's row count set to the 24 it has (lane D's rows-same)", rows('s1', 24)),
    host("Tab2's row count set to the 24 it has (lane D's rows-same)", rows('s2', 24)),
    host("Tab1's column count set to the 14 it has (lane D's cols-same)", cols('s1', 14)),
    host("Tab3's column count set to the 14 it has (lane D's cols-same)", cols('s3', 14)),
    host('Tab3 to the front and back in one tick (two `sheet.move` go out)', both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 2 }))),
    host('Tab1 to the end and back in one tick', both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's1', order: 2 }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's1', order: 0 }))),
    host('Tab3 to the front, undone in the same tick', both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }), (h) => sx(h, UndoCommand.id))),
    // FOLLOWUP-D2 (lane D's d54 `sheet-move-undo`): Tab2 to the front, undone in the same tick
    host('Tab2 to the front, undone in the same tick (lane D\'s sheet-move-undo)', both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's2', order: 0 }), (h) => sx(h, UndoCommand.id))),
    host("Tab2's row count 24 -> 30, undone in the same tick", both(rows('s2', 30), (h) => sx(h, UndoCommand.id))),
    host('Tab2 hidden and shown in one tick', both((h) => sx(h, SetWorksheetHideCommand.id, { subUnitId: 's2' }), (h) => sx(h, SetWorksheetShowCommand.id, { subUnitId: 's2' }))),
    host('Tab2 renamed and back in one tick (REQ-AD235)', both((h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's2', name: 'Other' }), (h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's2', name: 'Tab2' }))),
    host('a defined name no formula uses (an `exclusive` op goes out; lane A\'s p01c, pre-existing)', (h) => ex(h, InsertDefinedNameCommand.id, { id: 'n1', name: 'Zed', formulaOrRefString: 'Tab2!$A$1' })),
    host('control: Tab2 renamed and kept (a full calculation, REQ-AD93)', (h) => sx(h, SetWorksheetNameCommand.id, { subUnitId: 's2', name: 'Other' })),
    host('control: the workbook renamed (REQ-AD134)', (h) => sx(h, SetWorkbookNameCommand.id, { name: 'Zed' })),
    host('control: a sheet inserted at the end (a full calculation, REQ-AD93)', (h) => ex(h, InsertSheetCommand.id, { index: 3, sheet: { id: 's9', name: 'Tab9' } })),
    host("control: Tab2's row count 24 -> 30 kept (rows.insert goes out: a full calculation, REQ-AD102)", rows('s2', 30)),
];
const A1_PEER: Step[] = [
    peerStep('a peer moves Tab3 to the front and back (two `sheet.move` in one apply)', [moveOp('s3', 0), moveOp('s3', 2)], both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 2 }))),
    // FOLLOWUP-D2 (lane D's d62b): the other two-op batch, Tab1 to the end and back
    peerStep('a peer moves Tab1 to the end and back (two `sheet.move` in one apply; lane D\'s d62b)', [moveOp('s1', 2), moveOp('s1', 0)], both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's1', order: 2 }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's1', order: 0 }))),
    peerStep('a peer inserts rows at the end of Tab2 and removes them (one apply)', [{ t: 'rows.insert', sheet: 's2', at: 24, n: 4 } as unknown as Op, { t: 'rows.remove', sheet: 's2', at: 24, n: 4 } as unknown as Op]),
    peerStep('a peer hides Tab2 and shows it (one apply)', [{ t: 'sheet.set', sheet: 's2', props: { hidden: 1 } } as unknown as Op, { t: 'sheet.set', sheet: 's2', props: { hidden: 0 } } as unknown as Op]),
    peerStep('control: a peer writes J10 = 1', [cellsOp('s1', { 9: { 9: num(1) } })], (h) => put(h, 's1', 9, 9, num(1))),
];

describe('R28A-A1 (REQ-AD239 as corrected, REQ-AD240; ASM-AD184, ASM-AD185): a calculation the engine selects no formula in computes none with the completion, whatever its argument names; in FOLLOWUP-E1\'s world every party agrees at rest after every path from the oracle\'s state', () => {
    for (const [wname, array] of WORLDS) {
        for (const step of [...A1_PATHS, ...A1_PEER]) {
            it(`${step[0]} [${wname}]`, async () => {
                const first = await steps(() => e1World(array), [step], d6Log, `A1 ${step[0]} [${wname}]`);
                expect(first).toBe('');
            }, 120_000);
        }
    }
    // the host's own engine trigger (`SetTriggerFormulaCalculationStartMutation`, public in 1.6.3) with each kind of dirt:
    // the engine's own selection decides; the author shows what the bare author given the same trigger shows
    const DIRT: Array<[string, Record<string, unknown>, boolean]> = [
        ['the unit\'s references only (`dirtyReferenceUnits`, nothing changed)', { dirtyReferenceUnits: ['wb'] }, true],
        ['a defined name no formula uses (`dirtyDefinedNameMap`)', { dirtyDefinedNameMap: { wb: { NoSuchName: '1' } } }, true],
        ['a feature that is not there (`dirtyUnitFeatureMap`)', { dirtyUnitFeatureMap: { wb: { s1: { nofeature: true } } } }, true],
        ['other formulas that are not there (`dirtyUnitOtherFormulaMap`)', { dirtyUnitOtherFormulaMap: { wb: { s1: { noformula: true } } } }, true],
        ['a super table that is not there (`dirtySuperTableMap`)', { dirtySuperTableMap: { wb: { NoTable: '1' } } }, true],
        ['the empty Tab3 by name (`dirtyNameMap`)', { dirtyNameMap: { wb: { s3: 'Tab3' } } }, true],
        ['Tab2\'s dependency trees cleared (`clearDependencyTreeCache`)', { clearDependencyTreeCache: { wb: { s2: '1' } } }, true],
        ['cells nothing reads (`dirtyRanges` J10)', { dirtyRanges: [{ unitId: 'wb', sheetId: 's1', range: rng(9, 9) }] }, true],
        ['the engine selects every formula by itself: iterating units (`dirtyIterationUnits`; LIM-AD85, the engine\'s own)', { dirtyIterationUnits: ['wb'] }, false],
        ['the engine selects D6 by itself: D5, which D6 reads (`dirtyRanges`)', { dirtyRanges: [{ unitId: 'wb', sheetId: 's1', range: rng(4, 3) }] }, false],
    ];
    for (const [dname, dirt, quiet] of DIRT) {
        it(`a host's own engine trigger naming ${dname}: the author shows what the bare author shows${quiet ? '; every party agrees with the oracle' : ''} [no array]`, async () => {
            const A = joiner(e1World(), 'A');
            const B = joiner(e1World(), 'B');
            const b = bare(e1World());
            await rest(A.h, B.h, b);
            expect(await check(A, B)).toEqual([]);
            trigger(A.h, dirt);
            trigger(b, dirt);
            await rest(A.h, b);
            await turn();
            await rest(A.h, b);
            const got = [shown(A.h, 's1', 5, 3), shown(b, 's1', 5, 3), shown(A.h, 's1', 0, 5), shown(b, 's1', 0, 5)];
            const diffs = await check(A, B);
            console.log(`R28 A1 trigger ${dname} | D6 A ${String(got[0])} bare ${String(got[1])} F1 A ${String(got[2])} bare ${String(got[3])} B ${String(shown(B.h, 's1', 5, 3))} | ${diffs.join(' ; ') || 'agree'}`);
            expect([got[0], got[2]]).toEqual([got[1], got[3]]);
            if (quiet) {
                expect(got[0]).toBe(500);
                expect(diffs).toEqual([]);
            }
        }, 120_000);
    }
});

// ---- R28A-A1, lane E's form (FOLLOWUP-A1E; lane E's x01 seed 62444, shrunk to three acts): no reorder ----
/**
 * Lane E's n-world of seed 62444 (`coord-r28e/n-common.ts` `world`, its draws L = 5, D2 = 0, `forward`, the head's
 * formula `=H15*2`): Tab1 D2 = 0, E2:E7 `=D2`..`=D7`, the text members D3:D7 `{f:'B1', si:'g'}`, H3:H20 = 300..2000,
 * D14 = 1, E14 `=D14`, the head D15 `=H15*2` with H15 = 1500, F1:F5 `=INDIRECT("D3")`..`=INDIRECT("D7")`; Tab2 A1 = 1,
 * B1 `=A1*2`; Tab3's group h (C3 `=Tab1!H3*2`, C5 `{si:'h'}`, C6 `{f:'B1', si:'h'}`, C7 `=Tab1!D2+1`, C9 `{f:'x',
 * si:'h'}`) and E3 = 5. `array`: `=SEQUENCE(2)` at Tab2 J1 (lane E's N01_ARRAY).
 */
function a1eWorld(array = false): Book {
    const t1: Cells = { 1: { 3: num(0) } };
    const at1 = (r: number, c: number, x: unknown) => ((t1[r] ??= {})[c] = x);
    for (let r = 1; r <= 6; r++) at1(r, 4, { f: `=D${r + 1}` });
    for (let r = 2; r <= 6; r++) at1(r, 3, { f: 'B1', si: 'g' });
    for (let r = 2; r < 20; r++) at1(r, 7, num(100 * (r + 1)));
    at1(13, 3, num(1));
    at1(13, 4, { f: '=D14' });
    at1(14, 3, { f: '=H15*2', si: 'g' });
    at1(14, 7, num(1500));
    for (let i = 0; i < 5; i++) at1(i, 5, { f: `=INDIRECT("D${3 + i}")` });
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    if (array) t2[0]![9] = { f: '=SEQUENCE(2)' };
    const t3: Cells = { 2: { 2: { f: '=Tab1!H3*2', si: 'h' }, 4: num(5) }, 4: { 2: { si: 'h' } }, 5: { 2: { f: 'B1', si: 'h' } }, 6: { 2: { f: '=Tab1!D2+1', si: 'h' } }, 8: { 2: { f: 'x', si: 'h' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
const a1eLog = (A: Side, B: Side, b: Headless) => {
    const f = (h: Headless) => JSON.stringify([0, 1, 2, 3, 4].map((r) => shown(h, 's1', r, 5)));
    return `F1:F5 A ${f(A.h)} B ${f(B.h)} bare ${f(b)}`;
};
describe('R28A-A1, lane E\'s form (FOLLOWUP-A1E; REQ-AD239 (ii)): in lane E\'s n-world of seed 62444, no reorder and no peer: the host writes the OFFSET head D15, clears D3, then sets a count of Tab3 to the one it has (or moves Tab3 away and back) in one tick; the engine selects nothing, the completion adds nothing: every party agrees with the oracle and the bare Univer (round 28\'s main: A F1 300, the rest 0)', () => {
    const LAST: Step[] = [
        host("Tab3's row count set to the 24 it has", rows('s3', 24)),
        host("Tab3's column count set to the 14 it has", cols('s3', 14)),
        host('Tab3 to the front and back in one tick', both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 2 }))),
    ];
    for (const [wname, array] of WORLDS) {
        for (const last of LAST) {
            it(`${last[0]} [${wname}]`, async () => {
                const list: Step[] = [
                    host("D15 {f:'=OFFSET(H15,N(D14)-1,0)', si:'g'}", (h) => put(h, 's1', 14, 3, { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' })),
                    host('D3 cleared', (h) => put(h, 's1', 2, 3, { f: null, si: null, v: null })),
                    last,
                ];
                const first = await steps(() => a1eWorld(array), list, a1eLog, `A1E ${last[0]} [${wname}]`);
                expect(first).toBe('');
            }, 120_000);
        }
    }
});

// ---- R28A-A1, lane E's second no-reorder form (FOLLOWUP-EF §1: y01 seed 63895, Y01_EXTRA=0; introduced by ad27) ----
/**
 * Lane E's n-world (`nWorld`, lane E's `n-common` `world` drawn from a seed) of seed 63895 (L 6, D2 = 1, E2 = 0, the readers F1:F6 `=INDIRECT("D3")` to
 * `=INDIRECT("D8")`, the text members D3:D8 `{f:'B1', si:'g'}`, the group's head D15 `=OFFSET(H15,N(D14)-1,0)`; Tab2 and
 * Tab3 as in seed 62444's world). The host clears the head D15; in the next tick it sets Tab2's row count to the 24 it
 * has: nothing goes out, the engine (a bare one too) selects no formula. Round 28's main: the completion made A alone
 * compute, F1:F5 A 300/0/400/0/600 where B, the fresh and the bare Univer show 0/400/0/600/0.
 */
function nWorld(L: number, v0: number, e2: number | undefined, forward: boolean, array: boolean): Book {
    const t1: Cells = { 1: { 3: num(v0) } };
    const at1 = (r: number, c: number, x: unknown) => ((t1[r] ??= {})[c] = x);
    for (let r = 1; r <= 1 + L; r++) at1(r, 4, { f: `=D${r + 1}` });
    if (e2 !== undefined) at1(1, 4, num(e2));
    for (let r = 2; r <= 1 + L; r++) at1(r, 3, { f: 'B1', si: 'g' });
    for (let r = 2; r < 20; r++) at1(r, 7, num(100 * (r + 1)));
    at1(13, 3, num(1));
    at1(13, 4, { f: '=D14' });
    at1(14, 3, { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' });
    at1(14, 7, num(1500));
    for (let i = 0; i < L; i++) at1(i, 5, { f: `=INDIRECT("D${forward ? 3 + i : 2 + L - i}")` });
    const t2: Cells = { 0: { 0: num(1), 1: { f: '=A1*2' } } };
    if (array) t2[0]![9] = { f: '=SEQUENCE(2)' };
    const t3: Cells = { 2: { 2: { f: '=Tab1!H3*2', si: 'h' }, 4: num(5) }, 4: { 2: { si: 'h' } }, 5: { 2: { f: 'B1', si: 'h' } }, 6: { 2: { f: '=Tab1!D2+1', si: 'h' } }, 8: { 2: { f: 'x', si: 'h' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
const y63895World = (array = false) => nWorld(6, 1, 0, true, array);
const fCol = (h: Headless) => [0, 1, 2, 3, 4, 5].map((r) => shown(h, 's1', r, 5));
describe('R28A-A1, lane E\'s second no-reorder form (FOLLOWUP-EF §1; REQ-AD239 (ii)): seed 63895, the host clears the OFFSET head D15, then sets a count of Tab2 to the one it has: the engine selects nothing, the completion adds nothing; A, B, the oracle and the bare Univer agree (round 28\'s main: A F1:F5 300/0/400/0/600, the rest 0/400/0/600/0)', () => {
    const LAST: Step[] = [
        host("Tab2's row count set to the 24 it has", rows('s2', 24)),
        host("Tab2's column count set to the 14 it has", cols('s2', 14)),
    ];
    for (const [wname, array] of WORLDS) {
        for (const last of LAST) {
            it(`${last[0]} [${wname}]`, async () => {
                const list: Step[] = [host('D15 cleared', (h) => sx(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(14, 3)] })), last];
                const first = await steps(() => y63895World(array), list, (A, B, b) => `F1:F6 A ${JSON.stringify(fCol(A.h))} B ${JSON.stringify(fCol(B.h))} bare ${JSON.stringify(fCol(b))}`, `63895 ${last[0]} [${wname}]`, async (_name, { A, B, b }) => {
                    // the present clients show what the bare Univer given the same commands shows (no array: the bare Univer is the reference)
                    if (!array) expect(fCol(A.h)).toEqual(fCol(b));
                    expect(fCol(A.h)).toEqual(fCol(B.h));
                });
                expect(first).toBe('');
            }, 120_000);
        }
    }
});

// ---- R28A-E1's acceptance (FOLLOWUP-EF §2): R27A-E1's original seed 41091, the full n-world, Y01_EXTRA=0 ----
/**
 * Seed 41091's n-world (L 5, D2 = 0, E2 = 0, the readers F1:F5 `=INDIRECT("D7")` to `=INDIRECT("D3")`). Act 1, one tick:
 * a background on the head D15, a `ReorderRange` of Tab1 rows 3..6 from column C, a row inserted on Tab2. Act 2, one
 * tick: the host writes D1 = 1 and clears it. Round 28's main and round 27's code: A 600 at F1, D7 and E7 where B, the
 * fresh and the bare Univer show 0; at D6 A and the bare Univer 0, B and the fresh Univer 500. Now every present client,
 * a joiner and the oracle agree; the bare Univer alone shows D6 0 (the engine's own record, LIM-AD85).
 */
describe('R28A-E1 acceptance (FOLLOWUP-EF §2; REQ-AD239 (iii), REQ-AD243): R27A-E1\'s seed 41091 in full: a background on D15, a reorder and a row inserted on Tab2 in one tick, then D1 written and cleared in one tick: every party agrees with the oracle at F1, D6, D7 and E7', () => {
    const at = (h: Headless) => [shown(h, 's1', 0, 5), shown(h, 's1', 5, 3), shown(h, 's1', 6, 3), shown(h, 's1', 6, 4)];
    for (const [wname, array] of WORLDS) {
        it(`seed 41091 [${wname}]`, async () => {
            const list: Step[] = [
                host('background on D15; Tab1 rows 3..6 from C reordered; a row inserted at 11 on Tab2 (one tick)', async (h) => {
                    sx(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(14, 3), style: { type: 'bg', value: { rgb: '#ff0000' } } });
                    sx(h, ReorderRangeCommand.id, { subUnitId: 's1', range: rng(2, 2, 5, 3), order: { 2: 5, 5: 2 } });
                    await ex(h, InsertRowCommand.id, { subUnitId: 's2', range: { startRow: 10, endRow: 10, startColumn: 0, endColumn: 13, rangeType: 1 }, direction: 0, cellValue: {} });
                }),
                host('D1 = 1 written and cleared (one tick)', both((h) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(0, 3), value: { 0: { 3: num(1) } } }), (h) => sx(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(0, 3)] }))),
            ];
            const first = await steps(() => nWorld(5, 0, 0, false, array), list, (A, B, b) => `F1,D6,D7,E7 A ${JSON.stringify(at(A.h))} B ${JSON.stringify(at(B.h))} bare ${JSON.stringify(at(b))}`, `41091 [${wname}]`, async (_name, { A, B }) => {
                expect(at(A.h)).toEqual(at(B.h));
            });
            expect(first).toBe('');
        }, 120_000);
    }
});

// ---- R28A-E1 (lane E's r28e01, r28e01v2, r28e01v3; FOLLOWUP-RE1, RE1b, RE1c; a recurrence of R27A-E1) ----
/**
 * Lane E's r28e01 workbook (the minimum of its y06, seven cells of the n-world of seed 41091): Tab1 F1
 * `=INDIRECT("D7")`, the text members D3 and D7 `{f:'B1', si:'g'}`, H6 = 600, the group's head D15
 * `=OFFSET(H15,N(D14)-1,0)`; Tab3 C6 `{f:'B1', si:'h'}` and C7 `=Tab1!D2+1`. `reader`: Tab2 A4 `=Tab1!M1*2` (lane E's
 * r28e01v3, an ordinary reader of a cell a write then names). `array`: `=SEQUENCE(2)` at Tab2 J1. Every test starts with
 * the host's ReorderRange of Tab1 C3:D6 (rows 3 and 6), after which every party agrees with the oracle.
 */
function re1World(array = false, reader = false): Book {
    const t1: Cells = { 0: { 5: { f: '=INDIRECT("D7")' } }, 2: { 3: { f: 'B1', si: 'g' } }, 5: { 7: num(600) }, 6: { 3: { f: 'B1', si: 'g' } }, 14: { 3: { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' } } };
    const t2: Cells = {};
    if (array) t2[0] = { 9: { f: '=SEQUENCE(2)' } };
    if (reader) t2[3] = { 0: { f: '=Tab1!M1*2' } };
    const t3: Cells = { 5: { 2: { f: 'B1', si: 'h' } }, 6: { 2: { f: '=Tab1!D2+1', si: 'h' } } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', t2], ['s3', 'Tab3', t3]]);
}
const REORDER = { subUnitId: 's1', range: rng(2, 2, 5, 3), order: { 2: 5, 5: 2 } };
const reorderStep = host('the host reorders Tab1 C3:D6 (rows 3 and 6)', (h) => ex(h, ReorderRangeCommand.id, REORDER));
const re1Log = (A: Side, B: Side, b: Headless) => {
    const f = (h: Headless) => JSON.stringify([shown(h, 's1', 0, 5), shown(h, 's1', 5, 3), shown(h, 's1', 6, 3)]);
    return `F1,D6,D7 A ${f(A.h)} B ${f(B.h)} bare ${f(b)}`;
};
const writeClear = (r: number, c: number) => both((h) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: num(1) } } }), (h) => sx(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(r, c)] }));
/** the bare Univer given the same commands differs from the oracle at D6 alone, or nowhere (LIM-AD85, the engine's own) */
const bareOnlyD6 = async (_name: string, { A, b }: { A: Side; B: Side; b: Headless }) => {
    const { h: o } = await stableFresh(cloneBook(A.ed.model));
    open.push(o);
    const d = shownDiff(shownState(o), shownState(b), 20);
    expect(d.filter((x) => !x.startsWith('s1!5,3:'))).toEqual([]);
};
describe('R28A-E1 (REQ-AD239 (iii), REQ-AD243; a recurrence of R27A-E1): after a reorder, a write the engine selects an address-function formula for (or that an ordinary formula reads) brings a calculation the completion takes part in; the member D7, which reads the engine\'s record of D6 (not what D6 shows), is computed with D6 computed in the same calculation: the author, the peer and a joiner agree with the oracle at rest; the bare Univer given the same commands differs from it at D6 alone (LIM-AD85)', () => {
    const CASES: Array<[string, boolean, Step[]]> = [
        ['writeClearD1: the host writes the empty D1 = 1 and clears it in one tick (nothing goes out; FOLLOWUP-RE1)', false, [host('D1 = 1 and cleared in one tick', writeClear(0, 3))]],
        ['writeD1: the host writes D1 = 1 (it goes out; FOLLOWUP-RE1b)', false, [host('D1 = 1', (h) => put(h, 's1', 0, 3, num(1)))]],
        ['peerWriteD1: a peer writes D1 = 1 (FOLLOWUP-RE1b)', false, [peerStep('peer D1 = 1', [cellsOp('s1', { 0: { 3: num(1) } })], (h) => put(h, 's1', 0, 3, num(1)))]],
        ['peerWriteClearD1: a peer writes D1 = 1, then clears it, in two passes (FOLLOWUP-RE1b)', false, [peerStep('peer D1 = 1', [cellsOp('s1', { 0: { 3: num(1) } })], (h) => put(h, 's1', 0, 3, num(1))), peerStep('peer clears D1', [cellsOp('s1', { 0: { 3: null } })], (h) => put(h, 's1', 0, 3, { v: null, t: null, f: null, si: null }))]],
        ['the M1 reader: a peer writes Tab1!M1 = 1, which Tab2!A4 `=Tab1!M1*2` reads (FOLLOWUP-RE1c)', true, [peerStep('peer M1 = 1', [cellsOp('s1', { 0: { 12: num(1) } })], (h) => put(h, 's1', 0, 12, num(1)))]],
        ['the M1 reader, the host\'s form: the host writes M1 = 1', true, [host('M1 = 1', (h) => put(h, 's1', 0, 12, num(1)))]],
        ['control: a peer writes M1 = 1 and nothing reads it (FOLLOWUP-RE1c)', false, [peerStep('peer M1 = 1', [cellsOp('s1', { 0: { 12: num(1) } })], (h) => put(h, 's1', 0, 12, num(1)))]],
        ['clearD1: the host clears the empty D1 (lane E\'s control; on round 28\'s main it brings the same calculation)', false, [host('D1 cleared', (h) => sx(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(0, 3)] }))]],
        ['control: the host writes J10 = 1 and clears it in one tick (writeClearJ10)', false, [host('J10 = 1 and cleared in one tick', writeClear(9, 9))]],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [name, reader, list] of CASES) {
            it(`${name} [${wname}]`, async () => {
                const first = await steps(() => re1World(array, reader), [reorderStep, ...list], re1Log, `E1 ${name} [${wname}]`, bareOnlyD6);
                expect(first).toBe('');
            }, 120_000);
        }
    }
});

// ---- R28A-A1 at session level (lane A's p01b (2); FOLLOWUP-A3) ----
/**
 * A Hub, the in-memory network and real Sessions (lane D's `Cluster`, cut down): P and F on headless Univers with the
 * editor, a model-only ghost (a `ModelEditor` session) that can send any operation, a bare Univer given P's commands, and
 * J, which joins at the end.
 */
function cluster(world: () => Book, sync = false) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => world(), room: { clientId: (key: string) => key, allowExclusive: true } as never, now: () => clock.t });
    const net = new Net(hub);
    let keys = 0;
    const start = (who: string, editor: unknown) => {
        let n = 0;
        // `sync`: the host gives the Session a synchronous `schedule` (FOLLOWUP-F1b), so its pump flushes in the tick
        const session = new Session({ unit: 'doc', editor: editor as never, connect: net.connector(who), clock, random: () => 0.5, newKey: () => (n++ === 0 ? `${who}${keys++}` : `${who}${keys++}#${n}`), firstSeq: () => 0, ...(sync ? { schedule: (fn: () => void) => fn() } : {}) });
        session.start();
        open.push({ dispose: () => void session.close() });
        return session;
    };
    const clients: Array<Side & { session: Session; resyncs: number }> = [];
    const join = (name: string) => {
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'structure', rest: 8 });
        open.push(ed);
        const c = { h, ed, name, session: start(name, ed), resyncs: 0 };
        c.session.on('resync', () => void c.resyncs++);
        clients.push(c);
        return c;
    };
    const ghost = new ModelEditor(world());
    const ghostSession = start('ghost', ghost);
    const b = bare(world());
    const calm = async (): Promise<boolean> => {
        let quiet = 0;
        for (let i = 0; i < 40; i++) {
            await net.settle();
            await rest(...clients.map((c) => c.h), b);
            await turn();
            await turn();
            await net.settle();
            const live = clients.every((c) => c.session.phase === 'live' && c.session.settled) && ghostSession.phase === 'live' && ghostSession.settled;
            quiet = live ? quiet + 1 : 0;
            if (quiet >= 2) return true;
            if (!live) clock.advance(1000);
        }
        return false;
    };
    return { join, ghost, b, calm, clients };
}
describe('R28A-A1 at session level (lane A\'s p01b (2), FOLLOWUP-A3): the author\'s count set to the count it has, a ghost\'s two cancelling `sheet.move` in one frame: P, F, a joiner, the oracle and the bare author show D6 500', () => {
    const CASES: Array<[string, (k: ReturnType<typeof cluster>, P: Side) => Promise<unknown>]> = [
        ["the host P sets Tab2's row count to the 24 it has", async (k, P) => {
            for (const h of [P.h, k.b]) await ex(h, SetWorksheetRowCountCommand.id, { subUnitId: 's2', rowCount: 24 });
        }],
        ["the host P sets Tab1's column count to the 14 it has", async (k, P) => {
            for (const h of [P.h, k.b]) await ex(h, SetWorksheetColumnCountCommand.id, { subUnitId: 's1', columnCount: 14 });
        }],
        ['the ghost sends Tab3 to the front and back in one frame', async (k) => {
            expect([k.ghost.local(moveOp('s3', 0)), k.ghost.local(moveOp('s3', 2))]).toEqual([null, null]);
        }],
        ['the host P defines a name no formula uses', async (k, P) => {
            for (const h of [P.h, k.b]) await ex(h, InsertDefinedNameCommand.id, { id: 'n1', name: 'Zed', formulaOrRefString: 'Tab2!$A$1' });
        }],
    ];
    for (const [name, go] of CASES) {
        it(name, async () => {
            const k = cluster(() => e1World());
            const P = k.join('P');
            const F = k.join('F');
            expect(await k.calm()).toBe(true);
            expect(await compareSides([P, F])).toEqual([]);
            await go(k, P);
            expect(await k.calm()).toBe(true);
            const J = k.join('J');
            expect(await k.calm()).toBe(true);
            const diffs = await compareSides([P, F, J]);
            const d6 = [P, F, J].map((c) => shown(c.h, 's1', 5, 3));
            console.log(`R28 A1 session ${name} | D6 P,F,J ${JSON.stringify(d6)} bare ${String(shown(k.b, 's1', 5, 3))} | resyncs ${k.clients.map((c) => c.resyncs).join(',')} | ${diffs.join(' ; ') || 'agree'}`);
            expect(d6).toEqual([500, 500, 500]);
            expect(shown(k.b, 's1', 5, 3)).toBe(500);
            expect(k.clients.map((c) => c.resyncs)).toEqual([0, 0, 0]);
            expect(diffs).toEqual([]);
        }, 180_000);
    }
});

// ---- the paths where the engine selects by itself are still completed (R27A-A1's readers, its variant) ----
/**
 * R27A-A1's world (`adapters.r27.test.ts` `oBook`): the text member Tab1!D2 `{f:'B1', si:'g'}` (D15 `=H15*2`), Tab2 A1 = 1,
 * Tab3 C5.. readers of D2 that a sheet move or a count change makes the engine compute (ASM-AD179), C13 `=Tab1!D2+1`;
 * `volatile`: C16 `=Tab1!D2+RAND()*0+1` (ASM-AD180).
 */
const KINDS = ['=Tab1!D2+INDIRECT("Tab2!A1")', '=Tab1!D2+OFFSET(Tab2!A1,0,0)', '=SUM(Tab1:Tab2!D2)+1', '=SHEETS()*1000+Tab1!D2', '=SHEET()*1000+Tab1!D2', '=ROWS(Tab2!A:A)+Tab1!D2'];
function oBook(array: boolean, volatile = false): Book {
    const t1: Cells = {};
    for (let r = 0; r < 20; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
    t1[1]![3] = { f: 'B1', si: 'g' };
    t1[14]![3] = { f: '=H15*2', si: 'g' };
    const t3: Cells = {};
    for (const [i, f] of KINDS.entries()) t3[4 + i] = { 2: { f } };
    t3[12] = { 2: { f: '=Tab1!D2+1' } };
    if (volatile) t3[15] = { 2: { f: '=Tab1!D2+RAND()*0+1' } };
    if (array) t3[20] = { 0: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', { 0: { 0: num(1) } }], ['s3', 'Tab3', t3]]);
}
const readersOf = (h: Headless) => JSON.stringify([...KINDS.map((_, i) => shown(h, 's3', 4 + i, 2)), shown(h, 's3', 12, 2), shown(h, 's3', 15, 2)]);
const oLog = (A: Side, B: Side, b: Headless) => `A ${readersOf(A.h)} B ${readersOf(B.h)} bare ${readersOf(b)}`;

describe('REQ-AD240: where the engine selects formulas by itself (a kept move or count change, a volatile reader, iterating units), the text members join its selection: R27A-A1\'s readers agree with the oracle on every client at rest', () => {
    const SELF: Array<[string, boolean, Step[]]> = [
        ['the host moves Tab3 to the front, then Tab1 to the end (kept)', false, [host('Tab3 to 0', (h) => order(h, 's3', 0)), host('Tab1 to 2', (h) => order(h, 's1', 2))]],
        ['a peer moves Tab3 to the front (kept)', false, [peerStep('peer Tab3 to 0', [moveOp('s3', 0)], (h) => order(h, 's3', 0))]],
        ["the host cuts Tab2's row count to 20, flushing after the engine's own calculation of it", false, [['rows 20, late flush', async ({ A, b }) => {
            for (const h of [A.h, b]) rows('s2', 20)(h);
            await rest(A.h);
            await turn();
        }]]],
        ["a volatile reader; Tab2's row count 24 -> 30 -> 24 in one tick", true, [host('rows 30 and back', both(rows('s2', 30), rows('s2', 24)))]],
        ['a volatile reader; Tab3 to the front and back in one tick', true, [host('move and back', both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 0 }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 2 })))]],
        ["a volatile reader; the host's own engine trigger naming the unit's references only", true, [host('trigger', (h) => trigger(h, { dirtyReferenceUnits: ['wb'] }))]],
        ["the host's own engine trigger naming iterating units (the engine selects every formula)", false, [host('trigger', (h) => trigger(h, { dirtyIterationUnits: ['wb'] }))]],
        ['control: a peer writes Tab2!A1 = 5 (cells a reader reads)', false, [peerStep('peer A1 = 5', [cellsOp('s2', { 0: { 0: num(5) } })], (h) => put(h, 's2', 0, 0, num(5)))]],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [sname, volatile, list] of SELF) {
            it(`${sname} [${wname}]`, async () => {
                const first = await steps(() => oBook(array, volatile), list, oLog, `self ${sname} [${wname}]`);
                expect(first).toBe('');
            }, 120_000);
        }
    }
});

// ---- LIM-AD82's round-27 part gone: what every client and both bare Univers show (pinned) ----
/** LIM-AD77's world (`adapters.r27.test.ts` `w77`): A3 = 5 leaves the text member D3 showing nothing on every present client (the oracle 300). */
function w77(boldD3 = false): Book {
    const t1: Cells = { 0: { 3: { f: '=CHOOSE(IF(N($C$3)=5,1,2),H1,5)', si: 'g' }, 4: { f: '=INDIRECT("D3")' } } };
    for (let r = 0; r < 6; r++) (t1[r] ??= {})[7] = num(100 * (r + 1));
    t1[0]![7] = { v: 100, t: 2, s: { bl: 1 } };
    t1[2]![0] = num(1);
    t1[2]![2] = { f: '=A3' };
    t1[2]![3] = boldD3 ? { f: 'B1', si: 'g', s: { bl: 1 } } : { f: 'B1', si: 'g' };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', { 0: { 0: num(1), 1: { f: '=A1*2' } } }]]);
}
describe('LIM-AD82 (pinned, round 28): in LIM-AD77\'s state a change set back within one tick on the author computes nothing there, as on the bare author: every client and both bare Univers keep D3 empty', () => {
    const BACK: Array<[string, (h: Headless) => unknown, string[]]> = [
        ["Tab2's row count 24 -> 20 -> 24", both(rows('s2', 20), rows('s2', 24)), []],
        ["Tab2's column count 14 -> 20 -> 14", both(cols('s2', 20), cols('s2', 14)), []],
        ["Tab1's row count 24 -> 30 -> 24", both(rows('s1', 30), rows('s1', 24)), []],
        ['Tab2 to the front and back', both((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's2', order: 0 }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: 's2', order: 1 })), ['sheet.move', 'sheet.move']],
    ];
    for (const [name, step, ops] of BACK) {
        it(`${name} in one tick: A, B, the bare author and the bare peer show nothing in D3 (round 27: the author alone 300)`, async () => {
            const A = joiner(w77(), 'A');
            const B = joiner(w77(), 'B');
            const a = bare(w77());
            const b = bare(w77());
            await rest(A.h, B.h, a, b);
            for (const h of [A.h, a, b]) await put(h, 's1', 2, 0, num(5));
            await settle(A, B);
            await rest(a, b);
            expect((await check(A, B)).filter(present), 'the stale state: present clients alike').toEqual([]);
            step(A.h);
            step(a);
            const out = pass(A, B);
            if (ops.length) step(b);
            await rest(A.h, B.h, a, b);
            await settle(A, B);
            await rest(a, b);
            const got = [shown(A.h, 's1', 2, 3), shown(B.h, 's1', 2, 3), shown(a, 's1', 2, 3), shown(b, 's1', 2, 3)];
            console.log(`R28 LIM-AD82 ${name}: ops ${out.map((o) => o.t).join(',') || '-'} | D3 A, B, bare A, bare B ${JSON.stringify(got)}`);
            expect(out.map((o) => o.t)).toEqual(ops);
            expect(got).toEqual([null, null, null, null]);
            expect((await check(A, B)).filter(present)).toEqual([]);
        }, 120_000);
    }
});

// ---- the drift check of the join against the engine's own selection with the members as dirty ranges ----
describe('REQ-AD240, ASM-AD184 (what catches engine drift): the list the join gives the engine is the one the engine selects itself when the members are among the dirty ranges from the start', () => {
    type Gen = { _getUpdateTreeListAndMakeDependency(): Array<{ subUnitId: string; row: number; column: number }> };
    const genOf = (h: Headless): Gen => (h.engine as unknown as { calculation: { _calculateFormulaService: { _formulaDependencyGenerator: Gen } } }).calculation._calculateFormulaService._formulaDependencyGenerator;
    /** the first selection of each calculation on `h` from now on, as positions in the engine's order */
    const spy = (h: Headless): { lists: string[][]; off(): void } => {
        const gen = genOf(h);
        const had = Object.prototype.hasOwnProperty.call(gen, '_getUpdateTreeListAndMakeDependency');
        const inner = gen._getUpdateTreeListAndMakeDependency;
        const lists: string[][] = [];
        gen._getUpdateTreeListAndMakeDependency = function (this: Gen) {
            const list = inner.call(this);
            lists.push(list.map((t) => `${t.subUnitId}!${t.row},${t.column}`));
            return list;
        };
        return {
            lists,
            off: () => {
                if (had) gen._getUpdateTreeListAndMakeDependency = inner;
                else delete (gen as Partial<Gen>)._getUpdateTreeListAndMakeDependency;
            },
        };
    };
    // R27A-A1's readers, a reader of Tab2!A1, and an R28A-A2 cell with its reader; a peer's write of Tab2!A1
    const world = () => {
        const b = oBook(false);
        const t1 = b.sheets.get('s1')!;
        const t3 = b.sheets.get('s3')!;
        t1.cells.set(3, new Map([[3, { c: { f: '=H4*2', si: 5 } }], [7, { c: num(400) }]]) as never);
        t3.cells.set(17, new Map([[2, { c: { f: '=Tab1!D4+Tab2!A1' } }]]) as never);
        return b;
    };
    it('a peer writes Tab2!A1: the author\'s joined list equals the bare engine\'s, told the same members from the start (same trees, same order)', async () => {
        const A = joiner(world(), 'A');
        const o = bare(world());
        await rest(A.h, o);
        // the bare engine: the members as dirty ranges from the start of its calculation (round 27's completion)
        const fdm = o.univer.__getInjector().get(FormulaDataModel) as unknown as { getFormulaData(): unknown };
        const members = textMembersOf(o, fdm.getFormulaData());
        expect(members.length).toBeGreaterThan(0);
        const calc = (o.engine as unknown as { calculation: { _calculate(arg?: unknown): unknown } }).calculation;
        const inner = calc._calculate;
        calc._calculate = function (this: unknown, arg?: unknown) {
            const a = arg as { dirtyRanges?: unknown[]; forceCalculation?: boolean } | undefined;
            return inner.call(this, a && !a.forceCalculation ? { ...a, dirtyRanges: [...(a.dirtyRanges ?? []), ...members] } : arg);
        };
        const sa = spy(A.h);
        const so = spy(o);
        A.ed.apply([cellsOp('s2', { 0: { 0: num(5) } })]);
        sx(o, SRV, { subUnitId: 's2', cellValue: { 0: { 0: num(5) } } });
        await rest(A.h, o);
        await turn();
        await rest(A.h, o);
        sa.off();
        so.off();
        calc._calculate = inner;
        console.log(`R28 drift | joined ${JSON.stringify(sa.lists[0])} | bare ${JSON.stringify(so.lists[0])}`);
        expect(sa.lists[0]!.length).toBeGreaterThan(1);
        expect(sa.lists[0]).toEqual(so.lists[0]);
        expect(readersOf(A.h)).toBe(readersOf(o));
        expect(shown(A.h, 's3', 17, 2)).toBe(shown(o, 's3', 17, 2));
    }, 60_000);
    it('ASM-AD187, ASM-AD188 (what REQ-AD243 reads): as the first selection is made, the runtime data holds the records the address functions\' pre-calculation made in this calculation, and the configuration\'s cell data the cells as the calculation read the workbook', async () => {
        // A1 = 1, B1 `=A1`, C1 `=INDIRECT("B1")`; a write of A1 = 2: the pre-calculation computes B1 from the new A1 before
        // the selection, while the cell B1 the calculation read still holds 1
        const o = bare(bookOf([['s1', 'Tab1', { 0: { 0: num(1), 1: { f: '=A1' }, 2: { f: '=INDIRECT("B1")' } } }]]));
        await rest(o);
        expect([shown(o, 's1', 0, 1), shown(o, 's1', 0, 2)]).toEqual([1, 1]);
        type G = Gen & { _runtimeService: { getUnitData(): Record<string, Record<string, { getValue(r: number, c: number): unknown } | undefined>> }; _currentConfigService: { getUnitData(): Record<string, Record<string, { cellData: { getValue(r: number, c: number): unknown } } | undefined>> } };
        const gen = genOf(o) as G;
        const inner = gen._getUpdateTreeListAndMakeDependency;
        const seen: unknown[] = [];
        gen._getUpdateTreeListAndMakeDependency = function (this: G) {
            const record = this._runtimeService.getUnitData().wb?.s1?.getValue(0, 1) as { v?: unknown; t?: unknown } | undefined;
            const cell = this._currentConfigService.getUnitData().wb?.s1?.cellData.getValue(0, 1) as { v?: unknown; t?: unknown } | undefined;
            seen.push({ record: record && { v: record.v, t: record.t }, cell: cell && { v: cell.v, t: cell.t } });
            return inner.call(this);
        };
        try {
            sx(o, SRV, { subUnitId: 's1', cellValue: { 0: { 0: num(2) } } });
            await rest(o);
        } finally {
            delete (gen as Partial<Gen>)._getUpdateTreeListAndMakeDependency;
        }
        console.log(`R28 ASM-AD187/188 | ${JSON.stringify(seen)}`);
        expect(seen[0]).toEqual({ record: { v: 2, t: 2 }, cell: { v: 1, t: 2 } });
        expect([shown(o, 's1', 0, 1), shown(o, 's1', 0, 2)]).toEqual([2, 2]);
    }, 60_000);
});

// ---- the randomised check: count set and back, count set to the same value, move and back, in two worlds ----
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
type Item = { peer: Op[] } | { host: (h: Headless) => unknown; label: string; ops?: Op[] };
/**
 * A sequence of eight items. Both worlds: a host's count set and back within one tick, a count set to the value it has,
 * a sheet moved and back within one tick (by the host: two moves go out; by a peer: two moves in one apply), a host's own
 * engine trigger naming the unit's references, a write nothing reads (by the host or a peer). R27A-A1's world (`a1`)
 * also: kept moves and count changes, writes the readers read, and R28A-A2's cell Tab1!D4 written by a peer with an `si`
 * that is no formula id (read by Tab3!C18). FOLLOWUP-E1's world takes none of those: a calculation that computes a formula
 * writes D6 = 0 there whatever the adapters do (LIM-AD85, the engine's own); with the draws it takes, no client computes
 * a formula there but in a full calculation, so every client keeps the oracle's 500 unless the completion makes one compute.
 */
function sequence(seed: number, a1: boolean): { items: Item[]; text: string[] } {
    const r = rand(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const items: Item[] = [];
    const text: string[] = [];
    const where = ['s1', 's2', 's3'];
    const both = ['rowsback', 'colsback', 'same', 'hmoveback', 'pmoveback', 'ref', 'unread', 'hunread', 'name'] as const;
    const more = ['input', 'hinput', 'hmove', 'pmove', 'hcount', 'si', 'si'] as const;
    for (let i = 0; i < 8; i++) {
        const k = 1 + Math.floor(r() * 9);
        const kind = pick<string>(a1 ? [...both, ...more] : both);
        const sheet = where[k % 3]!;
        const at = where.indexOf(sheet);
        const to = (at + 1 + (k % 2)) % 3;
        if (kind === 'rowsback') items.push({ host: both2(rows(sheet, 24 + k), rows(sheet, 24)), label: `host ${sheet} rows ${24 + k} and back` });
        else if (kind === 'colsback') items.push({ host: both2(cols(sheet, 14 + k), cols(sheet, 14)), label: `host ${sheet} cols ${14 + k} and back` });
        else if (kind === 'same') items.push({ host: k % 2 ? rows(sheet, 24) : cols(sheet, 14), label: `host ${sheet} ${k % 2 ? 'rows' : 'cols'} set as they are` });
        else if (kind === 'hmoveback') items.push({ host: both2((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: to }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: at })), label: `host ${sheet} to ${to} and back` });
        else if (kind === 'pmoveback') items.push({ peer: [moveOp(sheet, to), moveOp(sheet, at)] });
        else if (kind === 'ref') items.push({ host: (h) => trigger(h, { dirtyReferenceUnits: ['wb'] }), label: 'host trigger references' });
        else if (kind === 'unread') items.push({ peer: [cellsOp('s1', { 9: { 9: num(k) } })] });
        else if (kind === 'hunread') items.push({ host: (h) => put(h, 's1', 10, 10, num(k)), label: `host K11 = ${k}` });
        else if (kind === 'name') items.push({ host: (h) => ex(h, InsertDefinedNameCommand.id, { id: `n${i}`, name: `Zed${i}`, formulaOrRefString: 'Tab2!$A$1' }), label: `host defines Zed${i}, which nothing uses` });
        else if (kind === 'input') items.push({ peer: [cellsOp('s2', { 0: { 0: num(k) } })] });
        else if (kind === 'hinput') items.push({ host: (h) => put(h, 's2', 0, 0, num(k)), label: `host Tab2!A1 = ${k}` });
        else if (kind === 'hmove') {
            items.push({ host: (h) => order(h, sheet, to), label: `host ${sheet} to ${to}` });
            where.splice(at, 1);
            where.splice(to, 0, sheet);
        } else if (kind === 'pmove') {
            items.push({ peer: [moveOp(sheet, to)] });
            where.splice(at, 1);
            where.splice(to, 0, sheet);
        } else if (kind === 'hcount') items.push({ host: rows('s2', 20 + k), label: `host Tab2 rows ${20 + k}` });
        else items.push({ peer: [cellsOp('s1', { 3: { 3: { f: '=H4*2', si: ['', 5, true, 'k4'][k % 4] } } })] });
        const last = items[items.length - 1]!;
        text.push('peer' in last ? JSON.stringify(last.peer).slice(0, 64) : last.label);
    }
    return { items, text };
}
function both2(...xs: Array<(h: Headless) => unknown>) {
    return (h: Headless) => {
        for (const x of xs) x(h);
    };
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
/** R27A-A1's world for the randomised check: `oBook` with the volatile reader and R28A-A2's cell D4 `{f:'=H4*2', si: 5}` read by Tab3!C18 */
function rA1(): Book {
    const b = oBook(false, true);
    b.sheets.get('s1')!.cells.get(3)!.set(3, { c: { f: '=H4*2', si: 5 } } as never);
    b.sheets.get('s3')!.cells.set(17, new Map([[2, { c: { f: '=Tab1!D4+INDIRECT("Tab2!A1")' } }]]) as never);
    return b;
}
/**
 * Fixed seeds (R28_SEEDS_E1, R28_SEEDS_A1, comma lists, run others). Chosen by a scan of seeds 1..40 in each world
 * (`.review-scratch/r28-adapters-fix/logs/seed-scan-*.log`); see the record for the counts on the round-28 code and the fix.
 */
const SEEDS_E1 = process.env.R28_SEEDS_E1 ? process.env.R28_SEEDS_E1.split(',').map(Number) : [1, 2, 3, 5, 8];
const SEEDS_A1 = process.env.R28_SEEDS_A1 ? process.env.R28_SEEDS_A1.split(',').map(Number) : [1, 2, 3, 4, 6];
describe('REQ-AD240, REQ-AD241: a randomised check with count sets and back, counts set as they are, moves and back (fixed seeds)', () => {
    for (const [wname, seeds, world, a1] of [['FOLLOWUP-E1\'s world', SEEDS_E1, () => e1World(), false], ['R27A-A1\'s world', SEEDS_A1, rA1, true]] as const) {
        for (const seed of seeds) {
            it(`${wname}, seed ${seed}: three clients take in one sequence in calculations cut at random points and show the same at rest`, async () => {
                const { items, text } = sequence(seed, a1);
                const r = rand(seed * 7919 + 1);
                const sides = ['A', 'B', 'C'].map((n) => joiner(world(), n));
                await rest(...sides.map((s) => s.h));
                for (const [i, s] of sides.entries()) {
                    await run(s, items, () => r() < 0.45, i === 0);
                    if (i > 0) continue;
                    await turn();
                    await turn();
                    const tail = s.ed.flush();
                    if (tail.length) items.push({ peer: tail });
                }
                await rest(...sides.map((s) => s.h));
                const diffs = await compareSides(sides, 3);
                const d6 = sides.map((s) => String(shown(s.h, 's1', 5, 3))).join(',');
                console.log(`R28 random ${a1 ? 'A1' : 'E1'} seed ${seed} | ${text.join(' ; ')} | D6 ${d6} | ${a1 ? `readers ${sides.map((s) => readersOf(s.h)).join(' ')} C18 ${sides.map((s) => String(shown(s.h, 's3', 17, 2))).join(',')}` : ''} | ${diffs.join(' ; ') || 'agree'}`);
                expect(diffs).toEqual([]);
            }, 120_000);
        }
    }
});

/**
 * The randomised check in R28A-E1's world (`re1World` with the reader Tab2!A4 `=Tab1!M1*2`; FOLLOWUP-RE1b, RE1c, D2):
 * the host's reorder first, then seven items: a quiet write and clear of D1 (a cell the engine's address-function records
 * name), a peer's single write of D1 or a peer's write and clear of it, an ordinary write of M1 (which A4 reads) by the
 * host or a peer, and FOLLOWUP-D2's net-zero forms (a count set and back, a count set as it is, a sheet moved away and
 * back by the host or by a peer's two-op batch, a sheet move undone, a count change undone). Kept apart from `sequence`,
 * whose fixed seeds were chosen by a scan of its own draws.
 */
function sequenceRE1(seed: number): { items: Item[]; text: string[] } {
    const r = rand(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const items: Item[] = [{ host: (h) => ex(h, ReorderRangeCommand.id, REORDER), label: 'host reorders Tab1 C3:D6' }];
    const text: string[] = ['host reorder'];
    const where = ['s1', 's2', 's3'];
    const kinds = ['hwriteclear', 'pwrite', 'pwriteclear', 'hwriteM1', 'pwriteM1', 'rowsback', 'same', 'hmoveback', 'pmoveback', 'hmoveundo', 'hcountundo'] as const;
    for (let i = 0; i < 7; i++) {
        const k = 1 + Math.floor(r() * 9);
        const kind = pick(kinds);
        const sheet = where[k % 3]!;
        const at = where.indexOf(sheet);
        const to = (at + 1 + (k % 2)) % 3;
        if (kind === 'hwriteclear') items.push({ host: writeClear(0, 3), label: 'host D1 written and cleared in one tick' });
        else if (kind === 'pwrite') items.push({ peer: [cellsOp('s1', { 0: { 3: num(k) } })] });
        else if (kind === 'pwriteclear') items.push({ peer: [cellsOp('s1', { 0: { 3: num(k) } }), cellsOp('s1', { 0: { 3: null } })] });
        else if (kind === 'hwriteM1') items.push({ host: (h) => put(h, 's1', 0, 12, num(k)), label: `host M1 = ${k}` });
        else if (kind === 'pwriteM1') items.push({ peer: [cellsOp('s1', { 0: { 12: num(k) } })] });
        else if (kind === 'rowsback') items.push({ host: both2(rows(sheet, 24 + k), rows(sheet, 24)), label: `host ${sheet} rows ${24 + k} and back` });
        else if (kind === 'same') items.push({ host: k % 2 ? rows(sheet, 24) : cols(sheet, 14), label: `host ${sheet} ${k % 2 ? 'rows' : 'cols'} set as they are` });
        else if (kind === 'hmoveback') items.push({ host: both2((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: to }), (h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: at })), label: `host ${sheet} to ${to} and back` });
        else if (kind === 'pmoveback') items.push({ peer: [moveOp(sheet, to), moveOp(sheet, at)] });
        else if (kind === 'hmoveundo') items.push({ host: both2((h) => sx(h, SetWorksheetOrderCommand.id, { subUnitId: sheet, order: to }), (h) => sx(h, UndoCommand.id)), label: `host ${sheet} to ${to}, undone` });
        else items.push({ host: both2(rows(sheet, 24 + k), (h) => sx(h, UndoCommand.id)), label: `host ${sheet} rows ${24 + k}, undone` });
        const last = items[items.length - 1]!;
        text.push('peer' in last ? JSON.stringify(last.peer).slice(0, 64) : last.label);
    }
    return { items, text };
}
const SEEDS_RE1 = process.env.R28_SEEDS_RE1 ? process.env.R28_SEEDS_RE1.split(',').map(Number) : [1, 2, 3, 4, 5];
describe('REQ-AD239 (iii), REQ-AD243: a randomised check in R28A-E1\'s world with writes the engine\'s address-function records name, writes an ordinary formula reads, and FOLLOWUP-D2\'s net-zero forms (fixed seeds)', () => {
    for (const seed of SEEDS_RE1) {
        it(`seed ${seed}: three clients take in one sequence in calculations cut at random points and show the same as the oracle at rest`, async () => {
            const { items, text } = sequenceRE1(seed);
            const r = rand(seed * 7919 + 1);
            const sides = ['A', 'B', 'C'].map((n) => joiner(re1World(false, true), n));
            await rest(...sides.map((s) => s.h));
            for (const [i, s] of sides.entries()) {
                await run(s, items, () => r() < 0.45, i === 0);
                if (i > 0) continue;
                await turn();
                await turn();
                const tail = s.ed.flush();
                if (tail.length) items.push({ peer: tail });
            }
            await rest(...sides.map((s) => s.h));
            const diffs = await compareSides(sides, 3);
            const at = sides.map((s) => JSON.stringify([shown(s.h, 's1', 0, 5), shown(s.h, 's1', 5, 3), shown(s.h, 's1', 6, 3)])).join(' ');
            console.log(`R28 random RE1 seed ${seed} | ${text.join(' ; ')} | F1,D6,D7 ${at} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
        }, 120_000);
    }
});

// ---- R28A-A2: a formula cell whose result the sheets plugin drops by its `si` ----
/**
 * Lane A's a02 world (P26A-E2 'plain'; the coordinator's p02): Tab1 H1..H20 = 100..2000, D15 `{f:'=H15*2', si:'g'}`, D2
 * the cell under test; Tab2 A1 = 1; Tab3 C5 `=Tab1!D2+Tab2!A1`. `array`: `=SEQUENCE(2)` at Tab3 A21.
 */
function a2World(cell: unknown, array = false): Book {
    const t1: Cells = {};
    for (let r = 0; r < 20; r++) t1[r] = { 7: num((r + 1) * 100) };
    if (cell !== null) t1[1]![3] = cell;
    t1[14]![3] = { f: '=H15*2', si: 'g' };
    const t3: Cells = { 4: { 2: { f: '=Tab1!D2+Tab2!A1' } } };
    if (array) t3[20] = { 0: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', { 0: { 0: num(1) } }], ['s3', 'Tab3', t3]]);
}
const A2_CELLS: Array<[string, unknown, boolean]> = [
    ["{f:'=H2*2', si:''}", { f: '=H2*2', si: '' }, true],
    ["{f:'=H2*2', si:5}", { f: '=H2*2', si: 5 }, true],
    ["{f:'=H2*2', si:true}", { f: '=H2*2', si: true }, true],
    ["{f:'=H2*2', si:0}", { f: '=H2*2', si: 0 }, true],
    ["{f:'=H2*2', si:false}", { f: '=H2*2', si: false }, true],
    ["control: {f:'=H2*2'}", { f: '=H2*2' }, false],
    ["control: {f:'=H2*2', si:'k'} (a group of one)", { f: '=H2*2', si: 'k' }, false],
    ["control: the text member {f:'B1', si:'g'}", { f: 'B1', si: 'g' }, true],
];
const c5 = (h: Headless) => shown(h, 's3', 4, 2);
describe('R28A-A2 (REQ-AD241, REQ-AD234; ASM-AD186): a formula cell whose `si` is there and no formula id is computed as a plain formula and its result dropped by the sheets plugin; its reader agrees on every client at rest, however the operations fell into calculations', () => {
    for (const [wname, array] of WORLDS) {
        for (const [name, cell, dropped] of A2_CELLS) {
            it(`${name}: loaded, then the host writes the reader's other input Tab2!A1 = 5 [${wname}]`, async () => {
                const first = await steps(() => a2World(cell, array), [host('A1 = 5', (h) => put(h, 's2', 0, 0, num(5)))], (A, B, b) => `C5 A ${String(c5(A.h))} B ${String(c5(B.h))} bare ${String(c5(b))} D2 ${JSON.stringify(rawCell(A.h, 's1', 1, 3))}`, `A2 load ${name} [${wname}]`);
                expect(first).toBe('');
            }, 120_000);
            it(`${name}: a peer writes the cell, then the host writes Tab2!A1 = 5 [${wname}]`, async () => {
                const first = await steps(() => a2World(null, array), [peerStep('peer writes D2', [cellsOp('s1', { 1: { 3: cell } })], (h) => put(h, 's1', 1, 3, cell)), host('A1 = 5', (h) => put(h, 's2', 0, 0, num(5)))], (A, B, b) => `C5 A ${String(c5(A.h))} B ${String(c5(B.h))} bare ${String(c5(b))}`, `A2 peer ${name} [${wname}]`);
                expect(first).toBe('');
            }, 120_000);
            for (const authorIsA of [true, false]) {
                for (const authorMerges of [true, false]) {
                    it(`${name}: the author ${authorIsA ? 'A' : 'B'} writes H2 (the cell's input) and Tab2!A1 ${authorMerges ? 'within one debounce, the other client a calculation apart' : 'a calculation apart, the other client within one'} [${wname}]`, async () => {
                        const A = joiner(a2World(cell, array), 'A');
                        const B = joiner(a2World(cell, array), 'B');
                        await rest(A.h, B.h);
                        const [X, Y] = authorIsA ? [A, B] : [B, A];
                        await put(X.h, 's1', 1, 7, num(300));
                        const op1 = X.ed.flush();
                        if (!authorMerges) await rest(X.h);
                        await put(X.h, 's2', 0, 0, num(5));
                        const op2 = X.ed.flush();
                        await rest(X.h);
                        Y.ed.apply(structuredClone(op1));
                        if (authorMerges) {
                            await rest(Y.h);
                            await turn();
                        }
                        Y.ed.apply(structuredClone(op2));
                        await rest(Y.h);
                        await turn();
                        const diffs = await check(A, B);
                        console.log(`R28 A2 timing ${name} author ${X.name} ${authorMerges ? 'merges' : 'splits'} [${wname}] | C5 A ${String(c5(A.h))} B ${String(c5(B.h))} | ${diffs.join(' ; ') || 'agree'}`);
                        expect(diffs).toEqual([]);
                        if (dropped && !array) expect([c5(A.h), c5(B.h)]).toEqual([605, 605]);
                    }, 120_000);
                }
            }
        }
    }
});

/**
 * The siblings of R28A-A2: every other place where an `si` that is no formula id could make the adapters and the engine
 * disagree. The adapters classify a cell's group by `typeof si === 'string' && si !== ''` (the engine's `isFormulaId`,
 * ASM-AD153) everywhere else (`membersOf`, `groupFormulas`, `groupsChanged`, `orphanResults`, `keepResultsOnFormulas`,
 * `hideKept`, the stable procedure and the oracle); the plugin's drop decides REQ-AD234's members and REQ-AD229's run
 * (`dropsResult`). Each from the oracle's state, every party compared after every step.
 */
function sibWorld(array: boolean, extra: Cells, readers: string[]): Book {
    const t1: Cells = {};
    for (let r = 0; r < 20; r++) t1[r] = { 7: num((r + 1) * 100) };
    t1[14]![3] = { f: '=H15*2', si: 'g' };
    t1[2]![3] = { si: 'g' };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (t1[Number(r)] ??= {})[Number(c)] = x;
    const t3: Cells = {};
    for (const [i, f] of readers.entries()) t3[4 + i] = { 2: { f } };
    if (array) t3[20] = { 0: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', { 0: { 0: num(1) } }], ['s3', 'Tab3', t3]]);
}
const A1W = (h: Headless) => put(h, 's2', 0, 0, num(5));
describe('R28A-A2 siblings (REQ-AD241, REQ-AD229, REQ-AD90, REQ-AD125, REQ-AD228): an `si` that is no formula id on a text member, on a group\'s formula cell, on an array\'s anchor, on a cell a peer writes over or clears, an `si` that names no group, and a value an undo puts back; every party agrees at rest after every step', () => {
    const R = ['=Tab1!D2+Tab2!A1', '=Tab1!D3+Tab2!A1', '=Tab1!D15+Tab2!A1', '=SUM(Tab1!J1:J2)+Tab2!A1'];
    const SIB: Array<[string, Cells, Step[]]> = [
        ["a text `f` with an `si` that is no formula id (`{f:'B1', si:''}`, `si: 5`): no member, nothing computed", { 1: { 3: { f: 'B1', si: '' } }, 4: { 3: { f: 'B1', si: 5 } } }, [host('A1 = 5', A1W)]],
        ['the group\'s formula cell written by a peer with `si: 5` (the group loses it; the cell is a plain formula whose result is dropped)', { 1: { 3: { f: 'B1', si: 'g' } } }, [peerStep('peer D15 si 5', [cellsOp('s1', { 14: { 3: { f: '=H15*2', si: 5 } } })], (h) => put(h, 's1', 14, 3, { f: '=H15*2', si: 5 })), host('A1 = 5', A1W), peerStep('peer D15 back', [cellsOp('s1', { 14: { 3: { f: '=H15*2', si: 'g' } } })], (h) => put(h, 's1', 14, 3, { f: '=H15*2', si: 'g' })), host('A1 = 6', (h) => put(h, 's2', 0, 0, num(6)))]],
        ["the group's formula cell written by the host with `si: ''`", { 1: { 3: { f: 'B1', si: 'g' } } }, [host("D15 si ''", (h) => put(h, 's1', 14, 3, { f: '=H15*2', si: '' })), host('A1 = 5', A1W)]],
        ["an array's anchor with `si: 5` (its result is no scalar: written)", { 0: { 9: { f: '=SEQUENCE(2,1,H1,1)', si: 5 } } }, [host('A1 = 5', A1W), host('H1 = 7', (h) => put(h, 's1', 0, 7, num(7)))]],
        ["a peer writes over `{f:'=H2*2', si:5}` with a value, then clears it", { 1: { 3: { f: '=H2*2', si: 5 } } }, [peerStep('peer D2 = 7', [cellsOp('s1', { 1: { 3: num(7) } })], (h) => put(h, 's1', 1, 3, { ...num(7), f: null, si: null })), host('A1 = 5', A1W), peerStep('peer clears D2', [cellsOp('s1', { 1: { 3: null } })], (h) => put(h, 's1', 1, 3, { v: null, t: null, f: null, si: null })), host('A1 = 6', (h) => put(h, 's2', 0, 0, num(6)))]],
        ["the host writes a value over `{f:'=H2*2', si:true}`, then writes it back", { 1: { 3: { f: '=H2*2', si: true } } }, [host('D2 = 7', (h) => put(h, 's1', 1, 3, num(7))), host('A1 = 5', A1W), host('D2 back', (h) => put(h, 's1', 1, 3, { f: '=H2*2', si: true })), host('A1 = 6', (h) => put(h, 's2', 0, 0, num(6)))]],
        ["an `si` that is a formula id and names no group (`{f:'B1', si:'zz'}`, `{si:'zz'}`)", { 1: { 3: { f: 'B1', si: 'zz' } }, 2: { 3: { si: 'zz' } } }, [host('A1 = 5', A1W)]],
        ["a plain formula `=H2*2` that shows 400, written `{si: 5}` by the host (Univer takes its `f`), then the host undoes its next write", { 1: { 3: { f: '=H2*2' } } }, [host('D2 si 5', (h) => put(h, 's1', 1, 3, { si: 5 })), host('A1 = 5', A1W), host('undo', (h) => sx(h, UndoCommand.id)), host('A1 = 6', (h) => put(h, 's2', 0, 0, num(6)))]],
        // REQ-AD229's sibling (`resultsDropped`): a formula with `si: 5` whose result was a reference (written: no record,
        // ASM-AD164) turns into a scalar (recorded with no `si`, dropped): the cell goes on showing the reference's value of
        // before, which a fresh Univer does not show: a run is due (round 27 looked at members' records only)
        ['`{f:\'=CHOOSE(G1+1,H2,5)\', si:5}` shows the reference H2 (200); the host writes G1 = 1 (the result is the scalar 5, dropped), then G1 = 0', { 0: { 6: num(0) }, 1: { 3: { f: '=CHOOSE(G1+1,H2,5)', si: 5 } } }, [host('G1 = 1', (h) => put(h, 's1', 0, 6, num(1))), host('A1 = 5', A1W), host('G1 = 0', (h) => put(h, 's1', 0, 6, num(0)))]],
        ['the same, G1 = 1 written by a peer', { 0: { 6: num(0) }, 1: { 3: { f: '=CHOOSE(G1+1,H2,5)', si: 5 } } }, [peerStep('peer G1 = 1', [cellsOp('s1', { 0: { 6: num(1) } })], (h) => put(h, 's1', 0, 6, num(1))), host('A1 = 5', A1W)]],
        ["a plain formula `=H2*2` that shows 400, written `{f:'=H2*2', si:5}` by the host and undone in the same tick", { 1: { 3: { f: '=H2*2' } } }, [host('D2 si 5 and undo', both((h) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(1, 3), value: { 1: { 3: { f: '=H2*2', si: 5 } } } }), (h) => sx(h, UndoCommand.id))), host('A1 = 5', A1W)]],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [sname, extra, list] of SIB) {
            it(`${sname} [${wname}]`, async () => {
                const log = (A: Side, B: Side, b: Headless) => `readers A ${JSON.stringify(R.map((_, i) => shown(A.h, 's3', 4 + i, 2)))} B ${JSON.stringify(R.map((_, i) => shown(B.h, 's3', 4 + i, 2)))} bare ${JSON.stringify(R.map((_, i) => shown(b, 's3', 4 + i, 2)))} D2 A ${JSON.stringify(rawCell(A.h, 's1', 1, 3))} B ${JSON.stringify(rawCell(B.h, 's1', 1, 3))}`;
                const first = await steps(() => sibWorld(array, extra, R), list, log, `A2 sibling ${sname} [${wname}]`);
                expect(first).toBe('');
            }, 120_000);
        }
    }
});

describe('REQ-AD241, ASM-AD186 (what catches engine and plugin drift): `dropsResult` of what the engine records is what the sheets plugin does', () => {
    // each a scalar formula (no reference result: the plugin's test decides), on its own row
    const SHAPES: unknown[] = [
        { f: '=H1*2' }, { f: '=H2*2', si: '' }, { f: '=H3*2', si: 5 }, { f: '=H4*2', si: true }, { f: '=H5*2', si: 0 }, { f: '=H6*2', si: false }, { f: '=H7*2', si: 'k7' },
        { f: '=H8*2', si: 'g' }, { si: 'g' }, { f: 'B1', si: 'g' }, { f: 0, si: 'g' }, { f: true, si: 'g' }, { f: '', si: 'g' }, { f: '=', si: 'g' }, { f: '=H15*3', si: 'q' }, { f: '7', si: 'g' },
    ];
    it('after the load (a full calculation): a cell shows a value exactly where the predicate keeps the result', async () => {
        const t1: Cells = {};
        for (let r = 0; r < 20; r++) t1[r] = { 7: num((r + 1) * 100) };
        for (const [r, x] of SHAPES.entries()) t1[r]![3] = x;
        const o = bare(bookOf([['s1', 'Tab1', t1]]));
        await rest(o);
        const fdm = o.univer.__getInjector().get(FormulaDataModel) as unknown as { getFormulaData(): Record<string, Record<string, Record<string, Record<string, unknown>>>> };
        const items = fdm.getFormulaData().wb!.s1!;
        const got: string[] = [];
        const want: string[] = [];
        for (const r of SHAPES.keys()) {
            const cell = rawCell(o, 's1', r, 3) as { f?: unknown; si?: unknown } | null;
            const item = items[r]?.[3];
            const rec = recorded(item);
            got.push(`${r}:${shown(o, 's1', r, 3) === null ? 'none' : 'value'}`);
            want.push(`${r}:${!rec ? 'none' : dropsResult(rec, cell) ? 'none' : 'value'}`);
            // the record the engine makes of the cell now is the one of its item (`recordedNow`)
            if (rec) expect(recordedNow(cell)).toEqual(rec);
        }
        console.log(`R28 drop drift | plugin ${got.join(' ')} | predicate ${want.join(' ')}`);
        expect(got).toEqual(want);
        // the R28A-A2 shapes are dropped, the controls kept
        expect(got.slice(0, 8)).toEqual(['0:value', '1:none', '2:none', '3:none', '4:none', '5:none', '6:value', '7:value']);
    }, 60_000);
});

// ---- R28A-E3 (lane E's r28e03, lane F's f06; FOLLOWUP-RE1b; a regression from ad27 in REQ-AD224's `rewrittenBefore`) ----
/**
 * Lane E's r28e03 world (the coordinator's `pf/` kit, `book3`): three sheets of plain numbers (rows 0-15, columns 0-9),
 * no formula; `array`: `=SEQUENCE(2)` at Tab2 I15. A peer writes Tab2's group `g` (formula cells C3 `=Tab1!$C$4*100` and
 * C7 `=Tab1!B2`, the plain member F6, the text members H8 and H9 `{f:'B1', si:'g'}`) and the siblings' cells.
 */
function e3World(array: boolean): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const [i, id] of ['s1', 's2', 's3'].entries()) {
        const d: Cells = {};
        for (let r = 0; r < 16; r++) for (let c = 0; c < 10; c++) if ((r + c + i) % 3 !== 0) (d[r] ??= {})[c] = num(((r * 5 + c * 3 + i) % 9) + 1);
        if (array && id === 's2') (d[14] ??= {})[8] = { f: '=SEQUENCE(2)' };
        b.sheets.set(id, extractSheet({ name: ['Tab1', 'Tab2', 'Tab3'][i]!, rowCount: 24, columnCount: 14, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}
const E3G: Cells = { 2: { 2: { f: '=Tab1!$C$4*100', si: 'g' } }, 6: { 2: { f: '=Tab1!B2', si: 'g' } }, 5: { 5: { si: 'g' } }, 7: { 7: { f: 'B1', si: 'g' } }, 8: { 7: { f: 'B1', si: 'g' } } };
/** the group written by a peer, with `extra` (the bare Univer writes the same cells with commands) */
const e3Group = (extra: Cells = {}): Step => {
    const cells: Cells = structuredClone(E3G);
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (cells[Number(r)] ??= {})[Number(c)] = x;
    return peerStep('peer writes the group', [cellsOp('s2', cells)], async (h) => {
        for (const [r, row] of Object.entries(cells)) for (const [c, x] of Object.entries(row)) await put(h, 's2', Number(r), Number(c), { v: null, t: null, ...(x as object) });
    });
};
// ---- R28A-F3 (lane F's old-tm-unit; its n16, n17, n18 and the `f: ''` case; REQ-AD234, REQ-AD241) ----
/**
 * `textMembersOf` on a bare Univer's own formula data (what the engine reads as a calculation starts): one range per column
 * from its first text member to its last, up to `MEMBER_COLUMNS` (32) columns; one box past it; nothing for a member with
 * `f: ''` (the engine records `{f: '', si}`, the same identity, REQ-AD242: the plugin keeps its result), a second formula
 * cell of a group, a plain formula. In each column c of `cols`: the group's formula cell (20, c) `=H1*2`, text members
 * (3, c) `{f: 'B1'}` and (9, c) `{f: '='}`, an ordinary member (12, c). The Univer-level tests (adapters.r27's R27A-A4)
 * see the ranges only through values, and a bound one off (31 or 33, `<` for `<=`) computes the same values there.
 */
function membersBook(sheets: Array<[string, Cells]>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const [id, d] of sheets) {
        b.sheets.set(id, extractSheet({ name: `T${id}`, rowCount: 40, columnCount: 80, cellData: d } as never));
        b.order.push(id);
    }
    return b;
}
const memberCols = (cols: number[], k = 'g'): Cells => {
    const d: Cells = {};
    for (const c of cols) {
        (d[20] ??= {})[c] = { f: '=H1*2', si: `${k}${c}` };
        (d[3] ??= {})[c] = { f: 'B1', si: `${k}${c}` };
        (d[9] ??= {})[c] = { f: '=', si: `${k}${c}` };
        (d[12] ??= {})[c] = { si: `${k}${c}` };
    }
    return d;
};
async function memberRanges(sheets: Array<[string, Cells]>): Promise<string[]> {
    const o = bare(membersBook(sheets));
    await rest(o);
    const fdm = o.univer.__getInjector().get(FormulaDataModel) as unknown as { getFormulaData(): unknown };
    return textMembersOf(o, fdm.getFormulaData()).map((x) => `${x.sheetId}:${x.range.startRow}-${x.range.endRow},${x.range.startColumn}-${x.range.endColumn}`).sort();
}
describe('R28A-F3 (REQ-AD234, REQ-AD241): the dirty ranges `textMembersOf` names, at the bound of `MEMBER_COLUMNS` and for an empty `f`', () => {
    const at = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    it('one range per column, from its first text member to its last; the formula cell and an ordinary member are none', async () => {
        expect(await memberRanges([['s1', memberCols([2, 5])]])).toEqual(['s1:3-9,2-2', 's1:3-9,5-5']);
    }, 60_000);
    it('31 and 32 columns are named one by one; 33 make one box', async () => {
        expect(MEMBER_COLUMNS).toBe(32);
        const one = (n: number) => at(n).map((c) => `s1:3-9,${c}-${c}`).sort();
        expect(await memberRanges([['s1', memberCols(at(31))]])).toEqual(one(31));
        expect(await memberRanges([['s1', memberCols(at(32))]])).toEqual(one(32));
        expect(await memberRanges([['s1', memberCols(at(33))]])).toEqual(['s1:3-9,1-33']);
    }, 60_000);
    it('the box spans the first to the last row of all the columns, each sheet by itself', async () => {
        const a = memberCols(Array.from({ length: 34 }, (_, i) => i + 2));
        (a[1] ??= {})[10] = { f: 'B1', si: 'g10' };
        expect(await memberRanges([['s1', a], ['s2', memberCols([4])]])).toEqual(['s1:1-9,2-35', 's2:3-9,4-4']);
    }, 60_000);
    it('`f: \'\'` on a member, a second formula cell of a group and a plain formula are no text members', async () => {
        const d: Cells = { 20: { 2: { f: '=H1*2', si: 'g' } }, 3: { 2: { f: '', si: 'g' }, 4: { f: '=H2*3', si: 'g' } }, 5: { 2: { f: '=H1' } } };
        expect(await memberRanges([['s1', d]])).toEqual([]);
        // the control: the same member with a text `f` is one
        const e: Cells = { 20: { 2: { f: '=H1*2', si: 'g' } }, 3: { 2: { f: 'B1', si: 'g' }, 4: { f: '=H2*3', si: 'g' } }, 5: { 2: { f: '=H1' } } };
        expect(await memberRanges([['s1', e]])).toEqual(['s1:3-3,2-2']);
    }, 60_000);
});

const E3_AT: Array<[number, number]> = [[7, 7], [8, 7], [9, 7], [5, 5], [11, 1], [13, 0], [14, 0]];
const e3Log = (A: Side, B: Side, b: Headless) => `A ${JSON.stringify(E3_AT.map(([r, c]) => shown(A.h, 's2', r, c)))} B ${JSON.stringify(E3_AT.map(([r, c]) => shown(B.h, 's2', r, c)))} bare ${JSON.stringify(E3_AT.map(([r, c]) => shown(b, 's2', r, c)))} H8 A ${JSON.stringify(rawCell(A.h, 's2', 7, 7))}`;
const undoRedo: Step[] = [host('undo', (h) => sx(h, UndoCommand.id)), host('redo', (h) => sx(h, RedoCommand.id))];
describe('R28A-E3 (REQ-AD224 as round 28 corrects it, REQ-AD242; a regression from ad27): a cell\'s formula identity is `(f, si)`; a write that keeps a text member\'s `f` and takes its `si` away (the formula plugin\'s rewrite takes both, the write names `f`) changes it, and the value it left is taken; every party agrees at rest after the write, its undo and its redo', () => {
    const CASES: Array<[string, Cells, Step[]]> = [
        ["R28A-E3: the host writes `{f:'B1'}` (no `si`) over the text member H8", {}, [host("H8 {f:'B1'}", (h) => put(h, 's2', 7, 7, { f: 'B1' })), ...undoRedo]],
        ["the same written by a peer (`cells.set` of `{f:'B1'}`)", {}, [peerStep("peer H8 {f:'B1'}", [cellsOp('s2', { 7: { 7: { f: 'B1' } } })], (h) => put(h, 's2', 7, 7, { f: 'B1' }))]],
        ["the host writes `{f:'B1'}` over both text members H8:H9 in one write", {}, [host("H8:H9 {f:'B1'}", (h) => ex(h, SetRangeValuesCommand.id, { subUnitId: 's2', range: rng(7, 7, 8, 7), value: { 7: { 7: { f: 'B1' } }, 8: { 7: { f: 'B1' } } } })), ...undoRedo]],
        ["a sibling: the host adds `si` (`{f:'B1', si:'g'}` over `{f:'B1'}` at H10)", { 9: { 7: { f: 'B1' } } }, [host("H10 {f:'B1', si:'g'}", (h) => put(h, 's2', 9, 7, { f: 'B1', si: 'g' })), ...undoRedo]],
        ["a sibling: the host changes H8's `si` to another group's (`{f:'B1', si:'h'}`; h's formula cell B11 `=Tab1!$C$4*7`)", { 10: { 1: { f: '=Tab1!$C$4*7', si: 'h' } }, 11: { 1: { si: 'h' } } }, [host("H8 {f:'B1', si:'h'}", (h) => put(h, 's2', 7, 7, { f: 'B1', si: 'h' })), ...undoRedo]],
        ["a sibling: the host drops `si` and keeps a real formula (`{f:'=H1'}` over `{f:'=H1', si:'k'}` at A13; k's members A14, text A15)", { 12: { 0: { f: '=H1', si: 'k' } }, 13: { 0: { si: 'k' } }, 14: { 0: { f: 'B1', si: 'k' } } }, [host("A13 {f:'=H1'}", (h) => put(h, 's2', 12, 0, { f: '=H1' })), ...undoRedo]],
        ["a sibling: the host drops `si` on g's last formula cell (`{f:'=Tab1!B2'}` over C7)", {}, [host("C7 {f:'=Tab1!B2'}", (h) => put(h, 's2', 6, 2, { f: '=Tab1!B2' })), ...undoRedo]],
        ["control: the host writes H8 as it is (`{f:'B1', si:'g'}`)", {}, [host("H8 {f:'B1', si:'g'}", (h) => put(h, 's2', 7, 7, { f: 'B1', si: 'g' })), ...undoRedo]],
    ];
    for (const [wname, array] of WORLDS) {
        for (const [name, extra, list] of CASES) {
            it(`${name} [${wname}]`, async () => {
                const first = await steps(() => e3World(array), [e3Group(extra), ...list], e3Log, `E3 ${name} [${wname}]`);
                expect(first).toBe('');
            }, 180_000);
        }
    }
});

// ---- R28A-C1 (lane C's e23; FOLLOWUP-C1; LIM-AD77 (iv), 10 LIM-241): pinned ----
/**
 * FOLLOWUP-E2's workbook with its extras (`adapters.r27.test.ts` `e2Book('member', true)`): Tab1 D2 = 1; text members D3,
 * D4 `{f:'B1', si:'g'}` (D4 shows 0, the reference H4; D3 nothing); E3 `=D3`; F3 `=INDIRECT("D4")`; the head D15
 * `=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)`; H6 = 40, D6 `{si:'g'}` (40), D7 `{f:'B1', si:'g'}`, E7 `=D7+1`.
 */
function e2Book(array = false): Book {
    const t1: Cells = {
        1: { 3: num(1) },
        2: { 3: { f: 'B1', si: 'g' }, 4: { f: '=D3' }, 5: { f: '=INDIRECT("D4")' } },
        3: { 3: { f: 'B1', si: 'g' } },
        5: { 3: { si: 'g' }, 7: num(40) },
        6: { 3: { f: 'B1', si: 'g' }, 4: { f: '=D7+1' } },
        14: { 3: { f: '=CHOOSE(IF(N(D14)=N(E14),1,2),H15,5)', si: 'g' } },
    };
    if (array) t1[20] = { 0: { f: '=SEQUENCE(2)' } };
    return bookOf([['s1', 'Tab1', t1], ['s2', 'Tab2', {}], ['s3', 'Tab3', {}]]);
}
const STYLES: Array<[string, (h: Headless) => unknown, Record<string, unknown> | null]> = [
    ['bold', (h) => sx(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(3, 3), style: { type: 'bl', value: 1 } }), { bl: 1 }],
    ['a border', (h) => sx(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(3, 3)], value: { type: 'all', style: 1, color: '#000000' } }), null],
    ['its format cleared', (h) => sx(h, ClearSelectionFormatCommand.id, { subUnitId: 's1', ranges: [rng(3, 3)] }), null],
];
describe('R28A-C1 (LIM-AD77 (iv), 10 LIM-241; pinned): a style on a text member, a peer\'s write over it, then the host\'s undo, which writes the whole member back: the receiver shows nothing, as its bare Univer; the author, a joiner and a reload show the value', () => {
    for (const [sname, style, s] of STYLES) {
        it(`${sname}, a peer's D4 = 3, the host's undo (no array): A 0 as the bare author, B nothing as the bare receiver; a later write a formula reads and a full calculation leave it; a reload ends it`, async () => {
            const A = joiner(e2Book(), 'A');
            const B = joiner(e2Book(), 'B');
            const ba = bare(e2Book()); // the bare author: the host's commands, the peer's write as a mutation
            const bb = bare(e2Book()); // the bare receiver: what B is given, as writes
            await rest(A.h, B.h, ba, bb);
            style(A.h);
            style(ba);
            const op1 = pass(A, B);
            await settle(A, B);
            if (s) sx(bb, SRV, { subUnitId: 's1', cellValue: { 3: { 3: { s } } } });
            const peer = cellsOp('s1', { 3: { 3: num(3) } });
            for (const x of [A, B]) x.ed.apply(structuredClone([peer]));
            sx(ba, SRV, { subUnitId: 's1', cellValue: { 3: { 3: { ...num(3), f: null, si: null } } } });
            sx(bb, SRV, { subUnitId: 's1', cellValue: { 3: { 3: { ...num(3), f: null, si: null } } } });
            await settle(A, B);
            await rest(ba, bb);
            sx(A.h, UndoCommand.id);
            sx(ba, UndoCommand.id);
            const op3 = pass(A, B);
            await settle(A, B);
            sx(bb, SRV, { subUnitId: 's1', cellValue: { 3: { 3: { f: 'B1', si: 'g', v: null, t: null, s: null } } } });
            await rest(A.h, B.h, ba, bb);
            const { h: o } = await stableFresh(cloneBook(A.ed.model));
            open.push(o);
            const got = [shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(ba, 's1', 3, 3), shown(bb, 's1', 3, 3), shown(o, 's1', 3, 3)];
            const digests = new Set([digestBook(A.ed.model), digestBook(B.ed.model)]).size;
            console.log(`R28 C1 ${sname} | ops ${JSON.stringify(op1)} ${JSON.stringify(op3)} | D4 A, B, bare author, bare receiver, fresh ${JSON.stringify(got)} | digests ${digests === 1 ? 'equal' : 'differ'}`);
            expect(digests).toBe(1);
            expect(got).toEqual([0, null, 0, null, 0]);
            // a later write a formula reads (D4's formula reads D3; D3's reads D2), then a full calculation: nothing changes
            for (const h of [A.h, ba, bb]) await put(h, 's1', 1, 3, num(1));
            await settle(A, B);
            await rest(ba, bb);
            for (const h of [A.h, B.h, ba, bb]) fullCalc(h);
            await settle(A, B);
            await rest(ba, bb);
            const later = [shown(A.h, 's1', 3, 3), shown(B.h, 's1', 3, 3), shown(ba, 's1', 3, 3), shown(bb, 's1', 3, 3)];
            console.log(`R28 C1 ${sname} | after a later write and a full calculation ${JSON.stringify(later)}`);
            expect(later).toEqual([0, null, 0, null]);
            // a reload ends it: a joiner of the model shows 0, as a fresh Univer; B reloaded too
            const C = joiner(A.ed.model, 'C');
            B.ed.load(cloneBook(B.ed.model));
            await rest(C.h, B.h);
            expect([shown(C.h, 's1', 3, 3), shown(B.h, 's1', 3, 3)]).toEqual([0, 0]);
        }, 60_000);
        it(`control: ${sname} and the host's undo with no peer's write between: every party agrees`, async () => {
            const first = await steps(e2Book, [host(sname, style), host('undo', (h) => sx(h, UndoCommand.id))], (A, B, b) => `D4 A ${String(shown(A.h, 's1', 3, 3))} B ${String(shown(B.h, 's1', 3, 3))} bare ${String(shown(b, 's1', 3, 3))}`, `C1 control ${sname}`);
            expect(first).toBe('');
        }, 60_000);
    }
});

// ---- R28A-C2 (lane C's e20; FOLLOWUP-C2; a variant of R27A-E2): a command on a group's formula cell and its undo in one tick ----
type HeadAct = (h: Headless, r: number, c: number) => unknown;
/** lane C's e20 acts, on a cell (r, c) of Tab1: writes, styles, clears, moves, structure */
const HEAD_ACTS: Array<[string, HeadAct]> = [
    ['bold', (h, r, c) => sx(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(r, c), style: { type: 'bl', value: 1 } })],
    ['border', (h, r, c) => sx(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(r, c)], value: { type: 'all', style: 1, color: '#000000' } })],
    ['clearfmt', (h, r, c) => sx(h, ClearSelectionFormatCommand.id, { subUnitId: 's1', ranges: [rng(r, c)] })],
    ['write7', (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: num(7) } } })],
    ['writeF', (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: { f: '=H15+1' } } } })],
    ['clearc', (h, r, c) => sx(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(r, c)] })],
    ['clearall', (h, r, c) => sx(h, ClearSelectionAllCommand.id, { subUnitId: 's1', ranges: [rng(r, c)] })],
    ['asis', (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: { f: 'B1', si: 'g' } } } })],
    ['asis0', (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: { f: 'B1', si: 'g', v: 0, t: 2 } } } })],
    ['siOnly', (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: { si: 'g' } } } })],
    ['moveAway', (h, r, c) => ex(h, MoveRangeCommand.id, { subUnitId: 's1', fromSubUnitId: 's1', toSubUnitId: 's1', fromRange: rng(r, c), toRange: rng(r, c + 6) })],
    ['moveOnto', (h, r, c) => ex(h, MoveRangeCommand.id, { subUnitId: 's1', fromSubUnitId: 's1', toSubUnitId: 's1', fromRange: rng(r, 8), toRange: rng(r, c) })],
    ['moveToS2', (h, r, c) => ex(h, MoveRangeCommand.id, { subUnitId: 's1', fromSubUnitId: 's1', toSubUnitId: 's2', fromRange: rng(r, c), toRange: rng(r, c) })],
    ['insDown', (h, r, c) => ex(h, InsertRangeMoveDownCommand.id, { subUnitId: 's1', range: rng(r, c) })],
    ['delUp', (h, r, c) => ex(h, DeleteRangeMoveUpCommand.id, { subUnitId: 's1', range: rng(r, c) })],
    ['insRow', (h, r) => ex(h, InsertRowCommand.id, { subUnitId: 's1', range: { startRow: r, endRow: r, startColumn: 0, endColumn: 13, rangeType: 1 }, direction: 0, cellValue: {} })],
    ['delRow', (h, r) => ex(h, RemoveRowCommand.id, { subUnitId: 's1', range: { startRow: r, endRow: r, startColumn: 0, endColumn: 13, rangeType: 1 } })],
];
/** ticks: within one the commands run back to back (awaited, no engine rest), between two the engine comes to rest */
const HEAD_SEQS: Array<[string, string[][]]> = [
    ['X,undo', [['X', 'undo']]],
    ['X|undo', [['X'], ['undo']]],
    ['X,undo|redo', [['X', 'undo'], ['redo']]],
    ['X|undo|redo', [['X'], ['undo'], ['redo']]],
    ['X,undo,redo', [['X', 'undo', 'redo']]],
];
/**
 * The host runs `act` on (r, c) and undo and redo by `seq`, on A and on the bare author `b`; after every tick A, B, a
 * joiner and a fresh Univer are compared at rest (`check`), `watch` read on A, B, the bare author and the fresh Univer
 * (`ticks`: per tick, per watched cell, `[A, B, bare, fresh]`).
 */
async function headRun(world: () => Book, act: HeadAct, at: [number, number], seq: string[][], watch: Array<[string, number, number]>): Promise<{ first: string; lines: string[]; ticks: unknown[][][] }> {
    const A = joiner(world(), 'A');
    const B = joiner(world(), 'B');
    const b = bare(world());
    await rest(A.h, B.h, b);
    const look = async () => {
        const { h: o } = await stableFresh(cloneBook(A.ed.model));
        open.push(o);
        return watch.map(([, r, c]) => [shown(A.h, 's1', r, c), shown(B.h, 's1', r, c), shown(b, 's1', r, c), shown(o, 's1', r, c)]);
    };
    const fmt = (v: unknown[][]) => watch.map(([n], i) => `${n} ${JSON.stringify(v[i])}`).join(' ');
    const start = await check(A, B);
    const lines = [`load: ${fmt(await look())}${start.length ? ` | ${start.join(' ; ')}` : ''}`];
    let first = start.length ? `load: ${start.join(' ; ')}` : '';
    const ticks: unknown[][][] = [];
    for (const [i, tick] of seq.entries()) {
        for (const x of tick) {
            for (const h of [A.h, b]) {
                try {
                    if (x === 'undo') sx(h, UndoCommand.id);
                    else if (x === 'redo') sx(h, RedoCommand.id);
                    else await act(h, ...at);
                } catch (e) {
                    if (h === A.h) lines.push(`(A threw ${x}: ${(e as Error).message.slice(0, 80)})`);
                }
            }
        }
        await rest(b);
        const diffs = await check(A, B);
        await rest(b);
        const got = await look();
        ticks.push(got);
        lines.push(`${tick.join('+')}: ${fmt(got)}${diffs.length ? ` | ${diffs.join(' ; ')}` : ''}`);
        if (diffs.length && !first) first = `tick ${i} (${tick.join('+')}): ${diffs.join(' ; ')}`;
    }
    return { first, lines, ticks };
}
const E2_WATCH: Array<[string, number, number]> = [['D3', 2, 3], ['D4', 3, 3], ['D6', 5, 3], ['D7', 6, 3], ['E3', 2, 4], ['F3', 2, 5], ['E7', 6, 4]];
const E1_WATCH: Array<[string, number, number]> = [['D6', 5, 3], ['D7', 6, 3], ['F1', 0, 5]];
describe('R28A-C2 (REQ-AD90 as corrected, REQ-AD224; a variant of R27A-E2): a command on the group\'s formula cell D15 and its undo in one tick leave the text member D4 as the bare author shows it, 0, on A, B, a joiner and a fresh Univer', () => {
    const SHAPES = ['asis', 'asis0', 'moveAway', 'moveOnto', 'moveToS2'];
    for (const name of SHAPES) {
        it(`${name}@D15 and undo in one tick (E2's world, no array): D4 A, B, bare author 0; every party agrees at rest`, async () => {
            const act = HEAD_ACTS.find(([n]) => n === name)![1];
            const { first, lines, ticks } = await headRun(() => e2Book(), act, [14, 3], [['X', 'undo']], E2_WATCH);
            console.log(`R28 C2 ${name}@D15 X,undo | ${lines.join(' | ')}`);
            expect(ticks[0]![1], 'D4 on A, B, the bare author and the fresh Univer').toEqual([0, 0, 0, 0]);
            expect(first).toBe('');
        }, 60_000);
    }
});
/**
 * E2's world: every party agrees at rest after every tick. FOLLOWUP-E1's world is LIM-AD85's state by construction: any
 * calculation that computes a formula writes the pre-calculation's record D6 = 0 (ASM-AD169, the engine's own), on the
 * bare author as on A, and on B when what goes out makes its engine compute (a style's cells, ASM-AD176, which REQ-AD235
 * tells the author's engine of too), so the parties need not agree there; what is asserted is the rule for the author's
 * own commands (REQ-AD224, REQ-AD235): at every watched cell after every tick A shows what the bare author given the
 * same commands shows, what B shows (it applied what went out), or what the fresh Univer shows, never a fourth thing.
 */
describe('R28A-C2 siblings (FOLLOWUP-C2, FOLLOWUP-C2b): every act of lane C\'s matrix on the formula cell of a group, in E2\'s world (D15) and in FOLLOWUP-E1\'s (D15, whose members read other cells), undo and redo in the same tick and the next, no array and an array: in E2\'s world every party agrees at rest after every tick; in E1\'s the author shows what the bare author or the fresh Univer shows', () => {
    const SIB_WORLDS: Array<[string, (array: boolean) => Book, Array<[string, number, number]>, boolean]> = [
        ['E2', (array) => e2Book(array), E2_WATCH, true],
        ['E1', (array) => e1World(array), E1_WATCH, false],
    ];
    for (const [wn, world, watch, agree] of SIB_WORLDS) {
        for (const [wname, array] of WORLDS) {
            for (const [name, act] of HEAD_ACTS) {
                it(`${name}@D15 [${wn}, ${wname}]: ${HEAD_SEQS.map(([n]) => n).join('; ')}`, async () => {
                    const bad: string[] = [];
                    for (const [sname, seq] of HEAD_SEQS) {
                        const { first: diff, lines, ticks } = await headRun(() => world(array), act, [14, 3], seq, watch);
                        const third = ticks.flatMap((t, i) => t.flatMap((v, j) => (v[0] === v[1] || v[0] === v[2] || v[0] === v[3] ? [] : [`tick ${i} ${watch[j]![0]} A ${String(v[0])} B ${String(v[1])} bare ${String(v[2])} fresh ${String(v[3])}`])));
                        const first = agree ? diff : third.join(' ; ');
                        for (const x of open.splice(0).reverse()) {
                            try {
                                x.dispose();
                            } catch {
                                // disposed already
                            }
                        }
                        if (first) {
                            bad.push(`${sname}: ${first}`);
                            console.log(`R28 C2 sibling ${name}@D15 [${wn}, ${wname}] ${sname} | ${lines.join(' | ')}`);
                        }
                    }
                    console.log(`R28 C2 sibling ${name}@D15 [${wn}, ${wname}] | ${bad.length ? bad.join(' || ') : 'agree'}`);
                    expect(bad).toEqual([]);
                }, 300_000);
            }
        }
    }
});

/**
 * FOLLOWUP-C2b's audit of the author-side compensations for the host's own writes that send nothing: REQ-AD224's
 * `ownResults` took a value from a cell whose content the tick left as the model holds it (a member written as it is with
 * another value; written over and written back), so nothing went out and B kept the value, as the bare author did; the
 * author alone showed nothing and nothing gave the value back. Now (`ownBack`) the value is put back when the engine's
 * calculation starts, and the calculation and REQ-AD229's run bring the oracle's value. E2's world, no array (with one,
 * REQ-AD122's run healed it).
 */
describe('FOLLOWUP-C2b (REQ-AD224 as corrected; a variant of R27A-E2): a write of the host that the model takes as no change keeps the cell\'s value on the author; A, B, a joiner and a fresh Univer agree at rest', () => {
    const W = (cell: unknown): HeadAct => (h, r, c) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: cell } } });
    const CASES: Array<[string, HeadAct[]]> = [
        ["D4 written as it is with the value 9 ({f:'B1', si:'g', v:9})", [W({ f: 'B1', si: 'g', v: 9, t: 2 })]],
        ['D4 written 7, then as it is with its value 0, in one tick', [W(num(7)), W({ f: 'B1', si: 'g', v: 0, t: 2 })]],
        ['D4 written 7, then as it is with the value 9, in one tick', [W(num(7)), W({ f: 'B1', si: 'g', v: 9, t: 2 })]],
        ['D4 cleared, then written as it is with its value 0, in one tick', [(h, r, c) => sx(h, ClearSelectionContentCommand.id, { subUnitId: 's1', ranges: [rng(r, c)] }), W({ f: 'B1', si: 'g', v: 0, t: 2 })]],
    ];
    for (const [name, acts] of CASES) {
        it(`${name} (no array): nothing goes out; D4 0 on A, B, a joiner and the fresh Univer`, async () => {
            const { first, lines, ticks } = await headRun(() => e2Book(), async (h, r, c) => {
                for (const a of acts) await a(h, r, c);
            }, [3, 3], [['X']], E2_WATCH);
            console.log(`R28 C2b ${name} | ${lines.join(' | ')}`);
            expect(ticks[0]![1]!.filter((_, i) => i !== 2), 'D4 on A, B and the fresh Univer').toEqual([0, 0, 0]);
            expect(first).toBe('');
        }, 60_000);
    }
    // R27A-E2's own write (D4 as it is, with its 0) is judged by the cell before the formula plugin's rewrite: nothing of it
    // changes, so nothing is taken, and the author shows 0 at every moment, as the bare author does. `ownBack` would put a
    // taken 0 back only when the calculation starts: judged by the cell after the rewrite (mutant A1022), the author showed
    // nothing in between (a host's render of the tick), and only this moment tells the two apart
    it('R27A-E2\'s write of D4 as it is with its 0: the author shows 0 right after the write too, as the bare author does (no value taken and put back)', async () => {
        const A = joiner(e2Book(), 'A');
        const b = bare(e2Book());
        await rest(A.h, b);
        expect([shown(A.h, 's1', 3, 3), shown(b, 's1', 3, 3)]).toEqual([0, 0]);
        for (const h of [A.h, b]) sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(3, 3), value: { 3: { 3: { f: 'B1', si: 'g', v: 0, t: 2 } } } });
        const now = [shown(A.h, 's1', 3, 3), shown(b, 's1', 3, 3)];
        await rest(A.h, b);
        const after = [shown(A.h, 's1', 3, 3), shown(b, 's1', 3, 3)];
        console.log(`R28 C2b as it is, synchronously | right after A/bare ${JSON.stringify(now)} | at rest ${JSON.stringify(after)}`);
        expect(now).toEqual([0, 0]);
        expect(after).toEqual([0, 0]);
    }, 60_000);
});

// ---- R28A-F1 (lane F's pq3, pq4; FOLLOWUP-F1; a variant of R27A-B3): a flush while a mutation is in flight ----
/** REQ-AD78's own example (`adapters.r27.test.ts` `numfmtBook`): Tab1 A2 the text "3.5", F1 `=SUM(A1:B2)`, F2 `=ISNUMBER(A2)`; nothing stale */
const numfmtBook = () => bookOf([['s1', 'Tab1', { 0: { 0: num(1), 5: { f: '=SUM(A1:B2)' } }, 1: { 0: { v: '3.5', t: 1 }, 5: { f: '=ISNUMBER(A2)' } } }]]);
/**
 * What is in flight when the style runs: a mutation with no replication rule (an `exclusive` op, REQ-AD72) executed
 * through the async `executeCommand` and not awaited (lane F's), and a defined name no formula uses (it goes out as an
 * `exclusive` op too, lane A's p01c).
 */
const IN_FLIGHT: Array<[string, (h: Headless) => Promise<unknown>]> = [
    ['an exclusive mutation (no replication rule)', (h) => ex(h, 'sheet.mutation.delete-range-protection', { subUnitId: 's1', ruleIds: ['nosuch1'] })],
    ['a defined name no formula uses', (h) => ex(h, InsertDefinedNameCommand.id, { id: 'n1', name: 'Zed', formulaOrRefString: 'Tab2!$A$1' })],
];
type Gap = 'none' | 'flush' | 'dirty' | 'alone';
const GAPS: Array<[string, Gap]> = [
    ['control: no flush in the gap', 'none'],
    ['the host flushes in the gap', 'flush'],
    ['an onDirty subscriber flushes in the gap', 'dirty'],
    ['control: the style alone', 'alone'],
];
/** the author runs `kind` (not awaited), then `style`, with a flush in the gap or not; B applies all that goes out */
async function inFlight(A: Side, B: Side, kind: (h: Headless) => Promise<unknown>, style: (h: Headless) => Promise<unknown>, gap: Gap): Promise<Op[]> {
    const out: Op[] = [];
    const off = gap === 'dirty' ? A.ed.onDirty(() => void out.push(...A.ed.flush())) : () => {};
    const x = gap === 'alone' ? undefined : kind(A.h);
    const st = style(A.h);
    if (gap === 'flush') out.push(...A.ed.flush());
    await Promise.all([x, st]);
    await turn();
    await turn();
    off();
    out.push(...A.ed.flush());
    if (out.length) B.ed.apply(structuredClone(out));
    await rest(A.h, B.h);
    await turn();
    await settle(A, B);
    await rest(A.h, B.h);
    return out;
}
const sameAB = (d: string) => d.startsWith('A~B') || d === 'digests differ';
describe('R28A-F1 (REQ-AD235; a variant of R27A-B3): a flush while a mutation is in flight keeps the notes of the tick: the author\'s engine is told of a style\'s cells when its `cells.set` goes out, however the host flushes; the author and the peer agree at rest', () => {
    const W77: Array<[string, boolean, (h: Headless) => Promise<unknown>, [number, number]]> = [
        ['bold on the member D3', false, (h) => ex(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(2, 3), style: { type: 'bl', value: 1 } }), [2, 3]],
        ['bold on the reader C3', false, (h) => ex(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(2, 2), style: { type: 'bl', value: 1 } }), [2, 3]],
        ['a border on the member D3', false, (h) => ex(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(2, 3)], value: { type: 'all', style: 1, color: '#000000' } }), [2, 3]],
        ['the format of the member D3 cleared (bold from the load)', true, (h) => ex(h, ClearSelectionFormatCommand.id, { subUnitId: 's1', ranges: [rng(2, 3)] }), [2, 3]],
    ];
    for (const [kname, kind] of IN_FLIGHT) {
        for (const [sname, boldD3, style, at] of W77) {
            for (const [gname, gap] of GAPS) {
                if (gap === 'alone' && kind !== IN_FLIGHT[0]![1]) continue;
                it(`LIM-AD77's state (no array): ${kname} in flight, ${sname}: ${gname}`, async () => {
                    const A = joiner(w77(boldD3), 'A');
                    const B = joiner(w77(boldD3), 'B');
                    await rest(A.h, B.h);
                    await put(A.h, 's1', 2, 0, num(5));
                    await settle(A, B);
                    expect((await check(A, B)).filter(sameAB), 'the stale state: present clients alike').toEqual([]);
                    const ops = await inFlight(A, B, kind, style, gap);
                    const got = [shown(A.h, 's1', ...at), shown(B.h, 's1', ...at), shown(A.h, 's1', 0, 4), shown(B.h, 's1', 0, 4)];
                    const diffs = await check(A, B);
                    console.log(`R28 F1 LIM-AD77 ${kname} | ${sname} | ${gname} | ops ${ops.map((o) => o.t).join(',') || '-'} | D3 A,B E1 A,B ${JSON.stringify(got)} | ${diffs.join(' ; ') || 'agree'}`);
                    expect(got[0]).toEqual(got[1]);
                    expect(got[2]).toEqual(got[3]);
                    expect(diffs.filter(sameAB)).toEqual([]);
                }, 120_000);
            }
        }
        const NUMFMT: Array<[string, (h: Headless) => Promise<unknown>, unknown[]]> = [
            ['a number format 0.00 on the text "3.5" in A2', (h) => ex(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(1, 0), style: { type: 'n', value: { pattern: '0.00' } } }), [4.5, 1]],
            ['control: a border on A2', (h) => ex(h, SetBorderBasicCommand.id, { subUnitId: 's1', ranges: [rng(1, 0)], value: { type: 'all', style: 1, color: '#000000' } }), [1, 0]],
            ['control: the format of A2 cleared', (h) => ex(h, ClearSelectionFormatCommand.id, { subUnitId: 's1', ranges: [rng(1, 0)] }), [1, 0]],
        ];
        for (const [sname, style, want] of NUMFMT) {
            for (const [gname, gap] of GAPS) {
                if (gap === 'alone' && kind !== IN_FLIGHT[0]![1]) continue;
                it(`REQ-AD78's example (nothing stale, no array): ${kname} in flight, ${sname}: ${gname}`, async () => {
                    const A = joiner(numfmtBook(), 'A');
                    const B = joiner(numfmtBook(), 'B');
                    await rest(A.h, B.h);
                    const ops = await inFlight(A, B, kind, style, gap);
                    const F = (x: Side) => [shown(x.h, 's1', 0, 5), shown(x.h, 's1', 1, 5)];
                    const diffs = await check(A, B);
                    console.log(`R28 F1 numfmt ${kname} | ${sname} | ${gname} | ops ${ops.map((o) => o.t).join(',') || '-'} | F1,F2 A ${JSON.stringify(F(A))} B ${JSON.stringify(F(B))} | ${diffs.join(' ; ') || 'agree'}`);
                    expect(F(A)).toEqual(want);
                    expect(F(B)).toEqual(want);
                    expect(diffs.filter(sameAB)).toEqual([]);
                }, 120_000);
            }
        }
    }
});

// ---- R28A-F1 through real Sessions (lane F's ps2; FOLLOWUP-F1b) ----
describe('R28A-F1 through real Sessions (FOLLOWUP-F1b, lane F\'s ps2; REQ-AD235): a Hub that takes exclusive operations, two Sessions, nothing stale; the host starts an exclusive mutation and sets the number format 0.00 on the text "3.5" in the same tick: A and B show F1, F2 [4.5, 1]', () => {
    for (const sync of [false, true]) {
        it(`${sync ? 'a synchronous Session schedule (its pump flushes while the exclusive mutation is in flight)' : 'the default (microtask) schedule (the A1 cluster\'s Hub; on round 28\'s main it splits too, where lane F\'s ps2 Hub did not)'}`, async () => {
            const k = cluster(numfmtBook, sync);
            const A = k.join('A');
            const B = k.join('B');
            expect(await k.calm()).toBe(true);
            // the loads' own runs of the stable result (REQ-AD122) are done before the host acts
            for (let i = 0; i < 20 && !(A.ed.settled && B.ed.settled); i++) {
                await turn();
                await rest(A.h, B.h);
                expect(await k.calm()).toBe(true);
            }
            expect([A.ed.settled, B.ed.settled]).toEqual([true, true]);
            const x = ex(A.h, 'sheet.mutation.delete-range-protection', { subUnitId: 's1', ruleIds: ['nosuch1'] });
            const st = ex(A.h, SetStyleCommand.id, { subUnitId: 's1', range: rng(1, 0), style: { type: 'n', value: { pattern: '0.00' } } });
            await Promise.all([x, st]);
            for (let i = 0; i < 3; i++) {
                expect(await k.calm()).toBe(true);
                await turn();
                await rest(A.h, B.h);
            }
            const f = (s: Side) => [shown(s.h, 's1', 0, 5), shown(s.h, 's1', 1, 5)];
            console.log(`R28 F1b ${sync ? 'sync' : 'default'}: F1,F2 A ${JSON.stringify(f(A))} B ${JSON.stringify(f(B))}`);
            expect({ A: f(A), B: f(B) }).toEqual({ A: [4.5, 1], B: [4.5, 1] });
            expect((await compareSides([A, B], 4)).filter(present)).toEqual([]);
        }, 120_000);
    }
});

// ---- R28A-B1, R28A-B2 (lane B's q04, q07, r27b1-full; FOLLOWUP-B; variants of R27A-B1): pinned ----
/**
 * Real Sessions, a Hub and the in-memory network (lane B's harness): P a peer's Univer that runs host commands, F handed
 * P's entries back to back, S handed the first, the engine at rest, then the rest; J joins at the end. `op1` and `op2` run
 * on P in one task (`fast`) or with P's engine at rest between (`rest`).
 */
async function sessions(world: () => Book, op1: (h: Headless) => Promise<unknown>, op2: (h: Headless) => Promise<unknown>, mode: 'fast' | 'rest') {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => world(), room: { clientId: (key: string) => key }, now: () => clock.t });
    const net = new Net(hub);
    const join = (who: string) => {
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const editor = new UniverEditor(h, { undo: 'structure', rest: 8 });
        open.push(editor);
        let n = 0;
        const session = new Session({ unit: 'doc', editor, connect: net.connector(who), clock, random: () => 0.5, newKey: () => (n++ === 0 ? who : `${who}#${n}`), firstSeq: () => 0 });
        session.start();
        open.push({ dispose: () => void session.close() });
        return { who, h, editor, session };
    };
    const P = join('P');
    const F = join('F');
    const S = join('S');
    await net.settle();
    await rest(P.h, F.h, S.h);
    expect([P.session.phase, F.session.phase, S.session.phase]).toEqual(['live', 'live', 'live']);
    const link = (n: string) => net.live(n)[0]!;
    await op1(P.h);
    if (mode === 'rest') await rest(P.h);
    await turn();
    await op2(P.h);
    if (mode === 'rest') await rest(P.h);
    await turn();
    while (await net.stepUp(link('P'))) {
        // every entry of P reaches the Hub
    }
    const queued = (n: string) => link(n).down.filter((e) => e.kind === 'frame').length;
    while (queued('F') > 0 && (await net.stepDown(link('F')))) {
        // back to back
    }
    let first = true;
    while (queued('S') > 0) {
        await net.stepDown(link('S'));
        if (first) {
            first = false;
            await rest(S.h);
            await turn();
        }
    }
    const calm = async () => {
        await net.settle();
        await rest(P.h, F.h, S.h);
        await turn();
        await net.settle();
        await rest(P.h, F.h, S.h);
    };
    await calm();
    const J = join('J');
    await net.settle();
    await rest(P.h, F.h, S.h, J.h);
    return { P, F, S, J, net, calm, digests: new Set([P, F, S, J].map((x) => x.editor.digest())).size };
}
const at = (sheet: string, r: number, c: number) => (h: Headless) => shown(h, sheet, r, c);
const renameTab2 = (h: Headless) => h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's2', name: 'Other' });

describe('R28A-B1 (LIM-AD83, 10 LIM-243; pinned): in LIM-AD77\'s state, REQ-AD93\'s full calculation of a rename heals the clients that take it from a peer; the author, which takes none, keeps the stale D3 when its rename falls in the calculation of its write', () => {
    const d3 = at('s1', 2, 3);
    const A3 = (h: Headless) => put(h, 's1', 2, 0, num(5));
    it('through Sessions: P writes Tab1!A3 = 5 and renames Tab2 in one task: P nothing, F, S and a joiner 300; with P at rest between, all 300; both bare Univers nothing; what ends it', async () => {
        const fast = await sessions(w77, A3, renameTab2, 'fast');
        const got = [fast.P, fast.F, fast.S, fast.J].map((x) => d3(x.h));
        const slow = await sessions(w77, A3, renameTab2, 'rest');
        const got2 = [slow.P, slow.F, slow.S, slow.J].map((x) => d3(x.h));
        // the bare Univers: the two commands in one task, and with rest between (a rename starts no calculation in Univer)
        const b1 = bare(w77());
        const b2 = bare(w77());
        await rest(b1, b2);
        await Promise.all([A3(b1), renameTab2(b1)]);
        await A3(b2);
        await rest(b1, b2);
        await turn();
        await renameTab2(b2);
        await rest(b1, b2);
        const bareGot = [d3(b1), d3(b2)];
        console.log(`R28 B1 sessions | fast P,F,S,J ${JSON.stringify(got)} digests ${fast.digests === 1 ? 'equal' : 'differ'} | rest ${JSON.stringify(got2)} | bare one task, rest between ${JSON.stringify(bareGot)}`);
        expect([fast.digests, slow.digests]).toEqual([1, 1]);
        expect(got).toEqual([null, 300, 300, 300]);
        expect(got2).toEqual([300, 300, 300, 300]);
        expect(bareGot).toEqual([null, null]);
    }, 120_000);
    it('what ends it, each from the split: a full calculation on every client, a later write the member\'s formula reads (H3, as it is) on P, a reload of P: each brings P to 300', async () => {
        const ends: unknown[] = [];
        for (const end of ['full', 'write', 'reload'] as const) {
            const x = await sessions(w77, A3, renameTab2, 'fast');
            expect([x.P, x.F, x.S].map((y) => d3(y.h))).toEqual([null, 300, 300]);
            if (end === 'full') for (const y of [x.P, x.F, x.S]) fullCalc(y.h);
            else if (end === 'write') await put(x.P.h, 's1', 2, 7, num(300));
            else x.P.editor.load(cloneBook(x.P.editor.model));
            await x.calm();
            ends.push([x.P, x.F, x.S].map((y) => d3(y.h)));
        }
        console.log(`R28 B1 sessions ends | after a full calculation, a write of H3, a reload of P: ${JSON.stringify(ends)}`);
        expect(ends).toEqual([[300, 300, 300], [300, 300, 300], [300, 300, 300]]);
    }, 120_000);
    it('two clients: F applies A3 = 5 and the rename back to back, S a calculation apart: F nothing, S 300, a joiner 300 (lane B\'s r27b1-full)', async () => {
        const F = joiner(w77(), 'F');
        const S = joiner(w77(), 'S');
        await rest(F.h, S.h);
        const op1 = cellsOp('s1', { 2: { 0: num(5) } });
        const op2 = { t: 'sheet.set', sheet: 's2', props: { name: 'Other' } } as unknown as Op;
        F.ed.apply(structuredClone([op1]));
        F.ed.apply(structuredClone([op2]));
        S.ed.apply(structuredClone([op1]));
        await rest(F.h, S.h);
        await turn();
        S.ed.apply(structuredClone([op2]));
        await rest(F.h, S.h);
        await turn();
        await settle(F, S);
        const C = joiner(F.ed.model, 'C');
        await rest(C.h);
        const got = [shown(F.h, 's1', 2, 3), shown(S.h, 's1', 2, 3), shown(C.h, 's1', 2, 3)];
        console.log(`R28 B1 clients | F, S, joiner ${JSON.stringify(got)}`);
        expect(digestBook(F.ed.model)).toBe(digestBook(S.ed.model));
        expect(got).toEqual([null, 300, 300]);
    }, 120_000);
});

/** FOLLOWUP-E1's world in its moved state with Tab2 A1 = 1 and B1 `=A1*2` (lane B's q07 `e1(true)`) */
const e1Read = () => {
    const b = e1World();
    b.sheets.get('s2')!.cells.set(0, new Map([[0, { c: num(1) }], [1, { c: { f: '=A1*2' } }]]) as never);
    return b;
};
describe('R28A-B2 (LIM-AD85, 10 LIM-245; pinned in the first form of this round, now REQ-AD243): in LIM-AD85\'s state, the author\'s tell of a cell it styled (REQ-AD235) makes its engine compute D6 in the calculation of its next write; the text member D7, which the completion adds, reads the engine\'s record of D6, which is not what D6 shows: D6 joins the calculation (REQ-AD239 (iii)), and every present client and a joiner show the fresh value, however the two fall into calculations; both bare Univers keep the record', () => {
    const d6 = at('s1', 5, 3);
    const bold = (h: Headless) => h.commands.executeCommand(SetStyleCommand.id, { unitId: 'wb', subUnitId: 's1', range: rng(5, 3), style: { type: 'bl', value: 1 } });
    const A1 = (h: Headless) => put(h, 's2', 0, 0, num(2));
    it('through Sessions: P bolds D6 and writes Tab2!A1 = 2 (read by B1) in one task, and with P at rest between: P, F, S and a joiner 500; both bare Univers 0 (the first form of the round pinned P 500, F and S 0 in one task, and P, F, S 0 with P at rest between)', async () => {
        const fast = await sessions(e1Read, bold, A1, 'fast');
        const got = [fast.P, fast.F, fast.S, fast.J].map((x) => d6(x.h));
        const slow = await sessions(e1Read, bold, A1, 'rest');
        const got2 = [slow.P, slow.F, slow.S, slow.J].map((x) => d6(x.h));
        const b1 = bare(e1Read());
        const b2 = bare(e1Read());
        await rest(b1, b2);
        await Promise.all([bold(b1), A1(b1)]);
        await bold(b2);
        await rest(b1, b2);
        await turn();
        await A1(b2);
        await rest(b1, b2);
        const bareGot = [d6(b1), d6(b2)];
        console.log(`R28 B2 sessions | fast P,F,S,J ${JSON.stringify(got)} digests ${fast.digests === 1 ? 'equal' : 'differ'} | rest ${JSON.stringify(got2)} | bare one task, rest between ${JSON.stringify(bareGot)}`);
        expect([fast.digests, slow.digests]).toEqual([1, 1]);
        expect(got).toEqual([500, 500, 500, 500]);
        expect(got2).toEqual([500, 500, 500, 500]);
        expect(bareGot).toEqual([0, 0]);
    }, 120_000);
    it('no split to end (the first form of the round pinned what ended it): P, F and S show 500 after the two, and still after a full calculation on every client, a later write D6 reads (D5 = 0, which `N` reads as the empty cell) on P, and a reload of F and S', async () => {
        const ends: unknown[] = [];
        for (const end of ['full', 'write', 'reload'] as const) {
            const x = await sessions(e1Read, bold, A1, 'fast');
            expect([x.P, x.F, x.S].map((y) => d6(y.h))).toEqual([500, 500, 500]);
            if (end === 'full') for (const y of [x.P, x.F, x.S]) fullCalc(y.h);
            else if (end === 'write') await put(x.P.h, 's1', 4, 3, num(0));
            else for (const y of [x.F, x.S]) y.editor.load(cloneBook(y.editor.model));
            await x.calm();
            ends.push([x.P, x.F, x.S].map((y) => d6(y.h)));
        }
        console.log(`R28 B2 sessions ends | after a full calculation, a write of D5, a reload of F and S: ${JSON.stringify(ends)}`);
        expect(ends).toEqual([[500, 500, 500], [500, 500, 500], [500, 500, 500]]);
    }, 120_000);
});

// ---- lane D's QD1 (FOLLOWUP-L2; LIM-AD85, 10 LIM-245, 10 LIM-242): pinned ----
/**
 * Lane D's QD1 (its d54, the E1 world `e1World()`, clean: every party shows D6 = 500): a style on the text member D7 and
 * its undo in one tick (`bold-undo`), or D7 written as it is (`same-value`): nothing goes out, Univer's own calculation of
 * the writes runs on the author alone, and the engine selects D7 for it itself (the write's dirty range). D7 reads the
 * engine's record of D6 (ASM-AD169), and the engine writes that record into D6 (0): the bare author given the same
 * commands shows 0 too; the receiver, a joiner and the oracle show 500. The engine's own (LIM-AD85): the completion adds
 * nothing that reads the record (REQ-AD239 (iii) looks at what it adds), so it is as on the bare author. The same on F1
 * (`=INDIRECT("D7")`, which the engine selects itself) is cured: the completion adds D7, which reads D6's record, so D6
 * joins the calculation (REQ-AD243) and every party shows 500 (the bare author 0).
 */
describe('lane D\'s QD1 (LIM-AD85, 10 LIM-245, 10 LIM-242; pinned): a style on the text member D7 and its undo in one tick on the author: the author shows D6 0 as the bare author does, the receiver, a joiner and the oracle 500; what ends it', () => {
    const boldUndo = (r: number, c: number) => (h: Headless) => {
        sx(h, SetStyleCommand.id, { subUnitId: 's1', range: rng(r, c), style: { type: 'bl', value: 1 } });
        sx(h, UndoCommand.id);
    };
    const sameValue = (r: number, c: number) => (h: Headless) => {
        const x = rawCell(h, 's1', r, c) as Record<string, unknown> | null;
        sx(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: rng(r, c), value: { [r]: { [c]: { ...(x ?? {}) } } } });
    };
    const d6 = (h: Headless) => shown(h, 's1', 5, 3);
    async function quiet(go: (h: Headless) => unknown) {
        const A = joiner(e1World(), 'A');
        const B = joiner(e1World(), 'B');
        const ba = bare(e1World());
        const bb = bare(e1World());
        await rest(A.h, B.h, ba, bb);
        expect(await check(A, B)).toEqual([]);
        go(A.h);
        go(ba);
        const out = pass(A, B);
        await rest(A.h, B.h, ba, bb);
        await turn();
        await settle(A, B);
        await rest(ba, bb);
        return { A, B, ba, bb, out };
    }
    it('bold and undo on D7: the author 0 as the bare author; the receiver, a joiner, the oracle and the bare receiver 500; nothing goes out', async () => {
        const { A, B, ba, bb, out } = await quiet(boldUndo(6, 3));
        const diffs = await check(A, B);
        console.log(`R28 QD1 bold-undo D7 | ops ${JSON.stringify(out)} | D6 A ${String(d6(A.h))} B ${String(d6(B.h))} bare author ${String(d6(ba))} bare receiver ${String(d6(bb))} | ${diffs.join(' ; ')}`);
        expect(out).toEqual([]);
        expect([d6(A.h), d6(ba)]).toEqual([0, 0]);
        expect([d6(B.h), d6(bb)]).toEqual([500, 500]);
        // the difference, and only it: the author against the receiver, the joiner and the oracle at D6
        expect(diffs.filter((d) => !d.includes('s1!5,3:'))).toEqual([]);
        expect(diffs.some((d) => d.startsWith('A~B s1!5,3:'))).toBe(true);
    }, 120_000);
    it('the same with D7 written as it is (same-value): the author 0 as the bare author, the receiver 500', async () => {
        const { A, B, ba, bb } = await quiet(sameValue(6, 3));
        console.log(`R28 QD1 same-value D7 | D6 A ${String(d6(A.h))} B ${String(d6(B.h))} bare author ${String(d6(ba))} bare receiver ${String(d6(bb))}`);
        expect([d6(A.h), d6(ba), d6(B.h), d6(bb)]).toEqual([0, 0, 500, 500]);
    }, 120_000);
    it('what ends it, each from the split: a full calculation on the author, a later write D6 reads (D5 = 0, which `N` reads as the empty cell) on the author, a reload of the author: each brings the author to 500', async () => {
        const ends: unknown[] = [];
        for (const end of ['full', 'write', 'reload'] as const) {
            const { A, B } = await quiet(boldUndo(6, 3));
            expect([d6(A.h), d6(B.h)]).toEqual([0, 500]);
            if (end === 'full') fullCalc(A.h);
            else if (end === 'write') await put(A.h, 's1', 4, 3, num(0));
            else A.ed.load(cloneBook(A.ed.model));
            await rest(A.h, B.h);
            await settle(A, B);
            ends.push([d6(A.h), d6(B.h)]);
            expect(await check(A, B)).toEqual([]);
        }
        console.log(`R28 QD1 ends | after a full calculation, a write of D5, a reload of the author: ${JSON.stringify(ends)}`);
        expect(ends).toEqual([[500, 500], [500, 500], [500, 500]]);
    }, 120_000);
    it('cured on F1 (REQ-AD243): bold and undo, and F1 written as it is: every party shows D6 500, the bare author 0', async () => {
        for (const [name, go] of [['bold-undo F1', boldUndo(0, 5)], ['same-value F1', sameValue(0, 5)]] as const) {
            const { A, B, ba, bb } = await quiet(go);
            const diffs = await check(A, B);
            console.log(`R28 QD1 ${name} | D6 A ${String(d6(A.h))} B ${String(d6(B.h))} bare author ${String(d6(ba))} bare receiver ${String(d6(bb))} | ${diffs.join(' ; ') || 'agree'}`);
            expect(diffs).toEqual([]);
            expect([d6(A.h), d6(B.h), d6(ba), d6(bb)]).toEqual([500, 500, 0, 500]);
        }
    }, 120_000);
});

// ---- R28A-E2 (FOLLOWUP-EF §3a; lane E's r28e02 case 50011; 04 LIM-AD80, 10 LIM-242; pinned) ----
/**
 * From a clean start (A, B, the oracle and a bare Univer given the same commands agree), a host call that changes nothing
 * in the model makes Univer calculate on the author alone, and that calculation creates the stale value itself (LIM-AD85:
 * the engine's records of an `OFFSET` head's pre-calculation). Tab1: F2 `=INDIRECT("D4")`, the text members D3 and D4
 * `{f:'B1', si:'g'}`, H3 = 300, the head D15 `=OFFSET(H15,N(D14)-1,0)`; Tab3 A2 `=Tab2!C3+1`. The host removes Tab1's row
 * 8; then, in one tick, writes Tab3!A2 = 3 and undoes it (nothing goes out). D3: A 300 = the bare Univer, B and the
 * oracle 0. Pinned: it goes red when Univer (or a fix of this limitation) changes either side.
 */
describe('R28A-E2 (LIM-AD80, 10 LIM-242; pinned): from a clean start, a write and its undo in one tick make Univer calculate on the author alone; the author equals the bare Univer, the receiver the oracle', () => {
    it('seed 50011: row 8 of Tab1 removed, then Tab3!A2 = 3 written and undone in one tick: D3 A 300 = bare, B 0 = oracle', async () => {
        const book = () => bookOf([
            ['s1', 'Tab1', { 1: { 5: { f: '=INDIRECT("D4")' } }, 2: { 3: { f: 'B1', si: 'g' }, 7: num(300) }, 3: { 3: { f: 'B1', si: 'g' } }, 14: { 3: { f: '=OFFSET(H15,N(D14)-1,0)', si: 'g' } } }],
            ['s2', 'Tab2', {}],
            ['s3', 'Tab3', { 1: { 0: { f: '=Tab2!C3+1' } } }],
        ]);
        const at = (h: Headless) => shown(h, 's1', 2, 3);
        const list: Step[] = [
            host("Tab1's row 8 removed", (h) => ex(h, RemoveRowCommand.id, { subUnitId: 's1', range: { startRow: 7, endRow: 7, startColumn: 0, endColumn: 13, rangeType: 1 } })),
            host('Tab3!A2 = 3 written and undone (one tick)', both((h) => sx(h, SetRangeValuesCommand.id, { subUnitId: 's3', range: rng(1, 0), value: { 1: { 0: num(3) } } }), (h) => sx(h, UndoCommand.id))),
        ];
        const seen: string[] = [];
        const first = await steps(book, list, (A, B, b) => `D3 A ${String(at(A.h))} B ${String(at(B.h))} bare ${String(at(b))}`, 'R28A-E2 50011', async (name, { A, B, b }) => {
            const { h: o } = await stableFresh(cloneBook(A.ed.model));
            open.push(o);
            seen.push(`${name}: ${JSON.stringify([at(A.h), at(B.h), at(b), at(o)])}`);
        });
        console.log(`R28 R28A-E2 50011 | ${seen.join(' | ')}`);
        // before the last call every party agrees (a clean start)
        expect(seen[0]).toContain('[0,0,0,0]');
        // after it: A = the bare Univer = 300; B = the oracle = 0
        expect(seen[1]).toContain('[300,0,300,0]');
        expect(first).toContain('A~B s1!2,3');
    }, 120_000);
});
