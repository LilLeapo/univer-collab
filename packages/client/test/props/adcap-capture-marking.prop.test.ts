/**
 * Batch "adapters-capture", family capture-marking (R2A-3, R2A-own3, R4A-A4, R17A-A2, R17A-B1, R19A-own1): every mutation
 * Univer executed is marked and captured, whatever another listener does, and capture fails loudly when it cannot.
 *
 * - CM1 (04 REQ-AD67, REQ-AD59): generated local edits (cells, a row height, a row inserted or removed, a rename) with one
 *   generated fault at a generated place: a host listener ordered before capture's that throws on the edit's first
 *   mutation; a capture failure inside Univer's callback (an exclusive whose parameters hold a BigInt); a failed `apply`
 *   (Univer made to lack a sheet behind capture's back, then a remote write onto it); a mutation with no capture rule
 *   whose report a host listener cuts off. INV: after a listener's throw, what is handed out takes the model to Univer's
 *   state and the shadow is Univer's state; a capture failure never reaches the command, and from then on every flush
 *   throws `capture-failed`.
 * - CM2 (04 REQ-AD65, REQ-AD10): workbooks of one to three sheets with generated hidden flags (every sheet hidden
 *   included), then generated hides by mutation, shows by command, remote hides and shows, undos and flushes. INV: a
 *   flush right after the attach hands out nothing; whenever the replicated state before a flush shows a sheet, Univer
 *   shows one after it; what is handed out takes the replicated state to Univer's, and the shadow is Univer's.
 * - CM3 (04 REQ-AD71, REQ-AD67, REQ-AD72): one to three structure or exclusive mutations executed asynchronously (their
 *   reports come a few microtasks later) on generated sheets, then, in their report gap, one to three synchronous edits
 *   (cells, a row height, a row inserted, moved or removed, an exclusive). INV: what is handed out takes the state before
 *   to Univer's, the shadow is Univer's, and a replica applying it executes the same exclusives and shows the same.
 * - CM4 (04 REQ-AD187, REQ-AD34): a sheet of 6 100 to 8 000 cells copied (Univer executes its later chunks when idle),
 *   edits of a late chunk before or after the idle work by either client, a row inserted at the top of the copy by the
 *   other client, the copier's editor ended right after handing the copy out. INV: the copy's flush carries every cell;
 *   the idle replay hands nothing out; both Univers hold their models, which agree, and show the same.
 * - CM5 (04 REQ-AD185, REQ-AD181): a merge, then rows (or columns) removed (all of them: refused; some: taken), both
 *   unawaited, on an editor flushed synchronously from `onDirty`, a microtask later, or from Univer's after-listener of
 *   each mutation. INV: Univer's merges and size are the model's and the replay's of what was handed out.
 * - CM6 (04 REQ-AD202): the real engine, a blocked array whose blank lands on B1 (generated content), the user's own
 *   empty text on B1, then the user's clear or an undo of the write, the engine computing before the flush. INV: what
 *   is handed out takes the state before to Univer's (the clear is handed out), Univer holds the model.
 *
 * Engine use (CM6 only): `SEQUENCE` (no `SUMIF`/`AVERAGEIF`, 04 LIM-AD41; no shared formula, 10 LIM-238). Waits: testkit
 * `engineSettled` and turns of the event loop, no wall-clock sleep.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { applyOp, cloneBook, digestBook, emptyBook, extractSheet, normalizeBook, precheck, validateOp } from '@univer-collab/ot';
import { CommandType, Direction, UndoCommand } from '@univerjs/core';
import {
    AddWorksheetMergeCommand, CopySheetCommand, InsertRowByRangeCommand, InsertRowCommand, MoveRowsCommand, RemoveColByRangeCommand, RemoveRowByRangeCommand,
    SetRangeValuesCommand, SetRowHeightCommand, SetWorksheetNameCommand, SetWorksheetShowCommand, SheetLazyExecuteScheduleService,
} from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { viewDiff, viewOf } from '../../../testkit/src/headless';
import { mergesOf, readBook, worksheetOf } from '../../src/index';
import { SET_ARRAYS } from '../../src/univer/engine';
import { run } from '../../src/univer/handle';
import { attempt, opsText, replay, replicated, rest, sheet, withWorld, workbook } from './adcap-world';

const SEED = propsSeed(20271621);

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const rowsRange = (r0: number, r1: number, cols = 6) => ({ ...range(r0, r1, 0, cols - 1), rangeType: 1 });
const turns = async (n = 8) => {
    for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/** Sheets of `rows` x `cols`, column A holding `<id>r<row>` and column B numbers; generated hidden flags. */
function book(ids: readonly string[], rows = 10, cols = 6, hidden: readonly boolean[] = []): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const [i, id] of ids.entries()) {
        const cellData: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < rows; r++) cellData[r] = { 0: { v: `${id}r${r}`, t: 1 }, 1: { v: r, t: 2 } };
        b.sheets.set(id, extractSheet({ name: id.toUpperCase(), rowCount: rows, columnCount: cols, hidden: hidden[i] ? 1 : 0, cellData } as never));
        b.order.push(id);
    }
    return normalizeBook(b);
}

