/**
 * Batch "adapters-flow", family report-timing: properties over when Univer reports a mutation to capture (at once, a few
 * microtasks on through an async `executeCommand`, never: a host listener before capture's threw, or skipped capture's
 * before-listeners), when the host's `later` task runs, and who flushes when (the test, a session-like microtask pump, a
 * subscriber or a host listener flushing synchronously, a final flush before a snapshot or at a stop).
 *
 *   RT1  random flows of local edits, async commands, structure mutations, mutations without a rule, cut reports, remote
 *        writes, later tasks and flushes of every kind: a report that comes is never a failure (REQ-AD67, ASM-AD1); at
 *        rest everything is handed over once, in Univer's order, and replays to Univer's state (REQ-AD19, REQ-AD59); a
 *        final flush hands over everything or fails with everything comparable in `captured` (REQ-AD73, REQ-AD59); a
 *        returned `apply` leaves Univer equal to the model (REQ-AD35) and a flush from a host listener during it hands out
 *        nothing (REQ-AD173); a flush inside a host callback loses no edit (REQ-AD172).
 *   RT2  a mutation whose report is cut is judged by the first later task asked for after its registration (REQ-AD151, REQ-AD67).
 *   RT3  a mutation both before-listeners missed: marked at its place, or capture fails with its own reason (REQ-AD150, REQ-AD161).
 *   RT4  a report only late (a host `later` that runs first) does its work once: one full calculation, counted from the
 *        mutation through the flush that hands it out, where the author's is decided (REQ-AD163, REQ-AD93, REQ-AD235,
 *        REQ-AD207).
 *   RT5  the engine's and the edits' reports cut by a host listener: the author, a peer and the oracle agree at rest, or the
 *        stuck engine is reported, never a silent difference (REQ-AD199, REQ-AD207, REQ-AD209, REQ-AD212, REQ-AD145, REQ-AD161);
 *        the structure commands' over three-dimensional, INDEX and whole-line formulas and the readers of a shared formula's
 *        members and of an array on the sheet changed (REQ-AD90, REQ-AD104, REQ-AD192).
 *   RT6  a session's stop and its snapshot path take the editor's final flush: every local edit is committed or reported
 *        (REQ-AD73, REQ-C57, REQ-C42).
 *   RT7  a host's lone write in reaction to capture's quiet repair (a signed zero written back, a write below the sheet
 *        dropped, in chains of rounds): compared and handed over by the same flush, or by the next one the subscribers
 *        are told of a microtask later; the replica shows it (REQ-AD176).
 *
 * Deviations (declared in the batch record): RT5 places host listeners by reading and splicing Univer's private listener
 * arrays (`_commandExecutedListeners`, `_beforeCommandExecutionListeners`), as the regression tests do, and one case
 * replaces the testkit handle's engine trigger with an object of another shape; casts reach Univer's untyped parameters.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ICommandInfo } from '@univerjs/core';
import type { Headless } from '../../../testkit/src/headless';
import type { ResyncInfo, UniverEditor, UniverEditorOptions } from '../../src/index';
import { bookToJson, canon, cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { CommandType, CustomCommandExecutionError, RedoCommand, UndoCommand } from '@univerjs/core';
import {
    AddRangeProtectionCommand, ClearSelectionContentCommand, InsertColCommand, InsertRowCommand, MoveColsCommand, MoveRangeCommand, MoveRowsCommand,
    RemoveColCommand, RemoveRowCommand, ReorderRangeCommand, SetRangeValuesCommand, SetRowHiddenCommand, SetSpecificRowsVisibleCommand, SetStyleCommand,
    SetWorksheetOrderCommand,
} from '@univerjs/sheets';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { Hub, MemoryStorage } from '../../../server/src/index';
import { engineSettled } from '../../../testkit/src/headless';
import { FakeClock, Net } from '../../../testkit/src/net';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show, Violation } from '../../../testkit/src/props/harness';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { stableFresh } from '../../../testkit/src/stable-oracle';
import { AdapterError, readBook, Session } from '../../src/index';
import { CALCULATION_NOTIFICATION, CALCULATION_RESULT, CALCULATION_START, TRIGGER_CALCULATION } from '../../src/univer/engine';
import { replay, sheet, type World, withWorld } from './adcap-world';

const SEED = propsSeed(0xad_f1_71);

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function micro(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await Promise.resolve();
}
const RULELESS = 'test.mutation.document';
const STYLE = 'sheet.command.set-style';

/** The replicated state, opaque resources (the exclusive mutations' effects) left out, as the regression tests compare. */
function stateOf(b: Book): string {
    const j = bookToJson(b) as unknown as Record<string, unknown>;
    delete j.opaque;
    return canon(j as never);
}
const univerState = (h: Headless): string => stateOf(readBook(h));
function replayed(before: Book, ops: readonly Op[]): string {
    const r = replay(before, ops);
    return r.book ? stateOf(r.book) : `refused: ${r.refused}`;
}
const mentions = (ops: readonly unknown[], token: string): boolean => JSON.stringify(ops).includes(`"${token}"`);
const counts = (h: Headless, id: string): { rows: number; cols: number } => {
    const ws = sheet(h, id);
    return { rows: ws?.getMaxRows() ?? 0, cols: ws?.getMaxColumns() ?? 0 };
};
function quiet(fn: () => unknown): void {
    try {
        const r = fn();
        if (r instanceof Promise) r.catch(() => undefined);
    } catch {
        /* a refused or cut execution: what it did, if anything, is in the workbook */
    }
}
function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1) `rows` x 8 with A1:A6 1..6 and B1:B6 texts; Tab2 (s2) 10 x 6 with A1:A4 numbers; `extra` cells on s1. */
function flowBook(rows = 12, extra: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d1: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d1[r] = { 0: { v: r + 1, t: 2 }, 1: { v: `b${r}`, t: 1 } };
    for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d1[Number(r)] ??= {})[Number(c)] = x;
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows, columnCount: 8, cellData: d1 } as never));
    const d2: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 4; r++) d2[r] = { 0: { v: (r + 1) * 10, t: 2 } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 10, columnCount: 6, cellData: d2 } as never));
    b.order.push('s1', 's2');
    return b;
}

/** A later queue the test runs: `pushed` counts every task ever asked for (its index is its order). */
interface Later {
    tasks: (() => void)[];
    pushed: number;
    later: (fn: () => void) => void;
    run: () => void;
}
function laterQueue(): Later {
    const q: Later = {
        tasks: [],
        pushed: 0,
        later: (fn) => {
            q.tasks.push(fn);
            q.pushed++;
        },
        run: () => {
            for (const fn of q.tasks.splice(0)) fn();
        },
    };
    return q;
}

// ---------------------------------------------------------------------------------------------------------------
// RT1: random flows

type Sh = 's1' | 's2';
type F1 =
    | { k: 'cell'; s: Sh; r: number; c: number; async: boolean }
    | { k: 'prot'; r: number }
    | { k: 'cmd'; what: 'bold' | 'clear' | 'move' | 'undo' | 'redo'; r: number; c: number }
    | { k: 'ins'; s: Sh; cols: boolean; at: number; mode: 'sync' | 'async' | 'cut' }
    | { k: 'rem'; s: Sh; cols: boolean; at: number; react: boolean }
    | { k: 'rule'; cut: boolean }
    | { k: 'flush' }
    | { k: 'final' }
    | { k: 'run' }
    | { k: 'micro'; n: number }
    | { k: 'task' }
    | { k: 'remote'; c: number; react: boolean };

interface FlowDims {
    later: 'queue' | 'default';
    pump: 'manual' | 'micro' | 'sync';
    host: 'none' | 'before' | 'executed';
}

const sh = fc.constantFrom<Sh>('s1', 's2');
const flowStep: fc.Arbitrary<F1> = fc.oneof(
    { weight: 7, arbitrary: fc.record({ k: fc.constant('cell' as const), s: sh, r: fc.nat(9), c: fc.nat(5), async: fc.boolean() }) },
    { weight: 4, arbitrary: fc.record({ k: fc.constant('prot' as const), r: fc.nat(9) }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('cmd' as const), what: fc.constantFrom('bold' as const, 'clear' as const, 'move' as const, 'undo' as const, 'redo' as const), r: fc.nat(7), c: fc.nat(3) }) },
    { weight: 3, arbitrary: fc.record({ k: fc.constant('ins' as const), s: sh, cols: fc.boolean(), at: fc.nat(99), mode: fc.constantFrom('sync' as const, 'async' as const, 'cut' as const) }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('rem' as const), s: sh, cols: fc.boolean(), at: fc.nat(99), react: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('rule' as const), cut: fc.boolean() }) },
    { weight: 4, arbitrary: fc.constant({ k: 'flush' as const }) },
    { weight: 1, arbitrary: fc.constant({ k: 'final' as const }) },
    { weight: 4, arbitrary: fc.constant({ k: 'run' as const }) },
    { weight: 2, arbitrary: fc.record({ k: fc.constant('micro' as const), n: fc.integer({ min: 1, max: 40 }) }) },
    { weight: 2, arbitrary: fc.constant({ k: 'task' as const }) },
    { weight: 1, arbitrary: fc.record({ k: fc.constant('remote' as const), c: fc.nat(5), react: fc.boolean() }) },
);
const flowDims: fc.Arbitrary<FlowDims> = fc.record({
    later: fc.constantFrom('queue' as const, 'queue' as const, 'default' as const),
    pump: fc.constantFrom('manual' as const, 'micro' as const, 'sync' as const),
    host: fc.constantFrom('none' as const, 'none' as const, 'before' as const, 'executed' as const),
});

