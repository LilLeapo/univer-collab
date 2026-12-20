/**
 * Regressions for the third-round review of the Univer adapters (docs/reviews/2026-12-07-impl-r3-adapters.md,
 * R3A-1..R3A-6). Each test is the reviewer's probe (.review-scratch/r3-adapters/) turned into an assertion; the
 * triage record (docs/reviews/2026-12-07-r3-triage-adapters.md) says how each one failed before the fix.
 *
 * Requirements of spec 04 checked here: ASM-AD1, ASM-AD24, REQ-AD19, REQ-AD67, LIM-AD13 (R3A-1); REQ-AD41 (R3A-2);
 * REQ-AD56, REQ-AD66, REQ-AD68 (R3A-3); REQ-AD59, LIM-AD13 (R3A-4); REQ-AD26, REQ-AD61, REQ-AD5 (R3A-5); REQ-AD7,
 * REQ-AD43, REQ-AD46, REQ-AD48, REQ-AD49, REQ-AD50, REQ-AD52 and the read-back checks of capture (R3A-6).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { IExecutionOptions, Workbook } from '@univerjs/core';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, extractSheet, limitCheck, precheck, sheetToRaw, validateOp } from '@univer-collab/ot';
import { mergeWorksheetSnapshotWithDefault, UndoCommand } from '@univerjs/core';
import {
    AddRangeProtectionCommand, AddWorksheetMergeMutation, AddWorksheetProtectionCommand, CopySheetCommand, InsertSheetCommand, RemoveColByRangeCommand,
    SetColWidthCommand, SetRangeCustomMetadataCommand, SetRangeValuesCommand, SetWorksheetColumnCountCommand, SetWorksheetNameCommand, SetWorksheetOrderCommand,
    SetWorksheetRowCountCommand,
} from '@univerjs/sheets';
import { engineSettled, headless, headlessFromData, type Headless, viewDiff, viewOf } from '../../testkit/src/headless';
import { AdapterError, applyToUniver, Capture, readBook, type UniverHandle, UniverEditor, workbookOf, worksheetOf } from '../src/index';

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};
const pause = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));
/** One later task: what the default `later` of capture waits for is over by then (REQ-AD67). */
const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));
/** Wait until the formula engines of this test's Univers are idle (`engineSettled`), not for a number of milliseconds (R6A-B6, QA4). */
const calm = async (): Promise<void> => {
    expect(await engineSettled(open), 'the formula engines came to rest').toBe(true);
};
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });

/** Workbook data: sheets 10 x 6 by default, named after their id in capitals. */
function data(sheets: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}) {
    const order = Object.keys(sheets);
    const out: Record<string, unknown> = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: order, styles: {}, sheets: {}, ...extra };
    for (const id of order) (out.sheets as Record<string, unknown>)[id] = { id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData: {}, ...sheets[id] };
    return out;
}

function start(d: Record<string, unknown>, opts: { formula?: boolean } = {}): Headless {
    const h = headlessFromData(d as never, opts);
    open.push(h);
    return h;
}

function fresh(b: Book): Headless {
    const h = headless(b);
    open.push(h);
    return h;
}

/** The operations must be well formed and valid one after the other on `before`, and take it to Univer's state. */
function checkOps(before: Book, ops: Op[], h: Headless, what = ''): void {
    const model = cloneBook(before);
    ops.forEach((op, i) => {
        expect(validateOp(op) ?? precheck(model, op) ?? limitCheck(model, op), `${what} op ${i} ${JSON.stringify(op).slice(0, 200)}`).toBe(null);
        applyOp(model, op);
    });
    expect(state(model), `${what} replaying the operations gives Univer's state`).toBe(state(readBook(h)));
}

/** A queue standing in for the "later task" of the capture (CaptureOptions.later): the test decides when it runs. */
function laterQueue() {
    const queue: (() => void)[] = [];
    return { later: (fn: () => void) => queue.push(fn), run: () => { for (const fn of queue.splice(0)) fn(); }, get size() { return queue.length; } };
}

/**
 * An editor pumped the way `Session` pumps it (session.ts `requestPump`, default `schedule`): every dirty signal
 * asks for one flush on a microtask; a flush that throws stops the pump, as the session then resynchronises.
 */
function pumped(h: Headless, opts: { onUnknown?: (id: string) => void; later?: (fn: () => void) => void } = {}) {
    const ed = new UniverEditor(h, { undo: 'never', ...opts });
    const sent: Op[] = [];
    const errors: AdapterError[] = [];
    let scheduled = false;
    let stopped = false;
    ed.onDirty(() => {
        if (scheduled || stopped) return;
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            if (stopped) return;
            try {
                sent.push(...ed.flush());
            } catch (e) {
                errors.push(e as AdapterError);
                stopped = true;
            }
        });
    });
    return { ed, sent, errors };
}

const setCell = (h: Headless, r: number, c: number, v: string, sheet = 's1') =>
    h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: sheet, range: range(r, r, c, c), value: { v } });

const PROTECTIONS: Array<[string, string, (sheet: string) => Record<string, unknown>]> = [
    ['add-worksheet-protection', AddWorksheetProtectionCommand.id, (sheet) => ({ unitId: 'wb', rule: { unitId: 'wb', subUnitId: sheet, permissionId: 'p1', unitType: 2, name: 'x' } })],
    ['add-range-protection', AddRangeProtectionCommand.id, (sheet) => ({ permissionId: 'p2', rule: { unitId: 'wb', subUnitId: sheet, ranges: [range(0, 1, 0, 1)], unitType: 3, description: 'd' } })],
];

const kinds = (ops: Op[]) => ops.map((o) => (o.t === 'cells.set' ? `cells.set ${Object.keys(o.cells).join()}` : o.t));

