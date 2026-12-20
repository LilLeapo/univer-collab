/**
 * The adapters' nineteenth review, the second file (the record docs/reviews/2026-12-15-r19-triage-adapters.md):
 *
 *  - R19A-B3: B's t01 G1 (its mutants o06, o07: `blanksUnder` over a write of several rows and columns), G2 (o04: a chunk
 *    of a large copy that Univer did not take at its announcement is left to the replay) and t02 (o13: a sheet named like a
 *    number with leading zeros at the start of a three-dimensional span), as project tests;
 *  - QA2 (REQ-AD195, ASM-AD138): the undo and the redo of a large copy after Univer's idle replay of its chunks was made a
 *    write of nothing: the undo takes the copy away on the author and the other client; Univer keeps no redo of a split
 *    copy (its undo element's `redoMutations` is empty), so the redo returns false and does nothing, editor or not, and
 *    nothing diverges; a small copy (not split) is redone whole;
 *  - QB1 (LIM-AD68, REQ-AD61, ASM-AD146, B's spans2 seed 197004): a row or column count set below cells that hold
 *    something. With the session's flush a microtask after the report the author at rest shows what a fresh Univer of what
 *    it holds shows; a flush held past the rest leaves the author counting the cells Univer keeps beyond the count until
 *    it (the limitation, pinned); a shrink undone before the flush brings them back and hands out nothing;
 *  - QA3 (ASM-AD147, ASM-AD21): a sort run in the window between the engine's computation and its results, with the
 *    stable result's run and without it before the comparison: the author, the other client and a fresh Univer agree;
 *  - LIM-228 (B's QB3): an array-result formula over whole columns costs three forced full calculations to load and two
 *    for an edit of a cell it reads (a `SUM` none), which is where its cost through the editor comes from.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { CustomCommandExecutionError, RedoCommand, UndoCommand, UniverInstanceType } from '@univerjs/core';
import { CopySheetCommand, ReorderRangeCommand, SetRangeValuesCommand, SetRangeValuesMutation, SheetLazyExecuteScheduleService } from '@univerjs/sheets';
import { cloneBook, digestBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless, headlessFromData } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { readBook, UniverEditor, worksheetOf } from '../src/index';
import { calculateAll, SET_ARRAYS } from '../src/univer/engine';
import { heldSheets, killing } from '../src/univer/kept';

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

function joiner(book: Book, name: string, formula = true, before?: (h: Headless) => void): Side {
    const h = headless(placeholder(), { formula, unitId: 'wb', checkRuntime: false });
    open.push(h);
    before?.(h);
    const ed = new UniverEditor(h, { undo: 'any' });
    open.push(ed);
    ed.load(cloneBook(book));
    return { h, ed, name };
}

function pass(from: Side, ...to: Side[]): Op[] {
    const ops = from.ed.flush();
    if (ops.length) for (const t of to) t.ed.apply(ops);
    return ops;
}

const rest = (...sides: Side[]): Promise<boolean> => engineSettled(sides.map((s) => s.h));

function sheetOf(h: Headless, sheet: string): any {
    return h.instances.getAllUnitsForType<any>(UniverInstanceType.UNIVER_SHEET).find((u: any) => u.getUnitId() === h.unitId)?.getSheetBySheetId(sheet);
}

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

/** Tab1 (s1): `rows` rows x 10 columns of numbers (B's bigDoc: Univer copies it in chunks from 6 000 cells). */
function bigDoc(rows: number): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < rows; r++) {
        d[r] = {};
        for (let c = 0; c < 10; c++) d[r]![c] = { v: r * 10 + c, t: 2 };
    }
    b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows + 20, columnCount: 12, cellData: d } as never));
    b.order.push('s1');
    return b;
}

function cellsIn(book: Book, sheet: string): number {
    let n = 0;
    for (const row of book.sheets.get(sheet)?.cells.values() ?? []) n += row.size;
    return n;
}

const lazy = (s: Side) => s.h.univer.__getInjector().get(SheetLazyExecuteScheduleService);
async function idle(s: Side): Promise<boolean> {
    for (let i = 0; i < 4000; i++) {
        if (!lazy(s).hasPendingTasks()) return true;
        await new Promise<void>((r) => setTimeout(r, 0));
    }
    return false;
}