interface Failed {
    e: unknown;
    by: 'test' | 'pump' | 'host' | 'apply';
    /** Univer's state when the failure was seen, and at the last dirty signal before (a failure in a callback signals) */
    now: string;
    snap: string;
    step: number;
}

async function runFlow(w: World, d: FlowDims, steps: readonly F1[]): Promise<void> {
    const h = w.univer(flowBook());
    const u = h.unitId;
    const cut = { id: '', armed: false };
    const flags = { reactRemove: false, reactRemote: false, applying: false };
    const reg = h.commands.registerCommand({ id: RULELESS, type: CommandType.MUTATION, handler: () => true });
    w.later(() => reg.dispose());
    // before the editor: Univer calls these before capture's listeners (ASM-AD1); a throw skips capture's report
    const subs = [
        h.commands.onCommandExecuted((info) => {
            if (!cut.armed || info.id !== cut.id) return;
            cut.armed = false;
            throw new Error('a broken host listener');
        }),
        h.commands.onCommandExecuted((info) => {
            if (!flags.reactRemove || info.id !== 'sheet.mutation.remove-rows') return;
            flags.reactRemove = false;
            h.commands.syncExecuteCommand(RULELESS, { unitId: u, subUnitId: 's1', what: 'reaction' });
        }),
        h.commands.onMutationExecutedForCollab((info) => {
            if (!flags.reactRemote || info.id !== 'sheet.mutation.set-tab-color') return;
            flags.reactRemote = false;
            cut.id = 'sheet.mutation.insert-row';
            cut.armed = true;
            quiet(() => h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: u, subUnitId: 's1', range: range(0, 0, 0, counts(h, 's1').cols - 1) }, { onlyLocal: true }));
            cut.armed = false;
        }),
    ];
    for (const s of subs) w.later(() => s.dispose());
    const log: Op[] = [];
    const during: Op[] = [];
    let failed: Failed | undefined;
    let snap = '';
    let cur = -1;
    let ed: UniverEditor | undefined;
    // the run is over once its world is disposed: a pump queued as a microtask before that finds nothing to do
    let over = false;
    w.later(() => void (over = true));
    const fail = (e: unknown, by: Failed['by']) => {
        if (failed) return;
        let now: string;
        try {
            now = univerState(h);
        } catch {
            now = '(the Univer is gone)';
        }
        failed = { e, by, now, snap, step: cur };
    };
    const hostFlush = (): void => {
        if (!ed || failed) return;
        try {
            const ops = ed.flush();
            if (flags.applying) during.push(...ops);
            else log.push(...ops);
        } catch (e) {
            fail(e, 'host');
        }
    };
    if (d.host === 'executed') {
        const s = h.commands.onCommandExecuted((info) => void (info.id === 'sheet.mutation.set-range-values' && hostFlush()));
        w.later(() => s.dispose());
    }
    const q = laterQueue();
    const editor = w.editor(h, { undo: 'any', later: d.later === 'queue' ? q.later : undefined });
    ed = editor;
    const before = cloneBook(editor.model);
    if (d.host === 'before') {
        const s = h.commands.beforeCommandExecuted((info) => void (info.id === 'sheet.mutation.set-range-values' && hostFlush()));
        w.later(() => s.dispose());
    }
    let scheduled = false;
    const pumpFlush = (): void => {
        if (failed || over) return;
        try {
            log.push(...editor.flush());
        } catch (e) {
            fail(e, 'pump');
        }
    };
    editor.onDirty(() => {
        if (over) return;
        snap = univerState(h);
        if (d.pump === 'sync') pumpFlush();
        else if (d.pump === 'micro' && !scheduled) {
            scheduled = true;
            queueMicrotask(() => {
                scheduled = false;
                pumpFlush();
            });
        }
    });
    const testFlush = (final = false): Op[] | undefined => {
        if (failed) return undefined;
        try {
            const ops = editor.flush(final);
            log.push(...ops);
            return ops;
        } catch (e) {
            fail(e, 'test');
            return undefined;
        }
    };

    // what the test knows: protections whose command has not settled (their report may still be due), tokens and their step
    const prots: Array<{ start: number; done: boolean }> = [];
    const tokens: Array<{ i: number; token: string; kind: 'cell' | 'prot' }> = [];
    let mayFail = false;
    let firstStructure: number | undefined;
    let plain = true;
    let reacted = false;
    const checkFailure = (): void => {
        const f = failed!;
        const e = f.e as AdapterError;
        holds(mayFail, 'REQ-AD67, REQ-AD59', () => `capture failed at step ${f.step} (${f.by}) although every report came or was owed to no later task run yet: ${show(String(e?.message ?? e), 400)}`);
        holds(e instanceof AdapterError, 'REQ-AD59', () => `a failure that is no AdapterError: ${show(String(e), 300)}`);
        if (f.by === 'apply' || reacted) return;
        const got = replayed(before, [...log, ...(e.captured ?? [])]);
        holds(got === f.now || got === f.snap, 'REQ-AD59, REQ-AD73', () => `what was handed over and what the failure carries (${(e.captured ?? []).length} ops) do not replay to Univer's state: ${show(e.message, 200)}`);
    };

    for (const [i, s] of steps.entries()) {
        cur = i;
        if (failed) break;
        switch (s.k) {
            case 'cell': {
                const c = counts(h, s.s);
                const p = { unitId: u, subUnitId: s.s, range: at(Math.min(s.r, c.rows - 1), Math.min(s.c, c.cols - 2)), value: { v: `c${i}` } };
                tokens.push({ i, token: `c${i}`, kind: 'cell' });
                if (s.async) quiet(() => h.commands.executeCommand(SetRangeValuesCommand.id, p));
                else quiet(() => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, p));
                break;
            }
            case 'prot': {
                const c = counts(h, 's1');
                const entry = { start: q.pushed, done: false };
                prots.push(entry);
                tokens.push({ i, token: `d${i}`, kind: 'prot' });
                const rule = { unitId: u, subUnitId: 's1', ranges: [at(Math.min(s.r, c.rows - 1), c.cols - 1)], unitType: 3, description: `d${i}` };
                try {
                    h.commands.executeCommand(AddRangeProtectionCommand.id, { permissionId: `p${i}`, rule }).then(() => void (entry.done = true), () => void (entry.done = true));
                } catch {
                    entry.done = true;
                }
                break;
            }
            case 'cmd': {
                plain = false;
                const base = { unitId: u, subUnitId: 's1' };
                const box = range(s.r, s.r + 1, s.c, s.c + 1);
                if (s.what === 'bold') quiet(() => h.commands.executeCommand(SetStyleCommand.id, { ...base, range: box, style: { type: 'bl', value: 1 } }));
                else if (s.what === 'clear') quiet(() => h.commands.executeCommand(ClearSelectionContentCommand.id, { ...base, ranges: [box] }));
                else if (s.what === 'move') quiet(() => h.commands.executeCommand(MoveRangeCommand.id, { ...base, fromRange: box, toRange: range((s.r + 3) % 8, ((s.r + 3) % 8) + 1, (s.c + 2) % 4, ((s.c + 2) % 4) + 1) }));
                else quiet(() => h.commands.executeCommand(s.what === 'undo' ? UndoCommand.id : RedoCommand.id));
                break;
            }
            case 'ins':
            case 'rem': {
                const c = counts(h, s.s);
                const n = s.cols ? c.cols : c.rows;
                if (s.k === 'rem' && n <= 4) break;
                firstStructure ??= i;
                plain = false;
                const a = s.at % n;
                const id = s.k === 'ins' ? (s.cols ? 'sheet.mutation.insert-col' : 'sheet.mutation.insert-row') : (s.cols ? 'sheet.mutation.remove-col' : 'sheet.mutation.remove-rows');
                const p = { unitId: u, subUnitId: s.s, range: s.cols ? range(0, c.rows - 1, a, a) : range(a, a, 0, c.cols - 1) };
                if (s.k === 'rem' && s.react && !s.cols) flags.reactRemove = true;
                if (s.k === 'ins' && s.mode === 'async') quiet(() => h.commands.executeCommand(id, p));
                else {
                    if (s.k === 'ins' && s.mode === 'cut') {
                        cut.id = id;
                        cut.armed = true;
                    }
                    quiet(() => h.commands.syncExecuteCommand(id, p));
                    cut.armed = false;
                }
                flags.reactRemove = false;
                break;
            }
            case 'rule': {
                if (s.cut) {
                    mayFail = true;
                    cut.id = RULELESS;
                    cut.armed = true;
                }
                quiet(() => h.commands.syncExecuteCommand(RULELESS, { unitId: u, subUnitId: 's1', what: i }));
                cut.armed = false;
                break;
            }
            case 'flush':
                testFlush();
                break;
            case 'final': {
                // a protection whose report may still come is given up by a final flush: capture fails, with what it captured
                if (prots.some((p) => !p.done)) mayFail = true;
                const ops = testFlush(true);
                if (ops !== undefined) holds(replayed(before, log) === univerState(h), 'REQ-AD73, REQ-AD59', () => `after a final flush that returned ${ops.length} ops, what was handed over does not replay to Univer's state`);
                break;
            }
            case 'run': {
                if (d.later !== 'queue') {
                    await task();
                    break;
                }
                // a later task asked for after a protection began, run before its report: against ASM-AD1, the protection is
                // taken for cut off (LIM-AD13); one asked for before it does not decide about it (R13A-own1)
                if (q.tasks.length > 0 && prots.some((p) => !p.done && p.start < q.pushed)) mayFail = true;
                q.run();
                break;
            }
            case 'micro':
                await micro(s.n);
                break;
            case 'task':
                await task();
                break;
            case 'remote': {
                plain = false;
                if (editor.capture.dirty) testFlush();
                if (failed || editor.capture.dirty) break;
                const c = counts(h, 's2');
                const op = (s.react
                    ? { t: 'sheet.set', sheet: 's2', props: { tabColor: '#ff0000' } }
                    : { t: 'cells.set', sheet: 's2', cells: { [Math.min(c.rows - 1, s.c)]: { [Math.min(c.cols - 1, s.c)]: { c: { v: `R${i}`, t: 1 } } } } }) as unknown as Op;
                if (s.react) {
                    mayFail = true;
                    reacted = true;
                    flags.reactRemote = true;
                }
                flags.applying = true;
                let applied = false;
                try {
                    editor.apply([op]);
                    applied = true;
                } catch (e) {
                    fail(e, 'apply');
                } finally {
                    flags.applying = false;
                    flags.reactRemote = false;
                }
                holds(during.length === 0, 'REQ-AD173', () => `a flush from a host listener while remote operations were written handed out ${show(during, 400)}`);
                if (applied) {
                    log.push(op);
                    holds(univerState(h) === stateOf(editor.model), 'REQ-AD35', () => 'apply returned and Univer is not the model');
                }
                break;
            }
        }
        if (failed) checkFailure();
    }
    if (failed) return;
    // at rest: every report came, every later task asked for has run
    for (let k = 0; k < 16; k++) {
        await task();
        if (q.tasks.length > 0) q.run();
        else if (k >= 2) break;
    }
    if (failed) {
        checkFailure();
        return;
    }
    if (d.pump !== 'manual') holds(!editor.capture.dirty, 'REQ-AD67, REQ-AD176', () => 'at rest, with a pump flushing on every dirty signal, capture still holds something to hand over');
    testFlush();
    if (failed) {
        checkFailure();
        return;
    }
    holds(!editor.capture.dirty, 'REQ-AD67', () => 'at rest, after a flush, capture still holds something to hand over');
    const want = univerState(h);
    holds(stateOf(editor.model) === want, 'REQ-AD59, REQ-AD19', () => 'at rest Univer is not the model');
    holds(replayed(before, log) === want, 'REQ-AD19, REQ-AD67', () => `what was handed over (${log.length} ops) does not replay to Univer's state: ${show(log.map((o) => o.t), 300)}`);
    // Univer's order (REQ-AD19): an exclusive operation comes after the edits made before its mutation and before those after
    const pos = (token: string) => log.findIndex((op) => JSON.stringify(op).includes(`"${token}"`));
    for (const p of tokens.filter((t) => t.kind === 'prot')) {
        const pj = pos(p.token);
        if (pj < 0) continue;
        for (const c of tokens.filter((t) => t.kind === 'cell')) {
            const ci = pos(c.token);
            if (ci < 0 || (firstStructure !== undefined && firstStructure < Math.max(c.i, p.i))) continue;
            holds(c.i < p.i ? ci < pj : ci > pj, 'REQ-AD19', () => `edit ${c.token} (step ${c.i}) is handed over at ${ci}, the protection of step ${p.i} at ${pj}: not Univer's order`);
        }
    }
    // each typed value is sent once (R16A-A1's family: no edit lost or sent twice by a flush inside a callback)
    if (plain) {
        for (const c of tokens.filter((t) => t.kind === 'cell')) {
            const n = log.filter((op) => JSON.stringify(op).includes(`"${c.token}"`)).length;
            holds(n <= 1, 'REQ-AD172, REQ-AD19', () => `value ${c.token} is in ${n} operations`);
        }
    }
}

