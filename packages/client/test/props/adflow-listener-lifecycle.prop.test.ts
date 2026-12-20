/**
 * Batch "adapters-flow", family listener-lifecycle: properties of the editor's listeners, subscribers and end.
 *
 *   LO1  host listeners that take themselves away while Univer calls them (one-shots in either list, pairs that skip both
 *        of capture's before- or report listeners, a report cut by a throw, a mutation cancelled after capture heard it),
 *        at generated places of a generated run of edits, structure mutations, shared-formula writes and a mutation with
 *        no rule: every edit reaches the model and the peer exactly once, handed over at once when a report listener of
 *        capture's heard it; a missed one that cannot be marked fails capture with its reason (REQ-AD150, REQ-AD151,
 *        REQ-AD161, REQ-AD172).
 *   LO2  the reports of the engine's starts or ends skipped for a while: no false verdict, at rest on the stable result
 *        (REQ-AD151, REQ-AD145).
 *   LE1  the editor ended between edits (its dispose, its workbook disposed, made again, its Univer disposed) with edits,
 *        a mutation in flight or a repair to write: the end hands over what a flush of a twin hands over, writes nothing
 *        after, is thrown by every call, is settled, tells the subscribers, gives the runtime's place up and lets go of
 *        Univer's listeners a microtask later (REQ-AD139, REQ-AD152, REQ-AD138).
 *   LE2  the end met in the middle of a call (`adflow-ends.ts`, REQ-AD186, REQ-AD139).
 *   LE3  a unit of another type with the workbook's id stops the editor (REQ-AD131, REQ-AD139).
 *   LE4  a procedure without an editor whose workbook is gone does nothing at its rest (REQ-AD147, REQ-AD139).
 *   LP1  subscriptions of `onDirty` (the same function twice too), uses and loads in any order on a checked runtime: the
 *        editor holds the runtime's place exactly as REQ-AD141 gives, is stopped exactly while parked, a run is due when a
 *        subscriber takes the place back, and a stopped editor subscribed again comes to rest (REQ-AD141, REQ-AD147,
 *        REQ-AD165, REQ-AD138).
 *   LC1  host callbacks that throw (subscribers of `onDirty` among others, the `onRefused` option, `onUnknown`, `onStuck`):
 *        the edit is handed over once, the other callbacks are called, capture does not fail, each throw reaches
 *        `onCallbackError` a microtask later and never as an uncaught error (REQ-AD14).
 *
 * Deviations (declared in the batch record): LE1 reads Univer's private listener arrays to see capture's listeners go;
 * LE1 and LP1 read `holdsRuntime` of the runtime module and the procedure's `stopped` through the editor's `capture`;
 * LE4 and LC1 listen to the process's `uncaughtException` for the run; LO2 and LC1 use the engine's trigger through
 * `hostThrows`' private lists (`adflow-world.ts`).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../../testkit/src/headless';
import type { AdapterError, UniverEditorOptions } from '../../src/index';
import type { StableHost } from '../../src/univer/stable';
import { applyOp, cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { BaseDataModel, CommandType, UniverInstanceType } from '@univerjs/core';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show, Violation } from '../../../testkit/src/props/harness';
import { readBook, UniverEditor } from '../../src/index';
import { CALCULATION_NOTIFICATION, CALCULATION_START, TRIGGER_CALCULATION } from '../../src/univer/engine';
import { holdsRuntime } from '../../src/univer/runtime';
import { Stable } from '../../src/univer/stable';
import { replicated, sheet, withWorld, World } from './adcap-world';
import { endInCall } from './adflow-ends';
import { at, compareSides, hostThrows, placeholder, range, restWithin, task, turnsFor, waitFor } from './adflow-world';

const SEED = propsSeed(0xad_f1_11);
const RULELESS = 'sheet.mutation.set-tab-color-unknown';

/** Tab1 (s1) 14 x 8: A3:A8 1..6, F1 `=A3+1`, a shared formula G1 `=H1+1` with its member G2, H1:H2 1, 2; Tab2 (s2) 6 x 4. */
function loBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 2; r < 8; r++) d[r] = { 0: { v: r - 1, t: 2 } };
    d[0] = { 5: { f: '=A3+1' }, 6: { f: '=H1+1', si: 'g1' }, 7: { v: 1, t: 2 } };
    d[1] = { 6: { si: 'g1' }, 7: { v: 2, t: 2 } };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 14, columnCount: 8, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 6, columnCount: 4, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
    b.order.push('s1', 's2');
    return b;
}

/** A client on a Univer with the formula engine; `checked`: its Univer meets the runtime's check (REQ-AD138). */
function client(w: World, book: Book, opts: UniverEditorOptions = {}, before?: (h: Headless) => void, checked = false): { h: Headless; ed: UniverEditor } {
    const h = w.univer(placeholder(), { formula: true, checkRuntime: checked });
    before?.(h);
    const ed = checked ? checkedEditor(w, h, { undo: 'any', ...opts }) : w.editor(h, { undo: 'any', ...opts });
    ed.load(cloneBook(book));
    return { h, ed };
}

/**
 * An editor on a Univer that meets the runtime's check. Every run disposes what it made, every editor included: the place
 * still held when a run begins is held by an editor that ended without giving it up (REQ-AD139, REQ-AD138).
 */
function checkedEditor(w: World, h: Headless, opts: UniverEditorOptions): UniverEditor {
    try {
        return w.editor(h, opts);
    } catch (e) {
        if ((e as AdapterError).code === 'shared-runtime') throw new Violation('REQ-AD139, REQ-AD138', `an editor of a run before, ended and disposed, still holds the runtime's place: ${show(String((e as Error).message), 200)}`);
        throw e;
    }
}

type Listener = (info: { id: string; params?: any }) => void;
/** A host listener that goes away on its first call for which `when` holds, in one of Univer's lists. */
function oneShot(h: Headless, list: 'before' | 'collab', when: (info: { id: string; params?: any }) => boolean): { fired: number } {
    const st = { fired: 0 };
    const cb: Listener = (info) => {
        if (st.fired || !when(info)) return;
        st.fired++;
        d.dispose();
    };
    const d = list === 'before' ? h.commands.beforeCommandExecuted(cb) : h.commands.onMutationExecutedForCollab(cb);
    return st;
}
/** Two host listeners, the second taking both away on its first call for which `when` holds: Univer skips the two after them. */
function twoGone(h: Headless, list: 'before' | 'collab', when: (info: { id: string; params?: any }) => boolean): { fired: number } {
    const st = { fired: 0 };
    const on = (cb: Listener) => (list === 'before' ? h.commands.beforeCommandExecuted(cb) : h.commands.onMutationExecutedForCollab(cb));
    const first = on(() => undefined);
    const second = on((info) => {
        if (st.fired || !when(info)) return;
        st.fired++;
        first.dispose();
        second.dispose();
    });
    return st;
}

