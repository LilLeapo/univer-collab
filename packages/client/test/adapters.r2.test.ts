/**
 * Regressions for the second-round review of the Univer adapters (docs/reviews/2026-12-07-impl-r2-adapters.md,
 * R2A-1..R2A-14, and the open questions of spec 04 §7). Each test is the reviewer's probe turned into an
 * assertion; the triage record (docs/reviews/2026-12-07-r2-triage-adapters.md) says which ones failed before
 * the fix.
 *
 * Requirements of spec 04 checked here: REQ-AD24 and its termination argument (R2A-1); REQ-AD15, REQ-AD16, REQ-AD65,
 * REQ-AD67 (R2A-3); REQ-AD64 (R2A-4); REQ-AD61 (R2A-6); REQ-AD29, REQ-AD30 (R2A-7); REQ-AD3, REQ-AD46 (R2A-8);
 * REQ-AD18 (R2A-9); REQ-AD28, REQ-AD45 (R2A-10); REQ-AD54, REQ-AD58 (R2A-11); REQ-AD6, REQ-AD19, REQ-AD63 (R2A-12);
 * REQ-AD60 (R2A-13); REQ-AD31, REQ-AD62, REQ-AD67 (R2A-14); REQ-AD38, REQ-AD59 (#14); REQ-AD67 (#15); REQ-AD35,
 * REQ-AD59, REQ-AD7 (#16); REQ-AD53 (#8); REQ-AD41 (#10); REQ-AD10, REQ-AD13, REQ-AD14, REQ-AD17, REQ-AD22,
 * REQ-AD51.
 */
import type { Book, Op } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, digestBook, limitCheck, precheck, validateOp } from '@univer-collab/ot';
import { IUndoRedoService, mergeWorksheetSnapshotWithDefault, UndoCommand } from '@univerjs/core';
import {
    AddWorksheetMergeMutation, InsertRowMutation, InsertSheetCommand, MoveRowsMutation, RemoveSheetCommand, SetFrozenCommand, SetRangeValuesCommand,
    SetRangeValuesMutation, SetRowDataMutation, SetRowHeightCommand, SetStyleCommand, SetWorkbookNameCommand, SetWorksheetColumnCountCommand,
    SetWorksheetActiveOperation, SetWorksheetNameCommand, SetWorksheetNameMutation, SetWorksheetRowCountCommand, SetWorksheetShowCommand,
} from '@univerjs/sheets';
import { engineSettled, headlessFromData, type Headless } from '../../testkit/src/headless';
import { AdapterError, applyToUniver, Capture, readBook, UniverEditor, workbookOf, worksheetOf } from '../src/index';
import { run } from '../src/univer/handle';

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};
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

function start(d: Record<string, unknown>, opts: { formula?: boolean; sheets?: Record<string, unknown> } = {}): Headless {
    const h = headlessFromData(d as never, opts);
    open.push(h);
    // undo only works for the focused unit; an application focuses the workbook it shows
    h.instances.focusUnit(h.unitId);
    return h;
}

/** A flush that cannot hang the test process: a synchronous endless loop would block vitest's own timeout. */
function boundedFlush(capture: Capture | UniverEditor): Op[] {
    const target = (capture instanceof UniverEditor ? capture.capture : capture) as unknown as { emit: (op: Op) => void };
    const original = target.emit;
    let n = 0;
    target.emit = function (this: unknown, op: Op) {
        if (++n > 5000) throw new Error(`flush does not terminate: more than 5000 operations, the last ${JSON.stringify(op)}`);
        return original.call(this, op);
    };
    try {
        return capture.flush();
    } finally {
        target.emit = original;
    }
}

/** The operations must be well formed and valid one after the other on `before`, and take it to Univer's state. */
function checkOps(before: Book, ops: Op[], h: Headless, what = ''): Book {
    const model = cloneBook(before);
    ops.forEach((op, i) => {
        expect(validateOp(op), `${what} op ${i} ${JSON.stringify(op).slice(0, 200)} well formed`).toBe(null);
        expect(precheck(model, op), `${what} op ${i} ${JSON.stringify(op).slice(0, 200)} valid after ${JSON.stringify(ops.slice(0, i)).slice(0, 300)}`).toBe(null);
        expect(limitCheck(model, op), `${what} op ${i} within the limits`).toBe(null);
        applyOp(model, op);
    });
    expect(state(model), `${what} replaying the operations gives Univer's state`).toBe(state(readBook(h)));
    return model;
}

const names = (h: Headless) => workbookOf(h).getSheets().map((s) => s.getName());
const visible = (h: Headless) => workbookOf(h).getSheets().filter((s) => !s.isSheetHidden()).map((s) => s.getSheetId());

