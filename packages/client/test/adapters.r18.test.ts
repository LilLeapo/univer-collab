/**
 * The adapters' eighteenth review (the record docs/reviews/2026-12-15-r18-triage-adapters.md): the regression tests of
 * reviewer A's and reviewer B's findings on capture, apply and the editor, each written so that it fails on the code as
 * reviewed (the record quotes the failing line of each, run with `UC_ORIG=client`).
 *
 *  - R18A-B1 (REQ-AD192, ASM-AD142, REQ-AD102): after the author's own structure command (rows or columns inserted,
 *    removed or moved by Univer's commands, which the formula plugin follows), the author shows what the other client
 *    and a fresh Univer of the model show: three-dimensional references over the sheet (B's r18b1, p10, p35), and the
 *    readers of the rows and columns a move shifts without naming them (the fix's x01: `INDEX(Feb!2:2,2)`,
 *    `INDIRECT("Feb!B2")`, `SUM(Feb!B:B)` after column C moved to A);
 *  - R18A-B2 (REQ-AD193, REQ-AD183): the area rule's verdicts are judged once for the operations of an entry, not after
 *    each: 2 000 sheet moves against 4 000 three-dimensional formulas (B's p12), counted and in thread CPU; a verdict an
 *    entry changes is still judged (a sheet moved into a span over the bound);
 *  - R18A-A1 (REQ-AD195, REQ-AD187, ASM-AD143, ASM-AD29): Univer's idle replay of a large copy's chunk is made a write of
 *    nothing and leaves nothing on Univer's command stack (A's c01);
 *  - R18A-B3: B's p18 (B-C2), p21 (B-C4), p24 (B-P3), p27 (B-P9) as project tests;
 *  - R18A-B4 (REQ-AD196, REQ-AD122, REQ-AD85): a load starts three full calculations, not four, and every client still
 *    shows what a fresh Univer shows;
 *  - QB1 (REQ-AD198, REQ-AD80, ASM-AD47): the engine's blank under a local write that carries no value is taken back
 *    before Univer executes it, so it gets no type and is not handed out as the user's empty text.
 *
 * The rule of the engine's shapes (R18A-A2, A4, the kept-rule survivors of R18A-B3) is in `adapters.r18b.test.ts`.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { ICommandService, UniverInstanceType } from '@univerjs/core';
import {
    CopySheetCommand, InsertColCommand, InsertRowByRangeCommand, InsertRowCommand, MoveColsCommand, MoveRowsCommand, RemoveColCommand, RemoveRowByRangeCommand,
    RemoveRowCommand, RemoveSheetCommand, SetRangeValuesCommand, SetRangeValuesMutation, SetWorksheetOrderCommand, SheetLazyExecuteScheduleService,
} from '@univerjs/sheets';
import { applyOp, cloneBook, digestBook, emptyBook, extractSheet, sheetToRaw } from '@univer-collab/ot';
import { engineSettled, headless, headlessFromData } from '../../testkit/src/headless';
import { shownDiff, shownState } from '../../testkit/src/shown';
import { stableFresh } from '../../testkit/src/stable-oracle';
import { applyAllToUniver, readBook, UniverEditor, worksheetOf } from '../src/index';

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

function threadCpu(): number {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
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

/** Jan, Feb, Mar, Total (s0 to s3), 12 x 6 each, values in A1:C`rows` of each, `f` on the sheet `host` at E9 (Total: R18A-B1's r18b1). */
function months(f: string, host = 3, rows = 3): Book {
    const b = emptyBook();
    b.props.name = 'Book';
    ['Jan', 'Feb', 'Mar', 'Total'].forEach((name, i) => {
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < rows; r++) for (let c = 0; c < 3; c++) (d[r] ??= {})[c] = { v: (r * 3 + c + 1) * (i + 1), t: 2 };
        if (i === host) (d[8] ??= {})[4] = { f };
        b.sheets.set(`s${i}`, extractSheet({ name, rowCount: 12, columnCount: 6, cellData: d } as never));
        b.order.push(`s${i}`);
    });
    return b;
}