const univerState = (h: Headless) => replicated(normalizeBook(readBook(h)));

// ---- CM1 ---------------------------------------------------------------------------------------------------------------

type Edit = { k: 'cell'; r: number; c: number; v: number } | { k: 'height'; r: number; h: number } | { k: 'insert'; r: number } | { k: 'remove'; r: number } | { k: 'rename'; name: string };
const editArb: fc.Arbitrary<Edit> = fc.oneof(
    fc.record({ k: fc.constant('cell' as const), r: fc.integer({ min: 0, max: 7 }), c: fc.integer({ min: 0, max: 5 }), v: fc.integer({ min: -9, max: 99 }) }),
    fc.record({ k: fc.constant('height' as const), r: fc.integer({ min: 0, max: 7 }), h: fc.integer({ min: 12, max: 80 }) }),
    fc.record({ k: fc.constant('insert' as const), r: fc.integer({ min: 0, max: 7 }) }),
    fc.record({ k: fc.constant('remove' as const), r: fc.integer({ min: 0, max: 4 }) }),
    fc.record({ k: fc.constant('rename' as const), name: fc.constantFrom('Data', 'Totals', 'S9', 'Other') }),
);
type Fault = 'listener' | 'bigint' | 'apply' | 'unruled';
const cm1Arb = fc.record({
    edits: fc.array(editArb, { minLength: 1, maxLength: 5 }),
    fault: fc.constantFrom<Fault>('listener', 'bigint', 'apply', 'unruled'),
    at: fc.nat({ max: 5 }),
});
const UNRULED = 'test.mutation.props-unruled';

async function edit(h: Headless, e: Edit): Promise<unknown> {
    const base = { unitId: 'wb', subUnitId: 's1' };
    const call = (id: string, p: object) => Promise.resolve().then(() => h.commands.executeCommand(id, { ...base, ...p })).catch((x: unknown) => `threw ${String(x).slice(0, 120)}`);
    if (e.k === 'cell') return call(SetRangeValuesCommand.id, { range: range(e.r, e.r, e.c, e.c), value: { v: e.v } });
    if (e.k === 'height') return call(SetRowHeightCommand.id, { ranges: [range(e.r, e.r, 0, 5)], value: e.h });
    if (e.k === 'insert') return call(InsertRowCommand.id, { range: rowsRange(e.r, e.r), direction: Direction.UP, cellValue: {} });
    if (e.k === 'remove') return call(RemoveRowByRangeCommand.id, { range: rowsRange(e.r, e.r) });
    return call(SetWorksheetNameCommand.id, { name: e.name });
}

// ---- CM2 ---------------------------------------------------------------------------------------------------------------

type HStep = { k: 'hide' | 'show' | 'remote hide' | 'remote show'; s: number } | { k: 'undo' | 'flush' };
const hstepArb: fc.Arbitrary<HStep> = fc.oneof(
    fc.record({ k: fc.constantFrom('hide' as const, 'show' as const, 'remote hide' as const, 'remote show' as const), s: fc.nat({ max: 2 }) }),
    fc.record({ k: fc.constantFrom('undo' as const, 'flush' as const) }),
);
const cm2Arb = fc.record({ n: fc.integer({ min: 1, max: 3 }), hidden: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }), steps: fc.array(hstepArb, { minLength: 1, maxLength: 7 }) });
const shows = (b: Book) => [...b.sheets.values()].some((s) => !s.props.hidden);

// ---- CM3 ---------------------------------------------------------------------------------------------------------------

type Where = 's1' | 's2';
type AsyncMut = { k: 'insert-row' | 'remove-rows' | 'insert-col' | 'remove-col'; s: Where; at: number } | { k: 'move-rows'; s: Where; at: number; to: number } | { k: 'exclusive'; s: Where | 'book' };
type SyncEdit = { k: 'cell' | 'height' | 'insert-row' | 'remove-row'; s: Where; at: number } | { k: 'move-rows'; s: Where; at: number; to: number } | { k: 'exclusive'; s: Where | 'book' };
const whereArb = fc.constantFrom<Where>('s1', 's2');
const asyncArb: fc.Arbitrary<AsyncMut> = fc.oneof(
    fc.record({ k: fc.constantFrom('insert-row' as const, 'remove-rows' as const, 'insert-col' as const, 'remove-col' as const), s: whereArb, at: fc.integer({ min: 0, max: 4 }) }),
    fc.record({ k: fc.constant('move-rows' as const), s: whereArb, at: fc.integer({ min: 0, max: 8 }), to: fc.integer({ min: 0, max: 9 }) }),
    fc.record({ k: fc.constant('exclusive' as const), s: fc.constantFrom<Where | 'book'>('s1', 's2', 'book') }),
);
const syncArb: fc.Arbitrary<SyncEdit> = fc.oneof(
    fc.record({ k: fc.constantFrom('cell' as const, 'height' as const, 'insert-row' as const, 'remove-row' as const), s: whereArb, at: fc.integer({ min: 0, max: 6 }) }),
    fc.record({ k: fc.constant('move-rows' as const), s: whereArb, at: fc.integer({ min: 0, max: 6 }), to: fc.integer({ min: 0, max: 7 }) }),
    fc.record({ k: fc.constant('exclusive' as const), s: fc.constantFrom<Where | 'book'>('s1', 's2', 'book') }),
);
const cm3Arb = fc.record({ asyncs: fc.array(asyncArb, { minLength: 1, maxLength: 3 }), syncs: fc.array(syncArb, { minLength: 1, maxLength: 3 }) });
const TRACE = 'test.mutation.props-gap-trace';

