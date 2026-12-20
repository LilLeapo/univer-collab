/**
 * Accepted limitations of the adapters, pinned as they are today (spec 10). When one of them is removed, the
 * test changes with it and the id moves to the retired ones.
 *
 * LIM-12: a structure command rewrites formulas, and the rewrite travels as an ordinary content write.
 * LIM-20: state that changes without a mutation is not noticed.
 * LIM-32: the measured automatic row height is not replicated (the test is in adapters.r2.test.ts, "R2A-9").
 */
import type { Book, Op } from '@univer-collab/ot';
import { afterEach, describe, expect, it } from 'vitest';
import { applied, bookToJson, canon, cloneBook, transformSeq } from '@univer-collab/ot';
import { InsertRowCommand, SetRangeValuesMutation } from '@univerjs/sheets';
import { headlessFromData, type Headless } from '../../testkit/src/headless';
import { readBook, UniverEditor, worksheetOf } from '../src/index';

const open: Headless[] = [];
afterEach(() => {
    for (const h of open.splice(0)) h.dispose();
});

function start(cellData: Record<string, unknown>, formula: boolean): Headless {
    const data = { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {}, sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData } } };
    const h = headlessFromData(data as never, { formula });
    open.push(h);
    return h;
}
const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};
const content = (b: Book, r: number, c: number): unknown => b.sheets.get('s1')?.cells.get(r)?.get(c)?.c;

describe('LIM-12: the formula rewrite of a structure command is an ordinary content write', () => {
    it('inserting a row sends the row insertion and the new text of every formula it moved; a concurrent entry in such a cell is settled by order alone', async () => {
        const h = start({ 0: { 0: { f: '=B5' } }, 4: { 1: { v: 7, t: 2 } } }, true);
        const ed = new UniverEditor(h);
        const before = cloneBook(ed.model);
        expect(ed.flush()).toEqual([]);
        expect(await h.commands.executeCommand(InsertRowCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 2, endRow: 2, startColumn: 0, endColumn: 5 }, direction: 0 })).toBe(true);
        const mine = ed.flush();
        // the insertion, and the formula of A1 as Univer rewrote it on this side: plain content, nothing that says "a reference moved"
        expect(mine).toEqual([
            { t: 'rows.insert', sheet: 's1', at: 2, n: 1 },
            { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { f: '=B6' } } } } },
        ]);
        expect(state(ed.model)).toBe(state(readBook(h)));

        // someone else typed into A1 at the same time
        const theirs: Op[] = [{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 'typed', t: 1 } } } } }];
        // they were committed first: the rewritten formula replaces what they typed
        const late = transformSeq(theirs, mine);
        expect(late.conflict).toBeUndefined();
        expect(before.sheets.get('s1')!.rowCount).toBe(10);
        expect(content(applied(before, [...theirs, ...late.B1!]), 0, 0)).toEqual({ f: '=B6' });
        expect(applied(before, [...theirs, ...late.B1!]).sheets.get('s1')!.rowCount).toBe(11);
        // the insertion was committed first: what they typed replaces the formula, on every replica alike
        const early = transformSeq(mine, theirs);
        expect(early.conflict).toBeUndefined();
        expect(content(applied(before, [...mine, ...early.B1!]), 0, 0)).toEqual({ v: 'typed', t: 1 });
        expect(state(applied(before, [...mine, ...early.B1!]))).toBe(state(applied(before, [...theirs, ...early.A1!])));
        ed.dispose();
    });
});

describe('LIM-20: state that changes without a mutation is not noticed', () => {
    it('a value written past the command system stays local until a mutation touches the cell', () => {
        const h = start({}, false);
        const ed = new UniverEditor(h);
        const ws = worksheetOf(h, 's1')!;
        ws.getCellMatrix().setValue(7, 3, { v: 'ghost', t: 1 }); // what a plugin does when it writes state directly
        expect(ed.flush()).toEqual([]);
        expect(content(ed.model, 7, 3)).toBeUndefined();
        expect(ws.getCellRaw(7, 3)).toEqual({ v: 'ghost', t: 1 });
        // a mutation next to it does not find it either
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 7: { 4: { v: 1, t: 2 } } } });
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 7: { 4: { c: { v: 1, t: 2 } } } } }]);
        expect(content(ed.model, 7, 3)).toBeUndefined();
        // a mutation on the cell does: the comparison is with the whole cell, so the stray value goes out with it
        h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 7: { 3: { s: { bl: 1 } } } } });
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 7: { 3: { c: { v: 'ghost', t: 1 }, s: { bl: 1 } } } } }]);
        expect(state(ed.model)).toBe(state(readBook(h)));
        ed.dispose();
    });
});
