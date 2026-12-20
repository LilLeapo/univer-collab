/**
 * Round 15 of the Univer adapters, reviewer B's findings (docs/reviews/2026-12-14-r15-triage-adapters.md).
 *
 * - R15A-B1 (REQ-AD141, REQ-AD165, REQ-AD147): the runtime's place is given up when the last subscriber of `onDirty`
 *   goes, if a subscription since the editor last had none took it or the editor was used since then; asked of the
 *   period of subscriptions, not of the leaving subscriber (B's g02: four cases that failed, two controls; g04).
 * - R15A-B3 (REQ-AD168, REQ-AD81, ASM-AD122): after `dropBeyond` cleared a shared formula's cells beyond a sheet's
 *   counts, Univer holds what the model holds: the members inside that the formula plugin promoted are written back
 *   (B's r01: the eight variants that failed and two controls; r01b; r01d's shape).
 * - R15A-B5 (REQ-AD14): every host callback the editor calls is called in its own `try`, what it throws handed to the
 *   host a microtask later (`onCallbackError`) and never into capture (B's k04: three items; k03's first item; a
 *   subscriber that throws among several; B's QB5: the option `onRefused` throwing; `onUnknown` throwing).
 * - R15A-B8: B's mutants killed only by B's probes, now by tests here (x06's fake command service, x01, y45, p03c, g04,
 *   k06, k07, k08; the ids of the mutants are in the test names), and K53, K58 (over-keeping) pinned as not kept.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { EditRefusal } from '../src/editor';
import { afterEach, describe, expect, it } from 'vitest';
import { CanceledError, CommandType, ICommandService, RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import { AutoFillCommand, SetRangeValuesCommand } from '@univerjs/sheets';
import { applyOps, cloneBook, digestBook, emptyBook, extractSheet, sheetToRaw, tryApplyOps } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, headless, shownOf } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { replicatedState } from '../../testkit/src/sim';
import { readBook, Session, UniverEditor } from '../src/index';
import { hostCall } from '../src/univer/callbacks';
import { ownWrites, watchExecution } from '../src/univer/executing';
import { heldSheets, hideKept, killing, lastScan, MAX_SCAN_STEPS } from '../src/univer/kept';
import { holdsRuntime } from '../src/univer/runtime';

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

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
/** The end of the current task: every microtask (the session's pump, the editor's `later`) has run. */
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1): A1 1, B1 `=A1+1`; 10 rows, 6 columns. */
function small(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1+1' } } } } as never));
    b.order.push('s1');
    return b;
}

function sheetOf(h: Headless, sheet: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}
const shown = (h: Headless, sheet: string, r: number, c: number): unknown => sheetOf(h, sheet)?.getCell(r, c)?.v ?? null;
const failure = (ed: UniverEditor): string | undefined => (ed.capture as unknown as { failure?: { message?: string } }).failure?.message;

