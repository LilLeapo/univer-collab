/**
 * L5 with real editors: the simulation of packages/testkit/src/sim.ts, but every client is a headless Univer
 * driven by real commands, connected through UniverEditor (capture + apply). The server stays model-only.
 * What must hold at the end is the same: all Univers show the server's state, and nobody had to reload for a
 * reason that means a defect in an adapter.
 *
 * The simulation runs the session's work as deterministic tasks; a browser runs it in microtasks (session.ts
 * `schedule`), so that a flush can fall between a mutation and its report (R3A-1). The last run puts a pump of that
 * kind in front of every editor and adds the protection commands, whose mutations take exactly that path (R3A-7).
 *
 * Requirements of spec 04 checked here: REQ-AD11, REQ-AD12, REQ-AD57 (the undo policy as an application uses it),
 * REQ-AD19, REQ-AD67 and ASM-AD1 (a report that comes microtasks later, in a session), REQ-AD80 (a remote write in the
 * middle of a calculation: the engines are waited for only at the end, and the meetings are counted). The last run
 * (R6A-B5) leaves structure and sheet mutations in flight, writes over the primaries of shared formulas, pastes styled
 * blocks, and compares what every client SHOWS with what a fresh Univer made from its model shows (REQ-AD64, REQ-AD87,
 * REQ-AD88, REQ-AD90 to REQ-AD94). The round-7 run (R7A-B8) drives the failure models of sheet names and of structure
 * executed as mutations while the engine is busy (testkit `engine-user.ts`, `engine-sim.ts`), which reach R7A-B2 to B4,
 * and compares every client with a fresh Univer through `shown.ts`, which sees -0, NaN and Infinity (REQ-AD96).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Editor } from '../src/editor';
import type { SimKit } from '../../testkit/src/sim';
import { describe, expect, it } from 'vitest';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { emptyBook, extractSheet } from '@univer-collab/ot';
import { engineBusy, engineIdle, engineSettled, type Headless, headless, shownOf, viewDiff } from '../../testkit/src/headless';
import { replicatedState, simulate, type SimReport } from '../../testkit/src/sim';
import { act, actInFlight, genAction, genInFlight } from '../../testkit/src/user';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { cacheReach, VOLATILE, volatileReach } from '../../testkit/src/volatile';
import { calls } from '../../testkit/src/names';
import { hostHolds, kind, runModel } from '../../testkit/src/engine-sim';
import { AdapterError, readBook, UniverEditor } from '../src/index';
import { sharesRuntime } from '../src/univer/runtime';
import { UNFOLLOWED_READS } from '../src/univer/stable';

// a turn of the event loop between runs (the OT fix's QB4, handed over by the protocol fix): a run without the formula
// plugin awaits only microtasks, and a file that goes on past about a minute without a turn ends in vitest's RPC timeout
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

const RUNS = Number(process.env.SIM_UNIVER_RUNS ?? 40);
/** SIM_UNIVER_ONLY=35,37: only these runs of the R6A-B5 simulation (to replay a seed that failed) */
const ONLY = process.env.SIM_UNIVER_ONLY ? new Set(process.env.SIM_UNIVER_ONLY.split(',').map(Number)) : undefined;

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/**
 * An editor flushed the way `Session` flushes it in an application: every "dirty" asks for a flush in a microtask
 * (session.ts `requestPump` with the default `schedule`). What such a flush returns is kept and handed to the
 * session with its next flush; a failure is kept too and reported then, with what was kept counted as captured.
 */
class Pumped implements Editor {
    private kept: Op[] = [];
    private failure: AdapterError | undefined;
    private scheduled = false;
    private readonly listeners = new Set<() => void>();

    constructor(readonly inner: UniverEditor) {
        inner.onDirty(() => {
            if (!this.scheduled) {
                this.scheduled = true;
                queueMicrotask(() => {
                    this.scheduled = false;
                    this.pump();
                });
            }
            for (const l of [...this.listeners]) l();
        });
    }

    private pump(): void {
        if (this.failure) return;
        try {
            this.kept.push(...this.inner.flush());
        } catch (e) {
            const failure = e as AdapterError;
            const wrapped = new AdapterError(failure.code ?? 'capture-failed', failure.message, failure.detail);
            wrapped.captured = [...this.kept, ...(failure.captured ?? [])];
            this.failure = wrapped;
        }
    }

