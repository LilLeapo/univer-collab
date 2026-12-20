/** L1/L2: atomic application (`tryApplyOps`), document limits (`limitCheck`) and the typed normal form of cell content. */
import type { Book, JsonObject, Op } from '../src/index';
import { describe, expect, it } from 'vitest';
import { FAMILIES, genBook, genSeq, WILD_CONTENT } from '../../testkit/src/gen';
import { chance, seeded } from '../../testkit/src/rng';
import {
    applyOp, applyWork, bookToJson, canon, cloneBook, cloneSheet, copyWork, emptyBook, extractBook, extractSheet, limitCheck, MAX_APPLY_WORK, MAX_COLS, MAX_ROWS, MAX_SHEETS, normalizeBook,
    normContent, precheck, precheckBounded, precheckMerges, sheetToRaw, tryApplyOps, validateOp,
} from '../src/index';
import type { BookCopied, Copied } from '../src/index';
import type { ApplyUsage } from '../src/index';
import { normalRaw } from './cases';
import { after, book, setCell, v } from './helpers';
import { deepFreeze, tryApplyOpsCloneAll } from './oracle';

const families = new Set<string>(FAMILIES);

/**
 * What `tryApplyOps` must equal: copy everything, then check and apply one by one; the checks in the order of 02 §9
 * (REQ-M45): the preconditions bounded by the operation and the number of sheets, the limits, then the overlap of merges.
 */
function naive(S: Book, ops: readonly Op[], extra?: (b: Book, op: Op, usage: ApplyUsage) => string | null): { ok: boolean; index?: number; why?: string; state?: string } {
    const b = cloneBook(S);
    const usage: ApplyUsage = { work: 0 };
    for (let i = 0; i < ops.length; i++) {
        const why = precheckBounded(b, ops[i]!) ?? extra?.(b, ops[i]!, usage) ?? precheckMerges(b, ops[i]!);
        if (why) return { ok: false, index: i, why };
        applyOp(b, ops[i]!);
    }
    return { ok: true, state: canon(bookToJson(b)) };
}

/** Operations that are well-formed but not valid on most states. */
const SPOILERS: Op[] = [
    { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 2 }] },
    { t: 'sheet.insert', sheet: 's1', index: 0, raw: normalRaw('s1', { name: 'Again' }) },
    { t: 'rows.remove', sheet: 's1', at: 5000, n: 1 },
    { t: 'cols.move', sheet: 's2', from: 900, n: 1, to: 0 },
    { t: 'sheet.remove', sheet: 'ghost', index: 0 },
    { t: 'cells.set', sheet: 's1', cells: { 99999: { 0: { c: { v: 1, t: 2 } } } } },
];

describe('tryApplyOps (REQ-S5: all or nothing)', () => {
    it('equals copy + precheck + apply, reports the same failure, and never changes its input', () => {
        const rng = seeded(20261207);
        let failures = 0;
        let successes = 0;
        for (let i = 0; i < 4000; i++) {
            const S = genBook(rng);
            const ops = genSeq(rng, S, rng.int(0, 8));
            if (chance(rng, 1, 2)) ops.splice(rng.int(0, ops.length), 0, SPOILERS[rng.int(0, SPOILERS.length - 1)]!);
            const extra = chance(rng, 1, 2) ? limitCheck : undefined;
            const before = canon(bookToJson(S));
            const want = naive(S, ops, extra);
            const got = tryApplyOps(S, ops, extra);
            expect(canon(bookToJson(S)), `input changed (case ${i})`).toBe(before);
            expect(got.ok, `case ${i}: ${JSON.stringify(ops)}`).toBe(want.ok);
            if (got.ok) {
                successes++;
                expect(canon(bookToJson(got.book)), `case ${i}`).toBe(want.state);
                // the result is a state of its own: changing it further must not reach back into the input
                const more = genSeq(rng, got.book, 4);
                const next = tryApplyOps(got.book, more);
                expect(next.ok).toBe(true);
                expect(canon(bookToJson(S)), `input changed by a later application (case ${i})`).toBe(before);
            } else {
                failures++;
                expect([got.index, got.why]).toEqual([want.index, want.why]);
            }
        }
        expect(failures).toBeGreaterThan(500);
        expect(successes).toBeGreaterThan(500);
    });

    it('a failure in the middle leaves the earlier operations of the sequence unapplied', () => {
        const S = book(2, 4, 4);
        const before = canon(bookToJson(S));
        const r = tryApplyOps(S, [
            setCell(0, 0, { c: v(1) }),
            { t: 'rows.insert', sheet: 's2', at: 0, n: 2 },
            { t: 'book.set', props: { name: 'renamed' } },
            { t: 'sheet.set', sheet: 's1', props: { name: 'Tab2' } },
        ]);
        expect(r).toMatchObject({ ok: false, index: 3 });
        expect(canon(bookToJson(S))).toBe(before);
    });
});