describe('R2A-1 / 04 §7 #1: settling sheet names always terminates', () => {
    it('local undo of a rename whose old name another user has taken meanwhile (probe p20)', async () => {
        const h = start(data({ s1: { name: 'S1' }, s2: { name: 'S2' } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        expect(await h.commands.executeCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 's1', name: 'Plan' })).toBe(true);
        expect(ed.flush()).toEqual([{ t: 'sheet.set', sheet: 's1', props: { name: 'Plan' } }]);
        ed.apply([{ t: 'sheet.set', sheet: 's2', props: { name: 'S1' } }]);
        const before = cloneBook(ed.model);
        await h.commands.executeCommand(UndoCommand.id);
        const ops = boundedFlush(ed);
        checkOps(before, ops, h, 'after the undo');
        expect(new Set(names(h)).size, 'Univer is left with unique names').toBe(2);
        expect(state(ed.model)).toBe(state(readBook(h)));
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    }, 20_000);

    it('a rename, a rename into the freed name, and the removal of the first sheet in one flush (04 §7 #1 i)', () => {
        const h = start(data({ a: { name: 'P' }, b: { name: 'Q' }, c: { name: 'R' } }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        expect(h.commands.syncExecuteCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 'a', name: 'Z' })).toBe(true);
        expect(h.commands.syncExecuteCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 'b', name: 'P' })).toBe(true);
        expect(h.commands.syncExecuteCommand(RemoveSheetCommand.id, { unitId: 'wb', subUnitId: 'a' })).toBe(true);
        const ops = boundedFlush(cap);
        checkOps(before, ops, h);
        expect(state(cap.model)).toBe(state(readBook(h)));
        cap.dispose();
    }, 20_000);

    it('Univer accepts a duplicate name; capture neither loops nor replicates it (04 §7 #1 ii)', () => {
        const h = start(data({ a: { name: 'P' }, b: { name: 'Q' }, c: { name: 'R' } }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        h.commands.syncExecuteCommand(SetWorksheetNameCommand.id, { unitId: 'wb', subUnitId: 'a', name: 'Q' });
        const ops = boundedFlush(cap);
        checkOps(before, ops, h);
        expect(new Set(names(h)).size).toBe(3);
        cap.dispose();
    }, 20_000);

    it('names going round a cycle that does not start at the first pending sheet', () => {
        const h = start(data({ a: { name: 'A' }, b: { name: 'B' }, c: { name: 'C' } }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        // a wants B, b and c swap: the first pending sheet is not on the cycle
        for (const [id, name] of [['a', 'X'], ['b', 'T'], ['c', 'B'], ['b', 'C'], ['a', 'D']] as const) {
            h.commands.syncExecuteCommand(SetWorksheetNameMutation.id, { unitId: 'wb', subUnitId: id, name });
        }
        h.commands.syncExecuteCommand(SetWorksheetNameMutation.id, { unitId: 'wb', subUnitId: 'a', name: 'B' });
        h.commands.syncExecuteCommand(SetWorksheetNameMutation.id, { unitId: 'wb', subUnitId: 'c', name: 'D' });
        h.commands.syncExecuteCommand(SetWorksheetNameMutation.id, { unitId: 'wb', subUnitId: 'b', name: 'A' });
        // now a: B, b: A, c: D; the shadow has a: A, b: B, c: C
        const ops = boundedFlush(cap);
        checkOps(before, ops, h);
        cap.dispose();
    }, 20_000);
});

describe('R2A-3: a mutation that executed is never missed, even when another Univer listener throws', () => {
    it('undoing "show" after a remote user hid the other sheet (probe p21)', async () => {
        const h = start(data({ s1: {}, s2: { hidden: 1 } }));
        const ed = new UniverEditor(h, { undo: 'never' });
        expect(await h.commands.executeCommand(SetWorksheetShowCommand.id, { unitId: 'wb', subUnitId: 's2' })).toBe(true);
        expect(ed.flush()).toEqual([{ t: 'sheet.set', sheet: 's2', props: { hidden: 0 } }]);
        ed.apply([{ t: 'sheet.set', sheet: 's1', props: { hidden: 1 } }]);
        const before = cloneBook(ed.model);
        try {
            await h.commands.executeCommand(UndoCommand.id);
        } catch {
            // Univer's own listener may throw; whatever happened, capture must follow
        }
        const ops = boundedFlush(ed);
        checkOps(before, ops, h, 'after the undo');
        expect(visible(h).length, 'the workbook keeps a visible sheet').toBeGreaterThan(0);
        expect(state(ed.model)).toBe(state(readBook(h)));
        ed.dispose();
    });

    it('undoing "insert sheet" after a remote user hid the only other sheet (probe p22)', async () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h, { undo: 'never' });
        expect(await h.commands.executeCommand(InsertSheetCommand.id, { unitId: 'wb', index: 1, sheet: { id: 'n1', name: 'New' } })).toBe(true);
        expect(ed.flush().map((o) => o.t)).toEqual(['sheet.insert']);
        ed.apply([{ t: 'sheet.set', sheet: 's1', props: { hidden: 1 } }]);
        const before = cloneBook(ed.model);
        try {
            await h.commands.executeCommand(UndoCommand.id);
        } catch {
            // see above
        }
        const ops = boundedFlush(ed);
        checkOps(before, ops, h, 'after the undo');
        expect(visible(h).length).toBeGreaterThan(0);
        expect(state(ed.model)).toBe(state(readBook(h)));
        ed.dispose();
    });

    it('a listener that throws after any cell write: the write is still captured', () => {
        const h = start(data({ s1: {} }));
        // registered before the capture: commandExecuted listeners run in registration order, before the collab
        // ones, so this one cuts off every capture listener except the before hook (ASM-AD19)
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === SetRangeValuesMutation.id) throw new Error('a broken plugin');
        });
        const cap = new Capture(h, readBook(h));
        cap.start();
        expect(() => h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 1: { 1: { v: 'x', t: 1 } } } })).toThrow(/broken plugin/);
        sub.dispose();
        const ops = cap.flush();
        expect(ops).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 1: { 1: { c: { v: 'x', t: 1 } } } } }]);
        cap.dispose();
    });

    it('a mutation with no rule whose report is cut off cannot be replicated: capture fails (REQ-AD67, LIM-AD13)', () => {
        const h = start(data({ s1: {} }));
        const reg = h.commands.registerCommand({ id: 'test.mutation.document', type: 2, handler: () => true });
        // R3A-1: the report may still come until every report due has come (CaptureOptions.later, ASM-AD1)
        const later: (() => void)[] = [];
        const cap = new Capture(h, readBook(h), { later: (fn) => later.push(fn) });
        cap.start();
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'test.mutation.document') throw new Error('a broken plugin');
        });
        expect(() => h.commands.syncExecuteCommand('test.mutation.document', { unitId: 'wb', subUnitId: 's1' })).toThrow(/broken plugin/);
        sub.dispose();
        expect(cap.flush(), 'not yet known to be cut off').toEqual([]);
        for (const fn of later.splice(0)) fn();
        expect(() => cap.flush()).toThrow(expect.objectContaining({ code: 'capture-failed' }));
        reg.dispose();
        cap.dispose();
    });
});