function registerTrace(h: Headless): { trace: string[]; dispose: () => void } {
    const trace: string[] = [];
    const d = h.commands.registerCommand({ id: TRACE, type: CommandType.MUTATION, handler: (_: unknown, p: { tag: string }) => (trace.push(p.tag), true) } as never);
    return { trace, dispose: () => d.dispose() };
}

function asyncCall(a: AsyncMut, tag: string): [string, Record<string, unknown>] {
    if (a.k === 'exclusive') return [TRACE, a.s === 'book' ? { unitId: 'wb', tag } : { unitId: 'wb', subUnitId: a.s, tag }];
    const base = { unitId: 'wb', subUnitId: a.s };
    if (a.k === 'insert-row') return ['sheet.mutation.insert-row', { ...base, range: range(a.at, a.at, 0, 5) }];
    if (a.k === 'remove-rows') return ['sheet.mutation.remove-rows', { ...base, range: range(a.at, a.at, 0, 5) }];
    if (a.k === 'insert-col') return ['sheet.mutation.insert-col', { ...base, range: range(0, 9, a.at, a.at) }];
    if (a.k === 'remove-col') return ['sheet.mutation.remove-col', { ...base, range: range(0, 9, a.at, a.at) }];
    const to = (a as { to: number }).to;
    return ['sheet.mutation.move-rows', { ...base, sourceRange: range(a.at, a.at, 0, 5), targetRange: range(to, to, 0, 5) }];
}

function syncCall(e: SyncEdit, tag: string): [string, Record<string, unknown>] {
    if (e.k === 'exclusive') return [TRACE, e.s === 'book' ? { unitId: 'wb', tag } : { unitId: 'wb', subUnitId: e.s, tag }];
    const base = { unitId: 'wb', subUnitId: e.s };
    if (e.k === 'cell') return [SetRangeValuesCommand.id, { ...base, range: range(e.at, e.at, 0, 0), value: { v: `mine${tag}` } }];
    if (e.k === 'height') return [SetRowHeightCommand.id, { ...base, ranges: [range(e.at, e.at, 0, 5)], value: 48 }];
    if (e.k === 'insert-row') return [InsertRowByRangeCommand.id, { ...base, direction: Direction.UP, range: range(e.at, e.at, 0, 5) }];
    if (e.k === 'remove-row') return [RemoveRowByRangeCommand.id, { ...base, range: range(e.at, e.at, 0, 5) }];
    const r = rowsRange(e.at, e.at);
    const to = (e as { to: number }).to;
    return [MoveRowsCommand.id, { ...base, range: r, fromRange: r, toRange: { ...r, startRow: to, endRow: to } }];
}

// ---- CM4 ---------------------------------------------------------------------------------------------------------------

