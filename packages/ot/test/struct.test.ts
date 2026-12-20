/** L1: index maps and merge adjustment (spec 02 §4.3, §4.5), checked against plain array semantics. */
import type { Rect, StructOp } from '../src/index';
import { describe, expect, it } from 'vitest';
import { seeded } from '../../testkit/src/rng';
import { adjustSpan, compareRect, intersectingFlags, mapIndex, MAX_INDEX, rectsIntersect } from '../src/index';

const SIZE = 7;

function allOps(size: number): StructOp[] {
    const ops: StructOp[] = [];
    for (let at = 0; at <= size; at++) for (let n = 1; n <= 3; n++) ops.push({ t: 'rows.insert', sheet: 's', at, n });
    for (let at = 0; at < size; at++) for (let n = 1; at + n <= size; n++) ops.push({ t: 'rows.remove', sheet: 's', at, n });
    for (let from = 0; from < size; from++) {
        for (let n = 1; from + n <= size; n++) for (let to = 0; to <= size; to++) ops.push({ t: 'rows.move', sheet: 's', from, n, to });
    }
    return ops;
}

/** The same operation done the obvious way on an array of identities (0 = freshly inserted). */
function onArray(op: StructOp, size: number): number[] {
    const arr = Array.from({ length: size }, (_, i) => i + 1);
    if (op.t === 'rows.insert' || op.t === 'cols.insert') arr.splice(op.at, 0, ...Array.from({ length: op.n }, () => 0));
    else if (op.t === 'rows.remove' || op.t === 'cols.remove') arr.splice(op.at, op.n);
    else if (!(op.to >= op.from && op.to <= op.from + op.n)) {
        const block = arr.splice(op.from, op.n);
        arr.splice(op.to > op.from ? op.to - op.n : op.to, 0, ...block);
    }
    return arr;
}

describe('mapIndex (REQ-M13)', () => {
    it('agrees with array splicing for every insert / remove / move on a small axis', () => {
        for (const op of allOps(SIZE)) {
            const arr = onArray(op, SIZE);
            for (let i = 0; i < SIZE; i++) {
                const pos = arr.indexOf(i + 1);
                expect(mapIndex(op, i), `${JSON.stringify(op)} i=${i}`).toBe(pos < 0 ? null : pos);
            }
        }
    });

    it('treats rows and columns alike', () => {
        expect(mapIndex({ t: 'cols.insert', sheet: 's', at: 2, n: 3 }, 2)).toBe(5);
        expect(mapIndex({ t: 'cols.remove', sheet: 's', at: 2, n: 3 }, 4)).toBe(null);
        expect(mapIndex({ t: 'cols.move', sheet: 's', from: 0, n: 1, to: 3 }, 0)).toBe(2);
    });

    it('move: `to` is a gap in pre-move coordinates', () => {
        // rows [A B C D E]; move B,C before E  ->  [A D B C E]
        const op: StructOp = { t: 'rows.move', sheet: 's', from: 1, n: 2, to: 4 };
        expect([0, 1, 2, 3, 4].map((i) => mapIndex(op, i))).toEqual([0, 2, 3, 1, 4]);
    });
});

describe('adjustSpan (T-M1: a merge is its four anchors)', () => {
    it('is characterised by where the two anchor rows end up', () => {
        for (const op of allOps(SIZE)) {
            const arr = onArray(op, SIZE);
            for (let a = 0; a < SIZE; a++) {
                for (let b = a; b < SIZE; b++) {
                    const got = adjustSpan(op, a, b);
                    const pa = arr.indexOf(a + 1);
                    const pb = arr.indexOf(b + 1);
                    const label = `${JSON.stringify(op)} span=[${a},${b}]`;
                    if (pa < 0 || pb < 0) {
                        expect(got, label).toBe(null);
                        continue;
                    }
                    const covered = new Set<number>();
                    for (let i = a; i <= b; i++) covered.add(i + 1);
                    const foreign = pa > pb || arr.slice(pa, pb + 1).some((id) => id !== 0 && !covered.has(id));
                    if (op.t === 'rows.move') {
                        const inA = a >= op.from && a < op.from + op.n;
                        const inB = b >= op.from && b < op.from + op.n;
                        const noop = op.to >= op.from && op.to <= op.from + op.n;
                        // destroyed exactly when the block tears the merge apart or foreign rows would enter it
                        const destroyed = !noop && (inA !== inB || foreign);
                        expect(got, label).toEqual(destroyed ? null : [pa, pb]);
                    } else {
                        expect(foreign, label).toBe(false);
                        expect(got, label).toEqual([pa, pb]);
                    }
                }
            }
        }
    });

    it('never makes two disjoint spans overlap (INV-M1 on one axis)', () => {
        for (const op of allOps(SIZE)) {
            for (let a = 0; a < SIZE; a++) {
                for (let b = a; b < SIZE; b++) {
                    for (let c = b + 1; c < SIZE; c++) {
                        for (let d = c; d < SIZE; d++) {
                            const x = adjustSpan(op, a, b);
                            const y = adjustSpan(op, c, d);
                            if (!x || !y) continue;
                            const disjoint = x[1] < y[0] || y[1] < x[0];
                            expect(disjoint, `${JSON.stringify(op)} [${a},${b}] [${c},${d}] -> ${x} ${y}`).toBe(true);
                        }
                    }
                }
            }
        }
    });

    it('spec examples', () => {
        const ins = (at: number, n: number): StructOp => ({ t: 'rows.insert', sheet: 's', at, n });
        const rem = (at: number, n: number): StructOp => ({ t: 'rows.remove', sheet: 's', at, n });
        expect(adjustSpan(ins(2, 1), 2, 4)).toEqual([3, 5]); // at the top anchor: shifts
        expect(adjustSpan(ins(3, 2), 2, 4)).toEqual([2, 6]); // between anchors: grows
        expect(adjustSpan(ins(4, 1), 2, 4)).toEqual([2, 5]); // before the bottom anchor: grows
        expect(adjustSpan(ins(5, 1), 2, 4)).toEqual([2, 4]); // after: unchanged
        expect(adjustSpan(rem(0, 2), 2, 4)).toEqual([0, 2]);
        expect(adjustSpan(rem(3, 1), 2, 4)).toEqual([2, 3]);
        expect(adjustSpan(rem(2, 1), 2, 4)).toBe(null); // top anchor removed
        expect(adjustSpan(rem(4, 3), 2, 4)).toBe(null); // bottom anchor removed
        expect(adjustSpan(rem(5, 3), 2, 4)).toEqual([2, 4]);
    });
});