    flush(): Op[] {
        this.pump();
        if (this.failure) throw this.failure;
        const out = this.kept;
        this.kept = [];
        return out;
    }

    apply(ops: readonly Op[]): void {
        this.inner.apply(ops);
    }

    load(book: Book): void {
        this.kept = [];
        this.failure = undefined;
        this.inner.load(book);
    }

    digest(): string {
        return this.inner.digest();
    }

    onDirty(cb: () => void): () => void {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
    }
}

/** How often the actions added for the fifth and sixth reviews (R5A-B4, R6A-B5) were executed by Univer, by test: printed with the totals. */
/** the round-11 actions (`props`, R11A-B5): reached only by the group that asks for them */
const REACHED_PROPS = ['refImport', 'propReader', 'volatileArray'] as const;
/** the round-12 actions (`killers`, R12A-B5) */
const REACHED_KILLERS = ['killer', 'killerRemovable'] as const;
/** the actions of round 18 (`spans`, R18A-B1): a three-dimensional reference, a reader of rows a move shifts */
const REACHED_SPANS = ['spanFormula', 'spanReader'] as const;
const REACHED = ['arrayBlocked', 'fillFormula', 'anchorWrite', 'pasteStyled', 'insertSheetThenStructure', 'structureThenReinsert', 'removeThenReinsert', 'structureThenWrite', 'twoStructures'] as const;
let reached = new Map<string, number>();
const takeReached = () => {
    const out = Object.fromEntries([...REACHED, ...[...REACHED_PROPS, ...REACHED_KILLERS, ...REACHED_SPANS].filter((k) => reached.has(k))].map((k) => [k, reached.get(k) ?? 0]));
    reached = new Map();
    return out;
};

/**
 * How often a remote write met the formula engine of the client it was applied to in the middle of a calculation,
 * by test (REQ-AD80): printed with the totals.
 */
let met = { applied: 0, busy: 0 };
const takeMet = () => {
    const out = met;
    met = { applied: 0, busy: 0 };
    return out;
};

/**
 * Clients that are headless Univers. After every user action comes the moment when every report due has come
 * (`CaptureOptions.later`, ASM-AD1): in an application, the rest of the action's task. With the formula plugin, the
 * engines compute when the event loop lets them (every edit gives it a turn), in the middle of the steps, so
 * that a remote write can land while an engine is in the middle of a calculation (REQ-AD80, `met` counts it). The run
 * waits for the engines only once the steps are over (`settle`, which sim.ts calls before every round of coming to
 * rest): the checks at the end of a run read every client at once (`state()` is synchronous), and the engine's
 * transient blank is no replicated state (R5A QB1). adapters.r5.test.ts "R5A-B2" fixes the race case by case.
 */
/** The differences left out of `compareViews` as limitations, counted. */
const limited = { blank: 0, concurrent: [] as string[] };
/** Runs of `compareStable` that began while a client still computed (it waits for all of them first, round 12). */
let restless = 0;
/** SIM_UNIVER_RACE=1: compare in the order of before round 12 (each fresh Univer made while the other clients may still compute), to replay a failure of then */
const RACE = process.env.SIM_UNIVER_RACE === '1';

/**
 * LIM-AD24 / LIM-69: `.sheet.r,c: null vs ""` where the fresh Univer holds an empty text on a cell with no formula
 * inside the range of an array whose primary shows #SPILL!: a Univer made from such a model puts it there, one that
 * reached the model by load and edits never does (x15). Nothing else is left out.
 */
function blankOfBlockedArray(fresh: Headless, diff: string): boolean {
    const m = /^\.([^.]+)\.(\d+),(\d+): null vs ""$/.exec(diff);
    if (!m) return false;
    const [, sheet, r, c] = m as unknown as [string, string, string, string];
    const row = Number(r);
    const col = Number(c);
    const ws = fresh.instances.getUnit<any>(fresh.unitId).getSheetBySheetId(sheet);
    const cell = ws?.getCellRaw(row, col);
    if (!cell || cell.v !== '' || cell.f || cell.si) return false;
    const arrays = (fresh.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): Record<string, Record<string, Record<string, Record<string, { startRow: number; endRow: number; startColumn: number; endColumn: number }>>>> }).getArrayFormulaRange()[fresh.unitId]?.[sheet] ?? {};
    for (const [ar, cols] of Object.entries(arrays)) {
        for (const [ac, range] of Object.entries(cols)) {
            const inside = row >= range.startRow && row <= range.endRow && col >= range.startColumn && col <= range.endColumn;
            if (inside && ws.getCell(Number(ar), Number(ac))?.v === '#SPILL!') return true;
        }
    }
    return false;
}