// LO1 ------------------------------------------------------------------------------------------------------------

type OKind = 'cell' | 'member' | 'move' | 'insert' | 'ruleless';
type Arr = 'none' | 'oneShot before' | 'oneShot collab' | 'oneShot both' | 'twoGone before' | 'twoGone before, oneShot collab' | 'twoGone collab' | 'report cut' | 'cancelled after capture';
interface OStep { kind: OKind; arr: Arr; r: number; c: number; turn: boolean; flush: boolean }
const MUT: Record<OKind, string> = { cell: 'sheet.mutation.set-range-values', member: 'sheet.mutation.set-range-values', move: 'sheet.mutation.move-rows', insert: 'sheet.mutation.insert-row', ruleless: RULELESS };
/** Capture hears no report of these at once (its report listeners skipped, the report cut, the mutation cancelled). */
const LATE: ReadonlySet<Arr> = new Set<Arr>(['twoGone collab', 'report cut', 'cancelled after capture']);
/** Both before-listeners of capture's skipped: a mutation that cannot be marked from its parameters fails capture (REQ-AD150). */
const MISSED: ReadonlySet<Arr> = new Set<Arr>(['twoGone before', 'twoGone before, oneShot collab']);
const RISK: Partial<Record<OKind, RegExp>> = { ruleless: /capture has no rule for it/, member: /shared formula/ };

/** Each cell step writes a column of its own (row moves and inserts keep columns), the member of the shared formula once. */
function distinct(steps: OStep[]): OStep[] {
    let member = false;
    return steps.map((s, i) => {
        const kind = s.kind === 'member' && member ? 'cell' : s.kind;
        if (kind === 'member') member = true;
        return { ...s, kind, c: i % 6 };
    });
}
const oStep: fc.Arbitrary<OStep> = fc.record({
    kind: fc.constantFrom<OKind>('cell', 'cell', 'member', 'move', 'insert', 'ruleless'),
    arr: fc.constantFrom<Arr>('none', 'oneShot before', 'oneShot collab', 'oneShot both', 'twoGone before', 'twoGone before, oneShot collab', 'twoGone collab', 'report cut', 'cancelled after capture'),
    r: fc.integer({ min: 2, max: 9 }),
    c: fc.integer({ min: 0, max: 5 }),
    turn: fc.boolean(),
    flush: fc.boolean(),
}).map((s) => (s.kind === 'ruleless' && LATE.has(s.arr) ? { ...s, arr: 'none' as const } : s));