const ROW = (r: number) => ({ startRow: r, endRow: r, startColumn: 0, endColumn: 5, rangeType: 1 });
const COL = (c: number) => ({ startRow: 0, endRow: 11, startColumn: c, endColumn: c, rangeType: 2 });
type Command = [string, string, Record<string, unknown>];
const ON_FEB: Record<string, Command> = {
    insertRow1: ['a row inserted above row 1 of Feb', InsertRowCommand.id, { subUnitId: 's1', range: ROW(0), direction: 0, cellValue: {} }],
    removeRow1: ['row 1 of Feb removed', RemoveRowCommand.id, { subUnitId: 's1', range: ROW(0) }],
    insertColB: ['a column inserted before column B of Feb', InsertColCommand.id, { subUnitId: 's1', range: COL(1), direction: 1, cellValue: {} }],
    removeColA: ['column A of Feb removed', RemoveColCommand.id, { subUnitId: 's1', range: COL(0) }],
    moveRow3: ['row 3 of Feb moved above row 1', MoveRowsCommand.id, { subUnitId: 's1', range: ROW(2), fromRange: ROW(2), toRange: ROW(0) }],
    moveColC: ['column C of Feb moved before column A', MoveColsCommand.id, { subUnitId: 's1', range: COL(2), fromRange: COL(2), toRange: COL(0) }],
    insertRow2: ['InsertRowCommand above row 2 of Feb', InsertRowCommand.id, { subUnitId: 's1', range: ROW(1), direction: 0, cellValue: {} }],
    insertRow2ByRange: ['InsertRowByRangeCommand above row 2 of Feb', InsertRowByRangeCommand.id, { subUnitId: 's1', direction: 0, range: { startRow: 1, endRow: 1, startColumn: 0, endColumn: 5 } }],
    removeRow2ByRange: ['RemoveRowByRangeCommand, row 2 of Feb', RemoveRowByRangeCommand.id, { subUnitId: 's1', range: { startRow: 1, endRow: 1, startColumn: 0, endColumn: 5 } }],
};

/** The author executes `cmd`, the other client applies what the author hands out; both at rest, against a fresh Univer. */
async function authorAndOther(book: Book, [, id, params]: Command): Promise<{ diffs: string[]; ok: boolean }> {
    const A = joiner(book, 'A');
    const B = joiner(book, 'B');
    await rest(A, B);
    const ok = (await A.h.commands.executeCommand(id, { unitId: A.h.unitId, ...params })) === true;
    pass(A, B);
    await rest(A, B);
    return { diffs: await compareSides([A, B], 3), ok };
}

