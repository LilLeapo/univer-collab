/**
 * Batch "adapters-flow", family flow-control: properties of the stable procedure's timing and of what it waits for.
 *
 *   FC1  the quiet time over its whole domain: the `rest` option (any value), the last run's time, the interrupted runs
 *        (REQ-AD129, REQ-AD135, REQ-AD146, REQ-AD156).
 *   FC2  runs that end and runs interrupted, in random order, on a clock of the test's own: the base follows the last run
 *        that ended, every interruption doubles, every end halves again (REQ-AD129, REQ-AD135).
 *   FC3  a run interrupted before its first pass ended gives back what it took: the formula cells' values and this
 *        workbook's array state (REQ-AD128); one interrupted later shows its pass.
 *   FC4  the stall detector: no verdict while the trigger has not started or the engine gives signs; a bound counted from
 *        the trigger's start; a second look; a verdict once, after which the editor waits for nothing; a sign lifts it
 *        (REQ-AD145, REQ-AD155).
 *   FC5  a parked editor (its last subscriber gone) asks for no calculation and drops no array state: it shows what a
 *        bare Univer shows; the place taken back makes a run due (REQ-AD147, REQ-AD200, REQ-AD210).
 *   FC6  a structure mutation whose report never came holds rest off only while it may still come (REQ-AD116).
 *   FC7  the engine stuck: edits before and after the verdict are handed over, the verdict reported once; a live engine,
 *        and one whose calculation's end capture missed by failing, never reported (REQ-AD157, REQ-AD145, REQ-AD154).
 *
 * Deviations (declared in the batch record): FC1 sets the procedure's private `lastRunMs` and `backoff`; FC1 and FC2 take
 * the `rest` option out of the options object the procedure holds to read the quiet time it would have; FC2 and FC4
 * replace `performance.now` for a run (`fakeNow`); FC4 reads the private `suspect` to time a sign between the two looks
 * and gives the procedure a handle whose `engine` is an object of the test; FC5 to FC7 use `hostThrows` (private
 * listener arrays) and the engine's trigger service from Univer's injector.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import type { AdapterError } from '../../src/index';
import type { ArrayState } from '../../src/univer/engine';
import type { StableHost, StableOptions } from '../../src/univer/stable';
import { emptyBook, extractSheet } from '@univer-collab/ot';
import { CommandType } from '@univerjs/core';
import {
    InsertColCommand, InsertRowCommand, MoveColsCommand, MoveRowsCommand, RemoveRowCommand, SetRangeValuesCommand, SetWorkbookNameCommand, SetWorksheetNameCommand,
} from '@univerjs/sheets';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { CALCULATION_START, SET_ARRAYS, TRIGGER_CALCULATION } from '../../src/univer/engine';
import { Stable } from '../../src/univer/stable';
import { sheet, World, withWorld } from './adcap-world';
import { at, compareSides, fakeNow, forcedCounter, hostThrows, joiner, range, restWithin, triggerOf, turnsFor, waitFor } from './adflow-world';

const SEED = propsSeed(0xad_f1_c7);

/** The constants of the spec: REST_MS, QUIET_MAX_MS, BACKOFF_MAX (REQ-AD129, REQ-AD135), ENGINE_DEBOUNCE_MS (REQ-AD146), MAX_DELAY_MS (REQ-AD156). */
const SPEC = { rest: 50, cap: 60_000, backoffMax: 6, debounce: 10, maxDelay: 2 ** 31 - 1 };
/** The quiet time REQ-AD129, REQ-AD135, REQ-AD146 and REQ-AD156 give. */
function specQuiet(rest: unknown, lastRunMs: number, backoff: number): number {
    if (typeof rest === 'number' && !Number.isNaN(rest)) return Math.min(SPEC.maxDelay, Math.max(SPEC.debounce, rest));
    const base = Math.max(SPEC.rest, 2 * lastRunMs);
    return Math.min(base * 2 ** backoff, Math.max(SPEC.cap, 2 * base));
}

