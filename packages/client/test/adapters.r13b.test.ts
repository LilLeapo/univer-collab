/**
 * Round 13 of the Univer adapters, reviewer B's findings (R13A-B1 to B10): a stuck verdict no longer fails capture, so
 * every edit from the verdict on is sent exactly once (R13A-B4); a pass the engine's trigger has not started yet is no
 * sign of a stuck engine (R13A-B2); `killing` reads `LET`/`LAMBDA` bindings, `CELL`/`FORMULATEXT` with a three-dimensional
 * reference and a sheet's name up to the first `!` as the engine does (R13A-B6, R13A-B10), checked against the bare engine
 * by a generated scan (R13A-B7); the timing options clamped (R13A-B3); the text of LIM-AD44 (4) (R13A-B9); the comparison
 * that no longer repairs what it compares (R13A-B5); and the killers of B's surviving mutants (R13A-B8). Some tests are
 * controls or killers of mutants and pass on the code of before (`.review-scratch/r13-adapters-fix/orig/`); the record of
 * the round (docs/reviews/2026-12-12-r13-triage-adapters.md) lists which fail there and how.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { ResyncInfo } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { IUniverInstanceService, UniverInstanceType } from '@univerjs/core';
import { FormulaCalculationTriggerService } from '@univerjs/engine-formula';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, headless, workbookData } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { compare } from '../../testkit/src/engine-sim';
import { argumentLists, engineFunctionNames, PALETTE, SCAN_SHEETS, scanKilling, scanSettles, SHEETS_PALETTE } from '../../testkit/src/killer-scan';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { type ArrayRanges, arrayHistory, arrayState, cacheReach, volatileReach } from '../../testkit/src/volatile';
import { AdapterError, readBook, Session, UniverEditor } from '../src/index';
import { triggerStarted, workbookListed } from '../src/univer/handle';
import { heldSheets, hideKept, killing, sheetNames } from '../src/univer/kept';
import { delay, ENGINE_DEBOUNCE_MS, MAX_DELAY_MS, MAX_PASSES, passesOf, REST_MS, sheetsOf, STUCK_MS } from '../src/univer/stable';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed with the test's own
        }
    }
});

/** Unhandled rejections (the engine's exception lands there when it stops). */
const rejections: string[] = [];
process.on('unhandledRejection', (e) => void rejections.push(String((e as Error)?.message ?? e)));

const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1): A1:A`n` 1..n, B1:B`n` `=A<r>+1`, and `extra`; at least 20 rows, 8 columns. */
function bigBook(n: number, extra: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < n; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { f: `=A${r + 1}+1` } };
    for (const [r, row] of Object.entries(extra)) d[Number(r)] = { ...(d[Number(r)] ?? {}), ...row };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: Math.max(20, n + 2), columnCount: 8, cellData: d } as never));
    b.order.push('s1');
    return b;
}

/** LIM-AD34's shape (a program writes `{si}` members above a `TRANSPOSE` primary): no rule of REQ-AD144 keeps it, the engine never ends. */
function stuckBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cellData = { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } }, 5: { 2: { si: 'g1' } }, 6: { 2: { f: '=TRANSPOSE(A1:C3)', si: 'g1' } }, 9: { 0: { f: '=A1+1' } } };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData } as never));
    b.order.push('s1');
    return b;
}

interface Side {
    h: Headless;
    ed: UniverEditor;
}

type Trigger = { _started: boolean; _executionInProgress: boolean; start(): void };
const triggerOf = (h: Headless) => h.univer.__getInjector().get(FormulaCalculationTriggerService) as unknown as Trigger;

/** A host without the engine's trigger (as before round 13: `UniverHandle.engine` with the two objects of the reads alone, LIM-AD48). */
function withoutTrigger(h: Headless): void {
    h.engine = { calculation: h.engine!.calculation, formulas: h.engine!.formulas };
}

/** A client: a placeholder Univer, `before` (the host's own set-up), the editor, the load. */
function joiner(book: Book, opts: ConstructorParameters<typeof UniverEditor>[1] = {}, before?: (h: Headless) => void, subscribed = false): Side {
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    if (subscribed) open.push({ dispose: ed.onDirty(() => undefined) });
    ed.load(cloneBook(book));
    return { h, ed };
}

const sheetOf = (s: Side | Headless, sheet = 's1'): any => {
    const h = 'ed' in s ? s.h : s;
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
};
const raw = (s: Side, r: number, c: number): any => sheetOf(s)?.getCellMatrix().getValue(r, c);
const type = (h: Headless, r: number, c: number, v: unknown) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(r, c), value: { v, t: 2 } });
/** How many cells of column B (`=A+1`) of the first `n` rows hold a value. */
const valued = (s: Side, n: number): number => {
    let k = 0;
    for (let r = 0; r < n; r++) if (raw(s, r, 1)?.v !== undefined) k++;
    return k;
};

/** Wait (on timers, at most `ms`) until `ok`. */
async function until(ok: () => boolean, ms: number): Promise<void> {
    const t0 = Date.now();
    while (!ok() && Date.now() - t0 < ms) await pause(5);
}

/** `look` of the editor's procedure counted. */
function looks(s: Side): () => number {
    const st = s.ed.capture.stable as unknown as { look(): void };
    let n = 0;
    const orig = st.look.bind(st);
    st.look = () => {
        n++;
        orig();
    };
    return () => n;
}

/** A session over a UniverEditor (`stuck: 300`) in a room that holds `book`; `trigger`: the host gives the engine's trigger; `started`: it has started. */
function world(book: Book, how: { trigger: boolean; started: boolean }) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => cloneBook(book), room: { clientId: (key: string) => key }, now: () => clock.t });
    const net = new Net(hub);
    const h = headless(placeholder(), { formula: true });
    open.push(h);
    const trigger = triggerOf(h);
    if (!how.started) trigger._started = false;
    if (!how.trigger) withoutTrigger(h);
    const told: AdapterError[] = [];
    const editor = new UniverEditor(h, { undo: 'never', stuck: 300, onStuck: (e) => void told.push(e) });
    open.push(editor);
    let n = 0;
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, newKey: () => `A#${n++}`, firstSeq: () => 0 });
    const resyncs: ResyncInfo[] = [];
    const errors: string[] = [];
    session.on('resync', (i) => resyncs.push(i));
    session.on('error', (e) => errors.push((e as { code: string }).code));
    session.start();
    open.push({ dispose: () => session.close() });
    const room = async (): Promise<Op[]> => ((await hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    const spin = async (ms: number): Promise<void> => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) {
            await net.settle();
            clock.advance(1000);
            await pause(25);
        }
    };
    return { h, editor, session, net, trigger, told, resyncs, errors, room, spin };
}