/**
 * The functions that resize a range in the engine's shared cache of parsed references (ASM-AD84, ASM-AD89, LIM-AD41): the
 * adapters' list, `LOOKUP`'s result vector included (R12A-B3, reviewer B's QB1).
 */
const RESIZING = calls(Object.keys(UNFOLLOWED_READS).filter((n) => UNFOLLOWED_READS[n] === 'resized'));

/** Univers whose comparison with a fresh Univer waits for the end of the run (`views`): disposed by `compareViews`. */
type Held = { h: Headless; dispose: () => void; editor: UniverEditor };

/**
 * Every client of a run, at the end: what its Univer SHOWS (`shownOf`: formula results and spilled arrays included) is
 * what a fresh Univer made from its model shows, once both engines have come to rest (R6A-B5; 04 REQ-AD64). Returns
 * the differences found, as text; disposes the clients.
 */
async function compareViews(held: Held[]): Promise<string[]> {
    const out: string[] = [];
    try {
        const fresh = held.map(({ h }) => headless(readBook(h), { formula: true }));
        try {
            if (!(await engineSettled([...held.map((x) => x.h), ...fresh]))) out.push('a formula engine did not come to rest');
            for (const [i, { h }] of held.entries()) {
                const d = viewDiff(shownOf(h), shownOf(fresh[i]!), '', [], 64)
                    .filter((x) => !(blankOfBlockedArray(fresh[i]!, x) && ++limited.blank));
                // with what each side holds there, raw: what the difference is made of
                const raw = (x: Headless, path: string) => {
                    const [, sheet, at] = path.split(/[.:]/);
                    const [r, c] = (at ?? '').split(',').map(Number);
                    const ws = x.instances.getUnit<any>(x.unitId).getSheetBySheetId(sheet);
                    return JSON.stringify(ws?.getCellRaw(r, c) ?? null);
                };
                if (d.length) out.push(`client ${i}: ${d.map((x) => `${x} (raw ${raw(h, x)} vs ${raw(fresh[i]!, x)})`).join('; ')}`);
            }
        } finally {
            for (const f of fresh) f.dispose();
        }
    } finally {
        for (const x of held.splice(0)) x.dispose();
    }
    return out;
}

/**
 * Every client of a run, at the end, shows the stable result of its model (04 REQ-AD124: what a fresh Univer shows
 * after the procedure's runs, `stableFresh`), once its engine and editor have come to rest. Returns the differences
 * found, as text; disposes the clients. The criterion of the round-11 group (R11A-B5): imported `ref` arrays are
 * order-dependent, so a fresh Univer's first calculation is not the reference there. Besides the volatile reach
 * (LIM-AD35), one difference is counted apart (`limited.concurrent`, LIM-AD41): in a workbook with `SUMIF` or
 * `AVERAGEIF`, a client that shares the runtime on purpose (the testkit's Univers do, REQ-AD138), whose last run came to
 * its end after its last edit, every difference of which is where the engine's shared cache can reach (`cacheReach`,
 * round 13, R13A-B5), and whose run now, alone, shows the stable result.
 */