/** Tab1 (s1) 20 x 8: A1:A6 1..6, formulas at F1:F4 holding results; Tab2 (s2) 8 x 6. */
function drivenBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 } };
    ['=A1+1', '=SUM(A1:A6)', '=A3*2', '=COUNT(A1:A6)'].forEach((f, i) => ((d[i] ??= {})[5] = { f }));
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: {} } as never));
    b.order.push('s1', 's2');
    return b;
}

interface Driven {
    h: Headless;
    s: Stable;
    opts: StableOptions;
    on: boolean[];
    stuck: AdapterError[];
    arrays: { now: ArrayState | undefined };
    started: () => Promise<boolean>;
}

/**
 * A procedure on a Univer without the sheets formula plugin, driven by hand (the regression tests' `driven`): the passes
 * are calls. `onStart` is called as a run begins, before it takes anything away.
 */
function driven(w: World, opts: StableOptions, engine?: object, onStart?: () => void): Driven {
    const h = w.univer(drivenBook());
    const on: boolean[] = [];
    const stuck: AdapterError[] = [];
    const arrays: { now: ArrayState | undefined } = { now: undefined };
    const stabilizing = (x: boolean) => {
        if (x) onStart?.();
        on.push(x);
    };
    const host: StableHost = { quietly: (fn) => fn(), arrays: () => arrays.now, blanks: () => undefined, busy: () => false, stabilizing, stuck: (e) => void stuck.push(e) };
    // the engine's array state as capture keeps it: what the last `SET_ARRAYS` carried (ASM-AD46)
    const sub = h.commands.onCommandExecuted((info) => {
        if (info.id === SET_ARRAYS) arrays.now = info.params as ArrayState;
    });
    w.later(() => sub.dispose());
    const handle = engine === undefined ? h : (Object.create(h, { engine: { value: engine, enumerable: true } }) as Headless);
    const s = new Stable(handle, host, opts);
    w.later(() => s.dispose());
    const started = async () => {
        const n = on.length;
        return waitFor(() => on.length > n && on[on.length - 1] === true, 3000);
    };
    return { h, s, opts, on, stuck, arrays, started };
}

/** The quiet time the procedure would have without the `rest` option. */
function quietWithoutRest(d: Driven): number {
    const was = d.opts.rest;
    delete d.opts.rest;
    try {
        return d.s.quiet;
    } finally {
        if (was !== undefined) d.opts.rest = was;
    }
}

// FC1 ------------------------------------------------------------------------------------------------------------

const RESTS: unknown[] = [undefined, Number.NaN, 'x', null, -5, 0, 1, 5, 9, 10, 11, 50, 49.5, 1e6, Number.POSITIVE_INFINITY, 2 ** 31, 2 ** 31 - 1];

describe('adflow flow-control FC1: the quiet time over its domain [REQ-AD129, REQ-AD135, REQ-AD146, REQ-AD156]', () => {
    it('FC1: any `rest` option, any time of the last run, any number of interrupted runs', () => {
        const w = new World();
        try {
            const d = driven(w, {});
            const inner = d.s as unknown as { lastRunMs: number; backoff: number };
            const last = fc.oneof(fc.constantFrom(0, 1, 24, 25, 26, 100, 2100, 3000, 15_000, 30_000, 40_000), fc.double({ min: 0, max: 200_000, noNaN: true }));
            check(SEED + 1, 400, fc.property(fc.constantFrom(...RESTS), last, fc.integer({ min: 0, max: SPEC.backoffMax }), (rest, lastMs, backoff) => {
                if (rest === undefined) delete d.opts.rest;
                else d.opts.rest = rest as number;
                inner.lastRunMs = lastMs;
                inner.backoff = backoff;
                const got = d.s.quiet;
                const want = specQuiet(rest, lastMs, backoff);
                holds(got === want, 'REQ-AD129, REQ-AD135, REQ-AD146, REQ-AD156', () => `rest ${show(rest)}, last run ${lastMs} ms, ${backoff} interrupted: quiet ${got}, the spec gives ${want}`);
            }));
        } finally {
            w.dispose();
        }
    });
});