describe('R13A-B4, R13A-B2: from a stuck verdict on, every edit is sent, exactly once; a trigger not started is no verdict [REQ-AD157, REQ-AD145, REQ-AD155, ASM-AD106, LIM-AD44, LIM-AD48, LIM-165, LIM-179]', () => {
    const cases = [
        // a true verdict: the room's document holds LIM-AD34's shape, the engine never ends
        { verdict: 'true', book: stuckBook, trigger: true, started: true },
        // a false verdict (R13A-B2 with a host that gives no trigger, LIM-AD48): the trigger has not started
        { verdict: 'false', book: () => bigBook(10), trigger: false, started: false },
        // no verdict (R13A-B2's fix): the host gives the trigger, which has not started (a browser before `Rendered`)
        { verdict: 'none', book: () => bigBook(10), trigger: true, started: false },
    ] as const;
    for (const c of cases) {
        for (const offline of [false, true]) {
            it(`${c.verdict === 'none' ? 'no verdict (the trigger given, not started)' : `a ${c.verdict} verdict`}, ${offline ? 'offline from before the verdict until after the edits' : 'online'}: each edit, before and after the verdict, in the room once; no reload`, async () => {
                const w = world(c.book(), c);
                await w.spin(150);
                expect(w.session.phase, 'joined').toBe('live');
                if (offline) for (const l of w.net.live()) await w.net.cut(l);
                type(w.h, 15, 0, 1111);
                if (c.verdict === 'none') {
                    await pause(900);
                    expect(w.editor.capture.stable.stuck, 'no verdict for three bounds while the trigger has not started').toBeUndefined();
                } else {
                    await until(() => w.editor.capture.stable.stuck !== undefined, 3000);
                    expect(w.editor.capture.stable.stuck?.code, 'the verdict').toBe('engine-stuck');
                }
                // the window of R13A-B4: right after the verdict (before the reload that round 13 no longer makes)
                type(w.h, 15, 1, 2222);
                await pause(200);
                type(w.h, 15, 2, 3333);
                if (!c.started) w.trigger.start();
                await pause(300);
                type(w.h, 15, 3, 4444);
                await w.spin(2500);
                await pause(0);
                const room = await w.room();
                const counts = [1111, 2222, 3333, 4444].map((v) => room.filter((op) => JSON.stringify(op).includes(String(v))).length);
                expect(counts, 'each typed value in the room exactly once (INV-10)').toEqual([1, 1, 1, 1]);
                expect([0, 1, 2, 3].map((col) => raw({ h: w.h, ed: w.editor }, 15, col)?.v), 'and shown').toEqual([1111, 2222, 3333, 4444]);
                expect([w.resyncs.length, w.errors], 'no reload, no error').toEqual([0, []]);
                expect(w.told.map((e) => e.code), 'the host told once for a verdict, never without one').toEqual(c.verdict === 'none' ? [] : ['engine-stuck']);
                if (c.verdict !== 'true') {
                    // the engine started: it computes, and a verdict it gave is lifted (its signs)
                    expect(await engineSettled([w.h], 4000)).toBe(true);
                    expect([valued({ h: w.h, ed: w.editor }, 10), w.editor.capture.stable.stuck?.code ?? 'none'], 'computed after the start').toEqual([10, 'none']);
                }
            }, 60_000);
        }
    }

    it('B\'s l07, its third edit: a write beyond the sheet\'s columns (column 8 of eight here, 10 of ten in B\'s) is dropped, not captured and not reported (REQ-AD61); the two inside, typed in the same turn, reach the room', async () => {
        // B's l07 writes 1111, 2222, 3333 at columns 8, 9, 10 of `bigBook` (ten columns): on the fixed code the first two
        // reach the room and 3333 is in none of room, resync, shown (probe l07-why of the round-13 fix: at columns 5, 6, 7
        // all three reach the room; probe l07-once: in one turn or apart, offline or online, the same). Univer shows nothing
        // beyond the counts; the adapters drop what a command wrote
        // there (REQ-AD61, R2A-6), and nothing reports it: a host that writes there by command loses that write silently
        const w = world(bigBook(10), { trigger: true, started: true });
        const refused: unknown[] = [];
        w.session.on('refused', (r) => void refused.push(r));
        await w.spin(150);
        for (const l of w.net.live()) await w.net.cut(l);
        // this file's `bigBook` is eight columns wide: 6 and 7 inside, 8 beyond
        type(w.h, 0, 6, 1111);
        type(w.h, 0, 7, 2222);
        type(w.h, 0, 8, 3333);
        const shownAtOnce = raw({ h: w.h, ed: w.editor }, 0, 8)?.v;
        await pause(300);
        await w.spin(2500);
        await pause(0);
        const room = JSON.stringify(await w.room());
        expect([shownAtOnce, [1111, 2222, 3333].map((v) => room.includes(String(v))), raw({ h: w.h, ed: w.editor }, 0, 8)?.v, refused, w.resyncs.length, w.errors]).toEqual([3333, [true, true, false], undefined, [], 0, []]);
    }, 60_000);
});