describe('R15A-B1: the place after the last subscriber of onDirty [REQ-AD141, REQ-AD165, REQ-AD147, REQ-AD138]', () => {
    /** An editor on a placeholder Univer whose runtime is checked (one collaborative Univer per runtime, REQ-AD138). */
    function side() {
        const h = headless(placeholder(), { formula: true, checkRuntime: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        return { h, ed };
    }
    function secondAttaches(): string {
        try {
            const B = side();
            B.ed.onDirty(() => undefined);
            B.ed.load(cloneBook(small()));
            return 'attached';
        } catch (e) {
            return `refused: ${(e as { code?: string }).code}`;
        }
    }

    it('control: one subscriber, the editor used: the place is given up, a second editor attaches', () => {
        const A = side();
        const off = A.ed.onDirty(() => undefined);
        A.ed.load(cloneBook(small()));
        off();
        expect(holdsRuntime(A.ed)).toBe(false);
        expect(secondAttaches()).toBe('attached');
    });

    it('a parked editor: A takes the place again, B subscribes after; A leaves, then B: the place is given up (B\'s g02)', () => {
        const A = side();
        const first = A.ed.onDirty(() => undefined);
        A.ed.load(cloneBook(small()));
        first();
        expect(holdsRuntime(A.ed), 'parked').toBe(false);
        const offA = A.ed.onDirty(() => undefined);
        expect(holdsRuntime(A.ed), 'took it again').toBe(true);
        const offB = A.ed.onDirty(() => undefined);
        offA();
        expect(holdsRuntime(A.ed), 'B still subscribed').toBe(true);
        offB();
        expect(holdsRuntime(A.ed), 'the last one left').toBe(false);
    });

    it('an attached editor: A subscribes, the editor is used, B subscribes; A leaves, then B: the place is given up (B\'s g02)', () => {
        const A = side();
        const offA = A.ed.onDirty(() => undefined);
        A.ed.load(cloneBook(small()));
        const offB = A.ed.onDirty(() => undefined);
        offA();
        offB();
        expect(holdsRuntime(A.ed)).toBe(false);
    });

    it('the consequence: after both subscribers left, another editor of this runtime attaches (B\'s g02)', () => {
        const A = side();
        const offA = A.ed.onDirty(() => undefined);
        A.ed.load(cloneBook(small()));
        const offB = A.ed.onDirty(() => undefined);
        offA();
        offB();
        expect(secondAttaches()).toBe('attached');
    });

    it('the common shape: a session subscribes first, a host\'s display second; the session ends first, the host last (B\'s g02)', () => {
        const A = side();
        const session = A.ed.onDirty(() => undefined);
        A.ed.load(cloneBook(small()));
        const host = A.ed.onDirty(() => undefined);
        session();
        host();
        expect(holdsRuntime(A.ed)).toBe(false);
        expect(secondAttaches()).toBe('attached');
    });

    it('control, order: B (late) leaves first, A (who saw the editor used) last: the place is given up', () => {
        const A = side();
        const offA = A.ed.onDirty(() => undefined);
        A.ed.load(cloneBook(small()));
        const offB = A.ed.onDirty(() => undefined);
        offB();
        offA();
        expect(holdsRuntime(A.ed)).toBe(false);
    });

    it('a parked editor subscribes again and unsubscribes with no use: the place is given up again (B\'s g04, mutant D03)', () => {
        const A = side();
        const first = A.ed.onDirty(() => undefined);
        A.ed.load(cloneBook(small()));
        first();
        const again = A.ed.onDirty(() => undefined);
        expect(holdsRuntime(A.ed)).toBe(true);
        again();
        expect(holdsRuntime(A.ed)).toBe(false);
        expect(secondAttaches()).toBe('attached');
    });

    it('control (QA6 as written): an editor that took the place at its attach, a subscriber that took nothing and saw no use: the place stays', () => {
        const A = side();
        A.ed.load(cloneBook(small()));
        const off = A.ed.onDirty(() => undefined);
        off();
        expect(holdsRuntime(A.ed), 'left as the subscription found it').toBe(true);
    });
});

describe('R15A-B3: undo and redo of a shared formula whose master went beyond the sheet [REQ-AD168, REQ-AD81, REQ-AD96, ASM-AD122, ASM-AD30]', () => {
    function start(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { v: 2, t: 2 } } } } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 5, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
        b.order.push('s1', 's2');
        return b;
    }

    interface Run {
        h: Headless;
        ed: UniverEditor;
        server: Book;
        rest: () => Promise<Op[]>;
    }

    /**
     * B's r01: one client; the application writes a formula into Tab2!C5 and fills it to D5:E5 (a shared formula), and
     * removes columns B and C of Tab2 by mutations of its own (outside the undo stack: the master goes beyond the sheet
     * when undo puts the fill back); then the user's undos and redos. `server`: the model built from what was handed out.
     */
    async function prepare(removeCols: boolean): Promise<Run> {
        const server = start();
        const h = headless(start(), { formula: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'structure' });
        open.push(ed);
        open.push({ dispose: ed.onDirty(() => undefined) });
        const rest = async (): Promise<Op[]> => {
            await engineSettled([h]);
            const ops = ed.flush();
            applyOps(server, ops);
            return ops;
        };
        await rest();
        const base = { unitId: h.unitId, subUnitId: 's2' };
        const pending: Array<Promise<unknown>> = [];
        pending.push(Promise.resolve(h.commands.executeCommand(SetRangeValuesCommand.id, { ...base, range: at(4, 2), value: { f: "='Tab1'!B1*2" } })));
        pending.push(Promise.resolve(h.commands.executeCommand(AutoFillCommand.id, { ...base, sourceRange: at(4, 2), targetRange: range(4, 4, 3, 4), applyType: 'SERIES' })));
        if (removeCols) {
            h.commands.syncExecuteCommand('sheet.mutation.remove-col', { ...base, range: range(0, 7, 1, 1) });
            h.commands.syncExecuteCommand('sheet.mutation.remove-col', { ...base, range: range(0, 7, 2, 2) });
        }
        await Promise.all(pending);
        await rest();
        return { h, ed, server, rest };
    }

    function differs(run: Run): string[] {
        if (replicatedState(readBook(run.h)) === replicatedState(run.server)) return [];
        const hs = readBook(run.h).sheets.get('s2')!;
        const ss = run.server.sheets.get('s2')!;
        const cell = (s: typeof hs, r: number, c: number) => JSON.stringify(s.cells.get(r)?.get(c) ?? null);
        const out: string[] = [];
        for (let r = 0; r < 8; r++) for (let c = 0; c < 6; c++) if (cell(hs, r, c) !== cell(ss, r, c)) out.push(`(${r},${c}) Univer ${cell(hs, r, c)} vs model ${cell(ss, r, c)}`);
        return out.length ? out : ['(outside the printed cells)'];
    }

    const VARIANTS: Array<[removeCols: boolean, undos: number, redos: number, mix: 'undo-first' | 'redo-after']> = [
        // the eight that failed on round 14's code (B's logs/r01.log)
        [true, 1, 1, 'undo-first'], [true, 1, 1, 'redo-after'], [true, 2, 1, 'redo-after'], [true, 2, 2, 'redo-after'],
        [true, 3, 2, 'redo-after'], [true, 3, 3, 'redo-after'], [true, 4, 3, 'redo-after'], [true, 4, 4, 'redo-after'],
        // controls
        [true, 0, 0, 'undo-first'], [false, 2, 2, 'redo-after'],
    ];
    for (const [removeCols, n, m, mix] of VARIANTS) {
        it(`remove-cols ${removeCols}, undo ${n}, redo ${m}, ${mix}: Univer holds what the operations handed out build (B's r01)`, async () => {
            const run = await prepare(removeCols);
            const undo = async () => {
                await run.h.commands.executeCommand(UndoCommand.id);
                await run.rest();
            };
            const redo = async () => {
                await run.h.commands.executeCommand(RedoCommand.id);
                await run.rest();
            };
            if (mix === 'undo-first') {
                for (let i = 0; i < n; i++) await undo();
                for (let i = 0; i < m; i++) await redo();
            } else {
                for (let i = 0; i < Math.max(n, m); i++) {
                    if (i < n) await undo();
                    if (i < m) await redo();
                }
            }
            await run.rest();
            expect(differs(run)).toEqual([]);
            expect(replicatedState(run.ed.model), 'the editor\'s copy is the model').toBe(replicatedState(run.server));
        }, 60_000);
    }

    it('after fill, two removals, undo, redo: Univer, the editor\'s copy and the model agree, and it shows what a fresh Univer of the model shows (B\'s r01b)', async () => {
        const run = await prepare(true);
        await run.h.commands.executeCommand(UndoCommand.id);
        await run.rest();
        await run.h.commands.executeCommand(RedoCommand.id);
        await run.rest();
        expect(differs(run)).toEqual([]);
        expect(replicatedState(run.ed.model)).toBe(replicatedState(run.server));
        const fresh = headless(run.server, { formula: true });
        open.push(fresh);
        expect(await engineSettled([run.h, fresh])).toBe(true);
        expect(JSON.stringify((shownOf(run.h) as Record<string, unknown>).s2)).toBe(JSON.stringify((shownOf(fresh) as Record<string, unknown>).s2));
    }, 60_000);

    it('r01d\'s shape: the formula plugin promotes a member of the group inside the sheet with its own write; the adapters write it back, and nothing more is handed out', async () => {
        const run = await prepare(true);
        const trace: Array<{ own: boolean; cell: unknown }> = [];
        const sub = run.h.commands.onCommandExecuted((info, options) => {
            if (info.id !== 'sheet.mutation.set-range-values') return;
            const p = info.params as { subUnitId?: string; cellValue?: Record<number, Record<number, unknown>> };
            if (p.subUnitId !== 's2' || p.cellValue?.[4]?.[2] === undefined) return;
            trace.push({ own: !!(options as { onlyLocal?: boolean } | undefined)?.onlyLocal, cell: p.cellValue[4][2] });
        });
        open.push(sub);
        await run.h.commands.executeCommand(UndoCommand.id);
        await run.rest();
        await run.h.commands.executeCommand(RedoCommand.id);
        await run.rest();
        const promoted = trace.findIndex((t) => t.own && typeof (t.cell as { f?: unknown }).f === 'string');
        expect(promoted, 'the plugin\'s own write gave C5 a formula (ASM-AD122)').toBeGreaterThanOrEqual(0);
        const last = trace.at(-1)!;
        const f = (last.cell as { f?: unknown }).f;
        expect([last.own, typeof f === 'string' && f !== ''], 'the last write to C5 is the adapters\' write-back, without the formula').toEqual([false, false]);
        expect(differs(run)).toEqual([]);
        expect(await run.rest(), 'nothing more handed out').toEqual([]);
    }, 60_000);
});

