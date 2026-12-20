/**
 * Batch "adapters-formula", family formula-echo: what a formula engine computes is no edit and is never sent (04
 * REQ-AD64), and every client, the author included, shows at rest what a fresh Univer made from its model shows at its
 * stable result (REQ-AD76, REQ-AD96, REQ-AD111, REQ-AD124), the procedure that brings it there kept by its rules
 * (REQ-AD116 to REQ-AD122, REQ-AD127, REQ-AD128, REQ-AD137).
 *
 * Invariants:
 *  - FE1 (REQ-AD96, REQ-AD124, REQ-AD111, REQ-AD64, REQ-AD122): over runs of the testkit's simulation (`engine-sim.ts`
 *    `runModel`: two or three clients through real sessions, a hub and a `MemoryStorage`, the testkit's failure models
 *    of `engine-user.ts` and `engine-more.ts` — names, cycles, structure, arrays, numbers, the workbook's settings,
 *    refusals, the engine mix, crossing and shared formulas, imported `ref`s and readers, volatile functions, the
 *    formulas the engine never ends, structure with undo and redo, three-dimensional spans — any one to three of them
 *    mixed, with the first client's editor flushed from inside its `onDirty` call or not): the simulation ends (INV-C1,
 *    every engine at rest) and every client shows what the fresh Univer of its model shows at its stable result and what
 *    every other client shows. Several Univers share the runtime here: `SUMIF`, `AVERAGEIF` and the readers 04 LIM-AD41
 *    names are compared through `engine-sim`'s `compare`, whose run alone (`aloneAgain`) counts only what the same
 *    client shows again when no other Univer computes (the brief's second option).
 *  - FE2 (REQ-AD116, REQ-AD117, REQ-AD119, REQ-AD120, REQ-AD121, REQ-AD122, REQ-AD127, REQ-AD128, REQ-AD137): the
 *    procedure (`Stable`) driven by hand on a headless Univer, its clock and timers the test's (vitest's fake timers: no
 *    wall-clock wait), with a random sequence of up to 60 events — a calculation (its start, the results the engine
 *    writes on any formula cells, its end, which may list a circular reference of the workbook or be a stop), a start or
 *    an end alone, a load (`need`), an edit read or unread, the engine's results lost (`lost`) and a sign of the engine,
 *    the engine's array state set (holding an array or none), the clock moved by 0 ms to two minutes — over workbooks of
 *    zero to four formula cells of ten kinds (plain, `SUMIF`, `LOOKUP`, `AVERAGEIF`, `CELL`, an imported `ref`, shared
 *    groups with and without a `ref` on a member) with or without cached results, and the options `rest`, `maxPasses`,
 *    `stuck`. Against a shadow of the rules: inside a run nothing of the last run is put back (REQ-AD137, REQ-AD127);
 *    a calculation's end leaves the results the engine wrote, or, outside a run and with no edit since a run came to its
 *    end, the end of that run (REQ-AD127); a run interrupted before its first pass ended puts back what it took away
 *    (REQ-AD128, REQ-AD121); a run starts from no state (REQ-AD117); it ends when two passes show the same or at the
 *    bound, and records how (REQ-AD119, REQ-AD120); a run is due exactly when a load, an interruption, or an edit of an
 *    order-dependent workbook makes it due (REQ-AD122, REQ-AD121, REQ-AD116), and only a due run begins.
 *  - FE3 (REQ-AD64, REQ-AD111, REQ-AD81, REQ-AD89, REQ-AD94, REQ-AD96, REQ-AD124, INV-C1): two editors of one document
 *    (each a placeholder Univer with the formula plugin, loaded with the model), one to six steps, each the command or
 *    mutation of one side passed to the other (at once, or after its engine came to rest), or a third client's
 *    operations applied by both; at rest after every step (or after the hurried steps before it): nothing is sent (a
 *    result is no edit), the models are equal, each Univer holds its model, and each shows what a fresh Univer of the
 *    model shows at its stable result; a value written into a member is what the author's model holds there at once
 *    (REQ-AD89); every operation the server admits applies (REQ-AD81, REQ-AD94). The workbook: Tab1 with values, a shared
 *    group (one or two formula cells; a member of it plain or with an `f` that is a text but no formula), a second group whose formula cell lies below its members, an orphan member, a
 *    formula filled from, readers of a text number and a number a format can retype, readers of the other sheets (a
 *    three-dimensional span, sheets by name: Plan, Gone, Tab3), two to six formulas of a pool
 *    (sums, `ISNUMBER`, other sheets by name, sheets not there, `SUBTOTAL`, `AGGREGATE`, three-dimensional spans), Tab2,
 *    Tab3 (with an array or not) and a sheet named Plan or not.
 *    The steps: values, texts, percentages, rich text, formulas, the group's formula with its `si`, a formula text that
 *    is no formula, a style alone, into members, anchors, values and formula cells; number formats that change a
 *    value's type; sheets renamed (to names formulas read), removed, inserted; rows and columns inserted and removed on
 *    Tab1 and on the sheet a span crosses; rows hidden and shown; a fill and a move onto the group's anchor; structure
 *    mutations no command follows, with a write at the same time; a lone shrink of the row count; a third client's
 *    anchor-and-member-style write, the group's formula cell or a member written as a text that is no formula or as a
 *    formula, a sheet removed and another named as it was, values into
 *    members, values the formulas read, rows hidden by the row data. Only commands inside the sheet and operations the
 *    server admits (02 `precheck`). Not counted (the brief's rule): a difference in 04 LIM-AD75's shape (a member of a
 *    group that lost one of its formula cells) that a bare Univer, made from the model before the steps and given the
 *    same commands, shows as well; the run ends there (`setAside`, printed; see finding F2 of the record).
 *  - FE4 (REQ-AD80, REQ-AD202, REQ-AD64): `apply` meets the engine's transient blank: an empty text without a type that the engine
 *    set on a cell object holding no value (a style, custom data, both), then one to three remote writes that touch the
 *    cell without writing its content (a style, the style removed, custom data, a neighbour's value, a style over a
 *    range, a value below), then the engine's result: applied, nothing sent, Univer holds the model; and a value really
 *    there (a typed empty text, a text, a number) is never taken for the blank (the read-back fails). Or the model holds
 *    a value there (a number, a text, an empty text, a zero) that a host's mutation clears before the engine sets its
 *    blank, the clear not captured yet: the clear goes out as a clear (REQ-AD80, REQ-AD202; the seed 80314's shape).
 *
 * The file runs FE2, FE4, FE3, FE1 in that order (cheapest first); once one has failed, the ones after it are skipped.
 */
