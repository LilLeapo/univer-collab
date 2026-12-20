/**
 * The headless Univer of the tests: `engineSettled` waits for the formula engine's work, not for a number of
 * milliseconds (R6A-B6), and "idle" means the calculation of everything written so far is over (QA4, ASM-AD33).
 */
import { describe, expect, it } from 'vitest';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { emptyBook, extractSheet } from '../../ot/src/index';
import { engineIdle, engineSettled, headless } from '../src/headless';

function book() {
    const b = emptyBook();
    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 8, columnCount: 4 }));
    b.order.push('s1');
    return b;
}

describe('engineSettled (QA4, ASM-AD33)', () => {
    it('a formula written a moment ago has its value once the engine is settled: the debounced calculation counts', async () => {
        const h = headless(book(), { formula: true });
        try {
            await engineSettled([h]);
            // awaited: the command has run and the formula plugin has queued the write; the calculation starts 10 ms later
            await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: { startRow: 2, endRow: 2, startColumn: 1, endColumn: 1 }, value: { f: '=ROW()' } });
            expect(engineIdle(h)).toBe(false);
            expect(await engineSettled([h])).toBe(true);
            const cell = h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellRaw(2, 1);
            expect([cell?.v, cell?.t]).toEqual([3, 2]);
        } finally {
            h.dispose();
        }
    });

    it('a write not awaited counts as well, and a Univer without the formula plugin is idle', async () => {
        const h = headless(book(), { formula: true });
        const plain = headless(book());
        try {
            await engineSettled([h, plain]);
            void h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: h.unitId, subUnitId: 's1', range: { startRow: 4, endRow: 4, startColumn: 0, endColumn: 0 }, value: { f: '=ROW()*2' } });
            void plain.commands.executeCommand(SetRangeValuesCommand.id, { unitId: plain.unitId, subUnitId: 's1', range: { startRow: 4, endRow: 4, startColumn: 0, endColumn: 0 }, value: { v: 1 } });
            expect(await engineSettled([h, plain])).toBe(true);
            expect(h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellRaw(4, 0)?.v).toBe(10);
            expect(engineIdle(plain)).toBe(true);
        } finally {
            h.dispose();
            plain.dispose();
        }
    });

    it('asked for a single turn, an idle engine still counts as settled: two calm turns are always waited for', async () => {
        const h = headless(book(), { formula: true });
        try {
            expect(await engineSettled([h])).toBe(true);
            expect(await engineSettled([h], 1)).toBe(true);
            expect(await engineSettled([h], 0)).toBe(true);
        } finally {
            h.dispose();
        }
    });
});
