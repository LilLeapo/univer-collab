/**
 * The driver of the seventh adapter round's failure models (04 REQ-AD96): clients whose Univers come from an imported
 * workbook, driven by `engine-user.ts` through real sessions (`sim.ts`), and the comparison of every client with a fresh
 * Univer made from its model and brought to its stable result at the end of a run (`shown.ts`, `stable-oracle.ts`,
 * REQ-AD124), and of every client with every other one (REQ-AD111, `compareUnivers`), with no excuse (since round 9 no
 * limitation is counted apart: the classifier of LIM-AD24 and LIM-AD30, `limitationOf`, is gone). Used by `adapters.r7.property.test.ts` (every model alone and
 * mixed) and by `sim.univer.test.ts` (the group that reaches R7A-B2 to B4 at the simulation's default size, R7A-B8).
 *
 * Debugging knobs (environment): R7_WATCH=cN:sheet:r:c (with a trace: every mutation that writes that cell),
 * R7_DUMP=sheet (every cell and the array state of that sheet, of each client and its fresh Univer, when a run fails;
 * and before and after a run alone that changed what neither reach holds, `all` for every sheet there;
 * R7_DUMP=book: the workbook data each fresh Univer was made from),
 * R7_PACE=ms (each step waits that long instead of one timer turn: the engine's 10 ms debounce then fires between steps,
 * as on a loaded machine, where the property found the failures of the record's load section), R7_REST=ms (the clients
 * wait that long more, and come to rest again, before they are compared), R7_ORPHANS=cN:sheet (with a trace: the members
 * of that sheet holding a value without a primary there, after every mutation that changes them).
 *
 * Round 16 (R16A-A1, R16A-B1; REQ-AD172, REQ-AD173): in one run of four (`runModel`, the runs whose index is 3 modulo 4),
 * the first client's editor is flushed synchronously from inside its `onDirty` call (`SyncFlushed`), as a session with a
 * synchronous `schedule` flushes it (07 REQ-C67): `sim.ts`, which is not the adapters' to change, gives every session the
 * scheduler's queue for its `schedule`, so the kit does to the editor what such a `schedule` does.
 */
import type { Book, Op } from '../../ot/src/index';
import type { EditRefusal, Editor } from '../../client/src/index';
import type { SimKit } from './sim';
import { FormulaDataModel } from '@univerjs/engine-formula';
import { emptyBook, extractSheet } from '../../ot/src/index';
import { AdapterError, readBook, UniverEditor } from '../../client/src/index';
import { sharesRuntime } from '../../client/src/univer/runtime';
import { UNFOLLOWED_READS } from '../../client/src/univer/stable';
import { actAny, type AnyModel, genAnyAction } from './engine-more';
import { rawBookLevel } from './engine-user';
import { engineBusy, engineIdle, engineSettled, type Headless, headlessFromData, shownCell, workbookData } from './headless';
import { pick, type Rng } from './rng';
import { readersOf, readingsDiff, shownDiff, shownState } from './shown';
import { freshStable, keepBare, oracleRun, stableFresh } from './stable-oracle';
import { type ArrayRanges, arrayHistory, arrayState, cacheReach, VOLATILE, volatileReach } from './volatile';
import { replicatedState, simulate } from './sim';
import { calls } from './names';

/** How a run is driven: `endless` lets the models use counts and ends of ±Infinity; `trace` prints every action. */
export interface DriveOptions {
    endless?: boolean;
    trace?: boolean;
    /** ms each step waits (R7_PACE by default) */
    pace?: number;
    /** the first client's editor is flushed from inside its `onDirty` call (`SyncFlushed`, round 16) */
    syncFlush?: boolean;
    /** the editors' quiet time before rest (04 REQ-AD116; default R9_REST, else the editor's `REST_MS`): round 17's seeds of R17A-B1 */
    rest?: number;
    /**
     * Round 18 (R18A-B1, 04 REQ-AD192): after a model action whose name matches, its client at rest (its engine idle, its
     * stable result settled) against a fresh Univer of what its Univer holds, run to its stable result; a difference is a
     * failure of the run. The comparison at the end of a run alone missed the author's value of before: a reload, a
     * remote structure operation or a write of a cell the formula reads after the command computed it away.
     */
    checkAfter?: RegExp;
}

/**
 * An editor flushed synchronously from inside its `onDirty` call, before its other subscribers are called (round 16,
 * REQ-AD172, REQ-AD173): what a session with a synchronous `schedule` (07 REQ-C67) does to its editor, its `pump`
 * flushing at once (`flushEditor`). What those flushes return is handed out at the next `flush`, before what that one
 * returns; a failure keeps what was handed out before it in its `captured` (04 REQ-AD59), as `Pumped` in
 * `sim.univer.test.ts` does for a microtask.
 */