import type { Workbook, Worksheet } from '@univerjs/core';
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import type { Write } from '../../../testkit/src/stable-shapes';
import type { UniverEditor } from '../../src/index';
import fc from 'fast-check';
import { afterAll, describe, it, vi } from 'vitest';
import { cloneBook, digestBook, emptyBook, extractSheet, precheckOps } from '@univer-collab/ot';
import { AutoFillCommand, InsertColCommand, InsertRowCommand, InsertSheetCommand, MoveRangeCommand, RemoveColCommand, RemoveRowCommand, RemoveSheetCommand, SetRangeValuesCommand, SetStyleCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { type AnyModel, MORE_MODELS } from '../../../testkit/src/engine-more';
import { runModel } from '../../../testkit/src/engine-sim';
import { FAILURE_MODELS } from '../../../testkit/src/engine-user';
import { engineSettled, headless } from '../../../testkit/src/headless';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { shownState } from '../../../testkit/src/shown';
import { modelOf } from '../../../testkit/src/stable-shapes';
import { stableFresh } from '../../../testkit/src/stable-oracle';
import { readBook } from '../../src/index';
import { SET_ARRAYS } from '../../src/univer/engine';
import { MAX_PASSES, Stable, type StableHost } from '../../src/univer/stable';
import { replicated, World } from './adcap-world';

const SEED = propsSeed(0xad_f0_ec);
/** Shrinks tried at most for a failing case of FE1 (each reruns a whole simulation; a failure prints the seed and the case). */
const SHRINKS = 8;
const ALL: readonly AnyModel[] = [...FAILURE_MODELS, ...MORE_MODELS];
/** Runs of each property (`PROPS_RUNS` scales them). */
const FE1_RUNS = 80;
const FE2_RUNS = 600;
const FE3_RUNS = 100;
const FE4_RUNS = 300;

// ---------------------------------------------------------------------------------------------------------------------
// FE2: the procedure driven by hand
// ---------------------------------------------------------------------------------------------------------------------

/** Formula cells of a hand-driven run (nothing computes them), and whether each is one the engine does not keep up to date by itself (REQ-AD122 item 2). */
const HAND: ReadonlyArray<readonly [(r: number, c: number) => Write[], boolean]> = [
    [(r, c) => [['', r, c, { f: '=A1+1' }]], false],
    [(r, c) => [['', r, c, { f: '=SUM(A1:C4)' }]], false],
    [(r, c) => [['', r, c, { f: '=VLOOKUP(1,A1:B2,2)+SUMIFS(A1:A2,B1:B2,1)' }]], false],
    [(r, c) => [['', r, c, { f: '=A2*3', si: `g${r}${c}` }], ['', r, c + 1, { si: `g${r}${c}` }]], false],
    [(r, c) => [['', r, c, { f: '=SUMIF(A1:A4,">0",C1)' }]], true],
    [(r, c) => [['', r, c, { f: '=lookup(1,A1:A2)' }]], true],
    [(r, c) => [['', r, c, { f: '=AVERAGEIF(A1:A4,">1")' }]], true],
    [(r, c) => [['', r, c, { f: '=1+CELL("width",A1)' }]], true],
    [(r, c) => [['', r, c, { f: '=TRANSPOSE(D8:D8)', ref: 'C3:D4' }]], true],
    [(r, c) => [['', r, c, { f: '=A1*2', si: `h${r}${c}` }], ['', r, c + 1, { si: `h${r}${c}`, ref: 'C3:D4' }]], true],
];

type Ev =
    | { k: 'start' }
    | { k: 'end' | 'calc'; write: ReadonlyArray<number | null> | null; fe: number; circular: boolean }
    | { k: 'need' }
    | { k: 'edit'; unread: boolean }
    | { k: 'lost' }
    | { k: 'sign' }
    | { k: 'tick'; ms: number }
    | { k: 'arrays'; held: boolean };

interface HandCase {
    items: Array<{ sheet: 's1' | 's3'; r: number; c: number; kind: number }>;
    cached: boolean[];
    opts: { rest?: number; maxPasses?: number; stuck?: number };
    events: Ev[];
}

const WRITE = fc.option(fc.array(fc.option(fc.integer({ min: 0, max: 2 }), { nil: null, freq: 4 }), { minLength: 10, maxLength: 10 }), { nil: null, freq: 2 });
const ENDING = { write: WRITE, fe: fc.constantFrom(3, 3, 3, 3, 3, 3, 3, 1), circular: fc.constantFrom(false, false, false, true) };
const EVENT: fc.Arbitrary<Ev> = fc.oneof(
    { weight: 8, arbitrary: fc.record({ k: fc.constant('calc' as const), ...ENDING }) },
    { weight: 2, arbitrary: fc.constant({ k: 'start' as const }) },
    { weight: 4, arbitrary: fc.record({ k: fc.constant('end' as const), ...ENDING }) },
    { weight: 1, arbitrary: fc.constant({ k: 'need' as const }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('edit' as const), unread: fc.boolean() }) },
    { weight: 1, arbitrary: fc.constant({ k: 'lost' as const }) },
    { weight: 3, arbitrary: fc.constant({ k: 'sign' as const }) },
    { weight: 6, arbitrary: fc.record({ k: fc.constant('tick' as const), ms: fc.constantFrom(0, 10, 10, 60, 60, 60, 250, 250, 250, 11_000, 120_000) }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('arrays' as const), held: fc.boolean() }) },
);

const HAND_CASE: fc.Arbitrary<HandCase> = fc.record({
    items: fc.oneof({ weight: 1, arbitrary: fc.constant<HandCase['items']>([]) }, { weight: 2, arbitrary: fc.array(fc.record({ sheet: fc.constantFrom('s1' as const, 's3' as const), r: fc.integer({ min: 4, max: 7 }), c: fc.integer({ min: 0, max: 4 }), kind: fc.integer({ min: 0, max: HAND.length - 1 }) }), { minLength: 1, maxLength: 4 }) }),
    cached: fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }),
    opts: fc.record({ rest: fc.constantFrom(undefined, 10, 50), maxPasses: fc.constantFrom(undefined, 1, 2, 3), stuck: fc.constantFrom(undefined, 500, 5000) }, { requiredKeys: [] }),
    events: fc.array(EVENT, { minLength: 4, maxLength: 60, size: 'max' }),
});

/** The writes of the case's items, an item whose cells meet an earlier one's left out; and whether the workbook needs runs. */
function writesOf(x: HandCase): { writes: Write[]; needs: boolean } {
    const taken = new Set<string>();
    const writes: Write[] = [];
    let needs = false;
    for (const it of x.items) {
        const [make, unfollowed] = HAND[it.kind]!;
        const ws = make(it.r, it.c).map(([, r, c, cell]) => [it.sheet, r, c, cell] as Write);
        if (ws.some(([s, r, c]) => taken.has(`${s}!${r},${c}`))) continue;
        for (const [s, r, c] of ws) taken.add(`${s}!${r},${c}`);
        writes.push(...ws);
        needs ||= unfollowed;
    }
    return { writes, needs };
}

/** JSON with sorted keys, undefined as null (as `stableSnapshot` reads the array state). */
function sorted(x: unknown): string {
    if (x === null || x === undefined || typeof x !== 'object') return JSON.stringify(x ?? null);
    if (Array.isArray(x)) return `[${x.map(sorted).join(',')}]`;
    return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${sorted((x as Record<string, unknown>)[k])}`).join(',')}}`;
}

interface Arrays { arrayFormulaRange?: Record<string, unknown>; arrayFormulaCellData?: Record<string, unknown> }

