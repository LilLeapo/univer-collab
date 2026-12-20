/**
 * The adapters' sixteenth review (the record docs/reviews/2026-12-14-r16-triage-adapters.md): the regression tests of
 * reviewer A's and reviewer B's findings, each written so that it fails on the code as reviewed (the record quotes the
 * failing line of each, run with `UC_ORIG=client`).
 *
 *  - R16A-A1, R16A-B1 (REQ-AD14, REQ-AD172, REQ-AD173): a host that flushes synchronously from inside an editor's
 *    callback (an `onDirty` subscriber, a session with a synchronous `schedule`, a before-listener of its own, `onUnknown`)
 *    loses no edit; a flush while the adapters write compares nothing;
 *  - R16A-A3 (REQ-AD178): `dropBeyond` takes away the old results of members left without a primary;
 *  - R16A-A4 (REQ-AD176): a host's lone mutation in reaction to capture's quiet repair is compared and sent;
 *  - R16A-A7 (REQ-AD175): a host's wrapper of `syncExecuteCommand` put on after the attach that copies the parameters;
 *  - the model's bound on merges, on the paths a local mutation takes (REQ-AD174).
 *
 * The rule of the engine's shapes (R16A-A2, A5, A6, B2, B4, B5, B6) is in `adapters.r16b.test.ts`; the mutants of R16A-B8
 * in `adapters.r16c.test.ts`.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandType, RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import { AutoFillCommand, ClearSelectionContentCommand, InsertRowCommand, MoveRangeCommand, RemoveRowCommand, SetRangeValuesCommand, SetStyleCommand, SetWorksheetNameCommand } from '@univerjs/sheets';
import { canon, cloneBook, digestBook, emptyBook, extractSheet, MAX_MERGE_WEIGHT } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { engineSettled, headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, Session, UniverEditor } from '../src/index';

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

const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const at = (r: number, c: number) => range(r, r, c, c);
const endOfTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** Tab1 (s1): A1:A6 1..6, B1:B6 10..60, F1 `=A1+1`, F2 `=SUM(A1:A6)`; Tab2 (s2): the same values. 20 rows, 8 columns. */
function doc(): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    d[0]![5] = { f: '=A1+1' };
    d[1]![5] = { f: '=SUM(A1:A6)' };
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
    const d2: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < 6; r++) d2[r] = { 0: { v: r + 1, t: 2 }, 1: { v: (r + 1) * 10, t: 2 } };
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 8, columnCount: 6, cellData: d2 } as never));
    b.order.push('s1', 's2');
    return b;
}

/** A client: a placeholder Univer with an editor, loaded with `book` (07's join path). Shares the runtime on purpose. */
function joiner(book: Book, opts: UniverEditorOptions = {}, name = 'joiner', formula = true): Side {
    const h = headless(placeholder(), { formula, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name };
}

function pass(from: Side, ...to: Side[]): number {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops.length;
}

async function rest(...sides: Side[]): Promise<boolean> {
    return engineSettled(sides.map((s) => s.h));
}

/** Each side against the first, and each against the stable result of the first's model; the digests too. */
async function compareSides(sides: Side[], max = 8): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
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

/** Whether each side's Univer holds what its model holds, styles included (A's QA4: the shown state has no styles). */
function heldAsModel(...sides: Side[]): string[] {
    return sides.filter((s) => digestBook(readBook(s.h)) !== digestBook(s.ed.model)).map((s) => `${s.name}: Univer is not its model`);
}

function sheetOf(h: Headless, sheet: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}

// ---------------------------------------------------------------------------------------------------------------

type Step = (A: Side, base: { unitId: string; subUnitId: string }) => unknown;
const wholeRow = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: 7, rangeType: 1 });

