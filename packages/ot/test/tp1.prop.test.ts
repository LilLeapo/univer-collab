/**
 * L2: convergence properties of transform (spec 03 T-0..T-3, 08 INV-1..INV-5).
 *
 * Three angles:
 *   1. a seeded sweep over random states and concurrent single operations, with a coverage matrix that must
 *      show every pair of operation kinds;
 *   2. the same over concurrent sequences, which exercises the grid composition;
 *   3. a fast-check property, so that a failure shrinks to something readable.
 * `FUZZ_RUNS` scales the sweeps: 40 000 by default (`pnpm test:fast`), 20 000 under `pnpm test`, which sets it so
 * that `tp1.fuzz.test.ts` stays short. The first sweep runs at least MATRIX_RUNS pairs whatever `FUZZ_RUNS` says and
 * always checks the coverage matrix, so the per-commit `pnpm test` checks it too (second spec review SR2-A2: it used
 * to be checked only when `FUZZ_RUNS >= 40000`, and a generator that never made `exclusive` passed every gate of 09 §4).
 * `pnpm fuzz` runs only `tp1.fuzz.test.ts` (project "fuzz"), not this file.
 */
import type { Json, Op } from '../src/index';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkTp1 } from '../../testkit/src/check';
import { ALL_KINDS, type fuzzTp1, sweepTp1 } from '../../testkit/src/fuzz';
import { genBook, genOp, genSeq } from '../../testkit/src/gen';
import { seeded } from '../../testkit/src/rng';
import { applied, bookToJson, bookToRaw, canon, digestBook, extractBook, transform, transformSeq } from '../src/index';

const RUNS = Number(process.env.FUZZ_RUNS ?? 40000);
const SEED = Number(process.env.FUZZ_SEED ?? 20261207);
/**
 * The size of the sweep that checks the coverage matrix (09 §1.1). With the default seed the matrix is first complete
 * at 21 572 pairs (its rarest cell, rows.move x sheet.remove, comes about 26 times in 200 000); other seeds tried
 * complete between 9 114 and 22 218.
 */
const MATRIX_RUNS = 40000;
const PAIRS = Math.max(RUNS, MATRIX_RUNS);

function report(f: NonNullable<ReturnType<typeof fuzzTp1>['failure']>): string {
    return [`seed=${f.seed}`, f.reason, `A=${JSON.stringify(f.a)}`, `B=${JSON.stringify(f.b)}`, `saved: ${f.file}`, (f.detail ?? '').slice(0, 4000)].join('\n');
}

