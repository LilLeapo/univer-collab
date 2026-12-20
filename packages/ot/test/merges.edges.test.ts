/**
 * 02 REQ-M55, INV-M7: the edges of the weight an operation adds to the merges of its sheet, at the real bound 2^20 (the
 * final tidy, docs/reviews/2026-12-14-final-tidy.md; wrap-up reviewers A's RW-A2 and B's RW-B2). Each case sits on one
 * side of one edge, within a few cells of the bound, so that a one-line slip there turns its verdict:
 *
 * - `cols.insert` at a merge's last column grows it (02 §4.5: first column < at <= last column), at its first column
 *   only moves it: A's V4 = B's SO08 (the last column not counted) and A's V5 (the first column counted) survived
 *   `merges.bound` and both `merges.otw` files. The rows' mirror (`rows.insert` at a merge's first and last row) is here
 *   too; `merges.bound` already turns M291 and M292 on it.
 * - a row inserted inside a merge adds its columns plus MERGE_ROW_WEIGHT (8): A's V6 = B's SO10 (the 8 forgotten).
 * - `sheet.insert` weighs every range of its raw that reads as a merge (area >= 2), whatever its height: A's V14 (merges
 *   of one row not weighed; reviewer A's `a6-onerow`) and B's SO12 (merges of two cells not weighed; B's `t8` (c)).
 *
 * The numbers are written out here from the spec rather than taken from the code under test.
 */
import type { Book, Op, Rect } from '../src/index';
import { describe, expect, it } from 'vitest';
import { extractSheet, limitCheck, precheck, sheetToRaw, validateOp } from '../src/index';
import { after, book } from './helpers';

/** 02 REQ-M55, written out */
const BOUND = 2 ** 20;
const OVER = 'too many merged cells';
const weight = (r: Rect): number => (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1 + 8);
const rect = (r0: number, r1: number, c0: number, c1: number): Rect => ({ r0, r1, c0, c1 });
/** what the server decides about one operation on its own: the format, the preconditions, the limits */
const verdict = (b: Book, op: Op): string => validateOp(op) ?? precheck(b, op) ?? limitCheck(b, op) ?? 'ok';
function sheetWith(rows: number, cols: number, merges: Rect[]): Book {
    const b = book(1, rows, cols);
    b.sheets.get('s1')!.merges = merges.map((m) => ({ ...m }));
    return b;
}
const sum = (merges: Rect[]): number => merges.reduce((n, m) => n + weight(m), 0);
const raw = (id: string, rows: number, cols: number, merges: Rect[]) =>
    sheetToRaw(extractSheet({ name: `New ${id}`, rowCount: rows, columnCount: cols, mergeData: merges.map((m) => ({ startRow: m.r0, endRow: m.r1, startColumn: m.c0, endColumn: m.c1 })) } as never), id);
const insertSheet = (id: string, merges: Rect[], rows: number, cols: number): Op => ({ t: 'sheet.insert', sheet: id, index: 1, raw: raw(id, rows, cols, merges) }) as Op;

/** the verdict, and, for an admitted operation or one refused for the bound, that the state it makes is within the bound exactly when admitted (INV-M7) */
function judged(S: Book, op: Op): string {
    const got = verdict(S, op);
    if (got === 'ok' || got === OVER) {
        const id = (op as { sheet: string }).sheet;
        const w = sum(after(S, op).sheets.get(id)!.merges);
        expect(w <= BOUND, `${op.t} judged ${got}, the weight after it ${w} (the bound ${BOUND})`).toBe(got === 'ok');
    }
    return got;
}

describe('REQ-M55: a column inserted at a merge\'s last column grows it, at its first column moves it (A\'s V4 = B\'s SO08, A\'s V5)', () => {
    // 1 024 rows x 1 015 columns (columns 0..1014): 1 024 x 1 023 = 2^20 - 1 024; one column more is exactly 2^20
    const under = [rect(0, 1023, 0, 1014)];
    // 1 024 rows x 1 016 columns (columns 5..1020): exactly 2^20
    const full = [rect(0, 1023, 5, 1020)];

    it('the sheets weigh what the cases say', () => {
        expect([sum(under), sum(full)]).toEqual([BOUND - 1024, BOUND]);
    });
    it('at the last column of a merge one column under the bound: one column is admitted (exactly 2^20), two are refused', () => {
        expect(judged(sheetWith(1100, 1100, under), { t: 'cols.insert', sheet: 's1', at: 1014, n: 1 })).toBe('ok');
        expect(judged(sheetWith(1100, 1100, under), { t: 'cols.insert', sheet: 's1', at: 1014, n: 2 })).toBe(OVER);
    });
    it('at the last column of a merge at the bound: refused', () => {
        expect(judged(sheetWith(1100, 1100, full), { t: 'cols.insert', sheet: 's1', at: 1020, n: 1 })).toBe(OVER);
    });
    it('at the first column of a merge at the bound: admitted (the merge moves, 02 §4.5); just left of it too', () => {
        expect(judged(sheetWith(1100, 1100, full), { t: 'cols.insert', sheet: 's1', at: 5, n: 7 })).toBe('ok');
        expect(judged(sheetWith(1100, 1100, full), { t: 'cols.insert', sheet: 's1', at: 4, n: 7 })).toBe('ok');
    });
    it('the rows\' mirror: at the last row of a merge one row under the bound one row is admitted, two are refused; at the first row of a merge at the bound admitted', () => {
        // 1 023 rows x 1 016 columns: 2^20 - 1 024; a row of it adds 1 016 + 8
        const rowsUnder = [rect(0, 1022, 0, 1015)];
        expect(judged(sheetWith(1100, 1100, rowsUnder), { t: 'rows.insert', sheet: 's1', at: 1022, n: 1 })).toBe('ok');
        expect(judged(sheetWith(1100, 1100, rowsUnder), { t: 'rows.insert', sheet: 's1', at: 1022, n: 2 })).toBe(OVER);
        const rowsFull = [rect(5, 1028, 0, 1015)];
        expect(sum(rowsFull)).toBe(BOUND);
        expect(judged(sheetWith(1100, 1100, rowsFull), { t: 'rows.insert', sheet: 's1', at: 5, n: 7 })).toBe('ok');
        expect(judged(sheetWith(1100, 1100, rowsFull), { t: 'rows.insert', sheet: 's1', at: 1028, n: 1 })).toBe(OVER);
    });
});

