/**
 * L1: the cost of merge checks is near linear (R2T-5). The bounds are generous (about 15 times what the sweeps take
 * on a laptop): they only catch a return to the pairwise comparisons. Measured on one machine, pairwise before
 * and sweep after: 10 x 10 000 rectangles applied 93.4 s / 0.14 s; remove and add again 2.2 s / 0.02 s;
 * transformSeq of 5 x 5 merges.add 9.7 s / 0.05 s, of 5 x 5 merges.remove 4.0 s / 0.03 s.
 */
import type { Book, Op, Rect } from '../src/index';
import { describe, expect, it } from 'vitest';
import { applied, applyOp, applyWork, limitCheck, MAX_RECTS_PER_OP, rectsIntersect, transform, transformSeq, tryApplyOps, validateOp } from '../src/index';
import { book } from './helpers';

/** Disjoint 1 x 2 merges, `count` of them, starting at row `from`, 50 per row band of 2 columns each. */
function rects(count: number, from = 0, c0 = 0): Rect[] {
    return Array.from({ length: count }, (_, i) => ({ r0: from + Math.floor(i / 50), r1: from + Math.floor(i / 50), c0: c0 + (i % 50) * 2, c1: c0 + (i % 50) * 2 + 1 }));
}

function time<T>(f: () => T): [T, number] {
    const t0 = performance.now();
    const r = f();
    return [r, performance.now() - t0];
}

describe('merge checks scale (REQ-M37, REQ-M15, REQ-M30, R2T-5)', () => {
    const big = (): Book => book(1, 100_000, 200);

    it('a changeset of 10 merges.add with 10 000 rectangles each applies in seconds, not minutes', () => {
        const ops: Op[] = Array.from({ length: 10 }, (_, k) => ({ t: 'merges.add', sheet: 's1', rects: rects(MAX_RECTS_PER_OP, k * 200) }));
        for (const op of ops) expect(validateOp(op)).toBe(null);
        const [r, ms] = time(() => tryApplyOps(big(), ops));
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.book.sheets.get('s1')!.merges).toHaveLength(100_000);
        expect(ms).toBeLessThan(2000);
    });

    it('then removing them all again', () => {
        const S = applied(big(), [{ t: 'merges.add', sheet: 's1', rects: rects(MAX_RECTS_PER_OP) }]);
        const op: Op = { t: 'merges.remove', sheet: 's1', rects: rects(MAX_RECTS_PER_OP) };
        const [r, ms] = time(() => tryApplyOps(S, [op, { t: 'merges.add', sheet: 's1', rects: rects(MAX_RECTS_PER_OP) }]));
        expect(r.ok).toBe(true);
        expect(ms).toBeLessThan(500);
    });

    it('transforming sequences of large merge operations', () => {
        const A: Op[] = Array.from({ length: 5 }, (_, k) => ({ t: 'merges.add', sheet: 's1', rects: rects(MAX_RECTS_PER_OP, k * 200) }));
        const B: Op[] = Array.from({ length: 5 }, (_, k) => ({ t: 'merges.add', sheet: 's1', rects: rects(MAX_RECTS_PER_OP, k * 200 + 100, 1) }));
        const [r, ms] = time(() => transformSeq(A, B));
        expect(r.conflict).toBeUndefined();
        expect(ms).toBeLessThan(1000);
        const C: Op[] = A.map((op) => ({ ...op, t: 'merges.remove' }) as Op);
        const [r2, ms2] = time(() => transformSeq(C, C));
        expect(r2.A1).toEqual([]);
        expect(ms2).toBeLessThan(500);
    });

    it('T-M2 keeps exactly the rectangles that touch none of second', () => {
        const a = rects(3000, 0);
        const b = rects(3000, 30, 1);
        const r = transform({ t: 'merges.add', sheet: 's1', rects: a }, { t: 'merges.add', sheet: 's1', rects: b });
        const kept = a.filter((x) => !b.some((y) => rectsIntersect(x, y)));
        const displaced = a.filter((x) => b.some((y) => rectsIntersect(x, y)));
        expect(r.a1).toEqual(kept.length ? [{ t: 'merges.add', sheet: 's1', rects: kept }] : []);
        expect(r.b1![0]).toEqual({ t: 'merges.remove', sheet: 's1', rects: displaced });
    });
});

describe('one unit of LIM-13 work costs about the same in every kind of operation (R3T-3)', () => {
    it('removing merges one by one from a sheet of 50 000 merges costs no more per unit than moving cells', () => {
        const M = 50_000;
        const S = book(1, M, 2);
        for (let r0 = 0; r0 < M; r0 += MAX_RECTS_PER_OP) {
            const list: Rect[] = [];
            for (let r = r0; r < r0 + MAX_RECTS_PER_OP; r++) list.push({ r0: r, r1: r, c0: 0, c1: 1 });
            applyOp(S, { t: 'merges.add', sheet: 's1', rects: list });
        }
        const k = 40;
        const removes: Op[] = Array.from({ length: k }, (_, i) => ({ t: 'merges.remove', sheet: 's1', rects: [{ r0: i * 1000, r1: i * 1000, c0: 0, c1: 1 }] }));
        // the same work as cell moves: column insertions on a sheet of M cells, one per row
        const T = book(1, M, 2);
        const cells: Record<string, Record<string, { c: { v: number; t: number } }>> = {};
        for (let r = 0; r < M; r++) cells[String(r)] = { 1: { c: { v: r, t: 2 } } };
        applyOp(T, { t: 'cells.set', sheet: 's1', cells });
        const inserts: Op[] = Array.from({ length: k }, () => ({ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }));
        const per = applyWork(S, removes[0]!);
        expect(Math.abs(per - applyWork(T, inserts[0]!))).toBeLessThan(10);
        const best = (S0: Book, ops: Op[]): number => {
            let min = Infinity;
            for (let i = 0; i < 2; i++) {
                const [r, ms] = time(() => tryApplyOps(S0, ops, limitCheck));
                expect(r.ok).toBe(true);
                min = Math.min(min, ms);
            }
            return min;
        };
        const tRemove = best(S, removes);
        const tMove = best(T, inserts);
        // before: about 2 times the moves (5.4 s against 2.7 s for one budget in the review)
        expect(tRemove, `merges.remove ${tRemove.toFixed(0)} ms, cell moves ${tMove.toFixed(0)} ms for ${k * per} units each`).toBeLessThan(tMove);
    });
});
