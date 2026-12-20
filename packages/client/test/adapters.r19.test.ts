/**
 * The adapters' nineteenth review (the record docs/reviews/2026-12-15-r19-triage-adapters.md): the regression tests of
 * reviewer A's and reviewer B's findings on capture and the stable procedure, each written so that it fails on the code
 * as reviewed (the record quotes the failing line of each, run with `UC_ORIG=client`).
 *
 *  - R19A-B2 (REQ-AD199, REQ-AD151, REQ-AD192, REQ-AD90): a structure mutation whose report a host's listener skipped (it
 *    threw, on `onCommandExecuted` or on the collab listeners before capture's) has what its report does in Univer and
 *    for the engine done late all the same: the author, the other client and a fresh Univer of the model show the same
 *    at rest (B's r01: three-dimensional references and the readers of shifted rows; the fix's own: a shared formula's
 *    primary removed, an array over the rows inserted, columns);
 *  - R19A-A1 (REQ-AD200, REQ-AD147): an editor that gave the runtime's place up asks for no calculation after that, the
 *    follow-ups of a calculation that ended after the parking (A's p01, the moved cells') and the events of local edits
 *    on it included; taking the place back shows the stable result;
 *  - R19A-B1 (REQ-AD201, ASM-AD144, ASM-AD47): a local command run while the engine's blank is on a cell (with the real
 *    engine, in the window before its result) and its undo and redo hand out no empty text nobody wrote, nor does a copy
 *    of the sheet (B's q01, the engine's two steps by hand, for the undo);
 *  - REQ-AD202 (ASM-AD145, B's o08): an empty text the model holds, cleared by a local write (the user's, an undo's) on a
 *    cell that keeps its object, and the engine's blank set on it before the flush: the clear is handed out; an untyped
 *    empty text a host moves onto the model's empty text stays (the control that kills o08 and A73).
 *
 * B's t01 and t02 (R19A-B3) and the doubts' tests are in `adapters.r19b.test.ts`.
 */
import type { ICommandInfo, IExecutionOptions } from '@univerjs/core';
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import type { UniverEditorOptions } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import {
    CopySheetCommand, DeleteRangeMoveUpCommand, InsertColCommand, InsertRangeMoveDownCommand, InsertRowCommand, MoveColsCommand, MoveRangeCommand, MoveRowsCommand,
    RemoveColCommand, RemoveRowCommand, ReorderRangeCommand, SetRangeValuesCommand, SetRangeValuesMutation, SetWorkbookNameCommand, SetWorksheetNameCommand,
} from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless, headlessFromData } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor, worksheetOf } from '../src/index';
import { calculateAll, CALCULATION_NOTIFICATION, CALCULATION_START, SET_ARRAYS, TRIGGER_CALCULATION } from '../src/univer/engine';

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

function joiner(book: Book, name: string, before?: (h: Headless) => void, opts: UniverEditorOptions = {}): Side {
    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any', ...opts });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name };
}

function pass(from: Side, ...to: Side[]): Op[] {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops;
}

const rest = (...sides: Array<{ h: Headless }>): Promise<boolean> => engineSettled(sides.map((s) => s.h));
const turn = () => new Promise<void>((r) => setTimeout(r, 0));

function sheetOf(h: Headless, sheet: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}

function shown(h: Headless, sheet: string, r: number, c: number): unknown {
    return sheetOf(h, sheet)?.getCell(r, c)?.v ?? null;
}

/** The sides against each other and against a fresh Univer of the first one's model, run to its stable result. */
async function compareSides(sides: Side[], max = 8): Promise<string[]> {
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

/** Jan, Feb, Mar, Total (s0 to s3), 12 x 6 each, values in A1:C3 of each, `f` on Total at E9; `feb`, `jan` more cells. */
function months(f: string, feb: Record<number, Record<number, unknown>> = {}, jan: Record<number, Record<number, unknown>> = {}): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    ['Jan', 'Feb', 'Mar', 'Total'].forEach((name, i) => {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) (d[r] ??= {})[c] = { v: (r * 3 + c + 1) * (i + 1), t: 2 };
        if (i === 3) (d[8] ??= {})[4] = { f };
        for (const [r, row] of Object.entries(i === 1 ? feb : i === 0 ? jan : {})) for (const [c, x] of Object.entries(row)) (d[Number(r)] ??= {})[Number(c)] = x;
        b.sheets.set(`s${i}`, extractSheet({ name, rowCount: 12, columnCount: 6, cellData: d } as never));
        b.order.push(`s${i}`);
    });
    return b;
}

