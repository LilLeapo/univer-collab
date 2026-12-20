/**
 * 02 REQ-M55 to REQ-M57, INV-M7 (the wrap-up's fix of R15A-B6): the merges of a sheet have a bounded weight. Univer
 * caches every cell a merge covers and keeps a map for every row a merge spans (04 LIM-AD55: about 28 bytes a cell and
 * 184 a row); before this bound one 81-byte `merges.add` over the largest sheet needed about 5 x 10^11 bytes in every
 * client. Now a merge weighs its rows times its columns plus eight (`mergeWeight`), a sheet the sum over its merges, and
 * `limitCheck` refuses an operation that makes a sheet weigh more than MAX_MERGE_WEIGHT = 2^20 (`too many merged
 * cells`): a `merges.add`, a `rows.insert` / `cols.insert` inside a merge, a `sheet.insert` whose `raw` has the merges.
 * A limit, not a precondition (03 T-2): judged where the server judges the other limits, after the work budget and
 * before the overlap of merges (REQ-M45); log replay and clients do not judge it (10 LIM-200). A document already beyond
 * it (stored under OT_VERSION 7, or made from a workbook) opens as it is and can be edited, never grown (REQ-M56).
 * The numbers are written out here from the spec rather than taken from the code under test.
 */
import type { Book, Op, Rect, Sheet } from '../src/index';
import { describe, expect, it } from 'vitest';
import { pick, seeded, weighted, type Rng } from '../../testkit/src/rng';
import {
    applyWork, bookFromJson, bookToJson, cloneBook, extractBook, extractSheet, limitCheck, MAX_APPLY_WORK, MAX_MERGE_WEIGHT, mergeWeight, normalizeBook, OT_VERSION, precheck,
    sheetToRaw, transform, tryApplyOps, validateOp,
} from '../src/index';
import { after, book } from './helpers';

/** 02 REQ-M55, written out */
const BOUND = 2 ** 20;
const OVER = 'too many merged cells';
const weight = (r: Rect): number => (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1 + 8);
const sheetWeight = (s: Sheet): number => s.merges.reduce((n, m) => n + weight(m), 0);
const rect = (r0: number, r1: number, c0: number, c1: number): Rect => ({ r0, r1, c0, c1 });
const add = (...rects: Rect[]): Op => ({ t: 'merges.add', sheet: 's1', rects });
/** what the server decides about one operation on its own: the format, the preconditions, the limits */
const verdict = (b: Book, op: Op): string => validateOp(op) ?? precheck(b, op) ?? limitCheck(b, op) ?? 'ok';
/** one sheet `s1` of rows x cols holding these merges */
function sheetWith(rows: number, cols: number, merges: Rect[] = []): Book {
    const b = book(1, rows, cols);
    b.sheets.get('s1')!.merges = merges.map((m) => ({ ...m }));
    return b;
}
const raw = (id: string, rows: number, cols: number, merges: Rect[], name = `New ${id}`) =>
    sheetToRaw(extractSheet({ name, rowCount: rows, columnCount: cols, mergeData: merges.map((m) => ({ startRow: m.r0, endRow: m.r1, startColumn: m.c0, endColumn: m.c1 })) } as never), id);
const insertSheet = (id: string, r: ReturnType<typeof raw>, index = 1): Op => ({ t: 'sheet.insert', sheet: id, index, raw: r }) as Op;