describe('R13A-B2: a pass whose trigger has not started is not waited for as a stuck engine; one that started and never starts the pass is [REQ-AD155, REQ-AD145, ASM-AD106, LIM-AD48]', () => {
    it('the trigger given and not started: no report for four bounds, the run waits; after the start it computes, nothing reported; a host that makes a new Univer at each report makes none (l06)', async () => {
        const told: string[] = [];
        let univers = 0;
        const A = joiner(bigBook(20), { stuck: 300, onStuck: (e) => void told.push(e.code) }, (h) => {
            univers++;
            triggerOf(h)._started = false;
        });
        type(A.h, 0, 0, 77);
        await pause(1200);
        expect([told, A.ed.capture.stable.stuck?.code ?? 'none', A.ed.settled, univers], 'no report, waiting').toEqual([[], 'none', false, 1]);
        expect(valued(A, 20), 'nothing computed before the start').toBe(0);
        triggerOf(A.h).start();
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect([valued(A, 20), raw(A, 0, 1)?.v, told], 'computed after the start, nothing reported').toEqual([20, 78, []]);
    });

    it('the bound counts from the trigger\'s start: a trigger that starts and then never starts the pass is reported a bound after its start, not before', async () => {
        const told: number[] = [];
        let started = 0;
        const A = joiner(bigBook(10), { stuck: 300, onStuck: () => void told.push(performance.now() - started) }, (h) => void (triggerOf(h)._started = false));
        await pause(280);
        // it starts, and never starts the pass (a calculation of its own going on, as far as it knows)
        triggerOf(A.h)._executionInProgress = true;
        started = performance.now();
        triggerOf(A.h).start();
        await until(() => told.length > 0, 3000);
        expect(told.length, 'reported').toBe(1);
        expect(told[0]!, 'ms from the start to the report: the bound and the second look, not less').toBeGreaterThanOrEqual(300);
    });

    it('the trigger started, a pass triggered that it never starts: reported within the bound, its second look and the timers (the other half of `waiting`)', async () => {
        const told: number[] = [];
        let t0 = 0;
        const A = joiner(bigBook(10), { stuck: 300, onStuck: () => void told.push(performance.now() - t0) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        t0 = performance.now();
        A.ed.capture.stable.need();
        await until(() => told.length > 0, 3000);
        expect(told.length, 'reported').toBe(1);
        expect(told[0]!).toBeGreaterThanOrEqual(300);
        expect(told[0]!).toBeLessThan(300 + 50 + 1500);
    });

    it('without the trigger (LIM-AD48): a pass the trigger has not started counts against the bound, as before round 13; the start lifts it', async () => {
        const told: string[] = [];
        const A = joiner(bigBook(10), { stuck: 300, onStuck: (e) => void told.push(e.code) }, (h) => {
            triggerOf(h)._started = false;
            withoutTrigger(h);
        });
        await until(() => told.length > 0, 3000);
        expect(told).toEqual(['engine-stuck']);
        triggerOf(A.h).start();
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect([valued(A, 10), A.ed.capture.stable.stuck?.code ?? 'none', told.length]).toEqual([10, 'none', 1]);
    });

    it('`triggerStarted`: a trigger whose `_started` is false has not started; none given, or one without the field, has', () => {
        expect(triggerStarted(undefined)).toBe(true);
        expect(triggerStarted({ calculation: {}, formulas: {} })).toBe(true);
        expect(triggerStarted({ calculation: {}, formulas: {}, trigger: {} })).toBe(true);
        expect(triggerStarted({ calculation: {}, formulas: {}, trigger: { _started: true } })).toBe(true);
        expect(triggerStarted({ calculation: {}, formulas: {}, trigger: { _started: false } })).toBe(false);
    });

    it('B\'s p03: capture fails while the engine calculates (a listener of the host\'s throws): the end it misses is no stuck engine', async () => {
        const told: string[] = [];
        // R16A-B7: what the host's `onUnknown` throws is the host's, handed to `onCallbackError` a microtask later (REQ-AD165);
        // without it the throw went on as an unhandled error, and the unit project exited 1 with every test passing
        const thrown: string[] = [];
        const h = headless(placeholder(), { formula: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any', stuck: 300, onStuck: (e) => void told.push(e.code), onUnknown: () => { throw new Error('boom'); }, onCallbackError: (e) => void thrown.push(String(e)) });
        open.push(ed);
        open.push({ dispose: ed.onDirty(() => undefined) });
        let starts = 0;
        open.push(h.commands.onCommandExecuted((info) => {
            if (info.id === 'formula.mutation.set-formula-calculation-start' && ++starts === 1) {
                queueMicrotask(() => void h.commands.syncExecuteCommand('sheet.mutation.set-workbook-calculation-settings', { unitId: h.unitId, settings: { a: 1 } }));
            }
        }));
        ed.load(bigBook(2000));
        expect(await engineSettled([h], 6000)).toBe(true);
        await pause(900);
        expect(valued({ h, ed }, 2000), 'the engine computed').toBe(2000);
        expect(told, 'the engine ended fine: no report').toEqual([]);
        expect(thrown.length > 0 && thrown.every((t) => t === 'Error: boom'), 'the host\'s throws reached `onCallbackError`').toBe(true);
    });
});

describe('R13A-B4: the verdict does not fail capture [REQ-AD157, REQ-AD145, LIM-AD44]', () => {
    it('after the verdict a flush hands out the edits of before it and after it; the engine stays stuck, the editor waits for nothing', async () => {
        const told: string[] = [];
        const A = joiner(placeholder(), { stuck: 300, onStuck: (e) => void told.push(e.code) });
        A.ed.load(stuckBook());
        type(A.h, 15, 0, 7);
        await until(() => A.ed.settled, 3000);
        await pause(0);
        expect([told, A.ed.capture.stable.stuck?.code], 'the verdict').toEqual([['engine-stuck'], 'engine-stuck']);
        type(A.h, 15, 1, 8);
        const ops = JSON.stringify(A.ed.flush());
        expect([ops.includes('"v":7'), ops.includes('"v":8')], 'both edits').toEqual([true, true]);
        expect([A.ed.settled, A.ed.capture.stable.stuck?.code], 'still stuck, waiting for nothing').toEqual([true, 'engine-stuck']);
    });
});

describe('the default bound waited out: 10 s [REQ-AD145, LIM-AD44]', () => {
    it('no `stuck` option: a pass never started is not reported at 9.5 s, and is by 10 s, its second look and the timers', async () => {
        const told: number[] = [];
        let t0 = 0;
        const A = joiner(bigBook(5), { onStuck: () => void told.push(performance.now() - t0) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        t0 = performance.now();
        A.ed.capture.stable.need();
        await pause(9500);
        expect(told, 'not before the bound').toEqual([]);
        await until(() => told.length > 0, 3000);
        expect(told.length).toBe(1);
        expect(told[0]!).toBeGreaterThanOrEqual(STUCK_MS);
        expect(told[0]!).toBeLessThan(STUCK_MS + 50 + 2000);
    }, 30_000);
});

describe('R13A-B3: the timing options a host may give wrong [REQ-AD156, REQ-AD146, REQ-AD145, REQ-AD120]', () => {
    it('`delay` and `passesOf`: not a number is not given; numbers clamped to the floor and to the longest timer', () => {
        expect([Number.NaN, '100', undefined, null].map((x) => delay(x, ENGINE_DEBOUNCE_MS, REST_MS))).toEqual([REST_MS, REST_MS, REST_MS, REST_MS]);
        expect([Number.POSITIVE_INFINITY, 2 ** 31, 2 ** 31 - 1, -5, 0, 5, 10, 11].map((x) => delay(x, ENGINE_DEBOUNCE_MS, REST_MS))).toEqual([MAX_DELAY_MS, MAX_DELAY_MS, MAX_DELAY_MS, 10, 10, 10, 10, 11]);
        expect([Number.NaN, Number.POSITIVE_INFINITY, '3', 0, -1, 2.7, 3].map((x) => passesOf(x))).toEqual([MAX_PASSES, MAX_PASSES, MAX_PASSES, 1, 1, 2, 3]);
    });

    it('the editor: `rest` NaN is the default quiet time, never below the debounce; `stuck` NaN is the default bound', () => {
        const A = joiner(bigBook(5), { rest: Number.NaN, stuck: Number.NaN });
        const st = A.ed.capture.stable as unknown as { quiet: number; stuckMs: number };
        expect(st.quiet).toBeGreaterThanOrEqual(REST_MS);
        expect(st.stuckMs).toBe(STUCK_MS);
        const B = joiner(bigBook(5), { rest: Number.POSITIVE_INFINITY, stuck: 2 ** 40 });
        const sb = B.ed.capture.stable as unknown as { quiet: number; stuckMs: number };
        expect([sb.quiet, sb.stuckMs]).toEqual([MAX_DELAY_MS, MAX_DELAY_MS]);
    });

    it('B\'s p02: `stuck` NaN on a working engine of 6 000 formulas, a subscriber waiting: nothing reported', async () => {
        const told: string[] = [];
        // as B's p02: the subscriber before the load (the editor runs its passes for it, REQ-AD147), 6 000 formulas
        const A = joiner(bigBook(6000), { stuck: Number.NaN, onStuck: (e) => void told.push(e.code) }, undefined, true);
        await pause(30);
        expect(await engineSettled([A.h], 20_000)).toBe(true);
        await pause(200);
        expect([told, A.ed.capture.stable.done.length > 0]).toEqual([[], true]);
    }, 120_000);

    it('B\'s p04: `stuck` Infinity while the editor waits for a pass never started: no timer per millisecond', async () => {
        const A = joiner(bigBook(5), { stuck: Number.POSITIVE_INFINITY });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        const n = looks(A);
        triggerOf(A.h)._executionInProgress = true;
        A.ed.capture.stable.need();
        await pause(1500);
        expect(n(), 'calls of look in 1.5 s').toBeLessThanOrEqual(5);
    });

    it('B\'s p04b: `maxPasses` NaN: a volatile workbook\'s run ends after `MAX_PASSES` passes', async () => {
        const A = joiner(bigBook(3, { 5: { 3: { f: '=RAND()' } } }), { maxPasses: Number.NaN });
        const st = A.ed.capture.stable as unknown as { run?: { pass: number } };
        let most = 0;
        const t0 = Date.now();
        while (Date.now() - t0 < 1500) {
            most = Math.max(most, st.run?.pass ?? 0);
            await pause(10);
        }
        expect(most).toBeLessThanOrEqual(MAX_PASSES);
        expect(A.ed.capture.stable.done.length, 'runs that came to their end').toBeGreaterThan(0);
    });
});

describe('R13A-B9: a `syncOnly` mutation is not executed: the cell value of ASM-AD101 with it leaves the engine alive [LIM-AD44, REQ-AD149, ASM-AD101, ASM-AD1]', () => {
    it('the editor does not refuse it, and the engine computes the next edit', async () => {
        const told: string[] = [];
        const A = joiner(bigBook(20), { stuck: 300, onStuck: (e) => void told.push(e.code) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: { x: { 0: { v: 1, t: 2 } } } }, { syncOnly: true });
        type(A.h, 0, 0, 77);
        A.ed.flush();
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect([raw(A, 0, 1)?.v, told]).toEqual([78, []]);
    });

    it('control: the same cell value executed on a bare Univer kills its trigger (ASM-AD101): the next edit is not computed', async () => {
        const bare = headless(bigBook(20), { formula: true, checkRuntime: false });
        open.push(bare);
        await engineSettled([bare], 4000);
        // the trigger's debounced flush (what its timer runs, e-formula 45160) is run here, inside `try`, its timer cleared:
        // on the timer it throws where nothing catches it (an uncaught exception of the test run)
        const trigger = triggerOf(bare) as Trigger & { _timer?: ReturnType<typeof setTimeout>; _flush(): void };
        const flush = (): string => {
            clearTimeout(trigger._timer);
            try {
                trigger._flush();
                return 'flushed';
            } catch {
                return 'threw';
            }
        };
        bare.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: bare.unitId, subUnitId: 's1', cellValue: { x: { 0: { v: 1, t: 2 } } } });
        const first = flush();
        type(bare, 0, 0, 77);
        const second = flush();
        await pause(800);
        expect([first, second, sheetOf(bare)?.getCellMatrix().getValue(0, 1)?.v]).toEqual(['threw', 'threw', 2]);
    });
});

describe('B\'s QB7: a trigger dead for good (ASM-AD101): a load is reported, a local edit alone waits for nothing [LIM-AD44, ASM-AD101, REQ-AD145, REQ-AD155]', () => {
    it('killed before the editor attached: the load waits for a pass the trigger never starts, and is reported after the bound, once; the trigger counts as started', async () => {
        const h = headless(bigBook(20), { formula: true });
        open.push(h);
        expect(await engineSettled([h], 4000)).toBe(true);
        // the trigger's flush throws on the cell value from now on, each time; it counts the throws here instead of
        // throwing on its timer (an uncaught exception of the test run)
        const trigger = triggerOf(h) as Trigger & { _flush(): void };
        const flush = trigger._flush.bind(trigger);
        let threw = 0;
        trigger._flush = () => {
            try {
                flush();
            } catch {
                threw++;
            }
        };
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's1', cellValue: { x: { 0: { v: 1, t: 2 } } } });
        await pause(100);
        const told: string[] = [];
        const ed = new UniverEditor(h, { undo: 'any', stuck: 300, onStuck: (e) => void told.push(e.code) });
        open.push(ed);
        ed.load(bigBook(20, { 0: { 0: { v: 50, t: 2 } } }));
        await pause(1500);
        // the load writes the formulas without results (REQ-AD85); the dead engine computes none of them
        expect([threw > 0, trigger._started, told, ed.settled, sheetOf(h)?.getCellMatrix().getValue(0, 1)?.v]).toEqual([true, true, ['engine-stuck'], true, undefined]);
    });

    it('a local edit alone on an engine that starts nothing: no run is due, nothing is waited for or reported (LIM-AD44 (4))', async () => {
        const told: string[] = [];
        const A = joiner(bigBook(20), { stuck: 300, onStuck: (e) => void told.push(e.code) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        // a started trigger that never starts a pass (the stand-in of the tests for a dead one)
        triggerOf(A.h)._executionInProgress = true;
        type(A.h, 0, 0, 77);
        A.ed.flush();
        await pause(1200);
        expect([told, A.ed.settled, raw(A, 0, 1)?.v]).toEqual([[], true, 2]);
    });
});

/** Forms of `LET` and `LAMBDA` and whether the bare engine never ends them (probes n02 of B, q04 and q05 of the fix). */
const LET_FORMS: Array<[string, boolean]> = [
    ['=LET(x,1,x+1)', false], ['=LET(x,A1,x*2)', false], ['=LET(a,1,b,2,a+b)', false], ['=LET(x,x+1,x)', false], ['=LET(x,y,x)', false], ['=LET(x,ABS(x),x)', false],
    ['=LAMBDA(x,x)(1)', false], ['=LET(x,1)', false], ['=LET(x)', false], ['=LET()', false], ['=LET(x1,5,x1*2)', false], ['=LET(A1,5,A1*2)', false],
    ['=LET(x,x,x)', true], ['=LET(x,x,1)', true], ['=LET(a,1,b,b,a)', true], ['=LET(x,(x),x)', true], ['=LET(x,y,y,x,x)', true], ['=LET(A1,A1,A1)', true], ['=LET(Nope,Nope,Nope)', true],
    ['=LET(2,2,2)', true], ['=LET(-1,-1,-1)', true], ['=LET("x","x","x")', true], ['=LET(TRUE,TRUE,TRUE)', true], ['=LET(#N/A,#N/A,#N/A)', true], ['=LET({1,2;3,4},{1,2;3,4},1)', true], ['=LET(2,2,B1:B3)', true],
    ['=LAMBDA(x,x)(x)', true], ['=LAMBDA(x,1)(x)', true], ['=LAMBDA(x,y,x)(y,x)', true], ['=LAMBDA((x),x)(x)', true], ['=lambda(x,x)(x)', true],
    ['=LET(x,y,y,1,x)', false], ['=LET(x,1,y,x,y)', false], ['=LET(x,y,y,z,z,x,1)', true], ['=LET(x,y,y,z,z,1,x)', false], ['=LET(x,(y),y,(x),1)', true], ['=LET(x,X,x)', false],
    ['=LET(x,+x,x)', true], ['=LET(x,-x,x)', false], ['=LET(x, x ,x)', true], ['=LET(x,(((x))),1)', true], ['=LET((x),x,1)', true], ['=LET(x,+(+x),1)', true], ['=LET(x,( x ),1)', true],
    ['=LAMBDA(x,y,x+y)(y,1)', false], ['=LAMBDA(x,y,x+y)(1,x)', false], ['=LAMBDA(x,x+1)(1)', false], ['=LET(x,1,x,x,x)', false], ['=SUM(LET(x,x,x),1)', true], ['=LET(x,x,x)+1', true],
    ['=LET("x","x",1)', true], ['=LET(B1,B1,1)', true], ['=LET(b1,B1,1)', false], ['=let(x,x,1)', true], ['=LET(a.b,a.b,1)', true], ['=LET(f,f,f(1))', true],
    ['=LET(x,LET(y,x,y),x)', false], ['=LET(x,IF(TRUE,x,1),x)', false], ['=LET(x,y,y,x+1,x)', false], ['=LET(x,1,y,2,x,y,x)', false], ['=LET(x,y,y,1,x,x,x)', false],
    ['=LET(x,1,y,y,x,2,x)', true], ['=LET(x,x:x,1)', false], ['=LET(x,_xlfn.x,1)', false], ['=LET(x,@x,1)', false], ['=LET(x,x%,1)', false], ['=LAMBDA(x,x)', false], ['=LET(f,LAMBDA(x,x),f(1))', false],
];
/**
 * What `killing` keeps though the engine ends it, on purpose (LIM-AD43 (2)): an invocation with more values than
 * parameters (the engine's `#VALUE!`), a prefixed `LET` (the engine does not read it as `LET`), an inner binding that
 * names an outer variable (the outer one replaced it before the inner one was read); since round 14 (R14A-B4), a variable
 * that is not one name (`TRUE`), which the engine ends here.
 */
const LET_OVER = new Set(['=LAMBDA(x,x)(x,1)', '=_xlfn.LET(x,x,1)', '=LET(x,1,LET(x,x,x))', '=LET(TRUE,1,TRUE)']);

/** Three-dimensional references in `CELL` and `FORMULATEXT` (probes n03 of B, q06 and q07 of the fix), the workbook holding Tab1 and Tab2. */
const THREE_D_FORMS: Array<[string, boolean]> = [
    ['=SUM(Tab1:Tab2!A1:A3)', false], ['=FORMULATEXT(Tab1!A1:A3)', false], ['=CELL("address",Tab1!A1)', false], ['=ROW(Tab2!A1:A3)', false], ['=ROW(Tab1:Tab2!A1:A3)', false],
    ['=ISFORMULA(Tab1:Tab2!A1:A3)', false], ['=SHEET(Tab1:Tab2!A1)', false], ['=INDEX(Tab1:Tab2!A1:A3,1)', false], ['=ISREF(Tab1:Tab2!A1)', false], ['=Tab1:Tab2!A1+1', false],
    ['=FORMULATEXT(Tab1:Tab2!A1:A3)', true], ['=FORMULATEXT(Tab1:Tab2!A1)', true], ['=CELL("address",Tab1:Tab2!A1:A3)', true], ['=CELL(2,Tab1:Tab2!A1:A3)', true], ['=CELL(A1,Tab1:Tab2!A1:A3)', true],
    ['=FORMULATEXT((Tab1:Tab2!A1))', true], ['=FORMULATEXT( Tab1 : Tab2!A1 )', true], ['=FORMULATEXT(Tab1:Tab1!A1)', true], ['=formulatext(Tab1:Tab2!A1)', true], ['=FORMULATEXT(\'Tab1:Tab2\'!A1)', true],
    ['=FORMULATEXT(\'Tab1:Tab2\'!A1:A3)', true], ['=CELL("address",\'Tab1:Tab2\'!A1)', true],
    ['=FORMULATEXT(Tab1!A1:Tab1!A3)', false], ['=FORMULATEXT(Tab1!A1:Tab2!A3)', false], ['=CELL("address",Tab1!A1:Tab1!A3)', false], ['=FORMULATEXT(Nope!A1)', false], ['=SUM(\'Tab1:Tab2\'!A1)', false],
];
const THREE_D_OVER = new Set(['=CELL(Tab1:Tab2!A1:A3,A1)', "=FORMULATEXT('Tab1':'Tab2'!A1)", '=FORMULATEXT(IF(TRUE,Tab1:Tab2!A1))', '=CELL("address",SUM(Tab1:Tab2!A1))', '=FORMULATEXT(A1:Tab2!A3)']);

/** Sheets with a `!` in their name (probes n04, k11 of B): the engine takes a reference's sheet up to the first `!`. */
const BANG_FORMS: Array<[string, string, boolean]> = [
    ['A!B', "=TRANSPOSE('A!B'!A1)", false], ['A B', "=TRANSPOSE('A B'!A1:A3)", false], ['A!B', "='A!B'!A1+1", false],
    ['A!B', "=TRANSPOSE('A!B'!A1:A3)", true], ['A!B', "=LOOKUP(2,A1:A3,'A!B'!B1)", true], ['A!', "=TRANSPOSE('A!'!A1:A3)", true], ['!B', "=TRANSPOSE('!B'!A1:A3)", true],
    ['Zed', '=TRANSPOSE(Nope!A1:A3)', true],
    // the engine takes the first `[...]` anywhere off as a workbook's name (ASM-AD108): `'Tab[1]'!A1:A3` asks for a workbook
    // `1` it does not find, an error, and ends
    ['Tab[1]', "=TRANSPOSE('Tab[1]'!A1:A3)", false], ['Tab[1]', "=TRANSPOSE('Tab[1]'!A1)", false],
];
/** Kept though the engine ends it (LIM-AD43 (2)): a range that names a sheet the engine does not find is kept wherever it is. */
const BANG_OVER: Array<[string, string]> = [['A!B', "=LOOKUP(2,A1:A3,'A!B'!B1:B3)"], ['A!B', "=SUM('A!B'!A1:A3)"], ['Tab', "=TRANSPOSE('Tab[1]'!A1:A3)"]];

function bookOf(f: string, extra?: string): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const cells = (shift: number): Record<number, Record<number, unknown>> => {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 10; r++) for (let c = 0; c < 3; c++) (d[r] ??= {})[c] = { v: r * 3 + c + 1 + shift, t: 2 };
        return d;
    };
    const c1 = cells(0);
    c1[12] = { 5: { f } };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 16, columnCount: 8, cellData: c1 } as never));
    b.sheets.set('s2', extractSheet({ name: extra ?? 'Tab2', rowCount: 12, columnCount: 6, cellData: cells(100) } as never));
    b.order.push('s1', 's2');
    return b;
}