/** Reviewer A's c03: the twelve commands, each alone after an optional preparation. */
const COMMANDS: Array<[string, Step | undefined, Step]> = [
    ['one value', undefined, (A, b) => A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { ...b, range: at(10, 0), value: { v: 'v' } })],
    ['one formula', undefined, (A, b) => A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { ...b, range: at(10, 0), value: { f: '=A1*3' } })],
    ['a value over a value', undefined, (A, b) => A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { ...b, range: at(0, 0), value: { v: 99 } })],
    ['clear A1:B2', undefined, (A, b) => A.h.commands.executeCommand(ClearSelectionContentCommand.id, { ...b, ranges: [range(0, 1, 0, 1)] })],
    ['bold A1:B2', undefined, (A, b) => A.h.commands.executeCommand(SetStyleCommand.id, { ...b, range: range(0, 1, 0, 1), style: { type: 'bl', value: 1 } })],
    ['fill A1:A2 down to A3:A10', undefined, (A, b) => A.h.commands.executeCommand(AutoFillCommand.id, { ...b, sourceRange: range(0, 1, 0, 0), targetRange: range(2, 9, 0, 0), applyType: 'SERIES' })],
    ['insert a row', undefined, (A, b) => A.h.commands.executeCommand(InsertRowCommand.id, { ...b, range: wholeRow(2), direction: 0, cellValue: {} })],
    ['remove a row', undefined, (A, b) => A.h.commands.executeCommand(RemoveRowCommand.id, { ...b, range: wholeRow(2) })],
    ['move A1:B2 to D10:E11', undefined, (A, b) => A.h.commands.executeCommand(MoveRangeCommand.id, { ...b, fromRange: range(0, 1, 0, 1), toRange: range(9, 10, 3, 4) })],
    ['rename the sheet', undefined, (A, b) => A.h.commands.executeCommand(SetWorksheetNameCommand.id, { ...b, name: 'Renamed' })],
    ['undo of a value', (A, b) => A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { ...b, range: at(0, 0), value: { v: 77 } }), (A) => A.h.commands.executeCommand(UndoCommand.id)],
    ['redo of a value', async (A, b) => {
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { ...b, range: at(0, 0), value: { v: 77 } });
        await A.h.commands.executeCommand(UndoCommand.id);
    }, (A) => A.h.commands.executeCommand(RedoCommand.id)],
];