function handRun(x: HandCase): void {
    const { writes, needs } = writesOf(x);
    const h = headless(modelOf(writes));
    const unit = h.unitId;
    let s: Stable | undefined;
    let depth = 0;
    let arr: Arrays | undefined;
    // the host's array state follows the procedure's own `SET_ARRAYS`, as capture's does (ASM-AD46)
    const sub = h.commands.onCommandExecuted((c) => {
        if (c.id === SET_ARRAYS && depth > 0) arr = structuredClone(c.params) as Arrays;
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
        const list: Array<{ ws: Worksheet; r: number; c: number }> = [];
        for (const ws of h.instances.getUnit<Workbook>(unit)!.getSheets()) {
            ws.getCellMatrix().forValue((r, c, cell) => {
                const o = cell as { f?: unknown; si?: unknown } | undefined;
                if (o && ((typeof o.f === 'string' && o.f !== '') || (typeof o.si === 'string' && o.si !== ''))) list.push({ ws, r, c });
            });
        }
        const raw = (p: { ws: Worksheet; r: number; c: number }) => p.ws.getCellRaw(p.r, p.c) as Record<string, unknown>;
        list.forEach((p, i) => {
            if (!x.cached[i % x.cached.length]) return;
            raw(p).v = 7;
            raw(p).t = 2;
        });
        const enc = (o: Record<string, unknown>) => `${'v' in o ? JSON.stringify(o.v) : '-'}/${'t' in o ? String(o.t) : '-'}`;
        const state = () => `${list.map((p) => enc(raw(p))).join(' ')} | ${sorted(arr?.arrayFormulaRange?.[unit])} | ${sorted(arr?.arrayFormulaCellData?.[unit])}`;
        const bare = () => list.every((p) => !('v' in raw(p)) && !('t' in raw(p))) && Object.keys((arr?.arrayFormulaRange?.[unit] ?? {}) as object).length === 0 && Object.keys((arr?.arrayFormulaCellData?.[unit] ?? {}) as object).length === 0;
        const heldArrays = () => Object.values((arr?.arrayFormulaRange?.[unit] ?? {}) as Record<string, Record<string, Record<string, unknown>>>).some((rows) => Object.values(rows ?? {}).some((row) => Object.values(row ?? {}).some(Boolean)));
        const on: boolean[] = [];
        let blanks = 0;
        // the shadow of the procedure
        let before = '';
        let stopAt: string | undefined;
        let ends = 0;
        let snaps: string[] = [];
        let kept: string | undefined;
        let keptAtStart = false;
        let due = true;
        let orderDep = true;
        let edited = false;
        const host: StableHost = {
            quietly: (fn) => {
                depth++;
                try {
                    fn();
                } finally {
                    depth--;
                }
            },
            arrays: () => arr as never,
            blanks: () => void blanks++,
            busy: () => false,
            stabilizing: (going) => {
                on.push(going);
                if (going) {
                    before = state();
                    keptAtStart = kept !== undefined;
                    ends = 0;
                    snaps = [];
                    kept = undefined;
                } else stopAt = state();
            },
        };
        s = new Stable(h, host, x.opts);
        const max = x.opts.maxPasses ?? MAX_PASSES;
        const running = () => on[on.length - 1] === true;
        for (const [i, e] of x.events.entries()) {
            const was = running();
            const calls = on.length;
            const restored = s.restored;
            const last = s.done[s.done.length - 1];
            const stuck0 = s.stuck !== undefined;
            const ends0 = ends;
            const blanks0 = blanks;
            const due0 = due;
            stopAt = undefined;
            let written = '';
            let pass = false;
            const where = () => `${show({ ...x, events: x.events.slice(0, i + 1) }, 2500)} at event ${i}`;
            switch (e.k) {
                case 'start':
                    s.calculationStart();
                    break;
                case 'calc':
                case 'end': {
                    if (e.k === 'calc') s.calculationStart();
                    if (e.write) list.forEach((p, j) => {
                        const w = e.write![j % e.write!.length];
                        if (w === null || w === undefined) return;
                        raw(p).v = w;
                        raw(p).t = 2;
                    });
                    written = state();
                    pass = s.calculationEnd({ functionsExecutedState: e.fe, ...(e.circular ? { circularReferences: [{ unitId: unit, subUnitId: 's1', row: 4, column: 0 }] } : {}) });
                    if (pass && e.fe !== 1) {
                        ends++;
                        snaps.push(written);
                    }
                    break;
                }
                case 'need':
                    s.need();
                    break;
                case 'edit':
                    s.edit(e.unread);
                    break;
                case 'lost':
                    s.lost('hand-driven');
                    break;
                case 'sign':
                    s.sign();
                    break;
                case 'tick':
                    vi.advanceTimersByTime(e.ms);
                    break;
                case 'arrays':
                    arr = e.held
                        ? { arrayFormulaRange: { [unit]: { s1: { 2: { 2: { startRow: 2, endRow: 3, startColumn: 2, endColumn: 3 } } } } }, arrayFormulaCellData: { [unit]: { s1: { 2: { 2: { v: 1, t: 2 }, 3: { v: 2, t: 2 } }, 3: { 2: { v: 3, t: 2 } } } } } }
                        : { arrayFormulaRange: {}, arrayFormulaCellData: {} };
                    s.arrays(arr as never);
                    break;
            }
            const now = state();
            const began = on.slice(calls).includes(true);
            const finished = s.done[s.done.length - 1] !== last;
            const stalled = !stuck0 && s.stuck !== undefined;
            // the shadow of `due` (REQ-AD116, REQ-AD121, REQ-AD122, REQ-AD145)
            switch (e.k) {
                case 'calc':
                case 'end':
                    if (was && pass && e.fe === 1) due = true;
                    else if (!pass && e.circular) {
                        orderDep = true;
                        if (edited) due = true;
                    }
                    break;
                case 'need':
                    due = true;
                    kept = undefined;
                    break;
                case 'edit':
                    if (was) due = true;
                    if (!e.unread) {
                        edited = true;
                        kept = undefined;
                        if (orderDep) due = true;
                    }
                    break;
                case 'lost':
                    if (!stuck0) due = false;
                    break;
                case 'sign':
                    if (stuck0) due = true;
                    break;
                case 'arrays':
                    if (!was && e.held) {
                        orderDep = true;
                        if (edited) due = true;
                    }
                    break;
                default:
                    break;
            }
            if (began) due = false;
            if (stalled) due = false;
            // C1: inside a run nothing of the last one is put back (REQ-AD137, REQ-AD127)
            if (was && on.length === calls) holds(s.restored === restored, 'REQ-AD137 REQ-AD127', () => `the end of the last run was put back inside a run: ${where()}`);
            // C2: what a calculation's end leaves (REQ-AD127, REQ-AD137, REQ-AD128)
            if (e.k === 'end' || e.k === 'calc') {
                const expected = was && pass && e.fe === 1 && ends0 === 0 ? before : was ? written : kept ?? written;
                // a pass that goes on may reseed the `ref` caches of the array state (REQ-AD130): its cells only
                const part = (t: string) => (was && pass && e.fe !== 1 && !finished ? t.split(' | ')[0]! : t);
                holds(part(now) === part(expected), 'REQ-AD127 REQ-AD137 REQ-AD128', () => `after a calculation's end the formula cells and arrays show\n  ${now}\nnot\n  ${expected}\n(${was ? 'inside a run' : kept !== undefined ? 'a run came to its end, no edit since' : 'no run kept'}): ${where()}`);
                holds(s.restored - restored === (!was && kept !== undefined && written !== kept ? 1 : 0), 'REQ-AD127 REQ-AD137', () => `restored went ${restored} -> ${s!.restored}: ${where()}`);
            }
            // C3: a run interrupted before its first pass ended puts back what it took away (REQ-AD128, REQ-AD121)
            if (was && stopAt !== undefined && !finished && ends0 === 0) {
                holds(stopAt === before && now === before, 'REQ-AD128 REQ-AD121', () => `an interrupted run left\n  ${now}\nnot what it took away\n  ${before}: ${where()}`);
            }
            // C4: a run starts from no state (REQ-AD117): no formula cell holds a result, this workbook no array
            if (began) {
                holds(blanks - blanks0 === on.slice(calls).filter(Boolean).length, 'REQ-AD117', () => `the engine's blanks were not taken back at a run's start: ${where()}`);
                if (running()) holds(bare(), 'REQ-AD117', () => `a run started from ${now}: ${where()}`);
            }
            // C5: a run ends when two passes show the same, or at the bound (REQ-AD119, REQ-AD120)
            if ((e.k === 'end' || e.k === 'calc') && was && pass && e.fe !== 1) {
                const conv = ends >= 2 && snaps[snaps.length - 1] === snaps[snaps.length - 2];
                holds(finished === (conv || ends >= max), 'REQ-AD119 REQ-AD120', () => `after pass ${ends} (${conv ? 'the same as the last' : 'not the same'}, bound ${max}) the run ${finished ? 'ended' : 'went on'}: ${where()}`);
                if (finished) {
                    const d = s.done[s.done.length - 1]!;
                    holds(d.passes === ends && d.converged === conv, 'REQ-AD119 REQ-AD120', () => `the run's record ${show(d)} for ${ends} passes, converged ${conv}: ${where()}`);
                }
            }
            if (finished) {
                orderDep = (e.k === 'end' || e.k === 'calc') && e.circular ? true : heldArrays() || needs;
                edited = false;
                kept = now;
            }
            // C6: a run is due exactly as edits, loads, interruptions and order-dependent workbooks make it (REQ-AD121, REQ-AD122, REQ-AD116)
            holds(s.runDue === (due && !running() && s.stuck === undefined), 'REQ-AD122 REQ-AD121 REQ-AD116', () => `a run ${s!.runDue ? 'is' : 'is not'} due (the shadow: due ${due} before ${due0}, order-dependent ${orderDep}, edited ${edited}, going ${running()}, stuck ${s!.stuck !== undefined}): ${where()}`);
            holds(s.settled === (s.stuck !== undefined || (!due && !running())), 'REQ-AD116', () => `settled ${s!.settled}: ${where()}`);
            if (began) holds(due0, 'REQ-AD116', () => `a run began that was not due: ${where()}`);
        }
    } finally {
        s?.dispose();
        sub.dispose();
        vi.useRealTimers();
        h.dispose();
    }
}


// ---------------------------------------------------------------------------------------------------------------------
// FE3: two editors, every step compared at rest
// ---------------------------------------------------------------------------------------------------------------------

const num = (v: number) => ({ v, t: 2 });

/** Formulas the generator places on Tab1 E1:E6 and Tab2 F1 (none of 04 LIM-AD41's: several Univers share the runtime). */
const POOL = [
    '=SUM(A1:B3)', '=ISNUMBER(B4)', '=SUM(B4:B5)+A2', '=Tab3!A1+1', '=SUM(Tab2!A1:B2)', '=COUNTA(Plan!A1:C4)', '=Plan!A1*2', '=Gone!A1*2',
    '=SUBTOTAL(109,A1:A5)', '=AGGREGATE(9,5,A1:A5)', '=SUM(Tab1:Tab3!A1)', '=COUNT(Tab1:Tab3!A1:B2)', '=H1*10', '=SUBTOTAL(103,A1:A5)', '=SUM(Tab1:Tab3!B2)+1',
] as const;

interface Doc { plan: boolean; array: boolean; second: boolean; text: number; formulas: number[]; other: number }

/** D2 as loaded: a member, or a member whose `f` is a text but no formula (04 REQ-AD219: no formula of the group). */
const D2 = [{ si: 'g1' }, { f: '=', si: 'g1' }, { f: 'B1', si: 'g1' }] as const;

function docOf(d: Doc): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const s1: Record<number, Record<number, unknown>> = {};
    const put = (cells: typeof s1, r: number, c: number, x: unknown) => ((cells[r] ??= {})[c] = x);
    for (let r = 0; r < 6; r++) put(s1, r, 0, num(r + 1));
    [num(1), num(2), num(3), { v: '3.5', t: 1 }].forEach((x, r) => put(s1, r, 1, x));
    [1, 2, 4].forEach((v, r) => put(s1, r, 7, num(v)));
    put(s1, 0, 3, { f: '=H1*10', si: 'g1' });
    put(s1, 1, 3, { ...D2[d.text % D2.length] });
    put(s1, 2, 3, { si: 'g1' });
    if (d.second) put(s1, 7, 3, { f: '=H1+1', si: 'g1' });
    // a group whose formula cell lies below its members (a shrink can leave them without it), and an orphan member
    put(s1, 8, 2, { f: '=A9*2', si: 'g2' });
    put(s1, 1, 2, { si: 'g2' });
    put(s1, 2, 2, { si: 'g2' });
    put(s1, 9, 2, { si: 'q9' });
    put(s1, 6, 6, { f: '=A2+1' });
    // readers of the cells a number format can retype (B4 a text number, A2 a number)
    put(s1, 6, 4, { f: '=ISNUMBER(B4)' });
    put(s1, 7, 4, { f: '=SUM(A2,B4)' });
    put(s1, 8, 4, { f: '=ISNUMBER(A2)' });
    // readers of the other sheets: a three-dimensional span (its middle sheet restructured), sheets by name (renamed,
    // removed, inserted, named as another was)
    put(s1, 10, 5, { f: '=SUM(Tab1:Tab3!A1:B2)' });
    put(s1, 11, 5, { f: '=Plan!A1*2' });
    put(s1, 10, 6, { f: '=Gone!A1+1' });
    put(s1, 11, 6, { f: '=SUM(Tab3!A1:B2)' });
    d.formulas.forEach((i, r) => put(s1, r, 4, { f: POOL[i % POOL.length] }));
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 8, cellData: s1 } as never));
    const s2: Record<number, Record<number, unknown>> = { 0: { 0: num(5), 1: num(6), 5: { f: POOL[d.other % POOL.length] } }, 1: { 0: num(7), 1: num(8) } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: s2 } as never));
    const s3: Record<number, Record<number, unknown>> = { 0: { 0: num(7) }, 1: { 1: num(9) } };
    if (d.array) put(s3, 4, 4, { f: '=SEQUENCE(2)' });
    b.sheets.set('s3', extractSheet({ name: 'Tab3', rowCount: 8, columnCount: 6, cellData: s3 } as never));
    b.order.push('s1', 's2', 's3');
    if (d.plan) {
        b.sheets.set('s4', extractSheet({ name: 'Plan', rowCount: 6, columnCount: 4, cellData: { 0: { 0: num(11), 1: num(12) } } } as never));
        b.order.push('s4');
    }
    return b;
}