async function copyBig(A: Side): Promise<{ ops: Op[]; copy: string }> {
    expect(await A.h.commands.executeCommand(CopySheetCommand.id, { unitId: A.h.unitId, subUnitId: 's1' })).toBe(true);
    const ops = A.ed.flush();
    const ins = ops.find((o) => o.t === 'sheet.insert') as (Op & { sheet: string }) | undefined;
    expect(ins, 'the copy is handed out').toBeDefined();
    return { ops, copy: ins!.sheet };
}

describe('R19A-B3: B\'s t01 G1, the engine\'s blank in the second row or column of a write [REQ-AD198, B\'s o06, o07]', () => {
    function data() {
        return {
            id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {},
            sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: '=SEQUENCE(3,3)' } }, 4: { 4: { v: 9, t: 2 } } } } },
        };
    }
    for (const [r, c] of [[1, 1], [0, 1], [1, 0]] as Array<[number, number]>) {
        it(`the engine's blank at row ${r}, column ${c} of a style written over A1:B2: no empty text handed out`, () => {
            const h = headlessFromData(data() as never, { formula: false });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'any' });
            open.push(ed);
            const matrix = worksheetOf(h, 's1')!.getCellMatrix();
            if (!matrix.getValue(r, c)) matrix.setValue(r, c, { custom: { k: 1 } });
            const cell = matrix.getValue(r, c) as Record<string, unknown>;
            cell.custom = { k: 1 };
            // the engine's step one (ASM-AD21), by hand
            cell.v = '';
            const style = { s: { bl: 1 } };
            h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }, value: { 0: { 0: style, 1: style }, 1: { 0: style, 1: style } } });
            const ops = ed.flush();
            expect(JSON.stringify(ops), 'an empty text nobody typed').not.toContain('"v":""');
            expect(digestBook(readBook(h))).toBe(digestBook(ed.model));
        });
    }
});

describe('R19A-B3: B\'s t01 G2, a chunk Univer did not take at its announcement is left to the replay [REQ-AD187, REQ-AD195, B\'s o04]', () => {
    it('a host turns the announcement\'s own execution down: every cell of the copy arrives, on both clients', async () => {
        const chunks = new WeakSet<object>();
        let turnedDown = 0;
        const A = joiner(bigDoc(700), 'A', false, (h) => {
            h.commands.beforeCommandExecuted((info, options) => {
                const p = info.params as { cellValue?: object; __splitChunk__?: unknown } | undefined;
                if (info.id !== SetRangeValuesMutation.id || !p?.cellValue) return;
                if (options?.syncOnly && p.__splitChunk__) chunks.add(p.cellValue);
                else if (chunks.has(p.cellValue) && !p.__splitChunk__) {
                    turnedDown++;
                    throw new CustomCommandExecutionError('the host turns the announcement\'s own execution down');
                }
            });
        });
        const B = joiner(bigDoc(700), 'B', false);
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        expect(await idle(A)).toBe(true);
        await rest(A, B);
        pass(A, B);
        await rest(A, B);
        const src = cellsIn(A.ed.model, 's1');
        expect(turnedDown, 'the host turned the announcement down').toBeGreaterThan(0);
        expect(await compareSides([A, B], 4)).toEqual([]);
        expect([cellsIn(A.ed.model, copy), cellsIn(B.ed.model, copy)], 'every cell of the source is in the copy').toEqual([src, src]);
    }, 120_000);
});

