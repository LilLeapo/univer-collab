/**
 * Round 20 of the Univer adapters (docs/reviews/2026-12-16-r20-triage-adapters.md): the findings of reviewers A and B
 * (docs/reviews/2026-12-16-impl-r20-adapters-a.md, -b.md) that concern what a host's listener cuts short and a parked
 * editor:
 *
 *  - R20A-A1 and its family (REQ-AD207, REQ-AD209, ASM-AD149 to ASM-AD151): a host's `onCommandExecuted` listener ordered
 *    before the engine's trigger service (subscribed before the plugins are registered, or from a host plugin registered
 *    before the engine's) throws on a local edit, so the trigger service never turns it into the engine's work; or on a
 *    calculation's end, so the trigger service counts the calculation as going on for good; or a host's before-listener
 *    ordered before capture's cancels a calculation's start. The author, another client and a fresh Univer of the model
 *    show the same at rest, or the author reports the engine stuck (`onStuck`); and the engine's results cut off by Univer's
 *    own cancellation (REQ-AD212): computed again once, reported when cut off again. The cost of a host's throw is one
 *    full calculation more, or one reload (LIM-AD69, 10 LIM-229);
 *  - R20A-B1 (REQ-AD210): a parked editor drops no array state without the full calculation that puts it back;
 *  - R20A-B4 (REQ-AD199, B's c06): a structure mutation whose report is late, not skipped, has its work done once.
 */
import type { ICommandInfo } from '@univerjs/core';
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { CustomCommandExecutionError, RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import {
    InsertColCommand, InsertRowCommand, MoveColsCommand, MoveRangeCommand, MoveRowsCommand, RemoveColCommand, RemoveRowCommand, ReorderRangeCommand,
    SetRangeValuesCommand, SetRowHiddenCommand, SetSpecificRowsVisibleCommand, SetWorksheetOrderCommand,
} from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless, shownCell } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor } from '../src/index';
import { CALCULATION_NOTIFICATION, CALCULATION_START, SET_ARRAYS, TRIGGER_CALCULATION } from '../src/univer/engine';

/** the engine's results (`CALCULATION_RESULT` of `engine.ts`, written out so that the old code's run of this file has it too) */
const CALCULATION_RESULT = 'formula.mutation.set-formula-calculation-result';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) {
        try {
            x.dispose();
        } catch {
            // disposed already
        }
    }
});

interface Side {
    h: Headless;
    ed: UniverEditor;
    name: string;
}

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function joiner(book: Book, name: string, opts: UniverEditorOptions = {}, before?: (h: Headless) => void): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name };
}

function pass(from: Side, ...to: Side[]): Op[] {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops;
}

const rest = (...sides: Array<{ h: Headless }>): Promise<boolean> => engineSettled(sides.map((s) => s.h), 4000);
const turn = () => new Promise<void>((r) => setTimeout(r, 0));
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The sides against each other and against a fresh Univer of the first one's model, run to its stable result. */
async function compareSides(sides: Side[], max = 4): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
    const { h: o, run } = await stableFresh(cloneBook(sides[0]!.ed.model));
    open.push(o);
    if (!run.converged) out.push(`(oracle: ${run.passes} passes, not converged)`);
    const os = shownState(o);
    for (const [i, s] of sides.entries()) {
        if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), max)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
        for (const d of shownDiff(os, shownState(s.h), max)) out.push(`stable~${s.name} ${d}`);
    }
    return out;
}

/**
 * Tab1 (s1): A1:A6 1..6, B1 1, formulas in F1..F9 (each reads what one kind of edit changes: a value, a range, the rows
 * shown, another sheet, a moved cell, a three-dimensional span, a sheet's order); Tab2 (s2): A1:A3 1..3, B1 10; Tab3 (s3):
 * B1 100. Order s1, s2, s3.
 */