export class SyncFlushed implements Editor {
    private kept: Op[] = [];
    private failure: AdapterError | undefined;
    private readonly listeners = new Set<() => void>();
    /** how many times the editor was flushed from inside its `onDirty` call */
    inside = 0;

    constructor(readonly inner: UniverEditor) {
        inner.onDirty(() => {
            this.pump(false);
            for (const l of [...this.listeners]) l();
        });
    }

    private pump(final: boolean): void {
        if (this.failure) return;
        try {
            if (!final) this.inside++;
            this.kept.push(...this.inner.flush(final));
        } catch (e) {
            const failure = e instanceof AdapterError ? e : new AdapterError('capture-failed', String(e));
            const wrapped = new AdapterError(failure.code ?? 'capture-failed', failure.message, failure.detail);
            wrapped.captured = [...this.kept, ...(failure.captured ?? [])];
            this.kept = [];
            this.failure = wrapped;
        }
    }

    flush(final?: boolean): Op[] {
        this.pump(final === true);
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

    onRefused(cb: (refusal: EditRefusal) => void): () => void {
        return this.inner.onRefused(cb);
    }
}

const PACE = Number(process.env.R7_PACE ?? 0);
const REST = Number(process.env.R7_REST ?? 0);
/** R9_REST=ms: the editors' quiet time before rest (04 REQ-AD116; default the editor's `REST_MS`) */
const REST_MS_ENV = process.env.R9_REST !== undefined ? Number(process.env.R9_REST) : undefined;

function sheetsOf(h: Headless): string {
    return h.instances.getUnit<any>(h.unitId).getSheets().map((ws: any) => `${ws.getSheetId()}:${ws.getName()}`).join(',');
}


function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}


/** Three sheets of 8 x 6 with numbers and texts in A1:C4, a formula or two: what the models' formulas read. */
export function initialBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    for (let i = 1; i <= 3; i++) {
        const cellData: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) (cellData[r] ??= {})[c] = (r + c + i) % 4 === 0 ? { v: `t${r}${c}`, t: 1 } : { v: r * 3 + c + i, t: 2 };
        if (i === 2) cellData[5] = { 0: { f: `=SUM('Tab1'!A1:B3)` }, 1: { f: `='Tab3'!B2*2` } };
        b.sheets.set(`s${i}`, extractSheet({ name: `Tab${i}`, rowCount: 8, columnCount: 6, cellData } as never));
        b.order.push(`s${i}`);
    }
    return b;
}


export interface Client {
    h: Headless;
    inner: UniverEditor;
    /** every array state its engine set since it was made (`arrayHistory`), for the run alone (`aloneAgain`) */
    history?: () => ArrayRanges[];
    /** its engine's calculations since it was made (`calcTrack`), for the run alone (`aloneAgain`) */
    calcs?: Calc[];
    /** what `DriveOptions.checkAfter` found during the run */
    stepFailures?: string[];
}

/** One calculation of an engine: when its start came, and its end (a notification with an executed state). */
export interface Calc {
    at: number;
    end?: number;
}

/**
 * The calculations of `h`'s engine from now on (a host listener of the command service, as any host may add): for the
 * run alone, whether a client's last run met another client's calculation (LIM-AD41 (2): the clients of these tests share
 * one runtime on purpose, and another Univer's calculation that meets a run may make it end on another result, also
 * through a resizing reader that only the other Univer's model holds, out of this model's `cacheReach`; round 13, the
 * whole unit project's seed 72401 of the `killers` group, under load).
 */
function calcTrack(h: Headless): Calc[] {
    const calcs: Calc[] = [];
    h.commands.onCommandExecuted((info) => {
        if (info.id === 'formula.mutation.set-formula-calculation-start') calcs.push({ at: performance.now() });
        else if (info.id === 'formula.mutation.set-formula-calculation-notification' && typeof (info.params as { functionsExecutedState?: unknown } | undefined)?.functionsExecutedState === 'number') {
            const last = calcs[calcs.length - 1];
            if (last && last.end === undefined) last.end = performance.now();
        }
    });
    return calcs;
}

/**
 * Whether the last run of client `c` (its last `passes` calculations on) met a calculation of another of `made`: one that
 * started before that run's last calculation ended and ended after its first started, both ends included (exported for
 * the tests of the window's two ends, R14A-B7).
 */