describe('R2A-4: formula results are not replicated, and an idle replica sends nothing', () => {
    it('a blocked array formula over style-only cells (probe p95)', async () => {
        const d = data({ s1: {} });
        const author = start(d, { formula: true });
        const replica = start(d, { formula: true });
        await calm();
        const cap = new Capture(author, readBook(author));
        cap.start();
        const ed = new UniverEditor(replica);
        const run = (id: string, p: object) => author.commands.syncExecuteCommand(id, { unitId: 'wb', subUnitId: 's1', ...p });
        run(SetStyleCommand.id, { range: range(5, 5, 2, 2), style: { type: 'bl', value: 1 } });
        run(SetRangeValuesCommand.id, { range: range(6, 6, 2, 2), value: { v: 'x' } });
        ed.apply(cap.flush());
        run(SetRangeValuesCommand.id, { range: range(5, 5, 1, 1), value: { f: '=SEQUENCE(2,2)' } });
        await calm();
        const ops = cap.flush();
        expect(ops).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 5: { 1: { c: { f: '=SEQUENCE(2,2)' } } } } }]);
        expect(ed.flush()).toEqual([]);
        ed.apply(ops);
        await calm();
        expect(ed.flush(), 'the replica computed the same result and has nothing to send').toEqual([]);
        expect(cap.flush()).toEqual([]);
        expect(state(cap.model)).toBe(state(readBook(author)));
        expect(state(readBook(replica))).toBe(state(readBook(author)));
        // the cell the engine wrote into still has nothing but its style
        expect(readBook(author).sheets.get('s1')!.cells.get(5)?.get(2)).toEqual({ s: { bl: 1 } });
        // and a later edit of that cell carries nothing the engine wrote
        run(SetStyleCommand.id, { range: range(5, 5, 2, 2), style: { type: 'it', value: 1 } });
        const later = cap.flush();
        expect(later).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 5: { 2: { s: { it: 1 } } } } }]);
        ed.apply(later);
        expect(state(readBook(replica))).toBe(state(readBook(author)));
        cap.dispose();
        ed.dispose();
    });
});

