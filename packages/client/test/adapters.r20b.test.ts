/**
 * Round 20 of the Univer adapters (docs/reviews/2026-12-16-r20-triage-adapters.md): the engine's blanks while a local
 * command runs (REQ-AD201), the findings R20A-A2 and R20A-B3 of reviewers A and B, A's b01 and B's c05:
 *
 *  - R20A-A2 (REQ-AD208): capture knows the engine computes from its before-listener on the calculation's start, which no
 *    host listener can skip, not from the start's report, which a host's collab listener before capture's cuts off (04 §4
 *    item 6), however late `CaptureOptions.later` runs (the default, `queueMicrotask`, `setTimeout(0)`, a long timer). The
 *    family: every command whose mutations carry cells Univer cloned while an engine blank was on them (auto-fill, which
 *    the headless Univer runs, a host's own copy, a sheet removed and its removal undone, a sheet copied, a moved range, a
 *    sorted range, and the undo, redo and undo after each), with the start seen and missed;
 *  - R20A-B3: the blank on a sheet that is not the first (B's m10), and the walk's work while the engine does not compute
 *    (B's m08: none);
 *  - A's M5 (the walk before a command dropped): A's b01 `window` cases.
 *
 * Each case FAILS when an empty text nobody wrote is handed out, Univer does not hold the model after the command, its
 * undo, redo and undo, or the author, a client made from the model and a fresh Univer of the model differ at rest.
 */
import type { ICommandInfo } from '@univerjs/core';
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { CommandType, CustomCommandExecutionError, RedoCommand, UndoCommand } from '@univerjs/core';
import {
    AddWorksheetMergeCommand, AutoFillCommand, CopySheetCommand, MoveRangeCommand, RemoveSheetCommand, ReorderRangeCommand, SetRangeValuesCommand,
    SetRangeValuesMutation, SetStyleCommand, SetWorksheetColumnCountCommand, SetWorksheetRowCountCommand,
} from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless, headlessFromData } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor, worksheetOf } from '../src/index';
import { calculateAll, CALCULATION_START, SET_ARRAYS } from '../src/univer/engine';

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

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

function joiner(book: Book, name: string): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name };
}

async function compareSides(sides: Side[], max = 4): Promise<string[]> {
    const out: string[] = [];
    if (new Set(sides.map((s) => digestBook(s.ed.model))).size !== 1) out.push('digests differ');
    for (const s of sides) if (digestBook(readBook(s.h)) !== digestBook(s.ed.model)) out.push(`${s.name}: Univer is not its model`);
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

const SHEETS = ['s0', 's1', 's2'];
const one = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
/**
 * Three sheets S0, S1, S2 (10 x 6). On `target`, A's b01 sheet: a blocked `=SEQUENCE(2,2)` at A1 (B2 holds 9), a cell with
 * custom data only at B1 (the engine's blank comes there while it computes), `=ISBLANK(B1)` at F1, `=COUNTA(B1:D4)` at F2,
 * values at A6 and B6. On another sheet, `=COUNTA(<target>!B1:D4)` at A1; values elsewhere.
 */
function data(target: string) {
    const name = (id: string) => id.toUpperCase();
    const reader = SHEETS.find((s) => s !== target)!;
    const sheets: Record<string, unknown> = {};
    for (const id of SHEETS) {
        const cellData = id === target
            ? { 0: { 0: { f: '=SEQUENCE(2,2)' }, 1: { custom: { k: 2 } }, 5: { f: '=ISBLANK(B1)' } }, 1: { 1: { v: 9, t: 2 }, 5: { f: '=COUNTA(B1:D4)' } }, 5: { 0: { v: 3, t: 2 }, 1: { v: 1, t: 2 } } }
            : id === reader ? { 0: { 0: { f: `=COUNTA(${name(target)}!B1:D4)` } }, 2: { 2: { v: 7, t: 2 } } } : { 3: { 3: { v: 8, t: 2 } } };
        sheets[id] = { id, name: name(id), rowCount: 10, columnCount: 6, cellData };
    }
    return { id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: SHEETS, styles: {}, sheets };
}

const HOST_COPY = 'host.command.copy-b1-to-d1';
const NOOP = 'host.command.nothing';
/** The host's own command: reads B1 of its sheet and writes it to D1 (a copy, as a paste would), one mutation. */
function registerHost(h: Headless): void {
    h.commands.registerCommand({
        id: HOST_COPY,
        type: CommandType.COMMAND,
        handler: (_: unknown, params: { unitId: string; subUnitId: string }) => {
            const cell = worksheetOf(h, params.subUnitId)!.getCellMatrix().getValue(0, 1) as Record<string, unknown> | undefined;
            const copy = cell ? JSON.parse(JSON.stringify(cell)) : null;
            return h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: params.unitId, subUnitId: params.subUnitId, cellValue: { 0: { 3: copy } } });
        },
    } as never);
    h.commands.registerCommand({ id: NOOP, type: CommandType.COMMAND, handler: () => true } as never);
}

