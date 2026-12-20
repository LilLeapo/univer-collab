/**
 * Test-side helpers of batch "adapters-flow" (the `adflow-*` properties): clients with the formula engine on a World of
 * `adcap-world.ts`, host listeners placed in Univer's listener lists, waits on events with a bound of the clock (never a
 * sleep), the comparison of clients with the oracle, and a clock of the test's own for `performance.now`.
 *
 * Deviations (declared in the batch record): `hostThrows` reads and splices Univer's private listener arrays, as the
 * regression tests do; `fakeNow` replaces `performance.now` for one run and puts it back; `triggerOf` reads the engine's
 * trigger service from Univer's injector.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ICommandInfo } from '@univerjs/core';
import type { Headless } from '../../../testkit/src/headless';
import type { UniverEditor, UniverEditorOptions } from '../../src/index';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { CustomCommandExecutionError } from '@univerjs/core';
import { FormulaCalculationTriggerService } from '@univerjs/engine-formula';
import { engineSettled } from '../../../testkit/src/headless';
import { show, Violation } from '../../../testkit/src/props/harness';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { stableFresh } from '../../../testkit/src/stable-oracle';
import { readBook } from '../../src/index';
import type { World } from './adcap-world';

export const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
export const at = (r: number, c: number) => range(r, r, c, c);
/** One turn of the event loop. */
export const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Turns of the event loop until `cond` holds or `ms` of the wall clock (`Date.now`, which `fakeNow` leaves alone) passed. */
export async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
    const t0 = Date.now();
    while (!cond()) {
        if (Date.now() - t0 > ms) return false;
        await task();
    }
    return true;
}

/** Turns of the event loop for `ms` of the wall clock: what timers of the code under test due by then have fired. */
export async function turnsFor(ms: number): Promise<void> {
    await waitFor(() => false, ms);
}

export function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

export interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

/** A client of `book`: a placeholder Univer with the formula engine, `before` the host's own setup, the editor, the load. */
export function joiner(w: World, book: Book, name: string, opts: UniverEditorOptions = {}, before?: (h: Headless) => void, formula = true): Side {
    const h = w.univer(placeholder(), { formula });
    before?.(h);
    const ed = w.editor(h, { undo: 'any', ...opts });
    ed.load(cloneBook(book));
    return { h, ed, name };
}

export function pass(from: Side, ...to: Side[]): Op[] {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops;
}

/** The engines at rest within `ms` of the wall clock. */
export async function restWithin(hs: readonly Headless[], ms = 8000): Promise<boolean> {
    const t0 = Date.now();
    for (;;) {
        if (await engineSettled(hs, 40)) return true;
        if (Date.now() - t0 > ms) return false;
    }
}

/** The sides against each other and against the oracle's fresh Univer of the first's model, at its stable result. */
export async function compareSides(w: World, sides: readonly Side[], ids: string): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    let o: Headless;
    try {
        o = (await stableFresh(cloneBook(sides[0]!.ed.model))).h;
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

export type Place = 'first' | 'beforeEngine' | 'beforeFirst' | 'afterCapture';
/**
 * A host listener at `place` that throws once armed on mutation `id` (`when`), or on every one with `always`: before every
 * `onCommandExecuted` listener, just before the engine plugin's, before every before-listener, or after capture's.
 */
export function hostThrows(h: Headless, place: Place, id: string, when: (i: Readonly<ICommandInfo>) => boolean = () => true, always = false): { armed: boolean; hit: number } {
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

/** The engine's trigger service of a headless Univer with the formula engine (from Univer's injector). */
export type Trigger = { _started: boolean; _executionInProgress: boolean; start(): void };
export const triggerOf = (h: Headless): Trigger => (h.univer as unknown as { __getInjector(): { get(t: unknown): unknown } }).__getInjector().get(FormulaCalculationTriggerService) as Trigger;

/** `performance.now` replaced by a clock of the test's own, from `t0`, until `restore` (the wall clock, `Date.now`, stays). */
export function fakeNow(t0 = 1_000_000): { advance(ms: number): void; now(): number; restore(): void } {
    let t = t0;
    const own = Object.getOwnPropertyDescriptor(performance, 'now');
    Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => t });
    return {
        advance: (ms) => void (t += ms),
        now: () => t,
        restore: () => {
            if (own) Object.defineProperty(performance, 'now', own);
            else delete (performance as unknown as { now?: unknown }).now;
        },
    };
}

/** Counts the full calculations asked of the engine (`TRIGGER_CALCULATION` with `forceCalculation`) while `on`. */
export function forcedCounter(w: World, h: Headless, trigger: string): { n: number; on: boolean } {
    const c = { n: 0, on: false };
    const sub = h.commands.beforeCommandExecuted((i) => {
        if (c.on && i.id === trigger && (i.params as { forceCalculation?: unknown } | undefined)?.forceCalculation) c.n++;
    });
    w.later(() => sub.dispose());
    return c;
}