describe('R2A-6 / 04 §7 #2: a direct change of the row or column count', () => {
    it('shrinking emits only the removal, leaves nothing behind, and growing again brings nothing back', () => {
        const h = start(data({ s1: { cellData: { 8: { 1: { v: 'ghost', t: 1 } }, 2: { 4: { v: 'kept', t: 1 } } }, rowData: { 9: { h: 50 } }, columnData: { 5: { w: 120 } } } }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        let before = cloneBook(cap.model);
        expect(h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { unitId: 'wb', subUnitId: 's1', rowCount: 5 })).toBe(true);
        expect(h.commands.syncExecuteCommand(SetWorksheetColumnCountCommand.id, { unitId: 'wb', subUnitId: 's1', columnCount: 3 })).toBe(true);
        let ops = cap.flush();
        expect(ops).toEqual([{ t: 'rows.remove', sheet: 's1', at: 5, n: 5 }, { t: 'cols.remove', sheet: 's1', at: 3, n: 3 }]);
        checkOps(before, ops, h);
        const raw = workbookOf(h).save().sheets.s1!;
        expect(Object.keys(raw.cellData ?? {}).filter((r) => Number(r) >= 5), 'no cells are left beyond the last row').toEqual([]);
        expect(Object.keys(raw.rowData ?? {}).filter((r) => Number(r) >= 5)).toEqual([]);
        expect(Object.keys(raw.columnData ?? {}).filter((c) => Number(c) >= 3)).toEqual([]);
        before = cloneBook(cap.model);
        expect(h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { unitId: 'wb', subUnitId: 's1', rowCount: 10 })).toBe(true);
        expect(h.commands.syncExecuteCommand(SetWorksheetColumnCountCommand.id, { unitId: 'wb', subUnitId: 's1', columnCount: 6 })).toBe(true);
        ops = cap.flush();
        expect(ops, 'nothing stale comes back as a local edit').toEqual([{ t: 'rows.insert', sheet: 's1', at: 5, n: 5 }, { t: 'cols.insert', sheet: 's1', at: 3, n: 3 }]);
        checkOps(before, ops, h);
        cap.dispose();
    });

    it('a structure command after the shrink in the same flush stays in range', () => {
        const h = start(data({ s1: { cellData: { 8: { 1: { v: 'ghost', t: 1 } } } } }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { unitId: 'wb', subUnitId: 's1', rowCount: 6 });
        h.commands.syncExecuteCommand(SetRowHeightCommand.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(2, 3, 0, 5)], value: 40 });
        checkOps(before, cap.flush(), h);
        cap.dispose();
    });

    // seen in capture.diff with 1500 runs: insert-range-move-right shifting cells past the last column (seed
    // 40639), and the formula plugin moving the formulas of another sheet along with a moved row (seeds 30080,
    // 50033, 70206); the author kept them beyond the counts, where a later change could bring them back
    it('a write that lands beyond the counts is dropped, not kept out of sight (REQ-AD61)', () => {
        const h = start(data({ s1: {} }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v: 'in', t: 1 }, 8: { v: 'right', t: 1 } }, 12: { 0: { v: 'below', t: 1 } } } });
        h.commands.syncExecuteCommand(SetRowDataMutation.id, { unitId: 'wb', subUnitId: 's1', rowData: { 15: { h: 40 } } });
        const ops = cap.flush();
        expect(ops).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 'in', t: 1 } } } } }]);
        checkOps(before, ops, h);
        const raw = workbookOf(h).save().sheets.s1!;
        expect(raw.cellData, 'nothing is kept beyond the counts').toEqual({ 0: { 0: { v: 'in', t: 1 } } });
        expect(Object.keys(raw.rowData ?? {}).filter((r) => Number(r) >= 10)).toEqual([]);
        cap.dispose();
    });

    it('a write beyond the counts does not come into view when the count is raised before the next flush (REQ-AD61)', () => {
        const h = start(data({ s1: {} }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v: 'in', t: 1 }, 8: { v: 'right', t: 1 } } } });
        expect(h.commands.syncExecuteCommand(SetWorksheetColumnCountCommand.id, { unitId: 'wb', subUnitId: 's1', columnCount: 10 })).toBe(true);
        const ops = cap.flush();
        expect(ops).toEqual([{ t: 'cols.insert', sheet: 's1', at: 6, n: 4 }, { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 'in', t: 1 } } } } }]);
        checkOps(before, ops, h);
        cap.dispose();
    });

    it('loading into a Univer that keeps cells beyond a sheet\'s rows leaves none of them (REQ-AD56, REQ-AD61)', () => {
        const h = start(data({ s1: { rowCount: 5, cellData: { 1: { 1: { v: 'a', t: 1 } }, 8: { 0: { v: 'ghost', t: 1 } } } } }));
        const ed = new UniverEditor(h);
        const target = readBook(h);
        target.sheets.get('s1')!.rowCount = 12;
        ed.load(target);
        expect(state(readBook(h))).toBe(state(target));
        const raw = workbookOf(h).save().sheets.s1!;
        expect(JSON.stringify(raw.cellData)).not.toContain('ghost');
        ed.dispose();
    });
});

describe('R2A-7 / 04 §7 #3: row and column properties are read the way the model reads them', () => {
    for (const custom of [{}, { a: null }, { a: {} }, { a: 1, b: {} }]) {
        it(`custom ${JSON.stringify(custom)} next to a height change`, () => {
            const d = data({ s1: { rowData: { 2: { custom } }, columnData: { 1: { custom } } } });
            const h = start(d);
            const replica = start(d);
            const cap = new Capture(h, readBook(h));
            cap.start();
            const ed = new UniverEditor(replica);
            const before = cloneBook(cap.model);
            h.commands.syncExecuteCommand(SetRowHeightCommand.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(2, 2, 0, 5)], value: 50 });
            const ops = cap.flush();
            checkOps(before, ops, h);
            expect(state(cap.model)).toBe(state(readBook(h)));
            ed.apply(ops);
            expect(state(readBook(replica))).toBe(state(readBook(h)));
            cap.dispose();
            ed.dispose();
        });
    }
});