describe('R16A-A1, R16A-B1: a host that flushes synchronously from inside a callback loses no edit [REQ-AD14, REQ-AD172, REQ-AD173, ASM-AD130, LIM-AD60, LIM-206]', () => {
    for (const [what, prep, step] of COMMANDS) {
        it(`A's c03, an onDirty subscriber that flushes at once: ${what}; Univer, models, shown values and styles agree`, async () => {
            const A = joiner(doc(), {}, 'A');
            const B = joiner(doc(), {}, 'B');
            await rest(A, B);
            const base = { unitId: A.h.unitId, subUnitId: 's1' };
            if (prep) {
                await prep(A, base);
                await rest(A, B);
                pass(A, B);
                await rest(A, B);
            }
            const out: Op[] = [];
            const errs: string[] = [];
            let on = true;
            let inside = 0;
            A.ed.onDirty(() => {
                if (!on) return;
                inside++;
                try {
                    out.push(...A.ed.flush());
                } catch (e) {
                    errs.push(String(e));
                }
            });
            await step(A, base);
            await rest(A, B);
            on = false;
            out.push(...A.ed.flush());
            if (out.length) B.ed.apply(out);
            await rest(A, B);
            expect(inside, 'the subscriber was called').toBeGreaterThan(0);
            expect([errs, heldAsModel(A, B), await compareSides([A, B], 4)]).toEqual([[], [], []]);
        });
    }

    it('A\'s c01: several commands, an undo and a redo in one run, the subscriber flushing at once throughout', async () => {
        const A = joiner(doc(), {}, 'A');
        const B = joiner(doc(), {}, 'B');
        await rest(A, B);
        const base = { unitId: A.h.unitId, subUnitId: 's1' };
        const out: Op[] = [];
        let on = true;
        A.ed.onDirty(() => void (on && out.push(...A.ed.flush())));
        for (const [, , step] of COMMANDS.slice(0, 10)) {
            await step(A, base);
            await rest(A, B);
        }
        await A.h.commands.executeCommand(UndoCommand.id);
        await A.h.commands.executeCommand(RedoCommand.id);
        await rest(A, B);
        on = false;
        out.push(...A.ed.flush());
        B.ed.apply(out);
        await rest(A, B);
        expect([heldAsModel(A, B), await compareSides([A, B], 4)]).toEqual([[], []]);
    });

    for (const how of ['executeCommand', 'syncExecuteCommand'] as const) {
        it(`B's a01 (${how}): what the subscriber's flushes and the last flush return holds the typed value exactly once`, async () => {
            const A = joiner(doc(), {}, 'A', false);
            const got: Op[] = [];
            let on = true;
            A.ed.onDirty(() => void (on && got.push(...A.ed.flush())));
            const params = { unitId: A.h.unitId, subUnitId: 's1', range: at(1, 1), value: { v: 7, t: 2 } };
            if (how === 'executeCommand') await A.h.commands.executeCommand(SetRangeValuesCommand.id, params);
            else A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, params);
            await endOfTask();
            on = false;
            got.push(...A.ed.flush());
            expect(JSON.stringify(got).split('"v":7').length - 1).toBe(1);
        });
    }

    it('a before-listener of the host\'s (after capture\'s) that flushes: the mutation not yet executed keeps its marks, its edit is sent once', async () => {
        const A = joiner(doc(), {}, 'A', false);
        const got: Op[] = [];
        let calls = 0;
        open.push(A.h.commands.beforeCommandExecuted((info) => {
            if (info.id !== 'sheet.mutation.set-range-values') return;
            calls++;
            got.push(...A.ed.flush());
        }));
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(12, 2), value: { v: 'mine' } });
        await endOfTask();
        got.push(...A.ed.flush());
        expect(calls).toBeGreaterThan(0);
        expect(JSON.stringify(got).split('"mine"').length - 1).toBe(1);
        expect(heldAsModel(A)).toEqual([]);
    });

    it('onUnknown that flushes at once (A\'s QA3): the mutation without a rule is sent once, as exclusive, and capture does not fail', async () => {
        const got: Op[] = [];
        let ed: UniverEditor | undefined;
        const A = joiner(doc(), { onUnknown: () => void got.push(...ed!.flush()) }, 'A', false);
        ed = A.ed;
        const id = 'app.mutation.r16-unknown';
        open.push(A.h.commands.registerCommand({ id, type: CommandType.MUTATION, handler: () => true }));
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(12, 2), value: { v: 'before' } });
        expect(A.h.commands.syncExecuteCommand(id, { unitId: A.h.unitId, subUnitId: 's1', what: 1 })).toBe(true);
        await endOfTask();
        got.push(...A.ed.flush());
        expect(got.map((o) => o.t).filter((t) => t === 'exclusive')).toEqual(['exclusive']);
        expect(JSON.stringify(got).split('"before"').length - 1).toBe(1);
    });

    it('a flush from a host listener while the editor applies remote operations compares nothing: the remote write is not sent back (REQ-AD173)', async () => {
        // a shared formula whose primary the remote write clears: the formula plugin rewrites the members during the apply
        // (ASM-AD30), before the adapters write them back as the model holds them (REQ-AD81)
        const book = groupBook({ 1: { 1: { f: '=A2*2', si: 'g' } }, 2: { 1: { si: 'g' } }, 3: { 1: { si: 'g' } } });
        const A = joiner(book, {}, 'A');
        const B = joiner(book, {}, 'B');
        await rest(A, B);
        await A.h.commands.executeCommand(ClearSelectionContentCommand.id, { unitId: A.h.unitId, subUnitId: 's1', ranges: [at(1, 1)] });
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(6, 3), value: { v: 'more' } });
        await endOfTask();
        const ops = A.ed.flush();
        const inside: Op[] = [];
        let on = true;
        open.push(B.h.commands.onCommandExecuted((info) => {
            if (!on || info.type !== CommandType.MUTATION) return;
            inside.push(...B.ed.flush());
        }));
        B.ed.apply(ops);
        on = false;
        await rest(A, B);
        const after = B.ed.flush();
        expect([inside, after]).toEqual([[], []]);
        expect([heldAsModel(A, B), await compareSides([A, B])]).toEqual([[], []]);
    });
});

