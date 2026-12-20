/**
 * Family "complexity" (6 fixed bugs): what the state's size could make expensive is bounded, deterministically.
 *
 * - rectangles: `intersectingFlags` gives the pairwise answer (02 REQ-M44) and reads each rectangle a bounded number of
 *   times, O((m + n) log(m + n)), however few of them meet; `merges.remove` finds its rectangles by binary search,
 *   O(k log n) reads (02 §4.6, REQ-M44); the reads are counted through proxies, not timed;
 * - the order of the checks (REQ-M45): an operation the budget turns down reads no merge, a `merges.add` both over the
 *   bound and overlapping is refused for the bound, one the bound refuses has been charged its work (REQ-M47's W), and a
 *   column operation's `applyWork` under a cap counts at most the cap and one row;
 * - the weight of a sheet's merges (REQ-M55, REQ-M56, INV-M7): for every operation `precheck` accepts, `limitCheck`
 *   refuses it for the bound exactly when it raises the sheet's weight past MAX_MERGE_WEIGHT (a sheet.insert: when the
 *   new sheet weighs more), on sheets drawn about the bound, under it and over it;
 * - index maps (REQ-M50): an IndexMap behaves as a Map with the same entries across changes of the salt (copies and
 *   remaps keep their source's), stores its keys XORed with its salt, and the states of extraction, cloning, applying
 *   and diffing are made of them;
 * - `foldName` keeps no buffer of a long string's size (02 REQ-M49, R10T-QB4), measured as retained array buffers
 *   after a collection.
 *
 * PROPS_SEED changes the seed, PROPS_RUNS scales the runs (harness.ts).
 */
import type { Book, JsonObject, Op, Rect, Sheet } from '../../src/index';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { genBook, genOp, wildSheet } from '../../../testkit/src/gen';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { chance, pick, type Rng } from '../../../testkit/src/rng';
import {
    applyOp, applyWork, bookFromJson, bookToJson, cloneBook, compareRect, diffBook, extractBook, extractSheet, foldName, IndexMap, indexKeySalt, intersectingFlags,
    limitCheck, MAX_APPLY_WORK, precheck, seedIndexKeys, sheetToRaw, tryApplyOps,
} from '../../src/index';

const SEED = propsSeed(20261224);

/** 02 REQ-M55: the bound and the weight of a row. */
const MAX_WEIGHT = 1_048_576;
const ROW_WEIGHT = 8;
const TOO_MANY = 'too many merged cells';

const meets = (a: Rect, b: Rect): boolean => a.r0 <= b.r1 && b.r0 <= a.r1 && a.c0 <= b.c1 && b.c0 <= a.c1;

/** Proxies of `xs` that count every property read. */
function counted<T extends object>(xs: readonly T[]): { list: T[]; reads: () => number; reset: () => void } {
    let n = 0;
    const handler: ProxyHandler<T> = {
        get(t, p, r) {
            n++;
            return Reflect.get(t, p, r) as unknown;
        },
    };
    return { list: xs.map((x) => new Proxy(x, handler)), reads: () => n, reset: () => (n = 0) };
}

// ---------------------------------------------------------------------------------------------------------------
// Rectangles
// ---------------------------------------------------------------------------------------------------------------

function rect(rng: Rng, span: number, at: number): Rect {
    const r0 = rng.int(0, at);
    const c0 = rng.int(0, at);
    return { r0, r1: r0 + rng.int(0, span), c0, c1: c0 + rng.int(0, span) };
}