describe('R13A-B6, R13A-B10: `killing` keeps the bindings of `LET` and `LAMBDA` that alias in a cycle, `CELL` and `FORMULATEXT` of a 3-D reference, and reads a sheet up to the first `!` [REQ-AD144, ASM-AD107, ASM-AD108, LIM-AD43]', () => {
    it('on the text: the forms the probes ran on the bare engine', () => {
        const sheets = heldSheets(['Tab1', 'Tab2']);
        for (const [f, hangs] of LET_FORMS) expect(killing(f, sheets), f).toBe(hangs);
        for (const f of LET_OVER) expect(killing(f, sheets), `${f} (over-kept, LIM-AD43)`).toBe(true);
        for (const [f, hangs] of THREE_D_FORMS) expect(killing(f, sheets), f).toBe(hangs);
        for (const f of THREE_D_OVER) expect(killing(f, sheets), `${f} (over-kept, LIM-AD43)`).toBe(true);
        for (const [name, f, hangs] of BANG_FORMS) expect(killing(f, heldSheets(['Tab1', name])), `${f} with a sheet ${name}`).toBe(hangs);
        for (const [name, f] of BANG_OVER) expect(killing(f, heldSheets(['Tab1', name])), `${f} with a sheet ${name} (over-kept, LIM-AD43)`).toBe(true);
    });

    it('on the bare engine: every form above it never ends is one `killing` keeps, and the forms it ends are ended (the table is the engine\'s)', async () => {
        const wrong: string[] = [];
        for (const [f, hangs] of [...LET_FORMS, ...THREE_D_FORMS]) {
            const h = headless(bookOf(f), { formula: true, checkRuntime: false });
            open.push(h);
            if ((await engineSettled([h], 300)) === hangs) wrong.push(`${f}: the engine ${hangs ? 'ends' : 'does not end'} it`);
            h.dispose();
        }
        for (const [name, f, hangs] of BANG_FORMS) {
            const h = headless(bookOf(f, name), { formula: true, checkRuntime: false });
            open.push(h);
            if ((await engineSettled([h], 300)) === hangs) wrong.push(`${f} (sheet ${name}): the engine ${hangs ? 'ends' : 'does not end'} it`);
            h.dispose();
        }
        // the over-kept ones: the engine ends them (else they would not be over-kept)
        for (const [name, f] of [...[...LET_OVER, ...THREE_D_OVER].map((x) => [undefined, x] as const), ...BANG_OVER]) {
            const h = headless(bookOf(f, name), { formula: true, checkRuntime: false });
            open.push(h);
            if (!(await engineSettled([h], 300))) wrong.push(`${f}${name ? ` (sheet ${name})` : ''}: over-kept, but the engine does not end it`);
            h.dispose();
        }
        expect(wrong).toEqual([]);
    }, 300_000);

    it('an editor with such a formula comes to rest and reports nothing', async () => {
        for (const f of ['=LET(x,y,y,x,1)', '=LAMBDA(x,y,x)(y,x)', '=FORMULATEXT(Tab1:Tab2!A1)', "=FORMULATEXT('Tab1:Tab2'!A1)"]) {
            const told: string[] = [];
            const A = joiner(bookOf(f), { stuck: 300, onStuck: (e) => void told.push(e.code) });
            await pause(900);
            expect([await engineSettled([A.h], 50), told], f).toEqual([true, []]);
        }
        const told: string[] = [];
        const B = joiner(bookOf("=TRANSPOSE('A!B'!A1:A3)", 'A!B'), { stuck: 300, onStuck: (e) => void told.push(e.code) });
        await pause(900);
        expect([await engineSettled([B.h], 50), told]).toEqual([true, []]);
    });
});