describe('REQ-M55: the weight of the merges of a sheet is bounded (LIM-199)', () => {
    it('a merge weighs its rows times its columns plus eight; the bound is 2^20; this is transform version 8', () => {
        expect(MAX_MERGE_WEIGHT).toBe(BOUND);
        expect(OT_VERSION).toBe(8);
        for (const r of [rect(0, 0, 0, 1), rect(0, 0, 0, 16_383), rect(0, 1_048_575, 0, 0), rect(0, 1023, 0, 1015), rect(5, 9, 3, 3)]) expect(mergeWeight(r), JSON.stringify(r)).toBe(weight(r));
        // one whole row weighs 16 392: 63 of them fit, 64 do not
        expect([63 * weight(rect(0, 0, 0, 16_383)) <= BOUND, 64 * weight(rect(0, 0, 0, 16_383)) <= BOUND]).toEqual([true, false]);
    });

    const cases: [string, Book, Op, string][] = [
        ['a merge of weight exactly 2^20 (1 024 rows x 1 016 columns)', sheetWith(1100, 1100), add(rect(0, 1023, 0, 1015)), 'ok'],
        ['one row more', sheetWith(1100, 1100), add(rect(0, 1024, 0, 1015)), OVER],
        ['one column more', sheetWith(1100, 1100), add(rect(0, 1023, 0, 1016)), OVER],
        ['two rectangles of one operation, each within the bound, together over it', sheetWith(2100, 1100), add(rect(0, 599, 0, 1015), rect(1000, 1599, 0, 1015)), OVER],
        ['the whole of the largest sheet (B\'s p13c: 81 characters)', sheetWith(1_048_576, 16_384), add(rect(0, 1_048_575, 0, 16_383)), OVER],
        ['a whole column of the largest sheet', sheetWith(1_048_576, 16_384), add(rect(0, 1_048_575, 0, 0)), OVER],
        ['116 508 rows of one column (weight 1 048 572)', sheetWith(1_048_576, 16_384), add(rect(0, 116_507, 0, 0)), 'ok'],
        ['116 509 rows of one column', sheetWith(1_048_576, 16_384), add(rect(0, 116_508, 0, 0)), OVER],
        ['63 whole rows in one merge', sheetWith(100, 16_384), add(rect(0, 62, 0, 16_383)), 'ok'],
        ['64 whole rows in one merge', sheetWith(100, 16_384), add(rect(0, 63, 0, 16_383)), OVER],
        ['a 64th whole row next to 63', sheetWith(100, 16_384, Array.from({ length: 63 }, (_, i) => rect(i, i, 0, 16_383))), add(rect(70, 70, 0, 16_383)), OVER],
        ['next to 63 whole rows, a merge that fills the bound exactly', sheetWith(100, 16_384, Array.from({ length: 63 }, (_, i) => rect(i, i, 0, 16_383))), add(rect(70, 70, 0, BOUND - 63 * 16_392 - 8 - 1)), 'ok'],
        ['next to 63 whole rows, one cell more than that', sheetWith(100, 16_384, Array.from({ length: 63 }, (_, i) => rect(i, i, 0, 16_383))), add(rect(70, 70, 0, BOUND - 63 * 16_392 - 8)), OVER],
        // growing a merge: an insertion strictly inside its rows (columns) grows it (02 §4.5)
        ['rows.insert inside a merge of weight 2^20', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'rows.insert', sheet: 's1', at: 5, n: 1 }, OVER],
        ['rows.insert at its last row (inside)', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'rows.insert', sheet: 's1', at: 1023, n: 1 }, OVER],
        ['rows.insert at its first row (moves it)', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'rows.insert', sheet: 's1', at: 0, n: 7 }, 'ok'],
        ['rows.insert below it', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'rows.insert', sheet: 's1', at: 1024, n: 7 }, 'ok'],
        ['cols.insert inside it', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'cols.insert', sheet: 's1', at: 3, n: 1 }, OVER],
        ['cols.insert right of it', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'cols.insert', sheet: 's1', at: 1016, n: 50 }, 'ok'],
        // the weight an insertion adds, exactly: a row of the merge's columns plus eight, a column of its rows
        ['rows.insert of one row inside a merge one row under the bound (adds 1 016 + 8: exactly 2^20)', sheetWith(1100, 1100, [rect(0, 1022, 0, 1015)]), { t: 'rows.insert', sheet: 's1', at: 7, n: 1 }, 'ok'],
        ['cols.insert of one column inside a merge one column under the bound (adds 1 024: exactly 2^20)', sheetWith(1100, 1100, [rect(0, 1023, 0, 1014)]), { t: 'cols.insert', sheet: 's1', at: 7, n: 1 }, 'ok'],
        ['cols.insert of two columns there', sheetWith(1100, 1100, [rect(0, 1023, 0, 1014)]), { t: 'cols.insert', sheet: 's1', at: 7, n: 2 }, OVER],
        ['the brief\'s two whole rows and a million rows inserted between them', sheetWith(10, 16_384, [rect(0, 1, 0, 16_383)]), { t: 'rows.insert', sheet: 's1', at: 1, n: 1_000_000 }, OVER],
        ['two whole rows and 61 rows inserted between them (63 whole rows)', sheetWith(10, 16_384, [rect(0, 1, 0, 16_383)]), { t: 'rows.insert', sheet: 's1', at: 1, n: 61 }, 'ok'],
        ['two whole rows and 62 rows inserted between them', sheetWith(10, 16_384, [rect(0, 1, 0, 16_383)]), { t: 'rows.insert', sheet: 's1', at: 1, n: 62 }, OVER],
        ['an insertion inside a small merge on a sheet with room', sheetWith(3000, 100, [rect(0, 9, 0, 9)]), { t: 'rows.insert', sheet: 's1', at: 5, n: 2000 }, 'ok'],
        // a new sheet: what its raw holds
        ['sheet.insert whose raw holds a merge over the bound', book(1), insertSheet('n', raw('n', 1100, 1100, [rect(0, 1024, 0, 1015)])), OVER],
        ['sheet.insert whose raw holds merges of weight exactly 2^20', book(1), insertSheet('n', raw('n', 1100, 1100, [rect(0, 511, 0, 1015), rect(512, 1023, 0, 1015)])), 'ok'],
        // removing never makes a sheet weigh more
        ['merges.remove at the bound', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1023, 0, 1015)] }, 'ok'],
        ['rows.remove inside a merge at the bound', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'rows.remove', sheet: 's1', at: 3, n: 2 }, 'ok'],
        ['rows.move of a block out of a merge at the bound', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'rows.move', sheet: 's1', from: 3, n: 2, to: 1050 }, 'ok'],
        ['cols.move of a merge at the bound as a whole', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'cols.move', sheet: 's1', from: 0, n: 1016, to: 1100 }, 'ok'],
        ['a cell inside a merge at the bound', sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]), { t: 'cells.set', sheet: 's1', cells: { 5: { 5: { c: { v: 1, t: 2 } } } } } as Op, 'ok'],
    ];
    for (const [name, S, op, want] of cases) {
        it(name, () => {
            const got = verdict(S, op);
            expect(got).toBe(want);
            // the state the operation makes, when admitted, is within the bound; when refused for the bound, over it
            if (got === 'ok' || got === OVER) {
                const next = after(S, op);
                const id = (op as { sheet: string }).sheet;
                expect(sheetWeight(next.sheets.get(id)!) <= BOUND, `the weight after ${op.t}`).toBe(got === 'ok');
            }
        });
    }

    it('a sheet that is not there: the limit says nothing (the preconditions refuse it)', () => {
        expect(limitCheck(book(1), { t: 'merges.add', sheet: 'ghost', rects: [rect(0, 1_048_575, 0, 16_383)] })).toBe(null);
        expect(limitCheck(book(1), { t: 'rows.insert', sheet: 'ghost', at: 1, n: 5 })).toBe(null);
    });

    it('a duplicated sheet is within the bound by construction: the raw of a sheet within it, inserted again', () => {
        const S = sheetWith(1100, 16_384, [...Array.from({ length: 30 }, (_, i) => rect(2 * i, 2 * i, 0, 16_383)), rect(100, 611, 0, 999)]);
        expect(sheetWeight(S.sheets.get('s1')!)).toBeLessThanOrEqual(BOUND);
        expect(verdict(S, insertSheet('copy', { ...sheetToRaw(S.sheets.get('s1')!, 'copy'), name: 'Tab1 (2)' }))).toBe('ok');
    });
});