describe('R3A-1 / ASM-AD1 / REQ-AD67: a mutation executed through the async executeCommand, flushed the way the session flushes', () => {
    for (const [name, id, params] of PROTECTIONS) {
        it(`${name} (a): flushed after the command has completed`, async () => {
            const h = start(data({ s1: {} }));
            const unknown: string[] = [];
            const q = laterQueue();
            const ed = new UniverEditor(h, { undo: 'never', onUnknown: (x) => unknown.push(x), later: q.later });
            expect(await h.commands.executeCommand(id, params('s1'))).toBe(true);
            expect(ed.flush().map((o) => o.t)).toEqual(['exclusive']);
            expect(unknown).toHaveLength(1);
            q.run();
            expect(ed.flush()).toEqual([]);
            ed.dispose();
        });

        it(`${name} (b): with the session's microtask pump, a cell edit pending before the command`, async () => {
            const h = start(data({ s1: {} }));
            const q = laterQueue();
            const p = pumped(h, { later: q.later });
            const before = cloneBook(p.ed.model);
            setCell(h, 3, 0, 'mine');
            expect(await h.commands.executeCommand(id, params('s1'))).toBe(true);
            await pause();
            expect(p.errors.map((e) => e.message)).toEqual([]);
            expect(kinds(p.sent)).toEqual(['cells.set 3', 'exclusive']);
            q.run();
            await pause();
            expect(p.errors.map((e) => e.message), 'a later task does not turn the delivered report into a failure').toEqual([]);
            expect(p.ed.flush()).toEqual([]);
            checkOps(before, p.sent, h);
            p.ed.dispose();
        });

        it(`${name} (c): with the session's microtask pump, nothing pending before the command`, async () => {
            const h = start(data({ s1: {} }));
            const q = laterQueue();
            const p = pumped(h, { later: q.later });
            expect(await h.commands.executeCommand(id, params('s1'))).toBe(true);
            await pause();
            q.run();
            await pause();
            expect(p.errors.map((e) => e.message)).toEqual([]);
            expect(kinds(p.sent)).toEqual(['exclusive']);
            p.ed.dispose();
        });

        it(`${name} (d): with the session's microtask pump, an edit made right after starting the command`, async () => {
            const h = start(data({ s1: {} }));
            const q = laterQueue();
            const p = pumped(h, { later: q.later });
            const before = cloneBook(p.ed.model);
            const done = h.commands.executeCommand(id, params('s1'));
            setCell(h, 3, 0, 'mine');
            expect(await done).toBe(true);
            await pause();
            q.run();
            await pause();
            expect(p.errors.map((e) => e.message)).toEqual([]);
            // the mutation ran before the edit (synchronously, up to the command's first await): its operation goes first
            expect(kinds(p.sent)).toEqual(['exclusive', 'cells.set 3']);
            checkOps(before, p.sent, h);
            p.ed.dispose();
        });

        it(`${name}: an edit before and an edit after the command in one task keep their order around it`, async () => {
            const h = start(data({ s1: {} }));
            const replica = start(data({ s1: {} }));
            const q = laterQueue();
            const p = pumped(h, { later: q.later });
            const red = new UniverEditor(replica, { undo: 'never' });
            const before = cloneBook(p.ed.model);
            setCell(h, 1, 0, 'before');
            const done = h.commands.executeCommand(id, params('s1'));
            setCell(h, 2, 0, 'after');
            await done;
            await pause();
            q.run();
            await pause();
            expect(p.errors.map((e) => e.message)).toEqual([]);
            expect(kinds(p.sent)).toEqual(['cells.set 1', 'exclusive', 'cells.set 2']);
            checkOps(before, p.sent, h);
            red.apply(p.sent);
            expect(red.flush(), 'no echo on the replica (INV-12)').toEqual([]);
            expect(state(readBook(replica))).toBe(state(readBook(h)));
            expect(viewDiff(viewOf(h), viewOf(replica))).toEqual([]);
            p.ed.dispose();
            red.dispose();
        });
    }

    it('with the default later (microtask steps after the mutation, ASM-AD24), the async path is not a failure either', async () => {
        const h = start(data({ s1: {} }));
        const p = pumped(h);
        setCell(h, 3, 0, 'mine');
        expect(await h.commands.executeCommand(PROTECTIONS[0]![1], PROTECTIONS[0]![2]('s1'))).toBe(true);
        await nextTask();
        expect(p.errors.map((e) => e.message)).toEqual([]);
        expect(kinds(p.sent)).toEqual(['cells.set 3', 'exclusive']);
        p.ed.dispose();
    });

    it('while the report is outstanding, a flush hands over only what was captured before the mutation', async () => {
        const h = start(data({ s1: {} }));
        const q = laterQueue();
        const ed = new UniverEditor(h, { undo: 'never', later: q.later });
        setCell(h, 1, 0, 'before');
        const done = h.commands.executeCommand(PROTECTIONS[0]![1], PROTECTIONS[0]![2]('s1'));
        setCell(h, 2, 0, 'after');
        // the gap: the mutation has run, its report has not come
        expect(kinds(ed.flush())).toEqual(['cells.set 1']);
        expect(ed.flush()).toEqual([]);
        expect(ed.capture.dirty, 'the rest is still owed').toBe(true);
        await done;
        expect(kinds(ed.flush())).toEqual(['exclusive', 'cells.set 2']);
        expect(state(ed.model)).toBe(state(readBook(h)));
        ed.dispose();
    });

    it('a row inserted while the report is outstanding comes after the mutation, as it ran after it (REQ-AD19)', async () => {
        const h = start(data({ s1: { cellData: { 3: { 0: { v: 'x', t: 1 } } } } }));
        const q = laterQueue();
        const ed = new UniverEditor(h, { undo: 'never', later: q.later });
        const before = cloneBook(ed.model);
        const done = h.commands.executeCommand(PROTECTIONS[0]![1], PROTECTIONS[0]![2]('s1'));
        h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) });
        expect(ed.flush()).toEqual([]);
        await done;
        q.run();
        const ops = ed.flush();
        expect(ops.map((o) => o.t)).toEqual(['exclusive', 'rows.insert']);
        checkOps(before, ops, h);
        ed.dispose();
    });

    it('a later task asked for before a mutation was registered does not decide about that mutation', async () => {
        const h = start(data({ s1: {} }));
        const q = laterQueue();
        const ed = new UniverEditor(h, { undo: 'never', later: q.later });
        expect(await h.commands.executeCommand(PROTECTIONS[0]![1], PROTECTIONS[0]![2]('s1'))).toBe(true);
        expect(ed.flush().map((o) => o.t)).toEqual(['exclusive']);
        // round 13: one later task for the records in flight, one for the reports awaited (REQ-AD151), each asked for once
        expect(q.size, 'the later tasks asked for by the first mutation have not run yet').toBe(2);
        const second = h.commands.executeCommand(PROTECTIONS[1]![1], PROTECTIONS[1]![2]('s1'));
        q.run();
        expect(ed.flush(), 'the second report may still come').toEqual([]);
        expect(await second).toBe(true);
        expect(ed.flush().map((o) => o.t)).toEqual(['exclusive']);
        q.run();
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });

    it('a structure mutation still unreported when a mutation without a rule starts: its sheet is compared whole, no bogus operation', () => {
        const h = start(data({ s1: { cellData: Object.fromEntries(Array.from({ length: 10 }, (_, r) => [r, { 0: { v: `r${r}`, t: 1 } }])) } }));
        const reg = h.commands.registerCommand({ id: 'test.mutation.document', type: 2, handler: () => true });
        // a plugin that answers a row removal with a mutation of its own, before the capture hears of the removal
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'sheet.mutation.remove-rows') h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' });
        });
        const q = laterQueue();
        const ed = new UniverEditor(h, { undo: 'never', later: q.later });
        const before = cloneBook(ed.model);
        setCell(h, 9, 1, 'mine');
        h.commands.syncExecuteCommand('sheet.mutation.remove-rows', { unitId: 'wb', subUnitId: 's1', range: range(0, 4, 0, 5) });
        q.run();
        const ops = ed.flush();
        checkOps(before, ops, h);
        expect(ops.map((o) => o.t), 'nothing inserted for a removal').not.toContain('rows.insert');
        sub.dispose();
        reg.dispose();
        ed.dispose();
    });

    describe('a report that will never come still fails the capture, once a later task has begun (LIM-AD13)', () => {
        function brokenListener(h: Headless, id: string) {
            // registered before the capture's: onCommandExecuted listeners run first and in order (ASM-AD1)
            return h.commands.onCommandExecuted((info) => {
                if (info.id === id) throw new Error('a broken plugin');
            });
        }

        it('a listener that throws before the collab callback (synchronous path)', async () => {
            const h = start(data({ s1: {} }));
            const reg = h.commands.registerCommand({ id: 'test.mutation.document', type: 2, handler: () => true });
            const sub = brokenListener(h, 'test.mutation.document');
            const q = laterQueue();
            const p = pumped(h, { later: q.later });
            setCell(h, 1, 0, 'mine');
            expect(() => h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' })).toThrow(/broken plugin/);
            await pause();
            expect(p.errors).toEqual([]);
            expect(kinds(p.sent), 'what came before it went out').toEqual(['cells.set 1']);
            q.run();
            await pause();
            expect(p.errors.map((e) => e.code)).toEqual(['capture-failed']);
            expect(p.errors[0]!.message).toMatch(/never reported as executed/);
            sub.dispose();
            reg.dispose();
            p.ed.dispose();
        });

        it('a listener that throws before the collab callback (async path)', async () => {
            const h = start(data({ s1: {} }));
            const reg = h.commands.registerCommand({ id: 'test.mutation.document', type: 2, handler: () => true });
            const sub = brokenListener(h, 'test.mutation.document');
            const q = laterQueue();
            const p = pumped(h, { later: q.later });
            await expect(h.commands.executeCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' })).rejects.toThrow(/broken plugin/);
            await pause();
            expect(p.errors).toEqual([]);
            q.run();
            await pause();
            expect(p.errors.map((e) => e.code)).toEqual(['capture-failed']);
            sub.dispose();
            reg.dispose();
            p.ed.dispose();
        });

        it('a mutation that throws', async () => {
            const h = start(data({ s1: {} }));
            const reg = h.commands.registerCommand({ id: 'test.mutation.throws', type: 2, handler: () => { throw new Error('refused'); } });
            const q = laterQueue();
            const p = pumped(h, { later: q.later });
            expect(() => h.commands.syncExecuteCommand('test.mutation.throws', { unitId: 'wb', subUnitId: 's1' })).toThrow(/refused/);
            await pause();
            expect(p.errors).toEqual([]);
            q.run();
            await pause();
            expect(p.errors.map((e) => e.code)).toEqual(['capture-failed']);
            reg.dispose();
            p.ed.dispose();
        });

        it('a structure mutation run while remote operations are written, whose report never comes: the apply reports it', () => {
            const h = start(data({ s1: {} }));
            const sub = brokenListener(h, 'sheet.mutation.insert-row');
            // a plugin that answers a remote write with a row insertion of its own, and swallows what goes wrong; marked as
            // Univer marks its own side effects (`onlyLocal`): since round 15 one without such an option is refused before
            // it runs (REQ-AD167)
            const react = h.commands.onMutationExecutedForCollab((info) => {
                if (info.id !== 'sheet.mutation.set-tab-color') return;
                try {
                    h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) }, { onlyLocal: true });
                } catch {
                    // the plugin goes on
                }
            });
            const q = laterQueue();
            const ed = new UniverEditor(h, { undo: 'never', later: q.later });
            expect(() => ed.apply([{ t: 'sheet.set', sheet: 's1', props: { tabColor: '#ff0000' } }])).toThrow(AdapterError);
            expect(() => ed.flush()).toThrow(expect.objectContaining({ code: 'capture-failed' }));
            react.dispose();
            sub.dispose();
            ed.dispose();
        });

        it('a structure mutation whose report never comes is compared whole once a later task has begun, not failed', async () => {
            const h = start(data({ s1: { cellData: { 2: { 0: { v: 'x', t: 1 } } } } }));
            const sub = brokenListener(h, 'sheet.mutation.insert-row');
            const q = laterQueue();
            const ed = new UniverEditor(h, { undo: 'never', later: q.later });
            const before = cloneBook(ed.model);
            expect(() => h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5) })).toThrow(/broken plugin/);
            sub.dispose();
            expect(ed.flush(), 'before a later task, nothing is handed over yet').toEqual([]);
            q.run();
            const ops = ed.flush();
            checkOps(before, ops, h);
            expect(state(ed.model)).toBe(state(readBook(h)));
            ed.dispose();
        });
    });
});