describe('intersectingFlags (REQ-M44), against pairwise tests', () => {
    it('R6T-A5: either side larger, sorted by compareRect (a merge list) or in any order, near and far columns, tall and wide rectangles; and a list against itself', () => {
        const rng = seeded(20261208);
        // column ranges below and above the slot table of crossFlags (2^16), and near MAX_INDEX
        const spans: [number, number][] = [[0, 6], [0, 40], [0, 2000], [0, 16384], [60000, 70000], [MAX_INDEX - 3000, MAX_INDEX]];
        const rect = (rows: number, [c0, c1]: [number, number], size: number): Rect => {
            const r0 = rng.int(0, rows);
            const c = rng.int(c0, c1);
            const r1 = Math.min(MAX_INDEX, r0 + rng.int(0, size));
            return { r0, r1, c0: c, c1: Math.min(MAX_INDEX, c + rng.int(0, size)) };
        };
        let checked = 0;
        let hits = 0;
        for (let t = 0; t < 3000; t++) {
            const span = spans[t % spans.length]!;
            const rows = [5, 50, 3000][rng.int(0, 2)]!;
            const size = [0, 1, 3, 40, 500][rng.int(0, 4)]!;
            const na = rng.int(0, t % 9 === 0 ? 300 : 12);
            const nb = rng.int(0, t % 7 === 0 ? 400 : 12);
            const a = Array.from({ length: na }, () => rect(rows, span, size));
            const b = Array.from({ length: nb }, () => rect(rows, span, size));
            if (t % 2) b.sort(compareRect);
            const got = intersectingFlags(a, b);
            const want = a.map((x) => b.some((y) => rectsIntersect(x, y)));
            expect(got, `a ${JSON.stringify(a)}\nb ${JSON.stringify(b)}`).toEqual(want);
            const self = intersectingFlags(a, null);
            expect(self).toEqual(a.map((x, i) => a.some((y, j) => i !== j && rectsIntersect(x, y))));
            checked += na;
            hits += want.filter((f) => f).length;
        }
        // both answers occur often
        expect(hits).toBeGreaterThan(checked / 10);
        expect(hits).toBeLessThan(checked * 0.9);
    });

    it('rows and columns from 2^22 to MAX_INDEX, thousands of rectangles (every digit of the radix sort)', () => {
        const rng = seeded(7);
        for (const n of [40, 2500, 70000]) {
            const lo = n === 40 ? MAX_INDEX - 50 : 2 ** 22;
            const rect = (): Rect => {
                const r0 = rng.int(lo, MAX_INDEX - 1);
                const c0 = rng.int(lo, MAX_INDEX - 1);
                return { r0, r1: Math.min(MAX_INDEX, r0 + rng.int(0, n === 40 ? 3 : 2 ** 22 / n)), c0, c1: Math.min(MAX_INDEX, c0 + rng.int(0, 2 ** 22 / 20)) };
            };
            const a = Array.from({ length: n }, rect);
            const b = Array.from({ length: n > 3000 ? 60 : Math.ceil(n / 7) }, rect);
            a.push({ r0: MAX_INDEX - 1, r1: MAX_INDEX, c0: MAX_INDEX, c1: MAX_INDEX });
            const pairwise = (x: Rect, ys: readonly Rect[], skip = -1): boolean => ys.some((y, j) => j !== skip && rectsIntersect(x, y));
            // the pairwise answers of a sample: all of them for the smaller lists
            const sample = n > 3000 ? Array.from({ length: 300 }, () => rng.int(0, a.length - 1)) : a.map((_, i) => i);
            const cross = intersectingFlags(a, b);
            const self = intersectingFlags(a, null);
            const back = intersectingFlags(b, a);
            expect(sample.filter((i) => cross[i] !== pairwise(a[i]!, b))).toEqual([]);
            expect(sample.filter((i) => self[i] !== pairwise(a[i]!, a, i))).toEqual([]);
            expect(b.map((y, j) => j).filter((j) => back[j] !== pairwise(b[j]!, a))).toEqual([]);
        }
    });
});