describe('R2A-8 / 04 §7 #9: freeze', () => {
    it('a replica with freezeSync off applies a row insertion above its frozen rows', async () => {
        const d = data({ s1: {} });
        const author = start(d);
        const replica = start(d, { sheets: { freezeSync: false } });
        const cap = new Capture(author, readBook(author));
        cap.start();
        const ed = new UniverEditor(replica);
        expect(await replica.commands.executeCommand(SetFrozenCommand.id, { unitId: 'wb', subUnitId: 's1', startRow: 3, startColumn: -1, ySplit: 3, xSplit: 0 })).toBe(true);
        const frozen = ed.flush();
        expect(frozen, 'the freeze is replicated although Univer marks it local').toEqual([{ t: 'sheet.set', sheet: 's1', props: { freeze: { xSplit: 0, ySplit: 3, startRow: 3, startColumn: -1 } } }]);
        cap.whileApplying(() => {
            applyOp(cap.model, frozen[0]!);
            applyToUniver(author, cap.model, frozen[0]!);
        });
        expect(author.commands.syncExecuteCommand(InsertRowMutation.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 1, 0, 5) })).toBe(true);
        const ops = cap.flush();
        expect(() => ed.apply(ops)).not.toThrow();
        expect(state(readBook(replica))).toBe(state(readBook(author)));
        expect(worksheetOf(replica, 's1')!.getConfig().freeze).toEqual(worksheetOf(author, 's1')!.getConfig().freeze);
        cap.dispose();
        ed.dispose();
    });
});

describe('R2A-9 / LIM-32: the measured automatic row height is not replicated', () => {
    it('an automatic height measurement produces no operation', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        h.commands.syncExecuteCommand('sheet.mutation.set-worksheet-row-auto-height', { unitId: 'wb', subUnitId: 's1', rowsAutoHeightInfo: [{ row: 2, autoHeight: 61 }] });
        expect(ed.flush()).toEqual([]);
        expect(state(ed.model)).toBe(state(readBook(h)));
        ed.dispose();
    });
});

describe('R2A-10: merges are handled in less than quadratic time', () => {
    it('20000 merges: capture and apply of a row insertion', () => {
        const N = 20_000;
        const mergeData = Array.from({ length: N }, (_, i) => ({ startRow: 2 * Math.floor(i / 4) + 1, endRow: 2 * Math.floor(i / 4) + 2, startColumn: 3 * (i % 4), endColumn: 3 * (i % 4) + 1 }));
        const d = data({ s1: { rowCount: 2 * (N / 4) + 10, columnCount: 12, mergeData } });
        const author = start(d);
        const replica = start(d);
        const cap = new Capture(author, readBook(author));
        cap.start();
        const ed = new UniverEditor(replica);
        author.commands.syncExecuteCommand(InsertRowMutation.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 11) });
        let t = performance.now();
        const ops = cap.flush();
        const capture = performance.now() - t;
        t = performance.now();
        ed.apply(ops);
        const apply = performance.now() - t;
        expect(readBook(replica).sheets.get('s1')!.merges.length).toBe(N);
        // quadratic handling takes minutes here (2.2 s for 6000 merges, review R2A-10)
        expect(capture, 'capture ms').toBeLessThan(15_000);
        expect(apply, 'apply ms').toBeLessThan(15_000);
        cap.dispose();
        ed.dispose();
    }, 120_000);
});

describe('R2A-11 / 04 §7 #7: the undo policy works however the editor is made', () => {
    it('an editor made with the constructor forgets the history on a remote structure change (probe p23)', async () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        const undo = h.univer.__getInjector().get(IUndoRedoService);
        expect(await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(2, 2, 1, 1), value: { v: 'mine' } })).toBe(true);
        expect(ed.flush().map((o) => o.t)).toEqual(['cells.set']);
        expect(undo.getUndoRedoStatus('wb').undos).toBe(1);
        ed.apply([{ t: 'rows.insert', sheet: 's1', at: 0, n: 3 }]);
        ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 2: { 1: { c: { v: 'theirs', t: 1 } } } } }]);
        expect(undo.getUndoRedoStatus('wb').undos).toBe(0);
        expect(await h.commands.executeCommand(UndoCommand.id)).toBe(false);
        expect(readBook(h).sheets.get('s1')!.cells.get(2)?.get(1)?.c).toEqual({ v: 'theirs', t: 1 });
        ed.dispose();
    });

    it('there is no editor whose default policy silently does nothing', () => {
        const h = start(data({ s1: {} }));
        const bare = { commands: h.commands, instances: h.instances, unitId: h.unitId };
        expect(() => new UniverEditor(bare)).toThrow(/undo/);
        expect(() => new UniverEditor(bare, { undo: 'never' }).dispose()).not.toThrow();
        expect(() => new UniverEditor(bare, { clearUndo: () => {} }).dispose()).not.toThrow();
    });
});