type By = 0 | 1;
type Step =
    | { k: 'write'; by: By; at: number; what: number; hurry: boolean }
    | { k: 'format'; by: By; at: number; pattern: number; hurry: boolean }
    | { k: 'rename'; by: By; sheet: string; name: string; hurry: boolean }
    | { k: 'removeSheet'; by: By; sheet: string; hurry: boolean }
    | { k: 'insertSheet'; by: By; name: string; index: number; hurry: boolean }
    | { k: 'structure'; by: By; sheet: string; how: number; at: number; hurry: boolean }
    | { k: 'hide'; by: By; r0: number; n: number; show: boolean; hurry: boolean }
    | { k: 'fill'; by: By; hurry: boolean }
    | { k: 'move'; by: By; from: number; onto: number; hurry: boolean }
    | { k: 'mutation'; by: By; how: number; write: boolean; hurry: boolean }
    | { k: 'shrink'; by: By; rows: number; hurry: boolean }
    | { k: 'remote'; what: number; arg: number };

const TARGETS: ReadonlyArray<[number, number]> = [[0, 3], [1, 3], [2, 3], [1, 0], [3, 1], [0, 7], [0, 4], [1, 5], [7, 3], [7, 6], [9, 2], [1, 2], [8, 2]];
/** The TARGETS that are members (no formula of their own): D2 and D3 of g1, C2 of g2, the orphan C10. */
const MEMBERS = [1, 2, 11, 10];
/** The TARGETS that are a group's formula cells: D1, D8 of g1 and C9 of g2. */
const FORMULA_CELLS = [0, 8, 12];
/** The cells a number format goes on: a text number, numbers, a formula cell. */
const FORMATTED: ReadonlyArray<[number, number]> = [[3, 1], [1, 0], [0, 7], [0, 3], [0, 4]];
const CONTENTS: readonly unknown[] = [
    { v: 9 }, { v: '12%' }, { v: '3.5' }, { p: null, v: 'x' }, { f: '=B1+2' }, { f: '=H1*3', si: 'g1' }, { s: { bl: 1 } }, { f: '=', si: 'g1' }, { f: 'B1', si: 'g1' }, { v: 7, t: 2 }, { f: '=H2*5', si: 'g1' },
];
const PATTERNS = ['0.00', '@', '0%'];
const SHEETS = ['s2', 's3', 's4'];
const NAMES = ['Plan', 'Gone', 'Tab9', 'Tab3'];