describe('adflow report-timing RT1: reports that come late, never, or are flushed around [REQ-AD19, REQ-AD67, REQ-AD59, REQ-AD73, REQ-AD35, REQ-AD172, REQ-AD173, REQ-AD71]', () => {
    it('RT1: random flows; a report that comes is no failure, everything is handed over once in Univer\'s order, finals and failures carry the rest', async () => {
        await checkAsync(SEED + 10, 140, fc.asyncProperty(flowDims, fc.array(flowStep, { minLength: 3, maxLength: 14 }), async (d, steps) => withWorld((w) => runFlow(w, d, steps))));
    }, 240_000);
});

// ---------------------------------------------------------------------------------------------------------------
// RT2: a cut report is judged by the first later task asked for after it

interface Cycle {
    before: Array<[Sh, number, number]>;
    kind: 'insert-row' | 'remove-rows' | 'insert-col' | 'remove-col';
    s: Sh;
    at: number;
    after: Array<[Sh, number, number]>;
}
const edits = fc.array(fc.tuple(sh, fc.nat(9), fc.nat(5)), { maxLength: 2 });
const cycle: fc.Arbitrary<Cycle> = fc.record({
    before: edits,
    kind: fc.constantFrom('insert-row' as const, 'remove-rows' as const, 'insert-col' as const, 'remove-col' as const),
    s: sh,
    at: fc.nat(99),
    after: edits,
});