describe('R2A-12 / 04 §7 #4, #5, #17: mutations capture has no rule for', () => {
    it('one without a unit, one for another unit and the formula engine\'s controls are ignored', () => {
        const h = start(data({ s1: {} }), { formula: true });
        const seen: string[] = [];
        const ed = new UniverEditor(h, { onUnknown: (id) => seen.push(id) });
        // a document mutation (not a formula engine control) that names no unit at all, and succeeds
        const reg = h.commands.registerCommand({ id: 'test.mutation.no-unit', type: 2, handler: () => true });
        let dirty = 0;
        ed.onDirty(() => dirty++);
        h.commands.syncExecuteCommand('formula.mutation.set-formula-calculation-stop', {});
        h.commands.syncExecuteCommand('formula.mutation.set-formula-calculation-notification', { unitId: 'wb' });
        h.commands.syncExecuteCommand('sheet.mutation.set-workbook-calculation-settings', { unitId: 'other', settings: {} });
        expect(h.commands.syncExecuteCommand('test.mutation.no-unit', { subUnitId: 's1' })).toBe(true);
        // and when its report is cut off by a broken listener, nothing is waiting for it either
        const sub = h.commands.onCommandExecuted((info) => {
            if (info.id === 'test.mutation.no-unit') throw new Error('a broken plugin');
        });
        expect(() => h.commands.syncExecuteCommand('test.mutation.no-unit', { subUnitId: 's1' })).toThrow(/broken plugin/);
        sub.dispose();
        expect(dirty, 'nothing to flush was announced').toBe(0);
        expect(ed.flush()).toEqual([]);
        expect(seen).toEqual([]);
        reg.dispose();
        ed.dispose();
    });

    it('a document mutation with no rule becomes exclusive, after what happened before it and with its parameters intact', () => {
        const h = start(data({ s1: {} }));
        const seen: string[] = [];
        const cap = new Capture(h, readBook(h), { onUnknown: (id) => seen.push(id) });
        cap.start();
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v: 'x', t: 1 } } } });
        h.commands.syncExecuteCommand('sheet.mutation.set-workbook-calculation-settings', { unitId: 'wb', settings: {}, keep: null });
        const ops = cap.flush();
        expect(ops.map((o) => o.t)).toEqual(['cells.set', 'exclusive']);
        expect((ops[1] as Extract<Op, { t: 'exclusive' }>).muts).toEqual([{ id: 'sheet.mutation.set-workbook-calculation-settings', params: { unitId: 'wb', settings: {}, keep: null } }]);
        expect(seen).toEqual(['sheet.mutation.set-workbook-calculation-settings']);
        cap.dispose();
    });

    it('an unnamed mutation that changes replicated state while remote operations are applied is noticed', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        const sub = h.commands.onMutationExecutedForCollab((info) => {
            if (info.id === 'sheet.mutation.set-tab-color' && (info.params as { color?: string }).color === 'red') {
                // a plugin that answers a remote write with a write of its own, through a mutation capture has no rule for;
                // marked as Univer marks its own side effects (`onlyLocal`, ASM-AD30): since round 15 one without such an
                // option is refused before it runs (REQ-AD167, adapters.r15.test.ts "R15A-A4"), one with it is what the
                // check after `apply` notices
                h.commands.syncExecuteCommand('test.mutation.side-effect', { unitId: 'wb', subUnitId: 's1' }, { onlyLocal: true });
            }
        });
        const reg = h.commands.registerCommand({
            id: 'test.mutation.side-effect',
            type: 2,
            handler: () => {
                worksheetOf(h, 's1')!.getCellMatrix().setValue(4, 4, { v: 'sneaky', t: 1 });
                return true;
            },
        });
        expect(() => ed.apply([{ t: 'sheet.set', sheet: 's1', props: { tabColor: 'red' } }])).toThrow(AdapterError);
        sub.dispose();
        reg.dispose();
        ed.dispose();
    });
});

describe('the editor contract in detail (REQ-AD10, REQ-AD13, REQ-AD14, REQ-AD17, REQ-AD22, REQ-AD51)', () => {
    it('REQ-AD17: marks on a sheet that is gone, or never was, are skipped; the sheet list is settled on its own', () => {
        const h = start(data({ s1: {}, s2: {} }));
        const ed = new UniverEditor(h);
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's2', cellValue: { 0: { 0: { v: 1, t: 2 } } } });
        h.commands.syncExecuteCommand('sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's2', subUnitName: 'S2' });
        try {
            h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 'never', cellValue: { 0: { 0: { v: 1, t: 2 } } } });
        } catch {
            // Univer may refuse a write to a sheet it does not have; the mark is made before it does
        }
        expect(ed.flush().map((o) => [o.t, (o as { sheet?: string }).sheet])).toEqual([['sheet.remove', 's2']]);
        expect(state(ed.model)).toBe(state(readBook(h)));
        ed.dispose();
    });

    it('REQ-AD10: changing what is not replicated produces no operation', async () => {
        const h = start(data({ s1: {}, s2: {} }));
        const ed = new UniverEditor(h);
        await h.commands.executeCommand(SetWorksheetActiveOperation.id, { unitId: 'wb', subUnitId: 's2' });
        // a named mutation that leaves the replicated state as it was: a mark, and an empty difference
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: null } } });
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });

    it('REQ-AD13, REQ-AD14: the digest is the shadow\'s; listeners hear of local mutations only, until they unsubscribe', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        let calls = 0;
        const off = ed.onDirty(() => calls++);
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v: 1, t: 2 } } } });
        expect(calls).toBeGreaterThan(0);
        expect(ed.flush()).toHaveLength(1);
        expect(ed.digest()).toBe(digestBook(ed.model));
        calls = 0;
        ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 1: { 1: { c: { v: 2, t: 2 } } } } }]);
        expect(calls, 'remote writes are not local edits').toBe(0);
        off();
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 2: { 2: { v: 3, t: 2 } } } });
        expect(calls).toBe(0);
        ed.dispose();
    });

    it('REQ-AD22: a move onto itself is neither captured nor written', () => {
        const h = start(data({ s1: { cellData: { 2: { 0: { v: 'a', t: 1 } }, 3: { 0: { v: 'b', t: 1 } } } } }));
        const ed = new UniverEditor(h);
        const before = state(readBook(h));
        // to = from + n: Univer changes nothing (ASM-AD13)
        h.commands.syncExecuteCommand(MoveRowsMutation.id, { unitId: 'wb', subUnitId: 's1', sourceRange: range(2, 2, 0, 5), targetRange: range(3, 3, 0, 5) });
        expect(ed.flush()).toEqual([]);
        ed.apply([{ t: 'rows.move', sheet: 's1', from: 2, n: 1, to: 3 }]);
        expect(state(readBook(h))).toBe(before);
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });

    it('REQ-AD51: an exclusive operation is replayed with the receiver\'s unit and its parameters as they were', () => {
        const h = start(data({ s1: {} }, { id: 'wb2' }));
        const got: Record<string, unknown>[] = [];
        const reg = h.commands.registerCommand({
            id: 'test.mutation.mark',
            type: 2,
            handler: (_accessor: unknown, p: Record<string, unknown>) => {
                got.push({ ...p });
                return true;
            },
        });
        const ed = new UniverEditor(h);
        ed.apply([{ t: 'exclusive', muts: [{ id: 'test.mutation.mark', params: { unitId: 'wb', keep: null, list: [] } }] } as Op]);
        expect(got).toHaveLength(1);
        expect(got[0]).toMatchObject({ unitId: 'wb2', keep: null, list: [] });
        expect(ed.flush()).toEqual([]);
        // a sheet that neither side has: nothing to replay on; one side only: a divergence (REQ-AD53)
        ed.apply([{ t: 'exclusive', sheet: 'gone', muts: [{ id: 'test.mutation.mark', params: { unitId: 'wb' } }] } as Op]);
        expect(got).toHaveLength(1);
        reg.dispose();
        ed.dispose();
    });
});