describe('R15A-B5: host callbacks that throw [REQ-AD14, REQ-AD59, REQ-AD82]', () => {
    function doc(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
        b.order.push('s1');
        return b;
    }

    function side(opts: ConstructorParameters<typeof UniverEditor>[1] = {}) {
        const h = headless(placeholder(), { formula: false, checkRuntime: false });
        open.push(h);
        const errors: unknown[] = [];
        const ed = new UniverEditor(h, { undo: 'any', onCallbackError: (e) => void errors.push(e), ...opts });
        open.push(ed);
        ed.load(cloneBook(doc()));
        return { h, ed, errors };
    }
    const typed = (h: Headless, r: number, c: number, v: number) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(r, c), value: { v, t: 2 } });
    const typedValue = (h: Headless, r: number, c: number, value: object) => h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: at(r, c), value });

    async function run(order: 'none' | 'after' | 'before') {
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => cloneBook(doc()), room: { clientId: (key: string) => key }, now: () => clock.t });
        const net = new Net(hub);
        const errors: unknown[] = [];
        let calls = 0;
        const mk = (name: string, withHost: boolean) => {
            const h = headless(placeholder(), { formula: false });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'never', onCallbackError: (e) => void errors.push(e) });
            open.push(ed);
            const host = () => {
                calls++;
                throw new Error('a status display');
            };
            if (withHost && order === 'before') open.push({ dispose: ed.onDirty(host) });
            let k = 0;
            const session = new Session({ unit: 'doc', editor: ed, connect: net.connector(name), clock, random: () => 0.5, newKey: () => `${name}#${k++}`, firstSeq: () => 0 });
            const resyncs: string[] = [];
            session.on('resync', (i) => void resyncs.push(String((i as { reason?: string }).reason)));
            session.start();
            open.push({ dispose: () => session.close() });
            if (withHost && order === 'after') open.push({ dispose: ed.onDirty(host) });
            return { h, ed, resyncs };
        };
        const A = mk('A', order !== 'none');
        const B = mk('B', false);
        const spin = async (n: number) => {
            for (let i = 0; i < n; i++) {
                await net.settle();
                clock.advance(200);
                await endOfTask();
            }
        };
        await spin(8);
        const results: unknown[] = [];
        for (let i = 0; i < 5; i++) {
            results.push(await A.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(2 + i, 1), value: { v: 100 + i, t: 2 } }));
            await spin(4);
        }
        await spin(12);
        return { results, resyncs: A.resyncs, a: [0, 1, 2, 3, 4].map((i) => shown(A.h, 's1', 2 + i, 1)), b: [0, 1, 2, 3, 4].map((i) => shown(B.h, 's1', 2 + i, 1)), calls, errors };
    }

    for (const order of ['none', 'after', 'before'] as const) {
        it(`${order === 'none' ? 'control: no subscriber that throws' : `a subscriber that throws, subscribed ${order} the session`}: five typed values reach client B, A does not reload (B's k04)`, async () => {
            const r = await run(order);
            expect(r.results, 'each typed value returned true').toEqual([true, true, true, true, true]);
            expect(r.b, 'B shows the five values').toEqual([100, 101, 102, 103, 104]);
            expect(r.a).toEqual([100, 101, 102, 103, 104]);
            expect(r.resyncs, 'A did not reload').toEqual([]);
            expect(r.errors.length, 'each throw handed to the host').toBe(r.calls);
            if (order !== 'none') expect(r.calls).toBeGreaterThan(0);
        }, 60_000);
    }

    it('a subscriber that throws: the others are told, capture does not fail, the value is handed out once (B\'s k03, first item)', async () => {
        const { h, ed, errors } = side();
        let told = 0;
        const off1 = ed.onDirty(() => {
            throw new Error('host callback');
        });
        const off2 = ed.onDirty(() => void told++);
        expect(typed(h, 1, 1, 7)).toBe(true);
        await endOfTask();
        const ops = ed.flush();
        off1();
        off2();
        expect(told).toBeGreaterThan(0);
        expect(failure(ed)).toBeUndefined();
        expect(JSON.stringify(ops).match(/"v":7/g)?.length).toBe(1);
        expect(errors.map((e) => (e as Error).message)).toEqual(Array(errors.length).fill('host callback'));
        expect(errors.length).toBeGreaterThan(0);
    });

    it('a subscriber that throws among three: the first and the third are told; the error reaches the host a microtask later, never during the command', async () => {
        const { h, ed, errors } = side();
        const calls: string[] = [];
        ed.onDirty(() => void calls.push('first'));
        ed.onDirty(() => {
            calls.push('second');
            throw new Error('second');
        });
        ed.onDirty(() => void calls.push('third'));
        expect(typed(h, 1, 1, 7)).toBe(true);
        const during = errors.length;
        await endOfTask();
        expect(during, 'nothing handed over synchronously').toBe(0);
        expect(calls.slice(0, 3)).toEqual(['first', 'second', 'third']);
        expect(errors.length).toBe(calls.filter((c) => c === 'second').length);
        expect(failure(ed)).toBeUndefined();
        expect(JSON.stringify(ed.flush())).toContain('"v":7');
    });

    it('two plain subscribers are both told by one typed value (B\'s k07, mutant D07)', async () => {
        const { h, ed } = side();
        const calls: string[] = [];
        ed.onDirty(() => void calls.push('A'));
        ed.onDirty(() => void calls.push('B'));
        typed(h, 1, 1, 7);
        await endOfTask();
        expect(calls.filter((c) => c === 'A').length).toBeGreaterThan(0);
        expect(calls.filter((c) => c === 'B').length).toBeGreaterThan(0);
    });

    it('A unsubscribes B in its callback: that notification still reaches B (the set copied before the call), the next ones do not (B\'s k08, mutant D06)', async () => {
        const { h, ed } = side();
        const calls: string[] = [];
        let offB: () => void = () => undefined;
        ed.onDirty(() => {
            calls.push('A');
            offB();
        });
        offB = ed.onDirty(() => void calls.push('B'));
        typed(h, 1, 1, 7);
        await endOfTask();
        typed(h, 2, 1, 8);
        await endOfTask();
        expect(calls.slice(0, 2)).toEqual(['A', 'B']);
        expect(calls.slice(2).includes('B')).toBe(false);
    });

    it('the option onRefused throws: the subscribers of onRefused still hear the refusal (B\'s QB5); the error reaches the host', async () => {
        const { h, ed, errors } = side({
            onRefused: () => {
                throw new Error('the option');
            },
        });
        const heard: EditRefusal[] = [];
        ed.onRefused((r) => void heard.push(r));
        let result: unknown;
        try {
            result = h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId: h.unitId, subUnitId: 's1', rowCount: 0 });
        } catch (e) {
            result = e;
        }
        await endOfTask();
        expect(result, 'refused').not.toBe(true);
        expect(heard.map((r) => r.mutation)).toEqual(['sheet.mutation.set-worksheet-row-count']);
        expect(errors.map((e) => (e as Error).message)).toEqual(['the option']);
        expect(failure(ed)).toBeUndefined();
    });

    it('onUnknown throws: the mutation is replicated as exclusive all the same, capture does not fail, the error reaches the host', async () => {
        const { h, ed, errors } = side({
            onUnknown: () => {
                throw new Error('onUnknown');
            },
        });
        const id = 'app.mutation.r15-unknown';
        open.push(h.commands.registerCommand({ id, type: CommandType.MUTATION, handler: () => true }));
        expect(h.commands.syncExecuteCommand(id, { unitId: h.unitId, subUnitId: 's1', what: 1 })).toBe(true);
        await endOfTask();
        expect(failure(ed)).toBeUndefined();
        expect(ed.flush().map((o) => o.t)).toEqual(['exclusive']);
        expect(errors.map((e) => (e as Error).message)).toEqual(['onUnknown']);
    });

    it('onStuck throws: the engine-stuck verdict stands, the error reaches the host by onCallbackError, never as an uncaught error', async () => {
        // the stuck engine of LIM-AD47 (2): `of` without the engine's reads, a formula the engine never ends typed
        const h = headless(placeholder(), { formula: true });
        open.push(h);
        const errors: unknown[] = [];
        const ed = UniverEditor.of(h.univer, h.unitId, {
            undo: 'any',
            stuck: 300,
            onStuck: () => {
                throw new Error('onStuck');
            },
            onCallbackError: (e) => void errors.push(e),
        });
        open.push(ed);
        const b = doc();
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 6, cellData: { 0: { 0: { v: 1, t: 2 } }, 1: { 0: { v: 2, t: 2 } }, 2: { 0: { v: 3, t: 2 } } } } as never));
        // the engine's own exception (the formula's, ASM-AD97) is no rejection of this test's; what onStuck throws, were
        // it thrown, an uncaught exception: listened to apart
        const rejected = (e: unknown) => void e;
        const uncaught: string[] = [];
        const caught = (e: unknown) => void uncaught.push(String((e as Error)?.message ?? e));
        process.on('unhandledRejection', rejected);
        process.on('uncaughtException', caught);
        try {
            ed.load(b);
            expect(await engineSettled([h], 4000)).toBe(true);
            typedValue(h, 5, 3, { f: '=LOOKUP(2,A1:A3,5)' });
            ed.flush();
            await engineSettled([h], 1500);
            typedValue(h, 0, 0, { v: 100, t: 2 });
            try {
                ed.flush();
            } catch {
                // the stuck engine is capture's failure (REQ-AD145)
            }
            await engineSettled([h], 3000);
            await endOfTask();
        } finally {
            process.off('unhandledRejection', rejected);
            process.off('uncaughtException', caught);
        }
        expect([ed.capture.stable.stuck?.code, errors.map((e) => (e as Error).message), uncaught]).toEqual(['engine-stuck', ['onStuck'], []]);
    });

    it('hostCall: a throw is handed to `report` a microtask later; without `report` it is thrown from that microtask, not to the caller', async () => {
        const got: unknown[] = [];
        hostCall(() => {
            throw new Error('x');
        }, (e) => void got.push(e));
        expect(got).toEqual([]);
        await Promise.resolve();
        expect(got.map((e) => (e as Error).message)).toEqual(['x']);
        const queued: Array<() => void> = [];
        const real = globalThis.queueMicrotask;
        globalThis.queueMicrotask = (fn: () => void) => void queued.push(fn);
        try {
            expect(() => hostCall(() => {
                throw new Error('y');
            }, undefined)).not.toThrow();
        } finally {
            globalThis.queueMicrotask = real;
        }
        expect(queued).toHaveLength(1);
        expect(() => queued[0]!()).toThrow('y');
        let ran = 0;
        hostCall(() => void ran++, undefined);
        expect(ran).toBe(1);
    });
});