describe('copy on write (REQ-S5, R3T-2): tryApplyOps copies only what it writes', () => {
    function verdict(r: ReturnType<typeof tryApplyOps>): unknown {
        return r.ok ? { ok: true, state: canon(bookToJson(r.book)) } : r;
    }

    it('gives the verdicts and states of the clone-everything reference, on legal and illegal changesets', () => {
        const rng = seeded(20261208);
        let failed = 0;
        for (let i = 0; i < 3000; i++) {
            const S = genBook(rng);
            const ops = genSeq(rng, S, rng.int(0, 10));
            if (chance(rng, 1, 2)) ops.splice(rng.int(0, ops.length), 0, SPOILERS[rng.int(0, SPOILERS.length - 1)]!);
            const extra = chance(rng, 1, 2) ? limitCheck : undefined;
            const want = tryApplyOpsCloneAll(S, ops, extra);
            const got = tryApplyOps(S, ops, extra);
            expect(verdict(got), `case ${i}: ${JSON.stringify(ops)}`).toEqual(verdict(want));
            if (!got.ok) failed++;
            if (!got.ok || !want.ok) continue;
            // and again on the results, which share structure with S after copy on write
            const more = genSeq(rng, want.book, rng.int(1, 6));
            expect(verdict(tryApplyOps(got.book, more, limitCheck)), `case ${i}, second changeset`).toEqual(verdict(tryApplyOpsCloneAll(want.book, more, limitCheck)));
        }
        expect(failed).toBeGreaterThan(300);
    });

    it('never writes into its input or into an earlier result: works on states frozen all the way down', () => {
        const rng = seeded(4242);
        for (let i = 0; i < 400; i++) {
            let S = deepFreeze(genBook(rng));
            let ref = cloneBook(S);
            for (let round = 0; round < 5; round++) {
                const ops = genSeq(rng, ref, rng.int(1, 8));
                if (chance(rng, 1, 4)) ops.splice(rng.int(0, ops.length), 0, SPOILERS[rng.int(0, SPOILERS.length - 1)]!);
                const before = canon(bookToJson(S));
                const got = tryApplyOps(S, ops, limitCheck);
                const want = tryApplyOpsCloneAll(ref, ops, limitCheck);
                expect(verdict(got), `case ${i}.${round}`).toEqual(verdict(want));
                expect(canon(bookToJson(S))).toBe(before);
                if (!got.ok || !want.ok) continue;
                S = deepFreeze(got.book);
                ref = want.book;
            }
        }
    });

    it('a one-cell edit on a sheet of 300 000 cells costs a small fraction of copying the sheet; operations that write no cells copy none', () => {
        // the measurement of the review (clone-cost.ts): every one of these cost a full copy of the sheet
        const rows = 15_000;
        const cols = 20;
        const S = book(2, rows, cols);
        for (let r0 = 0; r0 < rows; r0 += 5000) {
            const cells: Record<string, Record<string, { c: JsonObject }>> = {};
            for (let r = r0; r < r0 + 5000; r++) {
                const row: Record<string, { c: JsonObject }> = {};
                for (let c = 0; c < cols; c++) row[String(c)] = { c: { v: r + c, t: 2 } };
                cells[String(r)] = row;
            }
            applyOp(S, { t: 'cells.set', sheet: 's1', cells } as Op);
        }
        const best = (f: () => unknown): number => {
            let min = Infinity;
            for (let k = 0; k < 3; k++) {
                const t0 = performance.now();
                f();
                min = Math.min(min, performance.now() - t0);
            }
            return min;
        };
        const copy = best(() => cloneSheet(S.sheets.get('s1')!));
        const cases: [string, Op][] = [
            ['one-cell cells.set', setCell(7, 3, { c: v(1) })],
            ['opaque', { t: 'opaque', family: 'cf', sheet: 's1', muts: [{ id: 'm', params: { v: 1 } }] }],
            ['exclusive', { t: 'exclusive', sheet: 's1', muts: [{ id: 'm', params: {} }] }],
            ['sheet.move', { t: 'sheet.move', sheet: 's1', to: 1 }],
            ['sheet.set', { t: 'sheet.set', sheet: 's1', props: { tabColor: '#f00' } }],
            ['sheet.remove', { t: 'sheet.remove', sheet: 's1', index: 0 }],
            ['rows.set', { t: 'rows.set', sheet: 's1', rows: { 3: { h: 30 } } }],
        ];
        for (const [name, op] of cases) {
            expect(tryApplyOps(S, [op], limitCheck).ok, name).toBe(true);
            const ms = best(() => tryApplyOps(S, [op], limitCheck));
            expect(ms, `${name}: ${ms.toFixed(2)} ms against ${copy.toFixed(1)} ms for a copy of the sheet`).toBeLessThan(copy / 10);
        }
        // the result of the edit is right and the input untouched
        const r = tryApplyOps(S, [setCell(7, 3, { c: v(1) })]);
        expect(r.ok && r.book.sheets.get('s1')!.cells.get(7)!.get(3)).toEqual({ c: v(1) });
        expect(S.sheets.get('s1')!.cells.get(7)!.get(3)).toEqual({ c: v(10) });
    });
});

describe('limitCheck (LIM-13: document size limits)', () => {
    const cases: [string, Book, Op, RegExp | null][] = [
        ['rows up to the limit', book(1, 6, 5), { t: 'rows.insert', sheet: 's1', at: 0, n: MAX_ROWS - 6 }, null],
        ['one row too many', book(1, 6, 5), { t: 'rows.insert', sheet: 's1', at: 0, n: MAX_ROWS - 5 }, /too many rows/],
        ['columns up to the limit', book(1, 6, 5), { t: 'cols.insert', sheet: 's1', at: 0, n: MAX_COLS - 5 }, null],
        ['one column too many', book(1, 6, 5), { t: 'cols.insert', sheet: 's1', at: 0, n: MAX_COLS - 4 }, /too many columns/],
        ['all rows but one removed', book(1, 6, 5), { t: 'rows.remove', sheet: 's1', at: 1, n: 5 }, null],
        ['every row removed', book(1, 6, 5), { t: 'rows.remove', sheet: 's1', at: 0, n: 6 }, /at least one row/],
        ['every column removed', book(1, 6, 5), { t: 'cols.remove', sheet: 's1', at: 0, n: 5 }, /at least one column/],
        ['a sheet without rows', book(1), { t: 'sheet.insert', sheet: 'n', index: 0, raw: normalRaw('n', { name: 'N', rowCount: 0 }) }, /row count out of range/],
        ['a sheet with too many columns', book(1), { t: 'sheet.insert', sheet: 'n', index: 0, raw: normalRaw('n', { name: 'N', columnCount: MAX_COLS + 1 }) }, /column count out of range/],
        ['a sheet of the largest size', book(1), { t: 'sheet.insert', sheet: 'n', index: 0, raw: normalRaw('n', { name: 'N', rowCount: MAX_ROWS, columnCount: MAX_COLS }) }, null],
        ['an operation on a sheet that is gone', book(1), { t: 'rows.remove', sheet: 'ghost', at: 0, n: 1 }, null],
    ];
    for (const [name, S, op, want] of cases) {
        it(name, () => {
            expect(validateOp(op, { families }), 'the operation itself is well-formed').toBe(null);
            const got = limitCheck(S, op);
            if (want) expect(got).toMatch(want);
            else expect(got).toBe(null);
        });
    }

    it('too many sheets', () => {
        const S = emptyBook();
        for (let i = 0; i < MAX_SHEETS; i++) {
            S.sheets.set(`s${i}`, extractSheet({ name: `T${i}`, rowCount: 2, columnCount: 2 }));
            S.order.push(`s${i}`);
        }
        const one: Op = { t: 'sheet.insert', sheet: 'more', index: 0, raw: normalRaw('more', { name: 'More' }) };
        expect(limitCheck(S, one)).toMatch(/too many sheets/);
        S.sheets.delete('s0');
        S.order.shift();
        expect(limitCheck(S, one)).toBe(null);
    });

    it('QB4 / LIM-13: a document extracted from a workbook beyond the limits can be edited but not grown, and its large sheet cannot be inserted again as it is', () => {
        const verdict = (b: Book, op: Op): string => validateOp(op, { families }) ?? precheck(b, op) ?? limitCheck(b, op) ?? 'ok';
        // extraction keeps sizes up to MAX_INDEX (REQ-M22); limitCheck judges operations only
        const big = normalizeBook(extractBook({ sheets: { s1: { name: 'Big', rowCount: MAX_ROWS + 10, columnCount: MAX_COLS + 10 }, s2: { name: 'Small', rowCount: 5, columnCount: 5 } }, sheetOrder: ['s1', 's2'] }));
        const s1 = big.sheets.get('s1')!;
        expect([s1.rowCount, s1.colCount]).toEqual([MAX_ROWS + 10, MAX_COLS + 10]);
        const got = (op: Op): string => verdict(big, op);
        expect(got({ t: 'cells.set', sheet: 's1', cells: { [MAX_ROWS + 5]: { 0: { c: { v: 1, t: 2 } } } } })).toBe('ok');
        expect(got({ t: 'rows.remove', sheet: 's1', at: 0, n: 1 })).toBe('ok');
        expect(got({ t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 5 })).toBe('ok');
        expect(got({ t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 0 }] })).toBe('ok');
        expect(got({ t: 'sheet.set', sheet: 's1', props: { tabColor: '#f00' } })).toBe('ok');
        expect(got({ t: 'rows.insert', sheet: 's2', at: 0, n: 1 })).toBe('ok');
        expect(got({ t: 'rows.insert', sheet: 's1', at: 0, n: 1 })).toBe('too many rows');
        expect(got({ t: 'cols.insert', sheet: 's1', at: 0, n: 1 })).toBe('too many columns');
        expect(got({ t: 'sheet.insert', sheet: 'copy', index: 2, raw: { ...sheetToRaw(s1, 'copy'), name: 'Big (2)' } })).toBe('sheet row count out of range');
        // more sheets than MAX_SHEETS: no sheet.insert until fewer than MAX_SHEETS are left
        const sheets: JsonObject = {};
        for (let i = 0; i < MAX_SHEETS + 4; i++) sheets[`s${i}`] = { name: `S${i}`, rowCount: 3, columnCount: 3 };
        const many = normalizeBook(extractBook({ sheets, sheetOrder: Object.keys(sheets) }));
        expect(many.order).toHaveLength(MAX_SHEETS + 4);
        const insert: Op = { t: 'sheet.insert', sheet: 'n', index: 0, raw: normalRaw('n', { name: 'New' }) };
        expect(verdict(many, insert)).toBe('too many sheets');
        expect(verdict(many, { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } })).toBe('ok');
        expect(verdict(many, { t: 'sheet.move', sheet: 's1', to: 5 })).toBe('ok');
        for (let i = 0; i < 4; i++) applyOp(many, { t: 'sheet.remove', sheet: `s${i}`, index: 0 });
        expect(verdict(many, insert)).toBe('too many sheets');
        applyOp(many, { t: 'sheet.remove', sheet: 's4', index: 0 });
        expect(verdict(many, insert)).toBe('ok');
    });
});