describe('R3A-4 / REQ-AD59 / LIM-AD13: what capture had captured when it failed is handed over with the failure', () => {
    const failure = (fn: () => unknown): AdapterError => {
        try {
            fn();
        } catch (e) {
            return e as AdapterError;
        }
        throw new Error('expected a failure');
    };

    // what makes capture fail here is a row count that is no whole number, which only a Univer that does odd things holds
    // (REQ-AD27): set on the sheet's snapshot, then a cell of that sheet written. Until round 6 it was a workbook name too
    // long for the model, and until round 7 the row count mutation with 2.5; both are refused before Univer executes them
    // now (REQ-AD86, REQ-AD100)
    const brokenCount = (h: Headless) => {
        (workbookOf(h).getSheetBySheetId('s2')!.getConfig() as { rowCount: number }).rowCount = 2.5;
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's2', cellValue: { 0: { 0: { v: 'odd', t: 1 } } } });
    };

    it('a local edit, then an operation the model refuses in the same flush: the edit comes with the failure, the same each time, until load', () => {
        const h = start(data({ s1: {}, s2: {} }));
        const ed = new UniverEditor(h, { undo: 'never' });
        const snapshot = cloneBook(ed.model);
        setCell(h, 3, 0, 'mine');
        brokenCount(h);
        const first = failure(() => ed.flush());
        expect(first.code).toBe('capture-failed');
        expect(kinds([...(first.captured ?? [])])).toEqual(['cells.set 3']);
        const again = failure(() => ed.flush());
        expect(again, 'the failure is sticky: the same object, the same operations').toBe(first);
        ed.load(snapshot);
        expect(ed.flush(), 'after the load nothing of it is left').toEqual([]);
        // a second failure carries only what was captured since the load
        setCell(h, 5, 0, 'later');
        brokenCount(h);
        const second = failure(() => ed.flush());
        expect(kinds([...(second.captured ?? [])])).toEqual(['cells.set 5']);
        ed.dispose();
    });

    it('a local edit settled before a mutation without a rule whose report never comes (the reviewer\'s p09)', () => {
        const h = start(data({ s1: {} }));
        const reg = h.commands.registerCommand({ id: 'test.mutation.document', type: 2, handler: () => true });
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'test.mutation.document') throw new Error('a broken plugin');
        });
        const q = laterQueue();
        const ed = new UniverEditor(h, { undo: 'never', later: q.later });
        setCell(h, 3, 0, 'mine');
        expect(() => h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' })).toThrow(/broken plugin/);
        q.run();
        const e = failure(() => ed.flush());
        expect(e.code).toBe('capture-failed');
        expect(kinds([...(e.captured ?? [])])).toEqual(['cells.set 3']);
        sub.dispose();
        reg.dispose();
        ed.dispose();
    });

    // round 15 (R15A-B5, REQ-AD14): an `onUnknown` that throws, the failure of the next two until then, is the host's and
    // isolated, no capture failure (adapters.r15b.test.ts); what throws inside the callback now is capture's own reading of
    // the parameters as JSON when it makes the exclusive operation (`plainJson`: a BigInt, which Univer never reads), so
    // the exclusive operation itself is not made
    it('a failure inside a capture callback: what was captured up to it comes with it', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h, { undo: 'never' });
        setCell(h, 3, 0, 'mine');
        h.commands.syncExecuteCommand('sheet.mutation.set-workbook-calculation-settings', { unitId: 'wb', settings: { a: 1 }, odd: 1n });
        const e = failure(() => ed.flush());
        expect(e.code).toBe('capture-failed');
        expect(kinds([...(e.captured ?? [])])).toEqual(['cells.set 3']);
        ed.dispose();
    });

    it('a failure inside a capture callback that runs with a report microtasks later is announced: the next pump finds it (REQ-AD59)', async () => {
        const h = start(data({ s1: {} }));
        const q = laterQueue();
        const p = pumped(h, { later: q.later });
        // the pump in the gap finds nothing to hand over; the failure comes with the report, after it
        const params = PROTECTIONS[0]![2]('s1') as { rule: object };
        // the command hands its rule to its mutation as it is
        expect(await h.commands.executeCommand(PROTECTIONS[0]![1], { ...params, rule: { ...params.rule, odd: 1n } })).toBe(true);
        await pause();
        expect(p.sent).toEqual([]);
        expect(p.errors.map((e) => e.code)).toEqual(['capture-failed']);
        expect(kinds([...(p.errors[0]!.captured ?? [])])).toEqual([]);
        p.ed.dispose();
    });

    it('a failure while Univer is compared after remote operations carries no local edits: what it found is not one', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        // something answers a remote write with writes of its own, one of which the model refuses; marked as Univer marks
        // its own side effects (`onlyLocal`): since round 15 ones without such an option are refused before they run
        // (REQ-AD167)
        const sub = h.commands.onMutationExecutedForCollab((info) => {
            if (info.id === 'sheet.mutation.set-tab-color') {
                h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 6: { 0: { v: 'side effect', t: 1 } } } }, { onlyLocal: true });
                h.commands.syncExecuteCommand('sheet.mutation.set-workbook-name', { unitId: 'wb', name: 'x'.repeat(2000) }, { onlyLocal: true });
            }
        });
        expect(() => ed.apply([{ t: 'sheet.set', sheet: 's1', props: { tabColor: '#ff0000' } }])).toThrow(AdapterError);
        sub.dispose();
        const e = failure(() => ed.flush());
        expect(e.code).toBe('capture-failed');
        expect(e.captured ?? []).toEqual([]);
        ed.dispose();
    });

    it('a failed apply carries no local edits: there were none (REQ-AD2), and what it left behind is not one', () => {
        const h = start(data({ s1: { cellData: { 0: { 0: { v: '12' } } } } }));
        const ed = new UniverEditor(h);
        ed.model.sheets.get('s1')!.cells.set(3, new Map([[3, { c: { v: '12', t: 2 } }]]));
        expect(() => ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 3: { 3: { c: { v: '12', t: 2 } } } } }])).toThrow(AdapterError);
        const e = failure(() => ed.flush());
        expect(e.code).toBe('capture-failed');
        expect(e.captured ?? []).toEqual([]);
        ed.dispose();
    });
});

