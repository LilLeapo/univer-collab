/**
 * Round 9: the inputs that tell reviewer B's surviving mutants apart (`2026-12-09-impl-r9-adapters-b` §5, R9A-B5), from
 * B's probes `p11-new-rows` (c16, c18, c19), `p12-moverange-zero` (s04) and its `hidden` model (e02). Each test passes on
 * the code and fails under its mutant.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { SetRowHiddenCommand } from '@univerjs/sheets';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { UniverEditor } from '../src/index';
import { engineSettled, headless } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';

const open: Array<{ dispose(): void }> = [];
afterEach(() => {
    for (const x of open.splice(0).reverse()) x.dispose();
});

function book(rows: number, cols: number, cellData: Record<number, Record<number, unknown>>): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    b.sheets.set('s1', extractSheet({ name: 'Sheet1', rowCount: rows, columnCount: cols, cellData } as never));
    b.order.push('s1');
    return b;
}

function start(b: Book, formula = false): { h: Headless; ed: UniverEditor } {
    const h = headless(cloneBook(b), { formula });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'never' });
    open.push(ed);
    return { h, ed };
}

const ticks = async (n: number) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
};
const matrixOf = (h: Headless) => h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellMatrix();
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const shape = () => book(20, 8, { 2: { 1: { v: 'left', t: 1 } }, 3: { 5: { v: 'right', t: 1 } } });

// Cells written straight into Univer's cell matrix, outside any mutation, only to see which cells the comparison after
// an insertion reads (no honest edit writes a cell that way; the rows' side of `adapters.r6.test.ts` "QB2 / REQ-AD95")
describe('what is compared after an insertion (REQ-AD95, REQ-AD115; B\'s mutants c16, c18, c19)', () => {
    it('rows.insert of 3 rows: a cell Univer holds in the third new row is captured (c19)', async () => {
        const { h, ed } = start(shape());
        ed.flush();
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: h.unitId, subUnitId: 's1', range: range(5, 7, 0, 7) })).toBe(true);
        matrixOf(h).setValue(7, 2, { v: 'in the third new row', t: 1 });
        await ticks(40);
        expect(JSON.stringify(ed.flush())).toContain('in the third new row');
        expect(ed.model.sheets.get('s1')!.cells.get(7)?.get(2)?.c).toEqual({ v: 'in the third new row', t: 1 });
    });
    it('rows.insert, then another above it before the flush: a cell in the moved new rows is captured (c16)', async () => {
        const { h, ed } = start(shape());
        ed.flush();
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: h.unitId, subUnitId: 's1', range: range(10, 12, 0, 7) })).toBe(true);
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-row', { unitId: h.unitId, subUnitId: 's1', range: range(0, 1, 0, 7) })).toBe(true);
        matrixOf(h).setValue(14, 3, { v: 'moved new row', t: 1 });
        await ticks(40);
        expect(JSON.stringify(ed.flush())).toContain('moved new row');
        expect(ed.model.sheets.get('s1')!.cells.get(14)?.get(3)?.c).toEqual({ v: 'moved new row', t: 1 });
    });
    it('cols.insert, then another to the left before the flush: a cell in the moved new columns is captured (c18)', async () => {
        const { h, ed } = start(shape());
        ed.flush();
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-col', { unitId: h.unitId, subUnitId: 's1', range: range(0, 19, 4, 5) })).toBe(true);
        expect(h.commands.syncExecuteCommand('sheet.mutation.insert-col', { unitId: h.unitId, subUnitId: 's1', range: range(0, 19, 0, 0) })).toBe(true);
        matrixOf(h).setValue(9, 6, { v: 'moved new column', t: 1 });
        await ticks(40);
        expect(JSON.stringify(ed.flush())).toContain('moved new column');
        expect(ed.model.sheets.get('s1')!.cells.get(9)?.get(6)?.c).toEqual({ v: 'moved new column', t: 1 });
    });
});

describe('an application\'s own move-range with -0 or NaN on its source side (REQ-AD103; B\'s mutant s04)', () => {
    for (const [label, v] of [['-0', -0], ['NaN', Number.NaN]] as const) {
        it(`${label} in from.value: the author holds what the model holds`, async () => {
            const { h, ed } = start(book(10, 6, { 0: { 0: { v: 1, t: 2 } } }));
            ed.flush();
            h.commands.syncExecuteCommand('sheet.mutation.move-range', {
                unitId: h.unitId,
                from: { subUnitId: 's1', value: { 0: { 0: { v, t: 2 } } } },
                to: { subUnitId: 's1', value: { 2: { 2: { v: 7, t: 2 } } } },
            });
            await ticks(40);
            ed.flush();
            const raw = h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellRaw(0, 0) as { v?: unknown } | null;
            expect(Object.is(raw?.v, -0), 'the author holds -0').toBe(false);
            expect(Number.isNaN(raw?.v as number), 'the author holds NaN').toBe(false);
        });
    }
});

describe('a row hidden by another client under SUBTOTAL over a column other than the first (REQ-AD112; B\'s mutant e02)', () => {
    it('the replica\'s SUBTOTAL(109) over column C skips the hidden row, as the stable result does', async () => {
        const doc = book(10, 6, { 0: { 2: { v: 1, t: 2 } }, 1: { 2: { v: 10, t: 2 } }, 2: { 2: { v: 100, t: 2 } }, 6: { 4: { f: '=SUBTOTAL(109,C1:C3)' } } });
        const a = start(doc, true);
        const b = start(doc, true);
        expect(await engineSettled([a.h, b.h])).toBe(true);
        expect(await a.h.commands.executeCommand(SetRowHiddenCommand.id, { unitId: a.h.unitId, subUnitId: 's1', ranges: [range(1, 1, 0, 5)] })).toBe(true);
        b.ed.apply(a.ed.flush());
        expect(await engineSettled([a.h, b.h])).toBe(true);
        const ws = b.h.instances.getUnit<any>(b.h.unitId).getSheetBySheetId('s1');
        expect(ws.getCell(6, 4)?.v).toBe(101);
        const { h: f } = await stableFresh(b.ed.model);
        open.push(f);
        expect(shownDiff(shownState(f), shownState(b.h))).toEqual([]);
        expect(shownDiff(shownState(a.h), shownState(b.h))).toEqual([]);
    });
});