// FC2 ------------------------------------------------------------------------------------------------------------

type Ev = { k: 'end'; ms: number } | { k: 'cut'; how: 'edit' | 'need'; afterPass: boolean };

describe('adflow flow-control FC2: the quiet time follows the runs [REQ-AD129, REQ-AD135]', () => {
    it('FC2: runs that end (taking a time of the test\'s clock) and runs interrupted, in any order', async () => {
        const ev: fc.Arbitrary<Ev> = fc.oneof(
            fc.record({ k: fc.constant('end' as const), ms: fc.constantFrom(0, 10, 24, 30, 100, 2100, 31_000, 40_000) }),
            fc.record({ k: fc.constant('cut' as const), how: fc.constantFrom('edit' as const, 'need' as const), afterPass: fc.boolean() }),
        );
        await checkAsync(SEED + 2, 30, fc.asyncProperty(fc.array(ev, { minLength: 1, maxLength: 8 }), async (evs) =>
            withWorld(async (w) => {
                const clock = fakeNow();
                try {
                    const d = driven(w, { rest: 10 });
                    let last = 0;
                    let backoff = 0;
                    holds(quietWithoutRest(d) === specQuiet(undefined, 0, 0), 'REQ-AD129', () => `before any run the quiet time is ${quietWithoutRest(d)}`);
                    for (const [i, e] of evs.entries()) {
                        d.s.need();
                        if (!(await d.started())) throw new Error(`setup: run ${i} did not start`);
                        if (e.k === 'end') {
                            d.s.calculationStart();
                            clock.advance(e.ms);
                            d.s.calculationEnd({ functionsExecutedState: 3 });
                            d.s.calculationStart();
                            d.s.calculationEnd({ functionsExecutedState: 3 });
                            holds(d.s.settled, 'REQ-AD129', () => `run ${i}: two passes alike did not end the run`);
                            last = e.ms;
                            backoff = Math.max(0, backoff - 1);
                        } else {
                            if (e.afterPass) {
                                d.s.calculationStart();
                                d.s.calculationEnd({ functionsExecutedState: 3 });
                            }
                            if (e.how === 'edit') d.s.edit();
                            else d.s.need();
                            backoff = Math.min(SPEC.backoffMax, backoff + 1);
                            // the run interrupted is due again: let it start and end at once, off the record, when the next event is an end
                        }
                        const got = quietWithoutRest(d);
                        const want = specQuiet(undefined, last, backoff);
                        holds(got === want, 'REQ-AD129, REQ-AD135', () => `after ${show(evs.slice(0, i + 1))}: quiet ${got}, the spec gives ${want} (last run ${last} ms, ${backoff} interruptions not made up)`);
                    }
                } finally {
                    clock.restore();
                }
            })));
    }, 120_000);
});

// FC3 ------------------------------------------------------------------------------------------------------------