describe(`complexity: rectangles (seed ${SEED})`, () => {
    it('REQ-M44: intersectingFlags gives, for every rectangle, whether it meets one of the other group (or another of its own), as the pairwise test does: spans up to 70 000, edges that touch, any order', () => {
        check(
            SEED,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const span = pick(rng, [0, 1, 3, 70_000]);
                const at = pick(rng, [4, 30, 200_000]);
                const a = Array.from({ length: rng.int(0, 60) }, () => rect(rng, span, at));
                const b = Array.from({ length: rng.int(0, 60) }, () => rect(rng, span, at));
                // shared edges: a rectangle that starts on the row (column) another ends on
                for (let i = 0; i < 8 && a.length && b.length; i++) {
                    const p = pick(rng, a);
                    const q = pick(rng, b);
                    if (chance(rng, 1, 2)) q.r0 = Math.min(q.r1, p.r1);
                    else q.c0 = Math.min(q.c1, p.c1);
                }
                if (chance(rng, 1, 2)) a.sort(compareRect);
                const cross = intersectingFlags(a, b);
                const self = intersectingFlags(a, null);
                for (let i = 0; i < a.length; i++) {
                    const wantCross = b.some((q) => meets(a[i]!, q));
                    const wantSelf = a.some((q, j) => j !== i && meets(a[i]!, q));
                    holds(cross[i] === wantCross, 'REQ-M44', () => `${show(a[i])} against ${show(b)}: ${cross[i]}`);
                    holds(self[i] === wantSelf, 'REQ-M44', () => `${show(a[i])} within ${show(a)}: ${self[i]}`);
                }
            })
        );
    });

    it('REQ-M44: intersectingFlags reads each rectangle O(log(m + n)) times on the whole, between two groups and within one, when few of them meet (counted reads, not time)', () => {
        check(
            SEED + 1,
            12,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const m = rng.int(300, 900);
                const n = rng.int(300, 900);
                // far apart: a rectangle meets another rarely, so a pairwise scan finds no early answer
                const a = counted(Array.from({ length: m }, () => rect(rng, rng.int(0, 3), 5_000_000)));
                const b = counted(Array.from({ length: n }, () => rect(rng, rng.int(0, 3), 5_000_000)));
                if (chance(rng, 1, 2)) a.list.sort(compareRect);
                a.reset();
                b.reset();
                intersectingFlags(a.list, b.list);
                const cross = a.reads() + b.reads();
                a.reset();
                intersectingFlags(a.list, null);
                const self = a.reads();
                const log = Math.ceil(Math.log2(m + n + 2));
                holds(cross <= 8 * (m + n) * log, 'REQ-M44', () => `${cross} reads of ${m} + ${n} rectangles between the groups (bound ${8 * (m + n) * log})`);
                holds(self <= 8 * m * log, 'REQ-M44', () => `${self} reads of ${m} rectangles within the group (bound ${8 * m * log})`);
            })
        );
    });

    it('REQ-M44 / §4.6: precheck and applyOp find the rectangles of a merges.remove by binary search: O(k log n) reads of the n merges for k rectangles (counted reads)', () => {
        check(
            SEED + 2,
            20,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const n = rng.int(2000, 6000);
                const k = rng.int(50, 300);
                const merges: Rect[] = [];
                for (let i = 0; i < n; i++) {
                    const r0 = 2 * i;
                    const c0 = rng.int(0, 5);
                    merges.push({ r0, r1: r0 + rng.int(0, 1), c0, c1: c0 + 1 });
                }
                const book = extractBook({ sheets: { s1: { name: 'S', rowCount: 2 * n + 2, columnCount: 10 } } });
                const c = counted(merges);
                const sheet = book.sheets.get('s1')!;
                sheet.merges = c.list;
                // k distinct merges: the first k of a shuffle (a draw shrunk to 0 leaves the order as it is)
                const order = Array.from({ length: n }, (_, i) => i);
                for (let i = 0; i < k; i++) {
                    const j = rng.int(i, n - 1);
                    [order[i], order[j]] = [order[j]!, order[i]!];
                }
                const picked = order.slice(0, k);
                const op: Op = { t: 'merges.remove', sheet: 's1', rects: picked.map((i) => ({ ...merges[i]! })) };
                c.reset();
                holds(precheck(book, op) === null, 'generator', () => `refused: ${precheck(book, op)}`);
                applyOp(book, op);
                const reads = c.reads();
                const bound = 16 * k * (Math.ceil(Math.log2(n)) + 2);
                holds(reads <= bound, 'REQ-M44', () => `${reads} reads of ${n} merges to remove ${k} (bound ${bound})`);
                holds(book.sheets.get('s1')!.merges.length === n - k, 'REQ-M44', () => `${book.sheets.get('s1')!.merges.length} merges left of ${n} after removing ${k}`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The order of the checks
// ---------------------------------------------------------------------------------------------------------------

const BUDGET = 'too many cells, rows and merges moved by one changeset';

/** A sheet of `rows` rows with up to `cols` cells each, and `merges` merges of 2 x 2 on the rows below them. */
function cellBook(rng: Rng, rows: number, cols: number, merges: number): Book {
    const cellData: JsonObject = {};
    for (let r = 0; r < rows; r++) {
        const row: JsonObject = {};
        for (let c = rng.int(1, cols); c > 0; c--) row[String(rng.int(0, cols - 1))] = { v: 1, t: 2 };
        cellData[String(r)] = row;
    }
    const mergeData = Array.from({ length: merges }, (_, i) => ({ startRow: rows + 3 * i, endRow: rows + 3 * i + 1, startColumn: 0, endColumn: 1 }));
    return extractBook({ sheets: { s1: { name: 'S', rowCount: rows + 3 * merges + 3, columnCount: cols + 4, cellData, mergeData } } });
}

describe(`complexity: the order of the checks (seed ${SEED})`, () => {
    it('REQ-M45 / REQ-M55: with the budget spent, limitCheck refuses a merges.add, rows.insert or cols.insert for the budget and reads no merge; one the budget admits and the bound refuses has been charged its work', () => {
        check(
            SEED + 3,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = cellBook(rng, rng.int(1, 20), rng.int(1, 6), rng.int(1, 40));
                const sheet = book.sheets.get('s1')!;
                const c = counted(sheet.merges);
                sheet.merges = c.list;
                const big = rng.int(1100, 2000);
                const op = pick<Op>(rng, [
                    { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: 0, c0: 0, c1: 1 }] },
                    { t: 'rows.insert', sheet: 's1', at: sheet.rowCount - 2 - 3 * rng.int(0, 3), n: rng.int(1, 5) },
                    { t: 'cols.insert', sheet: 's1', at: 1, n: rng.int(1, 5) },
                ]);
                c.reset();
                const spent = { work: MAX_APPLY_WORK - rng.int(0, Math.max(0, applyWork(book, op) - 1)) };
                const why = limitCheck(book, op, spent);
                holds(why === BUDGET, 'REQ-M45', () => `with ${spent.work} of the budget spent, ${show(op)} gave ${show(why)}`);
                holds(c.reads() === 0, 'REQ-M45', () => `${show(op)}, refused for the budget, read the merges ${c.reads()} times`);
                // a merges.add over the bound: admitted by an unspent budget, refused by the bound, charged
                const heavy: Op = { t: 'merges.add', sheet: 's1', rects: [{ r0: 0, r1: big - 1, c0: 0, c1: 1000 }] };
                const wide = { ...sheet, rowCount: Math.max(sheet.rowCount, big + 1), colCount: Math.max(sheet.colCount, 1001) };
                const book2: Book = { ...book, sheets: new Map([['s1', wide as Sheet]]) };
                const usage = { work: rng.int(0, 1) };
                const before = usage.work;
                const why2 = limitCheck(book2, heavy, usage);
                holds(why2 === TOO_MANY, 'REQ-M55', () => `a merges.add of weight ${big * 1009} gave ${show(why2)}`);
                holds(usage.work - before >= applyWork(book2, heavy) && usage.work > before, 'REQ-M45 / REQ-M47', () => `refused by the bound after the budget admitted it, it was charged ${usage.work - before} (its applyWork ${applyWork(book2, heavy)})`);
            })
        );
    });

    it('REQ-M45 / REQ-M55: in tryApplyOps with limitCheck, a merges.add that both overlaps a merge and raises the weight past the bound is refused for the bound', () => {
        check(
            SEED + 4,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const rows = rng.int(1100, 3000);
                const book = extractBook({ sheets: { s1: { name: 'S', rowCount: rows + 10, columnCount: 2000, mergeData: [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }] } } });
                const cols = Math.ceil(MAX_WEIGHT / rows) + rng.int(0, 50);
                const op: Op = { t: 'merges.add', sheet: 's1', rects: [{ r0: rng.int(0, 1), r1: rows - 1, c0: rng.int(0, 1), c1: cols - 1 }] };
                const res = tryApplyOps(book, [op], limitCheck);
                holds(!res.ok && res.why === TOO_MANY, 'REQ-M45 / REQ-M55', () => `${show(op)} on a sheet with an overlapping merge gave ${show(res.ok ? 'accepted' : res.why)}`);
            })
        );
    });

    it('REQ-M45 / REQ-M47: a column operation\'s applyWork under a cap counts no further than the cap and one row', () => {
        check(
            SEED + 5,
            300,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const book = cellBook(rng, rng.int(5, 120), rng.int(1, 40), rng.int(0, 5));
                const sheet = book.sheets.get('s1')!;
                let cells = 0;
                let widest = 0;
                for (const row of sheet.cells.values()) {
                    cells += row.size;
                    widest = Math.max(widest, row.size);
                }
                const op = pick<Op>(rng, [
                    { t: 'cols.insert', sheet: 's1', at: rng.int(0, sheet.colCount), n: 1 },
                    { t: 'cols.remove', sheet: 's1', at: 0, n: 1 },
                    { t: 'cols.move', sheet: 's1', from: 0, n: 1, to: sheet.colCount },
                ]);
                const full = applyWork(book, op);
                const cap = rng.int(0, cells + 5);
                const got = applyWork(book, op, cap);
                if (full <= cap) holds(got === full, 'REQ-M45', () => `under a cap ${cap} at least the work ${full}: ${got}`);
                else holds(got > cap, 'REQ-M45', () => `under a cap ${cap} below the work ${full}: ${got}, not above the cap`);
                if (cells > cap) holds(got <= cap + widest, 'REQ-M45 / REQ-M47', () => `${cells} cells in rows of at most ${widest}: counted ${got} under a cap ${cap}`);
            })
        );
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The weight of a sheet's merges
// ---------------------------------------------------------------------------------------------------------------

