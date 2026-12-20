/**
 * Property tests of batch "adapters-capture", family capture-diff: capture is a diff of Univer against the shadow at
 * the places marked (04 REQ-AD4), whatever the mutations' parameters say; a replica fed only what the author's editor
 * hands out holds what the author holds.
 *
 * - CD1 (04 REQ-AD115, REQ-AD95, REQ-AD4): generated insertions of rows and columns, by Univer's commands (which give the
 *   new lines the height or width of their anchor) or by lone mutations carrying `rowInfo` / `colInfo` (heights,
 *   widths, hidden), next to lines with properties of their own, flushed one by one or together: the replica holds
 *   what the author holds, the author's model is its Univer, and the replica hands nothing back (REQ-AD9).
 * - CD2 (04 REQ-AD3, REQ-AD4, REQ-AD34): the host's lone writes of values and styles executed with Univer's options
 *   (`onlyLocal`, `fromCollab`, `fromChangeset`, none) and of row heights, outside remote operations: each is captured as
 *   any edit; and a copy of a sheet of 7 000 cells, whose cells Univer puts in over several chunks, reaches the replica
 *   whole once the author has nothing left (flushes between Univer's idle steps, waited for by its scheduler, not by time).
 * - CD3 (10 LIM-5, 04 REQ-AD4, REQ-AD81): a shared formula (primary `=A1+1`, three members) and generated sequences of
 *   Univer's commands over it (a primary or member overwritten or styled, a row of it removed, a row inserted inside it,
 *   a primary or member moved away): the replica holds what the author holds, both models are the author's Univer, and
 *   the replica hands nothing back.
 * - CD4 (04 REQ-AD34): measured row heights (`set-worksheet-row-auto-height`) among generated edits: they hand nothing
 *   out (the flush after one alone is empty), the other edits go out as usual, and the replica holds the author's
 *   replicated state.
 *
 * Engine use: CD3 only, one shared formula `=A1+1` (no `SUMIF`/`AVERAGEIF`, 04 LIM-AD41); what is compared is the
 * replicated state, without formula results (REQ-AD64). Waits: testkit `engineSettled` and, in CD2, turns of the event
 * loop until Univer's lazy scheduler has no task (`SheetLazyExecuteScheduleService`, read through `__getInjector`, as
 * the regression test of R1P-2 does).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, emptyBook, extractSheet, normalizeBook } from '@univer-collab/ot';
import { Direction } from '@univerjs/core';
import { CopySheetCommand, InsertRowByRangeCommand, MoveRangeCommand, RemoveRowByRangeCommand, SetRangeValuesCommand, SheetLazyExecuteScheduleService } from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { readBook, type UniverEditor } from '../../src/index';
import { attempt, firstDiff, opsText, replicated, rest, withWorld, type World } from './adcap-world';

const SEED = propsSeed(20271651);

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const stateOf = (b: Book) => replicated(normalizeBook(cloneBook(b)));
const univerState = (h: Headless) => replicated(normalizeBook(readBook(h)));
/** One turn of the event loop's timers (no wall-clock wait: what is due runs, nothing is waited for). */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type Side = { h: Headless; ed: UniverEditor };
function sides(w: World, data: Book | Record<string, unknown>, formula = false): [Side, Side] {
    const make = (): Side => {
        const h = 'sheets' in data && data.sheets instanceof Map ? w.univer(data as Book, { formula }) : w.univerOf(data as Record<string, unknown>, { formula });
        return { h, ed: w.editor(h, { rest: 10 }) };
    };
    return [make(), make()];
}

/** The author's flush handed to the replica; what it handed out. */
function pass(A: Side, B: Side, ids: string, what: () => string): Op[] {
    const out = attempt(() => A.ed.flush());
    holds(out.value !== undefined, ids, () => `the author's flush threw ${out.thrown} (${what()})`);
    if (out.value!.length) {
        const applied = attempt(() => B.ed.apply(out.value!));
        holds(applied.thrown === undefined, ids, () => `the replica's apply of ${opsText(out.value!)} threw ${applied.thrown} (${what()})`);
    }
    return out.value!;
}

/** The replica holds the author's state, each model is its Univer, and the replica hands nothing back. */
function same(A: Side, B: Side, ids: string, what: () => string): void {
    const a = univerState(A.h);
    holds(stateOf(A.ed.model) === a, ids, () => `the author's model is not its Univer: ${firstDiff(stateOf(A.ed.model), a)} (${what()})`);
    holds(univerState(B.h) === a, ids, () => `the replica differs from the author: ${firstDiff(univerState(B.h), a)} (${what()})`);
    holds(stateOf(B.ed.model) === a, ids, () => `the replica's model differs from the author: ${firstDiff(stateOf(B.ed.model), a)} (${what()})`);
    const echo = attempt(() => B.ed.flush());
    holds(echo.value !== undefined && echo.value.length === 0, 'REQ-AD9', () => `the replica hands back ${echo.thrown ?? opsText(echo.value ?? [])} (${what()})`);
}