describe('R3A-2 / REQ-AD41: a remote write that leaves the value alone, on a value Univer holds without a type', () => {
    const VALUES: Array<Record<string, unknown>> = [{ v: '12' }, { v: 'TRUE' }, { v: '0012' }, { v: true }, { v: 12 }, { v: 'abc' }];
    const raw = () => {
        const row: Record<string, unknown> = {};
        VALUES.forEach((v, i) => (row[i] = v));
        return data({ s1: { columnCount: 8, cellData: { 0: row } } });
    };
    for (const kind of ['attached to the raw workbook', 'loaded'] as const) {
        for (let i = 0; i < VALUES.length; i++) {
            it(`custom metadata on ${JSON.stringify(VALUES[i])}, replica ${kind}`, async () => {
                const replica = start(raw());
                const target = readBook(replica);
                const red = new UniverEditor(replica, { undo: 'never' });
                if (kind === 'loaded') red.load(target);
                const author = fresh(target);
                const cap = new Capture(author, readBook(author));
                cap.start();
                expect(await author.commands.executeCommand(SetRangeCustomMetadataCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, i, i), customMetadata: { custom: { k: 1 } } })).toBe(true);
                const ops = cap.flush();
                expect(ops.length).toBeGreaterThan(0);
                expect(red.flush()).toEqual([]);
                expect(() => red.apply(ops), 'the replica must not ask for a resync').not.toThrow();
                expect(red.flush()).toEqual([]);
                expect(state(readBook(replica))).toBe(state(readBook(author)));
                expect(viewDiff(viewOf(replica), viewOf(author))).toEqual([]);
                cap.dispose();
                red.dispose();
            });
        }
    }

    it('after a load, no cell in Univer lacks the type the model gives it', () => {
        const h = start(raw());
        const ed = new UniverEditor(h, { undo: 'never' });
        const target = readBook(h);
        ed.load(target);
        const ws = workbookOf(h).getSheetBySheetId('s1')!;
        for (let i = 0; i < VALUES.length; i++) {
            const cell = ws.getCellRaw(0, i) as { t?: unknown } | undefined;
            expect(cell?.t, `cell ${i}`).toBe(target.sheets.get('s1')!.cells.get(0)!.get(i)!.c!.t);
        }
        ed.dispose();
    });
});

/** Load the workbook's own reading into it, as the creator's session does, and compare with a Univer built from that state. */
function loadOwn(d: Record<string, unknown>) {
    const live = start(d);
    const target = readBook(live);
    const ed = new UniverEditor(live, { undo: 'never' });
    ed.load(target);
    const joiner = fresh(target);
    return { live, target, ed, joiner };
}

describe('R3A-3 / REQ-AD66 / REQ-AD68: after load, Univer holds what a Univer built from the state holds, raw leftovers included', () => {
    it('merges the model cannot have: overlapping, duplicated, beyond the counts, one cell (the reviewer\'s p06 loadMerges)', () => {
        const { live, target, ed, joiner } = loadOwn(data({
            s1: { cellData: { 0: { 0: { v: 1 }, 1: { v: 2 } }, 1: { 1: { v: 3 } } }, mergeData: [range(0, 1, 0, 1), range(1, 2, 1, 2), range(5, 6, 0, 0), range(5, 6, 0, 0), range(8, 12, 0, 1), range(4, 4, 4, 4)] },
        }));
        expect(target.sheets.get('s1')!.merges).toEqual([{ r0: 5, r1: 6, c0: 0, c1: 0 }]);
        expect(state(readBook(live))).toBe(state(target));
        expect(viewDiff(viewOf(live), viewOf(joiner))).toEqual([]);
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });

    const ODD: Array<[string, Record<string, unknown>]> = [
        ['freeze xSplit as a string', { freeze: { xSplit: '2', ySplit: 1, startRow: 1, startColumn: 2 } }],
        ['freeze startColumn without xSplit', { freeze: { xSplit: 0, ySplit: 0, startRow: 3, startColumn: 3 } }],
        ['freeze with a fractional split', { freeze: { xSplit: 1.5, ySplit: 0, startRow: -1, startColumn: 1 } }],
        ['showGridlines 2', { showGridlines: 2 }],
        ['tabColor a number', { tabColor: 5 }],
        ['hidden "1"', { hidden: '1' }],
        ['hidden true', { hidden: true }],
        ['hidden null', { hidden: null }],
        ['hidden "0"', { hidden: '0' }],
        ['hidden false', { hidden: false }],
        ['rightToLeft "1"', { rightToLeft: '1' }],
        ['rightToLeft true', { rightToLeft: true }],
        ['tabColor an object', { tabColor: { rgb: '#f00' } }],
        ['gridlinesColor a number', { gridlinesColor: 7 }],
        ['defaultStyle an unknown style id', { defaultStyle: 'nosuch' }],
        ['defaultRowHeight -1', { defaultRowHeight: -1 }],
        ['defaultColumnWidth "50"', { defaultColumnWidth: '50' }],
    ];
    for (const [name, extra] of ODD) {
        it(`sheet setting: ${name} (the reviewer's p07)`, () => {
            const { live, target, ed, joiner } = loadOwn(data({ s1: { cellData: { 0: { 0: { v: 1 } } }, ...extra }, s2: { rowCount: 5, columnCount: 5 } }));
            expect(state(readBook(live))).toBe(state(target));
            expect(viewDiff(viewOf(live), viewOf(joiner))).toEqual([]);
            // the model's reading wins: Univer now holds what a Univer built from the model holds (a style id is held
            // as the style it stands for: Univer reads it through the style table, where an unknown id is no style)
            const setting = (h: Headless, key: string) => {
                const v = (worksheetOf(h, 's1')!.getConfig() as unknown as Record<string, unknown>)[key];
                return canon(((key === 'defaultStyle' && typeof v === 'string' ? workbookOf(h).getStyles().get(v) : v) ?? null) as never);
            };
            for (const key of Object.keys(extra)) expect(setting(live, key), key).toBe(setting(joiner, key));
            expect(ed.flush()).toEqual([]);
            ed.dispose();
        });
    }

    it('a workbook name that is not a string', () => {
        const { live, target, ed, joiner } = loadOwn(data({ s1: {} }, { name: 5 }));
        expect(state(readBook(live))).toBe(state(target));
        expect(viewDiff(viewOf(live), viewOf(joiner))).toEqual([]);
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });

    it('creator and joiner stay alike after further edits and a sheet insertion (the reviewer\'s p08)', async () => {
        const { live: creator, target, ed, joiner } = loadOwn(data({ s1: { cellData: { 0: { 0: { v: 'secret' } } }, hidden: '1' }, s2: { rowCount: 5, columnCount: 5 } }));
        const red = new UniverEditor(joiner, { undo: 'never' });
        expect(viewDiff(viewOf(creator), viewOf(joiner))).toEqual([]);
        expect(workbookOf(creator).getSheetBySheetId('s1')!.isSheetHidden()).toBe(workbookOf(joiner).getSheetBySheetId('s1')!.isSheetHidden());
        creator.commands.syncExecuteCommand('sheet.operation.set-worksheet-active', { unitId: 'wb', subUnitId: 's2' });
        await creator.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's2', range: range(0, 0, 0, 0), value: { v: 1 } });
        await creator.commands.executeCommand(InsertSheetCommand.id, { unitId: 'wb', index: 2, sheet: { id: 's3', name: 'S3' } });
        await pause();
        const ops = ed.flush();
        checkOps(target, ops, creator);
        red.apply(ops);
        expect(red.flush()).toEqual([]);
        expect(viewDiff(viewOf(creator), viewOf(joiner))).toEqual([]);
        ed.dispose();
        red.dispose();
    });
});