describe('adflow report-timing RT2: the first later task asked for after a cut mutation judges it [REQ-AD151, REQ-AD67]', () => {
    it('RT2: edits, a structure mutation whose report a host listener cuts, edits; one run of the later tasks; a flush hands everything over', async () => {
        await checkAsync(SEED + 20, 60, fc.asyncProperty(fc.array(cycle, { minLength: 1, maxLength: 3 }), async (cycles) =>
            withWorld((w) => {
                const h = w.univer(flowBook());
                const u = h.unitId;
                const cut = { id: '', armed: false };
                const sub = h.commands.onCommandExecuted((info) => {
                    if (!cut.armed || info.id !== cut.id) return;
                    cut.armed = false;
                    throw new Error('a broken host listener');
                });
                w.later(() => sub.dispose());
                const q = laterQueue();
                const ed = w.editor(h, { later: q.later });
                const before = cloneBook(ed.model);
                const log: Op[] = [];
                const flush = (what: string): void => {
                    try {
                        log.push(...ed.flush());
                    } catch (e) {
                        throw new Violation('REQ-AD151, REQ-AD67', `${what}: capture failed: ${show(String((e as Error).message), 300)}`);
                    }
                };
                let n = 0;
                const type = ([s, r, c]: [Sh, number, number]) => {
                    const k = counts(h, s);
                    quiet(() => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: u, subUnitId: s, range: at(Math.min(r, k.rows - 1), Math.min(c, k.cols - 1)), value: { v: `e${n++}` } }));
                };
                for (const [ci, cy] of cycles.entries()) {
                    for (let k = 0; k < 8 && q.tasks.length > 0; k++) q.run();
                    flush(`cycle ${ci}, before`);
                    cy.before.forEach(type);
                    const k = counts(h, cy.s);
                    const cols = cy.kind.endsWith('col');
                    const size = cols ? k.cols : k.rows;
                    if (cy.kind.startsWith('remove') && size <= 4) continue;
                    const a = cy.at % size;
                    cut.id = `sheet.mutation.${cy.kind}`;
                    cut.armed = true;
                    quiet(() => h.commands.syncExecuteCommand(cut.id, { unitId: u, subUnitId: cy.s, range: cols ? range(0, k.rows - 1, a, a) : range(a, a, 0, k.cols - 1) }));
                    holds(!cut.armed, 'REQ-AD151', () => 'setup: the host listener did not cut the report');
                    cy.after.forEach(type);
                    q.run();
                    flush(`cycle ${ci}, after one run of the later tasks`);
                    holds(replayed(before, log) === univerState(h), 'REQ-AD151, REQ-AD67', () => `cycle ${ci} (${cy.kind} on ${cy.s} at ${a}): once the later tasks asked for after the cut mutation ran, a flush did not hand everything over: ${show(log.map((o) => o.t), 300)}`);
                }
            })));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// RT3: mutations both of capture's before-listeners missed (ASM-AD104)

/** Two host before-listeners registered before the editor; the second removes both on the mutation `when` picks: Univer
 * then skips the listeners after them for that execution, capture's included (the regression tests' `twoGone`). */
function twoGone(h: Headless, when: (info: { id: string; params?: any }, options: any) => boolean): { fired: number } {
    const st = { fired: 0 };
    const first = h.commands.beforeCommandExecuted(() => undefined);
    const second = h.commands.beforeCommandExecuted((info: any, options: any) => {
        if (st.fired || !when(info, options)) return;
        st.fired++;
        first.dispose();
        second.dispose();
    });
    return st;
}

type Gone = 'insert-row' | 'remove-rows' | 'insert-col' | 'remove-col' | 'countIns' | 'countInsSettled' | 'sharedRemove' | 'sharedRemoveModel' | 'sharedWrite' | 'grow' | 'zero' | 'settings' | 'unknown';
const RISKS: Partial<Record<Gone, RegExp>> = {
    countIns: /the counts of its sheet before it are not those its parameters give/,
    sharedRemove: /removed cells of a sheet with shared formulas/,
    sharedRemoveModel: /removed cells of a sheet with shared formulas/,
    sharedWrite: /wrote cells of a shared formula/,
    grow: /made a sheet larger/,
    zero: /capture would have refused it/,
    settings: /calculation settings/,
    unknown: /capture has no rule for it/,
};
const SHARED_CELLS = { 10: { 2: { f: '=B11+1', si: 'g1' } }, 11: { 2: { si: 'g1' } }, 12: { 2: { si: 'g1' } } };

describe('adflow report-timing RT3: a mutation capture\'s before-listeners missed is marked at its place, or fails with its reason [REQ-AD150, REQ-AD161, REQ-AD59]', () => {
    it('RT3: edits, then one of thirteen kinds of missed mutation at random places, edits after; flush', async () => {
        const gone = fc.constantFrom<Gone>('insert-row', 'remove-rows', 'insert-col', 'remove-col', 'countIns', 'countInsSettled', 'sharedRemove', 'sharedRemoveModel', 'sharedWrite', 'grow', 'zero', 'settings', 'unknown');
        await checkAsync(SEED + 30, 80, fc.asyncProperty(gone, fc.nat(99), fc.integer({ min: 1, max: 2 }), fc.integer({ min: 1, max: 6 }), edits, edits, fc.boolean(), async (kind, where, n, k, pre, post, settleFirst) =>
            withWorld((w) => {
                const shared = kind === 'sharedRemoveModel' || kind === 'sharedWrite';
                const h = w.univer(flowBook(20, shared ? SHARED_CELLS : {}));
                const u = h.unitId;
                const ids: Record<Gone, string> = {
                    'insert-row': 'sheet.mutation.insert-row', 'remove-rows': 'sheet.mutation.remove-rows', 'insert-col': 'sheet.mutation.insert-col', 'remove-col': 'sheet.mutation.remove-col',
                    countIns: 'sheet.mutation.insert-row', countInsSettled: 'sheet.mutation.insert-row', sharedRemove: 'sheet.mutation.remove-rows', sharedRemoveModel: 'sheet.mutation.remove-rows',
                    sharedWrite: 'sheet.mutation.set-range-values', grow: 'sheet.mutation.set-worksheet-row-count', zero: 'sheet.mutation.set-worksheet-row-count',
                    settings: 'sheet.mutation.set-workbook-calculation-settings', unknown: 'sheet.mutation.set-tab-color-unknown',
                };
                const armed = { on: false };
                const st = twoGone(h, (info) => armed.on && info.id === ids[kind]);
                if (kind === 'unknown') {
                    const reg = h.commands.registerCommand({ id: ids.unknown, type: CommandType.MUTATION, handler: () => true });
                    w.later(() => reg.dispose());
                }
                const ed = w.editor(h);
                const before = cloneBook(ed.model);
                const log: Op[] = [];
                const tokens: string[] = [];
                const type = (prefix: string) => ([s, r, c]: [Sh, number, number], i: number) => {
                    const t = `${prefix}${i}`;
                    tokens.push(t);
                    const kk = counts(h, s);
                    // away from the shared group's rows 11 to 13 of Tab1
                    const row = s === 's1' && r >= 9 ? r - 9 : r;
                    quiet(() => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: u, subUnitId: s, range: at(Math.min(row, kk.rows - 1), Math.min(c, kk.cols - 1)), value: { v: t } }));
                };
                pre.forEach(type('x'));
                const lone = (id: string, p: Record<string, unknown>) => quiet(() => h.commands.syncExecuteCommand(id, { unitId: u, ...p }));
                const c1 = counts(h, 's1');
                if (kind === 'countIns' || kind === 'countInsSettled') lone('sheet.mutation.set-worksheet-row-count', { subUnitId: 's1', rowCount: c1.rows + k });
                if (kind === 'sharedRemove') lone('sheet.mutation.set-range-values', { subUnitId: 's1', cellValue: { 10: { 2: { f: '=B11+1', si: 'g9' } }, 11: { 2: { si: 'g9' } } } });
                if (settleFirst || kind === 'countInsSettled') {
                    try {
                        log.push(...ed.flush());
                    } catch (e) {
                        throw new Violation('REQ-AD161', `a flush before the missed mutation failed: ${show(String((e as Error).message), 300)}`);
                    }
                }
                const k1 = counts(h, 's1');
                const a = where % k1.rows;
                armed.on = true;
                switch (kind) {
                    case 'insert-row': case 'countIns': case 'countInsSettled':
                        lone(ids[kind], { subUnitId: 's1', range: range(a, a + n - 1, 0, k1.cols - 1) });
                        break;
                    case 'remove-rows': lone(ids[kind], { subUnitId: 's1', range: range(Math.min(a, k1.rows - 1 - n), Math.min(a, k1.rows - 1 - n) + n - 1, 0, k1.cols - 1) }); break;
                    case 'insert-col': lone(ids[kind], { subUnitId: 's1', range: range(0, k1.rows - 1, a % k1.cols, (a % k1.cols) + n - 1) }); break;
                    case 'remove-col': lone(ids[kind], { subUnitId: 's1', range: range(0, k1.rows - 1, a % (k1.cols - n), (a % (k1.cols - n)) + n - 1) }); break;
                    case 'sharedRemove': case 'sharedRemoveModel': lone(ids[kind], { subUnitId: 's1', range: range(10 + (where % 2), 10 + (where % 2), 0, k1.cols - 1) }); break;
                    case 'sharedWrite': lone(ids[kind], { subUnitId: 's1', cellValue: { [11 + (where % 2)]: { 2: { v: k, t: 2 } } } }); break;
                    case 'grow': lone(ids[kind], { subUnitId: 's1', rowCount: k1.rows + k }); break;
                    case 'zero': lone(ids[kind], { subUnitId: 's1', rowCount: 0 }); break;
                    case 'settings': lone(ids[kind], { settings: { enableIterativeCalculation: true, maxIterations: 1 + k, maxChange: 0.5 } }); break;
                    case 'unknown': lone(ids[kind], { subUnitId: 's1', x: k }); break;
                }
                armed.on = false;
                if (st.fired !== 1) throw new Error(`setup: the ${kind} mutation was not one capture's before-listeners missed`);
                post.forEach(type('y'));
                let failure: AdapterError | undefined;
                try {
                    log.push(...ed.flush());
                } catch (e) {
                    failure = e as AdapterError;
                }
                // a count set and settled before the missed insertion is no risk: the shadow has the counts its parameters give
                const reason = kind === 'countIns' && settleFirst ? undefined : RISKS[kind];
                if (reason) {
                    holds(failure?.code === 'capture-failed' && reason.test(failure.message), 'REQ-AD150, REQ-AD161', () => `a missed ${kind}: capture did not fail with its reason ${reason}: ${failure ? show(failure.message, 300) : 'no failure'}`);
                    const all = [...log, ...(failure!.captured ?? [])];
                    for (const t of tokens.filter((x) => x.startsWith('x'))) holds(mentions(all, t), 'REQ-AD59, REQ-AD150', () => `edit ${t} made before the missed ${kind} is neither handed over nor in the failure's captured`);
                    return;
                }
                holds(failure === undefined, 'REQ-AD161, REQ-AD150', () => `a missed ${kind} that can be marked from its parameters failed capture: ${show(String(failure?.message), 300)}`);
                const want = univerState(h);
                holds(stateOf(ed.model) === want, 'REQ-AD161, REQ-AD59', () => `after a missed ${kind}, Univer is not the model`);
                holds(replayed(before, log) === want, 'REQ-AD161, REQ-AD19', () => `after a missed ${kind} at ${a}, the operations (${show(log.map((o) => (o as { t: string; at?: number }).t + '@' + String((o as { at?: number }).at)), 300)}) do not replay to Univer's state`);
            })));
    }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Formula worlds (RT4, RT5)

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

/** A client of `book`: a placeholder Univer with the formula engine, `before` the host's own setup, the editor, the load. */
function joiner(w: World, book: Book, name: string, opts: UniverEditorOptions = {}, before?: (h: Headless) => void): Side {
    const h = w.univer(placeholder(), { formula: true });
    before?.(h);
    const ed = w.editor(h, { undo: 'any', ...opts });
    ed.load(cloneBook(book));
    return { h, ed, name };
}
function pass(from: Side, ...to: Side[]): Op[] {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops;
}

/** Waits until the engines rest, the stuck engine is reported, or the bound passes: 'rest' | 'stuck' | 'busy'. */
async function calm(sides: Side[], stuck: { n: number }): Promise<'rest' | 'stuck' | 'busy'> {
    for (let k = 0; k < 60; k++) {
        if (stuck.n > 0) return 'stuck';
        if (await engineSettled(sides.map((s) => s.h), 60)) return 'rest';
    }
    return stuck.n > 0 ? 'stuck' : 'busy';
}

/** The sides against each other and against the oracle's fresh Univer of the first's model, at its stable result. */
async function compareSides(w: World, sides: Side[], ids: string): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    let o: Headless;
    try {
        const r = await stableFresh(cloneBook(sides[0]!.ed.model));
        o = r.h;
        w.univers.push(o);
    } catch (e) {
        throw new Violation(ids, `the oracle's bare Univer of the model did not come to rest: ${show(String((e as Error).message), 200)}`);
    }
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), 4)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), 4)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}