// ---- CD1 ---------------------------------------------------------------------------------------------------------------

const ROWS = 14;
const COLS = 8;
function linesBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) cellData[r] = { 0: { v: `r${r}`, t: 1 }, 2: { v: r, t: 2 } };
    b.sheets.set('s1', extractSheet({
        name: 'Tab1', rowCount: ROWS, columnCount: COLS, cellData,
        rowData: { 2: { h: 40 }, 5: { h: 60, hd: 0 }, 8: { h: 33 } },
        columnData: { 1: { w: 120 }, 4: { w: 30 } },
    } as never));
    b.order.push('s1');
    return normalizeBook(b);
}

const lineArb = fc.record({
    axis: fc.constantFrom<'rows' | 'cols'>('rows', 'cols'),
    at: fc.integer({ min: 1, max: 6 }),
    n: fc.integer({ min: 1, max: 2 }),
    before: fc.boolean(),
    via: fc.constantFrom<'command' | 'mutation'>('command', 'command', 'mutation'),
    size: fc.constantFrom(25, 50, 77),
    hidden: fc.boolean(),
});
const cd1Arb = fc.record({ steps: fc.array(lineArb, { minLength: 1, maxLength: 4 }), each: fc.boolean() });

function insertLines(h: Headless, s: typeof lineArb extends fc.Arbitrary<infer T> ? T : never): boolean {
    const base = { unitId: h.unitId, subUnitId: 's1' };
    const ws = h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1');
    if (s.axis === 'rows') {
        const r = range(s.at, s.at + s.n - 1, 0, ws.getColumnCount() - 1);
        if (s.via === 'command') return h.commands.syncExecuteCommand(InsertRowByRangeCommand.id, { ...base, range: r, direction: s.before ? Direction.UP : Direction.DOWN });
        const rowInfo = Array.from({ length: s.n }, () => ({ h: s.size, hd: s.hidden ? 1 : 0 }));
        return h.commands.syncExecuteCommand('sheet.mutation.insert-row', { ...base, range: { ...r, rangeType: 1 }, rowInfo });
    }
    const c = range(0, ws.getRowCount() - 1, s.at, s.at + s.n - 1);
    if (s.via === 'command') return h.commands.syncExecuteCommand('sheet.command.insert-col-by-range', { ...base, range: c, direction: s.before ? Direction.LEFT : Direction.RIGHT });
    const colInfo = Array.from({ length: s.n }, () => ({ w: s.size, hd: s.hidden ? 1 : 0 }));
    return h.commands.syncExecuteCommand('sheet.mutation.insert-col', { ...base, range: { ...c, rangeType: 2 }, colInfo });
}

// ---- CD2 ---------------------------------------------------------------------------------------------------------------

const writeArb = fc.record({
    r: fc.integer({ min: 0, max: 9 }),
    c: fc.integer({ min: 0, max: 5 }),
    what: fc.constantFrom<'value' | 'style' | 'height'>('value', 'value', 'style', 'height'),
    v: fc.oneof(fc.integer({ min: -9, max: 99 }), fc.constantFrom('x', 'yz')),
    opt: fc.constantFrom<'onlyLocal' | 'fromCollab' | 'fromChangeset' | 'none'>('onlyLocal', 'fromCollab', 'fromChangeset', 'none'),
    flush: fc.boolean(),
});
const cd2Arb = fc.array(writeArb, { minLength: 1, maxLength: 5 });

function smallBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 4; r++) cellData[r] = { 0: { v: `r${r}`, t: 1 }, 1: { v: r, t: 2 } };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 8, cellData } as never));
    b.order.push('s1');
    return normalizeBook(b);
}

function copyBook(rows: number): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < rows; r++) {
        cellData[r] = {};
        for (let c = 0; c < 10; c++) cellData[r]![c] = { v: r * 10 + c, t: 2, ...(c === 0 ? { s: { bl: 1 } } : {}) };
    }
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows + 300, columnCount: 10, cellData } as never));
    b.order.push('s1');
    return normalizeBook(b);
}

// ---- CD3 ---------------------------------------------------------------------------------------------------------------

