/**
 * Regression: several commands captured in one flush must come out as operations that are valid one after
 * the other. Sheet and structure operations are emitted when they happen, property changes when the flush
 * compares; found by the Univer simulation (seed 8370) as a rejected changeset
 * [sheet.insert(name N), sheet.set(other, name: something else)] where the rename had happened first.
 *
 * Requirements of spec 04 checked here: REQ-AD23, REQ-AD24, REQ-AD25.
 */
import type { Book, Op } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOp, bookToJson, canon, cloneBook, emptyBook, extractSheet, precheck, validateOp } from '@univer-collab/ot';
import {
    InsertRowMutation, InsertSheetCommand, RemoveSheetCommand, SetWorksheetHideCommand, SetWorksheetNameCommand,
    SetWorksheetRowCountMutation, SetWorksheetShowCommand,
} from '@univerjs/sheets';
import { headless, type Headless } from '../../testkit/src/headless';
import { Capture, readBook, UniverEditor } from '../src/index';

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};

function start(sheets: { id: string; name: string; hidden?: number }[]) {
    const b = emptyBook();
    b.props.name = 'Book';
    for (const s of sheets) {
        b.sheets.set(s.id, extractSheet({ name: s.name, rowCount: 5, columnCount: 4, hidden: s.hidden ?? 0 }));
        b.order.push(s.id);
    }
    const h = headless(b);
    const replica = headless(b);
    open.push(h, replica);
    const before = readBook(h);
    const capture = new Capture(h, cloneBook(before));
    capture.start();
    /** flush, check that the operations are valid in sequence and reproduce Univer, on the model and on a second Univer */
    const settle = (): Op[] => {
        const ops = capture.flush();
        const model = cloneBook(before);
        ops.forEach((op, i) => {
            expect(validateOp(op), `op ${i} well formed`).toBe(null);
            expect(precheck(model, op), `op ${i} ${JSON.stringify(op).slice(0, 200)} valid after ${JSON.stringify(ops.slice(0, i)).slice(0, 400)}`).toBe(null);
            applyOp(model, op);
        });
        expect(state(model)).toBe(state(readBook(h)));
        const editor = new UniverEditor(replica);
        editor.apply(ops);
        expect(state(readBook(replica))).toBe(state(readBook(h)));
        editor.dispose();
        return ops;
    };
    const run = (id: string, params: object) => h.commands.syncExecuteCommand(id, { unitId: 'wb', ...params });
    return { h, run, settle };
}

describe('capture: the order of operations within one flush', () => {
    it('a sheet takes the name another sheet has just given up', () => {
        const w = start([{ id: 'a', name: 'Sheet1' }]);
        expect(w.run(SetWorksheetNameCommand.id, { subUnitId: 'a', name: 'Plan' })).toBe(true);
        expect(w.run(InsertSheetCommand.id, { index: 1, sheet: { id: 'b', name: 'Sheet1' } })).toBe(true);
        const ops = w.settle();
        expect(ops.map((o) => o.t)).toEqual(['sheet.set', 'sheet.insert']);
    });

    it('a sheet is shown, then the only other visible one is removed', () => {
        const w = start([{ id: 'a', name: 'A' }, { id: 'b', name: 'B', hidden: 1 }]);
        expect(w.run(SetWorksheetShowCommand.id, { subUnitId: 'b' })).toBe(true);
        expect(w.run(RemoveSheetCommand.id, { subUnitId: 'a' })).toBe(true);
        const ops = w.settle();
        expect(ops.map((o) => o.t)).toEqual(['sheet.set', 'sheet.remove']);
    });

    it('a sheet is shown and the other one hidden', () => {
        const w = start([{ id: 'a', name: 'A' }, { id: 'b', name: 'B', hidden: 1 }]);
        expect(w.run(SetWorksheetShowCommand.id, { subUnitId: 'b' })).toBe(true);
        expect(w.run(SetWorksheetHideCommand.id, { subUnitId: 'a' })).toBe(true);
        w.settle();
    });

    it('two sheets swap names', () => {
        const w = start([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
        expect(w.run(SetWorksheetNameCommand.id, { subUnitId: 'a', name: 'tmp' })).toBe(true);
        expect(w.run(SetWorksheetNameCommand.id, { subUnitId: 'b', name: 'A' })).toBe(true);
        expect(w.run(SetWorksheetNameCommand.id, { subUnitId: 'a', name: 'B' })).toBe(true);
        const ops = w.settle();
        expect(ops).toHaveLength(3); // one of them parks a name
    });

    it('names move along a chain', () => {
        const w = start([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]);
        expect(w.run(SetWorksheetNameCommand.id, { subUnitId: 'c', name: 'D' })).toBe(true);
        expect(w.run(SetWorksheetNameCommand.id, { subUnitId: 'b', name: 'C' })).toBe(true);
        expect(w.run(SetWorksheetNameCommand.id, { subUnitId: 'a', name: 'B' })).toBe(true);
        const ops = w.settle();
        expect(ops).toHaveLength(3);
    });

    it('the row count is raised, then a row is inserted beyond the old end', () => {
        const w = start([{ id: 'a', name: 'A' }]);
        expect(w.run(SetWorksheetRowCountMutation.id, { subUnitId: 'a', rowCount: 9 })).toBe(true);
        expect(w.run(InsertRowMutation.id, { subUnitId: 'a', range: { startRow: 7, endRow: 7, startColumn: 0, endColumn: 3 } })).toBe(true);
        const ops = w.settle();
        expect(ops.map((o) => o.t)).toEqual(['rows.insert', 'rows.insert']);
    });
});