export function metAnother(c: Client, made: readonly Client[]): boolean {
    const calcs = c.calcs ?? [];
    if (calcs.length === 0) return false;
    const passes = c.inner.capture.stable.done.at(-1)?.passes ?? calcs.length;
    const from = calcs[Math.max(0, calcs.length - Math.max(1, passes))]!.at;
    const to = calcs[calcs.length - 1]!.end ?? Number.POSITIVE_INFINITY;
    return made.some((o) => o !== c && (o.calcs ?? []).some((x) => x.at <= to && (x.end ?? Number.POSITIVE_INFINITY) >= from));
}

const UNDO = 'univer.command.undo';
const REDO = 'univer.command.redo';

/**
 * A subscriber of the host's own on `editor` for its life (REQ-AD147, R12A-B2): an editor whose last subscriber leaves
 * gives the runtime's place up and stops computing its stable result, and sim.ts closes every session at its end, before
 * the clients are compared; the runs and the simulation compare editors that go on computing, as a host that keeps its
 * document open does (the simulation's own kits in `sim.univer.test.ts` too). The editor's `dispose` lets it go. Parking
 * itself is tested in `adapters.r12b.test.ts`.
 */
export function hostHolds(editor: { onDirty(cb: () => void): () => void }): void {
    editor.onDirty(() => undefined);
}