describe('TP1 (INV-2, 03 T-0)', () => {
    it(`holds for ${PAIRS} random concurrent pairs, covering every pair of kinds (REQ-T1)`, async () => {
        const { stats, failure } = await sweepTp1({ seed: SEED, runs: PAIRS, maxLen: 1 });
        expect(failure, failure ? report(failure) : '').toBeUndefined();
        expect(stats.converged).toBeGreaterThan(PAIRS / 2);
        expect(stats.conflicts).toBeGreaterThan(0);
        const missing: string[] = [];
        for (const x of ALL_KINDS) for (const y of ALL_KINDS) if (!stats.matrix.has(`${x} x ${y}`)) missing.push(`${x} x ${y}`);
        expect(missing, `pairs never generated: ${missing.join(', ')}`).toEqual([]);
    });

    it(`holds for ${Math.ceil(RUNS / 2)} pairs of concurrent sequences`, async () => {
        const { stats, failure } = await sweepTp1({ seed: SEED + 1, runs: Math.ceil(RUNS / 2), maxLen: 5 });
        expect(failure, failure ? report(failure) : '').toBeUndefined();
        expect(stats.converged).toBeGreaterThan(0);
    });

    it('holds for structure-heavy sequences on one sheet', async () => {
        const { failure } = await sweepTp1({
            seed: SEED + 2,
            runs: Math.ceil(RUNS / 2),
            maxLen: 6,
            gen: {
                weights: {
                    'cells.set': 20, 'rows.set': 5, 'cols.set': 5, 'merges.add': 12, 'merges.remove': 8,
                    'rows.insert': 14, 'cols.insert': 10, 'rows.remove': 14, 'cols.remove': 10, 'rows.move': 0, 'cols.move': 0,
                    'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 2, 'book.set': 0, 'opaque': 0, 'exclusive': 0,
                },
            },
        });
        expect(failure, failure ? report(failure) : '').toBeUndefined();
    });

    it('holds for moves against content', async () => {
        const { stats, failure } = await sweepTp1({
            seed: SEED + 3,
            runs: Math.ceil(RUNS / 4),
            maxLen: 4,
            gen: {
                weights: {
                    'cells.set': 30, 'rows.set': 8, 'cols.set': 8, 'merges.add': 14, 'merges.remove': 8,
                    'rows.insert': 0, 'cols.insert': 0, 'rows.remove': 0, 'cols.remove': 0, 'rows.move': 10, 'cols.move': 10,
                    'sheet.insert': 0, 'sheet.remove': 0, 'sheet.move': 0, 'sheet.set': 0, 'book.set': 0, 'opaque': 0, 'exclusive': 0,
                },
            },
        });
        expect(failure, failure ? report(failure) : '').toBeUndefined();
        expect(stats.converged).toBeGreaterThan(0);
    });

    it('holds for sheet list and naming operations', async () => {
        const { stats, failure } = await sweepTp1({
            seed: SEED + 4,
            runs: Math.ceil(RUNS / 4),
            maxLen: 4,
            gen: {
                weights: {
                    'cells.set': 8, 'rows.set': 0, 'cols.set': 0, 'merges.add': 0, 'merges.remove': 0,
                    'rows.insert': 3, 'cols.insert': 0, 'rows.remove': 0, 'cols.remove': 0, 'rows.move': 0, 'cols.move': 0,
                    'sheet.insert': 10, 'sheet.remove': 8, 'sheet.move': 3, 'sheet.set': 14, 'book.set': 4, 'opaque': 3, 'exclusive': 1,
                },
            },
        });
        expect(failure, failure ? report(failure) : '').toBeUndefined();
        expect(stats.rules.get('T-L3') ?? 0).toBeGreaterThan(0);
    });

    it('fast-check property (shrinks on failure)', () => {
        fc.assert(
            fc.property(fc.gen(), (g) => {
                const rng = { int: (min: number, max: number) => (max <= min ? min : g(fc.integer, { min, max })) };
                const S = genBook(rng);
                const A: Op[] = genSeq(rng, S, rng.int(1, 3));
                const B: Op[] = genSeq(rng, S, rng.int(1, 3));
                const r = checkTp1(S, A, B);
                if (!r.ok) throw new Error(`${r.reason}\nS=${JSON.stringify(bookToJson(S))}\nA=${JSON.stringify(A)}\nB=${JSON.stringify(B)}\n${(r.detail ?? '').slice(0, 2000)}`);
            }),
            { numRuns: Math.min(1500, Math.ceil(RUNS / 20)), seed: SEED }
        );
    });
});

/**
 * T-6, which is what INV-5 rests on. The server transforms a changeset against the whole history after its base in one call; the author's
 * session transforms entry by entry as they arrive, first against the changeset in flight, then against the
 * buffer. Both must reach the same operations and the same verdict, which is the case when transforming against
 * a concatenation equals transforming piece by piece, on either side.
 */
describe('T-6 (INV-5): transforming against a concatenation equals transforming piece by piece', () => {
    type R = ReturnType<typeof transformSeq>;
    const show = (r: R): string => (r.conflict ? 'conflict' : canon([r.A1, r.B1] as never));

    it('on the first side (history arriving in pieces) and on the second side (in flight, then buffer)', async () => {
        const rng = seeded(SEED + 9);
        const runs = Math.ceil(RUNS / 4);
        let conflicts = 0;
        let converged = 0;
        for (let i = 0; i < runs; i++) {
            if (i % 1000 === 999) await new Promise((resolve) => setTimeout(resolve, 0));
            const S = genBook(rng);
            const A = genSeq(rng, S, rng.int(0, 6));
            const B = genSeq(rng, S, rng.int(0, 6));
            const whole = transformSeq(A, B);
            if (whole.conflict) conflicts++;
            else converged++;

            // first side split
            const ka = rng.int(0, A.length);
            let first: R = transformSeq(A.slice(0, ka), B);
            if (!first.conflict) {
                const rest = transformSeq(A.slice(ka), first.B1);
                first = rest.conflict ? rest : { A1: [...first.A1, ...rest.A1], B1: rest.B1 };
            }
            expect(show(first), `first side, case ${i}\nA=${JSON.stringify(A)}\nB=${JSON.stringify(B)}\nsplit ${ka}`).toBe(show(whole));

            // second side split
            const kb = rng.int(0, B.length);
            let second: R = transformSeq(A, B.slice(0, kb));
            if (!second.conflict) {
                const rest = transformSeq(second.A1, B.slice(kb));
                second = rest.conflict ? rest : { A1: rest.A1, B1: [...second.B1, ...rest.B1] };
            }
            expect(show(second), `second side, case ${i}\nA=${JSON.stringify(A)}\nB=${JSON.stringify(B)}\nsplit ${kb}`).toBe(show(whole));
        }
        expect(conflicts).toBeGreaterThan(runs / 100);
        expect(converged).toBeGreaterThan(runs / 4);
    });
});