const ROW = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: 5, rangeType: 1 });
const COL = (c: number) => ({ startRow: 0, endRow: 11, startColumn: c, endColumn: c, rangeType: 2 });
type Structure = [string, string, Record<string, unknown>, string];
const ON_FEB: Record<string, Structure> = {
    insertRow1: ['a row inserted above row 1 of Feb', InsertRowCommand.id, { subUnitId: 's1', range: ROW(0), direction: 0, cellValue: {} }, 'sheet.mutation.insert-row'],
    removeRow1: ['row 1 of Feb removed', RemoveRowCommand.id, { subUnitId: 's1', range: ROW(0) }, 'sheet.mutation.remove-rows'],
    moveRow3: ['row 3 of Feb moved above row 1', MoveRowsCommand.id, { subUnitId: 's1', range: ROW(2), fromRange: ROW(2), toRange: ROW(0) }, 'sheet.mutation.move-rows'],
    insertColB: ['a column inserted before column B of Feb', InsertColCommand.id, { subUnitId: 's1', range: COL(1), direction: 1, cellValue: {} }, 'sheet.mutation.insert-col'],
    removeColA: ['column A of Feb removed', RemoveColCommand.id, { subUnitId: 's1', range: COL(0) }, 'sheet.mutation.remove-col'],
    moveColC: ['column C of Feb moved before column A', MoveColsCommand.id, { subUnitId: 's1', range: COL(2), fromRange: COL(2), toRange: COL(0) }, 'sheet.mutation.move-columns'],
};

type Skip = 'onCommandExecuted' | 'collab';
/**
 * A host listener registered before the editor that throws on the next execution of the mutation `id` once armed (ASM-AD1:
 * Univer skips every later listener of that execution, capture's included); once, as a host's bug on one execution.
 */
function throwing(kind: Skip, id: string, count: { n: number; armed: boolean }): (h: Headless) => void {
    return (h) => {
        const listener = (info: Readonly<ICommandInfo>, _o?: IExecutionOptions) => {
            if (!count.armed || info.id !== id) return;
            count.armed = false;
            count.n++;
            throw new Error('a host listener\'s bug');
        };
        if (kind === 'onCommandExecuted') h.commands.onCommandExecuted(listener);
        else h.commands.onMutationExecutedForCollab(listener);
    };
}

/** B's r01: the author's host listener throws on the structure mutation; author, other client, fresh Univer at rest. */
async function skippedReport(book: Book, [, id, params, mutation]: Structure, kind: Skip | undefined): Promise<{ diffs: string[]; thrown: number; author: unknown; other: unknown }> {
    const count = { n: 0, armed: false };
    const A = joiner(book, 'A', kind ? throwing(kind, mutation, count) : undefined);
    const B = joiner(book, 'B');
    await rest(A, B);
    count.armed = true;
    try {
        await A.h.commands.executeCommand(id, { unitId: A.h.unitId, ...params });
    } catch {
        // a host listener's exception may reach the command's caller: the edit stays, captured (REQ-AD151)
    }
    count.armed = false;
    // the lapse of the report that never came runs after the command's microtasks (REQ-AD151)
    await turn();
    await turn();
    pass(A, B);
    await rest(A, B);
    return { diffs: await compareSides([A, B], 3), thrown: count.n, author: shown(A.h, 's3', 8, 4), other: shown(B.h, 's3', 8, 4) };
}

