/**
 * Round 21 of the Univer adapters (docs/reviews/2026-12-16-r21-triage-adapters.md), the cost of REQ-AD211's reads, thread
 * CPU (never wall time), each size measured a few times and the least kept:
 *
 *  - R21A-B1 (REQ-AD216): `Unread.unread` looked every written cell up in every area of its sheet, W x F (B's f01: F = 50 000
 *    formulas, W = 5 000 cells, 27 times the cost at F = 1 000; f01b: 20 000 arrays, 9.7 s). Now only the areas that meet the
 *    box of the write are looked at, and past `MAX_WORK` comparisons the write counts as read: the check is linear in the
 *    write and the areas. At B's sizes the cost must not grow with F or K by more than 8 times (plus a little), and a write
 *    whose cells sit between the cells formulas read is answered at once (read);
 *  - R21A-B2 (REQ-AD215): `formulaReads` was quadratic in a formula's text (`called`'s names started at every letter of a
 *    run, the quoted sheet's name at every `'` of a run: B's f02, 64 000 characters 7.8 s). Now every expression starts a
 *    match only where a name or a quoted name can start, and a formula longer than `MAX_TEXT` (8 192) reads everything at
 *    once: the cost of eight times the text is at most about eight times (not 64 times) the cost.
 */
import type { Book } from '@univer-collab/ot';
import type { Headless } from '../../testkit/src/headless';
import { afterEach, describe, expect, it } from 'vitest';
import { SetRangeValuesCommand } from '@univerjs/sheets';
import { cloneBook, emptyBook, extractSheet } from '@univer-collab/ot';
import { engineSettled, headless } from '../../testkit/src/headless';
import { UniverEditor } from '../src/index';
import { formulaReads, Unread } from '../src/univer/reads';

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

const cpu = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};
const yieldNow = () => new Promise<void>((r) => setImmediate(r));
/** The least thread CPU of `times` runs of `fn`, a turn yielded between runs. */
async function least(times: number, fn: () => unknown): Promise<number> {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < times; i++) {
        await yieldNow();
        const t = cpu();
        fn();
        best = Math.min(best, cpu() - t);
    }
    return best;
}

/** A workbook of one sheet S0 (s0): `rows` rows, each cell of `cells(r)`; no formula engine (what is measured is the reading). */
function univerOf(rows: number, cells: (r: number) => Record<number, unknown> | undefined): Headless {
    const b = emptyBook();
    b.props.name = 'Big';
    const d: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < rows; r++) {
        const row = cells(r);
        if (row) d[r] = row;
    }
    b.sheets.set('s0', extractSheet({ name: 'S0', rowCount: rows + 10, columnCount: 30, cellData: d } as never));
    b.order.push('s0');
    const h = headless(b, { unitId: 'wb' });
    open.push(h);
    return h;
}
/** Values in column `col` on `rows` (a write of W cells). */
function column(col: number, rows: Iterable<number>): Record<number, Record<number, unknown>> {
    const value: Record<number, Record<number, unknown>> = {};
    for (const r of rows) value[r] = { [col]: { v: 100 + r, t: 2 } };
    return value;
}
const range = (n: number, step = 1) => Array.from({ length: n }, (_, i) => i * step);
/** Array ranges as the engine's state holds them (`arrayFormulaRange`): one at C:D of each of the first `k` rows. */
function arrays(k: number) {
    const rows: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < k; r++) rows[r] = { 2: { startRow: r, endRow: r, startColumn: 2, endColumn: 3 } };
    return { arrayFormulaRange: { wb: { s0: rows } }, arrayFormulaCellData: {} };
}