/**
 * T-5, the other half of INV-5: whether two operations conflict, and why, does not depend on which of them the
 * server happened to commit first. A session that transforms its own changeset as second against a remote one
 * and the server that transforms them the other way round therefore agree on the verdict.
 */
describe('T-5: a conflict does not depend on which side is first', () => {
    it('same verdict, rule and reason both ways round, with the two kinds swapped', async () => {
        const rng = seeded(SEED + 13);
        const runs = Math.ceil(RUNS / 2);
        let conflicts = 0;
        const rules = new Set<string>();
        for (let i = 0; i < runs; i++) {
            if (i % 2000 === 1999) await new Promise((resolve) => setTimeout(resolve, 0));
            const S = genBook(rng);
            const a = genOp(rng, S);
            const b = genOp(rng, S);
            if (!a || !b) continue;
            const ab = transform(a, b);
            const ba = transform(b, a);
            const what = `case ${i}\na=${JSON.stringify(a)}\nb=${JSON.stringify(b)}`;
            expect(ab.conflict === undefined, what).toBe(ba.conflict === undefined);
            if (!ab.conflict || !ba.conflict) continue;
            conflicts++;
            rules.add(ab.conflict.rule);
            expect(ba.conflict, what).toEqual({ rule: ab.conflict.rule, reason: ab.conflict.reason, a: ab.conflict.b, b: ab.conflict.a });
            expect(ab.conflict.a, what).toBe(a.t);
            expect(ab.conflict.b, what).toBe(b.t);
        }
        expect(conflicts).toBeGreaterThan(runs / 100);
        expect(rules.size, [...rules].sort().join(' ')).toBeGreaterThanOrEqual(8);
    });
});

/**
 * INV-4 (03 T-1). Two replicas hold equal values that were built in different ways: one parsed the operation from
 * a frame, the other made it; one loaded the snapshot, the other applied the history. Nothing may depend on the
 * order in which the keys of an object were inserted.
 */
describe('INV-4: results do not depend on the insertion order of object keys', () => {
    /** the same value with the keys of every object inserted in the opposite order */
    const mirrored = <T>(x: T): T => {
        if (Array.isArray(x)) return x.map(mirrored) as never;
        if (x === null || typeof x !== 'object') return x;
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(x).reverse()) out[k] = mirrored((x as Record<string, unknown>)[k]);
        return out as T;
    };

    it('mirrored really changes the order', () => {
        expect(Object.keys(mirrored({ t: 'x', sheet: 's' }))).toEqual(['sheet', 't']);
        expect(canon(mirrored({ b: { d: 1, c: 2 }, a: [{ z: 1, y: 2 }] }))).toBe(canon({ b: { d: 1, c: 2 }, a: [{ z: 1, y: 2 }] }));
    });

    it('transform, applyOp with digestBook, and extraction', async () => {
        const rng = seeded(SEED + 17);
        const runs = Math.ceil(RUNS / 8);
        for (let i = 0; i < runs; i++) {
            if (i % 1000 === 999) await new Promise((resolve) => setTimeout(resolve, 0));
            const S = genBook(rng);
            const a = genOp(rng, S);
            const b = genOp(rng, S);
            if (!a || !b) continue;
            const what = `case ${i}\na=${JSON.stringify(a)}\nb=${JSON.stringify(b)}`;
            expect(canon(transform(mirrored(a), mirrored(b)) as unknown as Json), what).toBe(canon(transform(a, b) as unknown as Json));
            expect(digestBook(applied(S, [mirrored(a)])), what).toBe(digestBook(applied(S, [a])));
            const raw = bookToRaw(applied(S, [a]));
            expect(digestBook(extractBook(mirrored(raw))), what).toBe(digestBook(extractBook(raw)));
            expect(digestBook(extractBook(raw)), what).toBe(digestBook(extractBook(JSON.parse(JSON.stringify(raw)))));
        }
    });
});