/** Tab1 (s1) 20 x 10, A1:A6 1..6, B1 1, formulas at F1:F8 reading Tab1, Tab2 and the Tab1:Tab2, Tab2:Tab3 spans; Tab2, Tab3. */
function engineBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 } };
    d[0]![1] = { v: 1, t: 2 };
    ['=A1+1', '=SUM(A1:A6)', '=SUBTOTAL(109,A1:A6)', '=SUM(Tab2!A1:A3)', '=COUNT(H1:H6)', '=SUM(Tab1:Tab2!B1)', '=SUM(Tab2:Tab3!B1)', '=SUM(Tab2!A:A)'].forEach((f, i) => ((d[i] ??= {})[5] = { f }));
    d[0]![6] = { f: '=ISTEXT(A1)' };
    d[1]![6] = { f: '=COUNT(A1:A6)' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 10, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 10, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } } } as never));
    b.sheets.set('s3', extractSheet({ name: 'Tab3', rowCount: 8, columnCount: 6, cellData: { 0: { 1: { v: 100, t: 2 } } } } as never));
    b.order.push('s1', 's2', 's3');
    return b;
}

// RT4 ------------------------------------------------------------------------------------------------------------

describe('adflow report-timing RT4: a report only late does its work once [REQ-AD163, REQ-AD93, REQ-AD151, REQ-AD235, REQ-AD207]', () => {
    it('RT4: a host `later` that runs before Univer\'s report (a microtask, a few steps); a lone rename or sheet move executed async: one full calculation through the flush', async () => {
        const kinds = fc.constantFrom('rename' as const, 'order' as const);
        // the host's `later` a microtask or a few steps after the call: before Univer's report (ASM-AD1 not met) or after it
        const stepsArb = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 6 }));
        await checkAsync(SEED + 40, 12, fc.asyncProperty(kinds, stepsArb, fc.constantFrom('s1', 's2', 's3'), async (kind, steps, target) =>
            withWorld(async (w) => {
                const later = (fn: () => void) => {
                    if (steps === 0) queueMicrotask(fn);
                    else void micro(steps).then(fn);
                };
                const A = joiner(w, engineBook(), 'A', { later });
                holds(await engineSettled([A.h], 4000), 'REQ-AD163', () => 'setup: the author did not come to rest');
                A.ed.flush();
                let forced = 0;
                const sub = A.h.commands.onCommandExecuted((i) => {
                    if (i.id === TRIGGER_CALCULATION && (i.params as { forceCalculation?: unknown } | undefined)?.forceCalculation) forced++;
                });
                w.later(() => sub.dispose());
                const p = kind === 'rename'
                    ? A.h.commands.executeCommand('sheet.mutation.set-worksheet-name', { unitId: A.h.unitId, subUnitId: target, name: `Re${target}` })
                    : A.h.commands.executeCommand('sheet.mutation.set-worksheet-order', { unitId: A.h.unitId, subUnitId: target, fromOrder: ['s1', 's2', 's3'].indexOf(target), toOrder: (['s1', 's2', 's3'].indexOf(target) + 1) % 3 });
                holds(await p, 'REQ-AD163', () => `setup: the lone ${kind} was not executed`);
                await micro(60);
                holds(await engineSettled([A.h], 4000), 'REQ-AD163', () => 'the author did not come to rest');
                // round 26: what the author's engine does for its own rename is decided at the flush that hands it out (REQ-AD235),
                // so the count runs from the mutation through that flush to rest
                const before = forced;
                A.ed.flush();
                await micro(60);
                holds(await engineSettled([A.h], 4000), 'REQ-AD163', () => 'the author did not come to rest after the flush');
                // the report's work done once: a rename asks for one full calculation (its follow-up, REQ-AD93, at the flush,
                // REQ-AD235; none before it for a report only late, which costs the engine nothing, REQ-AD207), a move at most
                // one (the engine follows a move of a sheet itself where no span changes; a report only late is one more,
                // REQ-AD207); at rest the author shows the stable result of its model
                const want = kind === 'rename' ? 'one' : 'at most one';
                holds(kind === 'rename' ? forced === 1 : forced <= 1, 'REQ-AD163, REQ-AD93, REQ-AD235', () => `a lone ${kind} of ${target} whose report came after the later task (${steps} steps) asked for ${forced} full calculations from the mutation through the flush (${before} before it), not ${want}`);
                const off = await compareSides(w, [A], 'REQ-AD93, REQ-AD163');
                holds(off.length === 0, 'REQ-AD93, REQ-AD163', () => `a lone ${kind} of ${target} whose report came after the later task: ${show(off)}`);
            })));
    }, 120_000);
});

// RT5 ------------------------------------------------------------------------------------------------------------

type Place = 'first' | 'beforeEngine' | 'beforeFirst' | 'afterCapture';
/**
 * A host listener at `place` that throws once armed on mutation `id` (`when`), or on every one with `always`: before every
 * `onCommandExecuted` listener, just before the engine plugin's, before every before-listener, or after capture's.
 */
function hostThrows(h: Headless, place: Place, id: string, when: (i: Readonly<ICommandInfo>) => boolean = () => true, always = false): { armed: boolean; hit: number } {
    const state = { armed: false, hit: 0 };
    const cs = h.commands as unknown as { _commandExecutedListeners: unknown[]; _beforeCommandExecutionListeners: unknown[] };
    const engine = id.startsWith('formula.mutation.');
    const listener = (info: Readonly<ICommandInfo>) => {
        if (!state.armed || info.id !== id || !when(info)) return;
        if (!always) state.armed = false;
        state.hit++;
        throw engine ? new CustomCommandExecutionError('a host listener\'s bug') : new Error('a host listener\'s bug');
    };
    if (place === 'beforeFirst') cs._beforeCommandExecutionListeners.unshift(listener);
    else if (place === 'afterCapture') cs._beforeCommandExecutionListeners.push(listener);
    else if (place === 'first') cs._commandExecutedListeners.unshift(listener);
    else {
        const i = cs._commandExecutedListeners.findIndex((f) => String(f).includes('unitOtherData'));
        if (i <= 0) throw new Error('setup: the engine plugin\'s first listener was not found');
        cs._commandExecutedListeners.splice(i, 0, listener);
    }
    return state;
}

const ex = (s: Side, id: string, params?: Record<string, unknown>) => s.h.commands.executeCommand(id, params ? { unitId: s.h.unitId, ...params } : undefined);
const isEnd = (i: Readonly<ICommandInfo>) => typeof (i.params as { functionsExecutedState?: unknown } | undefined)?.functionsExecutedState === 'number';