describe('R21A-B1: the check of a write is linear in the write and the areas (`Unread.unread`) [REQ-AD216, REQ-AD211, LIM-AD70]', () => {
    const W = 5000;
    // [what A16's formula reads, the write, whether it is unread]: a block B2:C3 and two cells A1 and F6
    const BLOCK = { 1: { 1: { v: 1, t: 2 }, 2: { v: 1, t: 2 } }, 2: { 1: { v: 1, t: 2 }, 2: { v: 1, t: 2 } } };
    const SPARSE = { 0: { 0: { v: 1, t: 2 } }, 5: { 5: { v: 1, t: 2 } } };
    const BOX: Array<[string, Record<number, Record<number, unknown>>, boolean]> = [
        ['=C3', BLOCK, false], ['=B2', BLOCK, false], ['=C2', BLOCK, false], ['=B3', BLOCK, false], ['=SUM(A1:B2)', BLOCK, false],
        ['=D3', BLOCK, true], ['=C4', BLOCK, true], ['=A2', BLOCK, true], ['=B1', BLOCK, true], ['=SUM(D1:D9)', BLOCK, true],
        ['=C3', SPARSE, true], ['=SUM(B2:E5)', SPARSE, true], ['=F6', SPARSE, false], ['=A1', SPARSE, false], ['=SUM(B2:F6)', SPARSE, false],
    ];
    for (const [f, value, unread] of BOX) {
        it(`a formula ${f}, a write of ${value === BLOCK ? 'the block B2:C3' : 'A1 and F6'}: ${unread ? 'unread' : 'read'}`, () => {
            const h = univerOf(20, (r) => (r === 15 ? { 0: { f } } : undefined));
            expect(new Unread().unread(h, 's0', value, undefined)).toBe(unread);
        });
    }

    it(`B's f01: ${W} cells in column L, which no formula reads, with F = 1 000 and F = 50 000 formulas =A{r}+B{r}: about the same cost`, async () => {
        const cost = async (F: number) => {
            const h = univerOf(Math.max(F, W), (r) => ({ 0: { v: r, t: 2 }, 1: { v: 1, t: 2 }, ...(r < F ? { 2: { f: `=A${r + 1}+B${r + 1}` } } : {}) }));
            const reads = new Unread();
            const value = column(11, range(W));
            expect(reads.unread(h, 's0', column(11, [0]), undefined), 'L1 alone (the reads are taken)').toBe(true);
            let answer: boolean | undefined;
            const t = await least(3, () => (answer = reads.unread(h, 's0', value, undefined)));
            expect(answer, 'the write is unread').toBe(true);
            return t;
        };
        const small = await cost(1000);
        const big = await cost(50_000);
        expect(big, `F = 50 000: ${big.toFixed(1)} ms; F = 1 000: ${small.toFixed(1)} ms`).toBeLessThan(8 * small + 20);
    }, 120_000);

    it(`B's f01b: ${W} cells in column L with K = 200 and K = 20 000 array ranges (C:D of each row): about the same cost`, async () => {
        const h = univerOf(20_000, (r) => ({ 0: { v: r, t: 2 } }));
        const value = column(11, range(W));
        const cost = async (K: number) => {
            const state = arrays(K);
            let answer: boolean | undefined;
            const t = await least(3, () => (answer = new Unread().unread(h, 's0', value, state as never)));
            expect(answer, 'the write is unread').toBe(true);
            return t;
        };
        const small = await cost(200);
        const big = await cost(20_000);
        expect(big, `K = 20 000: ${big.toFixed(1)} ms; K = 200: ${small.toFixed(1)} ms`).toBeLessThan(8 * small + 20);
    }, 120_000);

    it('20 000 cells on the even rows of column L, 20 000 formulas reading its odd rows: counted read at once (the budget), and so when one written cell is read', async () => {
        const n = 20_000;
        const h = univerOf(2 * n + 2, (r) => (r < n ? { 0: { f: `=L${2 * r + 2}` } } : undefined));
        const far = univerOf(2 * n + 2, (r) => (r < n ? { 0: { f: `=M${2 * r + 2}` } } : undefined));
        const value = column(11, range(n, 2));
        const reads = new Unread();
        const away = new Unread();
        expect(reads.unread(h, 's0', column(11, [0]), undefined), 'L1 alone').toBe(true);
        expect(away.unread(far, 's0', column(11, [0]), undefined), 'L1 alone, the formulas reading column M').toBe(true);
        let between: boolean | undefined;
        let control: boolean | undefined;
        const t = await least(3, () => (between = reads.unread(h, 's0', value, undefined)));
        const t0 = await least(3, () => (control = away.unread(far, 's0', value, undefined)));
        expect(control, 'the formulas read column M: unread').toBe(true);
        expect(between, 'more comparisons than the budget: counted read').toBe(false);
        expect(t, `between the reads ${t.toFixed(1)} ms; the formulas reading column M ${t0.toFixed(1)} ms`).toBeLessThan(8 * t0 + 20);
        // the last cell written read (L40 002, by a formula written below): read whatever the budget says
        const last = univerOf(2 * n + 2, (r) => (r < n ? { 0: { f: `=L${2 * r + 2}` } } : r === n ? { 0: { f: `=L${2 * n - 1}` } } : undefined));
        expect(new Unread().unread(last, 's0', value, undefined)).toBe(false);
    }, 120_000);
});