describe('R13A-B7: a scan of the bare engine against `killing`, from the engine\'s own list of functions [REQ-AD144, LIM-AD43, LIM-AD34]', () => {
    it('the scan sees a formula the engine never ends (control: `=SWITCH()` alone does not settle)', async () => {
        expect(await scanSettles(['=SWITCH()'], 300)).toBe(false);
        expect(await scanSettles(['=SUM(A1:A3)'], 300)).toBe(true);
    });

    it('every function, the palette, 0 to 3 arguments: no formula the engine never ends that `killing` does not keep', async () => {
        const lists = argumentLists(PALETTE, 3);
        const formulas = engineFunctionNames().flatMap((fn) => lists.map((a) => `=${fn}(${a})`));
        const r = await scanKilling(formulas);
        console.log(`R13A-B7 scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length}`);
        expect(r.hung).toEqual([]);
    }, 900_000);

    it('every function, the references to sheets missing, 3-D or spelled otherwise, 0 to 2 arguments', async () => {
        const lists = argumentLists(SHEETS_PALETTE, 2);
        const formulas = engineFunctionNames().flatMap((fn) => lists.map((a) => `=${fn}(${a})`));
        const r = await scanKilling(formulas);
        console.log(`R13A-B7 sheets scan: ${formulas.length} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length}`);
        expect(r.hung).toEqual([]);
    }, 900_000);

    it('`LET` and `LAMBDA` with one and two bindings from a palette of names and values', async () => {
        const names = ['x', 'y', '(x)', 'A1', '2'];
        const values = ['x', 'y', '(x)', '+y', ' x ', '-x', 'x+1', '1', 'A1', '2', '(y)'];
        const forms = new Set<string>();
        for (const n1 of names) {
            for (const v1 of values) {
                for (const body of ['x', '1']) {
                    forms.add(`=LET(${n1},${v1},${body})`);
                    forms.add(`=LAMBDA(${n1},${body})(${v1})`);
                    for (const n2 of names) for (const v2 of values) forms.add(`=LET(${n1},${v1},${n2},${v2},${body})`);
                    for (const v2 of values) forms.add(`=LAMBDA(x,${n1},${body})(${v1},${v2})`);
                }
            }
        }
        const r = await scanKilling([...forms], 200);
        console.log(`R13A-B7 LET scan: ${forms.size} formulas, ${r.kept} kept, ${r.loaded} loaded in ${r.batches} batches; under-kept ${r.hung.length}`);
        expect(r.hung).toEqual([]);
    }, 900_000);

    it('`SCAN_SHEETS` are the scan workbook\'s', () => {
        expect([...SCAN_SHEETS].sort()).toEqual(['tab1', 'tab2']);
    });
});