describe('adflow listener-lifecycle LO1: capture depends on no one of its listeners [REQ-AD150, REQ-AD151, REQ-AD161, REQ-AD172]', () => {
    it('LO1: host listeners going away at generated places of a generated run: every edit in the model and at the peer once', async () => {
        await checkAsync(SEED + 1, 30, fc.asyncProperty(fc.array(oStep, { minLength: 2, maxLength: 6 }).map(distinct), async (steps) =>
            withWorld(async (w) => {
                const cur = { i: -1 };
                // the step's own mutation: for a typed value the one that writes the token (a command may execute others first)
                const match = (i: number) => (info: { id: string; params?: any }) => {
                    const s = steps[i]!;
                    if (cur.i !== i || info.id !== MUT[s.kind]) return false;
                    if (s.kind !== 'cell' && s.kind !== 'member') return true;
                    const [r, c] = s.kind === 'cell' ? [s.r, s.c] : [1, 6];
                    return info.params?.cellValue?.[r]?.[c]?.v === `t${i}`;
                };
                const shots: Array<Array<{ fired: number }>> = steps.map(() => []);
                const cuts: Array<{ armed: boolean }> = steps.map(() => ({ armed: false }));
                const A = client(w, loBook(), {}, (h) => {
                    const reg = h.commands.registerCommand({ id: RULELESS, type: CommandType.MUTATION, handler: () => true } as never);
                    w.later(() => reg.dispose());
                    // the later steps' first: each step's listeners are the last before capture's when its turn comes
                    for (let i = steps.length - 1; i >= 0; i--) {
                        const s = steps[i]!;
                        const m = match(i);
                        const add = (x: { fired: number }) => void shots[i]!.push(x);
                        if (s.arr === 'oneShot before' || s.arr === 'oneShot both' || s.arr === 'report cut') add(oneShot(h, 'before', m));
                        if (s.arr === 'oneShot collab' || s.arr === 'oneShot both' || s.arr === 'twoGone before, oneShot collab') add(oneShot(h, 'collab', m));
                        if (s.arr === 'twoGone before' || s.arr === 'twoGone before, oneShot collab') add(twoGone(h, 'before', m));
                        if (s.arr === 'twoGone collab') add(twoGone(h, 'collab', m));
                        if (s.arr === 'report cut') {
                            const cut = cuts[i]!;
                            cut.armed = true;
                            const sub = h.commands.onCommandExecuted((info) => {
                                if (!cut.armed || !m(info)) return;
                                cut.armed = false;
                                throw new Error('a broken host listener');
                            });
                            w.later(() => sub.dispose());
                        }
                    }
                });
                const B = client(w, loBook());
                const regB = B.h.commands.registerCommand({ id: RULELESS, type: CommandType.MUTATION, handler: () => true } as never);
                w.later(() => regB.dispose());
                holds(await restWithin([A.h, B.h]), 'REQ-AD116', () => 'setup: no rest');
                A.ed.flush();
                // after the editor: a host's before-listener that cancels the mutation capture heard
                const cancelled = steps.map((s) => ({ armed: s.arr === 'cancelled after capture' }));
                const cancel = A.h.commands.beforeCommandExecuted((info) => {
                    const i = cur.i;
                    if (i < 0 || !cancelled[i]?.armed || !match(i)(info)) return;
                    cancelled[i]!.armed = false;
                    throw new Error('a host listener after capture\'s cancelled it');
                });
                w.later(() => cancel.dispose());
                const model0 = cloneBook(A.ed.model);
                const all: Op[] = [];
                let lateOpen = false;
                const flushA = (label: string, final = false): Op[] => {
                    let ops: Op[];
                    try {
                        ops = A.ed.flush(final);
                    } catch (e) {
                        throw new Violation('REQ-AD150, REQ-AD151', `${label}: capture failed where nothing called for it: ${show(String((e as Error).message), 300)} (steps ${show(steps)})`);
                    }
                    if (ops.length) B.ed.apply(ops);
                    all.push(...ops);
                    return ops;
                };
                const token = (i: number) => `t${i}`;
                const present: boolean[] = steps.map((s) => s.kind === 'ruleless' && s.arr !== 'cancelled after capture');
                for (const [i, s] of steps.entries()) {
                    cur.i = i;
                    const u = A.h.unitId;
                    // a value is typed (Univer's command, whose mutation the arrangements meet inside it); the others are mutations
                    const params: Record<string, unknown> = s.kind === 'cell'
                        ? { range: at(s.r, s.c), value: { v: token(i), t: 1 } }
                        : s.kind === 'member'
                            ? { range: at(1, 6), value: { v: token(i), t: 1 } }
                            : s.kind === 'move'
                                ? { sourceRange: range(s.r + 1, s.r + 1, 0, 7), targetRange: range(s.r + 3, s.r + 3, 0, 7) }
                                : s.kind === 'insert'
                                    ? { range: range(s.r + 1, s.r + 1, 0, 7) }
                                    : { x: token(i) };
                    try {
                        A.h.commands.syncExecuteCommand(s.kind === 'cell' || s.kind === 'member' ? SetRangeValuesCommand.id : MUT[s.kind], { unitId: u, subUnitId: 's1', ...params });
                    } catch (e) {
                        if (s.arr !== 'report cut' && s.arr !== 'cancelled after capture') throw e;
                    }
                    cur.i = -1;
                    // what Univer holds of the write right after it (a host listener's throw may leave Univer without it, as on a
                    // bare Univer with the same listener: the edit to hand over is what Univer shows)
                    if (s.kind === 'cell' || s.kind === 'member') {
                        const [r, c] = s.kind === 'cell' ? [s.r, s.c] : [1, 6];
                        present[i] = (sheet(A.h, 's1')?.getCellMatrix().getValue(r, c) as { v?: unknown } | undefined)?.v === token(i);
                    }
                    for (const x of shots[i]!) if (x.fired !== 1) throw new Error(`setup: the arrangement ${s.arr} of step ${i} did not fire`);
                    if (s.arr === 'cancelled after capture' && cancelled[i]!.armed) throw new Error(`setup: step ${i} was not cancelled`);
                    const expectFailure = !!RISK[s.kind] && MISSED.has(s.arr);
                    if (expectFailure) {
                        await task();
                        let error: unknown;
                        try {
                            A.ed.flush();
                        } catch (e) {
                            error = e;
                        }
                        const code = (error as AdapterError | undefined)?.code;
                        holds(code === 'capture-failed' && RISK[s.kind]!.test(String((error as Error).message)), 'REQ-AD150, REQ-AD161', () => `step ${i} (${s.kind}, ${s.arr}): both of capture's before-listeners missed a mutation that cannot be marked from its parameters: ${error ? `${code}: ${show(String((error as Error).message), 200)}` : 'no failure'}`);
                        return;
                    }
                    if (LATE.has(s.arr)) lateOpen = true;
                    if (s.flush) {
                        const ops = flushA(`step ${i} (${s.kind}, ${s.arr})`);
                        if (!lateOpen && !LATE.has(s.arr)) {
                            const text = JSON.stringify(ops);
                            const handed = s.kind === 'move' ? ops.some((o) => o.t === 'rows.move') : s.kind === 'insert' ? ops.some((o) => o.t === 'rows.insert') : text.includes(`"${token(i)}"`);
                            holds(handed, 'REQ-AD150, REQ-AD151', () => `step ${i} (${s.kind}, ${s.arr}): a report listener of capture's heard it, but the flush right after does not hand it over (${show(ops, 300)}; steps ${show(steps)})`);
                        }
                    }
                    if (s.turn) {
                        await task();
                        lateOpen = false;
                    }
                }
                await task();
                await task();
                flushA('the final flush', true);
                const r = (() => {
                    const b = cloneBook(model0);
                    for (const op of all) applyOp(b, op);
                    return b;
                })();
                const shown = replicated(readBook(A.h));
                holds(replicated(r) === shown, 'REQ-AD150, REQ-AD151, REQ-AD73', () => `what was handed over does not replay to what Univer holds (steps ${show(steps)}; ops ${show(all, 600)})`);
                holds(replicated(A.ed.model) === replicated(readBook(A.h)), 'REQ-AD150', () => `the model is not what Univer holds (steps ${show(steps)})`);
                holds(B.ed.digest() === A.ed.digest(), 'REQ-AD150', () => `the peer differs (steps ${show(steps)})`);
                const text = JSON.stringify(all);
                for (const [i, s] of steps.entries()) {
                    if (s.kind === 'move' || s.kind === 'insert') continue;
                    const n = text.split(`"${token(i)}"`).length - 1;
                    const want = present[i] ? 1 : 0;
                    // a structure mutation after it whose report came late has its sheet compared whole (`escalate`): what that
                    // hands over may state the cell again, at its new place (no second edit; the replay above holds it)
                    const restated = steps.some((x, j) => j > i && (x.kind === 'move' || x.kind === 'insert') && LATE.has(x.arr));
                    holds(restated ? n >= want : n === want, 'REQ-AD172, REQ-AD150', () => `step ${i} (${s.kind}, ${s.arr}): handed over ${n} times, ${restated ? 'at least ' : ''}${want} wanted (steps ${show(steps)})`);
                }
            })));
    }, 240_000);
});

// LO2 ------------------------------------------------------------------------------------------------------------