describe('R15A-B8: watchExecution on a fake command service of 1.6.3\'s shape [REQ-AD158, REQ-AD159, REQ-AD171, ASM-AD109, ASM-AD116, LIM-AD50]', () => {
    const SKIP = 'sheet.command.set-style';
    type Any = any;
    /**
     * Univer 1.6.3's `CommandService` in what the adapters touch (core `lib/es/index.js` 2135–2283): both methods look the
     * call up first (`_attachMutationTrigger`, through the instance), push it on the stack, run the handler through the
     * instance (`_syncExecute`, `_execute`) and pop it; a throw leaves the entry (a command cut short).
     */
    function service() {
        const stack: Array<{ id: string; type: number }> = [];
        const reg = new Map<string, { id: string; type: number; handler: (p: Any) => unknown }>();
        const findLast = <T,>(xs: T[], f: (x: T) => boolean): T | undefined => {
            for (let i = xs.length - 1; i >= 0; i--) if (f(xs[i]!)) return xs[i];
            return undefined;
        };
        const svc: Any = {
            _commandExecutionStack: stack,
            _attachMutationTrigger(command: Any, params: Any) {
                if (command.type !== CommandType.MUTATION || !params) return;
                const c = findLast(stack, (i) => i.type === CommandType.COMMAND);
                if (c) {
                    Object.assign(params, { trigger: c.id });
                    return;
                }
                if ('trigger' in params && params.trigger !== undefined) return;
                const o = findLast(stack, (i) => i.type === CommandType.OPERATION);
                if (o) Object.assign(params, { trigger: o.id });
            },
            _syncExecute(command: Any, params: Any) {
                return command.handler(params);
            },
            async _execute(command: Any, params: Any) {
                return command.handler(params);
            },
            syncExecuteCommand(id: string, params?: Any) {
                const command = reg.get(id)!;
                this._attachMutationTrigger(command, params);
                stack.push({ id, type: command.type });
                const r = this._syncExecute(command, params);
                stack.pop();
                return r;
            },
            async executeCommand(id: string, params?: Any) {
                const command = reg.get(id)!;
                this._attachMutationTrigger(command, params);
                stack.push({ id, type: command.type });
                const r = await this._execute(command, params);
                stack.pop();
                return r;
            },
            add(id: string, type: number, handler: (p: Any) => unknown) {
                reg.set(id, { id, type, handler });
            },
        };
        svc.add('m', CommandType.MUTATION, (p: Any) => ({ trigger: p?.trigger, has: p !== undefined && 'trigger' in p }));
        return svc;
    }
    const cut = (svc: Any, id: string) => {
        svc.add(id, CommandType.COMMAND, () => {
            throw new Error('cut short');
        });
        try {
            svc.syncExecuteCommand(id, {});
        } catch {
            // cut short: Univer's stack keeps its entry
        }
    };

    it('X05: a stale style command on the stack, an operation executes a mutation: its trigger is the operation\'s id', () => {
        const svc = service();
        expect(watchExecution(svc, () => false)).toBeDefined();
        cut(svc, SKIP);
        svc.add('op', CommandType.OPERATION, () => svc.syncExecuteCommand('m', {}));
        expect(svc.syncExecuteCommand('op', {}).trigger).toBe('op');
    });
    it('X06: the caller\'s own trigger of the style kind, an operation executes the mutation: the caller\'s stays', () => {
        const svc = service();
        watchExecution(svc, () => false);
        svc.add('op', CommandType.OPERATION, () => svc.syncExecuteCommand('m', { trigger: SKIP }));
        expect(svc.syncExecuteCommand('op', {}).trigger).toBe(SKIP);
    });
    it('X07: a style command executes a mutation after a command cut short inside it: the trigger is the style command\'s', () => {
        const svc = service();
        watchExecution(svc, () => false);
        svc.add(SKIP, CommandType.COMMAND, () => {
            cut(svc, 'bad');
            return svc.syncExecuteCommand('m', {});
        });
        expect(svc.syncExecuteCommand(SKIP, {}).trigger).toBe(SKIP);
    });
    it('X12: a lone mutation after a style command cut short has no `trigger` property', () => {
        const svc = service();
        watchExecution(svc, () => false);
        cut(svc, SKIP);
        expect(svc.syncExecuteCommand('m', {}).has).toBe(false);
    });
    it('X03: a command (no mutation) called inside another, a trigger of the style kind in its parameters: they stay as they are', () => {
        const svc = service();
        watchExecution(svc, () => false);
        svc.add('inner', CommandType.COMMAND, (p: Any) => p.trigger);
        svc.add('outer', CommandType.COMMAND, () => svc.syncExecuteCommand('inner', { trigger: SKIP }));
        expect(svc.syncExecuteCommand('outer', {})).toBe(SKIP);
    });
    it('X17: one of the methods cannot be wrapped (a setter that ignores the write): nothing is followed, and what was wrapped is put back', () => {
        for (const key of ['syncExecuteCommand', 'executeCommand', '_syncExecute', '_execute']) {
            const svc = service();
            const before = Object.fromEntries(['_attachMutationTrigger', 'syncExecuteCommand', 'executeCommand', '_syncExecute', '_execute'].map((k) => [k, svc[k]]));
            const fixed = svc[key];
            Object.defineProperty(svc, key, { get: () => fixed, set: () => undefined, configurable: true });
            expect(watchExecution(svc, () => false), key).toBeUndefined();
            for (const [k, f] of Object.entries(before)) expect(svc[k] === f, `${key}: ${k} put back`).toBe(true);
        }
    });
    it('a service without `_syncExecute` (not 1.6.3\'s shape): nothing is followed, nothing left wrapped (LIM-AD50)', () => {
        const svc = service();
        delete svc._syncExecute;
        const lookup = svc._attachMutationTrigger;
        expect(watchExecution(svc, () => false)).toBeUndefined();
        expect(svc._attachMutationTrigger).toBe(lookup);
    });
    it('X18: `executorOf` of parameters the adapters did not see, inside a command: undefined', () => {
        const svc = service();
        const ex = watchExecution(svc, () => false)!;
        svc.add('c', CommandType.COMMAND, () => ex.executorOf({}));
        expect(svc.syncExecuteCommand('c', {})).toBeUndefined();
    });
    it('X13: another wrapper put over ours; the end does not take it away', () => {
        const svc = service();
        const ex = watchExecution(svc, () => false)!;
        const ours = svc._attachMutationTrigger;
        const host = function (this: unknown, c: Any, p: Any) {
            return ours.call(this, c, p);
        };
        svc._attachMutationTrigger = host;
        ex.off();
        expect(svc._attachMutationTrigger).toBe(host);
    });
    it('X14, X15: another wrapper over ours, then the end: what is left of ours is inert (the stale trigger stays, Univer\'s own)', () => {
        const svc = service();
        const ex = watchExecution(svc, () => false)!;
        const ours = svc._attachMutationTrigger;
        svc._attachMutationTrigger = function (this: unknown, c: Any, p: Any) {
            return ours.call(this, c, p);
        };
        ex.off();
        cut(svc, SKIP);
        expect(svc.syncExecuteCommand('m', {}).trigger).toBe(SKIP);
    });
    it('the handler phase (REQ-AD171): a mutation from a command\'s before-listener counts as executed alone, from its handler as the command\'s', () => {
        const svc = service();
        const ex = watchExecution(svc, () => false)!;
        const seen: Array<[string, string | undefined]> = [];
        const params = { inBefore: {}, inHandler: {} };
        // a before-listener: inside the call, before `_syncExecute`
        const sync = svc.syncExecuteCommand;
        svc.add('c', CommandType.COMMAND, () => svc.syncExecuteCommand('m', params.inHandler));
        svc.syncExecuteCommand = function (this: Any, id: string, p?: Any) {
            return sync.call(this, id, p);
        };
        const inner = svc._attachMutationTrigger;
        svc._attachMutationTrigger = function (this: Any, command: Any, p: Any) {
            const r = inner.call(this, command, p);
            if (command.id === 'c') svc.syncExecuteCommand('m', params.inBefore);
            return r;
        };
        svc.syncExecuteCommand('c', {});
        seen.push(['before', ex.executorOf(params.inBefore)?.id], ['handler', ex.executorOf(params.inHandler)?.id]);
        expect(seen).toEqual([['before', undefined], ['handler', 'c']]);
    });
    it('an operation inside a command\'s handler (REQ-AD171): a mutation from the operation\'s handler is the command\'s; from the operation\'s before-listener, executed alone', () => {
        const svc = service();
        const ex = watchExecution(svc, () => false)!;
        const params = { inBefore: {}, inHandler: {} };
        svc.add('o', CommandType.OPERATION, () => svc.syncExecuteCommand('m', params.inHandler));
        svc.add('c', CommandType.COMMAND, () => svc.syncExecuteCommand('o', {}));
        const inner = svc._attachMutationTrigger;
        svc._attachMutationTrigger = function (this: Any, command: Any, p: Any) {
            const r = inner.call(this, command, p);
            if (command.id === 'o') svc.syncExecuteCommand('m', params.inBefore);
            return r;
        };
        svc.syncExecuteCommand('c', {});
        expect([ex.executorOf(params.inBefore)?.id, ex.executorOf(params.inHandler)?.id]).toEqual([undefined, 'c']);
    });
    it('REQ-AD167: while the adapters write, a mutation a command\'s handler executes is put to `refuse` as in a command; one nested in an own write the command\'s listener made is not (`inCommand` stops at the own write)', () => {
        const svc = service();
        const calls: Array<[string, boolean]> = [];
        let writing = false;
        const ex = watchExecution(svc, () => writing, (call) => {
            calls.push([call.id, call.inCommand]);
            return undefined;
        })!;
        const own = {};
        ownWrites.add(own);
        svc.add('m2', CommandType.MUTATION, () => true);
        // the adapters' quiet write from inside a command (capture's repair in a listener of the command's mutation)
        svc.add('repairing', CommandType.COMMAND, () => {
            writing = true;
            try {
                return svc.syncExecuteCommand('m', own);
            } finally {
                writing = false;
            }
        });
        // a host's command executing a mutation while the adapters write (a reaction to their write)
        svc.add('host', CommandType.COMMAND, () => svc.syncExecuteCommand('m2', { host: true }));
        const inner = svc._attachMutationTrigger;
        svc._attachMutationTrigger = function (this: Any, command: Any, p: Any) {
            const r = inner.call(this, command, p);
            // a plugin's rewrite from the own write's before-listener
            if (p === own) svc.syncExecuteCommand('m2', {});
            return r;
        };
        svc.syncExecuteCommand('repairing', {});
        writing = true;
        svc.syncExecuteCommand('host', {});
        writing = false;
        expect(calls).toEqual([['m2', false], ['m2', true]]);
        ex.off();
    });
    it('control: a lone mutation after a style command cut short: the trigger is taken off', () => {
        const svc = service();
        watchExecution(svc, () => false);
        cut(svc, SKIP);
        expect(svc.syncExecuteCommand('m', {}).trigger).toBeUndefined();
    });
});