/** 02 REQ-M55: the weight of a merge, of a sheet. */
const weight = (r: Rect): number => (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1 + ROW_WEIGHT);
const sheetWeight = (s: Sheet | undefined): number => (s ? s.merges.reduce((n, r) => n + weight(r), 0) : 0);

interface Layout {
    book: Book;
    /** the big merge of s1 */
    big: Rect;
    /** the first free row of s1, below every merge */
    free: number;
}

const COLS = 4000;

/** Merges on s1 of weight about `target`: one big merge and one-row merges below it. s2 has none. */
function layout(rng: Rng, target: number): Layout {
    const R = rng.int(200, 1000);
    const C = Math.max(2, Math.min(COLS - 20, Math.floor((target * 0.95) / R) - ROW_WEIGHT));
    const big: Rect = { r0: rng.int(0, 3), r1: 0, c0: rng.int(0, 3), c1: 0 };
    big.r1 = big.r0 + R - 1;
    big.c1 = big.c0 + C - 1;
    const rects: Rect[] = [big];
    let q = target - weight(big);
    let row = big.r1 + 2;
    while (q >= 10) {
        const w = Math.min(q - ROW_WEIGHT, COLS - 20);
        if (q - (w + ROW_WEIGHT) > 0 && q - (w + ROW_WEIGHT) < 10) {
            // leave a remainder that one more merge can take
            rects.push({ r0: row, r1: row, c0: 0, c1: w - 11 });
            q -= w - 10 + ROW_WEIGHT;
        } else {
            rects.push({ r0: row, r1: row, c0: 0, c1: w - 1 });
            q -= w + ROW_WEIGHT;
        }
        row += 2;
    }
    const range = (r: Rect): JsonObject => ({ startRow: r.r0, endRow: r.r1, startColumn: r.c0, endColumn: r.c1 });
    const book = extractBook({
        sheets: {
            s1: { name: 'A', rowCount: row + 3000, columnCount: COLS, mergeData: rects.map(range) },
            s2: { name: 'B', rowCount: 3000, columnCount: 3000 },
        },
    });
    return { book, big, free: row + 1 };
}