describe('R13A-B5: the comparison of the end of a run no longer repairs what it compares [REQ-AD124, LIM-AD41, LIM-AD35]', () => {
    function model(reader: string): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        const cellData: Record<number, Record<number, unknown>> = {
            0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1' }, 2: { f: '=B1*2' } },
            1: { 0: { v: 2, t: 2 }, 1: { f: '=A2+1' } },
            2: { 0: { v: 3, t: 2 }, 1: { f: '=A3+1' } },
            3: { 0: { v: 4, t: 2 }, 1: { f: reader } },
        };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 6, cellData } as never));
        b.order.push('s1');
        return b;
    }
    for (const reader of ['=SUM(A1:A3)', '=SUMIF(A1:A3,">1",A1:A3)']) {
        it(`B's o02, ${reader}: a client that rests on a wrong value is reported`, async () => {
            const A = joiner(model(reader));
            expect(await engineSettled([A.h], 4000)).toBe(true);
            const ws = sheetOf(A);
            ws.getCellMatrix().setValue(0, 2, { ...ws.getCellMatrix().getValue(0, 2), v: 999 });
            const limited: string[] = [];
            const out = await compare([{ h: A.h, inner: A.ed } as never], limited);
            expect(out.length, `reported (limited ${JSON.stringify(limited)})`).toBeGreaterThan(0);
        });
    }

    it('`cacheReach`: a resizing reader, the formulas that write one of its references, and what reads them; not another formula', () => {
        const b = emptyBook();
        b.props.name = 'Book';
        const cellData = {
            0: { 0: { v: 1, t: 2 }, 1: { v: 1, t: 2 }, 3: { f: '=SUMIF(A1:A3,">1",B1)' }, 4: { f: '=B1*2' }, 5: { f: '=E1+1' }, 6: { f: '=A1+1' } },
            1: { 3: { f: '=SUM(A1:A3)' }, 4: { f: '=A1:A2' } },
        };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 8, cellData } as never));
        b.order.push('s1');
        const reach = cacheReach(b, []);
        expect(['s1!0,3', 's1!0,4', 's1!0,5', 's1!1,3'].filter((k) => !reach.has(k)), 'reached').toEqual([]);
        expect(['s1!0,6', 's1!1,4'].filter((k) => reach.has(k)), 'not reached').toEqual([]);
    });

    it('`cacheReach` across sheets: the cache goes by the reference\'s text, so `=B1+1` on Tab1 is reached from `AVERAGEIF(…,B1)` on Tab2 (the simulation\'s seed 13089), with the array it spills', () => {
        // the first form compared the sheet too; the final run of the round-13 fix failed the simulation's round-11 group
        // at seed 13089 (LIM-AD41's own seed): D4, D5 of Tab1's array D3:D5 outside the reach, so no run alone
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 8, cellData: { 0: { 1: { v: 1, t: 2 } }, 2: { 3: { f: '=B1+1' }, 4: { f: '=C1+1' } }, 5: { 0: { f: '=D4*2' } } } } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 8, cellData: { 0: { 0: { v: 2, t: 2 }, 3: { f: '=AVERAGEIF(A1:A3,">1",B1)' } } } } as never));
        b.order.push('s1', 's2');
        const spilled: ArrayRanges = new Map([['s1!2,3', { sheet: 's1', r0: 2, r1: 4, c0: 3, c1: 3 }]]);
        const reach = cacheReach(b, [], [spilled]);
        expect(['s1!2,3', 's1!3,3', 's1!4,3', 's1!5,0'].filter((k) => !reach.has(k)), 'reached').toEqual([]);
        expect(['s1!2,4'].filter((k) => reach.has(k)), 'not reached').toEqual([]);
    });

    it('`volatileReach` with the array state of before: an array the volatile spill met then is reached now too (B\'s v04: LIM-AD35, not LIM-AD41)', () => {
        const b = emptyBook();
        b.props.name = 'Book';
        const cellData = { 0: { 0: { f: '=SEQUENCE(1,RANDBETWEEN(1,3),100)' } }, 1: { 2: { f: '=SEQUENCE(2,1)' } } };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 8, cellData } as never));
        b.order.push('s1');
        // before: the volatile array three wide over row 1 and 2 ... ; after: one wide, and SEQUENCE(2,1) spills C2:C3
        const before: ArrayRanges = new Map([['s1!0,0', { sheet: 's1', r0: 0, r1: 1, c0: 0, c1: 2 }]]);
        const after: ArrayRanges = new Map([['s1!0,0', { sheet: 's1', r0: 0, r1: 0, c0: 0, c1: 0 }], ['s1!1,2', { sheet: 's1', r0: 1, r1: 2, c0: 2, c1: 2 }]]);
        expect(volatileReach(b, [], [after]).has('s1!2,2'), 'the state of after alone does not').toBe(false);
        expect(volatileReach(b, [], [after, before]).has('s1!2,2'), 'with the state of before').toBe(true);
    });

    it('B\'s v04 as the run alone does it: 60 runs of one client, every difference in `volatileReach` or `cacheReach` with every array state its engine set (`arrayHistory`), not only the two around the run', async () => {
        // with the states before and after alone, 17 of 60 runs differed outside both (probe v04-states of the round-13
        // fix, V4_HISTORY=0): a spill the volatile one blocked two runs back, a value it left
        const b = emptyBook();
        b.props.name = 'Book';
        const cellData = {
            0: { 0: { v: 7, t: 2 }, 1: { v: 9, t: 2 }, 3: { f: '=SEQUENCE(2,1)' } },
            1: { 0: { v: 3, t: 2 }, 1: { f: '=SEQUENCE(1,RANDBETWEEN(1,3),100)' }, 4: { f: '=ISERROR(D1)' } },
            2: { 0: { v: 8, t: 2 }, 3: { f: '=SEQUENCE(1,RANDBETWEEN(1,3),100)' } },
            3: { 0: { v: 5, t: 2 }, 1: { f: '=SUMIF(A1:A4,">1",B1)' } },
        };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 8, cellData } as never));
        b.order.push('s1');
        const h = headless(placeholder(), { formula: true });
        open.push(h);
        const history = arrayHistory(h);
        open.push(history);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        ed.load(cloneBook(b));
        expect(await engineSettled([h], 4000)).toBe(true);
        const model = readBook(h);
        const out: string[] = [];
        let changed = 0;
        for (let i = 0; i < 60; i++) {
            const prev = shownState(h);
            const arrays = arrayState(h);
            ed.capture.stable.need();
            expect(await engineSettled([h], 4000)).toBe(true);
            const states = [...history.states(), arrays];
            const v = volatileReach(model, [h], states);
            const c = cacheReach(model, [h], states);
            const d = shownDiff(prev, shownState(h), 200);
            if (d.length) changed++;
            const other = d.filter((x) => {
                const k = /^(.+?!\d+,\d+):/.exec(x)?.[1] ?? '';
                return !v.has(k) && !c.has(k);
            });
            if (other.length) out.push(`run ${i}: ${other.join('; ')}`);
        }
        expect(changed, 'the runs differ (the volatile values)').toBeGreaterThan(30);
        expect(out, 'a difference outside both reaches').toEqual([]);
    }, 120_000);
});