describe('R16A-A1: the marks are kept only while the mutation that made them has not run, and a flush while the adapters write compares nothing [REQ-AD172, REQ-AD173, ASM-AD130, REQ-AD2]', () => {
    /** Whether `apply` takes `ops` (it refuses while anything local is left to flush, REQ-AD2). */
    function applies(s: Side, ops: Op[]): string {
        try {
            s.ed.apply(ops);
            return 'applied';
        } catch (e) {
            return String((e as Error).message);
        }
    }

    it('a flush from a host\'s listener after the mutation ran (`onCommandExecuted`, before its report) takes its edit and leaves nothing: `apply` is taken after it', () => {
        const A = joiner(doc(), {}, 'A', false);
        const B = joiner(doc(), {}, 'B', false);
        const got: Op[] = [];
        let calls = 0;
        open.push(A.h.commands.onCommandExecuted((info) => {
            if (info.id !== 'sheet.mutation.set-range-values' || calls > 0) return;
            calls++;
            got.push(...A.ed.flush());
        }));
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(12, 2), value: { v: 'mine' } });
        B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(13, 2), value: { v: 'theirs' } });
        expect([calls, JSON.stringify(got).split('"mine"').length - 1, applies(A, B.ed.flush())]).toEqual([1, 1, 'applied']);
    });

    it('a flush from a host\'s before-listener of the engine\'s own calculation start (it marks nothing) takes the edit before it and leaves nothing', async () => {
        const A = joiner(doc(), {}, 'A');
        const B = joiner(doc(), {}, 'B');
        await rest(A, B);
        const got: Op[] = [];
        let calls = 0;
        open.push(A.h.commands.beforeCommandExecuted((info) => {
            if (info.id !== 'formula.mutation.set-formula-calculation-start' || calls > 0) return;
            calls++;
            got.push(...A.ed.flush());
        }));
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(0, 0), value: { v: 5, t: 2 } });
        await rest(A, B);
        B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(13, 2), value: { v: 'theirs' } });
        expect([calls, JSON.stringify(got).includes('"v":5'), applies(A, B.ed.flush())]).toEqual([1, true, 'applied']);
    });

    for (const [what, sheet, from, to] of [['the first sheet after the second', 's1', 0, 1], ['the second sheet before the first', 's2', 1, 0]] as const) {
        it(`a flush from a host's before-listener of a move of the sheet order (${what}): the move is told apart, one operation moves the sheet moved`, () => {
            const A = joiner(doc(), {}, 'A', false);
            const got: Op[] = [];
            let calls = 0;
            open.push(A.h.commands.beforeCommandExecuted((info) => {
                if (info.id !== 'sheet.mutation.set-worksheet-order') return;
                calls++;
                got.push(...A.ed.flush());
            }));
            expect(A.h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-order', { unitId: A.h.unitId, subUnitId: sheet, fromOrder: from, toOrder: to })).toBe(true);
            got.push(...A.ed.flush());
            expect([calls, got.map((o) => (o.t === 'sheet.move' ? `${o.t} ${o.sheet}` : o.t))]).toEqual([1, [`sheet.move ${sheet}`]]);
        });
    }

    it('a flush from a host\'s listener of a load\'s writes compares nothing (REQ-AD173): nothing of the load is handed out, then or after', () => {
        const h = headless(placeholder(), { formula: false, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        const inside: Op[] = [];
        const errs: string[] = [];
        let calls = 0;
        open.push(h.commands.onCommandExecuted((info) => {
            if (info.type !== CommandType.MUTATION) return;
            calls++;
            try {
                inside.push(...ed.flush());
            } catch (e) {
                errs.push(String(e));
            }
        }));
        ed.load(cloneBook(doc()));
        expect(calls).toBeGreaterThan(0);
        expect([inside, errs, ed.flush()]).toEqual([[], [], []]);
    });
});

/** 07's world: a hub (anonymous writers, 06 REQ-S169), a net, sessions on Univer editors. */
function world() {
    const storage = new MemoryStorage();
    const clock = new FakeClock();
    const create = (): Book => {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 8, columnCount: 4 }));
        b.order.push('s1');
        return b;
    };
    const hub = new Hub({ anonymousWriters: true, storage, create, room: { clientId: (key) => key }, now: () => clock.t });
    const net = new Net(hub);
    const join = (name: string, schedule?: (fn: () => void) => void) => {
        const h = headless(placeholder(), { checkRuntime: false });
        open.push(h);
        const editor = new UniverEditor(h, { undo: 'never' });
        open.push(editor);
        let n = 0;
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0, ...(schedule ? { schedule } : {}) });
        const resyncs: unknown[] = [];
        session.on('resync', (i) => resyncs.push(i));
        session.start();
        open.push({ dispose: () => void session.close() });
        return { name, h, editor, session, resyncs };
    };
    const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
    return { net, join, committed };
}