describe('R19A-B2: a structure mutation whose report a host listener skipped [REQ-AD199, REQ-AD151, REQ-AD192, ASM-AD1]', () => {
    // B's r01 (rows) and the same for columns; the readers of what a move shifts without naming it (R18A-B1's x01)
    const CASES: Array<[string, keyof typeof ON_FEB]> = [
        ['=SUM(Jan:Mar!B2)', 'insertRow1'], ['=SUM(Jan:Mar!B2)', 'removeRow1'], ['=SUM(Jan:Mar!B2)', 'moveRow3'],
        ['=INDEX(Feb!2:2,2)', 'insertRow1'], ['=INDEX(Feb!2:2,2)', 'removeRow1'], ['=INDEX(Feb!2:2,2)', 'moveRow3'],
        ['=SUM(Jan:Mar!B2)', 'insertColB'], ['=SUM(Jan:Mar!B2)', 'removeColA'], ['=SUM(Jan:Mar!B2)', 'moveColC'],
        ['=INDEX(Feb!B:B,2)', 'moveColC'], ['=SUM(Feb!B:B)', 'moveColC'],
    ];
    for (const kind of ['onCommandExecuted', 'collab'] as const) {
        for (const [f, key] of CASES) {
            it(`${f} | ${ON_FEB[key]![0]} | a host's ${kind} listener throws on it`, async () => {
                const { diffs, thrown } = await skippedReport(months(f), ON_FEB[key]!, kind);
                expect(thrown, 'the host listener threw').toBeGreaterThan(0);
                expect(diffs, 'author, other client and a fresh Univer of the model show the same').toEqual([]);
            }, 60_000);
        }
    }
    it('control (B\'s r01): the values, with the listener quiet and with it throwing', async () => {
        const quiet = await skippedReport(months('=SUM(Jan:Mar!B2)'), ON_FEB.insertRow1!, undefined);
        const thrown = await skippedReport(months('=SUM(Jan:Mar!B2)'), ON_FEB.insertRow1!, 'onCommandExecuted');
        // Jan!B2 5, Mar!B2 15, and Feb!B2 now what was Feb!B1 (4): 24 (the author kept 30 before the fix)
        expect([quiet.author, quiet.other, thrown.author, thrown.other]).toEqual([24, 24, 24, 24]);
    }, 60_000);
    // what else the report does for a structure mutation: the members of a shared formula whose primary the removal took
    // lose their values (REQ-AD90, `groupsBefore`), the engine's array state over the sheet is dropped (REQ-AD104)
    const SHARED = { 0: { 4: { f: '=A1*2', si: 'g1' } }, 1: { 4: { si: 'g1' } }, 2: { 4: { si: 'g1' } } };
    const ARRAY = { 0: { 4: { f: '=SEQUENCE(3)' } } };
    const OTHER: Array<[string, Record<number, Record<number, unknown>>, string, keyof typeof ON_FEB]> = [
        ['a shared formula\'s primary removed with its row', SHARED, '=SUM(Feb!E1:E3)', 'removeRow1'],
        ['a shared formula\'s primary moved with its row', SHARED, '=SUM(Feb!E1:E3)', 'moveRow3'],
        ['an array over the row inserted', ARRAY, '=SUM(Feb!E1:E4)', 'insertRow1'],
        ['an array over the row removed', ARRAY, '=SUM(Feb!E1:E4)', 'removeRow1'],
        ['an array, its column moved', ARRAY, '=SUM(Feb!A1:F1)', 'moveColC'],
    ];
    for (const kind of ['onCommandExecuted', 'collab'] as const) {
        for (const [what, feb, f, key] of OTHER) {
            it(`${what} | a host's ${kind} listener throws on it`, async () => {
                const { diffs, thrown } = await skippedReport(months(f, feb), ON_FEB[key]!, kind);
                expect(thrown).toBeGreaterThan(0);
                expect(diffs).toEqual([]);
            }, 60_000);
        }
    }
    // the mutations whose report `lateReports` did whole before (no record): still the same at rest
    const LONE: Array<[string, string, Record<string, unknown>, string, string]> = [
        ['Feb renamed', SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Feb2' }, 'sheet.mutation.set-worksheet-name', '=SUM(INDIRECT("Feb!B2"),Feb2!B2)'],
        ['the workbook renamed', SetWorkbookNameCommand.id, { name: 'Book2' }, 'sheet.mutation.set-workbook-name', '=SUM(INDIRECT("[Book]Feb!B2"),Feb!B2)'],
        ['-0 typed into Feb!B2', SetRangeValuesCommand.id, { subUnitId: 's1', range: { startRow: 1, endRow: 1, startColumn: 1, endColumn: 1 }, value: { 1: { 1: { v: -0, t: 2 } } } }, 'sheet.mutation.set-range-values', '=ATAN2(-1,Feb!B2)'],
    ];
    for (const [what, id, params, mutation, f] of LONE) {
        it(`${what} | a host's onCommandExecuted listener throws on it`, async () => {
            const { diffs, thrown } = await skippedReport(months(f), [what, id, params, mutation], 'onCommandExecuted');
            expect(thrown).toBeGreaterThan(0);
            expect(diffs).toEqual([]);
        }, 60_000);
    }
});

/** The forced calculations asked for (the trigger with `forceCalculation`) and started, marked after the parking. */
function forced(h: Headless, state: { parked: boolean }): string[] {
    const log: string[] = [];
    h.commands.beforeCommandExecuted((i) => {
        const p = i.params as { forceCalculation?: boolean } | undefined;
        if (i.id === TRIGGER_CALCULATION && p?.forceCalculation) log.push(`asked${state.parked ? ' (after parking)' : ''}`);
        if (i.id === CALCULATION_START && p?.forceCalculation) log.push(`start${state.parked ? ' (after parking)' : ''}`);
    });
    return log;
}
const askedAfter = (log: string[]) => log.filter((x) => x === 'asked (after parking)');
/** A promise of the next calculation start (its before-callback), and a hook run in it. */
function nextStart(h: Headless, hook: () => void = () => {}): Promise<void> {
    return new Promise((resolve) => {
        let done = false;
        h.commands.beforeCommandExecuted((i) => {
            if (done || i.id !== CALCULATION_START) return;
            done = true;
            hook();
            resolve();
        });
    });
}

describe('R19A-A1: an editor that gave the runtime\'s place up asks for no calculation after it [REQ-AD200, REQ-AD147]', () => {
    // a formula over another sheet: the load's calculation carries sheet names (REQ-AD93's follow-up, A's p01)
    const tabs = (): Book => months('=SUM(Jan:Mar!B2)', {}, { 5: { 5: { f: '=SUM(Feb!A1:A6)' } } });
    for (const when of ['before the load\'s calculation starts', 'while it computes'] as const) {
        it(`A's p01: parked ${when}, the follow-up of a calculation that carried sheet names is not asked for`, async () => {
            const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'any' });
            open.push(ed);
            const state = { parked: false };
            const log = forced(h, state);
            const off = ed.onDirty(() => {});
            const started = nextStart(h);
            ed.load(cloneBook(tabs()));
            if (when === 'while it computes') await started;
            ed.flush();
            off();
            state.parked = true;
            await rest({ h });
            expect(askedAfter(log), 'calculations the parked editor asked for').toEqual([]);
            expect(ed.settled).toBe(true);
        }, 60_000);
    }
    it('the follow-up of cells moved while the engine computed is not asked for once the editor parked', async () => {
        const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any' });
        open.push(ed);
        const off = ed.onDirty(() => {});
        ed.load(cloneBook(months('=SUM(Jan:Mar!B2)')));
        await rest({ h });
        ed.flush();
        const state = { parked: false };
        const log = forced(h, state);
        // a row inserted while the engine computes (`movedRun`), and the place given up at once
        const started = nextStart(h, () => queueMicrotask(() => {
            void h.commands.executeCommand(InsertRowCommand.id, { unitId: h.unitId, ...ON_FEB.insertRow1![2] });
            off();
            state.parked = true;
        }));
        calculateAll(h);
        await started;
        await rest({ h });
        expect(state.parked).toBe(true);
        expect(askedAfter(log), 'calculations the parked editor asked for').toEqual([]);
        expect(ed.settled).toBe(true);
    }, 60_000);
    const EDITS: Array<[string, string, Record<string, unknown>]> = [
        ['a row inserted', InsertRowCommand.id, ON_FEB.insertRow1![2]],
        ['a column moved', MoveColsCommand.id, ON_FEB.moveColC![2]],
        ['a sheet renamed', SetWorksheetNameCommand.id, { subUnitId: 's1', name: 'Feb2' }],
        ['the workbook renamed', SetWorkbookNameCommand.id, { name: 'Book2' }],
    ];
    for (const [what, id, params] of EDITS) {
        it(`${what} on a parked editor: nothing asked for, settled; the place taken back shows the stable result`, async () => {
            const A = joiner(months('=SUM(Jan:Mar!B2)+INDEX(Feb!2:2,2)'), 'A');
            const off = A.ed.onDirty(() => {});
            await rest(A);
            A.ed.flush();
            off();
            const state = { parked: true };
            const log = forced(A.h, state);
            await A.h.commands.executeCommand(id, { unitId: A.h.unitId, ...params });
            await rest(A);
            expect(askedAfter(log), 'calculations the parked editor asked for').toEqual([]);
            expect(A.ed.settled).toBe(true);
            // the place taken back: a run is due, and the author shows what a fresh Univer of its model shows
            A.ed.onDirty(() => {});
            A.ed.flush();
            await rest(A);
            expect(await compareSides([A], 3)).toEqual([]);
        }, 60_000);
    }
    it('a calculation\'s start whose report a host\'s listeners skipped, its end come meanwhile, on a parked editor: no run', async () => {
        const state = { parked: false };
        let log: string[] = [];
        let skipped = 0;
        let ends = 0;
        const A = joiner(months('=SUM(Jan:Mar!B2)'), 'A', (h) => {
            log = forced(h, state);
            // two host collab listeners before capture's: the second takes both away during Univer's call for the start,
            // and Univer, which calls them from the live array, skips both of capture's (ASM-AD93, ASM-AD104); the engine
            // goes on, its end is reported
            let first: { dispose(): void } | undefined;
            let second: { dispose(): void } | undefined;
            first = h.commands.onMutationExecutedForCollab(() => {});
            second = h.commands.onMutationExecutedForCollab((i) => {
                if (!state.parked || skipped > 0 || i.id !== CALCULATION_START) return;
                skipped++;
                first?.dispose();
                second?.dispose();
                first = second = undefined;
            });
            h.commands.onCommandExecuted((i) => {
                if (state.parked && i.id === CALCULATION_NOTIFICATION && typeof (i.params as { functionsExecutedState?: unknown }).functionsExecutedState === 'number') ends++;
            });
            // the reports' lapse after the calculation's end: the start whose report never came is done late then (REQ-AD151)
        }, { later: (fn) => void setTimeout(fn, 150) });
        const off = A.ed.onDirty(() => {});
        await rest(A);
        A.ed.flush();
        calculateAll(A.h);
        off();
        state.parked = true;
        await rest(A);
        // two lapses of the reports (each `later` asks for the next while one registered after it waits)
        await new Promise((r) => setTimeout(r, 800));
        await rest(A);
        expect([skipped, ends > 0], 'the start\'s report skipped, its end reported').toEqual([1, true]);
        expect(askedAfter(log), 'calculations the parked editor asked for').toEqual([]);
        expect(A.ed.settled).toBe(true);
    }, 60_000);
});