interface Edit {
    name: string;
    mutation: string;
    setup?: (s: Side, v: number) => Promise<unknown>;
    run: (s: Side, v: number) => Promise<unknown>;
}
const write = (s: Side, v: number) => ex(s, SetRangeValuesCommand.id, { subUnitId: 's1', range: at(0, 0), value: { 0: { 0: { v, t: 2 } } } });
const EDITS: Edit[] = [
    { name: 'A1 typed', mutation: 'sheet.mutation.set-range-values', run: write },
    { name: 'Tab2!A1 typed', mutation: 'sheet.mutation.set-range-values', run: (s, v) => ex(s, SetRangeValuesCommand.id, { subUnitId: 's2', range: at(0, 0), value: { 0: { 0: { v, t: 2 } } } }) },
    { name: 'A1 moved to H1', mutation: 'sheet.mutation.move-range', run: (s) => ex(s, MoveRangeCommand.id, { subUnitId: 's1', fromRange: at(0, 0), toRange: at(0, 7) }) },
    { name: 'row 2 hidden', mutation: 'sheet.mutation.set-row-hidden', run: (s) => ex(s, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [range(1, 1, 0, 9)] }) },
    { name: 'row 2 shown', mutation: 'sheet.mutation.set-row-visible', setup: (s) => ex(s, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [range(1, 1, 0, 9)] }), run: (s) => ex(s, SetSpecificRowsVisibleCommand.id, { subUnitId: 's1', ranges: [range(1, 1, 0, 9)] }) },
    { name: 'A1:A3 sorted', mutation: 'sheet.mutation.reorder-range', run: (s) => ex(s, ReorderRangeCommand.id, { subUnitId: 's1', range: range(0, 2, 0, 0), order: { 0: 2, 2: 0 } }) },
    { name: 'a typed value undone', mutation: 'sheet.mutation.set-range-values', setup: write, run: (s) => ex(s, UndoCommand.id) },
    { name: 'a typed value redone', mutation: 'sheet.mutation.set-range-values', setup: async (s, v) => { await write(s, v); await ex(s, UndoCommand.id); }, run: (s) => ex(s, RedoCommand.id) },
    { name: 'Tab3 moved between Tab1 and Tab2', mutation: 'sheet.mutation.set-worksheet-order', run: (s) => ex(s, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 1 }) },
];

/**
 * Jan, Feb, Mar, Total (s0 to s3), 12 x 6 each, values in A1:C3 of each, `f` on Total at E9 (the R19 regression's book),
 * `feb` more cells of Feb, and on Total at E10:E12 the readers of what Feb's column E and row 1 hold.
 */
function months(f: string, feb: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    ['Jan', 'Feb', 'Mar', 'Total'].forEach((name, i) => {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) (d[r] ??= {})[c] = { v: (r * 3 + c + 1) * (i + 1), t: 2 };
        if (i === 1) for (const [r, row] of Object.entries(feb)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
        if (i === 3) {
            (d[8] ??= {})[4] = { f };
            ['=SUM(Feb!E1:E3)', '=SUM(Feb!E1:E4)', '=SUM(Feb!A1:F1)'].forEach((g, j) => ((d[9 + j] ??= {})[4] = { f: g }));
        }
        b.sheets.set(`s${i}`, extractSheet({ name, rowCount: 12, columnCount: 6, cellData: d } as never));
        b.order.push(`s${i}`);
    });
    return b;
}
const ROW = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: 5, rangeType: 1 });
const COL = (c: number) => ({ startRow: 0, endRow: 11, startColumn: c, endColumn: c, rangeType: 2 });
const ON_FEB: Array<[string, string, (n: number) => Record<string, unknown>, string]> = [
    ['insert row', InsertRowCommand.id, (n) => ({ subUnitId: 's1', range: ROW(n), direction: 0, cellValue: {} }), 'sheet.mutation.insert-row'],
    ['remove row', RemoveRowCommand.id, (n) => ({ subUnitId: 's1', range: ROW(n) }), 'sheet.mutation.remove-rows'],
    ['move row', MoveRowsCommand.id, (n) => ({ subUnitId: 's1', range: ROW(n + 2), fromRange: ROW(n + 2), toRange: ROW(n) }), 'sheet.mutation.move-rows'],
    // to the left of column n (Univer refuses a column to the right of column 0 here, the same on a bare Univer)
    ['insert col', InsertColCommand.id, (n) => ({ subUnitId: 's1', range: COL(n), direction: 3, cellValue: {} }), 'sheet.mutation.insert-col'],
    ['remove col', RemoveColCommand.id, (n) => ({ subUnitId: 's1', range: COL(n) }), 'sheet.mutation.remove-col'],
    ['move col', MoveColsCommand.id, (n) => ({ subUnitId: 's1', range: COL(n + 2), fromRange: COL(n + 2), toRange: COL(n) }), 'sheet.mutation.move-columns'],
];
const MONTH_FORMULAS = ['=SUM(Jan:Mar!B2)', '=INDEX(Feb!2:2,2)', '=INDEX(Feb!B:B,2)', '=SUM(Feb!B:B)', '=SUM(Jan:Mar!B2)+INDEX(Feb!2:2,2)'];
/** What else Feb holds: nothing, a shared formula over E1:E3 (REQ-AD90), an array at E1 (REQ-AD104). */
const FEB_EXTRAS: ReadonlyArray<Record<number, Record<number, unknown>>> = [
    {},
    { 0: { 4: { f: '=A1*2', si: 'g1' } }, 1: { 4: { si: 'g1' } }, 2: { 4: { si: 'g1' } } },
    { 0: { 4: { f: '=SEQUENCE(3)' } } },
];

/** Two clients at rest, `host` the author's setup before its editor; after `act`, a pass and rest: the comparison. */
async function twoClients(w: World, book: Book, act: (A: Side, B: Side) => Promise<void>, o: { opts?: UniverEditorOptions; before?: (h: Headless) => void; stuck?: { n: number } } = {}): Promise<{ diffs: string[]; rested: string }> {
    const stuck = o.stuck ?? { n: 0 };
    const A = joiner(w, book, 'A', { stuck: 150, onStuck: () => void stuck.n++, ...o.opts }, o.before);
    const B = joiner(w, book, 'B');
    holds((await calm([A, B], stuck)) === 'rest', 'REQ-AD145', () => 'setup: the clients did not come to rest');
    await act(A, B);
    await task();
    await task();
    pass(A, B);
    let rested = await calm([A, B], stuck);
    pass(A, B);
    if (rested === 'rest') rested = await calm([A, B], stuck);
    if (rested !== 'rest') return { diffs: [], rested };
    return { diffs: await compareSides(w, [A, B], 'REQ-AD124, REQ-AD145'), rested };
}