async function compareStable(held: Held[], label: string): Promise<string[]> {
    const out: string[] = [];
    try {
        // every client at rest before the first fresh Univer is made (round 12, 04 REQ-AD124 (e)): a bare Univer computing
        // beside a client's run in one runtime is the case LIM-AD41 leaves (ASM-AD89), and in the 700 runs of round 12 one
        // fresh Univer once held a typed empty text its guard takes away (seed 13589; 13024 in another copy, under load),
        // which no replay showed again
        if (!held.every(({ h }) => engineIdle(h))) restless++;
        if (!RACE && !(await engineSettled(held.map(({ h }) => h)))) out.push('a client\'s formula engine did not come to rest');
        for (const [i, { h, editor }] of held.entries()) {
            const model = readBook(h);
            const { h: o } = await stableFresh(model);
            try {
                if (!(await engineSettled([h, o]))) out.push(`client ${i}: a formula engine did not come to rest`);
                // the only exception (REQ-AD124, LIM-AD35): the cells a volatile value may reach, computed
                const volatile = [...model.sheets.values()].some((s) => [...s.cells.values()].some((row) => [...row.values()].some((x) => typeof x.c?.f === 'string' && VOLATILE.test(x.c.f))));
                const reach = volatile ? volatileReach(model, [h, o]) : new Set<string>();
                const [a, b] = [shownState(h), shownState(o)];
                for (const k of reach) {
                    a.delete(k);
                    b.delete(k);
                }
                let d = shownDiff(a, b, 8);
                // LIM-AD41 (ASM-AD89): in a workbook with SUMIF or AVERAGEIF, a run that came to its end after the client's
                // last edit may have met another client's calculation (the clients share one process on purpose, past the
                // runtime's check, `unsafeShareRuntime`, REQ-AD138, and with it the engine's cache of parsed references,
                // which those functions resize in place) and shown another result. Only for such a client, and only then, a
                // run of it now, alone (every other engine is at rest here), is compared: equal, it is counted apart and
                // printed; any other difference stays one. Round 13 (R13A-B5): only when every difference is where the cache
                // can reach (`cacheReach`); one elsewhere is no LIM-AD41, and the run alone would repair what is compared
                const st = editor.capture.stable;
                const resizes = [...model.sheets.values()].some((sh) => [...sh.cells.values()].some((row) => [...row.values()].some((x) => typeof x.c?.f === 'string' && RESIZING.test(x.c.f))));
                const cache = d.length && resizes ? cacheReach(model, [h, o]) : new Set<string>();
                const cached = shownDiff(a, b, Number.MAX_SAFE_INTEGER).every((x) => cache.has(/^(.+?!\d+,\d+):/.exec(x)?.[1] ?? ''));
                if (d.length && sharesRuntime(h) && st.current && resizes && cached) {
                    const first = d.join('; ');
                    st.need();
                    if (!(await engineSettled([h]))) out.push(`client ${i}: a formula engine did not come to rest`);
                    const again = shownState(h);
                    for (const k of reach) again.delete(k);
                    d = shownDiff(again, b, 8);
                    if (!d.length) limited.concurrent.push(`${label}: client ${i}: ${first}`);
                }
                // with what each side holds there, raw, and the arrays of the sheet: what the difference is made of
                const raw = (x: Headless, d: string) => {
                    const [sheet, r, c] = d.split(/[!,:]/);
                    const ws = x.instances.getUnit<any>(x.unitId).getSheetBySheetId(sheet);
                    const fdm = x.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): any };
                    return `${JSON.stringify(ws?.getCellRaw(Number(r), Number(c)) ?? null)} arrays ${JSON.stringify(fdm.getArrayFormulaRange()[x.unitId]?.[sheet!] ?? {})}`;
                };
                if (d.length) out.push(`client ${i}: ${d.map((x) => `${x} (raw ${raw(h, x)} vs ${raw(o, x)})`).join('; ')}${volatile ? ` reach ${[...reach].join(' ')}` : ''}`);
                // SIM_UNIVER_DUMP=1: the model of a client that differs, to rebuild it in a probe
                if (d.length && process.env.SIM_UNIVER_DUMP) console.log(`MODEL ${JSON.stringify([...model.sheets].map(([id, sh]) => [id, sh.props, [...sh.cells].map(([r, row]) => [r, [...row].map(([c, x]) => [c, x.c])])]))}`);
            } finally {
                o.dispose();
            }
        }
    } finally {
        for (const x of held.splice(0)) x.dispose();
    }
    return out;
}