/** Clients whose Univers come from an imported workbook, driven by the failure models `models`. */
export function modelClients(models: readonly AnyModel[], made: Client[], reached: Map<string, number>, opts: DriveOptions = {}): SimKit {
    const all: Headless[] = [];
    const TRACE = opts.trace === true;
    return {
        client: (name: string, index: number) => {
            // the workbook-level state of an imported workbook only where the `book` model runs (it would hide the others)
            const data = workbookData(placeholder(), 'wb');
            const h = headlessFromData((models.includes('book') ? rawBookLevel(data) : data) as never, { formula: true });
            all.push(h);
            // what production does after a mutation's report (`afterReports`, R9A-B5): no `later` of the driver's own
            const rest = opts.rest ?? REST_MS_ENV;
            const inner = new UniverEditor(h, { undo: 'structure', ...(rest !== undefined ? { rest } : {}) });
            // the host's own subscriber (`hostHolds`): the editor computes its stable result after its session closed too
            hostHolds(inner);
            const stepFailures: string[] = [];
            made.push({ h, inner, history: arrayHistory(h).states, calcs: calcTrack(h), stepFailures });
            if (TRACE) {
                const apply = inner.apply.bind(inner);
                inner.apply = (ops) => {
                    apply(ops);
                    console.log(`${name} apply ${JSON.stringify(ops.map((o) => (o.t.startsWith('sheet') || o.t.startsWith('book') ? o : o.t)))} -> ${sheetsOf(h)}`);
                };
                const load = inner.load.bind(inner);
                inner.load = (b) => {
                    load(b);
                    console.log(`${name} load -> ${sheetsOf(h)}`);
                };
                h.commands.onCommandExecuted((info) => {
                    if (info.id === 'formula.mutation.set-formula-calculation-start') {
                        const p = info.params as Record<string, unknown>;
                        console.log(`${name} calc start force=${String(p.forceCalculation)} names=${JSON.stringify(p.dirtyNameMap)} clear=${JSON.stringify(p.clearDependencyTreeCache)} ranges=${JSON.stringify(((p.dirtyRanges as Array<{ sheetId: string; range: { startRow: number; startColumn: number; endRow: number; endColumn: number } }>) ?? []).map((d) => `${d.sheetId}!${d.range.startRow},${d.range.startColumn}:${d.range.endRow},${d.range.endColumn}`))} -> ${sheetsOf(h)}`);
                    }
                    if (info.id === 'formula.mutation.set-formula-calculation-notification' && typeof (info.params as { functionsExecutedState?: unknown }).functionsExecutedState === 'number') console.log(`${name} calc end ${String((info.params as { functionsExecutedState?: unknown }).functionsExecutedState)}`);
                    // R7_WHY=1: where each forced calculation was asked for
                    if (process.env.R7_WHY === '1' && info.id === 'formula.mutation.set-trigger-formula-calculation-start' && (info.params as { forceCalculation?: unknown }).forceCalculation === true) {
                        const frames = (new Error().stack ?? '').split('\n').filter((l) => /univer\/(capture|engine|editor|apply)\.ts/.test(l)).slice(0, 4).map((l) => l.trim().replace(/^at /, '').replace(/\(.*\/src\//, '(')).join(' < ');
                        console.log(`${name} force asked: ${frames}`);
                    }
                });
                // R7_ORPHANS=c1:s2 : after every mutation of that client, the members of that sheet with a value whose group has
                // no primary there (what a fresh Univer does not compute), each time that set changes
                const orphans = process.env.R7_ORPHANS?.split(':');
                if (orphans && orphans[0] === name) {
                    let seen = '';
                    let opts: unknown;
                    h.commands.beforeCommandExecuted((_i, o) => void (opts = o));
                    h.commands.onCommandExecuted((info) => {
                        if (info.type !== 2) return;
                        const ws = h.instances.getUnit<any>(h.unitId)?.getSheetBySheetId(orphans[1]);
                        if (!ws) return;
                        const primary = new Set<string>();
                        const members: string[] = [];
                        ws.getCellMatrix().forValue((r: number, c: number, v: { f?: unknown; si?: unknown; v?: unknown } | undefined) => {
                            if (typeof v?.si !== 'string' || !v.si) return;
                            if (typeof v.f === 'string' && v.f) primary.add(v.si);
                            else if (v.v !== undefined && v.v !== null) members.push(`${r},${c}=${v.si}:${JSON.stringify(v.v)}`);
                        });
                        const now = members.filter((m) => !primary.has(m.split('=')[1]!.split(':')[0]!)).join(' ');
                        if (now !== seen) console.log(`${name} ORPHANS after ${info.id} ${JSON.stringify(opts)}: [${now}] (was [${seen}])`);
                        seen = now;
                    });
                }
                // R7_WATCH=c0:s2:3:2 : every mutation that writes that cell of that client, with its options, and the cell after
                const watch = process.env.R7_WATCH?.split(':');
                if (watch && watch[0] === name && TRACE) {
                    let opts: unknown;
                    h.commands.beforeCommandExecuted((_i, o) => void (opts = o));
                    h.commands.onCommandExecuted((info) => {
                        const p = info.params as { subUnitId?: string; cellValue?: Record<string, Record<string, unknown>> } | undefined;
                        const ws = h.instances.getUnit<any>(h.unitId)?.getSheetBySheetId(watch[1]);
                        const here = p?.subUnitId === watch[1] ? p?.cellValue?.[watch[2]!]?.[watch[3]!] : undefined;
                        if (here !== undefined || (info.type === 2 && p?.subUnitId === watch[1] && !p?.cellValue)) console.log(`${name} WATCH ${info.id} ${JSON.stringify(opts)} here=${JSON.stringify(here)} trig=${String((info.params as { trigger?: unknown }).trigger)} -> ${JSON.stringify(ws?.getCellRaw(Number(watch[2]), Number(watch[3])))}`);
                    });
                }
            }
            return {
                editor: opts.syncFlush === true && index === 0 ? new SyncFlushed(inner) : inner,
                edit: async (rng: Rng) => {
                    if (rng.int(0, 9) === 0) {
                        const which = rng.int(0, 1) ? UNDO : REDO;
                        const ok = await h.commands.executeCommand(which);
                        if (TRACE) console.log(`${name} ${which} ok=${ok} -> ${sheetsOf(h)}`);
                    } else {
                        const model = pick(rng, models);
                        const action = genAnyAction(rng, h, model, { endless: opts.endless !== false });
                        if (action) {
                            reached.set(action.name, (reached.get(action.name) ?? 0) + 1);
                            const ok = await actAny(h, action);
                            if (ok && opts.checkAfter?.test(action.name)) stepFailures.push(...(await atRest(name, action.name, h, inner)));
                            if (TRACE) console.log(`${name} ${action.name} ok=${ok} ${JSON.stringify(action.steps.map((x) => [x.id.replace(/^sheet\.(command|mutation)\./, ''), x.params]))} -> ${sheetsOf(h)}`);
                        }
                    }
                    // a turn of the event loop, in which an engine may start or go on computing (as sim.univer)
                    await new Promise<void>((resolve) => setTimeout(resolve, opts.pace ?? PACE));
                    return undefined;
                },
                settle: async () => {
                    if (!(await engineSettled(all))) throw new Error('a formula engine did not come to rest');
                },
                state: () => replicatedState(readBook(h)),
                // the Univers are compared and disposed after the run (`compare`)
                dispose: () => undefined,
            };
        },
    };
}

/**
 * The comparisons of the end of a run (04 REQ-AD111, REQ-AD124), on Univers nothing is attached to any more, once every
 * one is at rest (its editor, while it was on it, brought it to the stable result of its model, REQ-AD116):
 *  - every client with every other one (the first with each other), cell by cell and by the readers (`c0~c<k> shown …`,
 *    `c0~c<k> readers …`);
 *  - every client with the stable result of a fresh Univer made from its model, by the testkit's own procedure on a bare
 *    Univer (`freshStable`, REQ-AD124) (`c<i> shown …`, `c<i> readers …`).
 * Any difference is a failure: since round 9 no limitation excuses one (LIM-AD24 and LIM-AD30 say how the stable result
 * differs from a bare Univer, never from a client). `limited` stays empty; it is kept for the callers that count it.
 * Returns the failures, as text, at most 24 of the shown states and 36 in all.
 */
export async function compareUnivers(clients: readonly Headless[], limited: string[] = []): Promise<string[]> {
    void limited;
    const out: string[] = [];
    const fresh: Headless[] = [];
    try {
        // one fresh Univer at a time, each at rest before the next is made (round 12, R12A-B4): the stable result of one
        // computed beside another one's calculation may differ (the shared cache of parsed references, ASM-AD89, LIM-AD41)
        for (const c of clients) {
            const f = freshStable(readBook(c));
            fresh.push(f);
            if (!(await engineSettled([f]))) return ['a formula engine did not come to rest (fresh)'];
        }
        if (!(await engineSettled([...clients, ...fresh]))) return ['a formula engine did not come to rest'];
        for (const [i, f] of fresh.entries()) {
            const run = oracleRun(f);
            if (!run) out.push(`c${i} fresh: the stable result did not come`);
        }
        // with what each side holds there, raw (the cells): what a difference is made of
        const raw = (x: Headless, d: string) => {
            const m = /^([^!.]+)!(\d+),(\d+):/.exec(d);
            if (!m) return '';
            const ws = x.instances.getUnit<any>(x.unitId).getSheetBySheetId(m[1]);
            return ` raw ${JSON.stringify(ws?.getCellRaw(Number(m[2]), Number(m[3])) ?? null)}`;
        };
        // the only exception (04 REQ-AD124, LIM-AD35): the cells a volatile value may reach, computed from each client's
        // model and every Univer's array state (`volatileReach`); none unless a formula calls a volatile function
        const reach = new Set<string>();
        for (const c of clients) {
            const model = readBook(c);
            if ([...model.sheets.values()].some((s) => [...s.cells.values()].some((row) => [...row.values()].some((x) => typeof x.c?.f === 'string' && VOLATILE.test(x.c.f))))) {
                for (const k of volatileReach(model, [...clients, ...fresh])) reach.add(k);
            }
        }
        const shownC = clients.map((c) => shownState(c));
        const shownF = fresh.map((f) => shownState(f));
        if (reach.size) {
            for (const m of [...shownC, ...shownF]) for (const k of reach) m.delete(k);
        }
        for (let k = 1; k < clients.length; k++) {
            for (const d of shownDiff(shownC[0]!, shownC[k]!, 200)) if (out.length < 24) out.push(`c0~c${k} shown ${d}${raw(clients[0]!, d)}${raw(clients[k]!, d)}`);
        }
        for (const [i, c] of clients.entries()) {
            for (const d of shownDiff(shownF[i]!, shownC[i]!, 200)) if (out.length < 24) out.push(`c${i} shown ${d}${raw(fresh[i]!, d)}${raw(c, d)}`);
        }
        if (process.env.R7_DUMP === 'book' && out.length) {
            // R7_DUMP=book: the workbook data each fresh Univer was made from, to rebuild it in a probe
            for (const c of clients) console.log(`BOOK ${JSON.stringify(workbookData(readBook(c), 'wb'))}`);
        } else if (process.env.R7_DUMP && out.length) {
            // R7_DUMP=s1: every cell of that sheet and the engine's array state there, raw, of each client and its fresh Univer
            const dump = (x: Headless) => {
                const ws = x.instances.getUnit<any>(x.unitId).getSheetBySheetId(process.env.R7_DUMP);
                const cells: string[] = [];
                ws?.getCellMatrix().forValue((r: number, c: number, v: unknown) => void cells.push(`${r},${c}=${JSON.stringify(v)}`));
                const fdm = x.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): any; getArrayFormulaCellData(): any };
                return `${cells.join(' ')}\n      arrays ${JSON.stringify(fdm.getArrayFormulaRange()[x.unitId]?.[process.env.R7_DUMP!] ?? {})}`;
            };
            for (const [i, c] of clients.entries()) console.log(`DUMP c${i}: ${dump(c)}\nDUMP fresh${i}: ${dump(fresh[i]!)}`);
        }
        // the readers, in every Univer at once: the clients (0 .. n-1), the fresh ones (n ..). The clients' editors are gone:
        // the formulas the engine never ends are kept from it by the testkit's own `keepBare` there, as on the fresh ones
        // and as the editor did (REQ-AD144); else the readers' calculation computes one the rule keeps and the engine ends
        // (LIM-AD43 (2), `=INDEX(Tab1!A1:C3,2,2)` with no sheet Tab1) on the client alone
        for (const c of clients) keepBare(c);
        const n = clients.length;
        const readings = await readersOf([...clients, ...fresh], undefined, 400);
        if (typeof readings === 'string') return [...out, readings];
        const kept = (d: string) => !reach.has(d.split(' ')[1]!);
        for (let k = 1; k < n; k++) {
            for (const d of readingsDiff(readings, 0, k).filter(kept)) if (out.length < 36) out.push(`c0~c${k} readers ${d}`);
        }
        for (const i of clients.keys()) {
            for (const d of readingsDiff(readings, n + i, i).filter(kept)) if (out.length < 36) out.push(`c${i} readers ${d.replace(/^h\d+/, 'h1')}`);
        }
    } finally {
        for (const f of fresh) f.dispose();
    }
    return out;
}

/**
 * Every client of a run against every other one and against a fresh Univer made from its model (`compareUnivers`), once
 * the engines are at rest with the editors still on them. Disposes them.
 */
/**
 * A client at rest after one of its actions (`DriveOptions.checkAfter`) against a fresh Univer of what its Univer holds,
 * both at their stable result: the differences, at most three. None asked while its stable result is not settled (a run
 * due or going on computes what it shows again).
 */
async function atRest(name: string, action: string, h: Headless, inner: UniverEditor): Promise<string[]> {
    if (!(await engineSettled([h])) || !inner.capture.stable.settled) return [];
    const { h: fresh } = await stableFresh(readBook(h));
    try {
        return shownDiff(shownState(fresh), shownState(h), 3).map((d) => `${name} at rest after its ${action}: ${d}`);
    } finally {
        fresh.dispose();
    }
}

export async function compare(made: Client[], limited: string[] = []): Promise<string[]> {
    try {
        // the engines come to rest with the editors still on them: what an adapter does at the end of a calculation (a
        // full calculation after one that carried sheet names, REQ-AD93) belongs to the state compared; a load in the
        // last round of the simulation may have started a calculation the simulation does not wait for
        if (!(await engineSettled(made.map((c) => c.h)))) return [`a formula engine did not come to rest${whyNoRest(made)}${await watchNoRest(made)}`];
        if (REST > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, REST));
            if (!(await engineSettled(made.map((c) => c.h)))) return ['a formula engine did not come to rest'];
        }
        const steps = made.flatMap((c) => c.stepFailures ?? []);
        const alone = await aloneAgain(made, limited);
        for (const c of made) c.inner.dispose();
        return [...steps, ...alone, ...(await compareUnivers(made.map((c) => c.h), limited))];
    } finally {
        for (const c of made.splice(0)) c.h.dispose();
    }
}