describe('adflow report-timing RT5: reports cut by a host listener; author, peer and oracle agree at rest, or the stuck engine is reported [REQ-AD199, REQ-AD207, REQ-AD209, REQ-AD212, REQ-AD145, REQ-AD161]', () => {
    it('RT5a: a host listener before the engine\'s trigger service throws on one of nine local edits: the same at rest (REQ-AD207)', async () => {
        await checkAsync(SEED + 51, 6, fc.asyncProperty(fc.constantFrom<Place>('first', 'beforeEngine'), fc.nat(EDITS.length - 1), fc.integer({ min: 2, max: 9 }), async (place, k, v) =>
            withWorld(async (w) => {
                const e = EDITS[k]!;
                let host = { armed: false, hit: 0 };
                const r = await twoClients(w, engineBook(), async (A, B) => {
                    if (place !== 'first') host = hostThrows(A.h, place, e.mutation);
                    if (e.setup) {
                        await e.setup(A, v + 1);
                        await calm([A, B], { n: 0 });
                        pass(A, B);
                        await calm([A, B], { n: 0 });
                    }
                    host.armed = true;
                    try {
                        await e.run(A, v);
                    } catch {
                        /* the command's caller sees the host listener's throw */
                    }
                    host.armed = false;
                }, { before: place === 'first' ? (h) => void (host = hostThrows(h, 'first', e.mutation)) : undefined });
                if (host.hit !== 1) throw new Error(`setup: the host listener threw ${host.hit} times on ${e.name}`);
                holds(r.rested === 'rest' && r.diffs.length === 0, 'REQ-AD207, REQ-AD151', () => `${e.name}, cut ${place}: ${r.rested}; ${show(r.diffs, 600)}`);
            })));
    }, 120_000);

    it('RT5b: a host listener skips the report of a structure command reading 3-D and INDEX formulas: the same at rest (REQ-AD199)', async () => {
        // the row commands, the first row and Feb's shared formula weighted: they reach a primary taken away with its row
        const kArb = fc.oneof(fc.nat(ON_FEB.length - 1), fc.constantFrom(0, 1, 2));
        const nArb = fc.oneof(fc.constant(0), fc.nat(1));
        const xArb = fc.constantFrom(0, 1, 1, 2);
        await checkAsync(SEED + 52, 40, fc.asyncProperty(fc.constantFrom('onCommandExecuted' as const, 'collab' as const), kArb, fc.nat(MONTH_FORMULAS.length - 1), nArb, xArb, async (kind, k, f, n, x) =>
            withWorld(async (w) => {
                const [what, id, params, mutation] = ON_FEB[k]!;
                const count = { n: 0, armed: false };
                const r = await twoClients(w, months(MONTH_FORMULAS[f]!, FEB_EXTRAS[x]), async (A) => {
                    count.armed = true;
                    try {
                        await A.h.commands.executeCommand(id, { unitId: A.h.unitId, ...params(n) });
                    } catch {
                        /* the host listener's throw */
                    }
                    count.armed = false;
                }, {
                    before: (h) => {
                        const listener = (info: Readonly<ICommandInfo>) => {
                            if (!count.armed || info.id !== mutation) return;
                            count.armed = false;
                            count.n++;
                            throw new Error('a host listener\'s bug');
                        };
                        if (kind === 'onCommandExecuted') h.commands.onCommandExecuted(listener);
                        else h.commands.onMutationExecutedForCollab(listener);
                    },
                });
                if (count.n !== 1) throw new Error(`setup: the host listener threw ${count.n} times on ${what}`);
                holds(r.rested === 'rest' && r.diffs.length === 0, 'REQ-AD199, REQ-AD151', () => `${what} ${n} of Feb (Feb's extra ${x}), ${MONTH_FORMULAS[f]}, skipped by ${kind}: ${r.rested}; ${show(r.diffs, 600)}`);
            })));
    }, 120_000);

    type EngineCase = { id: string; places: Place[]; when?: (i: Readonly<ICommandInfo>) => boolean; always?: boolean; odd?: boolean; stuck: boolean };
    const ENGINE: Record<string, EngineCase> = {
        'a calculation\'s end': { id: CALCULATION_NOTIFICATION, places: ['first', 'beforeEngine', 'afterCapture'], when: isEnd, stuck: false },
        'a calculation\'s start': { id: CALCULATION_START, places: ['beforeFirst', 'afterCapture', 'first'], stuck: true },
        'the results, once': { id: CALCULATION_RESULT, places: ['first', 'beforeEngine'], stuck: false },
        'the results, every time': { id: CALCULATION_RESULT, places: ['first', 'beforeEngine'], always: true, stuck: true },
        'a calculation\'s end, a trigger of another shape': { id: CALCULATION_NOTIFICATION, places: ['first'], when: isEnd, odd: true, stuck: true },
    };
    for (const [what, c] of Object.entries(ENGINE)) {
        it(`RT5c: ${what} cut by a host listener, then more writes: computed at rest, or the stuck engine reported (REQ-AD209, REQ-AD212, REQ-AD145)`, async () => {
            await checkAsync(SEED + 53 + Object.keys(ENGINE).indexOf(what), 3, fc.asyncProperty(fc.constantFrom(...c.places), fc.integer({ min: 2, max: 9 }), fc.nat(2), async (place, v, more) =>
                withWorld(async (w) => {
                    let host = { armed: false, hit: 0 };
                    const stuck = { n: 0 };
                    const early = place === 'first' || place === 'beforeFirst';
                    const r = await twoClients(w, engineBook(), async (A, B) => {
                        if (!early) host = hostThrows(A.h, place, c.id, c.when, c.always);
                        host.armed = true;
                        await write(A, v);
                        await task();
                        pass(A, B);
                        await calm([A, B], stuck);
                        if (!c.always) host.armed = false;
                        // after an end cut short, a write: does the trigger service compute again (REQ-AD209 (1))? An end cut
                        // before every listener is cut before the testkit's follower of the engine too, which sees the next end
                        const writes = c.id === CALCULATION_NOTIFICATION ? Math.max(1, more) : more;
                        for (let i = 0; i < writes; i++) {
                            await ex(A, SetRangeValuesCommand.id, { subUnitId: 's1', range: at(1 + i, 0), value: { 0: { 0: { v: v * 10 + i, t: 2 } } } });
                            await task();
                            pass(A, B);
                            await calm([A, B], stuck);
                        }
                    }, {
                        stuck,
                        before: (h) => {
                            if (early) host = hostThrows(h, place, c.id, c.when, c.always);
                            if (c.odd) (h as unknown as { engine: { trigger?: object } }).engine.trigger = {};
                        },
                    });
                    host.armed = false;
                    if (host.hit < 1) throw new Error(`setup: the host listener never threw on ${c.id}`);
                    if (c.stuck) holds(stuck.n > 0 || (r.rested === 'rest' && r.diffs.length === 0), 'REQ-AD209, REQ-AD212, REQ-AD145', () => `${what}, cut ${place}: neither computed (${r.rested}; ${show(r.diffs, 400)}) nor the stuck engine reported`);
                    else holds(stuck.n === 0 && r.rested === 'rest' && r.diffs.length === 0, 'REQ-AD209, REQ-AD212', () => `${what}, cut ${place}: ${r.rested}, stuck reported ${stuck.n} times; ${show(r.diffs, 400)}`);
                })));
        }, 120_000);
    }

    const MISSED: Record<string, { book: () => Book; when: (i: { id: string; params?: any }) => boolean; run: (A: Side, n: number) => unknown; reason?: RegExp }> = {
        'a text format, read by ISTEXT, COUNT and SUM (`engineBefore`)': {
            book: engineBook,
            when: (i) => i.id === 'sheet.mutation.set-range-values' && i.params?.trigger === STYLE,
            run: (A, n) => A.h.commands.syncExecuteCommand(STYLE, { unitId: A.h.unitId, subUnitId: 's1', range: range(0, n, 0, 0), style: { type: 'n', value: { pattern: '@' } } }),
        },
        'a row hidden by set-row-data, read by SUBTOTAL (`rowsShownBefore`)': {
            book: engineBook,
            when: (i) => i.id === 'sheet.mutation.set-row-data',
            run: (A, n) => A.h.commands.syncExecuteCommand('sheet.mutation.set-row-data', { unitId: A.h.unitId, subUnitId: 's1', rowData: { [n]: { hd: 1 } } }),
        },
        'a number format on a formula cell holding a result (`resultsOn`)': {
            book: engineBook,
            when: (i) => i.id === 'sheet.mutation.set-range-values' && i.params?.trigger === STYLE,
            run: (A, n) => A.h.commands.syncExecuteCommand(STYLE, { unitId: A.h.unitId, subUnitId: 's1', range: at(n % 2, 5), style: { type: 'n', value: { pattern: '0.00' } } }),
            reason: /formula cells that hold a result/,
        },
    };
    for (const [what, c] of Object.entries(MISSED)) {
        it(`RT5d: ${what} both before-listeners missed: told to the engine whole, the same at rest, or capture fails with its reason (REQ-AD161)`, async () => {
            await checkAsync(SEED + 60 + Object.keys(MISSED).indexOf(what), 3, fc.asyncProperty(fc.nat(5), fc.nat(4), async (n, r) =>
                withWorld(async (w) => {
                    const armed = { on: false };
                    let st = { fired: 0 };
                    const book = c.book();
                    const A = joiner(w, book, 'A', {}, (h) => void (st = twoGone(h, (i) => armed.on && c.when(i))));
                    const B = joiner(w, book, 'B');
                    holds((await calm([A, B], { n: 0 })) === 'rest', 'REQ-AD161', () => 'setup: no rest');
                    A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's2', range: at(4 + (r % 3), 3), value: { v: 'before it' } });
                    armed.on = true;
                    c.run(A, n);
                    armed.on = false;
                    if (st.fired !== 1) throw new Error(`setup: ${what} was not missed`);
                    let ops: Op[] | undefined;
                    let failure: AdapterError | undefined;
                    try {
                        ops = A.ed.flush();
                    } catch (e) {
                        failure = e as AdapterError;
                    }
                    if (c.reason) {
                        holds(failure?.code === 'capture-failed' && c.reason.test(failure.message), 'REQ-AD161, REQ-AD150', () => `${what}: capture did not fail with its reason: ${failure ? show(failure.message, 300) : 'no failure'}`);
                        holds(mentions(failure!.captured ?? [], 'before it'), 'REQ-AD59', () => 'the edit before it is not in the failure\'s captured');
                        return;
                    }
                    holds(failure === undefined, 'REQ-AD161', () => `${what}: capture failed: ${show(String(failure?.message), 300)}`);
                    if (ops!.length) B.ed.apply(ops!);
                    let rested = await calm([A, B], { n: 0 });
                    pass(A, B);
                    if (rested === 'rest') rested = await calm([A, B], { n: 0 });
                    const diffs = rested === 'rest' ? await compareSides(w, [A, B], 'REQ-AD124') : [];
                    holds(rested === 'rest' && diffs.length === 0, 'REQ-AD161, REQ-AD150', () => `${what} (${n}): ${rested}; ${show(diffs, 600)}`);
                })));
        }, 120_000);
    }
});

// ---------------------------------------------------------------------------------------------------------------
// RT6: a session's stop and snapshot path take the editor's final flush

function sessionBook(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData: {} } as never));
    b.order.push('s1');
    return b;
}