const sharedData = () => ({
    id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {},
    sheets: {
        s1: {
            id: 's1', name: 'S1', rowCount: 12, columnCount: 6,
            cellData: {
                0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1', si: 'sf1' } },
                1: { 0: { v: 2, t: 2 }, 1: { si: 'sf1' } },
                2: { 0: { v: 3, t: 2 }, 1: { si: 'sf1' } },
                3: { 0: { v: 4, t: 2 }, 1: { si: 'sf1' } },
            },
        },
    },
});
const sharedArb = fc.array(fc.record({
    k: fc.constantFrom<'overwrite' | 'style' | 'remove-row' | 'insert-row' | 'move'>('overwrite', 'style', 'remove-row', 'insert-row', 'move'),
    r: fc.integer({ min: 0, max: 3 }),
    v: fc.integer({ min: 5, max: 99 }),
    to: fc.integer({ min: 6, max: 9 }),
}), { minLength: 1, maxLength: 3 });

async function sharedStep(h: Headless, s: { k: string; r: number; v: number; to: number }): Promise<boolean> {
    const base = { unitId: h.unitId, subUnitId: 's1' };
    switch (s.k) {
        case 'overwrite': return h.commands.executeCommand(SetRangeValuesCommand.id, { ...base, range: at(s.r, 1), value: { v: s.v } });
        case 'style': return h.commands.executeCommand(SetRangeValuesCommand.id, { ...base, range: at(s.r, 1), value: { s: { bl: 1 } } });
        case 'remove-row': return h.commands.executeCommand(RemoveRowByRangeCommand.id, { ...base, range: range(s.r, s.r, 0, 5) });
        case 'insert-row': return h.commands.executeCommand(InsertRowByRangeCommand.id, { ...base, range: range(s.r + 1, s.r + 1, 0, 5), direction: Direction.UP });
        default: return h.commands.executeCommand(MoveRangeCommand.id, { fromRange: at(s.r, 1), toRange: at(s.to, 3) });
    }
}

// ---- CD4 ---------------------------------------------------------------------------------------------------------------

const cd4Arb = fc.array(fc.oneof(
    fc.record({ k: fc.constant('auto' as const), rows: fc.uniqueArray(fc.integer({ min: 0, max: 9 }), { minLength: 1, maxLength: 3 }), height: fc.integer({ min: 20, max: 90 }) }),
    fc.record({ k: fc.constant('edit' as const), r: fc.integer({ min: 0, max: 9 }), c: fc.integer({ min: 0, max: 5 }), v: fc.integer({ min: 1, max: 99 }) }),
), { minLength: 1, maxLength: 5 });

