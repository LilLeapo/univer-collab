/**
 * Batch "adapters-capture", family phantom-edit (R19A-B1, R20A-A2): the engine's blank (the transient empty value the
 * formula engine sets on a blocked array's cells while it computes) is never handed out as an edit nobody made.
 *
 * - PE1 (04 REQ-AD201, REQ-AD208, REQ-AD198): the real engine computes a workbook with a blocked `=SEQUENCE(2,2)` whose
 *   blank lands on B1 of a generated sheet (B1 with generated content: custom data, a style, both, nothing); a generated
 *   local command (a style, a number, custom data, a sheet copy, a move, an inserted or deleted range, a moved row, a sort,
 *   an auto-fill, the host's own copy command, a removed sheet, a merge, a row or column count) runs in the window where
 *   the blank is on B1; the calculation's start is seen by capture or its report cut off by a host collab listener before
 *   capture's, with a generated `later` (the default, a microtask, a 0 ms timer, a queue of the test's own let go once the
 *   command has been executed: `CaptureOptions.later` allows any later task); then a generated sequence of undo and
 *   redo. INV: no operation hands out an empty text (`v: ""`), Univer holds the model after the command and after every
 *   undo or redo, and at rest the author, a client made from the model and a fresh Univer brought to the stable result
 *   show the same thing.
 * - PE2 (04 REQ-AD201, REQ-AD198): the engine's two steps made by hand (no engine): the blank put on B1 (generated
 *   content), a generated local write onto B1 (a style, custom data, both, a number, an empty text the user types), the
 *   engine's result written back after it or not at all, then a generated sequence of undo and redo. INV: the only empty
 *   text handed out is the user's own (typed, by the write and its redo), and Univer holds the model after every step.
 *
 * Engine use: `SEQUENCE`, `ISBLANK`, `COUNTA` only (no `SUMIF`/`AVERAGEIF`, so 10 LIM-162 / 04 LIM-AD41 does not arise;
 * no shared formulas, so 10 LIM-238 does not arise). Waits: testkit `engineSettled` (which includes the editor's stable
 * pass), no wall-clock sleep.
 */
import type { ICommandInfo, IExecutionOptions } from '@univerjs/core';
import type { Headless } from '../../../testkit/src/headless';
import type { UniverEditorOptions } from '../../src/index';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { cloneBook, digestBook } from '@univer-collab/ot';
import { CommandType, CustomCommandExecutionError, RedoCommand, UndoCommand } from '@univerjs/core';
import {
    AddWorksheetMergeCommand, AutoFillCommand, CopySheetCommand, DeleteRangeMoveUpCommand, InsertRangeMoveDownCommand, MoveRangeCommand, MoveRowsCommand,
    RemoveSheetCommand, ReorderRangeCommand, SetRangeValuesCommand, SetRangeValuesMutation, SetStyleCommand, SetWorksheetColumnCountCommand,
    SetWorksheetRowCountCommand,
} from '@univerjs/sheets';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { checkAsync } from '../../../testkit/src/props/async';
import { shownDiff, shownState } from '../../../testkit/src/shown';
import { stableFresh } from '../../../testkit/src/stable-oracle';
import { readBook, worksheetOf } from '../../src/index';
import { calculateAll, CALCULATION_START, SET_ARRAYS } from '../../src/univer/engine';
import { opsText, rest, withWorld, type World } from './adcap-world';

const SEED = propsSeed(20271611);

const SHEETS = ['s0', 's1', 's2'] as const;
type B1 = 'custom' | 'empty object' | 'style' | 'custom+style';
const B1_CELL: Record<B1, Record<string, unknown>> = {
    'custom': { custom: { k: 2 } },
    'empty object': {},
    'style': { s: 'st1' },
    'custom+style': { s: 'st1', custom: { k: 2 } },
};
const one = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
const ROW = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: 5 });

/**
 * Three sheets (10 x 6). On `target`: a blocked `=SEQUENCE(2,2)` at A1 (B2 holds 9), B1 with generated content (the
 * engine's blank comes there while it computes), `=ISBLANK(B1)` at F1, `=COUNTA(B1:D4)` at F2, values at A6 and B6. On
 * another sheet `=COUNTA(<target>!B1:D4)`; values elsewhere.
 */