describe('R13A-B8: killers of reviewer B\'s surviving mutants [REQ-AD145, REQ-AD147, REQ-AD139, REQ-AD141, REQ-AD144, ASM-AD96, ASM-AD95]', () => {
    it('S10: `stuck: 1` is taken as `REST_MS`: the silence at the verdict is the floor and the second look', async () => {
        const told: number[] = [];
        const A = joiner(bigBook(10), { stuck: 1, onStuck: (e) => void told.push((e.detail as { silentMs: number }).silentMs) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        A.ed.capture.stable.need();
        await until(() => told.length > 0, 2000);
        expect(told[0]!).toBeGreaterThanOrEqual(95);
    });

    it('S07: a verdict in the first pass puts back what the run took away', async () => {
        const told: string[] = [];
        const A = joiner(bigBook(20), { stuck: 300, onStuck: (e) => void told.push(e.code) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect(valued(A, 20)).toBe(20);
        triggerOf(A.h)._executionInProgress = true;
        A.ed.capture.stable.need();
        await until(() => told.length > 0, 3000);
        expect([told, valued(A, 20)]).toEqual([['engine-stuck'], 20]);
    });

    it('S11: the silence counts from the trigger of the pass, not from a sign long ago', async () => {
        const told: number[] = [];
        let t0 = 0;
        const A = joiner(bigBook(10), { stuck: 1000, onStuck: () => void told.push(performance.now() - t0) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        await pause(1500);
        t0 = performance.now();
        A.ed.capture.stable.need();
        await until(() => told.length > 0, 4000);
        expect(told[0]!).toBeGreaterThanOrEqual(1000);
    });

    it('S12: many signs while the editor waits leave one timer', async () => {
        const A = joiner(bigBook(10), { stuck: 200 });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        const n = looks(A);
        A.ed.capture.stable.need();
        await pause(120);
        for (let i = 0; i < 60; i++) {
            A.ed.capture.stable.sign();
            await pause(1);
        }
        await pause(900);
        expect(n()).toBeLessThanOrEqual(6);
    });

    it('S15: `end()` while the editor waits leaves no timer', async () => {
        const A = joiner(bigBook(10), { stuck: 200 });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        const n = looks(A);
        A.ed.capture.stable.need();
        await pause(120);
        A.ed.capture.stable.end();
        await pause(700);
        expect(n()).toBe(0);
    });

    it('S25, S26: `halt()` while a calculation goes on leaves no timer', async () => {
        const A = joiner(bigBook(10), { stuck: 200 });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        const n = looks(A);
        A.ed.capture.stable.calculationStart();
        A.ed.capture.stable.halt();
        await pause(700);
        expect(n()).toBe(0);
    });

    it('S16, S20: `need()` after `end()` leaves the editor settled', async () => {
        const A = joiner(bigBook(10), { stuck: 200 });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        const st = A.ed.capture.stable as unknown as { end(): void; need(): void; settled: boolean; timer: unknown; run: unknown };
        // the procedure ended on its own (`end`, as the editor's end calls it), the handle not ended: only the
        // procedure's own mark keeps `need` from making a run due (round 13: the first form of this test looked 300 ms
        // later only, when a run made due had come and gone, and A520/A535 survived it)
        st.end();
        st.need();
        const now = [st.settled, st.timer === undefined];
        let ran = false;
        const seen = setInterval(() => { if (st.run !== undefined) ran = true; }, 5);
        await pause(400);
        clearInterval(seen);
        expect([now, ran, st.settled]).toEqual([[true, true], false, true]);
    });

    it('S25: a sign after a verdict arms the timer again while the engine computes: a second silence is a second verdict', async () => {
        const told: string[] = [];
        const A = joiner(bigBook(10), { stuck: 200, onStuck: (e) => void told.push(e.code) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        A.ed.capture.stable.calculationStart();
        await pause(700);
        expect(told).toEqual(['engine-stuck']);
        A.ed.capture.stable.sign();
        await pause(900);
        expect(told.length).toBe(2);
    });

    it('R19: a halted editor puts nothing back at the end of a calculation', async () => {
        const A = joiner(bigBook(10), { stuck: 5000 });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        expect(raw(A, 0, 1)?.v).toBe(2);
        A.ed.capture.stable.halt();
        raw(A, 0, 1).v = 999;
        A.ed.capture.stable.calculationEnd({});
        expect(raw(A, 0, 1)?.v).toBe(999);
    });

    it('S22: a run an edit ended while the editor waited for it leaves no verdict', async () => {
        const told: number[] = [];
        const A = joiner(bigBook(10), { stuck: 200, rest: 1000, onStuck: () => void told.push(1) });
        await pause(1600);
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        const st = A.ed.capture.stable as unknown as { need(): void; run: unknown };
        st.need();
        await until(() => st.run !== undefined, 4000);
        expect(st.run, 'the run started and waits').toBeDefined();
        await pause(100);
        type(A.h, 0, 5, 77);
        await pause(700);
        expect(told).toEqual([]);
    });

    it('C12: a verdict whose editor ends before the host is told does not reach the host', async () => {
        const told: string[] = [];
        const A = joiner(bigBook(10), { stuck: 200, onStuck: (e) => void told.push(e.code) });
        expect(await engineSettled([A.h], 4000)).toBe(true);
        triggerOf(A.h)._executionInProgress = true;
        const cap = A.ed.capture as unknown as { engineStuck(e: unknown): void };
        const orig = cap.engineStuck.bind(cap);
        cap.engineStuck = (e: unknown) => {
            orig(e);
            A.ed.dispose();
        };
        A.ed.capture.stable.need();
        await pause(1200);
        expect([A.ed.ended?.code, told]).toEqual(['disposed', []]);
    });

    it('H06: the editor\'s workbook disposed while another is in the Univer ends it (`workbook-disposed`); `workbookListed` asks for this one', async () => {
        const A = joiner(bigBook(3));
        await pause(100);
        A.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, structuredClone(workbookData(bigBook(2), 'wb2')) as never);
        const bound = A.ed.capture.h;
        expect(workbookListed(bound)).toBe(true);
        A.h.univer.__getInjector().get(IUniverInstanceService).disposeUnit(A.h.unitId);
        expect(workbookListed(bound)).toBe(false);
        expect(() => A.ed.flush()).toThrow();
        expect(A.ed.ended?.code).toBe('workbook-disposed');
    });

    it('E04: a parked editor that loads takes the place again: the next subscriber asks for no run', async () => {
        const A = joiner(bigBook(5));
        await pause(100);
        const off = A.ed.onDirty(() => undefined);
        A.ed.flush();
        off();
        A.ed.load(bigBook(5));
        const st = A.ed.capture.stable;
        let needs = 0;
        const orig = st.need.bind(st);
        st.need = () => {
            needs++;
            orig();
        };
        const off2 = A.ed.onDirty(() => undefined);
        off2();
        expect(needs).toBe(0);
    });

    it('E06: an `apply` is a use: the last unsubscribe after it gives the place up', async () => {
        const h = headless(placeholder(), { formula: true, checkRuntime: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        ed.load(bigBook(3));
        await pause(100);
        const off = ed.onDirty(() => undefined);
        ed.apply([]);
        off();
        const h2 = headless(placeholder(), { formula: false, checkRuntime: true });
        open.push(h2);
        let other = 'attached';
        try {
            open.push(new UniverEditor(h2, { undo: 'any' }));
        } catch (e) {
            other = (e as AdapterError).code;
        }
        expect(other).toBe('attached');
    });

    it('K02: `killing` keeps `SWITCH()` behind each prefix the engine strips, `_xleta.` too; the bare engine never ends `=_xleta.SWITCH()`', async () => {
        const sheets = heldSheets(['Tab1']);
        for (const f of ['=_xlfn.SWITCH()', '=_xlws.SWITCH()', '=_xleta.SWITCH()', '=_XLETA.switch()', '=_xleta.LOOKUP(2,A1:B1,5)']) expect(killing(f, sheets), f).toBe(true);
        const h = headless(bookOf('=_xleta.SWITCH()'), { formula: true, checkRuntime: false });
        open.push(h);
        expect(await engineSettled([h], 400)).toBe(false);
    });

    it('K08, K09: a kept primary of a shared formula is taken off with its result and comes back with `f` and `si`; its members untouched', async () => {
        const h = headless(placeholder(), { formula: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: 12, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } }, 2: { 3: { f: '=LOOKUP(2,A1:A6,5)', si: 'k1' } }, 3: { 3: { si: 'k1' } } } } as never));
        b.order.push('s1');
        ed.load(b);
        const m = () => sheetsOf(ed.capture.h)[0]!.getCellMatrix();
        Object.assign(m().getValue(2, 3) as object, { v: 7, t: 2 });
        const member = structuredClone(m().getValue(3, 3));
        expect(sheetNames(ed.capture.h).size).toBe(1);
        const back = hideKept(ed.capture.h);
        const hidden = m().getValue(2, 3) as { f?: unknown; si?: unknown; v?: unknown; t?: unknown } | undefined;
        expect([hidden?.f, hidden?.si, hidden?.v, hidden?.t]).toEqual([undefined, undefined, undefined, undefined]);
        back!();
        expect(m().getValue(2, 3)).toEqual({ f: '=LOOKUP(2,A1:A6,5)', si: 'k1' });
        expect(m().getValue(3, 3)).toEqual(member);
    });

    it('K12: a single cell of another workbook as `LOOKUP`\'s result vector is no sure reference: kept', () => {
        expect(killing('=LOOKUP(2,A1:A3,[Other]Tab2!B1)', heldSheets(['Tab1', 'Tab2']))).toBe(true);
    });
});