describe('R15A-B8: the commands the formula plugin skips, the merge journal and the late writes, on Univer [REQ-AD159, REQ-AD150, REQ-AD101, ASM-AD110]', () => {
    function doc(extra: Record<number, Record<number, unknown>> = {}): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
        d[0]![5] = { f: '=A1+1' };
        d[1]![5] = { f: '=SUM(A1:A6)' };
        for (const [r, row] of Object.entries(extra)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
        b.order.push('s1');
        return b;
    }
    interface Side {
        h: Headless;
        ed: UniverEditor;
        name: string;
    }
    function joiner(book: Book, name: string, setup?: (h: Headless) => void): Side {
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        setup?.(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        ed.load(cloneBook(book));
        return { h, ed, name };
    }
    const rest = (...sides: Side[]) => engineSettled(sides.map((s) => s.h));
    function pass(from: Side, ...to: Side[]): number {
        const ops = from.ed.flush();
        if (ops.length) for (const t of to) t.ed.apply(ops);
        return ops.length;
    }
    async function compareSides(sides: Side[]): Promise<string[]> {
        const out: string[] = [];
        if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
        const { h: o } = await stableFresh(cloneBook(sides[0]!.ed.model));
        open.push(o);
        const os = shownState(o);
        for (const [i, s] of sides.entries()) {
            if (i > 0) for (const d of shownDiff(shownState(sides[0]!.h), shownState(s.h), 8)) out.push(`${sides[0]!.name}~${s.name} ${d}`);
            for (const d of shownDiff(os, shownState(s.h), 8)) out.push(`stable~${s.name} ${d}`);
        }
        return out;
    }

    const CUT: Record<string, (h: Headless) => Record<string, unknown>> = {
        'sheet.command.set-style': (h) => ({ unitId: h.unitId, subUnitId: 's1', range: at(9, 7), style: { type: 'bl', value: 1 } }),
        'sheet.command.set-border': (h) => ({ unitId: h.unitId, subUnitId: 's1', range: at(9, 7), value: { type: 'all', style: 1, color: { rgb: '#000000' } } }),
        'sheet.command.clear-selection-format': (h) => ({ unitId: h.unitId, subUnitId: 's1', range: at(9, 7), ranges: [at(9, 7)] }),
        'sheet.command.set-range-custom-metadata': (h) => ({ unitId: h.unitId, subUnitId: 's1', range: at(9, 7), customMetadata: { a: 1 } }),
    };
    for (const [id, params] of Object.entries(CUT)) {
        it(`${id} cut short, then the author's own lone value and formula writes: computed on both sides (B's x01; mutants X10, X11)`, async () => {
            const a = joiner(doc(), 'A');
            const b = joiner(doc(), 'B');
            expect(await rest(a, b)).toBe(true);
            let once = true;
            open.push(b.h.commands.beforeCommandExecuted((info) => {
                if (once && info.id === id) {
                    once = false;
                    throw new CanceledError();
                }
            }));
            try {
                b.h.commands.syncExecuteCommand(id, params(b.h));
            } catch {
                // cut short by the host
            }
            const stack = (b.h.commands as unknown as { _commandExecutionStack: Array<{ id: string; type: number }> })._commandExecutionStack.map((x) => x.id);
            expect(stack, 'Univer leaves the command on its stack').toContain(id);
            pass(b, a);
            expect(await rest(a, b)).toBe(true);
            b.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: b.h.unitId, subUnitId: 's1', cellValue: { 0: { 0: { v: 100, t: 2 } }, 3: { 6: { f: '=B1*3' } } } });
            expect(await rest(a, b)).toBe(true);
            pass(b, a);
            expect(await rest(a, b)).toBe(true);
            const f = (s: Side) => [shown(s.h, 's1', 0, 0), shown(s.h, 's1', 0, 5), shown(s.h, 's1', 1, 5), shown(s.h, 's1', 3, 6)];
            expect(f(b)).toEqual([100, 101, 120, 30]);
            expect(f(a)).toEqual(f(b));
        }, 60_000);
    }

    it('a style write on two columns of a row that both before-listeners missed: each column\'s formula computed (A\'s p03 on A1:B1, B\'s p03c, mutant Y40)', async () => {
        const book = () => doc({ 0: { 6: { f: '=ISTEXT(A1)' }, 7: { f: '=ISTEXT(B1)' } } });
        const fired = { n: 0 };
        const A = joiner(book(), 'A', (h) => {
            const first = h.commands.beforeCommandExecuted(() => undefined);
            const second = h.commands.beforeCommandExecuted((info: any) => {
                if (fired.n || !(info.id === 'sheet.mutation.set-range-values' && info.params?.trigger === 'sheet.command.set-style')) return;
                fired.n++;
                first.dispose();
                second.dispose();
            });
        });
        const B = joiner(book(), 'B');
        expect(await rest(A, B)).toBe(true);
        expect(A.h.commands.syncExecuteCommand('sheet.command.set-style', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 1), style: { type: 'n', value: { pattern: '@' } } })).toBe(true);
        expect(fired.n).toBe(1);
        expect(pass(A, B)).toBeGreaterThan(0);
        expect(await rest(A, B)).toBe(true);
        expect([shown(A.h, 's1', 0, 6), shown(A.h, 's1', 0, 7)]).toEqual([shown(B.h, 's1', 0, 6), shown(B.h, 's1', 0, 7)]);
        expect(await compareSides([A, B])).toEqual([]);
    }, 60_000);

    function mergeSide() {
        const R = range;
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 6, mergeData: [R(0, 1, 0, 1), R(4, 5, 0, 1)], cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 5, columnCount: 3 } as never));
        b.order.push('s1', 's2');
        const h = headless(b, { formula: false, checkRuntime: false });
        open.push(h);
        const refused: string[] = [];
        const ed = new UniverEditor(h, { undo: 'any', onRefused: (r) => void refused.push(r.mutation) });
        open.push(ed);
        const register = (id: string, body: (cs: ICommandService) => void) => {
            open.push(h.commands.registerCommand({ id, type: CommandType.COMMAND, handler: (accessor: { get(t: unknown): unknown }) => {
                body(accessor.get(ICommandService) as ICommandService);
                return true;
            } } as never));
        };
        const merges = () => (sheetOf(h, 's1').getMergeData() as Array<{ startRow: number; endRow: number; startColumn: number; endColumn: number }>).map((m) => `${m.startRow}:${m.endRow}:${m.startColumn}:${m.endColumn}`).sort();
        return { h, ed, refused, register, merges };
    }

    it('a command executes two merge mutations on a sheet, then one capture refuses: the merges are those before the command, nothing of it sent (B\'s y45, mutant Y04)', async () => {
        const s = mergeSide();
        const unitId = s.h.unitId;
        s.register('r15.merge-two-then-refused', (cs) => {
            cs.syncExecuteCommand('sheet.mutation.remove-worksheet-merge', { unitId, subUnitId: 's1', ranges: [range(0, 1, 0, 1)] });
            cs.syncExecuteCommand('sheet.mutation.add-worksheet-merge', { unitId, subUnitId: 's1', ranges: [range(8, 9, 0, 1)] });
            cs.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId, subUnitId: 's1', rowCount: 0 });
        });
        const before = s.merges();
        s.h.commands.syncExecuteCommand('r15.merge-two-then-refused', {});
        await Promise.resolve();
        expect(s.merges()).toEqual(before);
        expect(s.ed.flush().map((o) => o.t)).toEqual([]);
        expect(replicatedState(readBook(s.h))).toBe(replicatedState(s.ed.model));
    });

    it('a command\'s merge completes, then in the same task a lone mutation capture refuses: the merge stays and is sent (B\'s y45, mutant Y05)', async () => {
        const s = mergeSide();
        const unitId = s.h.unitId;
        s.register('r15.merge-one', (cs) => {
            cs.syncExecuteCommand('sheet.mutation.add-worksheet-merge', { unitId, subUnitId: 's1', ranges: [range(8, 9, 0, 1)] });
        });
        const before = s.merges();
        s.h.commands.syncExecuteCommand('r15.merge-one', {});
        try {
            s.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-count', { unitId, subUnitId: 's1', rowCount: 0 });
        } catch {
            // refused
        }
        await Promise.resolve();
        expect(s.merges().length).toBe(before.length + 1);
        expect(s.ed.flush().map((o) => o.t)).toContain('merges.add');
        expect(replicatedState(readBook(s.h))).toBe(replicatedState(s.ed.model));
    });
});