describe('R19A-B3: B\'s t02, a span that starts at a sheet named like a number with leading zeros [REQ-AD182, B\'s o13]', () => {
    // [formula, the sheets the workbook holds, whether the rule holds it back from the engine]
    const cases: Array<[string, string[], boolean]> = [
        ['=SUM(01:Tab2!A:B)', ['Tab1', 'Tab2', '01'], false],
        ['=SUM(01:Tab2!A1:B3)', ['Tab1', 'Tab2', '01'], false],
        ['=SUM(001:Tab2!A:B)', ['Tab1', 'Tab2', '001'], false],
        ['=SUM(1:Tab2!A:B)', ['Tab1', 'Tab2', '1'], false],
        ['=SUM(x1:Tab2!A:B)', ['Tab1', 'Tab2', 'x1'], false],
        // `01` is no sheet of a workbook that holds `1`, and the other way round: held back, as for any name the workbook lacks
        ['=SUM(01:Tab2!A:B)', ['Tab1', 'Tab2', '1'], true],
        ['=SUM(1:Tab2!A:B)', ['Tab1', 'Tab2', '01'], true],
    ];
    for (const [f, names, held] of cases) {
        it(`${f} on sheets ${names.join(', ')}: ${held ? 'held back' : 'let through'}`, () => {
            expect(killing(f, heldSheets(names))).toBe(held);
        });
    }
});

describe('QA2: the undo and the redo of a large copy after its idle replay was made a write of nothing [REQ-AD195, REQ-AD187, ASM-AD138]', () => {
    it('the copy undone on both clients; Univer keeps no redo of a split copy (ASM-AD138): the redo does nothing, nothing diverges', async () => {
        const A = joiner(bigDoc(700), 'A', false);
        const B = joiner(bigDoc(700), 'B', false);
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        expect(await idle(A)).toBe(true);
        pass(A, B);
        await rest(A, B);
        const src = cellsIn(A.ed.model, 's1');
        expect([cellsIn(A.ed.model, copy), cellsIn(B.ed.model, copy)]).toEqual([src, src]);
        expect(await A.h.commands.executeCommand(UndoCommand.id)).toBe(true);
        pass(A, B);
        await rest(A, B);
        expect([A.ed.model.sheets.has(copy), B.ed.model.sheets.has(copy)], 'the copy undone').toEqual([false, false]);
        // Univer pushes a split copy's undo item with no redo mutations (sheets 1.6.3 12016-12021): no redo item
        expect(await A.h.commands.executeCommand(RedoCommand.id)).toBe(false);
        expect(await idle(A)).toBe(true);
        expect(pass(A, B)).toEqual([]);
        await rest(A, B);
        expect([A.ed.model.sheets.has(copy), sheetOf(A.h, copy) === undefined || sheetOf(A.h, copy) === null]).toEqual([false, true]);
        expect(await compareSides([A, B], 4)).toEqual([]);
    }, 120_000);
    it('control: a small copy (not split) is redone whole, on both clients', async () => {
        const A = joiner(bigDoc(10), 'A', false);
        const B = joiner(bigDoc(10), 'B', false);
        await rest(A, B);
        const { ops, copy } = await copyBig(A);
        B.ed.apply(ops);
        expect(await A.h.commands.executeCommand(UndoCommand.id)).toBe(true);
        pass(A, B);
        expect(await A.h.commands.executeCommand(RedoCommand.id)).toBe(true);
        pass(A, B);
        await rest(A, B);
        expect([cellsIn(A.ed.model, copy), cellsIn(B.ed.model, copy)]).toEqual([100, 100]);
        expect(await compareSides([A, B], 4)).toEqual([]);
    }, 120_000);
});