function book(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 } };
    d[0]![1] = { v: 1, t: 2 };
    ['=A1+1', '=SUM(A1:A6)', '=SUBTOTAL(109,A1:A6)', '=SUM(Tab2!A1:A3)', '=COUNT(H1:H6)', '=SUM(Tab1:Tab2!B1)', '=SUM(Tab2:Tab3!B1)', '=SUM(Tab2!A:A)'].forEach((f, i) => ((d[i] ??= {})[5] = { f }));
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 10, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 10, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } } } as never));
    b.sheets.set('s3', extractSheet({ name: 'Tab3', rowCount: 8, columnCount: 6, cellData: { 0: { 1: { v: 100, t: 2 } } } } as never));
    b.order.push('s1', 's2', 's3');
    return b;
}

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const ex = (s: Side, id: string, params?: Record<string, unknown>) => s.h.commands.executeCommand(id, params ? { unitId: s.h.unitId, ...params } : undefined);
const write = (s: Side) => ex(s, SetRangeValuesCommand.id, { subUnitId: 's1', range: range(0, 0, 0, 0), value: { 0: { 0: { v: 5, t: 2 } } } });
const isEnd = (i: Readonly<ICommandInfo>) => typeof (i.params as { functionsExecutedState?: unknown } | undefined)?.functionsExecutedState === 'number';

type Place = 'first' | 'beforeEngine' | 'beforeFirst' | 'afterCapture';
/**
 * A host's listener that throws once on the next execution of `id` (and `when`), at a place a host can take among Univer's
 * listeners (ASM-AD149): `first`, the first `onCommandExecuted` listener (one subscribed on the command service before the
 * plugins are registered); `beforeEngine`, just before the engine plugin's first `onCommandExecuted` listener (a host plugin
 * registered before the engine's, subscribing in its `onReady`); `beforeFirst`, the first before-listener (subscribed
 * before the plugins), and `afterCapture`, a before-listener after capture's two (subscribed after the editor attached):
 * those cancel the execution (ASM-AD150). An engine mutation gets Univer's own cancellation, which its unawaited calls
 * swallow (core 1.6.3 `executeCommand`); an edit a plain error, which reaches the command's caller.
 */
function hostThrows(h: Headless, place: Place, id: string, when: (i: Readonly<ICommandInfo>) => boolean = () => true): { armed: boolean; hit: number } {
    const state = { armed: false, hit: 0 };
    const cs = h.commands as unknown as { _commandExecutedListeners: unknown[]; _beforeCommandExecutionListeners: unknown[] };
    const engine = id.startsWith('formula.mutation.');
    const listener = (info: Readonly<ICommandInfo>) => {
        if (!state.armed || info.id !== id || !when(info)) return;
        state.armed = false;
        state.hit++;
        throw engine ? new CustomCommandExecutionError('a host listener\'s bug') : new Error('a host listener\'s bug');
    };
    if (place === 'beforeFirst') cs._beforeCommandExecutionListeners.unshift(listener);
    else if (place === 'afterCapture') cs._beforeCommandExecutionListeners.push(listener);
    else if (place === 'first') cs._commandExecutedListeners.unshift(listener);
    else {
        // the engine plugin's listeners come right after the sheets plugin's starting ones; its first is the other-formula
        // results' (engine-formula 1.6.3 16818), which reads `unitOtherData`
        const at = cs._commandExecutedListeners.findIndex((f) => String(f).includes('unitOtherData'));
        expect(at, 'the engine plugin\'s first listener').toBeGreaterThan(0);
        cs._commandExecutedListeners.splice(at, 0, listener);
    }
    return state;
}