describe('R16A-A1, R16A-B1: a session with a synchronous `schedule` on a Univer editor (07 REQ-C67) [REQ-AD172, REQ-AD14, REQ-AD181]', () => {
    for (const [name, schedule] of [['schedule: (fn) => fn()', (fn: () => void) => fn()], ['schedule: (fn) => { fn(); fn(); }', (fn: () => void) => { fn(); fn(); }]] as const) {
        it(`A's c02, B's a02 (${name}): a typed block and a typed cell reach the hub, and the other client shows them`, async () => {
            const w = world();
            const a = w.join('A', schedule);
            const b = w.join('B');
            await w.net.settle();
            expect([a.session.phase, b.session.phase]).toEqual(['live', 'live']);
            const okBlock = a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(4, 5, 0, 1), value: [[{ v: 'p' }, { v: 'q' }], [{ v: 'r' }, { v: 's' }]] });
            const okOne = a.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: at(6, 2), value: { v: 'one' } });
            await endOfTask();
            await w.net.settle();
            await endOfTask();
            await w.net.settle();
            const ops = canon((await w.committed()) as never);
            expect([okBlock, okOne]).toEqual([true, true]);
            expect(['"p"', '"q"', '"r"', '"s"', '"one"'].filter((v) => !ops.includes(v))).toEqual([]);
            expect([a.resyncs.length, b.resyncs.length, viewDiff(viewOf(a.h), viewOf(b.h))]).toEqual([0, 0, []]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------

type Cells = Record<number, Record<number, unknown>>;

function groupBook(cells: Cells, rows = 10, cols = 6): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Cells = {};
    for (let r = 0; r < rows; r++) (d[r] ??= {})[0] = { v: r + 1, t: 2 };
    for (const [r, row] of Object.entries(cells)) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows, columnCount: cols, cellData: d } as never));
    b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 5, columnCount: 5, cellData: {} } as never));
    b.order.push('s1', 's2');
    return b;
}

/** Reviewer A's d01: groups whose primary goes beyond the sheet while members stay (and a control). */
const GROUPS: Array<[string, Cells, 'rows' | 'cols', number]> = [
    ['primary B9 below members B2:B4, rows to 6', { 8: { 1: { f: '=A9*2', si: 'g' } }, 1: { 1: { si: 'g' } }, 2: { 1: { si: 'g' } }, 3: { 1: { si: 'g' } } }, 'rows', 6],
    ['primary C8, members B2, C2, D3, rows to 5', { 7: { 2: { f: '=A8+1', si: 'g' } }, 1: { 1: { si: 'g' }, 2: { si: 'g' } }, 2: { 3: { si: 'g' } } }, 'rows', 5],
    ['two groups beyond, rows to 4', { 6: { 1: { f: '=A7*2', si: 'g' }, 2: { f: '=A7*3', si: 'h' } }, 0: { 1: { si: 'g' }, 2: { si: 'h' } }, 1: { 1: { si: 'g' }, 2: { si: 'h' } }, 2: { 1: { si: 'g' } } }, 'rows', 4],
    ['primary F2 right of members B2:D2, columns to 4', { 1: { 5: { f: '=A2*2', si: 'g' }, 1: { si: 'g' }, 2: { si: 'g' }, 3: { si: 'g' } } }, 'cols', 4],
    ['primary B9 and a member B10 beyond, members B2:B3 inside, rows to 6 (B\'s A05)', { 8: { 1: { f: '=A9*2', si: 'g' } }, 9: { 1: { si: 'g' } }, 1: { 1: { si: 'g' } }, 2: { 1: { si: 'g' } } }, 'rows', 6],
    ['primary F2 and a member G2 beyond, members B2:C2 inside, columns to 4 (B\'s A06)', { 1: { 5: { f: '=A2*2', si: 'g' }, 6: { si: 'g' }, 1: { si: 'g' }, 2: { si: 'g' } } }, 'cols', 4],
    ['control: a group inside', { 1: { 1: { f: '=A2*2', si: 'g' } }, 2: { 1: { si: 'g' } }, 3: { 1: { si: 'g' } } }, 'rows', 6],
];