describe('R3A-5: the witnesses of the surviving mutants M21, M25, M6', () => {
    /** An author capture and a replica editor on the same two-sheet book, s1 active on the author. */
    function pair(d = data({ s1: {}, s2: {} })) {
        const author = start(d);
        const replica = start(d);
        author.commands.syncExecuteCommand('sheet.operation.set-worksheet-active', { unitId: 'wb', subUnitId: 's1' });
        const cap = new Capture(author, readBook(author));
        cap.start();
        const red = new UniverEditor(replica, { undo: 'never' });
        return { author, replica, cap, red, before: cloneBook(cap.model) };
    }

    function settleAndCompare(p: ReturnType<typeof pair>): Op[] {
        const ops = p.cap.flush();
        checkOps(p.before, ops, p.author);
        expect(state(p.cap.model)).toBe(state(readBook(p.author)));
        p.red.apply(ops);
        expect(p.red.flush()).toEqual([]);
        expect(state(readBook(p.replica))).toBe(state(readBook(p.author)));
        expect(viewDiff(viewOf(p.author), viewOf(p.replica))).toEqual([]);
        return ops;
    }

    it('M21 / REQ-AD26: a column width, then the removal of a column before it, in one flush', async () => {
        const p = pair();
        await p.author.commands.executeCommand(SetColWidthCommand.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(0, 9, 3, 3)], value: 140 });
        await p.author.commands.executeCommand(RemoveColByRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 0, 0) });
        const ops = settleAndCompare(p);
        expect(ops).toEqual([{ t: 'cols.remove', sheet: 's1', at: 0, n: 1 }, { t: 'cols.set', sheet: 's1', cols: { 2: { w: 140 } } }]);
    });

    it('M25 / REQ-AD61: a row count made smaller and undone within one flush keeps what lay beyond', async () => {
        const p = pair(data({ s1: { cellData: { 8: { 0: { v: 'low', t: 1 } } } }, s2: {} }));
        p.author.instances.focusUnit('wb');
        expect(await p.author.commands.executeCommand(SetWorksheetRowCountCommand.id, { unitId: 'wb', subUnitId: 's1', rowCount: 6 })).toBe(true);
        expect(await p.author.commands.executeCommand(UndoCommand.id)).toBe(true);
        const ops = settleAndCompare(p);
        expect(ops).toEqual([]);
        expect(worksheetOf(p.author, 's1')!.getCellRaw(8, 0)).toMatchObject({ v: 'low' });
    });

    // round 27 (R27A-C5, lane C's mc4 and c14): the column half of `dropGhosts`; before the undo's count change Univer holds
    // 6 columns, the model still 12 (nothing flushed): what lies between is the model's and stays
    it('M25 / REQ-AD61 (columns): a column count made smaller and undone within one flush keeps what lay beyond', async () => {
        const p = pair(data({ s1: { columnCount: 12, cellData: { 0: { 8: { v: 'right', t: 1 } } } }, s2: {} }));
        p.author.instances.focusUnit('wb');
        expect(await p.author.commands.executeCommand(SetWorksheetColumnCountCommand.id, { unitId: 'wb', subUnitId: 's1', columnCount: 6 })).toBe(true);
        expect(await p.author.commands.executeCommand(UndoCommand.id)).toBe(true);
        const ops = settleAndCompare(p);
        expect(ops).toEqual([]);
        expect(worksheetOf(p.author, 's1')!.getCellRaw(0, 8)).toMatchObject({ v: 'right' });
    });

    it('M6 / REQ-AD5: a sheet copied while it lists merges the model cannot have is inserted without them on both sides', async () => {
        const p = pair();
        // a plugin (or Univer itself, ASM-AD8) leaves overlapping and one-cell merges on s1
        p.author.commands.syncExecuteCommand(AddWorksheetMergeMutation.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(0, 1, 0, 1), range(1, 2, 1, 2), range(4, 4, 4, 4), range(6, 7, 0, 0)] });
        await p.author.commands.executeCommand(CopySheetCommand.id, { unitId: 'wb', subUnitId: 's1' });
        await pause();
        const ops = settleAndCompare(p);
        expect(ops.map((o) => o.t)).toContain('sheet.insert');
        const copy = workbookOf(p.author).getSheets().find((ws) => !['s1', 's2'].includes(ws.getSheetId()))!;
        expect(copy.getMergeData().map((m) => [m.startRow, m.endRow, m.startColumn, m.endColumn])).toEqual([[6, 7, 0, 0]]);
    });
});

/**
 * A Univer that does not do as it is told (R3A-6): one mutation, when the adapters execute it, is skipped (it
 * "succeeds" without doing anything), refused (returns false) or run with other parameters. Everything else is the
 * real Univer.
 */