describe('adflow report-timing RT6: what an editor still holds when the session stops or loads a snapshot is committed or reported [REQ-AD73, REQ-C57, REQ-C42, REQ-AD59]', () => {
    it('RT6: edits, a mutation whose report never comes, edits after it; the session stops, or a peer\'s entry makes it load a snapshot', async () => {
        const plan = fc.record({
            pre: fc.integer({ min: 0, max: 2 }),
            post: fc.integer({ min: 1, max: 3 }),
            how: fc.constantFrom('close' as const, 'peer' as const, 'peer-later' as const),
            rows: fc.array(fc.nat(9), { minLength: 6, maxLength: 6 }),
            cut: fc.constantFrom('rule' as const, 'prot' as const),
        });
        await checkAsync(SEED + 70, 10, fc.asyncProperty(plan, async (p) =>
            withWorld(async (w) => {
                const storage = new MemoryStorage();
                const clock = new FakeClock();
                const hub = new Hub({ anonymousWriters: true, storage, create: sessionBook, room: { clientId: (key: string) => key, allowExclusive: true }, now: () => clock.t });
                const net = new Net(hub);
                const q = laterQueue();
                const join = (name: string, setup?: (h: Headless) => void, opts: UniverEditorOptions = {}) => {
                    const h = w.univer(placeholder());
                    setup?.(h);
                    const ed = w.editor(h, opts);
                    let n = 0;
                    const session = new Session({ unit: 'doc', editor: ed, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
                    const resyncs: ResyncInfo[] = [];
                    session.on('resync', (i) => void resyncs.push(i));
                    session.start();
                    w.later(() => void session.close());
                    return { h, ed, session, resyncs };
                };
                const broken = (h: Headless) => {
                    const reg = h.commands.registerCommand({ id: RULELESS, type: CommandType.MUTATION, handler: () => true });
                    const sub = h.commands.onCommandExecuted((info) => {
                        if (info.id === RULELESS || (p.cut === 'prot' && info.id === 'sheet.mutation.add-range-protection')) throw new Error('a broken host listener');
                    });
                    w.later(() => sub.dispose());
                    w.later(() => reg.dispose());
                };
                const A = join('A', broken, { later: q.later });
                const B = join('B');
                await net.settle();
                const tokens: string[] = [];
                const type = (s: { h: Headless }, t: string, r: number, c: number) => {
                    tokens.push(t);
                    quiet(() => s.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: s.h.unitId, subUnitId: 's1', range: at(r, c), value: { v: t } }));
                };
                // each edit a cell of its own (an edit written over by a later one is no edit of its own to account for)
                for (let i = 0; i < p.pre; i++) type(A, `x${i}`, p.rows[i]!, i);
                if (p.cut === 'rule') quiet(() => A.h.commands.syncExecuteCommand(RULELESS, { unitId: A.h.unitId, subUnitId: 's1' }));
                else quiet(() => A.h.commands.executeCommand(AddRangeProtectionCommand.id, { permissionId: 'pp', rule: { unitId: A.h.unitId, subUnitId: 's1', ranges: [at(9, 5)], unitType: 3, description: 'dd' } }));
                for (let i = 0; i < p.post; i++) type(A, `y${i}`, p.rows[3 + i]!, 2 + i);
                let lost: { discarded: Op[]; uncertain: Op[] } = { discarded: [], uncertain: [] };
                if (p.how === 'close') lost = A.session.close();
                else {
                    await task();
                    quiet(() => B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(5, 4), value: { v: 'from-B' } }));
                    await task();
                    await net.settle();
                    if (p.how === 'peer-later') {
                        q.run();
                        await task();
                        await net.settle();
                    }
                    lost = A.session.close();
                }
                const committed = ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
                const reported = [...A.resyncs.flatMap((r) => [...r.discarded, ...r.uncertain]), ...lost.discarded, ...lost.uncertain];
                for (const t of tokens.filter((x) => x.startsWith('y') || x.startsWith('x'))) {
                    holds(mentions(committed, t) || mentions(reported, t), 'REQ-AD73, REQ-C57, REQ-C42', () => `edit ${t} (${p.how}, cut ${p.cut}) is neither committed nor reported as lost`);
                }
            })));
    }, 120_000);
});

// RT7 ------------------------------------------------------------------------------------------------------------

/** Tab1 (s1) 20 x 8 with a value, and a formula reading it when the engine runs. */
function reactBook(engine: boolean): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: { 0: { 0: { v: 1, t: 2 }, ...(engine ? { 1: { f: '=A1+1' } } : {}) } } } as never));
    b.order.push('s1');
    return b;
}

describe('adflow report-timing RT7: a host\'s reaction to capture\'s quiet repair is compared and handed over [REQ-AD176]', () => {
    it('RT7: a signed zero written back or a write below the sheet dropped, a host listener answering in chains of rounds; flushed by the test or by a subscriber\'s pump', async () => {
        // chains past the settle's two extra rounds (more than three) leave a reaction for the next flush
        // with the formula engine or without it (then no calculation's report follows the repair and tells the subscribers);
        // the author's `later` the default, or a host's that runs its tasks only after the checks (REQ-AD67 lets a host
        // give it): the subscribers are told of a reaction a microtask later whatever else tells them
        await checkAsync(SEED + 80, 16, fc.asyncProperty(fc.constantFrom('signed zero' as const, 'below the sheet' as const), fc.integer({ min: 1, max: 7 }), fc.constantFrom('test' as const, 'subscriber' as const), fc.boolean(), fc.boolean(), async (repair, times, who, engine, held) =>
            withWorld(async (w) => {
                const q = laterQueue();
                const client = (name: string): Side => {
                    const h = w.univer(placeholder(), { formula: engine });
                    const ed = w.editor(h, { undo: 'any', ...(held && name === 'A' ? { later: q.later } : {}) });
                    ed.load(reactBook(engine));
                    return { h, ed, name };
                };
                const A = client('A');
                const B = client('B');
                holds((await calm([A, B], { n: 0 })) === 'rest', 'REQ-AD176', () => 'setup: no rest');
                pass(A, B);
                const rounds = repair === 'signed zero' ? 1 : times;
                const st = { fired: 0 };
                // the host answers each repair (a write capture makes quietly) with a lone write of its own, marked as Univer
                // marks its side effects; in a chain, but for the last, with a write below the sheet the next round drops again
                const sub = A.h.commands.onCommandExecuted((info, options) => {
                    if (st.fired >= rounds || info.id !== 'sheet.mutation.set-range-values') return;
                    const cells = ((info.params as { cellValue?: Record<string, Record<string, { v?: unknown } | null>> } | undefined)?.cellValue) ?? {};
                    const isRepair = repair === 'signed zero'
                        ? options?.fromCollab === true && cells[2]?.[0]?.v === 0
                        : Object.entries(cells).some(([r, row]) => Number(r) >= 20 && Object.values(row ?? {}).includes(null));
                    if (!isRepair) return;
                    st.fired++;
                    const write: Record<number, Record<number, unknown>> = { [8 + st.fired]: { 5: { v: `host${st.fired}`, t: 1 } } };
                    if (st.fired < rounds) write[30 + st.fired] = { 0: { v: 'below', t: 1 } };
                    A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: write }, { onlyLocal: true });
                });
                w.later(() => sub.dispose());
                // a session's pump: a subscriber that flushes a microtask after it is told
                let scheduled = false;
                let first: Op[] | undefined;
                const flushOnce = () => {
                    const ops = pass(A, B);
                    first ??= ops;
                };
                if (who === 'subscriber') {
                    w.later(A.ed.onDirty(() => {
                        if (scheduled) return;
                        scheduled = true;
                        queueMicrotask(() => {
                            scheduled = false;
                            flushOnce();
                        });
                    }));
                }
                if (repair === 'signed zero') A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(2, 0), value: { v: -0, t: 2 } });
                else A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 30: { 0: { v: 'x', t: 1 } } } });
                if (who === 'test') {
                    // what reacts to a repair is compared by the flush that made the repair (up to two more rounds in it)
                    flushOnce();
                    holds(JSON.stringify(first).includes('"host1"'), 'REQ-AD176', () => `${repair}, ${rounds} rounds: the flush that made the repair does not hand over the host's answer to it (${show(first, 300)})`);
                    for (let k = 0; k < rounds; k++) {
                        await micro(4);
                        flushOnce();
                    }
                }
                const cellsOf = (s: Side) => Array.from({ length: rounds }, (_v, i) => (sheet(s.h, 's1')?.getCellMatrix().getValue(9 + i, 5) as { v?: unknown } | undefined)?.v ?? null);
                const want = Array.from({ length: rounds }, (_v, i) => `host${i + 1}`);
                if (who === 'subscriber') {
                    // nothing else flushes: what reacted to a flush's last round is told to the subscribers a microtask later,
                    // whatever report follows or not, and their flush hands it over
                    await task();
                    await task();
                    holds(show(cellsOf(B)) === show(want), 'REQ-AD176', () => `${repair}, ${rounds} rounds, flushed by a subscriber's pump${engine ? '' : ', no engine'}${held ? ', the later tasks held' : ''}: the replica shows ${show(cellsOf(B))} before any other flush (the author ${show(cellsOf(A))}), wanted ${show(want)}`);
                }
                holds(st.fired === rounds, 'REQ-AD176', () => `setup: ${repair}: the host answered ${st.fired} of ${rounds} repairs`);
                q.run();
                await calm([A, B], { n: 0 });
                q.run();
                holds(show(cellsOf(A)) === show(want) && show(cellsOf(B)) === show(want), 'REQ-AD176', () => `${repair}, ${rounds} rounds, flushed by ${who}: the author shows ${show(cellsOf(A))}, the replica ${show(cellsOf(B))}, wanted ${show(want)}`);
                const off = await compareSides(w, [A, B], 'REQ-AD176');
                holds(off.length === 0, 'REQ-AD176', () => `${repair}, ${rounds} rounds, flushed by ${who}: ${show(off)}`);
            })));
    }, 120_000);
});