describe('R15A-B8: kept.ts by direct calls [REQ-AD144, REQ-AD164, LIM-AD43]', () => {
    it('K85: the restore called twice, the cell changed between: the change stays', () => {
        const f = '=LOOKUP(2,A1:A3,Tab2!B1:B3(1))';
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData: { 0: { 2: { f } } } } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 4 } as never));
        b.order.push('s1', 's2');
        const h = headless(b, { formula: false, checkRuntime: false });
        open.push(h);
        const back = hideKept(h);
        expect(back).toBeDefined();
        const cell = sheetOf(h, 's1').getCellMatrix().getValue(0, 2);
        expect(cell.f).toBeUndefined();
        back!();
        expect(cell.f).toBe(f);
        cell.f = '=1+1';
        back!();
        expect(cell.f).toBe('=1+1');
    });
    it('K05: the scan counts a step for each character of a token (REQ-AD164: the bound is one of time), one of 1 500 000 characters', () => {
        // round 14's scan went over the bound here (its walks read the formula more than once); round 15's reads the token
        // once, within the bound, and the formula is read (not kept: nothing of the shapes)
        const kept = killing(`=LOOKUP(1,A1:A3,B1:B3)+${'A'.repeat(1_500_000)}`, heldSheets(['Tab1', 'Tab2']));
        const scan = lastScan();
        expect([kept, scan.over, scan.steps >= 1_500_000, scan.steps <= MAX_SCAN_STEPS]).toEqual([false, false, true, true]);
    });
    it('K53, K58: a range of one sheet written with the sheet at both ends, and LET names that alias one another without a cycle, are not kept', async () => {
        const sheets = heldSheets(['Tab1', 'Tab2']);
        const forms = ['=CELL("address",Tab1!A1:Tab1!B3)', '=LET(x,1,y,x,z,y,z)'];
        expect(forms.map((f) => killing(f, sheets))).toEqual([false, false]);
        // and the engine computes them
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: forms[0] }, 1: { f: forms[1] } } } } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 4 } as never));
        b.order.push('s1', 's2');
        const h = headless(b, { formula: true, checkRuntime: false });
        open.push(h);
        expect(await engineSettled([h])).toBe(true);
        expect(shown(h, 's1', 0, 0), 'computed').not.toBeNull();
        expect(shown(h, 's1', 0, 1)).toBe(1);
    });
});