/** The functions that resize a range in the engine's shared cache of parsed references (ASM-AD84, ASM-AD89): the adapters' list. */
const RESIZING = calls(Object.keys(UNFOLLOWED_READS).filter((n) => UNFOLLOWED_READS[n] === 'resized'));

/**
 * LIM-AD41 counted apart (R12A-B4): the clients of a run share one runtime on purpose (`unsafeShareRuntime`, REQ-AD138),
 * and with it the engine's cache of parsed references, which `SUMIF`, `AVERAGEIF` and `LOOKUP` resize in place (ASM-AD89):
 * a run that met another client's calculation may have ended on another result. For each client whose workbook holds
 * such a formula and whose last run came to its end after its last edit (`current`), a run now, alone (every other
 * engine at rest), one client after the other, and the comparison that follows is of the clients as they are after it.
 * What the run changes counts apart only where the cache can reach (`cacheReach`, R13A-B5): recorded in `limited`
 * (`LIM-AD41 …`); where a volatile value can reach, with the array states before and after the run and every one the
 * client's engine set before (`volatileReach`, `arrayHistory`: a volatile width that blocked an array one time and not the
 * other, R13A-B5's v04, also two runs back), it is LIM-AD35's, recorded as such;
 * anything else it changes is LIM-AD41 (2)'s when the client's last run met another client's calculation (`metAnother`:
 * the other model may hold a resizing reader this one does not), else a failure, returned (round 13: before, the run
 * repaired a client that rested on another result for any reason, and the comparison never saw it, reviewer B's o02). A client whose run alone changes nothing is
 * compared as it was; one not `current` is not run again.
 */