describe('QB1 (LIM-AD68, REQ-AD61, ASM-AD146, B\'s spans2 seed 197004): a count set below cells that hold something', () => {
    function book(f: string): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        ['Mar', 'Tab2', 'Feb'].forEach((name, i) => {
            const d: Record<number, Record<number, unknown>> = {};
            for (let r = 0; r < 8; r++) d[r] = { 0: { v: (r + 1) * (i + 1), t: 2 }, 4: { v: r + 1, t: 2 } };
            if (name === 'Tab2') d[5]![5] = { f };
            b.sheets.set(`s${i}`, extractSheet({ name, rowCount: 10, columnCount: 6, cellData: d } as never));
            b.order.push(`s${i}`);
        });
        return b;
    }
    const COUNTS: Array<[string, string, Record<string, unknown>]> = [
        ['Feb\'s row count set to 4', 'sheet.command.set-worksheet-row-count', { subUnitId: 's2', rowCount: 4 }],
        ['Feb\'s column count set to 3', 'sheet.command.set-worksheet-column-count', { subUnitId: 's2', columnCount: 3 }],
    ];
    async function atRest(A: Side): Promise<string[]> {
        // the property's `atRest`: against a fresh Univer of what the author's Univer holds
        const { h: fresh } = await stableFresh(readBook(A.h));
        open.push(fresh);
        return shownDiff(shownState(fresh), shownState(A.h), 3);
    }
    for (const f of ['=SUM(Feb:Mar!A1:A8)+SUM(Feb!E1:E8)', '=SUM(Feb!A1:A8)', '=COUNT(Feb!A1:F10)']) {
        for (const [what, id, params] of COUNTS) {
            it(`${f}: ${what}, the session's flush a microtask after the report: the author at rest shows what a fresh Univer of what it holds shows`, async () => {
                const A = joiner(book(f), 'A');
                const B = joiner(book(f), 'B');
                await rest(A, B);
                // the session's default schedule (07: `queueMicrotask`): the flush drops the cells beyond the count (REQ-AD61)
                // before the engine's calculation starts
                const off = A.ed.onDirty(() => queueMicrotask(() => pass(A, B)));
                expect(await A.h.commands.executeCommand(id, { unitId: A.h.unitId, ...params })).toBe(true);
                await rest(A, B);
                expect(await atRest(A)).toEqual([]);
                expect(await compareSides([A, B], 3)).toEqual([]);
                off();
            }, 60_000);
            // the formula reads a cell the count leaves out (all but `=SUM(Feb!A1:A8)` with the columns, which reads column A)
            const reads = !(f === '=SUM(Feb!A1:A8)' && what.includes('column'));
            it(`${f}: ${what}, the flush held past the rest: until it the author counts the cells Univer keeps beyond the count${reads ? '' : ' (none read here)'}; after it every side agrees`, async () => {
                const A = joiner(book(f), 'A');
                const B = joiner(book(f), 'B');
                await rest(A, B);
                expect(await A.h.commands.executeCommand(id, { unitId: A.h.unitId, ...params })).toBe(true);
                await rest(A);
                // LIM-AD68: Univer keeps the cells beyond the count and its engine reads them (ASM-AD146), as in Univer alone
                expect((await atRest(A)).length > 0, 'the author counts the cells beyond the count before its flush').toBe(reads);
                pass(A, B);
                await rest(A, B);
                expect(await atRest(A)).toEqual([]);
                expect(await compareSides([A, B], 3)).toEqual([]);
            }, 60_000);
        }
    }
    it('REQ-AD61: the count set smaller and undone before the flush: the cells come back, nothing is handed out, the formula as before', async () => {
        const f = '=SUM(Feb:Mar!A1:A8)+SUM(Feb!E1:E8)';
        const A = joiner(book(f), 'A');
        const B = joiner(book(f), 'B');
        await rest(A, B);
        expect(await A.h.commands.executeCommand('sheet.command.set-worksheet-row-count', { unitId: A.h.unitId, subUnitId: 's2', rowCount: 4 })).toBe(true);
        await rest(A);
        expect(await A.h.commands.executeCommand(UndoCommand.id)).toBe(true);
        await rest(A);
        expect(pass(A, B)).toEqual([]);
        await rest(A, B);
        expect(await atRest(A)).toEqual([]);
        expect(await compareSides([A, B], 3)).toEqual([]);
    }, 60_000);
});