describe('adflow flow-control FC3: a run interrupted before its first pass ended gives back what it took [REQ-AD128, REQ-AD121]', () => {
    it('FC3: results on the formula cells and this workbook\'s array state; interrupted by an edit or a need, before the pass started, in it, or in the second', async () => {
        await checkAsync(SEED + 3, 30, fc.asyncProperty(fc.constantFrom('waiting' as const, 'pass1' as const, 'pass2' as const), fc.constantFrom('edit' as const, 'need' as const), fc.array(fc.integer({ min: -50, max: 500 }), { minLength: 4, maxLength: 4 }), fc.boolean(), async (when, how, values, withArrays) =>
            withWorld(async (w) => {
                let before: { cells: string; arrays: string } | undefined;
                const d = driven(w, { rest: 10 }, undefined, () => void (before = { cells: JSON.stringify(cells()), arrays: mine() }));
                const ws = sheet(d.h, 's1')!;
                // results on the formula cells (what the engine wrote: directly on the cells, as the engine's results are)
                values.forEach((v, i) => Object.assign(ws.getCellMatrix().getValue(i, 5) as object, { v, t: 2 }));
                const u = d.h.unitId;
                if (withArrays) {
                    d.h.commands.syncExecuteCommand(SET_ARRAYS, {
                        arrayFormulaRange: { [u]: { s1: { 9: { 0: { startRow: 9, endRow: 10, startColumn: 0, endColumn: 0 } } } }, other: { x: { 0: { 0: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 0 } } } } },
                        arrayFormulaCellData: { [u]: { s1: { 9: { 0: { v: values[0] } }, 10: { 0: { v: values[1] } } } }, other: { x: { 0: { 0: { v: 1 } } } } },
                    }, { onlyLocal: true });
                }
                const cells = () => values.map((_v, i) => { const x = ws.getCellMatrix().getValue(i, 5) as { v?: unknown; t?: unknown }; return [x?.v, x?.t]; });
                const mine = () => JSON.stringify([d.arrays.now?.arrayFormulaRange?.[u] ?? null, d.arrays.now?.arrayFormulaCellData?.[u] ?? null]);
                d.s.need();
                if (!(await d.started()) || !before) throw new Error('setup: the run did not start');
                const took = { cells: JSON.stringify(cells()), arrays: mine() };
                if (took.cells === before.cells) throw new Error('setup: the run took no result away');
                if (when !== 'waiting') d.s.calculationStart();
                if (when === 'pass2') {
                    d.s.calculationEnd({ functionsExecutedState: 3 });
                    d.s.calculationStart();
                }
                const interrupted = d.s.interrupted;
                if (how === 'edit') d.s.edit();
                else d.s.need();
                holds(d.s.interrupted === interrupted + 1, 'REQ-AD121', () => `the ${how} did not interrupt the run (${when})`);
                if (when === 'pass2') return;
                const now = { cells: JSON.stringify(cells()), arrays: mine() };
                const was = before;
                holds(now.cells === was.cells, 'REQ-AD128', () => `interrupted ${when} by ${how}: the formula cells hold ${now.cells}, before the run ${was.cells}`);
                if (withArrays) holds(now.arrays === was.arrays, 'REQ-AD128', () => `interrupted ${when} by ${how}: this workbook's array state is ${now.arrays}, before the run ${was.arrays}`);
            })));
    }, 120_000);
});

// FC4 ------------------------------------------------------------------------------------------------------------

type TriggerKind = 'started' | 'started, computing' | 'no field' | 'unstarted' | 'unstarted, computing';
const STUCK = 200;

describe('adflow flow-control FC4: the stall detector [REQ-AD145, REQ-AD155]', () => {
    it('FC4: a pass waited for or a calculation going on; the trigger started, without the field or not started (then started); silences around the bound, a sign between the looks', async () => {
        const plan = fc.record({
            trigger: fc.constantFrom<TriggerKind>('started', 'started, computing', 'no field', 'unstarted', 'unstarted, computing'),
            unstartedSilence: fc.constantFrom(STUCK * 3, STUCK * 20),
            short: fc.constantFrom(0, STUCK / 2, STUCK - 1),
            end: fc.constantFrom('silent' as const, 'sign between the looks' as const),
        });
        await checkAsync(SEED + 4, 12, fc.asyncProperty(plan, async (p) =>
            withWorld(async (w) => {
                const clock = fakeNow();
                try {
                    const trigger: { _started?: boolean } = p.trigger.startsWith('started') ? { _started: true } : p.trigger.startsWith('unstarted') ? { _started: false } : {};
                    const computing = p.trigger.endsWith('computing');
                    const d = driven(w, { rest: 10, stuck: STUCK }, { calculation: {}, formulas: {}, trigger });
                    d.s.need();
                    if (!(await d.started())) throw new Error('setup: the run did not start');
                    if (computing) d.s.calculationStart();
                    const none = (what: string) => holds(d.stuck.length === 0 && d.s.stuck === undefined, 'REQ-AD145, REQ-AD155', () => `${what}: the engine was reported stuck (${show(p)})`);
                    if (p.trigger === 'unstarted') {
                        // not started: no verdict however long (REQ-AD155); the bound counts from its start
                        clock.advance(p.unstartedSilence);
                        await turnsFor(150);
                        none('the trigger not started, a long silence');
                        trigger._started = true;
                        await turnsFor(STUCK + 150);
                        none('the trigger just started, no time of the clock since');
                    }
                    clock.advance(p.short);
                    await turnsFor(120);
                    none(`a silence of ${p.short} ms, under the bound`);
                    clock.advance(STUCK - p.short + 1);
                    if (p.end === 'sign between the looks') {
                        const inner = d.s as unknown as { suspect: boolean };
                        await waitFor(() => inner.suspect || d.stuck.length > 0, 4 * STUCK);
                        none('the first look past the bound (a second look is due)');
                        d.s.sign();
                        await turnsFor(150);
                        none('a sign after the first look past the bound');
                        return;
                    }
                    await waitFor(() => d.stuck.length > 0, 5 * STUCK);
                    holds(d.stuck.length === 1 && d.s.stuck !== undefined, 'REQ-AD145', () => `silent past the bound and two looks: reported ${d.stuck.length} times (${show(p)})`);
                    // the editor waits for nothing (settled), an edit after the verdict included
                    holds(d.s.settled, 'REQ-AD145', () => 'after the verdict the editor still waits');
                    d.s.edit();
                    holds(d.s.settled, 'REQ-AD145', () => 'after the verdict and an edit the editor waits');
                    clock.advance(10 * STUCK);
                    await turnsFor(150);
                    holds(d.stuck.length === 1, 'REQ-AD145', () => `the verdict reported ${d.stuck.length} times`);
                    d.s.sign();
                    holds(d.s.stuck === undefined, 'REQ-AD145', () => 'a sign of the engine did not lift the verdict');
                } finally {
                    clock.restore();
                }
            })));
    }, 120_000);
});