describe('REQ-M55 / REQ-M45: where the bound is judged', () => {
    it('after the size limits: too many rows, too many sheets, counts out of range are said first', () => {
        const S = sheetWith(1_048_570, 100, [rect(0, 1_048_000, 0, 0)]);
        expect(verdict(S, { t: 'rows.insert', sheet: 's1', at: 5, n: 10 })).toBe('too many rows');
        const big = raw('n', 1100, 1100, [rect(0, 1024, 0, 1015)]);
        expect(limitCheck(book(1), insertSheet('n', { ...big, rowCount: 0 }))).toBe('sheet row count out of range');
        const full = book(256, 1, 1);
        expect(limitCheck(full, insertSheet('n', big))).toBe('too many sheets');
    });

    it('after the work budget: an operation the budget turns down never reads the merges of its sheet; one it admits does', () => {
        const S = sheetWith(5000, 100);
        const list = Array.from({ length: 2000 }, (_, i) => rect(2 * i, 2 * i, 0, 1));
        let reads = 0;
        S.sheets.get('s1')!.merges = new Proxy(list, {
            get(t, k, r) {
                if (typeof k === 'string' && /^\d+$/.test(k)) reads++;
                return Reflect.get(t, k, r) as unknown;
            },
        });
        const one = add(rect(1, 1, 0, 1));
        expect(limitCheck(S, one, { work: MAX_APPLY_WORK })).toBe('too many cells, rows and merges moved by one changeset');
        expect(limitCheck(S, { t: 'rows.insert', sheet: 's1', at: 3, n: 1 }, { work: MAX_APPLY_WORK })).toBe('too many cells, rows and merges moved by one changeset');
        expect(reads).toBe(0);
        expect(limitCheck(S, one, { work: 0 })).toBe(null);
        expect(reads, 'the sum over the merges of the sheet').toBeGreaterThanOrEqual(2000);
    });

    it('before the overlap of merges (REQ-M45): an operation over the bound that also overlaps a merge gets the bound\'s reason in tryApplyOps; precheck alone says the overlap', () => {
        const S = sheetWith(1100, 1100, [rect(0, 1, 0, 1)]);
        const big = add(rect(0, 1024, 0, 1015));
        expect(precheck(S, big)).toBe('merge overlaps an existing merge');
        expect(tryApplyOps(S, [big], limitCheck)).toMatchObject({ ok: false, index: 0, why: OVER });
        expect(tryApplyOps(S, [big])).toMatchObject({ ok: false, index: 0, why: 'merge overlaps an existing merge' });
    });

    it('REQ-M47: the work of an operation the bound refuses is the budget\'s (the budget admitted it, then the bound refused it)', () => {
        const S = sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]);
        const ins: Op = { t: 'rows.insert', sheet: 's1', at: 5, n: 1 };
        const usage = { work: 0 };
        expect(limitCheck(S, ins, usage)).toBe(OVER);
        // the merges of the sheet and the copy of the book's map of its one sheet (REQ-M51)
        expect(usage.work).toBe(applyWork(S, ins) + 1);
    });

    it('in a changeset, each operation is judged on the state the ones before it made', () => {
        const S = sheetWith(3000, 1100, [rect(0, 1023, 0, 1015)]);
        const second = add(rect(1100, 1101, 0, 0));
        // removing the merge first makes room
        expect(tryApplyOps(S, [{ t: 'merges.remove', sheet: 's1', rects: [rect(0, 1023, 0, 1015)] }, second], limitCheck).ok).toBe(true);
        expect(tryApplyOps(S, [second], limitCheck)).toMatchObject({ ok: false, index: 0, why: OVER });
        // two merges, each within the bound with room, together over it: the second is refused
        const T = sheetWith(3000, 1100);
        expect(tryApplyOps(T, [add(rect(0, 599, 0, 1015)), add(rect(1000, 1599, 0, 1015))], limitCheck)).toMatchObject({ ok: false, index: 1, why: OVER });
        // growing a merge to exactly the bound, then once more
        const U = sheetWith(3000, 1100, [rect(0, 1000, 0, 1015)]);
        const grow: Op = { t: 'rows.insert', sheet: 's1', at: 3, n: 23 };
        expect(tryApplyOps(U, [grow], limitCheck).ok).toBe(true);
        expect(tryApplyOps(U, [grow, { t: 'rows.insert', sheet: 's1', at: 3, n: 1 }], limitCheck)).toMatchObject({ ok: false, index: 1, why: OVER });
    });

    it('log replay and the clients do not judge it: tryApplyOps without the limits applies what limitCheck refuses (REQ-S3, 07 REQ-C13)', () => {
        const S = sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]);
        const ops: Op[] = [{ t: 'rows.insert', sheet: 's1', at: 5, n: 1 }, add(rect(1050, 1051, 0, 0))];
        expect(tryApplyOps(S, ops, limitCheck)).toMatchObject({ ok: false, index: 0, why: OVER });
        const replayed = tryApplyOps(S, ops);
        expect(replayed.ok).toBe(true);
        expect(replayed.ok && sheetWeight(replayed.book.sheets.get('s1')!)).toBe(1025 * 1024 + 2 * 9);
    });
});

