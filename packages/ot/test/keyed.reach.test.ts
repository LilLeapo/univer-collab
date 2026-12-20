/**
 * The properties that check transform, copy on write and diff, on states and operations whose index keys lie far
 * apart (R5T-A4, R5T-B6): the default generators keep every sheet within 7 x 6, so every object keyed by index is
 * dense and `keyedObject` never takes its `JSON.parse` branch (02 REQ-M40) under the property tests. Here the
 * generators draw indexes near 0 and near 1 000 (`GenOptions.far`), and each property counts how often each branch
 * of `keyedObject` builds an object while it runs.
 *
 * `keyedObject` is wrapped (vi.mock) to count; the wrapper calls the real one and classifies each call by the
 * condition `keyedObject` itself tests, read from the same module (a mutant of the constants moves the count too).
 */
import type { Book, Op } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { checkTp1 } from '../../testkit/src/check';
import { genBook, genSeq } from '../../testkit/src/gen';
import { chance, seeded } from '../../testkit/src/rng';
import { applyOp, bookToJson, canon, cloneBook, diffBook, limitCheck, precheck, tryApplyOps, validateOps } from '../src/index';
import { tryApplyOpsCloneAll } from './oracle';

const reach = vi.hoisted(() => ({ dense: 0, sparse: 0 }));

vi.mock('../src/keyed', async (importOriginal) => {
    const real = await importOriginal<typeof import('../src/keyed')>();
    return {
        ...real,
        keyedObject: <T>(keys: readonly string[], values: readonly T[], own = false): { [k: string]: T } => {
            let count = 0;
            let max = -1;
            for (const k of keys) {
                const n = real.arrayIndexOf(k);
                if (n >= 0) {
                    count++;
                    max = Math.max(max, n);
                }
            }
            if (max <= real.DENSE_PER_KEY * count + real.DENSE_SLACK || (keys.includes('__proto__') && !own)) reach.dense++;
            else reach.sparse++;
            return real.keyedObject(keys, values, own);
        },
    };
});

/** the branches taken while `f` runs */
async function counted(f: () => void | Promise<void>): Promise<{ dense: number; sparse: number }> {
    const d0 = reach.dense;
    const s0 = reach.sparse;
    await f();
    return { dense: reach.dense - d0, sparse: reach.sparse - s0 };
}

/** a turn of the event loop every 250 cases, so that the worker answers the test runner (D4 of round 5) */
async function turn(i: number): Promise<void> {
    if (i % 250 === 249) await new Promise((resolve) => setTimeout(resolve, 0));
}

const FAR = { far: true } as const;
const ALLOWED_ON_THE_WAY = /name already in use|last visible sheet|cannot remove the last sheet/;

describe('the properties reach both branches of keyedObject (02 REQ-M40, R5T-A4, R5T-B6)', () => {
    it('R5T-B6 / REQ-M40: with the default generators the JSON.parse branch is never taken (why this file exists)', async () => {
        const rng = seeded(7);
        const n = await counted(async () => {
            for (let i = 0; i < 300; i++) {
                await turn(i);
                const S = genBook(rng);
                expect(checkTp1(S, genSeq(rng, S, rng.int(1, 3)), genSeq(rng, S, rng.int(1, 3))).ok).toBe(true);
            }
        });
        console.log(`REQ-M40 reach, default generators, TP1: ${n.dense} dense, ${n.sparse} sparse`);
        expect(n.dense).toBeGreaterThan(1000);
        expect(n.sparse).toBe(0);
    });

    it('R5T-B6 / REQ-M40 / INV-2: TP1 holds for concurrent sequences on sheets with rows and columns near 0 and near 1 000', async () => {
        const rng = seeded(20261207 + 6);
        let converged = 0;
        const n = await counted(async () => {
            for (let i = 0; i < 1500; i++) {
                await turn(i);
                const S = genBook(rng, FAR);
                const A: Op[] = genSeq(rng, S, rng.int(1, 4), FAR);
                const B: Op[] = genSeq(rng, S, rng.int(1, 4), FAR);
                const r = checkTp1(S, A, B);
                expect(r.ok, `case ${i}: ${r.ok ? '' : r.reason}\nA=${JSON.stringify(A)}\nB=${JSON.stringify(B)}`).toBe(true);
                if (r.ok && !r.conflict) converged++;
            }
        });
        console.log(`REQ-M40 reach, far generators, TP1: ${n.dense} dense, ${n.sparse} sparse; ${converged} of 1500 converged without a conflict`);
        expect(n.sparse).toBeGreaterThan(5000);
        expect(n.dense).toBeGreaterThan(5000);
        expect(converged).toBeGreaterThan(750);
    });

    it('R5T-B6 / REQ-M40 / REQ-S5: copy on write gives the verdicts and states of the clone-everything reference on such states', async () => {
        const rng = seeded(20261207 + 7);
        const verdict = (r: ReturnType<typeof tryApplyOps>): unknown => (r.ok ? { ok: true, state: canon(bookToJson(r.book)) } : r);
        const n = await counted(async () => {
            for (let i = 0; i < 1500; i++) {
                await turn(i);
                const S = genBook(rng, FAR);
                const ops = genSeq(rng, S, rng.int(0, 8), FAR);
                if (chance(rng, 1, 3) && ops.length) ops.splice(rng.int(0, ops.length), 0, { t: 'rows.remove', sheet: 's1', at: 5000, n: 1 });
                const want = tryApplyOpsCloneAll(S, ops, limitCheck);
                const got = tryApplyOps(S, ops, limitCheck);
                expect(verdict(got), `case ${i}: ${JSON.stringify(ops)}`).toEqual(verdict(want));
                if (!got.ok || !want.ok) continue;
                const more = genSeq(rng, want.book, rng.int(1, 5), FAR);
                expect(verdict(tryApplyOps(got.book, more, limitCheck)), `case ${i}, second changeset`).toEqual(verdict(tryApplyOpsCloneAll(want.book, more, limitCheck)));
            }
        });
        console.log(`REQ-M40 reach, far generators, copy on write: ${n.dense} dense, ${n.sparse} sparse`);
        expect(n.sparse).toBeGreaterThan(5000);
        expect(n.dense).toBeGreaterThan(5000);
    });

    it('R5T-B6 / REQ-M40 / REQ-M34: diffBook between two such states is well formed and leads from one to the other', async () => {
        const rng = seeded(20261207 + 8);
        let ops = 0;
        const n = await counted(async () => {
            for (let i = 0; i < 1500; i++) {
                await turn(i);
                const a = genBook(rng, FAR);
                const b: Book = chance(rng, 1, 2) ? genBook(rng, FAR) : cloneBook(a);
                for (const op of genSeq(rng, b, rng.int(1, 6), FAR)) applyOp(b, op);
                const d = diffBook(a, b);
                ops += d.length;
                expect(validateOps(d), `case ${i}`).toBe(null);
                const cur = cloneBook(a);
                for (const op of d) {
                    const why = precheck(cur, op);
                    if (why) expect(why, `case ${i}: ${op.t}`).toMatch(ALLOWED_ON_THE_WAY);
                    applyOp(cur, op);
                }
                cur.opaque = new Map(b.opaque);
                expect(canon(bookToJson(cur)), `case ${i}`).toBe(canon(bookToJson(b)));
            }
        });
        console.log(`REQ-M40 reach, far generators, diff: ${n.dense} dense, ${n.sparse} sparse; ${ops} operations`);
        expect(n.sparse).toBeGreaterThan(5000);
        expect(n.dense).toBeGreaterThan(5000);
    });
});