describe('R19A-B1: a local command in the window of the engine\'s blank, its undo and redo [REQ-AD201, ASM-AD144, ASM-AD47, REQ-AD198]', () => {
    function sheetData(b1: Record<string, unknown>) {
        return {
            id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {},
            sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: '=SEQUENCE(2,2)' }, 1: b1 }, 1: { 1: { v: 9, t: 2 } }, 5: { 0: { v: 3, t: 2 }, 1: { v: 1, t: 2 } } } } },
        };
    }
    const one = (r: number, c: number) => ({ startRow: r, endRow: r, startColumn: c, endColumn: c });
    const COMMANDS: Array<[string, string, Record<string, unknown>]> = [
        ['a style on B1', SetRangeValuesCommand.id, { subUnitId: 's1', range: one(0, 1), value: { 0: { 1: { s: { bl: 1 } } } } }],
        ['a number on B1', SetRangeValuesCommand.id, { subUnitId: 's1', range: one(0, 1), value: { 0: { 1: { v: 7, t: 2 } } } }],
        ['custom data on B1:C1', SetRangeValuesCommand.id, { subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 1, endColumn: 2 }, value: { 0: { 1: { custom: { k: 3 } }, 2: { custom: { k: 4 } } } } }],
        ['the sheet copied', CopySheetCommand.id, { subUnitId: 's1' }],
        ['B1 moved to E5', MoveRangeCommand.id, { fromRange: one(0, 1), toRange: one(4, 4) }],
        ['a range inserted at B1, cells down', InsertRangeMoveDownCommand.id, { range: one(0, 1) }],
        ['B1 deleted, cells up', DeleteRangeMoveUpCommand.id, { range: one(0, 1) }],
        ['a row moved over B1', MoveRowsCommand.id, { subUnitId: 's1', range: ROW(0), fromRange: ROW(0), toRange: ROW(4) }],
        ['rows 1 and 6 sorted', ReorderRangeCommand.id, { subUnitId: 's1', range: { startRow: 0, endRow: 5, startColumn: 1, endColumn: 1 }, order: { 0: 5, 5: 0 } }],
    ];
    for (const [what, id, params] of COMMANDS) {
        it(`${what} in the window of the blank, then undo and redo: no empty text handed out, Univer holds the model`, async () => {
            const h = headlessFromData(sheetData({ custom: { k: 2 } }) as never, { formula: true });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
            open.push(ed);
            await engineSettled([h]);
            ed.flush();
            let armed = true;
            let blank = false;
            let ran: Promise<unknown> | undefined;
            // the engine's own array state, executed just before its results (ASM-AD49): its blank is on B1 then (ASM-AD21)
            h.commands.beforeCommandExecuted((info, options) => {
                if (!armed || info.id !== SET_ARRAYS || !options?.fromFormula) return;
                armed = false;
                queueMicrotask(() => {
                    blank = (worksheetOf(h, 's1')!.getCellMatrix().getValue(0, 1) as { v?: unknown } | undefined)?.v === '';
                    ran = h.commands.executeCommand(id, { unitId: 'wb', ...params });
                });
            });
            calculateAll(h);
            await engineSettled([h]);
            await ran;
            await engineSettled([h]);
            const ops = ed.flush();
            const held = [digestBook(readBook(h)) === digestBook(ed.model)];
            await h.commands.executeCommand(UndoCommand.id);
            await engineSettled([h]);
            ops.push(...ed.flush());
            held.push(digestBook(readBook(h)) === digestBook(ed.model));
            await h.commands.executeCommand(RedoCommand.id);
            await engineSettled([h]);
            ops.push(...ed.flush());
            held.push(digestBook(readBook(h)) === digestBook(ed.model));
            expect(blank, 'the command ran while the engine\'s blank was on B1').toBe(true);
            expect(JSON.stringify(ops), 'an empty text nobody wrote').not.toContain('"v":""');
            expect(held, 'Univer holds the model after the command, the undo and the redo').toEqual([true, true, true]);
        }, 60_000);
    }
    it('control: an empty text the user writes in the window is the user\'s, sent typed, and its undo takes it away', async () => {
        const h = headlessFromData(sheetData({ custom: { k: 2 } }) as never, { formula: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
        open.push(ed);
        await engineSettled([h]);
        ed.flush();
        let armed = true;
        let ran: Promise<unknown> | undefined;
        h.commands.beforeCommandExecuted((info, options) => {
            if (!armed || info.id !== SET_ARRAYS || !options?.fromFormula) return;
            armed = false;
            queueMicrotask(() => {
                ran = h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: one(0, 1), value: { 0: { 1: { v: '' } } } });
            });
        });
        calculateAll(h);
        await engineSettled([h]);
        await ran;
        await engineSettled([h]);
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: { v: '', t: 1 } } } } }]);
        await h.commands.executeCommand(UndoCommand.id);
        await engineSettled([h]);
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: null } } } }]);
        await h.commands.executeCommand(RedoCommand.id);
        await engineSettled([h]);
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: { v: '', t: 1 } } } } }]);
    }, 60_000);

    // B's q01: the engine's two steps made by hand (no engine, so no calculation going on): the undo's copy of the old cell
    for (const [what, b1, write] of [
        ['a style on a cell with custom data', { custom: { k: 2 } }, { s: { bl: 1 } }],
        ['a style on an empty cell', {}, { s: { bl: 1 } }],
        ['custom data on a cell with custom data', { custom: { k: 2 } }, { custom: { k: 3 } }],
        ['a number typed over the blank', {}, { v: 7, t: 2 }],
        ['a number typed over the blank, a cell with custom data', { custom: { k: 2 } }, { v: 7, t: 2 }],
    ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>) {
        it(`B's q01, ${what}: the undo hands out the write's reversal only`, async () => {
            const h = headlessFromData(sheetData(b1) as never, { formula: false });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'any' });
            open.push(ed);
            const cell = worksheetOf(h, 's1')!.getCellMatrix().getValue(0, 1) as Record<string, unknown>;
            cell.v = '';
            const copy = { ...cell };
            await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: one(0, 1), value: { 0: { 1: write } } });
            const ops = ed.flush();
            h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 1: copy } } }, { onlyLocal: true, applyFormulaCalculationResult: true });
            ops.push(...ed.flush());
            await h.commands.executeCommand(UndoCommand.id);
            ops.push(...ed.flush());
            const undone = digestBook(readBook(h)) === digestBook(ed.model);
            await h.commands.executeCommand(RedoCommand.id);
            ops.push(...ed.flush());
            expect(JSON.stringify(ops), 'an empty text nobody wrote').not.toContain('"v":""');
            expect(undone, 'Univer holds the model after the undo').toBe(true);
            expect(digestBook(readBook(h))).toBe(digestBook(ed.model));
        });
    }
});