describe('changeset work budget (LIM-13, R2T-6)', () => {
    /** 2000 x 200 with the first 1000 rows full: 200 000 stored cells. */
    function dense(): Book {
        const S = book(1, 2000, 200);
        const sheet = S.sheets.get('s1')!;
        for (let r = 0; r < 1000; r++) {
            const row = new Map();
            for (let c = 0; c < 200; c++) row.set(c, { c: { v: r * 1000 + c, t: 2 } });
            sheet.cells.set(r, row);
        }
        return S;
    }
    const cellsMoved = 200_000;

    it('a changeset whose column operations would move too many cells is turned down, at a position fixed by the state', () => {
        const S = dense();
        const ops: Op[] = Array.from({ length: 2000 }, () => ({ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }));
        const t0 = performance.now();
        const r = tryApplyOps(S, ops, limitCheck);
        const ms = performance.now() - t0;
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.why).toMatch(/too many/);
        // the first operation is always admitted; each one moves every stored cell, and the first also copies the
        // book's map of its one sheet (REQ-M51)
        expect(r.index).toBe(Math.floor((MAX_APPLY_WORK - 1) / cellsMoved));
        expect(tryApplyOps(S, ops, limitCheck)).toEqual(r);
        // before the budget this changeset took 12.6 s (review R2T-6)
        expect(ms).toBeLessThan(6000);
    });

    it('row operations on the same sheet are cheap and admitted', () => {
        const S = dense();
        const ops: Op[] = Array.from({ length: 2000 }, () => ({ t: 'rows.insert', sheet: 's1', at: 0, n: 1 }));
        const r = tryApplyOps(S, ops, limitCheck);
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.book.sheets.get('s1')!.rowCount).toBe(4000);
    });

    it('applyWork counts what an operation visits: rows of the cell matrix, stored cells, properties, merges (R3T-7)', () => {
        const S = book(1, 10, 10);
        const s = S.sheets.get('s1')!;
        for (const r of [0, 3, 5]) s.cells.set(r, new Map([[0, { c: v(1) }], [1, { c: v(1) }]]));
        s.rows.set(2, { h: 30 });
        s.cols.set(4, { w: 30 });
        s.cols.set(5, { w: 30 });
        s.merges.push({ r0: 8, r1: 9, c0: 0, c1: 0 });
        // rows: 3 rows of cells, 1 row property, 1 merge
        expect(applyWork(S, { t: 'rows.insert', sheet: 's1', at: 0, n: 1 })).toBe(3 + 1 + 1);
        expect(applyWork(S, { t: 'rows.move', sheet: 's1', from: 0, n: 1, to: 4 })).toBe(3 + 1 + 1);
        // columns: 6 stored cells, 2 column properties, 1 merge
        expect(applyWork(S, { t: 'cols.remove', sheet: 's1', at: 0, n: 1 })).toBe(6 + 2 + 1);
        // merges: every merge of the sheet and every rectangle of the operation
        expect(applyWork(S, { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 0, c0: 5, c1: 6 }, { r0: 1, r1: 1, c0: 5, c1: 6 }] })).toBe(1 + 2);
        expect(applyWork(S, { t: 'merges.remove', sheet: 's1', rects: [{ r0: 8, r1: 9, c0: 0, c1: 0 }] })).toBe(1 + 1);
        expect(applyWork(S, setCell(0, 0, { c: v(2) }))).toBe(0);
        expect(applyWork(S, { t: 'rows.insert', sheet: 'ghost', at: 0, n: 1 })).toBe(0);
    });

    it('the first operation is admitted even when it alone costs more than the whole budget (R3T-7)', () => {
        // a stand-in for a sheet too big to build in a test: applyWork only reads the size of the row map
        const S = book(1, 10, 10);
        S.sheets.get('s1')!.cells = { size: MAX_APPLY_WORK + 5, values: () => [][Symbol.iterator]() } as unknown as Map<number, Map<number, never>>;
        const usage: ApplyUsage = { work: 0 };
        const op: Op = { t: 'rows.insert', sheet: 's1', at: 0, n: 1 };
        expect(applyWork(S, op)).toBeGreaterThan(MAX_APPLY_WORK);
        expect(limitCheck(S, op, usage)).toBe(null);
        // and the copy of the book's map of its one sheet (REQ-M51)
        expect(usage.work).toBe(MAX_APPLY_WORK + 5 + 1);
        expect(limitCheck(S, op, usage)).toMatch(/too many/);
    });

    it('R10T-A1 / QA1 / REQ-M45 / REQ-M47: the first operation that costs anything is charged its whole work, a column operation too; a later column operation counts cells only until they are more than what is left of the budget: at most that many rows, plus one', () => {
        // a stand-in for a sheet too big to build here: rows of `per` cells, each row read counted
        let read = 0;
        const rowsOf = (rows: number, per: number): Map<number, Map<number, never>> =>
            ({
                size: rows,
                *values() {
                    for (let r = 0; r < rows; r++) {
                        read++;
                        yield { size: per };
                    }
                },
            }) as unknown as Map<number, Map<number, never>>;
        const S = book(1, 10, 10);
        S.sheets.get('s1')!.cells = rowsOf(1_500_000, 4);
        const op: Op = { t: 'cols.insert', sheet: 's1', at: 0, n: 1 };
        const whole = applyWork(S, op);
        expect([whole, read]).toEqual([6_000_000, 1_500_000]);
        // first: every row read, the whole work charged, and the copy of the book's map of its one sheet (REQ-M51);
        // it leaves the budget spent, as a count stopped at the budget did
        read = 0;
        const first: ApplyUsage = { work: 0 };
        expect(limitCheck(S, op, first)).toBeNull();
        expect([read, first.work]).toEqual([1_500_000, 6_000_000 + 1]);
        expect(limitCheck(S, { t: 'sheet.set', sheet: 's1', props: { tabColor: '#ff0000' } }, first)).toMatch(/too many/);
        // after an operation of one unit: 3 999 999 left, more than that at 1 000 000 rows of 4; refused, charged nothing
        read = 0;
        const later: ApplyUsage = { work: 1 };
        expect(limitCheck(S, op, later)).toMatch(/too many/);
        expect([read, later.work]).toEqual([1_000_000, 1]);
        // rows of one cell: at most what was left plus one row, never the rest of the sheet (REQ-M47's V)
        S.sheets.get('s1')!.cells = rowsOf(5_000_000, 1);
        read = 0;
        expect(limitCheck(S, op, { work: 1 })).toMatch(/too many/);
        expect(read).toBe(MAX_APPLY_WORK);
        read = 0;
        expect(limitCheck(S, op, { work: MAX_APPLY_WORK - 10 })).toMatch(/too many/);
        expect(read).toBe(11);
        // accepted after another: counted whole as well (it fits in what is left)
        S.sheets.get('s1')!.cells = rowsOf(1000, 3);
        read = 0;
        const fits: ApplyUsage = { work: 7 };
        expect(limitCheck(S, op, fits)).toBeNull();
        expect([read, fits.work]).toEqual([1000, 7 + 3000 + 1]);
    });

    it('REQ-M46 / R6T-A4: an operation on the list of sheets costs the number of sheets, which it looks at or moves', () => {
        const S = book(5, 3, 3);
        const raw = sheetToRaw(extractSheet({ name: 'New', rowCount: 2, columnCount: 2 }), 'n1');
        expect(applyWork(S, { t: 'sheet.insert', sheet: 'n1', index: 0, raw })).toBe(5);
        expect(applyWork(S, { t: 'sheet.remove', sheet: 's2', index: 1 })).toBe(5);
        expect(applyWork(S, { t: 'sheet.move', sheet: 's2', to: 0 })).toBe(5);
        expect(applyWork(S, { t: 'sheet.set', sheet: 's2', props: { name: 'Other' } })).toBe(5);
        expect(applyWork(S, { t: 'sheet.set', sheet: 's2', props: { hidden: 1 } })).toBe(5);
        // hidden 2 (very hidden) hides as hidden 1 does: it looks for another visible sheet (R7T-B3, B140)
        expect(applyWork(S, { t: 'sheet.set', sheet: 's2', props: { hidden: 2 } }), 'a hide to 2').toBe(5);
        // showing a sheet, or setting what is not looked up elsewhere, looks at no other sheet
        expect(applyWork(S, { t: 'sheet.set', sheet: 's2', props: { hidden: 0 } })).toBe(0);
        expect(applyWork(S, { t: 'sheet.set', sheet: 's2', props: { tabColor: 'red' } })).toBe(0);
        expect(applyWork(S, { t: 'book.set', props: { name: 'b' } })).toBe(0);
        // the names are lowercased once each, and a name changed since is lowercased anew (INV-M4)
        const rename = (name: string): Op => ({ t: 'sheet.set', sheet: 's2', props: { name } });
        expect(precheck(S, rename('TAB1'))).toBe('sheet name already in use');
        S.sheets.get('s1')!.props.name = 'Other';
        expect(precheck(S, rename('TAB1'))).toBeNull();
        expect(precheck(S, rename('OTHER'))).toBe('sheet name already in use');
    });

    it('REQ-M48: copyWork charges what copy on write copies the first time a changeset writes it, and the budget counts it', () => {
        const S = book(2, 2000, 20);
        const s = S.sheets.get('s1')!;
        for (let r = 0; r < 1000; r++) s.cells.set(r, new Map(Array.from({ length: 5 }, (_, c) => [c, { c: v(c) }])));
        for (let r = 0; r < 300; r++) s.rows.set(r, { h: 30 });
        for (let c = 0; c < 7; c++) s.cols.set(c, { w: 30 });
        const copied = new Map<string, Copied>();
        // the book's own maps and list counted as copied already: here only what lies in a sheet (REQ-M51 below)
        const done: BookCopied = { sheets: true, order: true, opaque: true };
        const two = (rows: number[]): Op => ({ t: 'cells.set', sheet: 's1', cells: Object.fromEntries(rows.map((r) => [r, { 0: { c: v(9) } }])) }) as Op;
        // the matrix of rows (1 000) and the rows written (5 cells each), once each
        expect(copyWork(S, two([3, 1500]), copied, done)).toBe(1000 + 5);
        expect(copyWork(S, two([3, 4]), copied, done)).toBe(5);
        expect(copyWork(S, two([3, 4]), copied, done)).toBe(0);
        // a structure operation moves or rebuilds the rows: they are charged again, the matrix is not
        expect(copyWork(S, { t: 'rows.insert', sheet: 's1', at: 0, n: 1 }, copied, done)).toBe(0);
        expect(copyWork(S, two([3]), copied, done)).toBe(5);
        // row and column properties: all of them, the first time
        expect(copyWork(S, { t: 'rows.set', sheet: 's1', rows: { 2: { h: 9 } } }, copied, done)).toBe(300);
        expect(copyWork(S, { t: 'rows.set', sheet: 's1', rows: { 4: { h: 9 } } }, copied, done)).toBe(0);
        expect(copyWork(S, { t: 'cols.set', sheet: 's1', cols: { 2: { w: 9 } } }, copied, done)).toBe(7);
        // another sheet is another copy; a removed sheet is forgotten
        expect(copyWork(S, setCell(0, 0, { c: v(1) }, 's2'), copied, done)).toBe(0);
        expect(copyWork(S, { t: 'sheet.remove', sheet: 's1', index: 0 }, copied, done)).toBe(0);
        expect(copied.has('s1')).toBe(false);
        // other operations copy nothing that grows with the state
        expect(copyWork(S, { t: 'merges.add', sheet: 's1', rects: [{ r0: 1990, r1: 1990, c0: 0, c1: 1 }] }, new Map(), done)).toBe(0);
        // in the budget: the first cell edit of the changeset costs the matrix, the next ones in the same rows nothing
        // (and the book's map of its 2 sheets, REQ-M51)
        const usage: ApplyUsage = { work: 1 };
        expect(limitCheck(S, two([3]), usage)).toBe(null);
        expect(usage.work).toBe(1 + 2 + 1000 + 5);
        expect(limitCheck(S, two([3]), usage)).toBe(null);
        expect(usage.work).toBe(1 + 2 + 1000 + 5);
        // a changeset that edits one cell on each of many large sheets is turned down when the copies exceed the budget
        const big = book(5, 10, 10);
        const rows = new Map(Array.from({ length: 1_000_000 }, (_, r) => [r, new Map([[0, { c: v(1) }]])]));
        for (const id of big.order) big.sheets.get(id)!.cells = rows;
        const edits = big.order.map((id) => setCell(0, 0, { c: v(2) }, id));
        expect(tryApplyOps(big, edits, limitCheck)).toMatchObject({ ok: false, index: 3, why: 'too many cells, rows and merges moved by one changeset' });
        expect(tryApplyOps(big, edits).ok).toBe(true);
    });

    it('R7T-A2 / REQ-M51 / REQ-M46: the book\'s map of sheets, list of sheets and chains are copied at their first write in a changeset and charged then; removing a sheet is charged every chain', () => {
        const S = book(3, 4, 4);
        for (let i = 0; i < 50; i++) S.opaque.set(`f${i}@s1`, 'h');
        S.opaque.set('f0*', 'h');
        const fresh = (): BookCopied => ({ sheets: false, order: false, opaque: false });
        const raw = normalRaw('n1');
        // a write into a sheet: the map of 3 sheets, once
        let whole = fresh();
        expect(copyWork(S, setCell(0, 0, { c: v(1) }), new Map(), whole)).toBe(3);
        expect(copyWork(S, setCell(0, 0, { c: v(1) }, 's2'), new Map(), whole)).toBe(0);
        // the list: inserting (and the map) or moving; then not again
        whole = fresh();
        expect(copyWork(S, { t: 'sheet.insert', sheet: 'n1', index: 0, raw }, new Map(), whole)).toBe(3 + 3);
        expect(copyWork(S, { t: 'sheet.move', sheet: 's1', to: 2 }, new Map(), whole)).toBe(0);
        // the chains: an opaque or exclusive operation, or removing a sheet
        whole = fresh();
        expect(copyWork(S, { t: 'opaque', family: 'f1', muts: [{ id: 'm', params: 1 }] }, new Map(), whole)).toBe(51);
        expect(copyWork(S, { t: 'exclusive', muts: [{ id: 'm', params: 1 }] }, new Map(), whole)).toBe(0);
        whole = fresh();
        expect(copyWork(S, { t: 'sheet.remove', sheet: 's2', index: 1 }, new Map(), whole)).toBe(3 + 51);
        expect(applyWork(S, { t: 'sheet.remove', sheet: 's2', index: 1 })).toBe(3 + 51);
        // nothing for book.set, or for a sheet that is not there
        expect(copyWork(S, { t: 'book.set', props: { name: 'x' } }, new Map(), fresh())).toBe(0);
        expect(copyWork(S, setCell(0, 0, { c: v(1) }, 'zz'), new Map(), fresh())).toBe(0);
        // what tryApplyOps does: the state it is given keeps its own maps and list, the result has copies only of
        // what was written
        const before = { sheets: S.sheets, order: S.order, opaque: S.opaque };
        const kept = tryApplyOps(S, [{ t: 'book.set', props: { name: 'x' } }], limitCheck);
        expect(kept.ok && kept.book.sheets === before.sheets && kept.book.order === before.order && kept.book.opaque === before.opaque).toBe(true);
        const moved = tryApplyOps(S, [{ t: 'sheet.move', sheet: 's1', to: 2 }, { t: 'opaque', family: 'f1', muts: [{ id: 'm', params: 1 }] }], limitCheck);
        expect(moved.ok && moved.book.order !== before.order && moved.book.opaque !== before.opaque && moved.book.sheets === before.sheets).toBe(true);
        expect(S.order).toEqual(['s1', 's2', 's3']);
        expect(S.opaque.size).toBe(51);
        const removed = tryApplyOps(S, [{ t: 'sheet.remove', sheet: 's1', index: 0 }], limitCheck);
        expect(removed.ok && [...removed.book.opaque.keys()]).toEqual(['f0*']);
        expect(S.opaque.size).toBe(51);
        expect([...S.sheets.keys()]).toEqual(['s1', 's2', 's3']);
    });

    it('R8T-B4 / REQ-M51 / REQ-M46: the charges of the book\'s list of sheets, written out by hand: the first sheet.move pays |order|; after a sheet.remove later operations pay no copy of the list and write the new list in place', () => {
        const K = 5;
        const S = book(3, 4, 4);
        // chains of no sheet, which stay when a sheet goes
        for (let i = 0; i < K; i++) S.opaque.set(`f${i}*`, 'h');
        /** what limitCheck has charged after each operation, and the list of sheets each one met */
        const ledger = (ops: Op[]): { works: number[]; lists: unknown[]; last: unknown } => {
            const works: number[] = [];
            const lists: unknown[] = [];
            const r = tryApplyOps(S, ops, (b, op, u) => {
                lists.push(b.order);
                const why = limitCheck(b, op, u);
                works.push(u.work);
                return why;
            });
            expect(r.ok).toBe(true);
            return { works, lists, last: r.ok ? r.book.order : undefined };
        };
        const move = (sheet: string, to: number): Op => ({ t: 'sheet.move', sheet, to });
        const remove: Op = { t: 'sheet.remove', sheet: 's2', index: 1 };
        // the move walks the 3 sheets (applyWork) and copies the list (copyWork), once
        expect(ledger([move('s1', 2)]).works).toEqual([3 + 3]);
        expect(ledger([move('s1', 2), move('s2', 0)]).works).toEqual([6, 6 + 3]);
        // the removal walks the sheets and the chains, copies the map of sheets and the chains; its list is new
        const removal = 3 + K + 3 + K;
        expect(ledger([remove]).works).toEqual([removal]);
        // what comes after it walks the 2 sheets left and pays no copy of the list (nor of the map, already paid)
        const after1 = ledger([remove, move('s1', 1)]);
        expect(after1.works).toEqual([removal, removal + 2]);
        expect(ledger([remove, { t: 'sheet.insert', sheet: 'n1', index: 0, raw: normalRaw('n1') }]).works).toEqual([removal, removal + 2]);
        // and writes in place the list the removal made: the move met it, and the result has it
        expect(after1.lists[1]).not.toBe(S.order);
        expect(after1.last).toBe(after1.lists[1]);
        expect(after1.last).toEqual(['s3', 's1']);
        expect(S.order).toEqual(['s1', 's2', 's3']);
    });

    it('R8T-A3 / REQ-M48 / REQ-M51 / 02 §9: copy on write copies each structure once a changeset: every later operation writes the copy the first one made', () => {
        const S = after(
            book(3, 6, 6),
            setCell(0, 0, { c: v(1) }),
            setCell(1, 0, { c: v(2) }),
            { t: 'rows.set', sheet: 's1', rows: { 0: { h: 30 } } },
            { t: 'cols.set', sheet: 's1', cols: { 0: { w: 30 } } },
            { t: 'opaque', family: 'f', muts: [{ id: 'm', params: 1 }] }
        );
        const before = JSON.stringify(bookToJson(S));
        const muts = [{ id: 'm', params: 2 }];
        const shapes: [string, Op[], (b: Book) => object | undefined][] = [
            ['the chains', [{ t: 'opaque', family: 'f', muts }, { t: 'opaque', family: 'g', sheet: 's1', muts }, { t: 'exclusive', muts }], (b) => b.opaque],
            ['the matrix of rows of a sheet', [setCell(0, 1, { c: v(3) }), setCell(1, 1, { c: v(4) }), setCell(2, 1, { c: v(5) })], (b) => b.sheets.get('s1')!.cells],
            ['a row of cells', [setCell(0, 1, { c: v(3) }), setCell(0, 2, { c: v(4) }), setCell(0, 0, { c: null })], (b) => b.sheets.get('s1')!.cells.get(0)],
            ['the row properties', [{ t: 'rows.set', sheet: 's1', rows: { 1: { h: 40 } } }, { t: 'rows.set', sheet: 's1', rows: { 0: { h: 50 } } }, { t: 'rows.set', sheet: 's1', rows: { 2: { hd: 1 } } }], (b) => b.sheets.get('s1')!.rows],
            ['the column properties', [{ t: 'cols.set', sheet: 's1', cols: { 1: { w: 40 } } }, { t: 'cols.set', sheet: 's1', cols: { 0: { w: 50 } } }], (b) => b.sheets.get('s1')!.cols],
            ['a sheet', [setCell(0, 1, { c: v(3) }), { t: 'rows.set', sheet: 's1', rows: { 1: { h: 40 } } }, { t: 'sheet.set', sheet: 's1', props: { tabColor: '#ff0000' } }], (b) => b.sheets.get('s1')],
            ['the map of sheets', [setCell(0, 1, { c: v(3) }), setCell(0, 1, { c: v(3) }, 's2'), { t: 'sheet.set', sheet: 's3', props: { tabColor: '#ff0000' } }], (b) => b.sheets],
            ['the list of sheets', [{ t: 'sheet.move', sheet: 's1', to: 2 }, { t: 'sheet.move', sheet: 's2', to: 0 }, { t: 'sheet.insert', sheet: 'n1', index: 1, raw: normalRaw('n1') }], (b) => b.order],
        ];
        for (const [what, ops, pick] of shapes) {
            // the structure as each operation met it
            const met: (object | undefined)[] = [];
            const r = tryApplyOps(S, ops, (b, op, u) => {
                met.push(pick(b));
                return limitCheck(b, op, u);
            });
            expect(r.ok, what).toBe(true);
            if (!r.ok) continue;
            const copy = pick(r.book);
            expect(met[0], `${what}: the first operation meets the state's own`).toBe(pick(S));
            expect(copy, `${what}: the result has a copy`).not.toBe(pick(S));
            for (let i = 1; i < ops.length; i++) expect(met[i], `${what}: operation ${i} meets the copy the first one made`).toBe(copy);
        }
        expect(JSON.stringify(bookToJson(S))).toBe(before);
    });

    it('R9T-B7 / REQ-M48: the second cols.set on a sheet is charged no copy, as the second rows.set is', () => {
        const S = book(1, 40, 40);
        const s = S.sheets.get('s1')!;
        for (let c = 0; c < 7; c++) s.cols.set(c, { w: 10 + c });
        for (let r = 0; r < 5; r++) s.rows.set(r, { h: 20 + r });
        const copied = new Map<string, Copied>();
        const whole: BookCopied = { sheets: false, order: false, opaque: false };
        // the column properties (7 entries) and the map of sheets (1, REQ-M51), the first time
        expect(copyWork(S, { t: 'cols.set', sheet: 's1', cols: { 2: { w: 9 } } }, copied, whole)).toBe(7 + 1);
        expect(copyWork(S, { t: 'cols.set', sheet: 's1', cols: { 3: { w: 9 } } }, copied, whole)).toBe(0);
        expect(copyWork(S, { t: 'rows.set', sheet: 's1', rows: { 2: { h: 9 } } }, copied, whole)).toBe(5);
        expect(copyWork(S, { t: 'rows.set', sheet: 's1', rows: { 3: { h: 9 } } }, copied, whole)).toBe(0);
        expect(copyWork(S, { t: 'cols.set', sheet: 's1', cols: { 4: { w: 9 } } }, copied, whole)).toBe(0);
        // through the budget: two cols.set cost what one does, and the sheet's work of each
        const one: ApplyUsage = { work: 0 };
        const two: ApplyUsage = { work: 0 };
        expect(limitCheck(S, { t: 'cols.set', sheet: 's1', cols: { 2: { w: 9 } } }, one)).toBe(null);
        expect(limitCheck(S, { t: 'cols.set', sheet: 's1', cols: { 2: { w: 9 } } }, two)).toBe(null);
        const second = two.work;
        expect(limitCheck(S, { t: 'cols.set', sheet: 's1', cols: { 3: { w: 9 } } }, two)).toBe(null);
        expect(two.work - second).toBe(applyWork(S, { t: 'cols.set', sheet: 's1', cols: { 3: { w: 9 } } }));
        expect(second).toBe(one.work);
    });

    it('R9T-B7 / REQ-M48 / 02 §9: what a changeset built is its own: the operations after a sheet.insert write the new sheet\'s matrix, rows, row and column properties in place, and copy none of them', () => {
        const S = book(1, 10, 10);
        const raw = sheetToRaw(extractSheet({ id: 'n1', name: 'New', rowCount: 10, columnCount: 10, cellData: { 0: { 0: { v: 1 }, 1: { v: 2 } }, 1: { 0: { v: 3 } } }, rowData: { 0: { h: 30 } }, columnData: { 0: { w: 30 } } } as JsonObject), 'n1');
        const ops: Op[] = [
            { t: 'sheet.insert', sheet: 'n1', index: 1, raw },
            setCell(0, 0, { c: v(5) }, 'n1'),
            setCell(0, 1, { c: v(6) }, 'n1'),
            setCell(1, 0, { c: v(7) }, 'n1'),
            { t: 'rows.set', sheet: 'n1', rows: { 0: { h: 31 } } },
            { t: 'rows.set', sheet: 'n1', rows: { 0: { h: 32 } } },
            { t: 'cols.set', sheet: 'n1', cols: { 0: { w: 31 } } },
            { t: 'cols.set', sheet: 'n1', cols: { 0: { w: 32 } } },
        ];
        // the new sheet's structures as each operation after the insert met them
        const met: { sheet: object; cells: object; row0: object | undefined; row1: object | undefined; rows: object; cols: object }[] = [];
        const r = tryApplyOps(S, ops, (b, op, u) => {
            const n = b.sheets.get('n1');
            if (n) met.push({ sheet: n, cells: n.cells, row0: n.cells.get(0), row1: n.cells.get(1), rows: n.rows, cols: n.cols });
            return limitCheck(b, op, u);
        });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        if (!r.ok) return;
        const built = met[0]!;
        const end = r.book.sheets.get('n1')!;
        const last = { sheet: end, cells: end.cells, row0: end.cells.get(0), row1: end.cells.get(1), rows: end.rows, cols: end.cols };
        for (const [i, m] of [...met, last].entries()) {
            for (const k of ['sheet', 'cells', 'row0', 'row1', 'rows', 'cols'] as const) expect(m[k], `${k}, met by operation ${i + 1}`).toBe(built[k]);
        }
        expect(after(S, ...ops)).toEqual(r.book);
        expect(S.sheets.has('n1')).toBe(false);
    });

    it('REQ-M45 / R6T-A5: the limits are checked before the overlap of merges, which grows with the merges of the sheet; a column operation counts its cells only as far as the budget left', () => {
        const S = book(1, 5000, 10);
        const s = S.sheets.get('s1')!;
        s.merges = Array.from({ length: 2000 }, (_, i) => ({ r0: 2 * i, r1: 2 * i, c0: 0, c1: 1 }));
        // overlaps a merge and is over the budget: the budget's verdict, so the overlap is never looked for
        const add: Op = { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 0, c0: 0, c1: 1 }] };
        expect(precheck(S, add)).toBe('merge overlaps an existing merge');
        expect(limitCheck(S, add, { work: MAX_APPLY_WORK })).toMatch(/too many/);
        const first: Op = { t: 'rows.insert', sheet: 's1', at: 4999, n: 1 };
        // within the budget the overlap is found as before
        expect(tryApplyOps(S, [add], limitCheck)).toMatchObject({ ok: false, index: 0, why: 'merge overlaps an existing merge' });
        expect(tryApplyOps(S, [first, add], (b, op, u) => (op === add ? limitCheck(b, op, { ...u, work: MAX_APPLY_WORK }) : limitCheck(b, op, u)))).toMatchObject({ ok: false, index: 1, why: 'too many cells, rows and merges moved by one changeset' });
        // what decides the verdict of a column operation: its cells counted up to what is left of the budget
        const wide = book(1, 3000, 10);
        for (let r = 0; r < 3000; r++) wide.sheets.get('s1')!.cells.set(r, new Map([[0, { c: v(r) }]]));
        const ins: Op = { t: 'cols.insert', sheet: 's1', at: 0, n: 1 };
        expect(applyWork(wide, ins)).toBe(3000);
        const capped = applyWork(wide, ins, 10);
        expect(capped).toBeGreaterThan(10);
        expect(capped).toBeLessThan(3000);
        expect(limitCheck(wide, ins, { work: MAX_APPLY_WORK - 10 })).toMatch(/too many/);
        // 3 000 cells and the copy of the book's map of its one sheet (REQ-M51)
        expect(limitCheck(wide, ins, { work: MAX_APPLY_WORK - 3001 })).toBe(null);
        expect(limitCheck(wide, ins, { work: MAX_APPLY_WORK - 3000 })).toMatch(/too many/);
    });

    it('the first operation is admitted whatever it costs; without a usage record there is no budget', () => {
        const S = dense();
        const one: Op = { t: 'cols.remove', sheet: 's1', at: 0, n: 1 };
        expect(limitCheck(S, one, { work: 0 })).toBe(null);
        expect(limitCheck(S, one, { work: MAX_APPLY_WORK })).toMatch(/too many/);
        expect(limitCheck(S, one)).toBe(null);
        // a cell edit costs what copy on write copies for it (REQ-M48): nothing once the changeset has copied the
        // book's map of sheets (REQ-M51), the matrix of rows and the row
        const copied = new Map<string, Copied>([['s1', { cells: true, rows: false, cols: false, lines: new Set([0]) }]]);
        expect(limitCheck(S, setCell(0, 0, { c: v(1) }), { work: MAX_APPLY_WORK, copied, book: { sheets: true, order: true, opaque: true } })).toBe(null);
        expect(limitCheck(S, setCell(0, 0, { c: v(1) }), { work: MAX_APPLY_WORK, copied })).toMatch(/too many/);
        expect(limitCheck(S, setCell(0, 0, { c: v(1) }), { work: MAX_APPLY_WORK })).toMatch(/too many/);
        // the budget belongs to the server's limits: the same changeset is applied in full without them
        const ops: Op[] = Array.from({ length: Math.floor((MAX_APPLY_WORK - 1) / cellsMoved) + 1 }, () => ({ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }));
        expect(tryApplyOps(S, ops).ok).toBe(true);
        expect(tryApplyOps(S, ops, limitCheck)).toMatchObject({ ok: false, index: ops.length - 1 });
    });

    it('QA4 (round 11) / 02 §8: once the first operation leaves the work above MAX_APPLY_WORK, every later operation is refused, one that costs nothing too; at exactly MAX_APPLY_WORK one that costs nothing is admitted', () => {
        const S = book(2, 10, 4);
        // an operation that costs nothing: a book property (no sheet, no copy of a book-level structure)
        const free: Op = { t: 'book.set', props: { name: 'x' } } as Op;
        expect(limitCheck(S, free, { work: 0 })).toBe(null);
        const over: ApplyUsage = { work: MAX_APPLY_WORK + 1 };
        expect(limitCheck(S, free, over)).toBe('too many cells, rows and merges moved by one changeset');
        expect(over.work).toBe(MAX_APPLY_WORK + 1);
        const at: ApplyUsage = { work: MAX_APPLY_WORK };
        expect(limitCheck(S, free, at)).toBe(null);
        expect(at.work).toBe(MAX_APPLY_WORK);
        // and one that costs something is refused at exactly the budget
        expect(limitCheck(S, { t: 'rows.insert', sheet: 's1', at: 0, n: 1 } as Op, { work: MAX_APPLY_WORK })).toBe('too many cells, rows and merges moved by one changeset');
    });
});