describe('REQ-M56: a document beyond the bound opens as it is, can be edited, and is never grown (LIM-199)', () => {
    /** a workbook whose sheet s1 holds a merge of weight 1 500 x 1 508, beyond the bound; s2 is small */
    function legacy(): Book {
        const mergeData = [{ startRow: 0, endRow: 1499, startColumn: 0, endColumn: 1499 }, { startRow: 1700, endRow: 1700, startColumn: 0, endColumn: 9 }];
        return normalizeBook(extractBook({ sheets: { s1: { name: 'Old', rowCount: 2000, columnCount: 2000, mergeData }, s2: { name: 'Small', rowCount: 10, columnCount: 10 } }, sheetOrder: ['s1', 's2'] } as never));
    }

    it('extraction and a stored snapshot keep the merges as they are (no clipping, nothing dropped)', () => {
        const L = legacy();
        expect(L.sheets.get('s1')!.merges).toEqual([rect(0, 1499, 0, 1499), rect(1700, 1700, 0, 9)]);
        expect(sheetWeight(L.sheets.get('s1')!)).toBe(1500 * 1508 + 18);
        expect(bookFromJson(bookToJson(L)).sheets.get('s1')!.merges).toEqual(L.sheets.get('s1')!.merges);
    });

    it('every operation that does not make the sheet weigh more is admitted; every one that does is refused', () => {
        const L = legacy();
        const got = (op: Op) => verdict(L, op);
        expect(got({ t: 'cells.set', sheet: 's1', cells: { 1800: { 0: { c: { v: 1, t: 2 } } } } } as Op)).toBe('ok');
        expect(got({ t: 'rows.remove', sheet: 's1', at: 10, n: 5 }), 'shrinks, still beyond').toBe('ok');
        expect(got({ t: 'rows.insert', sheet: 's1', at: 0, n: 5 }), 'above every merge').toBe('ok');
        expect(got({ t: 'rows.insert', sheet: 's1', at: 1800, n: 5 }), 'below every merge').toBe('ok');
        expect(got({ t: 'cols.insert', sheet: 's1', at: 1500, n: 5 }), 'right of the big merge, inside no merge').toBe('ok');
        expect(got({ t: 'rows.move', sheet: 's1', from: 1800, n: 2, to: 1900 })).toBe('ok');
        expect(got({ t: 'merges.remove', sheet: 's1', rects: [rect(1700, 1700, 0, 9)] })).toBe('ok');
        expect(got({ t: 'merges.add', sheet: 's2', rects: [rect(0, 1, 0, 1)] }), 'another sheet').toBe('ok');
        expect(got({ t: 'rows.insert', sheet: 's1', at: 7, n: 1 })).toBe(OVER);
        expect(got({ t: 'cols.insert', sheet: 's1', at: 5, n: 1 })).toBe(OVER);
        expect(got({ t: 'merges.add', sheet: 's1', rects: [rect(1800, 1800, 0, 1)] }), 'two cells more').toBe(OVER);
        expect(got(insertSheet('copy', { ...sheetToRaw(L.sheets.get('s1')!, 'copy'), name: 'Old (2)' }, 2)), 'its copy').toBe(OVER);
        // once the big merge is gone the sheet grows again
        const removed = after(L, { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1499, 0, 1499)] });
        expect(verdict(removed, { t: 'merges.add', sheet: 's1', rects: [rect(1800, 1800, 0, 1)] })).toBe('ok');
    });
});