describe('R18A-B1: the author\'s own structure command on a sheet a formula reads without being rewritten [REQ-AD192, ASM-AD142, REQ-AD102]', () => {
    // B's r18b1 and p10 (three-dimensional references over Feb), with whole columns, reversed and partial spans
    const SPANS = ['=SUM(Jan:Mar!B2)', '=SUM(Jan:Mar!A1:B2)', '=COUNT(Jan:Mar!A1:C3)', '=SUM(Mar:Jan!B2)', '=SUM(Feb:Mar!B2)', '=SUM(Jan:Feb!B2)', '=SUM(Jan:Mar!B:B)', '=COUNTA(Jan:Mar!A1:C3)', '=SUM(Jan:Mar!B2)+1'];
    for (const f of SPANS) {
        for (const key of ['insertRow1', 'removeRow1', 'insertColB', 'removeColA', 'moveRow3', 'moveColC'] as const) {
            it(`${f}: ${ON_FEB[key]![0]}`, async () => {
                const { diffs, ok } = await authorAndOther(months(f), ON_FEB[key]!);
                expect(ok, 'the command ran').toBe(true);
                expect(diffs, 'author, other client and a fresh Univer of the model show the same').toEqual([]);
            }, 60_000);
        }
    }
    // B's p35: the formula in the first, a middle and the last sheet of the span
    for (const host of [0, 1, 2]) {
        for (const key of ['insertRow2', 'insertRow2ByRange', 'removeRow2ByRange'] as const) {
            it(`=SUM(Jan:Mar!A1:A3) on sheet ${host} of the span: ${ON_FEB[key]![0]}`, async () => {
                const { diffs, ok } = await authorAndOther(months('=SUM(Jan:Mar!A1:A3)', host, 4), ON_FEB[key]!);
                expect(ok).toBe(true);
                expect(diffs).toEqual([]);
            }, 60_000);
        }
    }
    // the fix's x01: what a move shifts that no reference names (the formula plugin tells the engine of the rows or columns
    // moved and of their target only, ASM-AD142), on another sheet and on the sheet itself
    const SHIFTED: Array<[string, number, 'moveRow3' | 'moveColC']> = [
        ['=INDEX(Feb!2:2,2)', 3, 'moveRow3'], ['=MATCH(10,Feb!2:2,0)', 3, 'moveRow3'], ['=INDIRECT("Feb!B2")', 3, 'moveRow3'], ['=INDIRECT("Feb!R2C2",FALSE)', 3, 'moveRow3'],
        ['=MATCH(10,Feb!A2:F2,0)', 3, 'moveRow3'], ['=INDEX(2:2,2)', 1, 'moveRow3'],
        ['=INDEX(Feb!B:B,2)', 3, 'moveColC'], ['=SUM(Feb!B:B)', 3, 'moveColC'], ['=XMATCH(10,Feb!B:B)', 3, 'moveColC'], ['=FILTER(Feb!B:B,Feb!B:B=10)', 3, 'moveColC'],
        ['=SUMPRODUCT(Feb!B1:B12*ROW(Feb!B1:B12))', 3, 'moveColC'], ['=SUM(INDIRECT("Feb!B:B"))', 3, 'moveColC'], ['=MATCH(10,B:B,0)', 1, 'moveColC'], ['=INDEX(B:B,2)', 1, 'moveColC'],
    ];
    for (const [f, host, key] of SHIFTED) {
        it(`${f} on ${host === 3 ? 'Total' : 'Feb'}: ${ON_FEB[key]![0]}`, async () => {
            const { diffs, ok } = await authorAndOther(months(f, host), ON_FEB[key]!);
            expect(ok).toBe(true);
            expect(diffs).toEqual([]);
        }, 60_000);
    }
    it('control (B\'s r18b1): the value of before did not stay to the next edit of another cell, it was never there', async () => {
        const A = joiner(months('=SUM(Jan:Mar!B2)'), 'A');
        const B = joiner(months('=SUM(Jan:Mar!B2)'), 'B');
        await rest(A, B);
        const before = shown(A.h, 's3', 8, 4);
        await A.h.commands.executeCommand(InsertRowCommand.id, { unitId: A.h.unitId, ...ON_FEB.insertRow1![2] });
        pass(A, B);
        await rest(A, B);
        // Jan!B2 5, Mar!B2 15, and Feb!B2 now what was Feb!B1 (4): 24; the author kept 30 (B's r18b1)
        expect([before, shown(A.h, 's3', 8, 4), shown(B.h, 's3', 8, 4)]).toEqual([30, 24, 24]);
    }, 60_000);
});

