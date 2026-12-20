/**
 * `engineSettled` and `engineIdle` against the two windows the seventh adapter round's reviewer B could not reach with a
 * scenario (its mutants m20 and m34, R7A-B8): what a comparison after `engineSettled` relies on (04 REQ-AD80, REQ-AD96).
 *  - m20: between the end of one calculation and the start of the next one the engine had pending (its trigger
 *    service's `_handleCalculationNotification` schedules the start 10 ms later, ASM-AD33), nothing runs and nothing
 *    is queued; only `_hasPendingCalculation` and `_timer` show that the engine is not at rest. The window is made with
 *    the trigger service's own methods: a write queued, flushed while a calculation runs (so it becomes pending), and
 *    the flush scheduled as the end of that calculation schedules it.
 *  - m34: work scheduled for the next turn of the event loop when the wait starts (a frame the network delivers, a
 *    session's pump): one calm turn is not rest; two in a row are.
 */
import { describe, expect, it } from 'vitest';
import { emptyBook, extractSheet } from '../../ot/src/index';
import { FormulaCalculationTriggerService } from '@univerjs/engine-formula';
import { engineIdle, engineSettled, headless } from '../src/headless';

function book() {
    const b = emptyBook();
    b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 8, columnCount: 4, cellData: { 0: { 0: { v: 1, t: 2 }, 1: { f: '=A1*2' } } } } as never));
    b.order.push('s1');
    return b;
}

const write = { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 0: { v: 7, t: 2 } } } };
const shown = (h: ReturnType<typeof headless>) => h.instances.getUnit<any>(h.unitId).getSheetBySheetId('s1').getCellRaw(0, 1)?.v;

describe('engineSettled and engineIdle: the windows of reviewer B\'s m20 and m34 (R7A-B8, ASM-AD33)', () => {
    it('m20: a calculation pending after another one ended, its start 10 ms away: not idle; settled only after it', async () => {
        const h = headless(book(), { formula: true });
        try {
            expect(await engineSettled([h])).toBe(true);
            expect(shown(h)).toBe(2);
            const t = h.univer.__getInjector().get(FormulaCalculationTriggerService) as unknown as {
                _executionInProgress: boolean;
                _hasPendingCalculation: boolean;
                _timer: unknown;
                _waitingCommandQueue: unknown[];
                _flush(): void;
                _scheduleFlush(): void;
            };
            h.commands.syncExecuteCommand('sheet.mutation.set-range-values', write);
            expect(t._waitingCommandQueue.length).toBe(1);
            // the debounced flush comes while a calculation runs: the write becomes pending
            clearTimeout(t._timer as never);
            t._executionInProgress = true;
            t._flush();
            expect(t._hasPendingCalculation).toBe(true);
            // that calculation ends: its notification schedules the pending one (`_handleCalculationNotification`)
            t._executionInProgress = false;
            t._scheduleFlush();
            expect([t._executionInProgress, t._hasPendingCalculation, t._timer !== undefined, t._waitingCommandQueue.length]).toEqual([false, true, true, 0]);
            expect(engineIdle(h), 'a calculation pending is no rest').toBe(false);
            expect(await engineSettled([h])).toBe(true);
            expect(shown(h), 'the pending calculation has run').toBe(14);
        } finally {
            h.dispose();
        }
    });

    it('m34: a write the next turn brings, scheduled when the wait starts: settled only after its calculation', async () => {
        const h = headless(book(), { formula: true });
        try {
            expect(await engineSettled([h])).toBe(true);
            const settled = engineSettled([h]);
            // after the wait's first timer, before its second: as a frame delivered by a timer comes
            setTimeout(() => h.commands.syncExecuteCommand('sheet.mutation.set-range-values', write), 0);
            expect(await settled).toBe(true);
            expect(shown(h), 'the write of the next turn and its calculation are seen').toBe(14);
        } finally {
            h.dispose();
        }
    });
});