interface Kind {
    name: string;
    mutation: string;
    setup?: (s: Side) => Promise<unknown>;
    run: (s: Side) => Promise<unknown>;
}
/** The kinds of edit whose report cut off before the trigger service left the author's formulas as they were (the family probe). */
const KINDS: Kind[] = [
    { name: 'a value typed into A1', mutation: 'sheet.mutation.set-range-values', run: write },
    { name: 'a value typed into Tab2!A1', mutation: 'sheet.mutation.set-range-values', run: (s) => ex(s, SetRangeValuesCommand.id, { subUnitId: 's2', range: range(0, 0, 0, 0), value: { 0: { 0: { v: 9, t: 2 } } } }) },
    { name: 'A1 moved to H1', mutation: 'sheet.mutation.move-range', run: (s) => ex(s, MoveRangeCommand.id, { fromRange: range(0, 0, 0, 0), toRange: range(0, 0, 7, 7) }) },
    { name: 'row 2 hidden', mutation: 'sheet.mutation.set-row-hidden', run: (s) => ex(s, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [range(1, 1, 0, 9)] }) },
    { name: 'row 2 shown again', mutation: 'sheet.mutation.set-row-visible', setup: (s) => ex(s, SetRowHiddenCommand.id, { subUnitId: 's1', ranges: [range(1, 1, 0, 9)] }), run: (s) => ex(s, SetSpecificRowsVisibleCommand.id, { subUnitId: 's1', ranges: [range(1, 1, 0, 9)] }) },
    { name: 'A1:A3 sorted', mutation: 'sheet.mutation.reorder-range', run: (s) => ex(s, ReorderRangeCommand.id, { subUnitId: 's1', range: range(0, 2, 0, 0), order: { 0: 2, 2: 0 } }) },
    { name: 'a typed value undone', mutation: 'sheet.mutation.set-range-values', setup: write, run: (s) => ex(s, UndoCommand.id) },
    { name: 'a typed value redone', mutation: 'sheet.mutation.set-range-values', setup: async (s) => { await write(s); await ex(s, UndoCommand.id); }, run: (s) => ex(s, RedoCommand.id) },
    { name: 'Tab3 moved between Tab1 and Tab2 (a three-dimensional span changes)', mutation: 'sheet.mutation.set-worksheet-order', run: (s) => ex(s, SetWorksheetOrderCommand.id, { subUnitId: 's3', order: 1 }) },
];

/** f01's shape: the author's host listener throws on the edit; the author, another client and a fresh Univer at rest. */
async function cutOff(place: Place, k: Kind): Promise<{ diffs: string[]; hit: number }> {
    let host = { armed: false, hit: 0 };
    const A = joiner(book(), 'A', {}, place === 'first' ? (h) => void (host = hostThrows(h, 'first', k.mutation)) : undefined);
    if (place !== 'first') host = hostThrows(A.h, place, k.mutation);
    const B = joiner(book(), 'B');
    await rest(A, B);
    if (k.setup) {
        await k.setup(A);
        await rest(A, B);
        pass(A, B);
        await rest(A, B);
    }
    host.armed = true;
    try {
        await k.run(A);
    } catch {
        // the host listener's exception reaches the command's caller; the edit stays, captured (REQ-AD151)
    }
    host.armed = false;
    await turn();
    await turn();
    pass(A, B);
    await rest(A, B);
    return { diffs: await compareSides([A, B]), hit: host.hit };
}