describe('R18A-B2: the verdicts of the area rule judged once for an entry of remote operations [REQ-AD193, REQ-AD183, LIM-AD62]', () => {
    /** Tab1 to Tab3 (values), Tab4 with `n` formulas `=SUM(Tab1:Tab3!A1)+k` (B's p12, shape span). */
    function spanned(n: number): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        for (let i = 1; i <= 4; i++) {
            const d: Record<number, Record<number, unknown>> = {};
            for (let r = 0; r < 6; r++) for (let c = 0; c < 3; c++) (d[r] ??= {})[c] = { v: r + c + i, t: 2 };
            if (i === 4) for (let k = 0; k < n; k++) (d[10 + k] ??= {})[0] = { f: `=SUM(Tab1:Tab3!A1)+${k}` };
            b.sheets.set(`s${i}`, extractSheet({ name: `Tab${i}`, rowCount: i === 4 ? 20 + n : 40, columnCount: 6, cellData: d } as never));
            b.order.push(`s${i}`);
        }
        return b;
    }
    it('2 000 sheet moves in one entry against 4 000 three-dimensional formulas: judged once, in well under 2 s of thread CPU (it was about 20 s)', async () => {
        const B = joiner(spanned(4000), 'B');
        await rest(B);
        const judged = (B.ed.capture as unknown as { judged: { changed(h: unknown): boolean } }).judged;
        const changed = judged.changed.bind(judged);
        let calls = 0;
        judged.changed = (h) => {
            calls++;
            return changed(h);
        };
        const ops: Op[] = [];
        for (let i = 0; i < 2000; i++) ops.push({ t: 'sheet.move', sheet: 's2', to: i % 2 ? 0 : 3 } as Op);
        const c0 = threadCpu();
        B.ed.apply(ops);
        const spent = threadCpu() - c0;
        expect(await rest(B)).toBe(true);
        expect(calls, 'Judged.changed asked once for the entry (it was asked after each move)').toBe(1);
        expect(spent, `thread CPU of the apply, ${Math.round(spent)} ms`).toBeLessThan(2000);
    }, 120_000);

    /** Tab1 and Tab3 short, Tab4 of a million rows outside the span `Tab1:Tab3` until a move puts it inside. */
    function bound(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        for (let i = 1; i <= 4; i++) {
            const d: Record<number, Record<number, unknown>> = {};
            for (let r = 0; r < 4; r++) for (let c = 0; c < 5; c++) (d[r] ??= {})[c] = { v: r + c + i, t: 2 };
            if (i === 1) d[6] = { 6: { f: '=SUM(Tab1:Tab3!A:E)' } };
            b.sheets.set(`s${i}`, extractSheet({ name: `Tab${i}`, rowCount: i === 4 ? 1048576 : 20, columnCount: 8, cellData: d } as never));
            b.order.push(`s${i}`);
        }
        return b;
    }
    it('a sheet moved into the span takes the formula over the bound: held on the author, on the other client and on a fresh Univer', async () => {
        const A = joiner(bound(), 'A');
        const B = joiner(bound(), 'B');
        await rest(A, B);
        const before = shown(B.h, 's1', 6, 6);
        expect(await A.h.commands.executeCommand(SetWorksheetOrderCommand.id, { unitId: A.h.unitId, subUnitId: 's4', order: 1 })).toBe(true);
        pass(A, B);
        await rest(A, B);
        expect(before, 'computed while Tab4 was outside').toEqual(expect.any(Number));
        expect(await compareSides([A, B], 3)).toEqual([]);
        expect(shown(B.h, 's1', 6, 6), 'held: over the bound with Tab4 inside (5 columns of 1 048 576 rows)').toBe(null);
    }, 120_000);
    it('moved in and out again in one entry: the verdicts are as before, and every client shows what a fresh Univer shows', async () => {
        const A = joiner(bound(), 'A');
        const B = joiner(bound(), 'B');
        await rest(A, B);
        const before = shown(B.h, 's1', 6, 6);
        expect(await A.h.commands.executeCommand(SetWorksheetOrderCommand.id, { unitId: A.h.unitId, subUnitId: 's4', order: 1 })).toBe(true);
        expect(await A.h.commands.executeCommand(SetWorksheetOrderCommand.id, { unitId: A.h.unitId, subUnitId: 's4', order: 3 })).toBe(true);
        pass(A, B);
        await rest(A, B);
        expect(await compareSides([A, B], 3)).toEqual([]);
        expect(shown(B.h, 's1', 6, 6)).toBe(before);
    }, 120_000);
    it('the other operations of an entry: renames judge nothing; sheet insertions and removals cost what Univer costs, linear in the formulas (LIM-227, LIM-AD67)', async () => {
        const B = joiner(spanned(2000), 'B');
        await rest(B);
        const judged = (B.ed.capture as unknown as { judged: { changed(h: unknown): boolean } }).judged;
        const changed = judged.changed.bind(judged);
        let calls = 0;
        judged.changed = (h) => {
            calls++;
            return changed(h);
        };
        const renames: Op[] = [];
        for (let i = 0; i < 200; i++) renames.push({ t: 'sheet.set', sheet: 's2', props: { name: i % 2 ? 'Tab2' : `Mid${i}` } } as Op);
        B.ed.apply(renames);
        expect(calls, 'a rename takes the full calculation, not the verdicts').toBe(0);
        const sheets: Op[] = [];
        for (let i = 0; i < 200; i++) {
            sheets.push(i % 2
                ? ({ t: 'sheet.remove', sheet: `x${i - 1}`, index: 1 } as Op)
                : ({ t: 'sheet.insert', sheet: `x${i}`, index: 1, raw: sheetToRaw(extractSheet({ name: `X${i}`, rowCount: 5, columnCount: 3 } as never), `x${i}`) } as Op));
        }
        const c0 = threadCpu();
        B.ed.apply(sheets);
        const spent = threadCpu() - c0;
        expect(await rest(B)).toBe(true);
        // measured 0.5 µs per operation and formula (2 000 operations, 4 000 formulas: 4.35 s; a bare Univer 3.64 s): 200 x 2 000 is about 0.2 s
        expect(spent, `thread CPU of 200 sheet insertions and removals against 2 000 formulas, ${Math.round(spent)} ms`).toBeLessThan(3000);
        const C = joiner(cloneBook(B.ed.model), 'C');
        await rest(B, C);
        expect(await compareSides([B, C], 3)).toEqual([]);
    }, 120_000);
});