describe('typed normal form of cell content (REQ-M4; LIM-17: a value without a type gets the type of its JavaScript value)', () => {
    const cases: [JsonObject, JsonObject | undefined][] = [
        [{ v: 1 }, { v: 1, t: 2 }],
        [{ v: 'a' }, { v: 'a', t: 1 }],
        [{ v: '12' }, { v: '12', t: 1 }],
        [{ v: true }, { v: 1, t: 3 }],
        [{ v: false }, { v: 0, t: 3 }],
        [{ v: '12', t: 2 }, { v: 12, t: 2 }],
        [{ v: '1e3', t: 2 }, { v: 1000, t: 2 }],
        [{ v: 'abc', t: 2 }, { v: 'abc', t: 1 }],
        // a number JavaScript cannot hold is text, not Infinity (R3T-7)
        [{ v: '1e999', t: 2 }, { v: '1e999', t: 1 }],
        [{ v: '-1e999', t: 2 }, { v: '-1e999', t: 1 }],
        [{ v: 5, t: 1 }, { v: '5', t: 1 }],
        [{ v: 9, t: 4 }, { v: '9', t: 4 }],
        [{ v: '007', t: 4 }, { v: '007', t: 4 }],
        [{ v: 'TRUE', t: 3 }, { v: 1, t: 3 }],
        [{ v: 'true', t: 3 }, { v: 1, t: 3 }],
        [{ v: 'no', t: 3 }, { v: 0, t: 3 }],
        [{ v: 2, t: 3 }, { v: 0, t: 3 }],
        [{ v: 3, t: 9 }, { v: 3, t: 2 }],
        [{ t: 1 }, undefined],
        [{ v: null, t: 2 }, undefined],
        [{ f: '=A1', v: 3, t: 2 }, { f: '=A1' }],
        [{ si: 'x1', v: 3 }, { si: 'x1' }],
        [{ f: '', v: 3 }, { f: '', v: 3, t: 2 }],
        [{ v: 1, t: 2, s: { bl: 1 }, custom: { k: 1 } }, { v: 1, t: 2 }],
        [{ p: { body: { dataStream: 'x\r\n' } } }, { p: { body: { dataStream: 'x\r\n' } } }],
        // R3T-4: no formula (f missing or empty, si missing or empty) -> no formula type or data, as Univer writes it
        [{ v: 1, t: 2, ft: 'x' }, { v: 1, t: 2 }],
        [{ si: '', ft: 'x', v: 'a', t: 1 }, { si: '', v: 'a', t: 1 }],
        [{ f: '=A1', ft: 'x' }, { f: '=A1', ft: 'x' }],
        [{ ft: 'x', fd: 'y' }, undefined],
        [{ v: 'a', fd: { k: 1 } }, { v: 'a', t: 1 }],
        [{ si: 'id1', ft: 'x', fd: 'y', v: 3 }, { si: 'id1', ft: 'x', fd: 'y' }],
        [{ f: null, ft: 'x', v: 2, t: 2 }, { v: 2, t: 2 }],
    ];
    for (const [raw, want] of cases) {
        it(`${JSON.stringify(raw)} -> ${JSON.stringify(want)}`, () => {
            expect(normContent(raw)).toEqual(want);
        });
    }

    it('is idempotent, and its results are exactly the contents an operation may carry', () => {
        const rng = seeded(5);
        const pool: JsonObject[] = [...WILD_CONTENT, ...cases.map((c) => c[0])];
        for (let i = 0; i < 500; i++) {
            const raw = pool[rng.int(0, pool.length - 1)]!;
            const once = normContent(raw);
            if (!once) continue;
            expect(normContent(once)).toEqual(once);
            expect(validateOp(setCell(0, 0, { c: once })), JSON.stringify(once)).toBe(null);
        }
    });

    it('an operation whose content is not in normal form is malformed', () => {
        for (const c of [{ v: 1 }, { v: '1', t: 2 }, { t: 2 }, { f: '=A1', v: 1, t: 2 }, { v: true, t: 3 }, { v: 1, t: 7 }, { v: 1, t: 2, x: null }] as JsonObject[]) {
            expect(validateOp(setCell(0, 0, { c })), JSON.stringify(c)).toMatch(/normal form/);
        }
        expect(validateOp({ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: null } } } })).toBe(null);
    });

    it('R11T-B4 / R11T-A1 / REQ-M4: content that normalises to nothing ({}, a null value) is not in normal form (no content is c: null), nor is a value that is an object or an array, with or without a formula', () => {
        // R11T-B4 (reviewer B's q1, Q1b): no test sent `c: {}`, so `normContent(p.c) ?? {}` in place of `?? null` survived
        const cases = [{}, { v: null }, { v: null, t: 2 }, { t: 2 }, { v: { a: 1 }, t: 1 }, { v: [1], t: 1 }, { v: {} }, { v: { a: 1 }, t: 2 }, { v: [], t: 3 }, { f: '=A1', v: { a: 1 } }] as JsonObject[];
        for (const c of cases) expect(validateOp(setCell(0, 0, { c })), JSON.stringify(c)).toBe('cell content is not in normal form (typed value, no nulls, no formula result)');
        // the value written as its canonical text is (REQ-M4, LIM-17)
        expect(validateOp(setCell(0, 0, { c: { v: '{"a":1}', t: 1 } }))).toBe(null);
        expect(normContent({ v: { b: 1, a: [2] }, t: 1 })).toEqual({ v: '{"a":[2],"b":1}', t: 1 });
    });
});