function univerClients(formula: boolean, undo: boolean, extra: { pumped?: boolean; protection?: boolean; unknown?: Map<string, number>; more?: boolean; props?: boolean; killers?: boolean; spans?: boolean; inFlight?: boolean; views?: Held[] } = {}): SimKit {
    const all: Headless[] = [];
    return {
        client: () => {
            const h = headless(placeholder(), { formula });
            all.push(h);
            const later: (() => void)[] = [];
            const unknown = extra.unknown;
            const onUnknown = unknown ? (id: string) => void unknown.set(id, (unknown.get(id) ?? 0) + 1) : undefined;
            const inner = new UniverEditor(h, { undo: 'structure', later: (fn) => later.push(fn), onUnknown });
            // a host's own subscriber (round 12): the simulation closes every session at its end, and an editor whose last
            // subscriber leaves gives the place up and halts (04 REQ-AD147); the views are compared after, with the editors on
            hostHolds(inner);
            if (formula) {
                const apply = inner.apply.bind(inner);
                inner.apply = (ops) => {
                    met.applied++;
                    if (engineBusy(h)) met.busy++;
                    apply(ops);
                };
            }
            const editor = extra.pumped ? new Pumped(inner) : inner;
            return {
                editor,
                edit: async (rng) => {
                    const bundle = extra.inFlight && rng.int(0, 5) === 0 ? genInFlight(rng, h) : undefined;
                    if (bundle) {
                        if ((await actInFlight(h, bundle.steps)) > 0) reached.set(bundle.name, (reached.get(bundle.name) ?? 0) + 1);
                    } else {
                        const action = genAction(rng, h, { undo, protection: extra.protection, more: extra.more, props: extra.props, killers: extra.killers, spans: extra.spans });
                        if (action && (await act(h, action)) && ([...REACHED, ...REACHED_PROPS, ...REACHED_KILLERS, ...REACHED_SPANS] as readonly string[]).includes(action.name)) reached.set(action.name, (reached.get(action.name) ?? 0) + 1);
                    }
                    for (const fn of later.splice(0)) fn();
                    // a turn of the event loop after every edit, in which an engine may start or go on computing: a calculation
                    // that spans turns is still in progress when the steps after it deliver remote writes
                    if (formula) await new Promise<void>((resolve) => setTimeout(resolve, 0));
                    return undefined;
                },
                settle: async () => {
                    if (formula && !(await engineSettled(all))) throw new Error('a formula engine did not come to rest');
                },
                state: () => replicatedState(readBook(h)),
                dispose: () => {
                    const dispose = () => {
                        inner.dispose();
                        h.dispose();
                    };
                    if (extra.views) extra.views.push({ h, dispose, editor: inner });
                    else dispose();
                },
            };
        },
    };
}

function total(reports: SimReport[]) {
    const sum = { edits: 0, commits: 0, discarded: 0, restarts: 0, cuts: 0, resyncs: {} as Record<string, number> };
    for (const r of reports) {
        sum.edits += r.edits;
        sum.commits += r.commits;
        sum.discarded += r.discarded;
        sum.restarts += r.restarts;
        sum.cuts += r.cuts;
        for (const [k, v] of Object.entries(r.resyncs)) sum.resyncs[k] = (sum.resyncs[k] ?? 0) + v;
    }
    return sum;
}