const by = fc.constantFrom<By>(0, 0, 1);
const hurry = fc.boolean();
const STEP: fc.Arbitrary<Step> = fc.oneof(
    { weight: 6, arbitrary: fc.record({ k: fc.constant('write' as const), by, at: fc.oneof(fc.nat(TARGETS.length - 1), fc.constantFrom(...MEMBERS), fc.constantFrom(...FORMULA_CELLS)), what: fc.nat(CONTENTS.length - 1), hurry }) },
    { weight: 3, arbitrary: fc.record({ k: fc.constant('format' as const), by, at: fc.nat(FORMATTED.length - 1), pattern: fc.nat(PATTERNS.length - 1), hurry }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('rename' as const), by, sheet: fc.constantFrom(...SHEETS), name: fc.constantFrom(...NAMES), hurry }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('removeSheet' as const), by, sheet: fc.constantFrom(...SHEETS), hurry }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('insertSheet' as const), by, name: fc.constantFrom('Plan', 'Gone'), index: fc.nat(3), hurry }) },
    { weight: 3, arbitrary: fc.record({ k: fc.constant('structure' as const), by, sheet: fc.constantFrom('s1', 's2', 's2'), how: fc.nat(3), at: fc.nat(3), hurry }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('hide' as const), by, r0: fc.nat(3), n: fc.integer({ min: 1, max: 2 }), show: fc.boolean(), hurry }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('fill' as const), by, hurry }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('move' as const), by, from: fc.nat(2), onto: fc.nat(1), hurry }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('mutation' as const), by, how: fc.nat(2), write: fc.boolean(), hurry }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('shrink' as const), by, rows: fc.integer({ min: 1, max: 7 }), hurry: fc.constant(false) }) },
    { weight: 4, arbitrary: fc.record({ k: fc.constant('remote' as const), what: fc.constantFrom(0, 0, 1, 1, 2, 2, 3, 3, 4, 5), arg: fc.nat(7) }) },
);
const PAIR_CASE = fc.record({
    doc: fc.record({ plan: fc.boolean(), array: fc.constantFrom(false, false, true), second: fc.boolean(), text: fc.nat(D2.length - 1), formulas: fc.array(fc.nat(POOL.length - 1), { minLength: 2, maxLength: 6 }), other: fc.nat(POOL.length - 1) }),
    steps: fc.array(STEP, { minLength: 1, maxLength: 6, size: 'max' }),
});

interface Side { h: Headless; ed: UniverEditor }

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function joiner(w: World, doc: Book): Side {
    const h = w.univer(placeholder(), { formula: true });
    const ed = w.editor(h, { undo: 'any' });
    ed.load(cloneBook(doc));
    return { h, ed };
}

const at = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });

/** The step's command or mutation on the side `s`; whether it was given (a precondition the model does not meet: false). */
async function act(s: Side, st: Exclude<Step, { k: 'remote' }>): Promise<boolean> {
    const u = { unitId: s.h.unitId };
    const sheets = s.ed.model.order;
    const run = async (id: string, params: object) => {
        try {
            return (await s.h.commands.executeCommand(id, { ...u, ...params })) !== false;
        } catch {
            return false;
        }
    };
    // a user's command names cells of the sheet as it is: none beyond its counts
    const s1 = s.ed.model.sheets.get('s1')!;
    const inside = (r: number, c: number) => r < s1.rowCount && c < s1.colCount;
    if (st.k === 'write' && !inside(...TARGETS[st.at]!)) return false;
    if (st.k === 'format' && !inside(...FORMATTED[st.at]!)) return false;
    if (st.k === 'hide' && !inside(st.r0 + st.n - 1, 7)) return false;
    if ((st.k === 'fill' || st.k === 'move' || st.k === 'mutation') && !inside(9, 7)) return false;
    switch (st.k) {
        case 'write': {
            const [r, c] = TARGETS[st.at]!;
            return run(SetRangeValuesCommand.id, { subUnitId: 's1', range: at(r, c), value: CONTENTS[st.what] });
        }
        case 'format': {
            const [r, c] = FORMATTED[st.at]!;
            return run(SetStyleCommand.id, { subUnitId: 's1', range: at(r, c), style: { type: 'n', value: { pattern: PATTERNS[st.pattern] } } });
        }
        case 'rename':
            if (!sheets.includes(st.sheet)) return false;
            return run(SetWorksheetNameCommand.id, { subUnitId: st.sheet, name: st.name });
        case 'removeSheet':
            if (!sheets.includes(st.sheet) || sheets.length < 3) return false;
            return run(RemoveSheetCommand.id, { subUnitId: st.sheet });
        case 'insertSheet':
            if ([...s.ed.model.sheets.values()].some((x) => x.props.name === st.name) || sheets.length > 5) return false;
            return run(InsertSheetCommand.id, { index: Math.min(st.index, sheets.length), sheet: { id: `n${st.name}`, name: st.name, rowCount: 6, columnCount: 4, cellData: { 0: { 0: num(3) } } } });
        case 'structure': {
            if (!sheets.includes(st.sheet)) return false;
            const ws = s.ed.model.sheets.get(st.sheet)!;
            const ROW = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: ws.colCount - 1, rangeType: 1 });
            const COL = (c: number) => ({ startRow: 0, endRow: ws.rowCount - 1, startColumn: c, endColumn: c, rangeType: 2 });
            if (st.how === 0) return run(InsertRowCommand.id, { subUnitId: st.sheet, range: ROW(st.at), direction: 0, cellValue: {} });
            if (st.how === 1) return run(RemoveRowCommand.id, { subUnitId: st.sheet, range: ROW(st.at) });
            if (st.how === 2) return run(InsertColCommand.id, { subUnitId: st.sheet, range: COL(st.at), direction: 1, cellValue: {} });
            return run(RemoveColCommand.id, { subUnitId: st.sheet, range: COL(st.at) });
        }
        case 'hide': {
            const rows = { subUnitId: 's1', ranges: [range(st.r0, st.r0 + st.n - 1, 0, 7)] };
            return run(st.show ? 'sheet.command.set-specific-rows-visible' : 'sheet.command.set-rows-hidden', rows);
        }
        case 'fill':
            return run(AutoFillCommand.id, { subUnitId: 's1', sourceRange: at(6, 6), targetRange: range(7, 8, 6, 6), applyType: 'COPY' });
        case 'move': {
            const from = [at(1, 5), at(1, 4), at(4, 7)][st.from]!;
            const onto = [at(7, 6), at(0, 3)][st.onto]!;
            return run(MoveRangeCommand.id, { fromUnitId: s.h.unitId, fromSubUnitId: 's1', toUnitId: s.h.unitId, toSubUnitId: 's1', fromRange: from, toRange: onto });
        }
        case 'mutation': {
            const ids: Array<[string, object]> = [
                ['sheet.mutation.insert-row', { range: range(1, 1, 0, 7) }],
                ['sheet.mutation.move-rows', { sourceRange: range(2, 2, 0, 7), targetRange: range(5, 5, 0, 7) }],
                ['sheet.mutation.insert-col', { range: range(0, 11, 2, 2) }],
            ];
            const [id, params] = ids[st.how]!;
            const done = [run(id, { subUnitId: 's1', ...params })];
            if (st.write) done.push(run('sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 9: { 0: { v: 'w', t: 1 } } } }));
            return (await Promise.all(done))[0]!;
        }
        case 'shrink':
            return run('sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: st.rows });
    }
}

/** A third client's operations (applied to both sides), as the model at hand admits them; none when it does not. */
function remoteOps(model: Book, what: number, arg: number): Op[] {
    const has = (id: string) => model.order.includes(id);
    switch (what) {
        case 0: {
            // R6A-B7's shape: the anchor written and, in the same operation, a style on a member
            const content = [num(9), { f: '=B1+5' }, null, { f: '=H1*7', si: 'g1' }][arg % 4];
            return [{ t: 'cells.set', sheet: 's1', cells: { 0: { 3: { c: content } }, [1 + (arg % 2)]: { 3: { s: { bl: 1 } } } } } as unknown as Op];
        }
        case 1: {
            // R22A-A3's shape: the group's formula cell or a member written as a text that is no formula, or as a formula
            // that is a reference alone (whose result Univer writes on the members itself)
            const content = [{ f: '=', si: 'g1' }, { f: 'B1', si: 'g1' }, { f: '=B1', si: 'g1' }, { f: '=H1', si: 'g1' }][arg % 4];
            return [{ t: 'cells.set', sheet: 's1', cells: { [arg < 4 ? 0 : 1]: { 3: { c: content } } } } as unknown as Op];
        }
        case 2: {
            // R7A-B2's shape: a sheet removed and another named as it was
            const gone = SHEETS[arg % 3]!;
            const other = SHEETS[(arg + 1) % 3]!;
            if (!has(gone) || !has(other) || model.order.length < 3) return [];
            const name = model.sheets.get(gone)!.props.name;
            return [{ t: 'sheet.remove', sheet: gone, index: model.order.indexOf(gone) } as Op, { t: 'sheet.set', sheet: other, props: { name } } as Op];
        }
        case 3:
            // a value written into a member, or a style alone
            return [{ t: 'cells.set', sheet: 's1', cells: { [1 + (arg % 2)]: { 3: arg < 3 ? { c: num(40 + arg) } : { s: { it: 1 } } } } } as unknown as Op];
        case 4:
            // a value the formulas read
            return [{ t: 'cells.set', sheet: 's1', cells: { [arg % 4]: { [arg % 2 === 0 ? 0 : 7]: { c: num(10 * arg + 3) } } } } as unknown as Op];
        default: {
            // a row hidden or shown by the row data (rows.set)
            return [{ t: 'rows.set', sheet: 's1', rows: { [arg % 4]: { hd: arg % 2 === 0 ? 1 : 0 } } } as unknown as Op];
        }
    }
}

/** Formula text, as the engine counts a group's formula (04 REQ-AD219). */
const formulaText = (f: unknown): boolean => typeof f === 'string' && f.length > 1 && f.startsWith('=');
function groupFormulas(model: Book, sheet: string, si: string): number {
    let n = 0;
    for (const row of model.sheets.get(sheet)?.cells.values() ?? []) {
        for (const cell of row.values()) {
            const c = cell.c as { f?: unknown; si?: unknown } | undefined;
            if (c?.si === si && formulaText(c.f)) n++;
        }
    }
    return n;
}
/**
 * 04 LIM-AD75's shape: a member (no formula of its own) of a group that held two formula cells or more before the step and
 * fewer after it (Univer 1.6.3 does not compute the members again; REQ-AD228 has the adapter tell the engine on the paths
 * it names).
 */
function lim75(before: Book, after: Book, key: string): boolean {
    const m = /^(.+)!(\d+),(\d+)$/.exec(key);
    if (!m) return false;
    const cell = after.sheets.get(m[1]!)?.cells.get(Number(m[2]))?.get(Number(m[3]))?.c as { f?: unknown; si?: unknown } | undefined;
    if (!cell || typeof cell.si !== 'string' || formulaText(cell.f)) return false;
    const was = groupFormulas(before, m[1]!, cell.si);
    return was >= 2 && groupFormulas(after, m[1]!, cell.si) < was;
}

/** The differences the brief's rule does not count, by run: a bare Univer given the same command shows the same, in 04 LIM-AD75's shape. */
const setAside: string[] = [];

/**
 * Every side at rest against the stable result of the model; true when a difference was set aside (the brief's rule):
 * the run ends there, its clients no longer what the steps after would judge.
 */
async function agree(w: World, sides: Side[], label: () => string, lone?: { before: Book; steps: Array<Exclude<Step, { k: 'remote' }>> }): Promise<boolean> {
    holds(await engineSettled(sides.map((s) => s.h)), 'INV-C1', () => `the engines did not come to rest: ${label()}`);
    for (const [i, s] of sides.entries()) {
        const ops = s.ed.flush();
        holds(ops.length === 0, 'REQ-AD64', () => `${'XY'[i]} sent ${JSON.stringify(ops).slice(0, 400)} at rest (a result is no edit): ${label()}`);
    }
    holds(digestBook(sides[0]!.ed.model) === digestBook(sides[1]!.ed.model), 'REQ-AD111', () => `the models differ: ${label()}`);
    for (const [i, s] of sides.entries()) {
        holds(replicated(readBook(s.h)) === replicated(s.ed.model), 'REQ-AD81 REQ-AD94 REQ-AD89', () => `${'XY'[i]}'s Univer does not hold its model: ${label()}`);
    }
    const model = sides[0]!.ed.model;
    const { h: o } = await stableFresh(cloneBook(model));
    w.univers.push(o);
    const want = shownState(o);
    let bare: Map<string, string> | undefined;
    let aside = false;
    for (const [i, s] of sides.entries()) {
        const got = shownState(s.h);
        const keys = [...new Set([...want.keys(), ...got.keys()])].filter((k) => (want.get(k) ?? '') !== (got.get(k) ?? ''));
        const counted: string[] = [];
        for (const k of keys) {
            if (lone && lim75(lone.before, model, k)) {
                if (!bare) {
                    // a bare Univer given the same: made from the model before the step, the step's command, at rest
                    const h = w.univer(cloneBook(lone.before), { formula: true });
                    await engineSettled([h]);
                    for (const st of lone.steps) {
                        await act({ h, ed: { model: lone.before } } as unknown as Side, st);
                        await engineSettled([h]);
                    }
                    bare = shownState(h);
                }
                if ((bare.get(k) ?? '') === (got.get(k) ?? '')) {
                    aside = true;
                    setAside.push(`${'XY'[i]} ${k}: ${got.get(k) ?? '(nothing)'} where the stable result is ${want.get(k) ?? '(nothing)'}, a bare Univer the same (LIM-AD75's shape) after ${JSON.stringify(lone.steps)}`);
                    continue;
                }
            }
            counted.push(k);
        }
        holds(counted.length === 0, 'REQ-AD96 REQ-AD124 REQ-AD111', () => `${'XY'[i]} against the stable result of the model: ${counted.slice(0, 4).map((k) => `${k}: ${got.get(k) ?? '(nothing)'} vs ${want.get(k) ?? '(nothing)'}`).join(' | ')}: ${label()}`);
    }
    return aside;
}

/** A write of a value (`v` or `p`, no `f`, `si`) into a member, a cell of a group with no formula of its own: [row, column, value]. */
function valueIntoMember(model: Book, st: Extract<Step, { k: 'write' }>): [number, number, unknown] | undefined {
    const [r, c] = TARGETS[st.at]!;
    const what = CONTENTS[st.what] as Record<string, unknown>;
    if (!('v' in what || 'p' in what) || 'f' in what || 'si' in what) return undefined;
    const cell = model.sheets.get('s1')?.cells.get(r)?.get(c)?.c as { f?: unknown; si?: unknown } | undefined;
    return typeof cell?.si === 'string' && cell.si !== '' && cell.f === undefined ? [r, c, what.v] : undefined;
}

/** `ops` applied by `s`: operations the server admits apply (REQ-AD81, REQ-AD94: Univer holds the model after the write). */
function applied(s: Side, ops: Op[], what: string, label: () => string): void {
    let thrown = '';
    try {
        s.ed.apply(ops);
    } catch (e) {
        thrown = `${(e as { code?: string }).code ?? ''} ${e instanceof Error ? e.message : String(e)} ${JSON.stringify((e as { detail?: unknown }).detail ?? null)}`.slice(0, 500);
    }
    holds(thrown === '', 'REQ-AD81 REQ-AD94 REQ-AD111', () => `${what} failed: ${thrown}: ${JSON.stringify(ops).slice(0, 500)}: ${label()}`);
}

async function flow(x: { doc: Doc; steps: Step[] }): Promise<void> {
    const w = new World();
    try {
        const doc = docOf(x.doc);
        const sides = [joiner(w, doc), joiner(w, doc)];
        holds(await engineSettled(sides.map((s) => s.h)), 'INV-C1', () => 'the loads did not come to rest');
        let pending = false;
        let before = cloneBook(sides[0]!.ed.model);
        let since: Array<Exclude<Step, { k: 'remote' }>> = [];
        let remote = false;
        for (const [i, st] of x.steps.entries()) {
            const label = () => `${show(x, 2000)} at step ${i}`;
            if (st.k === 'remote') {
                const model = sides[0]!.ed.model;
                const ops = remoteOps(model, st.what, st.arg);
                // a third client's operations are made on the model at hand: none the server would refuse (02 precheck)
                if (ops.length === 0 || precheckOps(model, ops) !== null) continue;
                for (const [j, s] of sides.entries()) applied(s, ops, `${'XY'[j]} applying a third client's operations`, label);
                remote = true;
            } else {
                const me = sides[st.by]!;
                const other = sides[1 - st.by]!;
                const into = st.k === 'write' ? valueIntoMember(me.ed.model, st) : undefined;
                const given = await act(me, st);
                since.push(st);
                if (!st.hurry) await engineSettled([me.h]);
                const ops = me.ed.flush();
                if (into && given) {
                    // the user's edit: a value took the member's place, and it is what the model holds (REQ-AD89)
                    const [r, c, v] = into;
                    const now = me.ed.model.sheets.get('s1')?.cells.get(r)?.get(c)?.c as { v?: unknown; f?: unknown; si?: unknown } | undefined;
                    holds(now !== undefined && String(now.v) === String(v) && now.si === undefined && now.f === undefined, 'REQ-AD89', () => `${'XY'[st.by]} wrote ${JSON.stringify(v)} into the member ${r},${c}; the model holds ${JSON.stringify(now ?? null)}: ${label()}`);
                }
                applied(other, ops, `${'XY'[1 - st.by]} applying ${'XY'[st.by]}'s operations`, label);
                if (st.hurry && i < x.steps.length - 1) {
                    pending = true;
                    continue;
                }
            }
            const lone = !remote ? { before, steps: since } : undefined;
            pending = false;
            if (await agree(w, sides, label, lone)) {
                return;
            }
            before = cloneBook(sides[0]!.ed.model);
            since = [];
            remote = false;
        }
        if (pending) await agree(w, sides, () => `${show(x, 2000)} at the end`, !remote ? { before, steps: since } : undefined);
    } finally {
        w.dispose();
    }
}


// ---------------------------------------------------------------------------------------------------------------------
// FE4: apply meets the engine's transient blank
// ---------------------------------------------------------------------------------------------------------------------

/** What a cell object holds before the engine sets its blank on it: something that is no value (REQ-AD80). */
const HOLDS: readonly Record<string, unknown>[] = [{ s: { bl: 1 } }, { s: { it: 1, cl: { rgb: '#ff0000' } } }, { custom: { k: 2 } }, { s: { bl: 1 }, custom: { k: 1 } }];
/** A value really there (not the engine's blank): the read-back of a write that leaves it fails (REQ-AD80). */
const REAL: readonly Record<string, unknown>[] = [{ v: '', t: 1 }, { v: 'x' }, { v: '', t: 2 }, { v: 0, t: 2 }];

/** A value the model holds at the cell before a local clear the capture has not taken yet (the property's seed 80314, REQ-AD80). */
const WAS: readonly Record<string, unknown>[] = [{ v: 5, t: 2 }, { v: 'x', t: 1 }, { v: '', t: 1 }, { v: 0, t: 2 }];
/** The clears a host's mutation makes of a value (the keys it names set to null). */
const CLEARS: readonly Record<string, unknown>[] = [{ v: null }, { v: null, t: null }, { v: null, p: null, f: null, si: null }];

interface BlankCase { r: number; c: number; held: number; ops: number[]; around: number; real: number | null; was: number | null; clear: number }

const BLANK_CASE: fc.Arbitrary<BlankCase> = fc.record({
    r: fc.integer({ min: 1, max: 6 }),
    c: fc.integer({ min: 0, max: 3 }),
    held: fc.nat(HOLDS.length - 1),
    ops: fc.uniqueArray(fc.nat(6), { minLength: 1, maxLength: 3 }),
    around: fc.nat(3),
    real: fc.option(fc.nat(REAL.length - 1), { nil: null, freq: 3 }),
    was: fc.option(fc.nat(WAS.length - 1), { nil: null, freq: 2 }),
    clear: fc.nat(CLEARS.length - 1),
});

/** The remote writes of a case: each touches the blanked cell without writing its content, or writes beside it. */
function blankWrites(x: BlankCase): Op[] {
    const { r, c } = x;
    const out: Op[] = [];
    for (const k of x.ops) {
        const cells: Record<number, Record<number, unknown>> = {};
        const put = (rr: number, cc: number, v: unknown) => ((cells[rr] ??= {})[cc] = v);
        if (k === 0) put(r, c, { s: { bl: 1, it: 1 } });
        else if (k === 1) put(r, c, { s: null });
        else if (k === 2) put(r, c, { x: { k: 1 } });
        else if (k === 3) {
            put(r, c, { s: { it: 1 } });
            put(r, c + 1, { c: { v: 1 + x.around, t: 2 } });
        } else if (k === 4) for (const [dr, dc] of [[0, 0], [0, 1], [1, 0], [1, 1]] as const) put(r + dr - (x.around & 1), c + dc, { s: { bl: 1 } });
        else if (k === 5) put(r + 1, c, { c: { v: 'n', t: 1 } });
        // a text decoration in the model's form (02 REQ-M35: `ul` with `cl`, `ol`, `st` under one entry)
        else put(r, c, { s: { $tx: { ul: { s: 1 } } }, x: { k: x.around } });
        out.push({ t: 'cells.set', sheet: 's1', cells } as unknown as Op);
    }
    return out;
}

function blankData(x: BlankCase): Record<string, unknown> {
    const cellData: Record<number, Record<number, unknown>> = { 0: { 0: { v: 1, t: 2 } } };
    (cellData[x.r] ??= {})[x.c] = { ...structuredClone(HOLDS[x.held]), ...(x.real === null && x.was !== null ? WAS[x.was] : {}) };
    if (x.around === 2) (cellData[x.r] ??= {})[x.c + 1] = { v: 5, t: 2 };
    return { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {}, sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData } } };
}