describe('R15A-B6: the area of a merge is the model\'s to bound [LIM-AD55, LIM-198, 02 REQ-M55]', () => {
    it('the server\'s checks admit a sheet of the largest size and refuse a merge of its whole area (B\'s p13c, 81 characters): too many merged cells; at the bound (2^20) a merge is admitted; without the limits (log replay, a client applying what the server ordered) it is applied as before', async () => {
        // imported here: the bound is the model's (02 REQ-M55), and this block is the only part of the file the fix changed
        const { limitCheck, MAX_MERGE_WEIGHT } = await import('@univer-collab/ot');
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 10, columnCount: 10 }));
        b.order.push('s1');
        const big = extractSheet({ name: 'Big', rowCount: 1048576, columnCount: 16384 });
        const insert = { t: 'sheet.insert', sheet: 's2', index: 1, raw: sheetToRaw(big, 's2') } as unknown as Op;
        const merge = { t: 'merges.add', sheet: 's2', rects: [{ r0: 0, r1: 1048575, c0: 0, c1: 16383 }] } as unknown as Op;
        const first = tryApplyOps(b, [insert], limitCheck);
        expect(first.ok).toBe(true);
        const S = first.ok ? first.book : b;
        expect(JSON.stringify(merge).length < 100).toBe(true);
        expect(tryApplyOps(S, [merge], limitCheck)).toMatchObject({ ok: false, index: 0, why: 'too many merged cells' });
        // a merge weighs its rows times its columns plus eight (Univer keeps a map for every row): 1 024 x (1 016 + 8) is
        // the bound exactly; one row more is over it; a whole row is far inside it
        expect(MAX_MERGE_WEIGHT).toBe(2 ** 20);
        const rect = (r1: number, c1: number) => ({ t: 'merges.add', sheet: 's2', rects: [{ r0: 0, r1, c0: 0, c1 }] }) as unknown as Op;
        expect([tryApplyOps(S, [rect(1023, 1015)], limitCheck).ok, tryApplyOps(S, [rect(1024, 1015)], limitCheck).ok, tryApplyOps(S, [rect(0, 16383)], limitCheck).ok]).toEqual([true, false, true]);
        // what the server ordered is applied without the limits (07 REQ-C13; 06 REQ-S3: log replay): a document stored
        // before the bound (OT_VERSION 7) with such a merge still opens (02 REQ-M56); its clients pay Univer's cache (LIM-AD55)
        expect(tryApplyOps(S, [merge]).ok).toBe(true);
    });
});