describe('LIM-200 / 03 T-2: the bound is a limit, not a precondition: of two concurrent operations that cross it together, the later one is refused', () => {
    it('a rows.insert inside a merge and a merges.add elsewhere, each admitted alone: whichever the server orders second is refused, transformed or not; transform is unchanged', () => {
        const S = sheetWith(3000, 1100, [rect(0, 999, 0, 999)]);
        const A: Op = { t: 'rows.insert', sheet: 's1', at: 500, n: 40 };
        const B: Op = add(rect(2000, 2099, 0, 1));
        expect([verdict(S, A), verdict(S, B)]).toEqual(['ok', 'ok']);
        // A first: B transformed against A (its rows move by 40) is refused
        const r = transform(A, B);
        const SA = after(S, A);
        expect(r.b1).toEqual([add(rect(2040, 2139, 0, 1))]);
        expect(tryApplyOps(SA, r.b1!, limitCheck)).toMatchObject({ ok: false, index: 0, why: OVER });
        // B first: A transformed against B (unchanged) is refused
        const SB = after(S, B);
        expect(r.a1).toEqual([A]);
        expect(tryApplyOps(SB, r.a1!, limitCheck)).toMatchObject({ ok: false, index: 0, why: OVER });
        // T-0 still holds for the pair: the bound changes no transform
        expect(bookToJson(after(SA, ...r.b1!))).toEqual(bookToJson(after(SB, ...r.a1!)));
    });

    it('T-S1c grows a concurrent merges.add whose rows an insertion falls inside: the grown rectangle is what the server judges', () => {
        const S = sheetWith(3000, 1100);
        const ins: Op = { t: 'rows.insert', sheet: 's1', at: 50, n: 1000 };
        const merge = add(rect(0, 99, 0, 999));
        const r = transform(ins, merge);
        expect(r.b1).toEqual([add(rect(0, 1099, 0, 999))]);
        expect(verdict(S, merge)).toBe('ok');
        expect(tryApplyOps(after(S, ins), r.b1!, limitCheck)).toMatchObject({ ok: false, index: 0, why: OVER });
    });
});