function blank(x: BlankCase): void {
    const w = new World();
    try {
        const h = w.univerOf(blankData(x));
        const ed = w.editor(h);
        const pending = x.real === null && x.was !== null;
        // a local clear of the value the model holds, which the capture has not taken when the engine sets its blank
        if (pending) h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's1', cellValue: { [x.r]: { [x.c]: CLEARS[x.clear] } } });
        const cell = h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellMatrix().getValue(x.r, x.c) as Record<string, unknown>;
        holds(!!cell, 'generator', () => `no cell object at ${x.r},${x.c}`);
        const ops = blankWrites(x);
        const where = () => show({ ...x, opsText: JSON.stringify(ops).slice(0, 600) });
        if (x.real !== null) {
            // a value really there: what Univer holds is no longer the model, and the read-back says so
            Object.assign(cell, REAL[x.real]);
            const touches = ops.some((o) => JSON.stringify((o as unknown as { cells: Record<number, Record<number, unknown>> }).cells[x.r]?.[x.c] ?? null) !== 'null');
            if (!touches) return;
            let thrown = '';
            try {
                ed.apply(ops);
            } catch (e) {
                thrown = `${(e as { code?: string }).code ?? ''} ${(e as Error).message}`;
            }
            holds(/apply-mismatch/.test(thrown), 'REQ-AD80', () => `a real value ${JSON.stringify(REAL[x.real!])} was taken for the engine's blank (no mismatch: ${thrown || 'applied'}): ${where()}`);
            return;
        }
        // the engine's first step by hand (its blank on the cell object), the second after the remote writes
        cell.v = '';
        const copy = { ...cell };
        if (pending) {
            // the user's clear goes out as a clear: the engine's blank is no content of the user's (REQ-AD80)
            const sent = ed.flush();
            const at = sent.map((o) => (o as unknown as { cells?: Record<number, Record<number, { c?: unknown }>> }).cells?.[x.r]?.[x.c]).filter((p) => p !== undefined);
            holds(at.length > 0 && at.every((p) => p!.c === null), 'REQ-AD80 REQ-AD202', () => `the clear of ${JSON.stringify(WAS[x.was!])} went out as ${JSON.stringify(sent).slice(0, 300)}: ${where()}`);
        }
        let thrown = '';
        try {
            ed.apply(ops);
        } catch (e) {
            thrown = `${(e as { code?: string }).code ?? ''} ${(e as Error).message}`;
        }
        holds(thrown === '', 'REQ-AD80', () => `the remote writes over the engine's blank failed: ${thrown}: ${where()}`);
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: h.unitId, subUnitId: 's1', cellValue: { [x.r]: { [x.c]: copy } } }, { onlyLocal: true, applyFormulaCalculationResult: true });
        const out = ed.flush();
        holds(out.length === 0, 'REQ-AD80 REQ-AD64', () => `the engine's blank went out as an edit: ${JSON.stringify(out).slice(0, 400)}: ${where()}`);
        holds(replicated(readBook(h)) === replicated(ed.model), 'REQ-AD80', () => `Univer does not hold the model after the result: ${where()}`);
    } finally {
        w.dispose();
    }
}