describe('adflow listener-lifecycle LO2: the reports of the engine\'s starts or ends skipped for a while [REQ-AD151, REQ-AD145, REQ-AD209]', () => {
    it('LO2: starts or ends unreported to capture, `later` at once or 100 ms: no verdict, settled, the stable result', async () => {
        // every report kind with every `later`, each with generated writes (four runs of drawn constants had missed some)
        let k = 0;
        for (const which of [CALCULATION_START, CALCULATION_NOTIFICATION]) for (const later of ['default', '100 ms'] as const) await checkAsync(SEED + 2 + 1000 * k++, 2, fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 900 }), { minLength: 1, maxLength: 3 }), async (values) =>
            withWorld(async (w) => {
                const stuck: unknown[] = [];
                const timers: Array<ReturnType<typeof setInterval>> = [];
                w.later(() => timers.forEach((t) => clearInterval(t)));
                const opts: UniverEditorOptions = { stuck: 300, onStuck: (e) => void stuck.push(e), ...(later === '100 ms' ? { later: (fn: () => void) => void setTimeout(fn, 100) } : {}) };
                const A = client(w, loBook(), opts, (h) => {
                    let n = 0;
                    const again = (): void => {
                        if (n++ > 8) return;
                        const st = twoGone(h, 'collab', (i) => i.id === which && (which === CALCULATION_START || typeof i.params?.functionsExecutedState === 'number'));
                        const t = setInterval(() => {
                            if (st.fired) {
                                clearInterval(t);
                                again();
                            }
                        }, 1);
                        timers.push(t);
                    };
                    again();
                });
                w.later(A.ed.onDirty(() => undefined));
                holds(await restWithin([A.h]), 'REQ-AD116', () => 'setup: no rest');
                for (const v of values) {
                    A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(2, 0), value: { v, t: 2 } });
                    A.ed.flush();
                }
                holds(await restWithin([A.h]), 'REQ-AD116', () => 'no rest');
                await turnsFor(800);
                holds(stuck.length === 0, 'REQ-AD145, REQ-AD151', () => `${which} unreported: a false verdict`);
                holds(A.ed.settled, 'REQ-AD116, REQ-AD151', () => `${which} unreported: not settled`);
                const d = await compareSides(w, [{ ...A, name: 'A' }], 'REQ-AD124, REQ-AD151');
                holds(d.length === 0, 'REQ-AD124, REQ-AD151', () => `${which} unreported (later ${later}): ${d.join(' | ')}`);
            })));
    }, 120_000);
});

// LE1 ------------------------------------------------------------------------------------------------------------

type Scene = (h: Headless) => void;
const mutate = (h: Headless, id: string, params: Record<string, unknown>) => h.commands.syncExecuteCommand(id, { unitId: h.unitId, ...params });
const renames = (i: { id: string; params?: any }) => i.id === 'sheet.mutation.set-worksheet-name' && i.params?.subUnitId === 's2' && (i.params.name === '' || i.params.name === 'tab1');
const SCENES: Array<[string, Scene, ((h: Headless) => void)?]> = [
    ['none', () => undefined],
    ['a row count shrunk under a value', (h) => void mutate(h, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 8 })],
    ['two merges that overlap', (h) => void mutate(h, 'sheet.mutation.add-worksheet-merge', { subUnitId: 's1', ranges: [range(6, 7, 0, 1), range(7, 8, 1, 2)] })],
    ['every sheet hidden', (h) => {
        mutate(h, 'sheet.mutation.set-worksheet-hidden', { subUnitId: 's2', hidden: 1 });
        try {
            mutate(h, 'sheet.mutation.set-worksheet-hidden', { subUnitId: 's1', hidden: 1 });
        } catch {
            /* Univer's own controller throws after the last sheet is hidden (R2A-3) */
        }
    }],
    ['a name the model does not read, the rename\'s report cut', (h) => {
        mutate(h, 'sheet.mutation.set-worksheet-name', { subUnitId: 's1', name: 'Sheet' });
        mutate(h, 'sheet.mutation.set-worksheet-name', { subUnitId: 's2', name: '' });
    }, (h) => void twoGone(h, 'collab', renames)],
    ['two sheets of one name, the rename\'s report cut', (h) => void mutate(h, 'sheet.mutation.set-worksheet-name', { subUnitId: 's2', name: 'tab1' }), (h) => void twoGone(h, 'collab', renames)],
    ['a write beyond the counts', (h) => void mutate(h, 'sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 15: { 0: { v: 'beyond', t: 1 } } } })],
    ['a row inserted, its report not come', (h) => void h.commands.executeCommand('sheet.mutation.insert-row', { unitId: h.unitId, subUnitId: 's1', range: range(3, 3, 0, 7) })],
];
type LEnd = 'dispose' | 'disposeUnit' | 'disposeUnit, remade' | 'univer.dispose';
const LE_CODE: Record<LEnd, string> = { 'dispose': 'disposed', 'disposeUnit': 'workbook-disposed', 'disposeUnit, remade': 'workbook-disposed', 'univer.dispose': 'univer-disposed' };

/** Tab1 (s1) 12 x 8 with A1:A6, B1:B6, F1 `=A1+1`, A10 'far'; Tab2 (s2) 8 x 6. */
function endBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[9] = { 0: { v: 'far', t: 1 } };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 12, columnCount: 8, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: d } as never));
    b.order.push('s1', 's2');
    return b;
}

type Lists = { _beforeCommandExecutionListeners: unknown[]; _collabMutationListeners: unknown[]; _commandExecutedListeners: unknown[] };
const listsOf = (h: Headless) => h.commands as unknown as Lists;
const LIST_KEYS = ['_beforeCommandExecutionListeners', '_collabMutationListeners', '_commandExecutedListeners'] as const;

function attachable(w: World): boolean {
    const h = w.univer(placeholder(), { checkRuntime: true });
    try {
        new UniverEditor(h, { undo: 'never' }).dispose();
        return true;
    } catch (e) {
        if ((e as AdapterError).code === 'shared-runtime') return false;
        throw e;
    }
}