async function aloneAgain(made: readonly Client[], limited: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const [i, c] of made.entries()) {
        const model = readBook(c.h);
        const resizes = [...model.sheets.values()].some((sh) => [...sh.cells.values()].some((row) => [...row.values()].some((x) => typeof x.c?.f === 'string' && RESIZING.test(x.c.f))));
        const st = c.inner.capture.stable;
        if (!resizes || !sharesRuntime(c.h) || !st.current) continue;
        const before = shownState(c.h);
        const arrays = arrayState(c.h);
        const met = metAnother(c, made);
        const dumped = process.env.R7_DUMP ? sheetDump(c.h, process.env.R7_DUMP) : '';
        st.need();
        if (!(await engineSettled([c.h]))) return [`c${i} run alone: the formula engine did not come to rest`];
        const after = shownState(c.h);
        // and every array state its engine held before (`arrayHistory`): what it shows at rest may hold the trace of one
        // older than its last run (B's v04 with the states of before alone: probe v04-states of the round-13 fix)
        const states = [...(c.history?.() ?? []), arrays];
        const volatile = volatileReach(model, [c.h], states);
        const cache = cacheReach(model, [c.h], states);
        const at = (d: string) => /^(.+?!\d+,\d+):/.exec(d)?.[1] ?? '';
        const d = shownDiff(before, after, 200);
        const drawn = d.filter((x) => volatile.has(at(x)));
        const cached = d.filter((x) => !volatile.has(at(x)) && cache.has(at(x)));
        const other = d.filter((x) => !volatile.has(at(x)) && !cache.has(at(x)));
        if (drawn.length) limited.push(`LIM-AD35: c${i} run alone: ${drawn.slice(0, 4).join('; ')}`);
        if (cached.length) limited.push(`LIM-AD41: c${i} run alone: ${cached.slice(0, 4).join('; ')}`);
        // outside both: LIM-AD41 (2) when the client's last run met another client's calculation (the other Univer's model
        // may hold a resizing reader this one does not); else a failure (a client that rested on another result alone)
        if (other.length && met) limited.push(`LIM-AD41: c${i} run alone, its last run met another client's calculation: ${other.slice(0, 4).join('; ')}`);
        if (other.length && !met) out.push(`c${i} run alone changed what neither the shared cache (LIM-AD41) nor a volatile value (LIM-AD35) reaches, its last run meeting no other calculation: ${other.slice(0, 4).join('; ')}`);
        // R7_DUMP=<sheet id>: that sheet before and after the run alone, when it changed what neither reach holds
        if (other.length && process.env.R7_DUMP) console.log(`ALONE c${i} before: ${dumped}\nALONE c${i} after: ${sheetDump(c.h, process.env.R7_DUMP)}`);
    }
    return out;
}