/** A rectangle of weight exactly `w` (>= 10) on the free rows from `row`, or one of about it when no such shape fits. */
function rectOfWeight(w: number, row: number): Rect {
    for (const h of [1, 2, 3, 4, 5, 6, 8, 10, 16, 32, 64, 128, 256, 512]) {
        if (w % h === 0 && w / h - ROW_WEIGHT >= 2 && w / h - ROW_WEIGHT <= COLS - 10) return { r0: row, r1: row + h - 1, c0: 0, c1: w / h - ROW_WEIGHT - 1 };
    }
    const h = Math.max(1, Math.ceil(w / (COLS - 10)));
    return { r0: row, r1: row + h - 1, c0: 0, c1: Math.max(1, Math.floor(w / h) - ROW_WEIGHT - 1) };
}

/** An operation about the bound for the sheet laid out: the ways REQ-M55 adds weight, and ways that add none. */
function aboutTheBound(rng: Rng, l: Layout): Op {
    const s1 = l.book.sheets.get('s1')!;
    const W = sheetWeight(s1);
    const gap = MAX_WEIGHT - W;
    const delta = rng.int(-2, 2);
    const R = l.big.r1 - l.big.r0 + 1;
    const C = l.big.c1 - l.big.c0 + 1;
    switch (rng.int(0, 9)) {
        case 0:
        case 1: {
            const w = Math.max(10, gap + delta);
            const r = rectOfWeight(w, l.free);
            if (chance(rng, 1, 3) && r.c1 - r.c0 >= 3) {
                // the same weight in two rectangles side by side
                const cut = r.c0 + rng.int(1, r.c1 - r.c0 - 2);
                return { t: 'merges.add', sheet: 's1', rects: [{ ...r, c1: cut }, { ...r, c0: cut + 1 }] };
            }
            return { t: 'merges.add', sheet: 's1', rects: [r] };
        }
        case 2: {
            const per = C + ROW_WEIGHT;
            const n = Math.max(1, Math.floor(gap / per) + rng.int(0, 1));
            const at = pick(rng, [l.big.r0, l.big.r0 + 1, l.big.r1, l.big.r1 + 1, l.big.r0 + rng.int(1, R - 1), l.free]);
            return { t: 'rows.insert', sheet: 's1', at, n };
        }
        case 3: {
            const n = Math.max(1, Math.min(10_000, Math.floor(gap / R) + rng.int(0, 1)));
            const at = pick(rng, [l.big.c0, l.big.c0 + 1, l.big.c1, l.big.c1 + 1, l.big.c0 + rng.int(1, C - 1), COLS]);
            return { t: 'cols.insert', sheet: 's1', at, n };
        }
        case 4: {
            // a new sheet of its own weight about the bound (and of an area under it)
            const h = rng.int(900, 1100);
            const w = Math.max(2, Math.floor((MAX_WEIGHT + delta * rng.int(0, 3000)) / h) - ROW_WEIGHT);
            const raw = sheetToRaw(extractSheet({ name: `N${rng.int(0, 999)}`, rowCount: h + 2, columnCount: w + 2, mergeData: [{ startRow: 0, endRow: h - 1, startColumn: 0, endColumn: w - 1 }] }), 'n1');
            return { t: 'sheet.insert', sheet: 'n1', index: 0, raw };
        }
        case 5: {
            // a merge over the bound on its own, on a sheet without merges
            const h = rng.int(1000, 1200);
            return { t: 'merges.add', sheet: 's2', rects: [{ r0: 0, r1: h - 1, c0: 0, c1: Math.ceil(MAX_WEIGHT / h) - ROW_WEIGHT + rng.int(-2, 2) }] };
        }
        case 6:
            // earlier operations of the case may have removed every merge
            if (s1.merges.length === 0) return { t: 'rows.insert', sheet: 's1', at: 0, n: 1 };
            return { t: 'merges.remove', sheet: 's1', rects: [{ ...s1.merges[rng.int(0, s1.merges.length - 1)]! }] };
        case 7:
            return pick<Op>(rng, [
                { t: 'rows.remove', sheet: 's1', at: l.big.r0 + rng.int(0, R - 1), n: rng.int(1, 5) },
                { t: 'cols.move', sheet: 's1', from: l.big.c0 + rng.int(0, C - 1), n: 1, to: COLS },
                { t: 'rows.move', sheet: 's1', from: l.free, n: 1, to: 0 },
            ]);
        case 8:
            return { t: 'rows.insert', sheet: 's1', at: l.free + rng.int(0, 10), n: rng.int(1, 50) };
        default:
            return { t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 1, t: 2 } } } } };
    }
}