describe('adflow listener-lifecycle LE1: the editor ends between edits [REQ-AD139, REQ-AD152, REQ-AD138]', () => {
    it('LE1: edits and a scene, then one of four ends: handed over as a twin\'s flush, nothing after it, every call throws it, the place free, the listeners gone', async () => {
        // every scene with every end, each with generated edits (24 runs of drawn ones had missed pairs: a scene's repair
        // with an end that leaves no workbook to write it into, R13A-A3)
        const ENDS: readonly LEnd[] = ['dispose', 'disposeUnit', 'disposeUnit, remade', 'univer.dispose'];
        for (const [k] of SCENES.entries()) for (const [e, end] of ENDS.entries()) await checkAsync(SEED + 10 + 1000 * (4 * k + e), 1, fc.asyncProperty(fc.array(fc.tuple(fc.integer({ min: 0, max: 7 }), fc.integer({ min: 1, max: 6 })), { maxLength: 3 }), async (edits) =>
            withWorld(async (w) => {
                const [what, scene, pre] = SCENES[k]!;
                const twin = client(w, endBook(), {}, pre);
                let bare: Array<Set<unknown>> = [];
                const A = client(w, endBook(), {}, (h) => {
                    pre?.(h);
                    bare = LIST_KEYS.map((key) => new Set(listsOf(h)[key]));
                }, true);
                const before = cloneBook(A.ed.model);
                let told = 0;
                A.ed.onDirty(() => void told++);
                holds(await restWithin([twin.h, A.h]), 'REQ-AD116', () => 'setup: no rest');
                await turnsFor(50);
                // host listeners after capture's: from the end on, every command one hears the other hears too (ASM-AD93)
                // (by the command's object: one whose before-listeners ran before the end, a mutation in flight, is no miss)
                const heard = { before: new Set<object>(), beforeIds: [] as Array<[object, string]>, collab: [] as Array<[object, string]>, on: false };
                const mine: Array<(info: { id: string }) => void> = [
                    (info: { id: string }) => {
                        heard.before.add(info);
                        if (heard.on) heard.beforeIds.push([info, info.id]);
                    },
                    (info: { id: string }) => void (heard.on && heard.collab.push([info, info.id])),
                ];
                const subs = [A.h.commands.beforeCommandExecuted(mine[0]!), A.h.commands.onMutationExecutedForCollab(mine[1]!)];
                w.later(() => subs.forEach((s) => s.dispose()));
                for (const s of [twin, A]) {
                    for (const [r, c] of edits) mutate(s.h, SetRangeValuesCommand.id, { subUnitId: 's1', range: at(r, c), value: { v: `e${r}${c}`, t: 1 } });
                    mutate(s.h, SetRangeValuesCommand.id, { subUnitId: 's1', range: at(1, 1), value: { v: 'typed', t: 1 } });
                    scene(s.h);
                }
                twin.ed.flush(true);
                // what the adapters execute after the end: Univer's command methods wrapped for the run, the caller told by the
                // stack (the regression tests' `editorWrites`); the engine's own mutations are no write of the adapters
                const writes: string[] = [];
                const gone = { after: false };
                const methods = A.h.commands as unknown as Record<'syncExecuteCommand' | 'executeCommand', (id: string, ...rest: unknown[]) => unknown>;
                for (const name of ['syncExecuteCommand', 'executeCommand'] as const) {
                    const real = methods[name];
                    const own = Object.getOwnPropertyDescriptor(methods, name);
                    methods[name] = function (this: unknown, id: string, ...rest: unknown[]) {
                        if (gone.after && /client[\\/]src[\\/]univer[\\/]/.test(new Error().stack ?? '')) writes.push(id);
                        return real.call(this, id, ...rest);
                    };
                    w.later(() => void (own ? Object.defineProperty(methods, name, own) : delete (methods as Record<string, unknown>)[name]));
                }
                const toldBefore = told;
                heard.on = true;
                const label = `${what}, ${edits.length} edits, then ${end}`;
                if (end === 'dispose') A.ed.dispose();
                else if (end === 'univer.dispose') A.h.univer.dispose();
                else {
                    A.h.instances.disposeUnit(A.h.unitId);
                    if (end === 'disposeUnit, remade') A.h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: A.h.unitId, sheets: {} } as never);
                }
                // the end's own settle writes its repairs (REQ-AD152): what is written from its return on is after it
                gone.after = true;
                const over = A.ed.ended;
                holds(over?.code === LE_CODE[end], 'REQ-AD139', () => `${label}: the editor's end is ${show(over?.code)}`);
                const replay = cloneBook(before);
                for (const op of (over?.captured ?? []) as Op[]) applyOp(replay, op);
                holds(digestBook(replay) === twin.ed.digest(), 'REQ-AD139, REQ-AD152', () => `${label}: what the end handed over (${show(over?.captured, 400)}) does not replay to what a twin's flush gave`);
                if (end === 'dispose') holds(digestBook(readBook(A.h)) === twin.ed.digest(), 'REQ-AD152', () => `${label}: Univer does not hold what the end handed over (its repairs not written)`);
                holds(A.ed.settled, 'REQ-AD139, REQ-AD147', () => `${label}: not settled`);
                const calls: Array<[string, () => unknown]> = [['flush', () => A.ed.flush()], ['apply', () => A.ed.apply([])], ['load', () => A.ed.load(endBook())], ['onDirty', () => A.ed.onDirty(() => undefined)]];
                for (const [name, call] of calls) {
                    let e: unknown;
                    try {
                        call();
                    } catch (x) {
                        e = x;
                    }
                    holds(e !== undefined && e === over, 'REQ-AD139', () => `${label}: ${name} after the end ${e === undefined ? 'returned' : `threw ${show((e as AdapterError).code)}, not the end`}`);
                }
                holds(!holdsRuntime(A.ed) && attachable(w), 'REQ-AD138, REQ-AD139', () => `${label}: the runtime's place is not given up`);
                await task();
                holds(told > toldBefore, 'REQ-AD139', () => `${label}: the subscriber was not told of the end`);
                heard.on = false;
                if (end === 'disposeUnit' || end === 'disposeUnit, remade') {
                    const collabSeen = new Set(heard.collab.map(([x]) => x));
                    const missedBefore = heard.collab.filter(([x]) => !heard.before.has(x)).map(([, id]) => id);
                    const missedCollab = heard.beforeIds.filter(([x, id]) => id.includes('.mutation.') && !collabSeen.has(x)).map(([, id]) => id);
                    holds(missedBefore.length === 0 && missedCollab.length === 0, 'REQ-AD139', () => `${label}: a host listener after capture's missed a command the end came in (its before-listener missed ${show(missedBefore)}, its report listener ${show(missedCollab)})`);
                }
                if (end === 'dispose' || end === 'disposeUnit') {
                    const left = LIST_KEYS.map((key, j) => listsOf(A.h)[key].filter((f) => !bare[j]!.has(f) && !mine.includes(f as never)).length);
                    holds(left.every((n) => n === 0), 'REQ-AD139', () => `${label}: listeners of capture's are left in Univer's lists: ${show(left)}`);
                }
                await turnsFor(300);
                holds(A.ed.settled, 'REQ-AD139', () => `${label}: not settled 300 ms after the end`);
                holds(writes.length === 0, 'REQ-AD139', () => `${label}: written after the end: ${show(writes)}`);
            })));
    }, 240_000);
});