describe('R18A-A1: Univer\'s idle replay of a large copy\'s chunk leaves nothing behind [REQ-AD195, REQ-AD187, ASM-AD143, ASM-AD29]', () => {
    /** Tab1, `rows` x 20 cells of text (A's c01): 60 000 cells for 3 000 rows, which Univer copies in 20 chunks. */
    function big(rows: number): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < rows; r++) {
            d[r] = {};
            for (let c = 0; c < 20; c++) d[r]![c] = { v: `r${r}c${c}-some-text`, t: 1 };
        }
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: rows + 10, columnCount: 22, cellData: d } as never));
        b.order.push('s1');
        return b;
    }
    const lazy = (s: Side) => s.h.univer.__getInjector().get(SheetLazyExecuteScheduleService);
    const stackOf = (s: Side) => (s.h.univer.__getInjector().get(ICommandService) as unknown as { _commandExecutionStack: unknown[] })._commandExecutionStack;
    async function idle(s: Side): Promise<boolean> {
        for (let i = 0; i < 4000; i++) {
            if (!lazy(s).hasPendingTasks()) return true;
            await new Promise<void>((r) => setTimeout(r, 0));
        }
        return false;
    }
    function chunks(s: Side): object[] {
        const seen: object[] = [];
        s.h.commands.onMutationExecutedForCollab((info, options) => {
            const p = info.params as { __splitChunk__?: unknown; cellValue?: object } | undefined;
            if (options?.syncOnly && p?.__splitChunk__ === true && p.cellValue) seen.push(p.cellValue);
        });
        return seen;
    }
    it('three copies of 60 000 cells, each removed again: Univer\'s command stack holds nothing, every chunk\'s matrix is empty (A\'s c01)', async () => {
        const A = joiner(big(3000), 'A', false);
        await rest(A);
        const seen = chunks(A);
        for (let i = 0; i < 3; i++) {
            expect(await A.h.commands.executeCommand(CopySheetCommand.id, { unitId: A.h.unitId, subUnitId: 's1' })).toBe(true);
            const out = A.ed.flush();
            const copy = (out.find((o) => o.t === 'sheet.insert') as { sheet: string } | undefined)?.sheet;
            expect(copy).toBeDefined();
            expect(await idle(A)).toBe(true);
            // the copy whole in Univer and in the model, its late chunks included
            expect(sheetOf(A.h, copy!)?.getCell(2999, 19)?.v).toBe('r2999c19-some-text');
            expect(await A.h.commands.executeCommand(RemoveSheetCommand.id, { unitId: A.h.unitId, subUnitId: copy })).toBe(true);
            A.ed.flush();
            await rest(A);
        }
        expect(seen.length, 'chunks announced (19 late ones a copy)').toBe(57);
        expect({ stack: stackOf(A).length, notEmpty: seen.filter((m) => Object.keys(m).length > 0).length }).toEqual({ stack: 0, notEmpty: 0 });
    }, 120_000);
    it('B\'s p21 (B-C4): a host\'s plain write of a chunk\'s own matrix before the idle replay is executed and handed out', async () => {
        const A = joiner(big(700), 'A', false);
        const B = joiner(big(700), 'B', false);
        await rest(A, B);
        const seen = chunks(A);
        expect(await A.h.commands.executeCommand(CopySheetCommand.id, { unitId: A.h.unitId, subUnitId: 's1' })).toBe(true);
        const ops = pass(A, B);
        const copy = (ops.find((o) => o.t === 'sheet.insert') as { sheet: string }).sheet;
        expect(seen.length).toBeGreaterThan(0);
        const matrix = seen[0] as Record<string, Record<string, unknown>>;
        const r = Number(Object.keys(matrix)[0]);
        // another value on a cell of the chunk, then the host writes the chunk's matrix again, as an ordinary mutation
        A.h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: A.h.unitId, subUnitId: copy, range: { startRow: r, endRow: r, startColumn: 0, endColumn: 0 }, value: { v: 'other', t: 1 } });
        pass(A, B);
        expect(A.h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: A.h.unitId, subUnitId: copy, cellValue: matrix })).toBe(true);
        pass(A, B);
        expect(await idle(A)).toBe(true);
        await rest(A, B);
        pass(A, B);
        expect([shown(A.h, copy, r, 0), shown(B.h, copy, r, 0)]).toEqual([`r${r}c0-some-text`, `r${r}c0-some-text`]);
        expect(digestBook(A.ed.model)).toBe(digestBook(B.ed.model));
    }, 120_000);
    it('B\'s p18 (B-C2): a host\'s own `syncOnly` write that is no chunk is not executed by the adapters', async () => {
        const A = joiner(big(20), 'A', false);
        await rest(A);
        const before = shown(A.h, 's1', 3, 3);
        A.h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: A.h.unitId, subUnitId: 's1', cellValue: { 3: { 3: { v: 99999, t: 2 } } } }, { syncOnly: true });
        await rest(A);
        expect(shown(A.h, 's1', 3, 3)).toBe(before);
        expect(A.ed.flush()).toEqual([]);
    }, 60_000);
});