describe('simulation with real Univer editors', () => {
    it('the coordinator\'s seed 9018 of the formula group (below, as it was before round 18: without `spans`), 40 times, first [R7A-X5, REQ-AD105, INV-C1]', async () => {
        // a remote write cleared a formula in the way of an array while the engine computed it, keeping the cell's style:
        // the engine's blank on that cell got no copy to take it back, and a style write typed it. Before R7A-X5 one
        // attempt in seven to ten failed INV-C1 (`c0 differs from the server`), whatever the load
        const failed: string[] = [];
        for (let k = 0; k < 40; k++) {
            try {
                await simulate({ seed: 9018, steps: 300, kit: univerClients(true, false) });
                await turn();
            } catch (e) {
                failed.push(`attempt ${k}: ${String((e as Error).message).split('\n')[0]}`);
            }
        }
        takeReached();
        takeMet();
        expect(failed).toEqual([]);
    });

    it(`quiet network (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 7000 + i, steps: 250, kit: univerClients(false, false), weights: { cut: 0, restart: 0, storage: 0, timer: 0 } }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.commits).toBeGreaterThan(RUNS * 10);
        console.log('univer quiet', JSON.stringify(sum), JSON.stringify(takeReached()));
    });

    it(`with faults (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 8000 + i, steps: 300, clients: 2 + (i % 2), kit: univerClients(false, false) }));
            await turn();
        }
        console.log('univer faults', JSON.stringify(total(reports)), JSON.stringify(takeReached()));
    });

    it(`with the formula plugin and faults (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            // round 18 (R18A-B1, REQ-AD192): with three-dimensional references and readers of shifted rows (`spans`), among
            // the author's own structure commands; seed 9018 above is the group as it was before (without them)
            reports.push(await simulate({ seed: 9000 + i, steps: 300, kit: univerClients(true, false, { spans: true }) }));
            await turn();
        }
        const seen = takeReached();
        const meetings = takeMet();
        console.log('univer formula', JSON.stringify(total(reports)), JSON.stringify(seen), 'remote writes met a calculation in progress', JSON.stringify(meetings));
        // the actions of R5A-B4 were executed with an engine computing (an array in a cell's way, the fill of a formula), and
        // those of round 18
        for (const name of ['arrayBlocked', 'fillFormula', 'spanFormula'] as const) expect(seen[name], `${name} was never executed`).toBeGreaterThan(0);
    });

    it(`with undo and redo, and faults (${RUNS} runs)`, async () => {
        const reports: SimReport[] = [];
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 10000 + i, steps: 300, kit: univerClients(false, true) }));
            await turn();
        }
        console.log('univer undo', JSON.stringify(total(reports)), JSON.stringify(takeReached()));
    });

    it(`with the formula plugin, mutations left in flight, primaries written over, styled pastes, and faults; every client shows what a fresh Univer shows (${RUNS} runs) [R6A-B5]`, async () => {
        const reports: SimReport[] = [];
        const differ: string[] = [];
        for (let i = 0; i < RUNS; i++) {
            if (ONLY && !ONLY.has(i)) continue;
            const views: Held[] = [];
            reports.push(await simulate({ seed: 12000 + i, steps: 300, clients: 2 + (i % 2), kit: univerClients(true, i % 3 === 2, { more: true, inFlight: true, pumped: i % 2 === 1, views }) }));
            for (const d of await compareViews(views)) differ.push(`seed ${12000 + i}: ${d}`);
            await turn();
        }
        const seen = takeReached();
        const meetings = takeMet();
        console.log('univer round 6', JSON.stringify(total(reports)), JSON.stringify(seen), 'remote writes met a calculation in progress', JSON.stringify(meetings), 'runs whose clients show other values than a fresh Univer', differ.length, 'left out (LIM-AD24): empty texts of blocked arrays', limited.blank);
        expect(differ).toEqual([]);
        for (const name of REACHED) expect(seen[name], `${name} was never executed`).toBeGreaterThan(0);
    }, 900_000);

    // run 259 of the group above (with SIM_UNIVER_RUNS=300) alone, fast. Without the put-back of REQ-AD113 item 5, client
    // 0 showed no value at s1!8,8 where the other clients and a fresh Univer show an array's spilled 2: on that client
    // only, the follow-up of the calculation from no array state computed a blocked array that crosses the spilling one
    // alone, and the engine cleared the blocked array's range in its array data (ASM-AD58). It passed on the adapters of
    // before round 8 and failed on the first fix of round 8 (the round-8 record, §17)
    it('the R6A-B5 group\'s seed 12259 alone: every client shows what a fresh Univer shows [REQ-AD113, ASM-AD58]', async () => {
        const i = 259;
        const views: Held[] = [];
        await simulate({ seed: 12000 + i, steps: 300, clients: 2 + (i % 2), kit: univerClients(true, i % 3 === 2, { more: true, inFlight: true, pumped: i % 2 === 1, views }) });
        expect(await compareViews(views)).toEqual([]);
    });

    it(`with imported arrays whose \`ref\` is larger than the result, readers of what the engine does not follow and volatile arrays, and faults; every client shows the stable result but where a volatile value reaches (${RUNS} runs; the clients share the runtime on purpose) [R11A-B5, REQ-AD133, REQ-AD134, LIM-AD35, LIM-AD41, ASM-AD89, REQ-AD138]`, async () => {
        const reports: SimReport[] = [];
        const differ: string[] = [];
        restless = 0;
        for (let i = 0; i < RUNS; i++) {
            if (ONLY && !ONLY.has(i)) continue;
            const views: Held[] = [];
            reports.push(await simulate({ seed: 13000 + i, steps: 200, clients: 2 + (i % 2), kit: univerClients(true, i % 3 === 2, { props: true, pumped: i % 2 === 1, views }) }));
            for (const d of await compareStable(views, `seed ${13000 + i}`)) differ.push(`seed ${13000 + i}: ${d}`);
            await turn();
        }
        const seen = takeReached();
        console.log('univer round 11', JSON.stringify(total(reports)), JSON.stringify(seen), 'runs whose clients show other values than the stable result', differ.length, JSON.stringify(differ).slice(0, 3000), 'left out (LIM-AD41): clients whose last run met another client\'s calculation, equal to the stable result when run alone', limited.concurrent.length, JSON.stringify(limited.concurrent).slice(0, 2000), 'compared after waiting for a client still computing', restless);
        expect(differ).toEqual([]);
        for (const name of REACHED_PROPS) expect(seen[name], `${name} was never executed`).toBeGreaterThan(0);
    }, 900_000);

    it(`with the formulas the engine never ends, typed and made by removals, the round-11 actions and faults; every client comes to rest and shows the stable result but where a volatile value reaches (${RUNS} runs; the clients share the runtime on purpose) [R12A-B5, REQ-AD144, ASM-AD96, ASM-AD97, LIM-AD43]`, async () => {
        const reports: SimReport[] = [];
        const differ: string[] = [];
        restless = 0;
        for (let i = 0; i < RUNS; i++) {
            if (ONLY && !ONLY.has(i)) continue;
            const views: Held[] = [];
            reports.push(await simulate({ seed: 14000 + i, steps: 200, clients: 2 + (i % 2), kit: univerClients(true, i % 3 === 2, { props: true, killers: true, pumped: i % 2 === 1, views }) }));
            for (const d of await compareStable(views, `seed ${14000 + i}`)) differ.push(`seed ${14000 + i}: ${d}`);
            await turn();
        }
        const seen = takeReached();
        console.log('univer round 12', JSON.stringify(total(reports)), JSON.stringify(seen), 'runs whose clients show other values than the stable result', differ.length, JSON.stringify(differ).slice(0, 3000), 'left out (LIM-AD41)', limited.concurrent.length, 'compared after waiting for a client still computing', restless);
        expect(differ).toEqual([]);
        for (const name of REACHED_KILLERS) expect(seen[name], `${name} was never executed`).toBeGreaterThan(0);
    }, 900_000);

    it(`with the round-7 failure models of sheet names and of structure executed as mutations, an engine busy; every client shows what a fresh Univer shows (${RUNS} runs) [R7A-B8]`, async () => {
        // the models of R7A-B2 (a formula over another sheet's range, that sheet removed or renamed, remotely), R7A-B3
        // (a rename gives a formula's sheet name a sheet, then the cells it reads are written) and R7A-B4 (insert-row,
        // move-rows, insert-col executed as mutations while the engine computes), mixed; the differences of LIM-AD24
        // and LIM-AD30 are counted apart, as in adapters.r7.property.test.ts (the round-7 limitation of crossing arrays withdrawn in round 8, REQ-AD113)
        const reached = new Map<string, number>();
        const outcomes = await runModel('names+structure', ['names', 'structure'], 13000, reached, { runs: RUNS, steps: 60 });
        const failed = outcomes.filter((o) => o.failed.length);
        const limited = outcomes.filter((o) => o.limited.length).length;
        console.log('univer round 7', `${failed.length}/${outcomes.length} runs failed`, JSON.stringify([...new Set(failed.flatMap((o) => o.failed.map(kind)))]), 'runs with limitations', limited, 'actions', JSON.stringify([...reached].sort()));
        expect(failed.map((o) => `seed ${o.seed}: ${o.failed[0]}`)).toEqual([]);
        for (const name of ['names.rename', 'names.renameMutation', 'names.remove', 'names.writeRef', 'structure.fill', 'structure.array']) expect(reached.get(name) ?? 0, `${name} was never executed`).toBeGreaterThan(0);
    }, 900_000);

    it(`with protection commands, flushed in microtasks as in a browser, and faults (${RUNS} runs) [R3A-1, R3A-7]`, async () => {
        const reports: SimReport[] = [];
        const unknown = new Map<string, number>();
        for (let i = 0; i < RUNS; i++) {
            reports.push(await simulate({ seed: 11000 + i, steps: 300, room: { allowExclusive: true }, kit: univerClients(false, i % 2 === 1, { pumped: true, protection: true, unknown }) }));
            await turn();
        }
        const sum = total(reports);
        expect(sum.commits).toBeGreaterThan(RUNS * 5);
        // the protection mutations were captured as exclusive operations, by authors (not only replayed)
        for (const id of ['sheet.mutation.add-worksheet-protection', 'sheet.mutation.add-range-protection', 'sheet.mutation.delete-worksheet-protection']) {
            expect(unknown.get(id) ?? 0, `${id} was never captured`).toBeGreaterThan(0);
        }
        console.log('univer protection', JSON.stringify(sum), JSON.stringify([...unknown]), JSON.stringify(takeReached()));
    });
});