/** Every cell of sheet `sheet` of `h` (`all`: of every sheet), raw, and the engine's array state there (R7_DUMP). */
function sheetDump(h: Headless, sheet: string): string {
    if (sheet === 'all') return h.instances.getUnit<any>(h.unitId).getSheets().map((x: any) => `[${x.getSheetId()} ${x.getName()}] ${sheetDump(h, x.getSheetId())}`).join('\n      ');
    const ws = h.instances.getUnit<any>(h.unitId).getSheetBySheetId(sheet);
    const cells: string[] = [];
    ws?.getCellMatrix().forValue((r: number, c: number, v: unknown) => void cells.push(`${r},${c}=${JSON.stringify(v)}`));
    const fdm = h.univer.__getInjector().get(FormulaDataModel) as unknown as { getArrayFormulaRange(): any };
    return `${cells.join(' ')}\n      arrays ${JSON.stringify(fdm.getArrayFormulaRange()[h.unitId]?.[sheet] ?? {})}`;
}

/** R9_WHY_REST=1: what holds each client from rest (the engine, the editor's stable result, 04 REQ-AD116). */
function whyNoRest(made: readonly Client[]): string {
    if (!process.env.R9_WHY_REST) return '';
    return made
        .map((c, i) => {
            const cap = (c.inner as unknown as { capture?: { stable?: Record<string, unknown>; inflight?: Array<{ info: { id: string }; late: boolean; seq: number }>; applying?: boolean; muted?: boolean } }).capture;
            const st = cap?.stable;
            const inflight = (cap?.inflight ?? []).map((r) => `${r.info.id}${r.late ? '(late)' : ''}#${r.seq}`).join(',');
            const run = st?.run as { pass?: number; started?: boolean } | undefined;
            return ` | c${i} engine busy ${String(engineBusy(c.h))} idle ${String(engineIdle(c.h))} stable due ${String(st?.due)} run ${run ? `${run.pass}${run.started ? '+' : '-'}` : '-'} computing ${String(st?.computing)} interrupted ${String(st?.interrupted)} done ${(st?.done as unknown[] | undefined)?.length ?? '-'} applying ${String(cap?.applying)} muted ${String(cap?.muted)} inflight [${inflight}] timer ${String(st?.timer !== undefined)} failure ${String((cap as { failure?: { message?: string } } | undefined)?.failure?.message ?? '-').slice(0, 160)}`;
        })
        .join('');
}