describe('R18A-B3: B\'s survivors of `applyAllToUniver` (p24, p27) [REQ-AD191, RW-A1]', () => {
    function two(): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        for (const [id, rows, cols] of [['s1', 10, 6], ['s2', 7, 9]] as const) {
            const d: Record<number, Record<number, unknown>> = {};
            for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) (d[r] ??= {})[c] = { v: r * 10 + c + (id === 's1' ? 0 : 1000), t: 2 };
            b.sheets.set(id, extractSheet({ name: id.toUpperCase(), rowCount: rows, columnCount: cols, cellData: d } as never));
            b.order.push(id);
        }
        return b;
    }
    const RUNS: Record<string, Op[]> = {
        'rows of two sheets, adjacent (B-P3: one run across the sheets)': [
            { t: 'rows.insert', sheet: 's1', at: 1, n: 2 }, { t: 'rows.insert', sheet: 's2', at: 1, n: 1 }, { t: 'rows.remove', sheet: 's1', at: 0, n: 1 }, { t: 'rows.remove', sheet: 's2', at: 0, n: 1 },
        ] as Op[],
        'columns of two sheets, adjacent': [
            { t: 'cols.insert', sheet: 's1', at: 1, n: 2 }, { t: 'cols.insert', sheet: 's2', at: 4, n: 1 }, { t: 'cols.remove', sheet: 's1', at: 0, n: 1 }, { t: 'cols.remove', sheet: 's2', at: 0, n: 2 },
        ] as Op[],
        'rows and columns of one sheet, adjacent': [
            { t: 'rows.insert', sheet: 's1', at: 1, n: 2 }, { t: 'cols.insert', sheet: 's1', at: 1, n: 1 }, { t: 'rows.remove', sheet: 's1', at: 3, n: 1 }, { t: 'cols.remove', sheet: 's1', at: 0, n: 1 },
        ] as Op[],
    };
    for (const [name, ops] of Object.entries(RUNS)) {
        it(`B's p24: ${name}: Univer ends as the model, the model as the operations one by one`, () => {
            const start = two();
            const h = headless(cloneBook(start), { unitId: 'wb', formula: false });
            open.push(h);
            const model = cloneBook(start);
            applyAllToUniver(h, model, ops);
            const ref = cloneBook(start);
            for (const op of ops) applyOp(ref, op);
            expect(digestBook(model)).toBe(digestBook(ref));
            expect(digestBook(readBook(h))).toBe(digestBook(model));
        });
    }
    it('B\'s p27 (B-P9): a run of insertions at one place, and at growing places, is one insert mutation', () => {
        for (const ops of [
            [3, 3, 3, 3, 3, 3].map((at) => ({ t: 'rows.insert', sheet: 's1', at, n: 1 })),
            [3, 4, 5, 6].map((at) => ({ t: 'rows.insert', sheet: 's1', at, n: 1 })),
            [{ t: 'rows.insert', sheet: 's1', at: 2, n: 1 }, { t: 'rows.remove', sheet: 's1', at: 2, n: 1 }, { t: 'rows.insert', sheet: 's1', at: 5, n: 1 }, { t: 'rows.remove', sheet: 's1', at: 5, n: 1 }, { t: 'rows.insert', sheet: 's1', at: 8, n: 1 }, { t: 'rows.insert', sheet: 's1', at: 8, n: 1 }],
        ] as Op[][]) {
            const start = two();
            const h = headless(cloneBook(start), { unitId: 'wb', formula: false });
            open.push(h);
            let inserts = 0;
            const sub = h.commands.onCommandExecuted((info) => {
                if (info.id === 'sheet.mutation.insert-row') inserts++;
            });
            const model = cloneBook(start);
            applyAllToUniver(h, model, ops);
            sub.dispose();
            const ref = cloneBook(start);
            for (const op of ops) applyOp(ref, op);
            expect(digestBook(readBook(h))).toBe(digestBook(ref));
            expect(inserts, JSON.stringify(ops)).toBe(1);
        }
    });
});