describe('LIM-201: the bound is per sheet, and it weighs the cells and rows Univer caches, not the merges themselves', () => {
    it('every sheet of a document may be at the bound; 104 857 merges of two cells fit on one sheet, one more does not', () => {
        const S = book(3, 200_000, 16_384);
        // s1 and s2: 63 whole rows each, 63 x 16 392 = 1 032 696
        for (const id of ['s1', 's2']) S.sheets.get(id)!.merges = Array.from({ length: 63 }, (_, i) => rect(2 * i, 2 * i, 0, 16_383));
        // s3: merges of two cells, each weighing 1 x (2 + 8) = 10
        S.sheets.get('s3')!.merges = Array.from({ length: 104_857 }, (_, i) => rect(i, i, 0, 1));
        expect(['s1', 's2', 's3'].map((id) => sheetWeight(S.sheets.get(id)!))).toEqual([1_032_696, 1_032_696, 1_048_570]);
        // the other sheets' weight does not count: s2 grows as s1 would
        expect(verdict(S, { t: 'merges.add', sheet: 's2', rects: [rect(200, 200, 0, 999)] })).toBe('ok');
        expect(verdict(S, { t: 'merges.add', sheet: 's2', rects: [rect(200, 200, 0, 16_383)] })).toBe(OVER);
        // the merges themselves are not weighed: one more merge of two cells on s3 crosses by 4, nothing else counts
        expect(verdict(S, { t: 'merges.add', sheet: 's3', rects: [rect(150_000, 150_000, 0, 1)] })).toBe(OVER);
        const less = after(S, { t: 'merges.remove', sheet: 's3', rects: [rect(0, 0, 0, 1)] });
        expect(verdict(less, { t: 'merges.add', sheet: 's3', rects: [rect(150_000, 150_000, 0, 1)] })).toBe('ok');
    });
});