function disobedient(h: Headless, id: string | readonly string[], how: 'skip' | 'refuse' | ((p: Record<string, unknown>) => Record<string, unknown>)): UniverHandle {
    const real = h.commands;
    const ids: readonly string[] = typeof id === 'string' ? [id] : id;
    const intercept = (cid: string, params?: object, options?: IExecutionOptions): boolean => {
        if (!ids.includes(cid)) return real.syncExecuteCommand(cid, params, options);
        if (how === 'skip') return true;
        if (how === 'refuse') return false;
        return real.syncExecuteCommand(cid, how(JSON.parse(JSON.stringify(params ?? {})) as Record<string, unknown>), options);
    };
    const commands = new Proxy(real, {
        get: (target, key) => {
            if (key === 'syncExecuteCommand') return intercept;
            const v = Reflect.get(target, key, target) as unknown;
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
    });
    return { unitId: h.unitId, commands, instances: h.instances };
}

/** Apply `op` through a disobedient Univer: the model already holds its effect (as in `UniverEditor.apply`). */
function applyThrough(h: Headless, bench: UniverHandle, op: Op): () => void {
    const model = readBook(h);
    applyOp(model, op);
    return () => applyToUniver(bench, model, op);
}

const mismatch = expect.objectContaining({ code: 'apply-mismatch' });

describe('R3A-6 / REQ-AD7 / REQ-AD52: every read-back check of apply notices a Univer that did not do as told', () => {
    const d = () => data({ s1: { cellData: { 1: { 1: { v: 'x', t: 1 } } }, mergeData: [range(4, 5, 0, 1)] }, s2: { rowCount: 5, columnCount: 5 } });

    it('M11 / REQ-AD46: a row insertion Univer did not carry out', () => {
        const h = start(d());
        expect(applyThrough(h, disobedient(h, 'sheet.mutation.insert-row', 'skip'), { t: 'rows.insert', sheet: 's1', at: 2, n: 1 })).toThrow(mismatch);
    });

    it('M12 / REQ-AD48: an inserted sheet whose merges Univer lists twice', () => {
        const h = start(d());
        const raw = { name: 'NEW', rowCount: 6, columnCount: 4, cellData: {}, mergeData: [range(0, 1, 0, 1)] };
        const bench = disobedient(h, 'sheet.mutation.insert-sheet', (p) => {
            const sheet = p.sheet as { mergeData: unknown[] };
            sheet.mergeData = [...sheet.mergeData, ...sheet.mergeData];
            return p;
        });
        expect(applyThrough(h, bench, { t: 'sheet.insert', sheet: 'n1', index: 2, raw } as Op)).toThrow(mismatch);
    });

    it('M33 / REQ-AD48: a sheet Univer inserted at another place', () => {
        const h = start(d());
        const raw = { name: 'NEW', rowCount: 6, columnCount: 4, cellData: {} };
        const bench = disobedient(h, 'sheet.mutation.insert-sheet', (p) => ({ ...p, index: 0 }));
        expect(applyThrough(h, bench, { t: 'sheet.insert', sheet: 'n1', index: 2, raw } as Op)).toThrow(mismatch);
    });

    it('M29 / REQ-AD49: a sheet property Univer did not write', () => {
        const h = start(d());
        expect(applyThrough(h, disobedient(h, 'sheet.mutation.set-tab-color', 'skip'), { t: 'sheet.set', sheet: 's1', props: { tabColor: '#ff0000' } })).toThrow(mismatch);
    });

    it('M30 / REQ-AD50: a workbook name Univer did not write', () => {
        const h = start(d());
        expect(applyThrough(h, disobedient(h, 'sheet.mutation.set-workbook-name', 'skip'), { t: 'book.set', props: { name: 'Other' } })).toThrow(mismatch);
    });

    it('M31 / REQ-AD48: a sheet Univer did not remove', () => {
        const h = start(d());
        expect(applyThrough(h, disobedient(h, 'sheet.mutation.remove-sheet', 'skip'), { t: 'sheet.remove', sheet: 's2', index: 1 })).toThrow(mismatch);
    });

    it('REQ-AD66 / REQ-AD69: a sheet setting Univer does not write at load, nor by a replacement of the sheet, is reported, not left as it was', () => {
        const h = start(data({ s1: { tabColor: 5 } }));
        const target = readBook(h);
        const ed = new UniverEditor(disobedient(h, ['sheet.mutation.set-tab-color', 'sheet.mutation.insert-sheet'], 'skip'), { undo: 'never' });
        expect(() => ed.load(target)).toThrow(mismatch);
        ed.dispose();
    });

    it('REQ-AD69: a sheet setting Univer does not write in place at load: the sheet is replaced whole', () => {
        const h = start(data({ s1: { tabColor: 5, cellData: { 1: { 1: { v: 'kept', t: 1 } } } } }));
        const target = readBook(h);
        const ed = new UniverEditor(disobedient(h, 'sheet.mutation.set-tab-color', 'skip'), { undo: 'never' });
        ed.load(target);
        expect(worksheetOf(h, 's1')!.getConfig().tabColor ?? null).toBe(target.sheets.get('s1')!.props.tabColor ?? null);
        expect(state(readBook(h))).toBe(state(target));
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });

    it('REQ-AD69: a sheet that still holds, after its replacement, a form the model reads alike is reported by the final comparison', () => {
        // this Univer writes every tab colour as 5, which the model reads as no colour: only the raw comparison sees it
        const h = start(data({ s1: { tabColor: 5 } }));
        const target = readBook(h);
        const ed = new UniverEditor(disobedient(h, ['sheet.mutation.set-tab-color', 'sheet.mutation.insert-sheet'], (p) => (p.sheet ? { ...p, sheet: { ...(p.sheet as object), tabColor: 5 } } : { ...p, color: 5 })), { undo: 'never' });
        expect(() => ed.load(target)).toThrow(expect.objectContaining({ code: 'apply-mismatch', message: expect.stringContaining('does not hold the loaded state') }));
        expect(state(readBook(h)), 'the model reads it alike: only the raw comparison tells').toBe(state(target));
        ed.dispose();
    });

    it('a refusal is reported as such (REQ-AD7)', () => {
        const h = start(d());
        expect(applyThrough(h, disobedient(h, 'sheet.mutation.remove-sheet', 'refuse'), { t: 'sheet.remove', sheet: 's2', index: 1 })).toThrow(expect.objectContaining({ code: 'apply-failed' }));
    });

    it('M34 / REQ-AD46: a freeze Univer left where the model has it is not written again', () => {
        const h = start(d());
        const frozen: string[] = [];
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'sheet.mutation.set-frozen') frozen.push(JSON.stringify(info.params));
        });
        applyThrough(h, h, { t: 'rows.insert', sheet: 's1', at: 2, n: 1 })();
        sub.dispose();
        expect(frozen).toEqual([]);
    });
});

describe('R3A-6 / REQ-AD67 / 04 §7 #15: the defensive checks of capture, against a Univer that does odd things', () => {
    function watched(d: Record<string, unknown>) {
        const h = start(d);
        const q = laterQueue();
        const cap = new Capture(h, readBook(h), { later: q.later });
        cap.start();
        return { h, cap, q, before: cloneBook(cap.model) };
    }

    it('M8 / REQ-AD27: a row count that is not a number fails the capture instead of dropping every cell', () => {
        const { h, cap, q } = watched(data({ s1: { cellData: { 1: { 1: { v: 'x', t: 1 } } } } }));
        // the row count mutation with NaN is refused before it runs since round 7 (REQ-AD100); a Univer that holds such a
        // count all the same (set on the snapshot) is what this guards against
        (workbookOf(h).getSheetBySheetId('s1')!.getConfig() as { rowCount: number }).rowCount = Number.NaN;
        h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v: 'odd', t: 1 } } } });
        q.run();
        expect(() => cap.flush()).toThrow(expect.objectContaining({ code: 'capture-failed' }));
        cap.dispose();
    });

    it('M15 / REQ-AD26: row ranges that are not integers make the whole sheet compared', () => {
        const { h, cap, q, before } = watched(data({ s1: {} }));
        // Univer counts from the string onwards and hides rows 1 and 2
        h.commands.syncExecuteCommand('sheet.mutation.set-row-hidden', { unitId: 'wb', subUnitId: 's1', ranges: [{ startRow: '1', endRow: 2, startColumn: 0, endColumn: 5 }] });
        q.run();
        const ops = cap.flush();
        checkOps(before, ops, h);
        expect(readBook(h).sheets.get('s1')!.rows.get(2)).toMatchObject({ hd: 1 });
        cap.dispose();
    });

    it('M16 / REQ-AD67: a row move whose target lies beyond the sheet is compared, not emitted from its parameters', () => {
        const { h, cap, q, before } = watched(data({ s1: { cellData: { 1: { 0: { v: 'moved', t: 1 } }, 3: { 0: { v: 'stays', t: 1 } } } } }));
        h.commands.syncExecuteCommand('sheet.mutation.move-rows', { unitId: 'wb', subUnitId: 's1', sourceRange: range(1, 1, 0, 5), targetRange: range(50, 50, 0, 5) });
        q.run();
        const ops = cap.flush();
        checkOps(before, ops, h);
        cap.dispose();
    });
});