function workbookData(target: string, b1: B1) {
    const reader = SHEETS.find((s) => s !== target)!;
    const sheets: Record<string, unknown> = {};
    for (const id of SHEETS) {
        const row0: Record<number, unknown> = { 0: { f: '=SEQUENCE(2,2)' }, 5: { f: '=ISBLANK(B1)' } };
        row0[1] = { ...B1_CELL[b1] };
        const cellData = id === target
            ? { 0: row0, 1: { 1: { v: 9, t: 2 }, 5: { f: '=COUNTA(B1:D4)' } }, 5: { 0: { v: 3, t: 2 }, 1: { v: 1, t: 2 } } }
            : id === reader ? { 0: { 0: { f: `=COUNTA(${target.toUpperCase()}!B1:D4)` } }, 2: { 2: { v: 7, t: 2 } } } : { 3: { 3: { v: 8, t: 2 } } };
        sheets[id] = { id, name: id.toUpperCase(), rowCount: 10, columnCount: 6, cellData };
    }
    return { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: [...SHEETS], styles: { st1: { it: 1 } }, sheets };
}

const HOST_COPY = 'host.command.props-copy-b1-to-d1';
/** The host's own command: reads B1 of its sheet and writes a copy of it to D1 (as a paste would), one mutation. */
function registerHost(h: Headless, w: World): void {
    const d = h.commands.registerCommand({
        id: HOST_COPY,
        type: CommandType.COMMAND,
        handler: (_: unknown, params: { unitId: string; subUnitId: string }) => {
            const cell = worksheetOf(h, params.subUnitId)!.getCellMatrix().getValue(0, 1) as Record<string, unknown> | undefined;
            const copy = cell ? JSON.parse(JSON.stringify(cell)) : null;
            return h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: params.unitId, subUnitId: params.subUnitId, cellValue: { 0: { 3: copy } } });
        },
    } as never);
    w.later(() => d.dispose());
}

interface Cmd {
    what: string;
    id: string;
    params: (t: string) => Record<string, unknown>;
    /** the command works on the active sheet (the first one) */
    active?: true;
}
const CMDS: readonly Cmd[] = [
    { what: 'a style on B1', id: SetRangeValuesCommand.id, params: (t) => ({ subUnitId: t, range: one(0, 1), value: { 0: { 1: { s: { bl: 1 } } } } }) },
    { what: 'a number on B1', id: SetRangeValuesCommand.id, params: (t) => ({ subUnitId: t, range: one(0, 1), value: { 0: { 1: { v: 7, t: 2 } } } }) },
    { what: 'custom data on B1:C1', id: SetRangeValuesCommand.id, params: (t) => ({ subUnitId: t, range: { startRow: 0, endRow: 0, startColumn: 1, endColumn: 2 }, value: { 0: { 1: { custom: { k: 3 } }, 2: { custom: { k: 4 } } } } }) },
    { what: 'the sheet copied', id: CopySheetCommand.id, params: (t) => ({ subUnitId: t }) },
    { what: 'B1 moved to E5', id: MoveRangeCommand.id, params: (t) => ({ fromSubUnitId: t, toSubUnitId: t, fromRange: one(0, 1), toRange: one(4, 4) }) },
    { what: 'a range inserted at B1, cells down', id: InsertRangeMoveDownCommand.id, params: () => ({ range: one(0, 1) }), active: true },
    { what: 'B1 deleted, cells up', id: DeleteRangeMoveUpCommand.id, params: () => ({ range: one(0, 1) }), active: true },
    { what: 'row 1 moved below row 5', id: MoveRowsCommand.id, params: (t) => ({ subUnitId: t, range: ROW(0), fromRange: ROW(0), toRange: ROW(4) }) },
    { what: 'rows 1 and 6 of column B sorted', id: ReorderRangeCommand.id, params: (t) => ({ subUnitId: t, range: { startRow: 0, endRow: 5, startColumn: 1, endColumn: 1 }, order: { 0: 5, 5: 0 } }) },
    { what: 'B1 auto-filled down to B4', id: AutoFillCommand.id, params: (t) => ({ subUnitId: t, sourceRange: one(0, 1), targetRange: { startRow: 0, endRow: 3, startColumn: 1, endColumn: 1 }, applyType: 'COPY' }) },
    { what: 'the host\'s command copying B1 to D1', id: HOST_COPY, params: (t) => ({ subUnitId: t }) },
    { what: 'the sheet removed', id: RemoveSheetCommand.id, params: (t) => ({ subUnitId: t }) },
    { what: 'B1:C1 merged', id: AddWorksheetMergeCommand.id, params: (t) => ({ subUnitId: t, selections: [{ startRow: 0, endRow: 0, startColumn: 1, endColumn: 2 }], defaultMerge: true }) },
    { what: 'bold over B1 (SetStyleCommand)', id: SetStyleCommand.id, params: (t) => ({ subUnitId: t, range: one(0, 1), style: { type: 'bl', value: 1 } }) },
    { what: 'the row count set to 1', id: SetWorksheetRowCountCommand.id, params: (t) => ({ subUnitId: t, rowCount: 1 }) },
    { what: 'the column count set to 1', id: SetWorksheetColumnCountCommand.id, params: (t) => ({ subUnitId: t, columnCount: 1 }) },
];