type Cmd = [string, string, (t: string) => Record<string, unknown>];
const CMDS: Cmd[] = [
    ['B1 auto-filled down to B4 (copy)', AutoFillCommand.id, (t) => ({ subUnitId: t, sourceRange: one(0, 1), targetRange: { startRow: 0, endRow: 3, startColumn: 1, endColumn: 1 }, applyType: 'COPY' })],
    ['a host command copying B1 to D1', HOST_COPY, (t) => ({ subUnitId: t })],
    ['the sheet removed (and its removal undone after)', RemoveSheetCommand.id, (t) => ({ subUnitId: t })],
    ['the sheet copied', CopySheetCommand.id, (t) => ({ subUnitId: t })],
    ['B1 moved to E5', MoveRangeCommand.id, (t) => ({ fromSubUnitId: t, toSubUnitId: t, fromRange: one(0, 1), toRange: one(4, 4) })],
    ['B1:B2 sorted (reversed)', ReorderRangeCommand.id, (t) => ({ subUnitId: t, range: { startRow: 0, endRow: 1, startColumn: 1, endColumn: 1 }, order: { 0: 1, 1: 0 } })],
    ['B1:C1 merged', AddWorksheetMergeCommand.id, (t) => ({ subUnitId: t, selections: [{ startRow: 0, endRow: 0, startColumn: 1, endColumn: 2 }], defaultMerge: true })],
    ['bold over B1 (SetStyleCommand)', SetStyleCommand.id, (t) => ({ subUnitId: t, range: one(0, 1), style: { type: 'bl', value: 1 } })],
    ['a style written on B1 (SetRangeValuesCommand)', SetRangeValuesCommand.id, (t) => ({ subUnitId: t, range: one(0, 1), value: { 0: { 1: { s: { bl: 1 } } } } })],
    ['the row count set to 1', SetWorksheetRowCountCommand.id, (t) => ({ subUnitId: t, rowCount: 1 })],
    ['the column count set to 1', SetWorksheetColumnCountCommand.id, (t) => ({ subUnitId: t, columnCount: 1 })],
];

type Mode = 'seen' | 'late, default later' | 'late, later queueMicrotask' | 'late, later setTimeout 0' | 'late, later a 200 ms timer';
const LATER: Record<Mode, UniverEditorOptions['later'] | undefined> = {
    'seen': undefined,
    'late, default later': undefined,
    'late, later queueMicrotask': (fn) => void queueMicrotask(fn),
    'late, later setTimeout 0': (fn) => void setTimeout(fn, 0),
    'late, later a 200 ms timer': (fn) => void setTimeout(fn, 200),
};

/**
 * The real engine computes; the command runs in a microtask after the engine's `set-array-formula-data`, its blank on B1
 * of `target` then. `late`: a host collab listener before capture's (subscribed before the editor) cuts the start's report
 * off (Univer's own cancellation, which the engine's unawaited call swallows; core 1.6.3 `executeCommand`).
 */
async function run(target: string, [, id, params]: Cmd, mode: Mode): Promise<{ blank: boolean; ran: unknown; ops: string; held: boolean[]; diffs: string[]; cut: number }> {
    const h = headlessFromData(data(target) as never, { formula: true, sheets: { defaultMerge: true } as never });
    open.push(h);
    registerHost(h);
    let cut = 0;
    let arm = false;
    if (mode !== 'seen') {
        h.commands.onMutationExecutedForCollab((info: Readonly<ICommandInfo>) => {
            if (!arm || info.id !== CALCULATION_START) return;
            arm = false;
            cut++;
            throw new CustomCommandExecutionError('a host listener\'s bug');
        });
    }
    const later = LATER[mode];
    const ed = new UniverEditor(h, { undo: 'any', rest: 10, ...(later ? { later } : {}) });
    open.push(ed);
    await engineSettled([h]);
    ed.flush();
    let armed = true;
    let blank = false;
    let ran: Promise<unknown> | undefined;
    h.commands.beforeCommandExecuted((info, options) => {
        if (!armed || info.id !== SET_ARRAYS || !options?.fromFormula) return;
        armed = false;
        queueMicrotask(() => {
            blank = (worksheetOf(h, target)!.getCellMatrix().getValue(0, 1) as { v?: unknown } | undefined)?.v === '';
            ran = h.commands.executeCommand(id, { unitId: 'wb', ...params(target) }).catch((e) => `threw ${String(e)}`);
        });
    });
    arm = mode !== 'seen';
    calculateAll(h);
    await engineSettled([h]);
    const result = await ran;
    await engineSettled([h]);
    await new Promise((r) => setTimeout(r, 300));
    await engineSettled([h]);
    const ops = ed.flush();
    const held = [digestBook(readBook(h)) === digestBook(ed.model)];
    for (const step of [UndoCommand.id, RedoCommand.id, UndoCommand.id]) {
        await h.commands.executeCommand(step);
        await engineSettled([h]);
        ops.push(...ed.flush());
        held.push(digestBook(readBook(h)) === digestBook(ed.model));
    }
    const A = { h, ed, name: 'A' };
    const B = joiner(cloneBook(ed.model), 'B');
    await engineSettled([h, B.h]);
    const diffs = await compareSides([A, B], 4);
    return { blank, ran: result, ops: JSON.stringify(ops), held, diffs, cut };
}