describe('R20A-A1: a host\'s onCommandExecuted listener ordered before the engine\'s trigger service throws on a local edit [REQ-AD207, REQ-AD151, ASM-AD149]', () => {
    for (const place of ['first', 'beforeEngine'] as const) {
        for (const k of KINDS) {
            it(`${place}: ${k.name}: the author, another client and a fresh Univer show the same at rest`, async () => {
                const r = await cutOff(place, k);
                expect(r.hit, 'the host listener threw').toBe(1);
                expect(r.diffs).toEqual([]);
            }, 60_000);
        }
    }
    it('one full calculation for the edits of one lapse whose reports were cut off, none when the report came', async () => {
        let host = { armed: false, hit: 0 };
        const A = joiner(book(), 'A', {}, (h) => void (host = hostThrows(h, 'first', 'sheet.mutation.set-range-values')));
        await rest(A);
        A.ed.flush();
        let forced = 0;
        A.h.commands.beforeCommandExecuted((i) => {
            if (i.id === TRIGGER_CALCULATION && (i.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) forced++;
        });
        await write(A);
        await turn();
        await rest(A);
        expect(forced, 'no report cut off: the trigger service had the edit').toBe(0);
        host.armed = true;
        try {
            await write(A);
        } catch {
            // the host's bug
        }
        await turn();
        await rest(A);
        expect([host.hit, forced], 'the report cut off: one full calculation').toEqual([1, 1]);
    }, 60_000);
    it('a defined name the host writes alone, its report cut off: capture fails and says so (LIM-9: a mutation with no rule is replicated only from its report)', async () => {
        let host = { armed: false, hit: 0 };
        const A = joiner(book(), 'A', {}, (h) => void (host = hostThrows(h, 'first', 'formula.mutation.set-defined-name')));
        await rest(A);
        A.ed.flush();
        host.armed = true;
        await A.h.commands.executeCommand('formula.mutation.set-defined-name', { unitId: 'wb', id: 'n1', name: 'myName', formulaOrRefString: 'Tab1!$A$1' });
        await turn();
        await turn();
        expect(host.hit).toBe(1);
        expect(() => A.ed.flush()).toThrow(/has no capture rule and was never reported as executed/);
    }, 60_000);
});

/** The engine kinds: a write, and the host's listener throws on one of the calculation's mutations. */
async function engineCut(place: Place, id: string, when?: (i: Readonly<ICommandInfo>) => boolean, opts: UniverEditorOptions = {}, then = true): Promise<{ diffs: string[]; hit: number; stuck: number; forced: number }> {
    let host = { armed: false, hit: 0 };
    let stuck = 0;
    let forced = 0;
    let counting = false;
    const A = joiner(book(), 'A', { stuck: 400, onStuck: () => void stuck++, ...opts }, place === 'first' || place === 'beforeFirst' ? (h) => void (host = hostThrows(h, place, id, when)) : undefined);
    if (place !== 'first' && place !== 'beforeFirst') host = hostThrows(A.h, place, id, when);
    const B = joiner(book(), 'B');
    // the forced full calculations of the author from the write on (the book holds no array: no run follows an edit)
    open.push(A.h.commands.beforeCommandExecuted((i) => {
        if (counting && i.id === TRIGGER_CALCULATION && (i.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) forced++;
    }));
    await rest(A, B);
    host.armed = true;
    counting = true;
    await write(A);
    await turn();
    pass(A, B);
    if (!(await rest(A, B))) await pause(1500);
    host.armed = false;
    // another edit after the calculation: a trigger service that counts the calculation as going on starts no other
    if (then) {
        await ex(A, SetRangeValuesCommand.id, { subUnitId: 's1', range: range(1, 1, 0, 0), value: { 1: { 0: { v: 8, t: 2 } } } });
        await turn();
        pass(A, B);
        if (!(await rest(A, B))) await pause(1500);
    }
    await rest(A, B);
    counting = false;
    return { diffs: await compareSides([A, B]), hit: host.hit, stuck, forced };
}

describe('R20A-A1\'s family: the engine\'s own mutations cut short by a host\'s listener [REQ-AD209, REQ-AD145, ASM-AD150, ASM-AD151]', () => {
    for (const place of ['first', 'beforeEngine', 'afterCapture'] as const) {
        it(`${place}: a calculation's end, then another write: the same at rest, nothing reported (the trigger service is told the end late)`, async () => {
            const r = await engineCut(place, CALCULATION_NOTIFICATION, isEnd);
            expect(r.hit).toBe(1);
            expect(r.diffs).toEqual([]);
            expect(r.stuck, 'no engine stuck').toBe(0);
        }, 60_000);
    }
    it('first: a calculation\'s end, a trigger given that is not of 1.6.3\'s shape: the engine counts as stuck, reported', async () => {
        let host = { armed: false, hit: 0 };
        let stuck = 0;
        const A = joiner(book(), 'A', { stuck: 400, onStuck: () => void stuck++ }, (h) => {
            host = hostThrows(h, 'first', CALCULATION_NOTIFICATION, isEnd);
            // the host gave the engine's reads, and a trigger of no known shape (LIM-AD48)
            (h as { engine?: { trigger?: object } }).engine!.trigger = {};
        });
        await rest(A);
        host.armed = true;
        await write(A);
        await turn();
        await pause(1500);
        await rest(A);
        expect([host.hit, stuck > 0]).toEqual([1, true]);
    }, 60_000);
    it('beforeFirst: a calculation\'s start cancelled before capture\'s before-listener: the engine counts as stuck, reported', async () => {
        const r = await engineCut('beforeFirst', CALCULATION_START, undefined, {}, false);
        expect(r.hit).toBe(1);
        expect(r.stuck, 'onStuck').toBeGreaterThan(0);
    }, 60_000);
    it('beforeFirst: a write, its calculation\'s start not cancelled: nothing reported (control)', async () => {
        const r = await engineCut('beforeFirst', 'no.such.mutation', undefined, {}, false);
        expect([r.hit, r.stuck]).toEqual([0, 0]);
        expect(r.diffs).toEqual([]);
    }, 60_000);
    it('afterCapture: a calculation\'s start cancelled after capture\'s before-listener: the engine counts as stuck, reported', async () => {
        const r = await engineCut('afterCapture', CALCULATION_START, undefined, {}, false);
        expect(r.hit).toBe(1);
        expect(r.stuck).toBeGreaterThan(0);
    }, 60_000);
    it('first: a calculation\'s start cut short: the engine counts as stuck, reported', async () => {
        const r = await engineCut('first', CALCULATION_START, undefined, {}, false);
        expect(r.hit).toBe(1);
        expect(r.stuck).toBeGreaterThan(0);
    }, 60_000);
    for (const place of ['first', 'beforeEngine'] as const) {
        it(`${place}: the results of a calculation cut off (REQ-AD212): computed again once, the same at rest, nothing reported`, async () => {
            const r = await engineCut(place, CALCULATION_RESULT, undefined, {}, false);
            expect(r.hit).toBe(1);
            expect(r.forced, 'computed again: one full calculation').toBe(1);
            expect(r.diffs).toEqual([]);
            expect(r.stuck).toBe(0);
        }, 60_000);
    }
    it('first: the results of every calculation cut off: the engine reported stuck, not a calculation after another (REQ-AD212)', async () => {
        let on = false;
        let hit = 0;
        let stuck = 0;
        let triggers = 0;
        const A = joiner(book(), 'A', { stuck: 400, onStuck: () => void stuck++ }, (h) => {
            (h.commands as unknown as { _commandExecutedListeners: unknown[] })._commandExecutedListeners.unshift((i: Readonly<ICommandInfo>) => {
                if (!on || i.id !== CALCULATION_RESULT) return;
                hit++;
                throw new CustomCommandExecutionError('a host listener\'s bug, every time');
            });
            h.commands.beforeCommandExecuted((i) => {
                if (on && i.id === TRIGGER_CALCULATION) triggers++;
            });
        });
        await rest(A);
        on = true;
        await write(A);
        await turn();
        await rest(A);
        await pause(300);
        await rest(A);
        on = false;
        expect(hit, 'results cut off: the first and the one computed again').toBe(2);
        expect(triggers, 'one calculation asked for').toBe(1);
        expect(stuck, 'reported').toBe(1);
    }, 60_000);
    it('first: the array state of a calculation cut short, then another write: the same at rest, or the engine reported stuck', async () => {
        const r = await engineCut('first', SET_ARRAYS);
        expect(r.hit).toBe(1);
        if (r.diffs.length > 0) expect(r.stuck, `differs (${JSON.stringify(r.diffs)}): reported`).toBeGreaterThan(0);
    }, 60_000);
    it('no host listener, `later` before Univer\'s reports (queueMicrotask): every end\'s report late, not skipped, told the trigger service early does no harm', async () => {
        // the engine executes its start and end with `executeCommand`, whose listeners run a few microtasks after the
        // before-listeners: `lateReports` runs first and tells the trigger service the end; its own listener then finds the
        // calculation over and returns (ASM-AD151); no timer runs in between
        const r = await engineCut('first', 'no.such.mutation', undefined, { later: (fn) => void queueMicrotask(fn) });
        expect([r.hit, r.stuck]).toEqual([0, 0]);
        // a results report that came late is not taken for a cut-off one (REQ-AD212): no full calculation for it
        expect(r.forced, 'forced full calculations').toBe(0);
        expect(r.diffs).toEqual([]);
    }, 60_000);
});

/** B's c07: arrays at A1:A3 and D1:F1, values at A7:B7, a reader at A8; 20 x 8. */
function arrays(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 20, columnCount: 8, cellData: { 0: { 0: { f: '=SEQUENCE(3)' }, 3: { f: '=SEQUENCE(1,3)' } }, 6: { 0: { v: 4, t: 2 }, 1: { v: 5, t: 2 } }, 7: { 0: { f: '=SUM(A7:B7)' } } } } as never));
    b.order.push('s1');
    return b;
}
const ROW = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: 7, rangeType: 1 });
const COL = (c: number) => ({ startRow: 0, endRow: 19, startColumn: c, endColumn: c, rangeType: 2 });
const PARKED: Array<[string, string, Record<string, unknown>]> = [
    ['a row inserted at row 12', InsertRowCommand.id, { subUnitId: 's1', range: ROW(11), direction: 0, cellValue: {} }],
    ['row 15 removed', RemoveRowCommand.id, { subUnitId: 's1', range: ROW(14) }],
    ['a column inserted at column G', InsertColCommand.id, { subUnitId: 's1', range: COL(6), direction: 1, cellValue: {} }],
    ['column H removed', RemoveColCommand.id, { subUnitId: 's1', range: COL(7) }],
    ['row 15 moved before row 14', MoveRowsCommand.id, { subUnitId: 's1', range: ROW(14), fromRange: ROW(14), toRange: ROW(13) }],
    ['row 12 moved above row 1 (the arrays shift)', MoveRowsCommand.id, { subUnitId: 's1', range: ROW(11), fromRange: ROW(11), toRange: ROW(0) }],
    ['column H moved before column G', MoveColsCommand.id, { subUnitId: 's1', range: COL(7), fromRange: COL(7), toRange: COL(6) }],
];
const spill = (h: Headless) => {
    const ws = h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === 'wb').getSheetBySheetId('s1');
    return [shownCell(ws, 0, 0)?.v, shownCell(ws, 1, 0)?.v, shownCell(ws, 2, 0)?.v, shownCell(ws, 0, 3)?.v, shownCell(ws, 0, 4)?.v, shownCell(ws, 0, 5)?.v];
};