type Mode = 'seen' | 'cut, default later' | 'cut, later a microtask' | 'cut, later a 0 ms timer' | 'cut, later held until the command ran';
const MODES: readonly Mode[] = ['seen', 'cut, default later', 'cut, later a microtask', 'cut, later a 0 ms timer', 'cut, later held until the command ran'];
/**
 * The editor's `later` of a mode (`CaptureOptions.later`: any later task qualifies, "tests pass a queue of their own"):
 * undefined for the default; for 'held', a queue the test lets go (each a 0 ms timer) once the command has been executed.
 */
function laterOf(mode: Mode): { later?: UniverEditorOptions['later']; release: () => void } {
    if (mode === 'cut, later a microtask') return { later: (fn) => void queueMicrotask(fn), release: () => {} };
    if (mode === 'cut, later a 0 ms timer') return { later: (fn) => void setTimeout(fn, 0), release: () => {} };
    if (mode !== 'cut, later held until the command ran') return { release: () => {} };
    let queue: (() => void)[] | undefined = [];
    return {
        later: (fn) => {
            if (queue) queue.push(fn);
            else setTimeout(fn, 0);
        },
        release: () => {
            const q = queue ?? [];
            queue = undefined;
            for (const fn of q) setTimeout(fn, 0);
        },
    };
}
type Step = 'undo' | 'redo';
const stepsArb = fc.array(fc.constantFrom<Step>('undo', 'redo'), { minLength: 1, maxLength: 3 });

const pe1Arb = fc.record({
    target: fc.constantFrom<string>('s0', 's1'),
    b1: fc.constantFrom<B1>('custom', 'empty object', 'style', 'custom+style'),
    cmd: fc.integer({ min: 0, max: CMDS.length - 1 }),
    mode: fc.constantFrom<Mode>(...MODES),
    steps: stepsArb,
});

/** Whether any operation hands out an empty text: a cell object with `v: ""` anywhere in it. */
function emptyTexts(ops: unknown): string[] {
    const out: string[] = [];
    const walk = (x: unknown, path: string): void => {
        if (Array.isArray(x)) x.forEach((y, i) => walk(y, `${path}[${i}]`));
        else if (x !== null && typeof x === 'object') {
            for (const [k, v] of Object.entries(x)) {
                if (k === 'v' && v === '') out.push(path);
                else walk(v, `${path}.${k}`);
            }
        }
    };
    walk(ops, 'ops');
    return out;
}