function check(r: Awaited<ReturnType<typeof run>>, mode: Mode): void {
    expect(r.blank, 'the command ran while the engine\'s blank was on B1').toBe(true);
    expect(r.cut, 'the start\'s report cut off').toBe(mode === 'seen' ? 0 : 1);
    expect(r.ops, 'an empty text nobody wrote').not.toContain('"v":""');
    expect(r.held, 'Univer holds the model after the command, undo, redo, undo').toEqual([true, true, true, true]);
    expect(r.diffs, 'author, a client of the model and a fresh Univer at rest').toEqual([]);
}

describe('R20A-A2: commands in the window of the engine\'s blank, the calculation\'s start seen or its report cut off [REQ-AD208, REQ-AD201, ASM-AD150, ASM-AD144, ASM-AD47]', () => {
    for (const mode of Object.keys(LATER) as Mode[]) {
        for (const c of CMDS) {
            it(`${mode}: ${c[0]}, then undo, redo, undo`, async () => {
                check(await run('s0', c, mode), mode);
            }, 60_000);
        }
    }
});

describe('R20A-B3 (B\'s c05, m10): the engine\'s blank on a sheet that is not the first [REQ-AD201, REQ-AD208]', () => {
    for (const target of ['s1', 's2']) {
        for (const mode of ['seen', 'late, later setTimeout 0'] as const) {
            for (const c of CMDS.filter((x) => /auto-filled|host command|removed|copied|SetRangeValuesCommand/.test(x[0]))) {
                it(`blank on ${target.toUpperCase()}, ${mode}: ${c[0]}, then undo, redo, undo`, async () => {
                    check(await run(target, c, mode), mode);
                }, 60_000);
            }
        }
    }
});

describe('R20A-B3 (B\'s m08): the walk of REQ-AD201 item 1 costs nothing while the engine does not compute [REQ-AD201, LIM-68]', () => {
    it('a command that changes nothing: no cell walked when the engine is idle, every sheet walked while it computes', async () => {
        const h = headlessFromData(data('s0') as never, { formula: true });
        open.push(h);
        registerHost(h);
        const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
        open.push(ed);
        await engineSettled([h]);
        ed.flush();
        let walked = 0;
        for (const id of SHEETS) {
            const m = worksheetOf(h, id)!.getCellMatrix() as unknown as { forValue: (...a: unknown[]) => unknown };
            const forValue = m.forValue.bind(m);
            m.forValue = (...a: unknown[]) => {
                walked++;
                return forValue(...a);
            };
        }
        // the command's before-listeners, capture's walk among them, run before `executeCommand` first awaits (core 1.6.3)
        const counted = (): { n: number; ran: Promise<unknown> } => {
            const n0 = walked;
            const ran = h.commands.executeCommand(NOOP, { unitId: 'wb' });
            return { n: walked - n0, ran };
        };
        const idle = counted();
        await idle.ran;
        let computing: { n: number; ran: Promise<unknown> } | undefined;
        let armed = true;
        h.commands.beforeCommandExecuted((info, options) => {
            if (!armed || info.id !== SET_ARRAYS || !options?.fromFormula) return;
            armed = false;
            queueMicrotask(() => void (computing = counted()));
        });
        calculateAll(h);
        await engineSettled([h]);
        await computing?.ran;
        await engineSettled([h]);
        expect(idle.n, 'cells walked for a command while the engine is idle').toBe(0);
        expect(computing?.n, 'sheets walked for a command while the engine computes').toBe(SHEETS.length);
        expect(ed.flush()).toEqual([]);
    }, 60_000);
});