describe('R16A-A3: a shrink by a lone mutation that leaves members of a group without their primary [REQ-AD178, REQ-AD168, REQ-AD90, ASM-AD131]', () => {
    for (const [what, cells, axis, n] of GROUPS) {
        it(`A's d01: ${what}: the author, the replica and a joiner show the stable result; nothing is left beyond the sheet`, async () => {
            const book = groupBook(cells, 10, axis === 'cols' ? 8 : 6);
            const A = joiner(book, {}, 'A');
            const B = joiner(book, {}, 'B');
            expect(await rest(A, B)).toBe(true);
            const id = axis === 'rows' ? 'sheet.mutation.set-worksheet-row-count' : 'sheet.mutation.set-worksheet-column-count';
            expect(A.h.commands.syncExecuteCommand(id, { unitId: A.h.unitId, subUnitId: 's1', ...(axis === 'rows' ? { rowCount: n } : { columnCount: n }) })).toBe(true);
            pass(A, B);
            await rest(A, B);
            pass(A, B);
            await rest(A, B);
            const J = joiner(A.ed.model, {}, 'J');
            await rest(A, B, J);
            const beyond: string[] = [];
            const ws = sheetOf(A.h, 's1');
            ws.getCellMatrix().forValue((r: number, c: number) => {
                if (r >= ws.getRowCount() || c >= ws.getColumnCount()) beyond.push(`${r},${c}`);
            });
            expect([beyond, heldAsModel(A, B), await compareSides([A, B, J])]).toEqual([[], [], []]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------

/** A host listener that answers the first matching mutation with a lone `onlyLocal` write of its own (F10 = 'host'). */
function hostReacts(s: Side, when: (p: any, o: any) => boolean, id = 'sheet.mutation.set-range-values'): { fired: number } {
    const st = { fired: 0, armed: true };
    open.push(s.h.commands.onCommandExecuted((info, options) => {
        if (!st.armed || info.id !== id || !when(info.params, options)) return;
        st.armed = false;
        st.fired++;
        s.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: s.h.unitId, subUnitId: 's1', cellValue: { 9: { 5: { v: 'host', t: 1 } } } }, { onlyLocal: true });
    }));
    return st;
}

const f10 = (s: Side) => sheetOf(s.h, 's1').getCellMatrix().getValue(9, 5)?.v ?? null;

describe('R16A-A4: a host\'s lone mutation in reaction to capture\'s quiet repair is compared and sent [REQ-AD176, LIM-AD56, ASM-AD133]', () => {
    it('A\'s h01 (2): the signed zero\'s write-back; the host\'s write is sent, the replica shows it, the author\'s Univer is its model', async () => {
        const A = joiner(doc(), {}, 'A');
        const B = joiner(doc(), {}, 'B');
        await rest(A, B);
        const st = hostReacts(A, (p, o) => o?.fromCollab === true && p?.cellValue?.[2]?.[0]?.v === 0);
        expect(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(2, 0), value: { v: -0, t: 2 } })).toBe(true);
        pass(A, B);
        await rest(A, B);
        pass(A, B);
        await rest(A, B);
        expect(st.fired).toBe(1);
        expect([f10(A), f10(B)]).toEqual(['host', 'host']);
        expect([heldAsModel(A, B), await compareSides([A, B])]).toEqual([[], []]);
    });

    it('the subscribers are told of what the reaction left to compare', async () => {
        const A = joiner(doc(), {}, 'A');
        await rest(A);
        hostReacts(A, (p, o) => o?.fromCollab === true && p?.cellValue?.[2]?.[0]?.v === 0);
        let told = 0;
        A.ed.onDirty(() => void told++);
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(2, 0), value: { v: -0, t: 2 } });
        await endOfTask();
        const ops = A.ed.flush();
        expect(told).toBeGreaterThan(0);
        expect(JSON.stringify(ops)).toContain('"host"');
    });
});