describe('REQ-M55: a row inserted inside a merge adds its columns plus eight (A\'s V6 = B\'s SO10)', () => {
    // B's t8 (b), with two merges: 9 560 rows x 100 columns (9 560 x 108 = 1 032 480) and one row of 15 984 columns (15 992)
    const tight = [rect(0, 9559, 0, 99), rect(9600, 9600, 0, 15_983)];
    // the same with the one row four columns shorter: 108 left, what one row of the first merge adds
    const room = [rect(0, 9559, 0, 99), rect(9600, 9600, 0, 15_979)];

    it('the sheets weigh what the cases say: 104 and 108 left', () => {
        expect([BOUND - sum(tight), BOUND - sum(room)]).toEqual([104, 108]);
    });
    it('104 left: one row of the 100-column merge adds 100 + 8 = 108 and is refused (100 alone would fit)', () => {
        expect(judged(sheetWith(10_000, 16_384, tight), { t: 'rows.insert', sheet: 's1', at: 10, n: 1 })).toBe(OVER);
    });
    it('108 left: the same row is admitted (exactly 2^20)', () => {
        expect(judged(sheetWith(10_000, 16_384, room), { t: 'rows.insert', sheet: 's1', at: 10, n: 1 })).toBe('ok');
    });
    it('a merge two columns wide: 5 000 rows inserted add 5 000 x 10, not 5 000 x 2 (1 000 000 + 50 000 > 2^20 > 1 000 000 + 10 000)', () => {
        const narrow = [rect(0, 99_999, 0, 1)];
        expect(sum(narrow)).toBe(1_000_000);
        expect(judged(sheetWith(200_000, 10, narrow), { t: 'rows.insert', sheet: 's1', at: 50_000, n: 5000 })).toBe(OVER);
        expect(judged(sheetWith(200_000, 10, narrow), { t: 'rows.insert', sheet: 's1', at: 50_000, n: 4857 })).toBe('ok');
    });
});

describe('REQ-M55: sheet.insert weighs every range of its raw that reads as a merge, one row high or of two cells (A\'s V14, B\'s SO12)', () => {
    it('A\'s a6: 64 whole rows, each its own merge (64 x 16 392 > 2^20), refused; 63 admitted', () => {
        const rows = (k: number) => Array.from({ length: k }, (_, i) => rect(i, i, 0, 16_383));
        expect(judged(book(1), insertSheet('n', rows(64), 100, 16_384))).toBe(OVER);
        expect(judged(book(1), insertSheet('n', rows(63), 100, 16_384))).toBe('ok');
    });
    it('A\'s a6: 1 025 merges of one row and 1 016 columns (1 024 each) refused; 1 024 admitted (exactly 2^20)', () => {
        const rows = (k: number) => Array.from({ length: k }, (_, i) => rect(i, i, 0, 1015));
        expect(judged(book(1), insertSheet('n', rows(1025), 1100, 1100))).toBe(OVER);
        expect(judged(book(1), insertSheet('n', rows(1024), 1100, 1100))).toBe('ok');
    });
    it('B\'s t8 (c): a merge of 1 023 x 1 016 and 103 merges of one row and two columns (10 each): 1 048 582, refused; with 102 admitted', () => {
        const big = rect(0, 1022, 0, 1015);
        const pairs = (k: number) => Array.from({ length: k }, (_, i) => rect(1100 + i, 1100 + i, 0, 1));
        expect(sum([big, ...pairs(103)])).toBe(BOUND + 6);
        expect(judged(book(1), insertSheet('n', [big, ...pairs(103)], 1300, 1100))).toBe(OVER);
        expect(judged(book(1), insertSheet('n', [big, ...pairs(102)], 1300, 1100))).toBe('ok');
    });
    it('the same with merges of two rows and one column (18 each): 58 of them cross the bound by 20, 56 stay under it', () => {
        const big = rect(0, 1022, 0, 1015);
        const pairs = (k: number) => Array.from({ length: k }, (_, i) => rect(1100, 1101, i, i));
        expect(sum([big, ...pairs(58)])).toBe(BOUND + 20);
        expect(judged(book(1), insertSheet('n', [big, ...pairs(58)], 1300, 1100))).toBe(OVER);
        expect(judged(book(1), insertSheet('n', [big, ...pairs(56)], 1300, 1100))).toBe('ok');
    });
});