describe('INV-M7: from a state within the bound, every operation the server admits leaves every sheet within it; the verdict is exact', () => {
    /** how big a span to take: small, medium or large against the sheet */
    function span(rng: Rng, max: number): number {
        const size = weighted(rng, [[10, 3], [300, 3], [2500, 2]] as const);
        return rng.int(1, Math.min(size, max));
    }
    function genRect(rng: Rng, s: Sheet): Rect {
        const h = span(rng, s.rowCount);
        const w = Math.max(h === 1 ? 2 : 1, span(rng, s.colCount));
        const r0 = rng.int(0, s.rowCount - h);
        const c0 = rng.int(0, Math.max(0, s.colCount - w));
        return rect(r0, r0 + h - 1, c0, Math.min(s.colCount - 1, c0 + w - 1));
    }
    /** an index inside a merge of the sheet when it has one (an insertion there grows it), else anywhere */
    function inside(rng: Rng, s: Sheet, rows: boolean): number {
        const m = s.merges.length && rng.int(0, 3) > 0 ? pick(rng, s.merges) : undefined;
        const [a, b] = m ? (rows ? [m.r0, m.r1] : [m.c0, m.c1]) : [0, (rows ? s.rowCount : s.colCount) - 1];
        return rng.int(Math.min(a + 1, b), b);
    }
    function genOp(rng: Rng, b: Book, next: { id: number }): Op {
        const id = pick(rng, b.order);
        const s = b.sheets.get(id)!;
        const kind = weighted(rng, [['add', 6], ['remove', 2], ['rows.insert', 4], ['cols.insert', 3], ['rows.remove', 1], ['cols.remove', 1], ['rows.move', 1], ['cols.move', 1], ['sheet', b.order.length < 5 ? 2 : 0]] as const);
        switch (kind) {
            case 'add':
                return { t: 'merges.add', sheet: id, rects: Array.from({ length: rng.int(1, 3) }, () => genRect(rng, s)) };
            case 'remove':
                return s.merges.length ? { t: 'merges.remove', sheet: id, rects: [{ ...pick(rng, s.merges) }] } : { t: 'merges.add', sheet: id, rects: [genRect(rng, s)] };
            case 'rows.insert':
                return { t: 'rows.insert', sheet: id, at: inside(rng, s, true), n: span(rng, 400) };
            case 'cols.insert':
                return { t: 'cols.insert', sheet: id, at: inside(rng, s, false), n: span(rng, 200) };
            case 'rows.remove': {
                const n = rng.int(1, Math.min(50, s.rowCount - 1));
                return { t: 'rows.remove', sheet: id, at: rng.int(0, s.rowCount - n), n };
            }
            case 'cols.remove': {
                const n = rng.int(1, Math.min(50, s.colCount - 1));
                return { t: 'cols.remove', sheet: id, at: rng.int(0, s.colCount - n), n };
            }
            case 'rows.move':
            case 'cols.move': {
                const count = kind === 'rows.move' ? s.rowCount : s.colCount;
                const n = rng.int(1, Math.min(100, count));
                return { t: kind, sheet: id, from: rng.int(0, count - n), n, to: rng.int(0, count) } as Op;
            }
            default: {
                const nid = `n${next.id++}`;
                // a copy of a sheet, or a new sheet with merges of its own
                if (rng.int(0, 1)) return insertSheet(nid, { ...sheetToRaw(s, nid), name: `Copy ${nid}` }, rng.int(0, b.order.length));
                const fresh = extractSheet({ name: `Fresh ${nid}`, rowCount: 3000, columnCount: 3000 });
                return insertSheet(nid, raw(nid, 3000, 3000, Array.from({ length: rng.int(1, 3) }, () => genRect(rng, fresh)), `Fresh ${nid}`), rng.int(0, b.order.length));
            }
        }
    }

    const RUNS = Number(process.env.MERGE_BOUND_RUNS ?? 300);
    it(`${RUNS} random runs of 40 operations on sheets of 3 000 x 3 000 (the whole sheet weighs 9 million)`, () => {
        const counts = { judged: 0, admitted: 0, refused: 0, merges: 0, inserts: 0, sheets: 0 };
        for (let run = 0; run < RUNS; run++) {
            const rng = seeded(20261214 + run);
            let b = book(2, 3000, 3000);
            const next = { id: 0 };
            for (let step = 0; step < 40; step++) {
                const op = genOp(rng, b, next);
                if (validateOp(op) || precheck(b, op)) continue;
                counts.judged++;
                // the reference: apply it to a copy and weigh the sheet before and after
                const id = (op as { sheet: string }).sheet;
                const before = b.sheets.has(id) ? sheetWeight(b.sheets.get(id)!) : 0;
                const copy = cloneBook(b);
                const nextState = after(copy, op);
                const afterW = nextState.sheets.has(id) ? sheetWeight(nextState.sheets.get(id)!) : 0;
                const want = afterW > before && afterW > BOUND;
                const why = limitCheck(b, op);
                expect(why === OVER, `run ${run} step ${step}: ${JSON.stringify(op).slice(0, 300)}: ${before} -> ${afterW}, limitCheck says ${why}`).toBe(want);
                expect(why === null || why === OVER, `run ${run} step ${step}: ${why}`).toBe(true);
                const r = tryApplyOps(b, [op], limitCheck);
                expect(r.ok).toBe(!want);
                if (!r.ok) {
                    counts.refused++;
                    if (op.t === 'merges.add') counts.merges++;
                    else if (op.t === 'sheet.insert') counts.sheets++;
                    else counts.inserts++;
                    continue;
                }
                counts.admitted++;
                b = r.book;
                for (const sid of b.order) expect(sheetWeight(b.sheets.get(sid)!), `INV-M7, run ${run} step ${step}, sheet ${sid}`).toBeLessThanOrEqual(BOUND);
            }
        }
        // each way of crossing the bound was tried
        expect(counts.merges, JSON.stringify(counts)).toBeGreaterThan(0);
        expect(counts.inserts, JSON.stringify(counts)).toBeGreaterThan(0);
        expect(counts.sheets, JSON.stringify(counts)).toBeGreaterThan(0);
        expect(counts.admitted).toBeGreaterThan(counts.refused);
    });
});