describe('REQ-AD202 (B\'s o08, QB2 (c)): an empty text cleared in a blocked array\'s way, captured after the engine\'s blank', () => {
    const data = {
        id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {},
        sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: '=SEQUENCE(2,2)' }, 1: { custom: { k: 2 } } }, 1: { 1: { v: 9, t: 2 } } } } },
    };
    const B1 = { startRow: 0, endRow: 0, startColumn: 1, endColumn: 1 };
    async function withEmptyText(): Promise<{ h: Headless; ed: UniverEditor }> {
        const h = headlessFromData(data as never, { formula: true });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
        open.push(ed);
        await engineSettled([h]);
        ed.flush();
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: B1, value: { 0: { 1: { v: '' } } } });
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: { v: '', t: 1 } } } } }]);
        await engineSettled([h]);
        return { h, ed };
    }
    for (const [what, clear] of [
        ['cleared by the user', (h: Headless) => h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: B1, value: { 0: { 1: { v: null } } } })],
        ['undone', (h: Headless) => h.commands.executeCommand(UndoCommand.id)],
    ] as Array<[string, (h: Headless) => Promise<boolean>]>) {
        it(`the empty text ${what}, the flush after the engine's calculation: the clear is handed out`, async () => {
            const { h, ed } = await withEmptyText();
            // the engine's blank on the cell, seen just before the engine's results (ASM-AD21, ASM-AD49)
            let blank = false;
            h.commands.beforeCommandExecuted((info, options) => {
                if (info.id !== SET_ARRAYS || !options?.fromFormula) return;
                const cell = worksheetOf(h, 's1')!.getCellMatrix().getValue(0, 1) as { v?: unknown; t?: unknown } | undefined;
                if (cell?.v === '' && cell.t == null) blank = true;
            });
            await clear(h);
            await engineSettled([h]);
            expect(blank, 'the engine set its blank on the cell before the flush').toBe(true);
            expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: null } } } }]);
            await engineSettled([h]);
            expect(digestBook(readBook(h))).toBe(digestBook(ed.model));
        }, 60_000);
    }
    it('control: an untyped empty text a host moves onto the model\'s empty text is kept, a style written over it later included', async () => {
        const { h, ed } = await withEmptyText();
        // a host's own lone move-range (REQ-AD158): Univer sets the cell as given, untyped
        h.commands.syncExecuteCommand('sheet.mutation.move-range', { unitId: 'wb', from: { subUnitId: 's1', value: {} }, to: { subUnitId: 's1', value: { 0: { 1: { v: '', custom: { k: 2 } } } } } });
        expect(ed.flush()).toEqual([]);
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: B1, value: { 0: { 1: { s: { bl: 1 } } } } });
        expect(ed.flush()).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { s: { bl: 1 } } } } }]);
        await engineSettled([h]);
        expect(digestBook(readBook(h))).toBe(digestBook(ed.model));
    }, 60_000);
});