describe('R18A-B4: the full calculations of a load [REQ-AD196, REQ-AD122, REQ-AD85, REQ-AD93]', () => {
    /** Tab1 with values and `f`, Tab2 empty: the load removes the placeholder and inserts both (sheet names carried). */
    function book(f: string): Book {
        const b = emptyBook();
        b.props.name = 'Book';
        const d: Record<number, Record<number, unknown>> = {};
        for (let r = 0; r < 10; r++) for (let c = 0; c < 4; c++) (d[r] ??= {})[c] = { v: r + c + 1, t: 2 };
        (d[0] ??= {})[6] = { f };
        b.sheets.set('s1', extractSheet({ name: 'Tab1', rowCount: 20, columnCount: 8, cellData: d } as never));
        b.sheets.set('s2', extractSheet({ name: 'Tab2', rowCount: 20, columnCount: 8, cellData: {} } as never));
        b.order.push('s1', 's2');
        return b;
    }
    // a formula naming the sheet the load removed (`loading`, the placeholder's) and one naming no sheet: what a calculation
    // that carries sheet names computes otherwise than a fresh Univer (ASM-AD39), at rest as a fresh Univer computes them
    for (const f of ['=SUM(A1:B2)', '=SUM(loading!A1:B2)+1', '=SUM(Nope!A1)', '=SUM(INDIRECT("A"&"1:B2"))']) {
        it(`${f}: three full calculations at load (it was four: the follow-up of the load's own, which carried sheet names), the stable result at rest`, async () => {
            let starts = 0;
            const A = joiner(book(f), 'A', true, (h) => {
                h.commands.beforeCommandExecuted((i) => {
                    if (i.id === 'formula.mutation.set-formula-calculation-start' && (i.params as { forceCalculation?: boolean }).forceCalculation) starts++;
                });
            });
            expect(await rest(A)).toBe(true);
            expect(starts).toBe(3);
            const B = joiner(book(f), 'B');
            await rest(A, B);
            expect(await compareSides([A, B], 3)).toEqual([]);
        }, 60_000);
    }
});