describe('R16A-A4: what reacts to a settle\'s repair, or to a write of the stable procedure [REQ-AD176, LIM-AD56]', () => {
    /**
     * A lone mutation writes a cell below the sheet (row 31 of 20); the settle drops it (`dropBeyond`, REQ-AD61: a write of
     * `null` there), and a host's listener answers each such drop, up to `times`, with a lone `onlyLocal` write of a cell
     * in the sheet and, but for the last, of another cell below it (which the next round drops again).
     */
    function belowAndBack(A: Side, times: number): { fired: number } {
        const st = { fired: 0 };
        open.push(A.h.commands.onCommandExecuted((info) => {
            const cells = (info.params as { cellValue?: Record<string, Record<string, unknown>> } | undefined)?.cellValue ?? {};
            const drop = Object.entries(cells).some(([r, row]) => Number(r) >= 20 && Object.values(row ?? {}).includes(null));
            if (st.fired >= times || info.id !== 'sheet.mutation.set-range-values' || !drop) return;
            st.fired++;
            const write: Record<number, Record<number, unknown>> = { [8 + st.fired]: { 5: { v: `host${st.fired}`, t: 1 } } };
            if (st.fired < times) write[30 + st.fired] = { 0: { v: 'below', t: 1 } };
            A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: write }, { onlyLocal: true });
        }));
        expect(A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 30: { 0: { v: 'x', t: 1 } } } })).toBe(true);
        return st;
    }

    const hosts = (s: Side) => [9, 10, 11, 12].map((r) => sheetOf(s.h, 's1').getCellMatrix().getValue(r, 5)?.v ?? null);

    it('a host\'s write in reaction to a settle\'s repair (a cell below the sheet dropped) is handed out by the same flush', () => {
        const A = joiner(doc(), {}, 'A', false);
        const B = joiner(doc(), {}, 'B', false);
        const st = belowAndBack(A, 1);
        const first = A.ed.flush();
        expect([st.fired, JSON.stringify(first).includes('"host1"')]).toEqual([1, true]);
        B.ed.apply(first);
        pass(A, B);
        expect([hosts(A), hosts(B), heldAsModel(A, B)]).toEqual([['host1', null, null, null], ['host1', null, null, null], []]);
    });

    it('what reacts to the last of the rounds waits for the next flush: the subscribers are told a microtask later, nothing else follows', async () => {
        const A = joiner(doc(), {}, 'A', false);
        const B = joiner(doc(), {}, 'B', false);
        const st = belowAndBack(A, 4);
        let told = 0;
        A.ed.onDirty(() => void told++);
        const first = A.ed.flush();
        told = 0;
        await Promise.resolve();
        await Promise.resolve();
        expect([st.fired, told > 0]).toEqual([3, true]);
        B.ed.apply(first);
        pass(A, B);
        pass(A, B);
        const all = ['host1', 'host2', 'host3', 'host4'];
        expect([st.fired, hosts(A), hosts(B), heldAsModel(A, B)]).toEqual([4, all, all, []]);
    });

    it('a host\'s write in reaction to the stable procedure\'s calculation (no settle, no report after it): the subscribers are told, the next flush hands it out', async () => {
        // an array: a run of the procedure is due after each edit a formula may read (REQ-AD122, REQ-AD211: a formula
        // written is one)
        const book = groupBook({ 0: { 3: { f: '=SEQUENCE(2,1)' } } });
        const A = joiner(book, {}, 'A');
        const B = joiner(book, {}, 'B');
        expect(await rest(A, B)).toBe(true);
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(0, 0), value: { f: '=9' } });
        // flushed at once: nothing is marked when the run comes
        pass(A, B);
        const st = { fired: 0 };
        open.push(A.h.commands.onCommandExecuted((info) => {
            if (st.fired > 0 || info.id !== 'formula.mutation.set-trigger-formula-calculation-start' || (info.params as { forceCalculation?: unknown } | undefined)?.forceCalculation !== true) return;
            st.fired++;
            A.h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 9: { 5: { v: 'host', t: 1 } } } }, { onlyLocal: true });
        }));
        let told = 0;
        A.ed.onDirty(() => void told++);
        await rest(A, B);
        expect([st.fired, told > 0]).toEqual([1, true]);
        pass(A, B);
        await rest(A, B);
        pass(A, B);
        await rest(A, B);
        expect([f10(A), f10(B)]).toEqual(['host', 'host']);
        expect([heldAsModel(A, B), await compareSides([A, B])]).toEqual([[], []]);
    });
});