// Formula worlds: FC5 to FC7 ---------------------------------------------------------------------------------------

/** Tab1 (s1) 20 x 8: A1:A6 1..6, F1 `=A1+1`, F2 `=SUM(A1:A6)`, F3 `=SEQUENCE(3)` (spills F3:F5), G1 `=SUM(Tab1:Tab2!A1)`, G2 `=INDEX(Tab2!2:2,1)`; Tab2 (s2) 8 x 6. */
function engineBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[1]![5] = { f: '=SUM(A1:A6)' };
    d[2]![5] = { f: '=SEQUENCE(3)' };
    d[0]![6] = { f: '=SUM(Tab1:Tab2!A1)' };
    d[1]![6] = { f: '=INDEX(Tab2!2:2,1)' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: { 0: { 0: { v: 10, t: 2 } }, 1: { 0: { v: 20, t: 2 } } } } as never));
    b.order.push('s1', 's2');
    return b;
}

const ROWS = (r: number) => ({ ...range(r, r, 0, 7), rangeType: 1 });
const COLS = (c: number) => ({ ...range(0, 19, c, c), rangeType: 2 });
/** `n` picks a place: near the array `F3:F5` (its rows or its column) or away from it, where the engine computes no array anew */
const NEAR_ROW = [1, 11, 14];
const COLUMN_AT = [2, 7, 7];
const COMMANDS: Array<[string, string, (n: number) => Record<string, unknown>]> = [
    ['insert a row', InsertRowCommand.id, (n) => ({ subUnitId: 's1', range: ROWS(NEAR_ROW[n]!), direction: 0, cellValue: {} })],
    ['remove a row', RemoveRowCommand.id, (n) => ({ subUnitId: 's1', range: ROWS(NEAR_ROW[n]!) })],
    ['move a row', MoveRowsCommand.id, (n) => ({ subUnitId: 's1', range: ROWS(NEAR_ROW[n]! + 3), fromRange: ROWS(NEAR_ROW[n]! + 3), toRange: ROWS(NEAR_ROW[n]!) })],
    ['move a column', MoveColsCommand.id, (n) => ({ subUnitId: 's1', range: COLS(COLUMN_AT[n]!), fromRange: COLS(COLUMN_AT[n]!), toRange: COLS(COLUMN_AT[n]! - 1) })],
    ['insert a column', InsertColCommand.id, (n) => ({ subUnitId: 's1', range: COLS(COLUMN_AT[n]!), direction: 1, cellValue: {} })],
    ['rename a sheet', SetWorksheetNameCommand.id, (n) => ({ subUnitId: n % 2 ? 's2' : 's1', name: `Renamed${n}` })],
    ['rename the workbook', SetWorkbookNameCommand.id, (n) => ({ name: `Book${n}` })],
];