describe('R2A-13 / 04 §7 #12: sheet properties no mutation can change', () => {
    it('loading a state whose sheet has another default row height, column width and direction', () => {
        const h = start(data({ s1: {}, s2: {} }));
        const ed = new UniverEditor(h);
        const target = cloneBook(readBook(h));
        Object.assign(target.sheets.get('s1')!.props, { defaultRowHeight: 30, defaultColumnWidth: 100, rightToLeft: 1 });
        ed.load(target);
        expect(state(readBook(h))).toBe(state(target));
        expect(ed.flush()).toEqual([]);
        ed.dispose();
    });
});

describe('R2A-14: capture never emits nonsense; it fails loudly instead, or refuses the edit beforehand', () => {
    it('a structure mutation without its numbers', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        try {
            h.commands.syncExecuteCommand(InsertRowMutation.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 2 } });
        } catch {
            // whatever Univer makes of it
        }
        let ops: Op[] | undefined;
        let thrown: unknown;
        try {
            ops = ed.flush();
        } catch (e) {
            thrown = e;
        }
        if (thrown) expect((thrown as AdapterError).code).toBe('capture-failed');
        else for (const op of ops!) expect(validateOp(op), JSON.stringify(op)).toBe(null);
        ed.dispose();
    });

    // Until round 6 these two were capture failures. A user can do both with Univer's commands, so they are refused
    // before Univer executes them and reported (REQ-AD79, REQ-AD86; R6A-A7, R6A-B3): never an operation the server
    // must refuse, and no capture failure either.
    it('a sheet left without rows: refused, reported, Univer unchanged', async () => {
        const h = start(data({ s1: {} }));
        const reasons: string[] = [];
        const ed = new UniverEditor(h, { onRefused: (r) => reasons.push(r.reason) });
        expect(h.commands.syncExecuteCommand(SetWorksheetRowCountCommand.id, { unitId: 'wb', subUnitId: 's1', rowCount: 0 })).toBe(false);
        await Promise.resolve();
        expect(ed.flush()).toEqual([]);
        expect(reasons).toEqual(['a sheet must keep at least one row']);
        expect(worksheetOf(h, 's1')!.getRowCount()).toBe(10);
        ed.dispose();
    });

    it('a workbook name too long for the model: refused, reported, Univer unchanged', async () => {
        const h = start(data({ s1: {} }));
        const reasons: string[] = [];
        const ed = new UniverEditor(h, { onRefused: (r) => reasons.push(r.reason) });
        expect(h.commands.syncExecuteCommand(SetWorkbookNameCommand.id, { unitId: 'wb', name: 'x'.repeat(2000) })).toBe(false);
        await Promise.resolve();
        expect(ed.flush()).toEqual([]);
        expect(reasons).toEqual(['property "name" has an invalid value']);
        expect(workbookOf(h).getSnapshot().name).toBe('Book');
        ed.dispose();
    });
});