describe('adcap phantom-edit: the engine\'s blank is never handed out as an edit [REQ-AD201, REQ-AD208, REQ-AD198]', () => {
    it('PE1: a local command in the window of the engine\'s blank, the start seen or cut off, then undo and redo', async () => {
        await checkAsync(SEED, 60, fc.asyncProperty(pe1Arb, async (g) => {
            const c = CMDS[g.cmd]!;
            const target = c.active ? 's0' : g.target;
            await withWorld(async (w) => {
                const h = w.univerOf(workbookData(target, g.b1), { formula: true, sheets: { defaultMerge: true } as never });
                registerHost(h, w);
                let cut = 0;
                let arm = false;
                if (g.mode !== 'seen') {
                    // a host collab listener before capture's (subscribed before the editor): it cuts the start's report off
                    const d = h.commands.onMutationExecutedForCollab((info: Readonly<ICommandInfo>) => {
                        if (!arm || info.id !== CALCULATION_START) return;
                        arm = false;
                        cut++;
                        throw new CustomCommandExecutionError('a host listener\'s bug');
                    });
                    w.later(() => d.dispose());
                }
                const { later, release } = laterOf(g.mode);
                const ed = w.editor(h, { undo: 'any', rest: 10, ...(later ? { later } : {}) });
                holds(await rest([h]), 'generator', () => 'the engine did not come to rest after the load');
                ed.flush();
                let armed = true;
                let blank = false;
                let ran: Promise<unknown> | undefined;
                const hook = h.commands.beforeCommandExecuted((info: Readonly<ICommandInfo>, options?: IExecutionOptions) => {
                    if (!armed || info.id !== SET_ARRAYS || !options?.fromFormula) return;
                    armed = false;
                    queueMicrotask(() => {
                        blank = (worksheetOf(h, target)!.getCellMatrix().getValue(0, 1) as { v?: unknown } | undefined)?.v === '';
                        ran = h.commands.executeCommand(c.id, { unitId: 'wb', ...c.params(target) }).catch((e: unknown) => `threw ${String(e)}`).finally(release);
                    });
                });
                w.later(() => hook.dispose());
                arm = g.mode !== 'seen';
                calculateAll(h);
                await rest([h]);
                const result = await ran;
                await rest([h]);
                holds(blank, 'generator', () => `the command did not run while the engine's blank was on B1 (${show(g)})`);
                holds(cut === (g.mode === 'seen' ? 0 : 1), 'generator', () => `the start's report was cut off ${cut} time(s)`);
                const ops = ed.flush();
                const where = (s: string) => `${c.what} on ${target} (B1 ${g.b1}), ${g.mode}, ${s}; the command gave ${show(result)}`;
                holds(emptyTexts(ops).length === 0, 'REQ-AD201, REQ-AD208', () => `${where('the command')}: an empty text nobody wrote at ${show(emptyTexts(ops))}: ${opsText(ops)}`);
                holds(digestBook(readBook(h)) === digestBook(ed.model), 'REQ-AD201, REQ-AD208', () => `${where('the command')}: Univer does not hold the model`);
                for (const [i, s] of g.steps.entries()) {
                    await h.commands.executeCommand(s === 'undo' ? UndoCommand.id : RedoCommand.id);
                    await rest([h]);
                    const more = ed.flush();
                    ops.push(...more);
                    const step = `step ${i} ${s} of ${show(g.steps)}`;
                    holds(emptyTexts(more).length === 0, 'REQ-AD201, REQ-AD208', () => `${where(step)}: an empty text nobody wrote at ${show(emptyTexts(more))}: ${opsText(more)}`);
                    holds(digestBook(readBook(h)) === digestBook(ed.model), 'REQ-AD201, REQ-AD208', () => `${where(step)}: Univer does not hold the model`);
                }
                // at rest: a client made from the model and a fresh Univer brought to the stable result show what the author shows
                const b = w.univer(cloneBook(ed.model), { formula: true });
                w.editor(b, { undo: 'any' });
                const { h: o, run } = await stableFresh(cloneBook(ed.model));
                w.later(() => o.dispose());
                holds(await rest([h, b]), 'generator', () => 'the engines did not come to rest');
                holds(run.converged, 'generator', () => `the oracle did not converge (${run.passes} passes)`);
                const sa = shownState(h);
                const diffs = [...shownDiff(sa, shownState(b), 4).map((d) => `author~client ${d}`), ...shownDiff(shownState(o), sa, 4).map((d) => `stable~author ${d}`)];
                holds(diffs.length === 0, 'REQ-AD201, REQ-AD208', () => `${where(`after ${show(g.steps)}`)}: at rest ${show(diffs)} (${opsText(ops)})`);
            });
        }));
    }, 150_000);

    const pe2Arb = fc.record({
        b1: fc.constantFrom<B1>('custom', 'empty object', 'style', 'custom+style'),
        write: fc.constantFrom('style', 'custom', 'style+custom', 'number', 'empty text'),
        result: fc.constantFrom('after the write', 'none'),
        steps: stepsArb,
    });
    const WRITES: Record<string, Record<string, unknown>> = {
        'style': { s: { bl: 1 } },
        'custom': { custom: { k: 3 } },
        'style+custom': { s: { bl: 1 }, custom: { k: 3 } },
        'number': { v: 7, t: 2 },
        'empty text': { v: '' },
    };

    it('PE2: the engine\'s blank and result by hand around a local write onto the cell, then undo and redo', async () => {
        await checkAsync(SEED + 1, 60, fc.asyncProperty(pe2Arb, async (g) => {
            await withWorld(async (w) => {
                const h = w.univerOf(workbookData('s0', g.b1), { formula: false });
                const ed = w.editor(h, { undo: 'any' });
                ed.flush();
                const ws = worksheetOf(h, 's0')!;
                let cell = ws.getCellMatrix().getValue(0, 1) as Record<string, unknown> | undefined;
                if (!cell) {
                    // an empty cell: the engine sets its blank on a cell object it makes (ASM-AD21)
                    ws.getCellMatrix().setValue(0, 1, {});
                    cell = ws.getCellMatrix().getValue(0, 1) as Record<string, unknown>;
                }
                cell.v = '';
                const copy = { ...cell };
                const own = g.write === 'empty text';
                await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's0', range: one(0, 1), value: { 0: { 1: { ...WRITES[g.write]! } } } });
                const ops = ed.flush();
                const where = (s: string) => `B1 ${g.b1}, ${g.write} written, result ${g.result}, ${s}`;
                if (own) holds(JSON.stringify(ops).includes('{"v":"","t":1}'), 'REQ-AD201, REQ-AD198', () => `${where('the write')}: the user's empty text was not sent typed: ${opsText(ops)}`);
                if (g.result === 'after the write') {
                    h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's0', cellValue: { 0: { 1: copy } } }, { onlyLocal: true, applyFormulaCalculationResult: true } as never);
                    ops.push(...ed.flush());
                }
                if (!own) holds(emptyTexts(ops).length === 0, 'REQ-AD201, REQ-AD198', () => `${where('the write')}: an empty text nobody wrote at ${show(emptyTexts(ops))}: ${opsText(ops)}`);
                holds(digestBook(readBook(h)) === digestBook(ed.model), 'REQ-AD201, REQ-AD198', () => `${where('the write')}: Univer does not hold the model`);
                let undone = false;
                for (const [i, s] of g.steps.entries()) {
                    await h.commands.executeCommand(s === 'undo' ? UndoCommand.id : RedoCommand.id);
                    const more = ed.flush();
                    const step = `step ${i} ${s} of ${show(g.steps)}`;
                    // the user's own empty text comes back with a redo of its write, and only then
                    const mine = own && s === 'redo' && undone;
                    undone = s === 'undo';
                    if (!mine) holds(emptyTexts(more).length === 0, 'REQ-AD201, REQ-AD198', () => `${where(step)}: an empty text nobody wrote at ${show(emptyTexts(more))}: ${opsText(more)}`);
                    holds(digestBook(readBook(h)) === digestBook(ed.model), 'REQ-AD201, REQ-AD198', () => `${where(step)}: Univer does not hold the model`);
                }
            });
        }));
    }, 60_000);
});