describe('adflow flow-control FC5: a parked editor asks for no calculation and drops no array state [REQ-AD147, REQ-AD200, REQ-AD210]', () => {
    it('FC5: parked at rest or at once after a load, then a structure command or a rename: forced calculations none, shown as a bare Univer; the place taken back: the stable result', async () => {
        // the moves weighted: a far one shifts no array the engine computes anew, so a dropped array state stays dropped
        const command = fc.tuple(fc.constantFrom(0, 1, 2, 2, 3, 3, 4, 5, 6), fc.nat(2));
        await checkAsync(SEED + 5, 30, fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 2 }), fc.constantFrom('at rest' as const, 'at once after a load' as const), async (cmds, when) =>
            withWorld(async (w) => {
                const what = cmds.map(([k, n]) => `${COMMANDS[k]![0]} (${n})`).join(', ');
                const A = joiner(w, engineBook(), 'A');
                const bare = w.univer(engineBook(), { formula: true });
                const forced = forcedCounter(w, A.h, TRIGGER_CALCULATION);
                if (when === 'at rest') holds(await restWithin([A.h, bare]), 'REQ-AD147', () => 'setup: no rest');
                // the place taken, the editor used, the last subscriber gone: the editor is parked (REQ-AD147 item 2)
                const off = A.ed.onDirty(() => undefined);
                if (when === 'at once after a load') A.ed.load(engineBook());
                A.ed.flush();
                off();
                if (!A.ed.capture.stable.stopped) throw new Error('setup: the editor did not park');
                forced.on = true;
                for (const [k, n] of cmds) {
                    const [, id, params] = COMMANDS[k]!;
                    await A.h.commands.executeCommand(id, { unitId: A.h.unitId, ...params(n) });
                    await bare.commands.executeCommand(id, { unitId: bare.unitId, ...params(n) });
                }
                holds(await restWithin([A.h, bare]), 'REQ-AD200', () => `${what} on an editor parked ${when}: no rest`);
                forced.on = false;
                holds(forced.n === 0, 'REQ-AD200, REQ-AD147', () => `${what} on an editor parked ${when}: it asked for ${forced.n} full calculations`);
                holds(A.ed.settled, 'REQ-AD147', () => `${what} on an editor parked ${when}: not settled`);
                // a sheet renamed before the load's calculation ran: that calculation carries the sheet names of the load
                // (its `dirtyNameMap`), and the follow-up that computes the formulas naming sheets again is not done while
                // parked (REQ-AD200 item 1, REQ-AD196: the run on taking the place back does it, checked below); a bare
                // Univer has no load, so it is no twin of that state (a test mistake, in the batch record)
                const staleNames = when === 'at once after a load' && cmds.some(([k]) => COMMANDS[k]![0] === 'rename a sheet');
                const diff = staleNames ? [] : shownDiff(shownState(bare), shownState(A.h), 4);
                holds(diff.length === 0, 'REQ-AD210, REQ-AD200', () => `${what} on an editor parked ${when}: it shows what a bare Univer does not: ${diff.join(' | ')}`);
                // the place taken back: a run is due, and the author shows the stable result
                w.later(A.ed.onDirty(() => undefined));
                A.ed.flush();
                holds(await restWithin([A.h]) && (await waitFor(() => A.ed.settled, 5000)), 'REQ-AD147', () => 'the place taken back: no rest');
                const diffs = await compareSides(w, [A], 'REQ-AD124, REQ-AD147');
                holds(diffs.length === 0, 'REQ-AD147, REQ-AD200', () => `${what}, the place taken back: ${diffs.join(' | ')}`);
            })));
    }, 120_000);
});