describe('R21A-B2: what a formula reads is read in time linear in its text (`formulaReads`) [REQ-AD215, REQ-AD211, LIM-AD70]', () => {
    const NAMES = new Map([['s0', 's0'], ['s1', 's1']]);
    // texts of about `n` characters (after `=`), each a run the expressions used to scan from every character of
    const SHAPES: Array<[string, (n: number) => string]> = [
        ['a long name', (n) => `=${'a'.repeat(n)}`],
        ['a long number', (n) => `=${'1'.repeat(n)}`],
        ['a dotted name', (n) => `=${'a.'.repeat(n / 2)}`],
        ['quotes', (n) => `=${"'".repeat(n)}`],
        ['quotes after a parenthesis, in pairs', (n) => `=('x${"(''".repeat(n / 3)}`],
        ["a quoted sheet's name not closed", (n) => `='${"a''".repeat(n / 3)}`],
        ['a name before many spaces and a parenthesis', (n) => `=a${' '.repeat(n)}(1)`],
        ['addresses', (n) => `=${'A1+'.repeat(n / 3)}1`],
        ['texts', (n) => `="${'a""'.repeat(n / 3)}"`],
        ['names and digits', (n) => `=${'AB1'.repeat(n / 3)}`],
        ['calls', (n) => `=${'S('.repeat(n / 2)}`],
    ];
    for (const [what, text] of SHAPES) {
        it(`${what}: eight times the text costs at most about eight times (1 000 and 8 000 characters)`, async () => {
            const small = text(1000);
            const big = text(8000);
            expect(big.length).toBeLessThanOrEqual(8192);
            const ts = await least(3, () => {
                for (let i = 0; i < 20; i++) formulaReads(small, 's0', NAMES);
            });
            const tb = await least(3, () => {
                for (let i = 0; i < 20; i++) formulaReads(big, 's0', NAMES);
            });
            expect(tb, `8 000: ${tb.toFixed(2)} ms; 1 000: ${ts.toFixed(2)} ms (20 readings each)`).toBeLessThan(20 * ts + 10);
        }, 60_000);
    }

    it('a formula longer than 8 192 characters reads everything, at once, however long (64 000 and 1 000 000 characters)', async () => {
        expect(formulaReads(`=${'A1+'.repeat(2730)}1`, 's0', NAMES), 'under the bound: what it names').not.toBe('all');
        expect(formulaReads(`=${'A1+'.repeat(2731)}1`, 's0', NAMES), 'over it').toBe('all');
        for (const [, text] of SHAPES) {
            for (const n of [64_000, 1_000_000]) {
                const f = text(n);
                let got: unknown;
                const t = await least(1, () => (got = formulaReads(f, 's0', NAMES)));
                expect(got).toBe('all');
                expect(t, `${n} characters`).toBeLessThan(20);
            }
        }
    }, 60_000);

    it("B's f02: the first value write after a load of a workbook holding =aaa… costs about the same at 8 000 and 64 000 characters", async () => {
        const placeholder = () => {
            const b = emptyBook();
            b.props.name = 'loading';
            b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
            b.order.push('placeholder');
            return b;
        };
        const firstWrite = async (n: number): Promise<number> => {
            const b: Book = emptyBook();
            b.props.name = 'B';
            b.sheets.set('s0', extractSheet({ name: 'S0', rowCount: 100, columnCount: 20, cellData: { 0: { 0: { f: `=${'a'.repeat(n)}` }, 1: { v: 1, t: 2 } } } } as never));
            b.order.push('s0');
            const h = headless(placeholder(), { formula: true, unitId: 'wb', checkRuntime: false });
            open.push(h);
            const ed = new UniverEditor(h, { undo: 'any', rest: 10 });
            open.push(ed);
            ed.onDirty(() => {});
            ed.load(cloneBook(b));
            await engineSettled([h]);
            ed.flush();
            const t = cpu();
            h.commands.syncExecuteCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's0', range: { startRow: 5, endRow: 5, startColumn: 5, endColumn: 5 }, value: { 5: { 5: { v: 1, t: 2 } } } });
            const spent = cpu() - t;
            await engineSettled([h]);
            return spent;
        };
        const small = Math.min(await firstWrite(8000), await firstWrite(8000));
        const big = Math.min(await firstWrite(64_000), await firstWrite(64_000));
        expect(big, `64 000: ${big.toFixed(1)} ms; 8 000: ${small.toFixed(1)} ms`).toBeLessThan(8 * small + 100);
    }, 120_000);
});