// LE2, LE3, LE4 --------------------------------------------------------------------------------------------------

describe('adflow listener-lifecycle LE2: the end met in the middle of a call [REQ-AD186, REQ-AD139]', () => {
    it('LE2: dispose, disposeUnit (remade or not), the Univer disposed, at a generated before-command of a load, an apply or a repairing flush', async () => {
        await endInCall(SEED + 20, 40, ['dispose', 'disposeUnit', 'disposeUnit, remade', 'univer.dispose'], ['load', 'apply', 'repair', 'beyond']);
    }, 120_000);
});

describe('adflow listener-lifecycle LE3: a unit with the workbook\'s id, of another type, stops the editor [REQ-AD131, REQ-AD139]', () => {
    it('LE3: a document, a base with the workbook\'s id, or another workbook: the next flush throws shared-univer', async () => {
        // every kind, each edited before or not (six runs of a drawn kind had missed the document)
        for (const [i, kind] of (['a document', 'a base', 'another workbook'] as const).entries()) await checkAsync(SEED + 30 + 1000 * i, 2, fc.asyncProperty(fc.boolean(), async (edited) =>
            withWorld(async (w) => {
                const h = w.univer(endBook());
                const ed = w.editor(h, { undo: 'never' });
                ed.flush();
                if (edited) mutate(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: at(3, 3), value: { v: 'x', t: 1 } });
                const instances = h.instances as unknown as { registerCtorForType(t: unknown, c: unknown): { dispose(): void }; createUnit(t: unknown, d: unknown, o?: unknown): unknown };
                if (kind === 'a document') h.univer.createUnit(UniverInstanceType.UNIVER_DOC, { id: h.unitId, body: { dataStream: 'x\r\n', paragraphs: [{ startIndex: 1 }] }, documentStyle: {} } as never);
                else if (kind === 'a base') {
                    w.later(() => reg.dispose());
                    const reg = instances.registerCtorForType(UniverInstanceType.UNIVER_BASE, BaseDataModel);
                    instances.createUnit(UniverInstanceType.UNIVER_BASE, { id: h.unitId, name: 'Base', tables: {} }, { makeCurrent: false });
                } else h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: 'other', sheets: {} } as never);
                let code: string | undefined;
                try {
                    ed.flush();
                    code = 'no throw';
                } catch (e) {
                    code = (e as AdapterError).code;
                }
                holds(code === 'shared-univer', 'REQ-AD131, REQ-AD139', () => `${kind} came into the Univer (edited before: ${edited}): the flush gave ${code}`);
            })));
    }, 60_000);
});

describe('adflow listener-lifecycle LE4: a procedure without an editor whose workbook is gone [REQ-AD147, REQ-AD139]', () => {
    it('LE4: a run due, the workbook disposed before its rest: nothing executed, nothing thrown', async () => {
        await checkAsync(SEED + 40, 4, fc.asyncProperty(fc.constantFrom(10, 30, 60), async (rest) =>
            withWorld(async (w) => {
                const h = w.univer(endBook());
                const host: StableHost = { quietly: (fn) => fn(), arrays: () => undefined, blanks: () => undefined, busy: () => false, stabilizing: () => undefined };
                const s = new Stable(h, host, { rest });
                w.later(() => s.dispose());
                const uncaught: string[] = [];
                const onErr = (e: unknown) => void uncaught.push(String((e as Error)?.message ?? e));
                process.on('uncaughtException', onErr);
                w.later(() => void process.off('uncaughtException', onErr));
                const ran: string[] = [];
                const sub = h.commands.beforeCommandExecuted((info) => void ran.push(info.id));
                w.later(() => sub.dispose());
                s.need();
                h.instances.disposeUnit(h.unitId);
                ran.length = 0;
                await turnsFor(rest * 4 + 100);
                holds(uncaught.length === 0, 'REQ-AD147, REQ-AD139', () => `the procedure threw at its rest: ${show(uncaught)}`);
                holds(!ran.includes(TRIGGER_CALCULATION), 'REQ-AD147, REQ-AD139', () => `the procedure asked for a calculation of a workbook that is gone: ${show(ran)}`);
            })));
    }, 60_000);
});

// LP1 ------------------------------------------------------------------------------------------------------------

type PAct = { k: 'sub'; fn: number } | { k: 'unsub'; j: number } | { k: 'unsub again'; j: number } | { k: 'flush' } | { k: 'apply' } | { k: 'load' } | { k: 'other workbook' };
const pSub: fc.Arbitrary<PAct> = fc.nat(1).map((fn) => ({ k: 'sub' as const, fn }));
const pUse: fc.Arbitrary<PAct> = fc.constantFrom<PAct>({ k: 'flush' }, { k: 'apply' }, { k: 'load' });
const NEWEST: PAct = { k: 'unsub', j: -1 };
const OLDEST: PAct = { k: 'unsub', j: 0 };
const pAct: fc.Arbitrary<PAct> = fc.oneof(
    { weight: 4, arbitrary: pSub },
    // a live subscription, by its rank among the live ones (-1: the newest); `unsub again`: any of them, a second call too
    { weight: 4, arbitrary: fc.record({ k: fc.constant('unsub' as const), j: fc.integer({ min: -1, max: 5 }) }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('unsub again' as const), j: fc.nat(5) }) },
    { weight: 4, arbitrary: pUse },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('other workbook' as const) }) },
);
/**
 * Episodes, so that the shapes of REQ-AD141 come often (a scratch simulation of the rule: one run in three to five tells
 * the period's rule from the R15A-B1 mutants, against one in a hundred to three hundred for the acts drawn one by one):
 * subscribed and used, then left (the place given up); taken again and left unused; two subscribers, the first leaving
 * first; two subscribers, used, the newest leaving first; or acts drawn one by one.
 */