describe('adflow flow-control FC6: a mutation whose report never came holds rest off only while it may still come [REQ-AD116, REQ-AD151]', () => {
    it('FC6: a structure mutation cut by a host listener, the later tasks run, nobody flushes: the editor comes to rest', async () => {
        const kinds = ['sheet.mutation.insert-row', 'sheet.mutation.remove-rows', 'sheet.mutation.move-rows', 'sheet.mutation.insert-col'] as const;
        await checkAsync(SEED + 6, 6, fc.asyncProperty(fc.constantFrom(...kinds), fc.integer({ min: 8, max: 12 }), async (id, r) =>
            withWorld(async (w) => {
                const tasks: Array<() => void> = [];
                const pump = () => {
                    for (let i = 0; i < 6 && tasks.length > 0; i++) for (const fn of tasks.splice(0)) fn();
                };
                const cut = { armed: false };
                const A = joiner(w, engineBook(), 'A', { later: (fn) => void tasks.push(fn) }, (h) => {
                    // before the editor: Univer calls it before capture's listener, and a throw skips capture's report (ASM-AD1)
                    const sub = h.commands.onCommandExecuted((info) => {
                        if (!cut.armed || info.id !== id) return;
                        cut.armed = false;
                        throw new Error('a broken host listener');
                    });
                    w.later(() => sub.dispose());
                });
                w.later(A.ed.onDirty(() => undefined));
                A.ed.flush();
                holds(await restWithin([A.h]) && (await waitFor(() => (pump(), A.ed.settled), 5000)), 'REQ-AD116', () => 'setup: no rest');
                const params: Record<string, unknown> = id === 'sheet.mutation.move-rows'
                    ? { sourceRange: range(r, r, 0, 7), targetRange: range(r - 4, r - 4, 0, 7) }
                    : { range: id.endsWith('col') ? range(0, 19, 7, 7) : range(r, r, 0, 7) };
                cut.armed = true;
                try {
                    A.h.commands.syncExecuteCommand(id, { unitId: A.h.unitId, subUnitId: 's1', ...params });
                } catch {
                    /* the host listener's throw */
                }
                if (cut.armed) throw new Error(`setup: the ${id} was not cut`);
                if (A.ed.settled) throw new Error(`setup: the ${id} made no run due`);
                const rested = await waitFor(() => (pump(), A.ed.settled), 6000);
                holds(rested, 'REQ-AD116, REQ-AD151', () => `a ${id} whose report never came, the later tasks run, nobody flushing: the editor never comes to rest`);
            })));
    }, 120_000);
});