describe('QA3: a structure mutation the model refuses, that both of capture\'s before-listeners missed (a host\'s one-shot pair, against 04 §4 item 6) [LIM-AD51, REQ-AD161, REQ-AD150]', () => {
    /** A's QA3: the late `before` does not ask the refusal again (`lateRisk` leaves structure mutations out). */
    function twoGone(h: Headless, id: string): { fired: number } {
        const st = { fired: 0 };
        const first = h.commands.beforeCommandExecuted(() => undefined);
        const second = h.commands.beforeCommandExecuted((info) => {
            if (st.fired || info.id !== id) return;
            st.fired++;
            first.dispose();
            second.dispose();
        });
        return st;
    }
    function six(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 6, columnCount: 4, cellData: { 0: { 0: { v: 1, t: 2 } } } } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 6, columnCount: 4 } as never));
        b.order.push('s1', 's2');
        return b;
    }
    const CASES: Array<[string, string, object]> = [
        ['every row removed', 'sheet.mutation.remove-rows', { subUnitId: 's1', range: range(0, 5, 0, 3) }],
        ['rows inserted beyond the most a sheet has', 'sheet.mutation.insert-row', { subUnitId: 's1', range: range(2, 1048576 + 2, 0, 3) }],
    ];
    for (const [name, id, params] of CASES) {
        it(`${name}: Univer executes it, the command returns true, nothing is refused; capture fails in \`flush\` (\`capture-failed\`, the session loads again and reports), not "for its own reason" at the report`, async () => {
            const h = headless(cloneBook(six()), { formula: false, checkRuntime: false });
            open.push(h);
            const fired = twoGone(h, id);
            const refused: string[] = [];
            const ed = new UniverEditor(h, { undo: 'any', onRefused: (r) => void refused.push(r.reason) });
            open.push(ed);
            const result = h.commands.syncExecuteCommand(id, { unitId: h.unitId, ...params });
            await endOfTask();
            let code: unknown;
            try {
                ed.flush();
            } catch (e) {
                code = (e as { code?: string }).code;
            }
            expect([fired.fired, result, refused, code]).toEqual([1, true, [], 'capture-failed']);
        });
    }
});