describe('04 §7 #14, #15, #16: failures inside capture and apply', () => {
    it('#14: an exception inside the capture callback does not reach the Univer command; the next flush reports it', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        // round 15 (R15A-B5, REQ-AD14): an `onUnknown` that throws, the exception here until then, is the host's and isolated,
        // no capture failure (adapters.r15b.test.ts); what throws inside the callback now is capture's own reading of the
        // parameters as JSON when it makes the exclusive operation (`plainJson`: a BigInt, which Univer itself never reads)
        expect(h.commands.syncExecuteCommand('sheet.mutation.set-workbook-calculation-settings', { unitId: 'wb', settings: { a: 1 }, odd: 1n })).toBe(true);
        expect(() => ed.flush()).toThrow(expect.objectContaining({ code: 'capture-failed' }));
        ed.dispose();
    });

    it('#15: a structure mutation that returned false is not captured as a change', () => {
        const h = start(data({ s1: { rowCount: 8, cellData: { 0: { 0: { v: 1, t: 2 } } } } }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        const ok = h.commands.syncExecuteCommand(InsertRowMutation.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 5), rowInfo: { 0: { h: -1 } } });
        const ops = cap.flush();
        checkOps(before, ops, h);
        if (!ok) expect(ops).toEqual([]);
        cap.dispose();
    });

    it('#16: what a failed apply leaves behind is not sent as a local edit', () => {
        const h = start(data({ s1: { cellData: { 0: { 0: { v: '12' } } } } }));
        const ed = new UniverEditor(h);
        // a model state that Univer cannot hold as it is
        ed.model.sheets.get('s1')!.cells.set(3, new Map([[3, { c: { v: '12', t: 2 } }]]));
        expect(() => ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 3: { 3: { c: { v: '12', t: 2 } } } } }])).toThrow(AdapterError);
        let local: Op[] = [];
        try {
            local = ed.flush();
        } catch (e) {
            expect((e as AdapterError).code).toBe('capture-failed');
        }
        expect(local).toEqual([]);
        ed.dispose();
    });

    it('#8: a sheet the model has and Univer does not is reported, not skipped', () => {
        const h = start(data({ s1: {}, s2: {} }));
        const ed = new UniverEditor(h);
        // an own write of the adapters (`run`): since round 15 any other document mutation while capture is muted is refused
        // before it runs (REQ-AD167)
        ed.capture.quietly(() => run(h, 'sheet.mutation.remove-sheet', { unitId: 'wb', subUnitId: 's2', subUnitName: 'S2' }, {}));
        const write: Op = { t: 'cells.set', sheet: 's2', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } };
        expect(() => ed.apply([write])).toThrow(AdapterError);
        // the adapter itself reports it, before any check of the whole workbook could (04 §7 #8)
        const model = cloneBook(ed.model);
        expect(() => applyToUniver(h, model, write)).toThrow(/exists in the model but not in Univer/);
        model.sheets.delete('s1');
        model.order = model.order.filter((x) => x !== 's1');
        expect(() => applyToUniver(h, model, { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } })).toThrow(/exists in Univer but not in the model/);
        // a sheet neither side has (removed meanwhile) is skipped
        expect(() => applyToUniver(h, model, { t: 'cells.set', sheet: 'gone', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } })).not.toThrow();
        ed.dispose();
    });

    it('#8: a remote sheet insertion whose id Univer already holds, with other content, is reported (REQ-AD53)', () => {
        const h = start(data({ s1: {} }));
        const ed = new UniverEditor(h);
        // a sheet that went into Univer without the capture seeing it
        // (an own write, `run`: REQ-AD167 refuses any other while capture is muted)
        ed.capture.quietly(() => run(h, 'sheet.mutation.insert-sheet', { unitId: 'wb', index: 1, sheet: mergeWorksheetSnapshotWithDefault({ id: 'n1', name: 'N', rowCount: 4, columnCount: 4, cellData: { 0: { 0: { v: 'stale', t: 1 } } } }) }, {}));
        expect(() => ed.apply([{ t: 'sheet.insert', sheet: 'n1', index: 1, raw: { id: 'n1', name: 'N', rowCount: 4, columnCount: 4 } } as Op]))
            .toThrow(expect.objectContaining({ code: 'apply-mismatch' }));
        ed.dispose();
    });

    it('#10: a remote style change on a value Univer holds without a type', () => {
        const h = start(data({ s1: { cellData: { 0: { 0: { v: '12' } } } } }));
        const ed = new UniverEditor(h);
        expect(ed.model.sheets.get('s1')!.cells.get(0)?.get(0)?.c).toEqual({ v: '12', t: 1 });
        ed.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { s: { bl: 1 } } } } }]);
        expect(readBook(h).sheets.get('s1')!.cells.get(0)?.get(0)).toEqual({ c: { v: '12', t: 1 }, s: { bl: 1 } });
        ed.dispose();
    });
});

describe('merges written by Univer itself outside the sheet are dropped locally (REQ-AD28)', () => {
    it('a merge beyond the last row', () => {
        const h = start(data({ s1: { rowCount: 5 } }));
        const cap = new Capture(h, readBook(h));
        cap.start();
        const before = cloneBook(cap.model);
        h.commands.syncExecuteCommand(AddWorksheetMergeMutation.id, { unitId: 'wb', subUnitId: 's1', ranges: [range(4, 6, 0, 1), range(0, 1, 0, 1)] });
        h.commands.syncExecuteCommand(SetRowDataMutation.id, { unitId: 'wb', subUnitId: 's1', rowData: { 1: { h: 40 } } });
        checkOps(before, cap.flush(), h);
        cap.dispose();
    });
});