async function structureOn(kind: 'bare' | 'live' | 'parked', id: string, params: Record<string, unknown>): Promise<{ spill: unknown[]; forced: number; written: number }> {
    const h = headless(kind === 'bare' ? arrays() : placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    if (kind !== 'bare') {
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        const off = ed.onDirty(() => {});
        ed.load(cloneBook(arrays()));
        await engineSettled([h]);
        if (kind === 'parked') off();
    }
    await engineSettled([h]);
    expect(spill(h), 'before').toEqual([1, 2, 3, 1, 2, 3]);
    let forced = 0;
    h.commands.beforeCommandExecuted((i) => {
        if (i.id === TRIGGER_CALCULATION && (i.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) forced++;
    });
    // the array states written not by the engine's calculation: the formula plugin's own for a structure mutation, and
    // what the editor drops (`dropArraysOf`, REQ-AD192)
    let written = 0;
    h.commands.beforeCommandExecuted((i, o) => {
        if (i.id === SET_ARRAYS && !o?.fromFormula) written++;
    });
    await h.commands.executeCommand(id, { unitId: 'wb', ...params });
    await engineSettled([h]);
    return { spill: spill(h), forced, written };
}

describe('R20A-B1: a structure command on a parked editor drops no array state without its full calculation [REQ-AD210, REQ-AD200, REQ-AD192, REQ-AD147]', () => {
    for (const [what, id, params] of PARKED) {
        it(`${what}: the parked editor shows what a bare Univer and a live editor show, and asks for nothing`, async () => {
            const bare = await structureOn('bare', id, params);
            const live = await structureOn('live', id, params);
            const parked = await structureOn('parked', id, params);
            expect(live.spill).toEqual(bare.spill);
            expect(parked.spill, 'a parked editor shows what a bare Univer shows').toEqual(bare.spill);
            expect(parked.forced, 'forced full calculations on the parked editor').toBe(0);
            expect(parked.written, 'array states written other than by a calculation: as many as on a bare Univer').toBe(bare.written);
        }, 60_000);
    }
    it('column H moved on a parked editor; the place taken back: a run, the arrays whole at rest', async () => {
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        const off = ed.onDirty(() => {});
        ed.load(cloneBook(arrays()));
        await engineSettled([h]);
        off();
        await h.commands.executeCommand(MoveColsCommand.id, { unitId: 'wb', subUnitId: 's1', range: COL(7), fromRange: COL(7), toRange: COL(6) });
        await engineSettled([h]);
        ed.onDirty(() => {});
        await engineSettled([h]);
        expect(spill(h)).toEqual([1, 2, 3, 1, 2, 3]);
        const { h: o } = await stableFresh(cloneBook(ed.model));
        open.push(o);
        expect(shownDiff(shownState(o), shownState(h), 4)).toEqual([]);
    }, 60_000);
});

/** Jan, Feb, Mar, Total (s0 to s3), values in A1:C3 of each, `f` on Total at E9. */
function months(f: string): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    ['Jan', 'Feb', 'Mar', 'Total'].forEach((name, i) => {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) (d[r] ??= {})[c] = { v: (r * 3 + c + 1) * (i + 1), t: 2 };
        if (i === 3) (d[8] ??= {})[4] = { f };
        b.sheets.set(`s${i}`, extractSheet({ name, rowCount: 12, columnCount: 6, cellData: d } as never));
        b.order.push(`s${i}`);
    });
    return b;
}