const pActs: fc.Arbitrary<PAct[]> = fc.array(fc.oneof(
    fc.tuple(pSub, pUse).map(([s, u]) => [s, u, NEWEST]),
    pSub.map((s) => [s, NEWEST]),
    fc.tuple(pSub, fc.option(pUse, { nil: undefined }), pSub).map(([a, u, b]) => [a, ...(u ? [u] : []), b, OLDEST, OLDEST]),
    fc.tuple(pSub, pSub, pUse).map(([a, b, u]) => [a, b, u, NEWEST, NEWEST]),
    fc.array(pAct, { minLength: 1, maxLength: 3 }),
), { minLength: 1, maxLength: 4 }).map((es) => es.flat());

describe('adflow listener-lifecycle LP1: the runtime\'s place and the subscriptions of onDirty [REQ-AD141, REQ-AD147, REQ-AD165, REQ-AD138]', () => {
    it('LP1: subscriptions (the same function twice too), unsubscriptions, uses, loads and a stop in any order', async () => {
        await checkAsync(SEED + 50, 60, fc.asyncProperty(pActs, fc.boolean(), async (acts, stopAtEnd) =>
            withWorld(async (w) => {
                const h = w.univer(placeholder(), { checkRuntime: true });
                const ed = checkedEditor(w, h, { undo: 'any' });
                ed.load(endBook());
                // the model of REQ-AD141, REQ-AD147, REQ-AD165: the place, the subscriptions, the period, the uses
                const m = { holds: true, parked: false, uses: 1, took: false, since: 0, stopped: false };
                const fns = [() => undefined, () => undefined];
                const offs: Array<{ off: () => void; live: boolean }> = [];
                const done: string[] = [];
                const check = (label: string) => {
                    // stopped (REQ-AD131): settled from then on, a subscriber that takes the place again included (REQ-AD147 item 3)
                    if (m.stopped) {
                        holds(ed.settled && !ed.capture.stable.runDue, 'REQ-AD131, REQ-AD147', () => `after ${show(done)}: the editor stopped by another workbook is ${ed.settled ? '' : 'not '}settled, ${ed.capture.stable.runDue ? 'a run due' : 'no run due'} (${label})`);
                        return;
                    }
                    holds(holdsRuntime(ed) === m.holds, 'REQ-AD141, REQ-AD147, REQ-AD165, REQ-AD138', () => `after ${show(done)}: the editor ${holdsRuntime(ed) ? 'holds' : 'does not hold'} the runtime's place; REQ-AD141 gives ${m.holds} (${label})`);
                    if (m.stopped) return;
                    holds(ed.capture.stable.stopped === m.parked, 'REQ-AD147', () => `after ${show(done)}: the procedure is ${ed.capture.stable.stopped ? '' : 'not '}stopped, the editor ${m.parked ? 'parked' : 'not parked'} (${label})`);
                };
                const subscribe = (fn: () => undefined, label: string) => {
                    const live = offs.filter((o) => o.live).length;
                    const off = ed.onDirty(fn);
                    const took = !m.holds;
                    m.holds = true;
                    const wasParked = m.parked;
                    m.parked = false;
                    if (live === 0) {
                        m.took = false;
                        m.since = m.uses;
                    }
                    if (took) m.took = true;
                    offs.push({ off, live: true });
                    done.push(label);
                    if (wasParked && !m.stopped) holds(!ed.settled && ed.capture.stable.runDue, 'REQ-AD147', () => `after ${show(done)}: the place taken back, no run due`);
                };
                for (const a of acts) {
                    if (a.k === 'sub') subscribe(fns[a.fn]!, `sub(f${a.fn})`);
                    else if (a.k === 'unsub' || a.k === 'unsub again') {
                        const pool = a.k === 'unsub' ? offs.filter((x) => x.live) : offs;
                        const o = a.j < 0 ? pool[pool.length - 1] : pool[a.j % Math.max(1, pool.length)];
                        if (!o) continue;
                        o.off();
                        done.push(`unsub(${offs.indexOf(o)})`);
                        if (o.live) {
                            o.live = false;
                            if (offs.every((x) => !x.live) && (m.took || m.uses !== m.since)) {
                                m.holds = false;
                                m.parked = true;
                            }
                        }
                    } else if (a.k === 'other workbook') {
                        if (m.stopped) continue;
                        h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: `other${done.length}`, sheets: {} } as never);
                        m.stopped = true;
                        done.push('other workbook');
                    } else {
                        if (m.stopped) continue;
                        if (a.k === 'flush') ed.flush();
                        else if (a.k === 'apply') ed.apply([]);
                        else {
                            ed.load(endBook());
                            m.holds = true;
                            m.parked = false;
                        }
                        m.uses++;
                        done.push(a.k);
                    }
                    check(a.k);
                }
                // the stop at the end, every subscription gone (the place given up if REQ-AD141 gives it), a subscriber again
                if (stopAtEnd && !m.stopped) {
                    h.univer.createUnit(UniverInstanceType.UNIVER_SHEET, { id: 'other-end', sheets: {} } as never);
                    m.stopped = true;
                    done.push('other workbook');
                    for (const o of offs) o.off();
                    if (offs.some((x) => x.live) && (m.took || m.uses !== m.since)) {
                        m.holds = false;
                        m.parked = true;
                    }
                    for (const o of offs) o.live = false;
                    done.push('unsub all');
                    check('the stop, every subscription gone');
                }
                // whatever came, the editor comes to rest (R13A-A6: a stopped editor subscribed again is settled at once)
                subscribe(() => undefined, 'sub');
                check('a subscriber at the end');
                await restWithin([h], 4000);
                holds(await waitFor(() => ed.settled, 3000), 'REQ-AD147, REQ-AD131, REQ-AD116', () => `after ${show(done)}: never settled`);
            })));
    }, 120_000);
});

// LC1 ------------------------------------------------------------------------------------------------------------

type Thrower = 'subscriber first' | 'subscriber in the middle' | 'subscriber last' | 'onRefused option' | 'onUnknown';