describe('adcap capture-diff: capture is a diff of Univer against the shadow at the places marked [REQ-AD4, REQ-AD3, REQ-AD34, REQ-AD95, REQ-AD115, LIM-5]', () => {
    it('CD1: rows and columns inserted with properties of their own reach the replica with them', async () => {
        await checkAsync(SEED, 40, fc.asyncProperty(cd1Arb, async (g) => {
            await withWorld(async (w) => {
                const [A, B] = sides(w, linesBook());
                const what = () => show(g);
                for (const [k, s] of g.steps.entries()) {
                    const ws = A.h.instances.getUnit<any>(A.h.unitId).getSheetBySheetId('s1');
                    // the anchor of an insertion after a line is the line before it
                    if ((s.axis === 'rows' ? ws.getRowCount() : ws.getColumnCount()) <= s.at + s.n) continue;
                    holds(insertLines(A.h, s), 'generator', () => `step ${k}: the insertion failed`);
                    if (g.each || k === g.steps.length - 1) {
                        pass(A, B, 'REQ-AD115, REQ-AD95, REQ-AD4', what);
                        holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                    }
                }
                pass(A, B, 'REQ-AD115, REQ-AD95, REQ-AD4', what);
                holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                same(A, B, 'REQ-AD115, REQ-AD95, REQ-AD4', what);
            });
        }));
    }, 120_000);

    it('CD2: the host\'s writes with Univer\'s options are captured as any edit; a large copy reaches the replica whole', async () => {
        await checkAsync(SEED + 1, 40, fc.asyncProperty(cd2Arb, async (g) => {
            await withWorld(async (w) => {
                const [A, B] = sides(w, smallBook());
                const what = () => show(g);
                for (const [k, s] of g.entries()) {
                    const options = s.opt === 'none' ? undefined : { [s.opt]: true };
                    const base = { unitId: A.h.unitId, subUnitId: 's1' };
                    const ok = s.what === 'height'
                        ? A.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-height', { ...base, ranges: [range(s.r, s.r, 0, 7)], rowHeight: 20 + Math.abs(Number(s.v) || 7) }, options)
                        : A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { ...base, cellValue: { [s.r]: { [s.c]: s.what === 'value' ? (typeof s.v === 'number' ? { v: s.v, t: 2 } : { v: s.v, t: 1 }) : { s: { it: 1 } } } } }, options);
                    holds(ok, 'generator', () => `step ${k}: the write failed`);
                    if (s.flush) pass(A, B, 'REQ-AD3, REQ-AD4', what);
                }
                pass(A, B, 'REQ-AD3, REQ-AD4', what);
                holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                same(A, B, 'REQ-AD3, REQ-AD4', what);
            });
        }));
        // the copy of a sheet of 7 000 cells: Univer inserts it with a first chunk and puts the rest in over its idle steps
        await checkAsync(SEED + 11, 2, fc.asyncProperty(fc.record({ rows: fc.constantFrom(700, 720), edit: fc.option(fc.record({ r: fc.integer({ min: 0, max: 699 }), c: fc.integer({ min: 0, max: 9 }) }), { nil: undefined }) }), async (g) => {
            await withWorld(async (w) => {
                const [A, B] = sides(w, copyBook(g.rows));
                const what = () => show(g);
                holds(await A.h.commands.executeCommand(CopySheetCommand.id, { unitId: A.h.unitId, subUnitId: 's1' }), 'generator', () => 'the copy failed');
                const lazy = A.h.univer.__getInjector().get(SheetLazyExecuteScheduleService);
                let flushes = 0;
                for (let i = 0; i < 2000; i++) {
                    if (pass(A, B, 'REQ-AD34, REQ-AD4', what).length) flushes++;
                    if (!lazy.hasPendingTasks() && !A.ed.capture.dirty) break;
                    await turn();
                }
                holds(flushes > 0 && !lazy.hasPendingTasks(), 'generator', () => `the copy did not end (${flushes} flushes)`);
                const copy = readBook(A.h).order.find((id) => id !== 's1')!;
                if (g.edit) {
                    holds(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: copy, range: at(g.edit.r, g.edit.c), value: { v: 'edited' } }), 'generator', () => 'the edit failed');
                    pass(A, B, 'REQ-AD34, REQ-AD4', what);
                }
                let cells = 0;
                for (const row of readBook(A.h).sheets.get(copy)!.cells.values()) cells += row.size;
                holds(cells === g.rows * 10, 'generator', () => `the author's copy holds ${cells} cells`);
                holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                same(A, B, 'REQ-AD34, REQ-AD4', what);
            });
        }));
    }, 120_000);

    it('CD3: a shared formula under generated commands: the replica holds what the author holds', async () => {
        await checkAsync(SEED + 2, 24, fc.asyncProperty(sharedArb, async (g) => {
            await withWorld(async (w) => {
                const [A, B] = sides(w, sharedData(), true);
                holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                const what = () => show(g);
                for (const [k, s] of g.entries()) {
                    holds(await sharedStep(A.h, s), 'generator', () => `step ${k}: the command failed`);
                    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                    pass(A, B, 'LIM-5, REQ-AD4', what);
                    holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                    same(A, B, 'LIM-5, REQ-AD4, REQ-AD81', () => `after step ${k}: ${what()}`);
                }
            });
        }));
    }, 120_000);

    it('CD4: measured row heights hand nothing out; the edits among them go out as usual', async () => {
        await checkAsync(SEED + 3, 40, fc.asyncProperty(cd4Arb, async (g) => {
            await withWorld(async (w) => {
                const [A, B] = sides(w, smallBook());
                const what = () => show(g);
                for (const [k, s] of g.entries()) {
                    if (s.k === 'auto') {
                        holds(A.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-auto-height', { unitId: A.h.unitId, subUnitId: 's1', rowsAutoHeightInfo: s.rows.map((row) => ({ row, autoHeight: s.height })) }), 'generator', () => `step ${k}: the measure failed`);
                        const out = pass(A, B, 'REQ-AD34', what);
                        holds(out.length === 0, 'REQ-AD34', () => `step ${k}: a measured row height handed out ${opsText(out)} (${what()})`);
                    } else {
                        holds(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(s.r, s.c), value: { v: `e${k}-${s.v}` } }), 'generator', () => `step ${k}: the edit failed`);
                        const out = pass(A, B, 'REQ-AD34, REQ-AD4', what);
                        holds(out.length === 1 && out[0]!.t === 'cells.set', 'REQ-AD4', () => `step ${k}: an edit handed out ${opsText(out)} (${what()})`);
                    }
                }
                holds(await rest([A.h, B.h]), 'generator', () => 'the engines did not come to rest');
                same(A, B, 'REQ-AD34, REQ-AD4', what);
            });
        }));
    }, 120_000);
});