describe('found while fixing R3A-1: a structure mutation or a protection mutation executed directly through executeCommand (the reviewer\'s doubts 2 and 3)', () => {
    it('a row insertion executed through executeCommand, flushed by the session\'s pump in its gap, is captured as rows.insert', async () => {
        const h = start(data({ s1: { cellData: { 0: { 0: { v: 'a', t: 1 } }, 1: { 0: { v: 'b', t: 1 } } } } }));
        const before = readBook(h);
        const p = pumped(h);
        setCell(h, 5, 2, 'mine');
        expect(await h.commands.executeCommand('sheet.mutation.insert-row', { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 5) })).toBe(true);
        await pause();
        expect(p.errors).toEqual([]);
        // the intent stays: a row inserted at 1, not rows appended at the end and cells rewritten; the edit made
        // before it is compared afterwards, where the insertion moved it (REQ-AD26, as for a synchronous insertion)
        expect(p.sent.map((o) => o.t)).toEqual(['rows.insert', 'cells.set']);
        expect(p.sent[0]).toMatchObject({ t: 'rows.insert', sheet: 's1', at: 1, n: 1 });
        expect(Object.keys((p.sent[1] as { cells: object }).cells)).toEqual(['6']);
        checkOps(before, p.sent, h);
        p.ed.dispose();
    });

    it('a protection mutation executed directly, as the sheets facade does (FRange protection remove, unprotectRules): one exclusive operation, no failure', async () => {
        const h = start(data({ s1: {} }));
        expect(await h.commands.executeCommand(AddRangeProtectionCommand.id, { permissionId: 'p2', rule: { unitId: 'wb', subUnitId: 's1', ranges: [range(0, 1, 0, 1)], unitType: 3, description: 'd' } })).toBe(true);
        const ruleId = (workbookOf(h) as unknown as { _rangeRuleId?: string })._rangeRuleId;
        void ruleId;
        const before = readBook(h);
        const unknown: string[] = [];
        const p = pumped(h, { onUnknown: (id) => unknown.push(id) });
        setCell(h, 4, 0, 'before');
        const done = h.commands.executeCommand('sheet.mutation.delete-range-protection', { unitId: 'wb', subUnitId: 's1', ruleIds: ['nosuch'] });
        setCell(h, 5, 0, 'after');
        await done;
        await pause();
        expect(p.errors).toEqual([]);
        expect(kinds(p.sent)).toEqual(['cells.set 4', 'exclusive', 'cells.set 5']);
        expect(unknown).toEqual(['sheet.mutation.delete-range-protection']);
        checkOps(before, p.sent, h);
        p.ed.dispose();
    });
});

describe('found while taking in OT_VERSION 3: sheet names that differ in case only (02 INV-M4) are one name to the capture too', () => {
    it('a sheet renamed locally to another sheet\'s name in other case is renamed back in Univer, nothing sent', async () => {
        const h = start(data({ s1: { name: 'Data' }, s2: { name: 'Other' } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        // Univer's command would accept it (ASM-AD11); since round 7 its rename is refused before it runs, so that the
        // formula plugin's rewrites that follow it never run (REQ-AD101, R7A-A4): the command fails
        expect(await h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's2', name: 'data' })).toBe(false);
        expect(ed.flush()).toEqual([]);
        expect(workbookOf(h).getSheetBySheetId('s2')!.getName()).toBe('Other');
        expect(state(readBook(h))).toBe(state(ed.model));
        ed.dispose();
    });

    it('a sheet inserted under another sheet\'s name in other case is inserted under a name of its own', async () => {
        const h = start(data({ s1: { name: 'Data' } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        const before = cloneBook(ed.model);
        // the command would pick a free name ("DATA1"); the mutation, as a plugin or a replay runs it, does not check
        const sheet = mergeWorksheetSnapshotWithDefault({ id: 's3', name: 'DATA', rowCount: 5, columnCount: 5 });
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet })).toBe(true);
        expect(workbookOf(h).getSheetBySheetId('s3'), 'Univer inserted it').toBeDefined();
        const ops = ed.flush();
        checkOps(before, ops, h);
        const names = workbookOf(h).getSheets().map((ws) => ws.getName().toLowerCase());
        expect(new Set(names).size).toBe(names.length);
        ed.dispose();
    });

    it('two sheets that swap their names in other case: renamed through a parking name, every step valid', () => {
        const h = start(data({ s1: { name: 'a' }, s2: { name: 'b' } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        const before = cloneBook(ed.model);
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: 's1', name: 'B' });
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-name', { unitId: 'wb', subUnitId: 's2', name: 'A' });
        const ops = ed.flush();
        checkOps(before, ops, h);
        expect(workbookOf(h).getSheets().map((ws) => ws.getName())).toEqual(['B', 'A']);
        ed.dispose();
    });

    it('a sheet renamed to its own name in other case is one rename', () => {
        const h = start(data({ s1: { name: 'Data' }, s2: {} }));
        const ed = new UniverEditor(h, { undo: 'never' });
        h.commands.syncExecuteCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's1', name: 'DATA' });
        expect(ed.flush()).toEqual([{ t: 'sheet.set', sheet: 's1', props: { name: 'DATA' } }]);
        ed.dispose();
    });
});

describe('R3A-5: the two survivors the review left undecided, M7 and M14, have witnesses too', () => {
    it('M7 / REQ-AD64: an empty text Univer holds without a type, in the way of an array formula, keeps its value (editor attached to raw data)', async () => {
        // the formula engine sets v: "" on plain cells in the way of a spill; this cell has that value of its own
        const h = start(data({ s1: { cellData: { 6: { 2: { v: '' } }, 7: { 2: { v: 'y', t: 1 } } } } }), { formula: true });
        const ed = new UniverEditor(h, { undo: 'never' });
        expect(ed.model.sheets.get('s1')!.cells.get(6)?.get(2)).toEqual({ c: { v: '', t: 1 } });
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(5, 5, 1, 1), value: { f: '=SEQUENCE(3,2)' } });
        await calm();
        const ops = ed.flush();
        expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        expect(state(ed.model), 'the model and Univer still agree on the blocking cell').toBe(state(readBook(h)));
        expect(readBook(h).sheets.get('s1')!.cells.get(6)?.get(2)).toEqual({ c: { v: '', t: 1 } });
        ed.dispose();
    });

    it('M14 / REQ-AD57: a remote sheet insertion clears the undo history, so an undo cannot move another sheet by its old index', async () => {
        const h = start(data({ s1: {}, s2: {}, s3: {} }));
        // the default policy 'structure', with Univer's undo service
        const ed = new UniverEditor(h);
        expect(await h.commands.executeCommand(SetWorksheetOrderCommand.id, { unitId: 'wb', subUnitId: 's1', order: 2 })).toBe(true);
        expect(ed.flush()).toEqual([{ t: 'sheet.move', sheet: 's1', to: 2 }]);
        const raw = sheetToRaw(extractSheet({ name: 'NEW', rowCount: 3, columnCount: 3 }), 'n1');
        ed.apply([{ t: 'sheet.insert', sheet: 'n1', index: 0, raw }]);
        const order = [...workbookOf(h).getSheetOrders()];
        expect(order).toEqual(['n1', 's2', 's3', 's1']);
        // the move's undo entry is by index (ASM-AD12): replayed now, it would move another sheet
        expect(await h.commands.executeCommand(UndoCommand.id)).toBe(false);
        expect([...workbookOf(h).getSheetOrders()]).toEqual(order);
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });
});