// ---------------------------------------------------------------------------------------------------------------

describe('R16A-A7: a host\'s wrapper of `syncExecuteCommand` put on after the attach, copying the parameters [REQ-AD175, LIM-AD50]', () => {
    for (const copies of [true, false]) {
        it(`A's h02 (${copies ? 'copying' : 'control: passing them through'}): a remote write and capture's quiet repair are the adapters' own; nothing refused, nothing failed`, async () => {
            const told: string[] = [];
            const A = joiner(doc(), { onRefused: (r) => told.push(`${r.mutation}: ${r.reason}`) }, 'A');
            const B = joiner(doc(), {}, 'B');
            await rest(A, B);
            const cs = A.h.commands as any;
            const inner = cs.syncExecuteCommand;
            cs.syncExecuteCommand = function (this: unknown, id: string, params?: object, options?: object) {
                return inner.call(this, id, copies && params ? { ...params } : params, options);
            };
            expect(B.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: B.h.unitId, subUnitId: 's1', range: at(2, 0), value: { v: 7 } })).toBe(true);
            pass(B, A);
            await rest(A, B);
            expect(A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: at(3, 0), value: { v: -0, t: 2 } })).toBe(true);
            await rest(A, B);
            pass(A, B);
            await rest(A, B);
            await endOfTask();
            expect([told, await compareSides([A, B])]).toEqual([[], []]);
        });
    }
});

// ---------------------------------------------------------------------------------------------------------------

describe('the model\'s bound on merges on a local mutation\'s paths [REQ-AD174, LIM-AD55, ASM-AD132, LIM-202]', () => {
    function wide(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 2000, columnCount: 1200, mergeData: [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }] } as never));
        b.order.push('s1');
        return b;
    }

    it('a merge Univer holds that came by no path the refusal judges (written behind capture) fails capture at the settle, never an operation over the bound', async () => {
        const A = joiner(wide(), {}, 'A', false);
        // 1 000 rows by 1 100 columns: (1 000) x (1 100 + 8) > MAX_MERGE_WEIGHT; into the sheet's configuration, which
        // Univer's merge mutations rebuild the merges from
        const ws = sheetOf(A.h, 's1');
        ws.getConfig().mergeData.push({ startRow: 10, endRow: 1009, startColumn: 0, endColumn: 1099, rangeType: 0 });
        ws.getSpanModel().rebuild(ws.getConfig().mergeData);
        expect(1000 * (1100 + 8)).toBeGreaterThan(MAX_MERGE_WEIGHT);
        // a local mutation that marks the sheet's merges: the small merge taken away
        expect(A.h.commands.syncExecuteCommand('sheet.mutation.remove-worksheet-merge', { unitId: A.h.unitId, subUnitId: 's1', ranges: [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }] })).toBe(true);
        let err: { code?: string; message?: string } | undefined;
        let ops: Op[] = [];
        try {
            ops = A.ed.flush();
        } catch (e) {
            err = e as never;
        }
        expect([err?.code, /too many merged cells/.test(err?.message ?? ''), ops]).toEqual(['capture-failed', true, []]);
    });

    it('a sheet inserted whole with merges over the bound is refused before Univer runs it, and reported', async () => {
        const reasons: string[] = [];
        const A = joiner(wide(), { onRefused: (r) => reasons.push(r.reason) }, 'A', false);
        const sheet = { id: 'big', name: 'Big', rowCount: 2000, columnCount: 1200, mergeData: [{ startRow: 0, endRow: 999, startColumn: 0, endColumn: 1099 }], cellData: {} };
        let ok: unknown;
        try {
            ok = A.h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: A.h.unitId, index: 1, sheet });
        } catch (e) {
            ok = e;
        }
        await endOfTask();
        expect(ok).not.toBe(true);
        expect(reasons).toEqual(['too many merged cells']);
        expect(sheetOf(A.h, 'big')).toBeUndefined();
        expect(A.ed.flush()).toEqual([]);
    });
});