describe(`complexity: the weight of a sheet's merges (seed ${SEED})`, () => {
    it('REQ-M55 / REQ-M56 / INV-M7: limitCheck, with and without a usage record, refuses an operation precheck accepts for the bound exactly when it raises the weight of its sheet past MAX_MERGE_WEIGHT (a sheet.insert: when the new sheet weighs more); accepted ones keep a sheet under the bound under it', () => {
        const tally = new Map<string, number>();
        check(
            SEED + 6,
            1500,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const target = pick(rng, [MAX_WEIGHT - rng.int(0, 30_000), MAX_WEIGHT + rng.int(1, 30_000), rng.int(10_000, 500_000)]);
                const l = layout(rng, target);
                for (let k = 0; k < 3; k++) {
                    const op = aboutTheBound(rng, l);
                    if (precheck(l.book, op) !== null) continue;
                    const sheetOf = op.t === 'sheet.insert' ? undefined : l.book.sheets.get((op as { sheet: string }).sheet);
                    const before = sheetWeight(sheetOf);
                    let after: number;
                    if (op.t === 'sheet.insert') after = sheetWeight(extractSheet(op.raw));
                    else {
                        const next = cloneBook(l.book);
                        applyOp(next, op);
                        after = sheetWeight(next.sheets.get((op as { sheet: string }).sheet));
                    }
                    const want = op.t === 'sheet.insert' ? after > MAX_WEIGHT : after > before && after > MAX_WEIGHT;
                    const plain = limitCheck(l.book, op);
                    const usage = limitCheck(l.book, op, { work: 0 });
                    const key = `${op.t} ${want ? 'refused' : 'accepted'} ${before > MAX_WEIGHT ? 'over' : 'under'}`;
                    tally.set(key, (tally.get(key) ?? 0) + 1);
                    holds((plain === TOO_MANY) === want && (usage === TOO_MANY) === want, 'REQ-M55 / REQ-M56', () => `weight ${before} -> ${after} (bound ${MAX_WEIGHT}) by ${show(op, 600)}: without usage ${show(plain)}, with usage ${show(usage)}`);
                    if (plain === null && op.t !== 'sheet.insert') {
                        applyOp(l.book, op);
                        if (before <= MAX_WEIGHT) holds(sheetWeight(l.book.sheets.get((op as { sheet: string }).sheet)) <= MAX_WEIGHT, 'INV-M7', () => `an accepted ${show(op, 600)} left the weight ${sheetWeight(l.book.sheets.get((op as { sheet: string }).sheet))}`);
                    }
                }
            })
        );
        for (const key of ['merges.add refused under', 'merges.add accepted under', 'rows.insert refused under', 'rows.insert accepted over', 'cols.insert refused under', 'cols.insert accepted under', 'sheet.insert refused under', 'sheet.insert accepted under']) {
            holds((tally.get(key) ?? 0) > 5, 'generator', () => `few cases of ${key}: ${show([...tally])}`);
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Index maps
// ---------------------------------------------------------------------------------------------------------------

const SMALL = 2 ** 30;
const salted = (k: number, s: number): number => (k >= 0 && k < SMALL && Number.isInteger(k) ? (k ^ s) >>> 0 : k);
const stored = (m: Map<number, unknown>): number[] => [...Map.prototype.keys.call(m)] as number[];

interface Pair {
    m: IndexMap<number>;
    ref: Map<number, number>;
    salt: number;
}

function anyKey(rng: Rng): number {
    return pick(rng, [rng.int(0, 64), rng.int(0, 2 ** 24), SMALL - 1 - rng.int(0, 3), SMALL + rng.int(0, 3), rng.int(0, 2 ** 20) * 1024]);
}

function sameAsMap(p: Pair, what: string): void {
    const got = [...p.m.entries()];
    const want = [...p.ref.entries()];
    holds(got.length === want.length && got.every(([k, v], i) => k === want[i]![0] && v === want[i]![1]), 'REQ-M50', () => `after ${what}: entries ${show(got.slice(0, 20))} against the Map's ${show(want.slice(0, 20))}`);
    const each: [number, number][] = [];
    p.m.forEach((v, k) => each.push([k, v]));
    holds(each.length === want.length && each.every(([k, v], i) => k === want[i]![0] && v === want[i]![1]), 'REQ-M50', () => `after ${what}: forEach ${show(each.slice(0, 20))}`);
    holds(p.m.size === p.ref.size && [...p.m.keys()].every((k, i) => k === want[i]![0]) && [...p.m.values()].every((v, i) => v === want[i]![1]), 'REQ-M50', () => `after ${what}: keys or values differ`);
    for (const [k, v] of want) holds(p.m.get(k) === v && p.m.has(k), 'REQ-M50', () => `after ${what}: get(${k}) is ${p.m.get(k)}, the Map's ${v}`);
    const raw = stored(p.m);
    holds(raw.every((k, i) => k === salted(want[i]![0], p.salt)), 'REQ-M50', () => `after ${what}: the keys in the table ${show(raw.slice(0, 8))} are not the keys ${show(want.slice(0, 8).map(([k]) => k))} XOR the map's salt ${p.salt}`);
}

describe(`complexity: index maps (seed ${SEED})`, () => {
    it('REQ-M50: an IndexMap behaves as a Map with the same entries through reads, writes, deletes, iteration, copies, remaps and replaceEach, across changes of the salt; copies and remaps keep their source\'s salt; its table holds each key XOR its salt', () => {
        const original = indexKeySalt();
        try {
            check(
                SEED + 7,
                800,
                fc.property(fc.gen(), (g) => {
                    const rng = rngOf(g);
                    const salt = (): number => (chance(rng, 1, 8) ? 0 : rng.int(1, SMALL - 1));
                    seedIndexKeys(salt());
                    const pairs: Pair[] = [{ m: new IndexMap<number>(), ref: new Map(), salt: indexKeySalt() }];
                    for (let step = 0; step < 30; step++) {
                        const p = pick(rng, pairs);
                        const k = chance(rng, 1, 2) && p.ref.size ? pick(rng, [...p.ref.keys()]) : anyKey(rng);
                        let what: string;
                        switch (rng.int(0, 8)) {
                            case 0:
                                seedIndexKeys(salt());
                                what = `seedIndexKeys(${indexKeySalt()})`;
                                break;
                            case 1:
                            case 2: {
                                const v = rng.int(0, 99);
                                p.m.set(k, v);
                                p.ref.set(k, v);
                                what = `set(${k}, ${v})`;
                                break;
                            }
                            case 3:
                                holds(p.m.delete(k) === p.ref.delete(k), 'REQ-M50', () => `delete(${k}) answered otherwise than the Map`);
                                what = `delete(${k})`;
                                break;
                            case 4: {
                                const c = p.m.copy();
                                pairs.push({ m: c, ref: new Map(p.ref), salt: p.salt });
                                what = 'copy()';
                                break;
                            }
                            case 5: {
                                const d = rng.int(-3, 3);
                                const f = (x: number): number | null => (x % 3 === 0 ? null : Math.max(0, x + d));
                                const out = IndexMap.remap(p.m, f);
                                const ref = new Map<number, number>();
                                p.ref.forEach((v, x) => {
                                    const n = f(x);
                                    if (n !== null) ref.set(n, v);
                                });
                                pairs.push({ m: out, ref, salt: p.salt });
                                what = `remap(+${d})`;
                                break;
                            }
                            case 6: {
                                const f = (v: number, x: number): number | undefined => ((v + x) % 5 === 0 ? undefined : v + 1);
                                IndexMap.replaceEach(p.m, f);
                                p.ref.forEach((v, x) => {
                                    const n = f(v, x);
                                    if (n === undefined) p.ref.delete(x);
                                    else p.ref.set(x, n);
                                });
                                what = 'replaceEach';
                                break;
                            }
                            case 7: {
                                const entries: [number, number][] = Array.from({ length: rng.int(0, 6) }, () => [anyKey(rng), rng.int(0, 9)]);
                                pairs.push({ m: new IndexMap(entries), ref: new Map(entries), salt: indexKeySalt() });
                                what = 'new IndexMap(entries)';
                                break;
                            }
                            default:
                                holds(p.m.get(k) === p.ref.get(k) && p.m.has(k) === p.ref.has(k), 'REQ-M50', () => `get/has(${k}) answered otherwise than the Map`);
                                what = `get(${k})`;
                        }
                        for (const q of pairs) sameAsMap(q, what);
                    }
                })
            );
        } finally {
            seedIndexKeys(original);
        }
    });

    it('REQ-M50: the maps keyed by row and column of the states extraction, bookFromJson, cloneBook, tryApplyOps and diffBook make are IndexMaps; those extraction makes hold their keys XOR the salt of the time', () => {
        const original = indexKeySalt();
        try {
            check(
                SEED + 8,
                300,
                fc.property(fc.gen(), (g) => {
                    const rng = rngOf(g);
                    const s = rng.int(1, SMALL - 1);
                    seedIndexKeys(s);
                    const raw = wildSheet(rng, 'W');
                    const book = extractBook({ sheets: { w: raw } });
                    const maps = (b: Book): [string, Map<number, unknown>][] => {
                        const out: [string, Map<number, unknown>][] = [];
                        for (const [id, sh] of b.sheets) {
                            out.push([`${id}.cells`, sh.cells], [`${id}.rows`, sh.rows], [`${id}.cols`, sh.cols]);
                            sh.cells.forEach((row, r) => out.push([`${id}.cells[${r}]`, row]));
                        }
                        return out;
                    };
                    for (const [where, m] of maps(book)) {
                        holds(m instanceof IndexMap, 'REQ-M50', () => `extractBook: ${where} is not an IndexMap`);
                        const keys = [...m.keys()];
                        const raw2 = stored(m);
                        holds(raw2.every((k, i) => k === salted(keys[i]!, s)), 'REQ-M50', () => `extractBook: the table of ${where} holds ${show(raw2.slice(0, 6))} for the keys ${show(keys.slice(0, 6))} under the salt ${s}`);
                    }
                    seedIndexKeys(rng.int(0, SMALL - 1));
                    const other = genBook(rng);
                    const op = genOp(rng, other);
                    const applied = op ? tryApplyOps(other, [op]) : undefined;
                    const made: [string, Book][] = [
                        ['bookFromJson', bookFromJson(bookToJson(book))],
                        ['cloneBook', cloneBook(book)],
                        ['tryApplyOps', applied?.ok ? applied.book : other],
                    ];
                    const diffed = cloneBook(other);
                    for (const d of diffBook(other, book)) applyOp(diffed, d);
                    made.push(['diffBook', diffed]);
                    for (const [how, b] of made) for (const [where, m] of maps(b)) holds(m instanceof IndexMap, 'REQ-M50', () => `${how}: ${where} is not an IndexMap`);
                })
            );
        } finally {
            seedIndexKeys(original);
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------
// foldName keeps no buffer of a long string
// ---------------------------------------------------------------------------------------------------------------

describe(`complexity: foldName keeps no buffer of a long string (seed ${SEED})`, () => {
    it('REQ-M49 / R10T-QB4: after folding strings of millions of code units and a collection, the array buffers retained grow by less than a quarter of what a buffer of the string\'s size would hold', () => {
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        // V8 frees the backing stores of dead array buffers in a sweep that may still be running when gc() returns;
        // the next collection finishes it first. So two collections, before each reading: with one, a buffer already
        // dropped was still counted about one time in three (findings/gc-race.mjs).
        const collect = (): void => {
            gc();
            gc();
        };
        check(
            SEED + 9,
            4,
            fc.property(fc.gen(), (g) => {
                const rng = rngOf(g);
                const n = rng.int(2 ** 20, 2 ** 22);
                const head = pick(rng, ['A', 'Ab', 'ΣΑ', 'İx', 'a'.repeat(rng.int(0, 50)) + 'Q']);
                let s: string | undefined = head + 'x'.repeat(n);
                collect();
                const before = process.memoryUsage().arrayBuffers;
                let folded: string | undefined = foldName(s);
                holds(folded.length >= n, 'generator', () => 'the fold is shorter than the string');
                folded = undefined;
                s = undefined;
                collect();
                const grew = process.memoryUsage().arrayBuffers - before;
                // a buffer of the string's size: two code units of two bytes for each code unit folded
                holds(grew < n, 'REQ-M49', () => `${grew} bytes of array buffers stayed after folding ${n + head.length} code units`);
            })
        );
    });
});