/** s1: `rows` x 10 of numbers (over 6 000 cells: Univer copies it in chunks). */
function bigBook(rows: number): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < rows; r++) {
        d[r] = {};
        for (let c = 0; c < 10; c++) d[r]![c] = { v: r * 10 + c, t: 2 };
    }
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows + 20, columnCount: 12, cellData: d } as never));
    b.order.push('s1');
    return b;
}
const cellsIn = (b: Book, s: string) => [...(b.sheets.get(s)?.cells.values() ?? [])].reduce((n, row) => n + row.size, 0);
/** Univer's idle work, read from its own service (test-side). */
const lazyOf = (h: Headless) => (h.univer as unknown as { __getInjector(): { get(t: unknown): { hasPendingTasks(): boolean } } }).__getInjector().get(SheetLazyExecuteScheduleService);
async function idleDone(h: Headless, n = 4000): Promise<boolean> {
    for (let i = 0; i < n; i++) {
        if (!lazyOf(h).hasPendingTasks()) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return false;
}
const cm4Arb = fc.record({
    rows: fc.integer({ min: 610, max: 800 }),
    edit: fc.constantFrom('none', 'B before the idle work', 'B after the idle work', 'A before the idle work'),
    insertTop: fc.boolean(),
    endA: fc.boolean(),
});

// ---- CM5 ---------------------------------------------------------------------------------------------------------------

type HostFlush = 'onDirty, synchronously' | 'onDirty, a microtask later' | 'after-listener of each mutation';
const cm5Arb = fc.record({
    axis: fc.constantFrom('rows', 'cols'),
    host: fc.constantFrom<HostFlush>('onDirty, synchronously', 'onDirty, a microtask later', 'after-listener of each mutation'),
    merge: fc.record({ r0: fc.integer({ min: 0, max: 5 }), dr: fc.integer({ min: 0, max: 2 }), c0: fc.integer({ min: 0, max: 3 }), dc: fc.integer({ min: 0, max: 2 }) }).filter((m) => m.dr + m.dc > 0),
    all: fc.boolean(),
    from: fc.integer({ min: 0, max: 3 }),
});
const mergeKeys = (ms: ReadonlyArray<{ r0?: number; r1?: number; c0?: number; c1?: number; startRow?: number; endRow?: number; startColumn?: number; endColumn?: number }>) =>
    ms.map((m) => `${m.r0 ?? m.startRow}:${m.r1 ?? m.endRow}:${m.c0 ?? m.startColumn}:${m.c1 ?? m.endColumn}`).sort().join(',');

// ---- CM6 ---------------------------------------------------------------------------------------------------------------

type B1 = 'custom' | 'style' | 'custom+style';
const B1_CELL: Record<B1, Record<string, unknown>> = { 'custom': { custom: { k: 2 } }, 'style': { s: 'st1' }, 'custom+style': { s: 'st1', custom: { k: 2 } } };
const cm6Arb = fc.record({ b1: fc.constantFrom<B1>('custom', 'style', 'custom+style'), clear: fc.constantFrom('the user\'s clear', 'an undo of the write'), other: fc.boolean() });

describe('adcap capture-marking: every executed mutation is captured, capture fails loudly when it cannot [REQ-AD67, REQ-AD59, REQ-AD65, REQ-AD71, REQ-AD187, REQ-AD185, REQ-AD202]', () => {
    it('CM1: local edits with a host listener\'s throw, a capture failure, a failed apply, an unruled mutation cut off', async () => {
        await checkAsync(SEED, 60, fc.asyncProperty(cm1Arb, async (g) => {
            await withWorld(async (w) => {
                const h = w.univer(book(['s1', 's2']));
                let armed = false;
                let cutUnruled = false;
                // host listeners ordered before capture's (subscribed before the editor): they cut off every listener after them
                const l1 = h.commands.onCommandExecuted((info) => {
                    if (armed && info.type === CommandType.MUTATION && info.id.startsWith('sheet.mutation.')) {
                        armed = false;
                        throw new Error('a broken plugin');
                    }
                });
                const l2 = h.commands.onCommandExecuted((info) => {
                    if (cutUnruled && info.id === UNRULED) {
                        cutUnruled = false;
                        throw new Error('a broken plugin');
                    }
                });
                const reg = h.commands.registerCommand({ id: UNRULED, type: CommandType.MUTATION, handler: () => true } as never);
                w.later(() => {
                    l1.dispose();
                    l2.dispose();
                    reg.dispose();
                });
                const ed = w.editor(h);
                const before = cloneBook(ed.model);
                const handed: Op[] = [];
                const failing = g.fault !== 'listener';
                let faulted = false;
                const where = () => `${show(g)}`;
                const fault = async (i: number): Promise<void> => {
                    faulted = true;
                    if (g.fault === 'listener') {
                        armed = true;
                        await edit(h, g.edits[Math.min(i, g.edits.length - 1)]!);
                        armed = false;
                    } else if (g.fault === 'bigint') {
                        const r = attempt(() => h.commands.syncExecuteCommand('sheet.mutation.set-workbook-calculation-settings', { unitId: 'wb', settings: { a: 1 }, odd: 1n }));
                        holds(r.thrown === undefined && r.value === true, 'REQ-AD59', () => `capture's own failure reached Univer's command: ${show(r)} (${where()})`);
                    } else if (g.fault === 'apply') {
                        await turns();
                        const f = attempt(() => ed.flush());
                        holds(f.thrown === undefined, 'REQ-AD67', () => `a flush before the apply threw ${f.thrown}`);
                        handed.push(...f.value!);
                        ed.capture.quietly(() => run(h, 'sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's2', subUnitName: 'S2' }, {}));
                        const a = attempt(() => ed.apply([{ t: 'cells.set', sheet: 's2', cells: { 1: { 1: { c: { v: 5, t: 2 } } } } }]));
                        holds(a.thrown !== undefined, 'generator', () => 'the apply onto a sheet Univer lacks went through');
                    } else {
                        cutUnruled = true;
                        attempt(() => h.commands.syncExecuteCommand(UNRULED, { unitId: 'wb', subUnitId: 's1' }));
                        cutUnruled = false;
                    }
                    await turns();
                    if (failing) {
                        for (const n of [1, 2]) {
                            const f = attempt(() => ed.flush());
                            holds(f.thrown !== undefined && f.thrown.startsWith('capture-failed'), 'REQ-AD59, REQ-AD67', () => `flush ${n} after the fault (${g.fault}) ${f.thrown ? `threw ${f.thrown}` : `handed out ${opsText(f.value!)}`} (${where()})`);
                        }
                    }
                };
                for (const [i, e] of g.edits.entries()) {
                    if (i === g.at) await fault(i);
                    if (!(g.fault === 'listener' && i === g.at)) await edit(h, e);
                }
                if (!faulted) await fault(g.edits.length);
                await turns();
                await rest([h]);
                const f = attempt(() => ed.flush());
                if (failing) {
                    holds(f.thrown !== undefined && f.thrown.startsWith('capture-failed'), 'REQ-AD59, REQ-AD67', () => `the last flush after the fault (${g.fault}) ${f.thrown ? `threw ${f.thrown}` : `handed out ${opsText(f.value!)}`} (${where()})`);
                    return;
                }
                holds(f.thrown === undefined, 'REQ-AD67', () => `the flush threw ${f.thrown} (${where()})`);
                const ops = [...handed, ...f.value!];
                const rp = replay(before, ops);
                holds(rp.refused === undefined, 'REQ-AD67', () => `${rp.refused} (${where()})`);
                holds(replicated(rp.book!) === univerState(h), 'REQ-AD67, REQ-AD59', () => `what was handed out does not take the model to Univer's state after a host listener's throw: ${opsText(ops)} (${where()})`);
                holds(replicated(ed.model) === univerState(h), 'REQ-AD67', () => `the shadow is not Univer's state (${where()})`);
            });
        }));
    }, 45_000);

    it('CM2: every sheet hidden, in the model or in Univer only, through hides, shows, remote operations and undos', async () => {
        await checkAsync(SEED + 1, 80, fc.asyncProperty(cm2Arb, async (g) => {
            await withWorld(async (w) => {
                const ids = ['s1', 's2', 's3'].slice(0, g.n);
                const h = w.univer(book(ids, 4, 4, g.hidden));
                const ed = w.editor(h, { undo: 'any' });
                let mirror = cloneBook(ed.model);
                const first = attempt(() => ed.flush());
                holds(first.thrown === undefined && first.value!.length === 0, 'REQ-AD65, REQ-AD10', () => `a flush right after the attach (hidden ${show(g.hidden.slice(0, g.n))}) ${first.thrown ?? `handed out ${opsText(first.value!)}`}`);
                const flushed = (what: string): void => {
                    const showed = shows(mirror);
                    const f = attempt(() => ed.flush());
                    holds(f.thrown === undefined, 'REQ-AD65', () => `${what}: the flush threw ${f.thrown} (${show(g)})`);
                    const rp = replay(mirror, f.value!);
                    holds(rp.refused === undefined, 'REQ-AD65', () => `${what}: ${rp.refused} (${show(g)})`);
                    mirror = rp.book!;
                    if (showed) holds(workbook(h).getSheets().some((ws) => !ws.isSheetHidden()), 'REQ-AD65', () => `${what}: the replicated state showed a sheet, Univer shows none after the flush (${show(g)})`);
                    holds(replicated(mirror) === univerState(h), 'REQ-AD65', () => `${what}: what was handed out does not take the replicated state to Univer's: ${opsText(f.value!)} (${show(g)})`);
                    holds(replicated(ed.model) === univerState(h), 'REQ-AD65', () => `${what}: the shadow is not Univer's state (${show(g)})`);
                };
                for (const [i, s] of g.steps.entries()) {
                    const what = `step ${i} ${show(s)}`;
                    if (s.k === 'flush') flushed(what);
                    else if (s.k === 'undo') await Promise.resolve().then(() => h.commands.executeCommand(UndoCommand.id)).catch(() => undefined);
                    else {
                        const id = ids[(s as { s: number }).s % ids.length]!;
                        if (s.k === 'hide') attempt(() => h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-hidden', { unitId: 'wb', subUnitId: id, hidden: 1 }));
                        else if (s.k === 'show') await Promise.resolve().then(() => h.commands.executeCommand(SetWorksheetShowCommand.id, { unitId: 'wb', subUnitId: id })).catch(() => undefined);
                        else {
                            await turns();
                            flushed(`${what} (the flush before it)`);
                            const op: Op = { t: 'sheet.set', sheet: id, props: { hidden: s.k === 'remote hide' ? 1 : 0 } };
                            if (validateOp(op) !== null || precheck(mirror, op) !== null) continue;
                            const a = attempt(() => ed.apply([op]));
                            holds(a.thrown === undefined, 'REQ-AD65', () => `${what}: the remote operation failed: ${a.thrown} (${show(g)})`);
                            applyOp(mirror, op);
                        }
                    }
                    await turns();
                }
                flushed('the last flush');
            });
        }));
    }, 45_000);

    it('CM3: synchronous edits in the report gap of asynchronous structure and exclusive mutations', async () => {
        await checkAsync(SEED + 2, 80, fc.asyncProperty(cm3Arb, async (g) => {
            await withWorld(async (w) => {
                const start = book(['s1', 's2']);
                const h = w.univer(start);
                const ta = registerTrace(h);
                w.later(ta.dispose);
                const ed = w.editor(h);
                const before = cloneBook(ed.model);
                // executed now (their handlers run synchronously), their reports a few microtasks later: the gap
                const runs = g.asyncs.map((a, i) => {
                    const [id, p] = asyncCall(a, `A${i}`);
                    try {
                        return h.commands.executeCommand(id, p).catch((e: unknown) => `threw ${String(e).slice(0, 100)}`);
                    } catch (e) {
                        return Promise.resolve(`threw ${String(e).slice(0, 100)}`);
                    }
                });
                for (const [i, e] of g.syncs.entries()) {
                    const [id, p] = syncCall(e, `S${i}`);
                    attempt(() => h.commands.syncExecuteCommand(id, p));
                }
                await Promise.all(runs);
                await turns();
                await rest([h]);
                const f = attempt(() => ed.flush());
                holds(f.thrown === undefined, 'REQ-AD71, REQ-AD67', () => `the flush threw ${f.thrown} (${show(g)})`);
                const ops = f.value!;
                const rp = replay(before, ops);
                holds(rp.refused === undefined, 'REQ-AD71, REQ-AD67', () => `${rp.refused} (${show(g)})`);
                holds(replicated(rp.book!) === univerState(h), 'REQ-AD71, REQ-AD67', () => `what was handed out does not take the state before to Univer's: ${opsText(ops, 1200)} (${show(g)})`);
                holds(replicated(ed.model) === univerState(h), 'REQ-AD71', () => `the shadow is not Univer's state (${show(g)})`);
                const b = w.univer(start);
                const tb = registerTrace(b);
                w.later(tb.dispose);
                const eb = w.editor(b);
                const ap = attempt(() => eb.apply(ops));
                holds(ap.thrown === undefined, 'REQ-AD71, REQ-AD72', () => `the replica failed: ${ap.thrown} (${show(g)})`);
                holds(show(tb.trace) === show(ta.trace), 'REQ-AD72', () => `the replica executed the exclusives ${show(tb.trace)}, the author ${show(ta.trace)} (${show(g)})`);
                const d = viewDiff(viewOf(h), viewOf(b));
                holds(d.length === 0, 'REQ-AD71, REQ-AD72', () => `author and replica show different things: ${show(d)} (${show(g)})`);
                // marks on another sheet do not depend on an unreported structure mutation (REQ-AD71): a sheet with one
                // asynchronous structure mutation and nothing else of its own in its gap has it handed out as a structure
                // operation. Judged only where no exclusive ran after it: an exclusive settles what came before it, and the
                // structure mutations not reported then are compared whole (`dropStructure`, REQ-AD72, REQ-AD71)
                const TYPE: Record<string, Op['t']> = { 'insert-row': 'rows.insert', 'remove-rows': 'rows.remove', 'insert-col': 'cols.insert', 'remove-col': 'cols.remove', 'move-rows': 'rows.move' };
                for (const s of ['s1', 's2'] as const) {
                    const own = g.asyncs.filter((a) => a.k !== 'exclusive' && a.s === s);
                    if (own.length !== 1 || g.syncs.some((e) => e.s === s || e.k === 'exclusive')) continue;
                    const a = own[0]!;
                    if (g.asyncs.slice(g.asyncs.indexOf(a) + 1).some((x) => x.k === 'exclusive')) continue;
                    if (a.k === 'move-rows' && (a.to === a.at || a.to === a.at + 1)) continue;
                    const found = ops.filter((o) => o.t === TYPE[a.k] && (o as { sheet?: string }).sheet === s).length;
                    holds(found === 1, 'REQ-AD71, REQ-AD67', () => `the asynchronous ${a.k} on ${s}, alone on its sheet, was handed out ${found} time(s) as ${TYPE[a.k]}: ${opsText(ops, 1200)} (${show(g)})`);
                }
            });
        }));
    }, 45_000);

    it('CM4: a large sheet copied in chunks, edits before and after Univer\'s idle work, the copier ended', async () => {
        await checkAsync(SEED + 3, 6, fc.asyncProperty(cm4Arb, async (g) => {
            await withWorld(async (w) => {
                const A = w.univer(bigBook(g.rows));
                const edA = w.editor(A, { undo: 'any' });
                const B = w.univer(bigBook(g.rows));
                const edB = w.editor(B, { undo: 'any' });
                let aliveA = true;
                const pass = (from: 'A' | 'B'): void => {
                    if (from === 'A' && !aliveA) return;
                    const ops = (from === 'A' ? edA : edB).flush();
                    const to = from === 'A' ? edB : aliveA ? edA : undefined;
                    if (ops.length && to) to.apply(ops);
                };
                const ok = await A.commands.executeCommand(CopySheetCommand.id, { unitId: 'wb', subUnitId: 's1' });
                holds(ok === true, 'generator', () => 'the copy did not run');
                const ops = edA.flush();
                const ins = ops.find((o) => o.t === 'sheet.insert') as (Op & { sheet: string }) | undefined;
                holds(ins !== undefined, 'REQ-AD187, REQ-AD34', () => `the copy was not handed out with its command: ${opsText(ops)}`);
                const copy = ins!.sheet;
                edB.apply(ops);
                holds(cellsIn(edB.model, copy) === g.rows * 10, 'REQ-AD187, REQ-AD34', () => `the copy's flush carries ${cellsIn(edB.model, copy)} of ${g.rows * 10} cells (${show(g)})`);
                if (g.endA) {
                    edA.dispose();
                    aliveA = false;
                }
                if (g.insertTop) {
                    await B.commands.executeCommand(InsertRowCommand.id, { unitId: 'wb', subUnitId: copy, range: rowsRange(0, 0, 12), direction: 0, cellValue: {} });
                    pass('B');
                }
                const at = { r: g.rows - 40, c: 5 };
                const write = (h: Headless) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: copy, range: range(at.r, at.r, at.c, at.c), value: { v: 'edited' } });
                if (g.edit === 'B before the idle work') {
                    write(B);
                    pass('B');
                } else if (g.edit === 'A before the idle work' && aliveA) {
                    write(A);
                    pass('A');
                }
                holds(await idleDone(A), 'generator', () => 'Univer\'s idle work did not end');
                if (aliveA) {
                    await rest([A, B]);
                    const late = edA.flush();
                    holds(late.length === 0 && !edA.capture.dirty, 'REQ-AD187', () => `the idle replay of the copy's chunks handed out ${opsText(late)} (dirty ${edA.capture.dirty}) (${show(g)})`);
                    if (late.length) edB.apply(late);
                }
                if (g.edit === 'B after the idle work') {
                    write(B);
                    pass('B');
                }
                await rest([A, B]);
                pass('A');
                pass('B');
                await rest([A, B]);
                holds(digestBook(readBook(B)) === digestBook(edB.model), 'REQ-AD187, REQ-AD34', () => `B's Univer is not its model (${show(g)})`);
                if (g.edit !== 'none' && !(g.edit === 'A before the idle work' && !aliveA)) {
                    const shown = (h: Headless) => sheet(h, copy)?.getCell(at.r, at.c)?.v ?? null;
                    holds(shown(B) === 'edited', 'REQ-AD187, REQ-AD34', () => `B shows ${show(shown(B))} where the edit was (${show(g)})`);
                }
                if (aliveA) {
                    holds(digestBook(readBook(A)) === digestBook(edA.model), 'REQ-AD187, REQ-AD34', () => `A's Univer is not its model (${show(g)})`);
                    holds(digestBook(edA.model) === digestBook(edB.model), 'REQ-AD187, REQ-AD34', () => `A and B hold different models (${show(g)})`);
                    const d = viewDiff(viewOf(A), viewOf(B));
                    holds(d.length === 0, 'REQ-AD187, REQ-AD34', () => `A and B show different things: ${show(d)} (${show(g)})`);
                }
            });
        }));
    }, 45_000);

    it('CM5: a merge and a removal of rows or columns, unawaited, on an editor flushed in the middle', async () => {
        await checkAsync(SEED + 4, 60, fc.asyncProperty(cm5Arb, async (g) => {
            await withWorld(async (w) => {
                const b = emptyBook();
                b.props.name = 'Book';
                b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 9, t: 2 } }, 2: { 0: { v: 5, t: 2 } } } } as never));
                b.order.push('s1');
                const h = w.univer(cloneBook(b));
                const ed = w.editor(h, { undo: 'any' });
                ed.flush();
                const mirror = cloneBook(ed.model);
                const errs: string[] = [];
                let on = true;
                const take = (): void => {
                    if (!on) return;
                    try {
                        for (const op of ed.flush()) applyOp(mirror, op);
                    } catch (e) {
                        errs.push(String(e).slice(0, 200));
                    }
                };
                if (g.host === 'onDirty, synchronously') w.later(ed.onDirty(take));
                else if (g.host === 'onDirty, a microtask later') w.later(ed.onDirty(() => queueMicrotask(take)));
                else {
                    const d = h.commands.onCommandExecuted((info) => void (info.type === CommandType.MUTATION && take()));
                    w.later(() => d.dispose());
                }
                const base = { unitId: 'wb', subUnitId: 's1' };
                const m = range(g.merge.r0, g.merge.r0 + g.merge.dr, g.merge.c0, g.merge.c0 + g.merge.dc);
                const rows = g.axis === 'rows';
                const cut = g.all ? range(0, 7, 0, 5) : rows ? range(g.from, g.from + 1, 0, 5) : range(0, 7, g.from, g.from + 1);
                await Promise.all([
                    Promise.resolve().then(() => h.commands.executeCommand(AddWorksheetMergeCommand.id, { ...base, selections: [m] })).catch(() => undefined),
                    Promise.resolve().then(() => h.commands.executeCommand(rows ? RemoveRowByRangeCommand.id : RemoveColByRangeCommand.id, { ...base, range: cut })).catch(() => undefined),
                ]);
                await turns(16);
                take();
                await turns();
                take();
                on = false;
                const ws = worksheetOf(h, 's1')!;
                const s = mirror.sheets.get('s1')!;
                holds(errs.length === 0, 'REQ-AD185, REQ-AD181', () => `a flush threw ${show(errs)} (${show(g)})`);
                const got = { univer: mergeKeys(mergesOf(ws)), model: mergeKeys(ed.model.sheets.get('s1')!.merges), size: `${ws.getRowCount()}x${ws.getColumnCount()}` };
                const want = { univer: mergeKeys(s.merges), model: mergeKeys(s.merges), size: `${s.rowCount}x${s.colCount}` };
                holds(show(got) === show(want), 'REQ-AD185, REQ-AD181', () => `Univer and the model hold ${show(got)}, the replay of what was handed out ${show(want)} (${show(g)})`);
                holds(replicated(mirror) === univerState(h), 'REQ-AD185, REQ-AD181', () => `the replay of what was handed out is not Univer's state (${show(g)})`);
            });
        }));
    }, 45_000);

    it('CM6: the user\'s empty text on a cell in a blocked array\'s way cleared (or its write undone) while the engine computes', async () => {
        await checkAsync(SEED + 5, 12, fc.asyncProperty(cm6Arb, async (g) => {
            await withWorld(async (w) => {
                const row0: Record<number, unknown> = { 0: { f: '=SEQUENCE(2,2)' }, 1: { ...B1_CELL[g.b1] } };
                if (g.other) row0[4] = { v: 3, t: 2 };
                const data = {
                    id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: { st1: { it: 1 } },
                    sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData: { 0: row0, 1: { 1: { v: 9, t: 2 } } } } },
                };
                const h = w.univerOf(data, { formula: true });
                const ed = w.editor(h, { undo: 'any', rest: 10 });
                holds(await rest([h]), 'generator', () => 'the engine did not come to rest');
                ed.flush();
                const B1 = range(0, 0, 1, 1);
                await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: B1, value: { 0: { 1: { v: '' } } } });
                const wrote = attempt(() => ed.flush());
                holds(wrote.thrown === undefined, 'REQ-AD202', () => `the flush of the write threw ${wrote.thrown}`);
                await rest([h]);
                const before = cloneBook(ed.model);
                let blank = false;
                const d = h.commands.beforeCommandExecuted((info, options) => {
                    if (info.id !== SET_ARRAYS || !options?.fromFormula) return;
                    const cell = worksheetOf(h, 's1')!.getCellMatrix().getValue(0, 1) as { v?: unknown; t?: unknown } | undefined;
                    if (cell?.v === '' && cell.t == null) blank = true;
                });
                w.later(() => d.dispose());
                if (g.clear === 'the user\'s clear') await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: B1, value: { 0: { 1: { v: null } } } });
                else await h.commands.executeCommand(UndoCommand.id);
                await rest([h]);
                holds(blank, 'generator', () => `the engine set no blank on B1 before the flush (${show(g)})`);
                const f = attempt(() => ed.flush());
                holds(f.thrown === undefined, 'REQ-AD202', () => `the flush threw ${f.thrown}`);
                const rp = replay(before, f.value!);
                holds(rp.refused === undefined, 'REQ-AD202', () => `${rp.refused}`);
                holds(replicated(rp.book!) === univerState(h), 'REQ-AD202', () => `${g.clear} of the empty text on B1 (${g.b1}) was not handed out as Univer holds it: ${opsText(f.value!)}`);
                // the user's clear, or the undo of the write onto a cell that held no value: B1 holds no value any more
                const content = (b: Book) => b.sheets.get('s1')?.cells.get(0)?.get(1)?.c;
                holds(content(rp.book!) === undefined && content(ed.model) === undefined, 'REQ-AD202', () => `${g.clear} of the empty text on B1 (${g.b1}): what was handed out leaves ${show(content(rp.book!))}, the model ${show(content(ed.model))} (${opsText(f.value!)})`);
                await rest([h]);
                holds(digestBook(readBook(h)) === digestBook(ed.model), 'REQ-AD202', () => `Univer does not hold the model after ${g.clear} (${show(g)})`);
            });
        }));
    }, 45_000);
});