describe('adflow listener-lifecycle LC1: host callbacks that throw are the host\'s [REQ-AD14, REQ-AD59, REQ-AD82]', () => {
    it('LC1: one callback throws among others: the edit handed over once, the others called, no failure, the throw handed to onCallbackError a microtask later', async () => {
        await checkAsync(SEED + 60, 16, fc.asyncProperty(fc.constantFrom<Thrower>('subscriber first', 'subscriber in the middle', 'subscriber last', 'onRefused option', 'onUnknown'), fc.integer({ min: 1, max: 99 }), async (thrower, v) =>
            withWorld(async (w) => {
                const errors: unknown[] = [];
                const uncaught: string[] = [];
                const onErr = (e: unknown) => void uncaught.push(String((e as Error)?.message ?? e));
                process.on('uncaughtException', onErr);
                w.later(() => void process.off('uncaughtException', onErr));
                const boom = (what: string) => () => {
                    throw new Error(`host ${what}`);
                };
                const h = w.univer(endBook());
                const unknown = 'app.mutation.adflow-unknown';
                const reg = h.commands.registerCommand({ id: unknown, type: CommandType.MUTATION, handler: () => true } as never);
                w.later(() => reg.dispose());
                const ed = w.editor(h, {
                    undo: 'never',
                    onCallbackError: (e) => void errors.push(e),
                    ...(thrower === 'onRefused option' ? { onRefused: boom('onRefused') } : {}),
                    ...(thrower === 'onUnknown' ? { onUnknown: boom('onUnknown') } : {}),
                });
                const calls: string[] = [];
                const plain = (name: string) => () => void calls.push(name);
                const order = thrower === 'subscriber first' ? ['x', 'a', 'b'] : thrower === 'subscriber in the middle' ? ['a', 'x', 'b'] : ['a', 'b', 'x'];
                for (const name of order) w.later(ed.onDirty(name === 'x' && thrower.startsWith('subscriber') ? () => {
                    calls.push('x');
                    throw new Error('host subscriber');
                } : plain(name)));
                const heard: unknown[] = [];
                w.later(ed.onRefused((r) => void heard.push(r)));
                let result: unknown;
                try {
                    result = mutate(h, SetRangeValuesCommand.id, { subUnitId: 's1', range: at(3, 3), value: { v, t: 2 } });
                    if (thrower === 'onRefused option') result = mutate(h, 'sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: 0 });
                    if (thrower === 'onUnknown') result = mutate(h, unknown, { subUnitId: 's1', what: v });
                } catch (e) {
                    result = e;
                }
                const during = errors.length;
                await task();
                let ops: Op[] = [];
                let failed: unknown;
                try {
                    ops = ed.flush();
                } catch (e) {
                    failed = e;
                }
                holds(failed === undefined, 'REQ-AD14, REQ-AD59', () => `${thrower} threw: capture failed: ${show(String((failed as Error)?.message), 200)}`);
                const text = JSON.stringify(ops);
                holds((text.match(new RegExp(`"v":${v}\\b`, 'g')) ?? []).length === 1, 'REQ-AD14, REQ-AD59', () => `${thrower} threw: the typed value is handed over ${(text.match(new RegExp(`"v":${v}\\b`, 'g')) ?? []).length} times (${show(result)})`);
                holds(during === 0, 'REQ-AD14', () => `${thrower} threw: the error reached the host during the command`);
                holds(uncaught.length === 0, 'REQ-AD14', () => `${thrower} threw: an uncaught error ${show(uncaught)}`);
                const thrownBy = thrower.startsWith('subscriber') ? calls.filter((c) => c === 'x').length : 1;
                holds(errors.length === thrownBy && errors.every((e) => /^host /.test(String((e as Error).message))), 'REQ-AD14', () => `${thrower} threw ${thrownBy} times: onCallbackError got ${show(errors.map((e) => String((e as Error).message)))}`);
                if (thrower.startsWith('subscriber')) holds(calls.includes('a') && calls.includes('b'), 'REQ-AD14', () => `a subscriber threw: the others were not all called (${show(calls)})`);
                if (thrower === 'onRefused option') holds(heard.length === 1, 'REQ-AD14, REQ-AD82', () => `the option onRefused threw: the subscribers heard ${heard.length} refusals`);
                if (thrower === 'onUnknown') holds(ops.some((o) => o.t === 'exclusive'), 'REQ-AD14', () => `onUnknown threw: the mutation is not replicated (${show(ops, 200)})`);
            })));
    }, 60_000);
});

describe('adflow listener-lifecycle LC2: an onStuck that throws is the host\'s [REQ-AD14, REQ-AD145]', () => {
    it('LC2: the calculation\'s start cancelled for good, onStuck throws: the verdict stands, the throw reaches onCallbackError, never uncaught', async () => {
        await checkAsync(SEED + 70, 2, fc.asyncProperty(fc.integer({ min: 1, max: 99 }), async (v) =>
            withWorld(async (w) => {
                const errors: unknown[] = [];
                const uncaught: string[] = [];
                const onErr = (e: unknown) => void uncaught.push(String((e as Error)?.message ?? e));
                process.on('uncaughtException', onErr);
                w.later(() => void process.off('uncaughtException', onErr));
                let host = { armed: false, hit: 0 };
                let stuckCalls = 0;
                const A = client(w, endBook(), {
                    stuck: 100,
                    onStuck: () => {
                        stuckCalls++;
                        throw new Error('host onStuck');
                    },
                    onCallbackError: (e) => void errors.push(e),
                }, (h) => void (host = hostThrows(h, 'beforeFirst', CALCULATION_START, undefined, true)));
                w.later(A.ed.onDirty(() => undefined));
                holds(await restWithin([A.h]), 'REQ-AD116', () => 'setup: no rest');
                A.ed.flush();
                host.armed = true;
                mutate(A.h, SetRangeValuesCommand.id, { subUnitId: 's1', range: at(0, 0), value: { v, t: 2 } });
                await waitFor(() => stuckCalls > 0, 6000);
                await task();
                holds(stuckCalls === 1 && A.ed.capture.stable.stuck !== undefined, 'REQ-AD145', () => `the start cancelled for good: onStuck called ${stuckCalls} times`);
                holds(uncaught.length === 0, 'REQ-AD14', () => `onStuck threw: an uncaught error ${show(uncaught)}`);
                holds(errors.length === 1 && String((errors[0] as Error)?.message) === 'host onStuck', 'REQ-AD14', () => `onStuck threw: onCallbackError got ${show(errors.map((e) => String((e as Error)?.message)))}`);
            })));
    }, 60_000);
});