describe('adflow flow-control FC7: the stuck engine and the live one [REQ-AD157, REQ-AD145, REQ-AD154, REQ-AD155]', () => {
    it('FC7a: the calculation\'s start cancelled for good: the verdict once; edits before and after it handed over, no failure', async () => {
        await checkAsync(SEED + 71, 5, fc.asyncProperty(fc.array(fc.tuple(fc.integer({ min: 6, max: 15 }), fc.nat(4), fc.integer({ min: 1, max: 99 })), { minLength: 1, maxLength: 3 }), async (after) =>
            withWorld(async (w) => {
                const told: AdapterError[] = [];
                let host = { armed: false, hit: 0 };
                const A = joiner(w, engineBook(), 'A', { stuck: 100, onStuck: (e) => void told.push(e) }, (h) => void (host = hostThrows(h, 'beforeFirst', CALCULATION_START, undefined, true)));
                w.later(A.ed.onDirty(() => undefined));
                holds(await restWithin([A.h]), 'REQ-AD145', () => 'setup: no rest');
                A.ed.flush();
                host.armed = true;
                A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 77, t: 2 } });
                holds(await waitFor(() => told.length > 0, 6000), 'REQ-AD145', () => 'the calculation\'s start cancelled for good: no verdict');
                for (const [r, c, v] of after) A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(r, c), value: { v: 1000 + v, t: 2 } });
                let ops = '';
                try {
                    ops = JSON.stringify(A.ed.flush());
                } catch (e) {
                    holds(false, 'REQ-AD157', () => `after the verdict a flush failed: ${show(String((e as Error).message), 200)}`);
                }
                holds(ops.includes('"v":77'), 'REQ-AD157', () => 'the edit before the verdict is not handed over');
                for (const [, , v] of after) holds(ops.includes(`"v":${1000 + v}`), 'REQ-AD157', () => `the edit ${1000 + v} after the verdict is not handed over`);
                await turnsFor(300);
                holds(told.length === 1, 'REQ-AD145', () => `the verdict reported ${told.length} times`);
            })));
    }, 120_000);

    it('FC7b: a live engine (edits, formulas, capture failed inside a calculation, a trigger not started for a while) is never reported', async () => {
        const kinds = fc.constantFrom('edits' as const, 'capture failed at a calculation\'s start' as const, 'trigger not started' as const);
        const RULELESS = 'test.mutation.document';
        await checkAsync(SEED + 72, 6, fc.asyncProperty(kinds, fc.array(fc.tuple(fc.nat(9), fc.integer({ min: 1, max: 50 })), { minLength: 1, maxLength: 4 }), async (kind, edits) =>
            withWorld(async (w) => {
                const told: AdapterError[] = [];
                const failing = { armed: false };
                const before = (h: Headless) => {
                    if (kind === 'trigger not started') triggerOf(h)._started = false;
                    if (kind !== 'capture failed at a calculation\'s start') return;
                    // a mutation capture has no rule for, executed by a listener of the host's at a calculation's start, while two
                    // before-listeners of the host's take themselves away and Univer skips capture's (ASM-AD104): capture fails
                    // at its report, before its own listener hears the start (REQ-AD150); the engine computes on
                    const reg = h.commands.registerCommand({ id: RULELESS, type: CommandType.MUTATION, handler: () => true });
                    const first = h.commands.beforeCommandExecuted(() => undefined);
                    const second = h.commands.beforeCommandExecuted((info) => {
                        if (info.id !== RULELESS) return;
                        first.dispose();
                        second.dispose();
                    });
                    w.later(() => (first.dispose(), second.dispose()));
                    const sub = h.commands.onCommandExecuted((info) => {
                        if (!failing.armed || info.id !== CALCULATION_START) return;
                        failing.armed = false;
                        try {
                            h.commands.syncExecuteCommand(RULELESS, { unitId: h.unitId, subUnitId: 's1' });
                        } catch {
                            /* whatever capture does with it */
                        }
                    });
                    w.later(() => sub.dispose());
                    w.later(() => reg.dispose());
                };
                const A = joiner(w, engineBook(), 'A', { stuck: 150, onStuck: (e) => void told.push(e), onCallbackError: () => undefined }, before);
                w.later(A.ed.onDirty(() => undefined));
                if (kind === 'trigger not started') {
                    await turnsFor(800);
                    holds(told.length === 0, 'REQ-AD155', () => `the trigger not started: reported (${show(told.map((e) => e.message.slice(0, 120)))})`);
                    triggerOf(A.h).start();
                } else {
                    holds(await restWithin([A.h]), 'REQ-AD145', () => `${kind}: setup: no rest`);
                    A.ed.flush();
                }
                failing.armed = true;
                for (const [r, v] of edits) A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(r, r % 2 ? 0 : 3), value: r % 3 ? { v, t: 2 } : { f: `=A1*${v}` } });
                holds(await restWithin([A.h]), 'REQ-AD145', () => `${kind}: no rest`);
                await turnsFor(800);
                holds(told.length === 0, 'REQ-AD145, REQ-AD154, REQ-AD155', () => `${kind}: a live engine was reported stuck: ${show(told.map((e) => e.message.slice(0, 160)))}`);
                if (kind === 'capture failed at a calculation\'s start') {
                    if (failing.armed) throw new Error('setup: no calculation started after the edits');
                    let failed = false;
                    try {
                        A.ed.flush();
                    } catch {
                        failed = true;
                    }
                    if (!failed) throw new Error('setup: capture did not fail');
                }
            })));
    }, 120_000);
});