/** R9_WHY_REST=1: what each client executes in 300 ms after it did not come to rest. */
async function watchNoRest(made: readonly Client[]): Promise<string> {
    if (!process.env.R9_WHY_REST) return '';
    const seen = made.map(() => new Map<string, number>());
    const samples: string[] = [];
    const subs = made.map((c, i) =>
        c.h.commands.onCommandExecuted((info, options) => {
            const p = info.params as { forceCalculation?: unknown; dirtyRanges?: unknown[] } | undefined;
            if ((info.id === 'sheet.mutation.set-range-values' || info.id === 'formula.mutation.set-trigger-formula-calculation-start') && samples.length < 6) samples.push(`c${i} ${info.id} ${JSON.stringify(options ?? {})} ${JSON.stringify(info.params).slice(0, 400)}`);
            const key = info.id === 'formula.mutation.set-formula-calculation-start' ? `${info.id}(force=${String(p?.forceCalculation)},dirty=${p?.dirtyRanges?.length ?? 0})` : info.id;
            seen[i]!.set(key, (seen[i]!.get(key) ?? 0) + 1);
        }),
    );
    await new Promise<void>((r) => setTimeout(r, 300));
    for (const s of subs) s.dispose();
    return seen.map((m, i) => ` | c${i} in 300 ms: ${JSON.stringify([...m])}`).join('') + samples.map((x) => ` | ${x}`).join('');
}

/** The kind of a failure, for the counts: the first words of what failed. */
export function kind(msg: string): string {
    if (/INV-C1/.test(msg)) return 'INV-C1';
    if (/INV-13/.test(msg)) return `INV-13 ${/INV-13\): (\S+)/.exec(msg)?.[1] ?? ''}`.trim();
    if (/did not come to rest/.test(msg)) return 'rest';
    const shown = /^c\d+(~c\d+)? shown (book\.\w+|[^.!]+[.!](\w+))/.exec(msg);
    if (shown) return `${shown[1] ? 'clients ' : ''}shown ${shown[2]!.startsWith('book.') ? shown[2] : /^\d+$/.test(shown[3]!) ? 'cell' : shown[3]}`;
    const reader = /^c\d+(~c\d+)? readers h\d+ \S+ ([A-Z0-9]+)/.exec(msg);
    if (reader) return `${reader[1] ? 'clients ' : ''}readers ${reader[2]}`;
    return msg.slice(0, 60);
}

export interface Outcome {
    model: string;
    seed: number;
    failed: string[];
    /** differences counted apart and not failed: always empty since round 9 (REQ-AD124); kept for the callers that print it */
    limited: string[];
}

/**
 * `runs` runs of `steps` steps of the failure models `models`, from seed `seed0`, 2 or 3 clients each (the simulation's
 * faults included), every client compared with a fresh Univer at the end (`compare`). `traceSeed`: the run of that seed
 * with a trace (`trace` for every run). `clients`: that many clients in every run (by default 2 for an even run index, 3
 * for an odd one: to replay one run of a group alone, give its count).
 */
export async function runModel(name: string, models: readonly AnyModel[], seed0: number, reached: Map<string, number>, size: { runs: number; steps: number; traceSeed?: number; clients?: number } & DriveOptions): Promise<Outcome[]> {
    const out: Outcome[] = [];
    for (let i = 0; i < size.runs; i++) {
        const seed = seed0 + i;
        const trace = size.trace === true || seed === size.traceSeed;
        const made: Client[] = [];
        const failed: string[] = [];
        const limited: string[] = [];
        try {
            await simulate({ seed, steps: size.steps, clients: size.clients ?? 2 + (i % 2), initial: initialBook(), weights: { edit: 700 }, kit: modelClients(models, made, reached, { endless: size.endless, trace, pace: size.pace, syncFlush: size.syncFlush ?? i % 4 === 3, rest: size.rest, checkAfter: size.checkAfter }) });
        } catch (e) {
            failed.push(`sim: ${(e as Error).message.split('\n')[0]!.slice(0, 400)}`);
        }
        try {
            failed.push(...(await compare(made, limited)));
        } catch (e) {
            failed.push(`compare: ${(e as Error).message.slice(0, 200)}`);
        }
        out.push({ model: name, seed, failed, limited });
    }
    return out;
}