describe('QB1: the engine\'s blank under a local write that carries no value [REQ-AD198, REQ-AD80, ASM-AD21, ASM-AD47]', () => {
    /**
     * B's chaos seed 1840595 ended with `{t: 1, v: ""}` on Univer in a plain cell of a blocked array's way that held custom
     * data only: the comparison ran between the engine's blank and its result (the fix's watch: the blank untyped on the
     * cell at the end, nothing handed out). Looking for a way such a blank is handed out found one: a local write between
     * the two that carries no value (a style, custom data) gave it a type (`mergeCellData`), and capture handed out
     * `{v: "", t: 1}` as the user's own empty text, an edit no one made. The engine's two steps are made by hand, as in
     * adapters.r3.test.ts "the formula engine's blank, seen before its result mutation".
     */
    function sheetData(b1: Record<string, unknown>) {
        return {
            id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'], styles: {},
            sheets: { s1: { id: 's1', name: 'S1', rowCount: 10, columnCount: 6, cellData: { 0: { 0: { f: '=SEQUENCE(2,2)' }, 1: b1 }, 1: { 1: { v: 9, t: 2 } } } } },
        };
    }
    function blankThenResult(h: Headless) {
        const cell = worksheetOf(h, 's1')!.getCellMatrix().getValue(0, 1) as Record<string, unknown>;
        cell.v = '';
        const write = { ...cell };
        return () => h.commands.syncExecuteCommand(SetRangeValuesMutation.id, { unitId: 'wb', subUnitId: 's1', cellValue: { 0: { 1: write } } }, { onlyLocal: true, applyFormulaCalculationResult: true });
    }
    for (const [what, b1, write, sent] of [
        ['a style on a cell with custom data', { custom: { k: 2 } }, { s: { bl: 1 } }, { s: { bl: 1 } }],
        ['custom data on a cell with custom data', { custom: { k: 2 } }, { custom: { k: 3 } }, { x: { k: 3 } }],
        ['a style on an empty cell', {}, { s: { bl: 1 } }, { s: { bl: 1 } }],
    ] as Array<[string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]>) {
        it(`${what}: the write is handed out without the blank, and Univer holds what the model holds`, async () => {
            const h = headlessFromData(sheetData(b1) as never, { formula: false });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'never' });
            open.push(ed);
            const result = blankThenResult(h);
            await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 1, endColumn: 1 }, value: { 0: { 1: write } } });
            const ops = ed.flush();
            result();
            ops.push(...ed.flush());
            expect(ops).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: sent } } }]);
            expect(digestBook(readBook(h))).toBe(digestBook(ed.model));
            expect((worksheetOf(h, 's1')!.getCellMatrix().getValue(0, 1) as { v?: unknown }).v).toBeUndefined();
        });
    }
    it('a value written there is the user\'s: an empty text written over the blank is sent typed', async () => {
        const h = headlessFromData(sheetData({ custom: { k: 2 } }) as never, { formula: false });
        open.push(h);
        const ed = new UniverEditor(h, { undo: 'never' });
        open.push(ed);
        const result = blankThenResult(h);
        await h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: { startRow: 0, endRow: 0, startColumn: 1, endColumn: 1 }, value: { 0: { 1: { v: '' } } } });
        const ops = ed.flush();
        result();
        ops.push(...ed.flush());
        expect(ops).toEqual([{ t: 'cells.set', sheet: 's1', cells: { 0: { 1: { c: { v: '', t: 1 } } } } }]);
        expect(digestBook(readBook(h))).toBe(digestBook(ed.model));
    });
});