describe('R20A-B4 (B\'s c06): a structure mutation whose report is late, not skipped, has its work done once [REQ-AD199, REQ-AD151]', () => {
    const LATERS: Array<[string, (fn: () => void) => void]> = [
        ['queueMicrotask (before Univer\'s report, R14A QA4)', (fn) => void queueMicrotask(fn)],
        ['setTimeout 0', (fn) => void setTimeout(fn, 0)],
    ];
    const RUNS: Array<[string, (h: Headless) => Promise<unknown>]> = [
        ['InsertRowCommand', (h) => h.commands.executeCommand(InsertRowCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 5, rangeType: 1 }, direction: 0, cellValue: {} })],
        ['the insert-row mutation alone', (h) => h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 5 } })],
    ];
    for (const [lname, later] of LATERS) {
        for (const [rname, run] of RUNS) {
            it(`later = ${lname}; ${rname}: at most one forced full calculation, the structure record only, the author shows the stable result`, async () => {
                const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
                open.push(h);
                const ed = new UniverEditor(h, { undo: 'any', later });
                open.push(ed);
                ed.onDirty(() => {});
                ed.load(cloneBook(months('=SUM(Jan:Mar!B2)')));
                await engineSettled([h]);
                ed.flush();
                let forced = 0;
                h.commands.beforeCommandExecuted((i) => {
                    if (i.id === TRIGGER_CALCULATION && (i.params as { forceCalculation?: boolean } | undefined)?.forceCalculation) forced++;
                });
                await run(h);
                for (let i = 0; i < 60; i++) await Promise.resolve();
                await pause(5);
                await engineSettled([h]);
                const ops = ed.flush();
                await engineSettled([h]);
                const { h: o } = await stableFresh(cloneBook(ed.model));
                open.push(o);
                expect(shownDiff(shownState(o), shownState(h), 4)).toEqual([]);
                expect(forced, 'forced full calculations: not one more for the late report').toBeLessThanOrEqual(1);
                expect(ops.map((x) => x.t), 'the structure record, no whole-sheet comparison on top').toEqual(['rows.insert']);
            }, 60_000);
        }
    }
});