describe('QA3 (A\'s QA3, ASM-AD147, ASM-AD21): a sort run while the engine calculates, between its computation and its results', () => {
    function book(cells: Record<number, Record<number, unknown>>): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        b.sheets.set('s1', extractSheet({ name: 'S1', rowCount: 12, columnCount: 6, cellData: cells } as never));
        b.order.push('s1');
        return b;
    }
    const SHAPES: Array<[string, Record<number, Record<number, unknown>>]> = [
        ['scalar formulas in the range', { 0: { 0: { v: 3, t: 2 }, 1: { f: '=A1*10' } }, 1: { 0: { v: 1, t: 2 }, 1: { f: '=A2*10' } }, 2: { 0: { v: 2, t: 2 }, 1: { f: '=SUM(A1:A3)' } }, 7: { 0: { f: '=SUM(B1:B3)' } } }],
        ['an array spilling beside the range', { 0: { 0: { v: 3, t: 2 } }, 1: { 0: { v: 1, t: 2 } }, 2: { 0: { v: 2, t: 2 } }, 4: { 3: { f: '=SEQUENCE(3)' } } }],
        ['a blocked array whose way is in the range', { 0: { 0: { v: 3, t: 2 }, 1: { custom: { k: 1 } }, 2: { f: '=SEQUENCE(2,2)' } }, 1: { 0: { v: 1, t: 2 }, 1: { v: 9, t: 2 } }, 2: { 0: { v: 2, t: 2 } }, 5: { 0: { f: '=COUNTA(B1:B3)' } } }],
    ];
    for (const [what, cells] of SHAPES) {
        for (const quiet of [false, true]) {
            it(`${what}${quiet ? ', no run of the stable result before the comparison' : ''}: the sort's reorder is followed (the formula plugin's dirty ranges), every side agrees`, async () => {
                const make = (name: string): Side => {
                    const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
                    open.push(h);
                    const ed = new UniverEditor(h, { undo: 'any', ...(quiet ? { rest: 5000 } : {}) });
                    open.push(ed);
                    ed.load(cloneBook(book(cells)));
                    return { h, ed, name };
                };
                const A = make('A');
                const B = make('B');
                await rest(A, B);
                // the sort in the window: just before the engine's results (its array state's mutation, ASM-AD49)
                let armed = true;
                let sorted: Promise<boolean> | undefined;
                A.h.commands.beforeCommandExecuted((info, options) => {
                    if (!armed || info.id !== SET_ARRAYS || !options?.fromFormula) return;
                    armed = false;
                    queueMicrotask(() => {
                        sorted = A.h.commands.executeCommand(ReorderRangeCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 2, startColumn: 0, endColumn: 2 }, order: { 0: 1, 1: 2, 2: 0 } });
                    });
                });
                calculateAll(A.h);
                const turns = async () => {
                    // the engine's next calculations, not the run (`rest` 5 s)
                    for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 10));
                };
                if (quiet) await turns();
                else await rest(A);
                expect(armed, 'the window was met').toBe(false);
                expect(await sorted).toBe(true);
                pass(A, B);
                if (quiet) await turns();
                else await rest(A, B);
                expect(await compareSides([A, B], 4)).toEqual([]);
            }, 60_000);
        }
    }
});

describe('LIM-228 (B\'s QB3): what an array-result formula over whole columns costs through the editor, in calculations', () => {
    // B's book (`p36`, `d06`): 17 rows x 8 columns of values, the formula at J1; the sheet's rows (1 000 here, 262 144 in the
    // measurement of 10 LIM-228)
    function book(f: string): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 17; r++) for (let c = 0; c < 8; c++) (d[r] ??= {})[c] = { v: r + c + 1, t: 2 };
        d[0]![9] = { f };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 1000, columnCount: 10, cellData: d } as never));
        b.order.push('s1');
        return b;
    }
    for (const [f, edit] of [['=MUNIT(A:B)', 2], ['=TRANSPOSE(A:B)', 2], ['=SUM(A:B)', 0]] as Array<[string, number]>) {
        it(`${f}: the load to rest three forced full calculations (REQ-AD196), an edit of a cell it reads ${edit} (REQ-AD122 item 2)`, async () => {
            const forced = { n: 0 };
            const A = joiner(book(f), 'A', true, (h) => {
                h.commands.onCommandExecuted((i) => {
                    if (i.id === 'formula.mutation.set-formula-calculation-start' && (i.params as { forceCalculation?: unknown } | undefined)?.forceCalculation) forced.n++;
                });
            });
            const off = A.ed.onDirty(() => {});
            await rest(A);
            expect(forced.n, 'the load').toBe(3);
            A.ed.flush();
            forced.n = 0;
            await A.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { 0: { 0: { v: 7 } } } });
            A.ed.flush();
            await rest(A);
            expect(forced.n, 'the edit').toBe(edit);
            expect(await compareSides([A], 3)).toEqual([]);
            off();
        }, 60_000);
    }
});