describe('found while running the mutants: the formula engine\'s blank, seen before its result mutation (ASM-AD21, REQ-AD64)', () => {
    /**
     * The engine, computing an array formula that cannot spill, sets v: "" on the plain cells in its way directly on
     * Univer's cell objects, and writes the same with its result mutation only after a few awaits. A comparison in
     * between (a remote column insertion compares the whole sheet) saw the blank: the simulation with the formula
     * plugin failed now and then with apply-mismatch (seed 9027). Here the engine's two steps are made by hand.
     */
    function blankThenResult(h: Headless, r: number, c: number) {
        const cell = worksheetOf(h, 's1')!.getCellMatrix().getValue(r, c) as Record<string, unknown>;
        cell.v = '';
        // the result is made at the same time (`{ ...cell }` in the engine), and executed later
        const write = { ...cell };
        return () => h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue: { [r]: { [c]: write } } }, { onlyLocal: true, applyFormulaCalculationResult: true });
    }

    it('a remote operation that compares the whole sheet between the two steps is applied, and the result changes nothing', () => {
        const h = start(data({ s1: { cellData: { 3: { 1: { s: { bl: 1 } } } } } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        const result = blankThenResult(h, 3, 1);
        expect(() => ed.apply([{ t: 'cols.insert', sheet: 's1', at: 2, n: 1 }])).not.toThrow();
        result();
        expect(ed.flush()).toEqual([]);
        expect(state(readBook(h))).toBe(state(ed.model));
        expect(readBook(h).sheets.get('s1')!.cells.get(3)?.get(1)).toEqual({ s: { bl: 1 } });
        ed.dispose();
    });

    it('a local whole-sheet comparison between the two steps sends nothing of it', async () => {
        const h = start(data({ s1: { cellData: { 3: { 1: { s: { bl: 1 } } } } } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        const before = cloneBook(ed.model);
        const result = blankThenResult(h, 3, 1);
        h.commands.syncExecuteCommand('sheet.mutation.insert-col', { unitId: 'wb', subUnitId: 's1', range: range(0, 9, 4, 4) });
        const ops = ed.flush();
        expect(ops).toEqual([{ t: 'cols.insert', sheet: 's1', at: 4, n: 1 }]);
        result();
        expect(ed.flush()).toEqual([]);
        checkOps(before, ops, h);
        ed.dispose();
    });

    it('a value of its own is kept: the model\'s empty text, typed, is not the engine\'s blank', () => {
        const h = start(data({ s1: { cellData: { 3: { 1: { v: '', t: 1 } } } } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        ed.apply([{ t: 'cols.insert', sheet: 's1', at: 2, n: 1 }]);
        expect(readBook(h).sheets.get('s1')!.cells.get(3)?.get(1)).toEqual({ c: { v: '', t: 1 } });
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });
});

describe('found in the long run: a formula result made before a remote operation lands on a cell that is no formula (ASM-AD21, REQ-AD64)', () => {
    /**
     * The engine makes its result when it computes and writes it a few awaits later (ASM-AD21). Univer drops a result
     * whose formula has changed in between only for scalar results (`sourceFormulaData`); the result of an array
     * formula (its anchor, `#SPILL!` or the first value) and the copies of the plain cells in its way carry none. A
     * remote operation applied in between left the result to land on a cell that holds no formula: the simulation
     * with the formula plugin failed now and then with apply-failed (long run, seeds 9094, 9052, 9147; the leftover
     * was `{ v: "#SPILL!", t: 1 }` in a cell the model holds empty). Here the engine's two steps are made by hand.
     */
    const resultLater = (h: Headless, cellValue: Record<number, Record<number, Record<string, unknown> | null>>) =>
        () => h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: 's1', cellValue }, { onlyLocal: true, applyFormulaCalculationResult: true });
    const formula = { 2: { 1: { f: '=SEQUENCE(2,2)' }, 2: { v: 'x', t: 1 } } };

    for (const [what, ops, at] of [
        ['the formula is removed', [{ t: 'cells.set', sheet: 's1', cells: { 2: { 1: { c: null } } } }], [2, 1]],
        ['the formula is moved by a column insertion', [{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }], [2, 2]],
        ['the formula is moved by a row removal', [{ t: 'rows.remove', sheet: 's1', at: 0, n: 1 }], [1, 1]],
    ] as Array<[string, Op[], [number, number]]>) {
        it(`${what} in between: the anchor's result is not left in a plain cell, and the next remote operation there applies`, () => {
            const h = start(data({ s1: { cellData: formula } }));
            const ed = new UniverEditor(h, { undo: 'never' });
            const result = resultLater(h, { 2: { 1: { v: '#SPILL!', t: 1 } } });
            ed.apply(ops);
            result();
            expect(state(readBook(h))).toBe(state(ed.model));
            expect(ed.flush()).toEqual([]);
            expect(() => ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 2: { 1: { s: { bl: 1 } } } } }])).not.toThrow();
            const moved = readBook(h).sheets.get('s1')!.cells.get(at[0])?.get(at[1]);
            if (at[0] !== 2 || at[1] !== 1) expect(moved?.c).toEqual({ f: '=SEQUENCE(2,2)' });
            ed.dispose();
        });
    }

    it('a plain cell in the way that a remote write changed in between keeps the remote content and style', () => {
        const h = start(data({ s1: { cellData: formula } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        // the engine's copy of the cell in the way, made when it computed
        const copy = { ...(worksheetOf(h, 's1')!.getCellMatrix().getValue(2, 2) as Record<string, unknown>) };
        const result = resultLater(h, { 2: { 1: { v: '#SPILL!', t: 1 }, 2: copy } });
        ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 2: { 2: { c: { v: 'y', t: 1 }, s: { it: 1 } } } } }]);
        result();
        expect(readBook(h).sheets.get('s1')!.cells.get(2)?.get(2)).toEqual({ c: { v: 'y', t: 1 }, s: { it: 1 } });
        expect(state(readBook(h))).toBe(state(ed.model));
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });

    it('a result never removes a formula cell, and the result of a formula cell still lands', () => {
        const h = start(data({ s1: { cellData: { ...formula, 4: { 0: { f: '=1+1' } } } } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        resultLater(h, { 2: { 1: { v: 7, t: 2 } }, 4: { 0: null } })();
        const matrix = worksheetOf(h, 's1')!.getCellMatrix();
        expect(matrix.getValue(4, 0)).toMatchObject({ f: '=1+1' });
        expect(matrix.getValue(2, 1)).toMatchObject({ f: '=SEQUENCE(2,2)', v: 7, t: 2 });
        expect(state(readBook(h))).toBe(state(ed.model));
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });
});

export type { Workbook };