describe('adform formula-echo: no result is an edit, every client shows the stable result of its model', () => {
    afterAll(() => {
        if (setAside.length) console.log(`FE3 set aside (the brief's rule, 04 LIM-AD75's shape, a bare Univer the same; the runs ended there): ${setAside.length}\n  ${setAside.slice(0, 6).join('\n  ')}`);
    });

    // The cheap properties first; once one has failed, the ones after it are skipped (a run that never comes to rest
    // would otherwise keep the file going for minutes after the failure that decides it)
    let failed = '';
    const guarded = (name: string, body: () => unknown) => async (ctx: { skip: (note?: string) => void }) => {
        if (failed) ctx.skip(`${failed} failed before`);
        try {
            await body();
        } catch (e) {
            failed = name;
            throw e;
        }
    };

    it('FE2: the stable result\'s procedure driven by hand: nothing put back inside a run, interruptions put back what they took, runs start from no state, end at the rules, and are due exactly as the rules say', guarded('FE2', () => {
        check(SEED + 1, FE2_RUNS, fc.property(HAND_CASE, handRun));
    }), 600_000);

    it('FE4: remote writes over the engine\'s transient blank apply, send nothing and leave Univer the model; a real value is never taken for the blank', guarded('FE4', () => {
        check(SEED + 3, FE4_RUNS, fc.property(BLANK_CASE, blank));
    }), 600_000);

    it('FE3: two editors of a formula workbook, every step compared at rest: nothing sent, equal models, each Univer its model and the stable result of it', guarded('FE3', async () => {
        await checkAsync(SEED + 2, FE3_RUNS, fc.asyncProperty(fc.limitShrink(PAIR_CASE, 20), flow));
    }), 900_000);

    it('FE1: simulated sessions of one to three failure models mixed; every client equals the fresh Univer of its model at its stable result and every other client', guarded('FE1', async () => {
        const ids = 'REQ-AD96 REQ-AD124 REQ-AD111 REQ-AD64 REQ-AD122';
        const run = fc.record({
            seed: fc.integer({ min: 1, max: 0x3fff_ffff }),
            models: fc.shuffledSubarray([...ALL], { minLength: 1, maxLength: 3 }),
            clients: fc.integer({ min: 2, max: 3 }),
            steps: fc.integer({ min: 40, max: 160 }),
            syncFlush: fc.boolean(),
        });
        await checkAsync(SEED, FE1_RUNS, fc.asyncProperty(fc.limitShrink(run, SHRINKS), async (x) => {
            const [o] = await runModel(x.models.join('+'), x.models, x.seed, new Map(), { runs: 1, steps: x.steps, clients: x.clients, syncFlush: x.syncFlush });
            holds(o!.failed.length === 0, ids, () => `${show(x)}: ${o!.failed.slice(0, 4).join(' | ').slice(0, 1500)}`);
        }));
    }), 900_000);
});
