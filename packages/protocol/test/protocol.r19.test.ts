/**
 * Round 19 of the protocol review (record docs/reviews/2026-12-13-r19-triage-protocol.md).
 *
 * R19P-B4 (05 REQ-P51, REQ-P57 point 2): round 18 took the intrinsic `then` when the module loads, but the helpers still
 * read the live `Promise.resolve` (`settle`, the rule for a value that is no object) and the global `Promise` constructor
 * (the rule's own promise): a host that replaced either after the module loaded made `settle`, `whenRejected` and
 * `quietly` throw (B's `p1-intrinsics.mjs`, patches `resolve`, `globalPromiseThrows`). Both are taken when the module
 * loads now. `Promise[Symbol.species]`, which the intrinsic `then` reads itself, is 10 LIM-113's: a host that makes it
 * throw makes the rule's promises unusable; the helpers still do not throw (`whenRejected` gives its handlers through
 * `attach`), and what they would have told is not told.
 * Each patch is in place only while the helpers are called (synchronously); the original is back before anything is
 * awaited.
 */
import { describe, expect, it } from 'vitest';
import { quietly, settle, whenRejected } from '../src/index';

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
const NativePromise = Promise;
const nativeThen = Promise.prototype.then;

/** runs `fn` with the patch in place; what it threw, or 'ok' */
function patched(patch: () => () => void, fn: () => void): string {
    const undo = patch();
    try {
        fn();
        return 'ok';
    } catch (e) {
        return `THREW ${String(e)}`;
    } finally {
        undo();
    }
}

const resolveThrows = () => {
    const was = Promise.resolve;
    Promise.resolve = (() => {
        throw new Error('host Promise.resolve');
    }) as unknown as typeof Promise.resolve;
    return () => void (Promise.resolve = was);
};
const globalThrows = () => {
    const g = globalThis as { Promise: unknown };
    const was = g.Promise;
    const fake = function () {
        throw new Error('host Promise ctor');
    };
    fake.prototype = NativePromise.prototype;
    g.Promise = fake;
    return () => void (g.Promise = was);
};
const speciesThrows = () => {
    Object.defineProperty(NativePromise, Symbol.species, {
        get() {
            throw new Error('host species');
        },
        configurable: true,
    });
    return () => void delete (NativePromise as unknown as Record<symbol, unknown>)[Symbol.species];
};

describe('R19P-B4 / 05 REQ-P57 point 2: `Promise.resolve` and the `Promise` constructor replaced after the module loaded change nothing in the helpers', () => {
    for (const [name, patch] of [
        ['Promise.resolve throws', resolveThrows],
        ['the global Promise is a function that throws', globalThrows],
    ] as const) {
        it(`${name} (B's p1-intrinsics): settle, whenRejected and quietly do not throw, and their outcomes are as without it`, async () => {
            const told: string[] = [];
            const outcomes: Promise<unknown>[] = [];
            const out = {
                'settle(() => 5)': patched(patch, () => void outcomes.push(settle(() => 5))),
                'settle(() => thenable)': patched(patch, () => void outcomes.push(settle(() => ({ then: (yes: (v: unknown) => void) => yes(7) })))),
                'settle(() => throws)': patched(patch, () =>
                    void outcomes.push(
                        settle(() => {
                            throw new Error('thrown');
                        })
                    )
                ),
                'whenRejected(rejecting thenable)': patched(patch, () => whenRejected({ then: (_: unknown, no: (e: unknown) => void) => no(new Error('t')) }, (e) => told.push(String(e)))),
                'quietly(() => rejecting thenable)': patched(patch, () => quietly(() => ({ then: (_: unknown, no: (e: unknown) => void) => no(new Error('q')) }))),
            };
            expect(Object.values(out)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
            for (let i = 0; i < 5; i++) await turn();
            const got = await Promise.all(outcomes.map((p) => nativeThen.call(p, (r: unknown) => r, (e: unknown) => ({ rejected: String(e) }))));
            expect(got.map((r) => JSON.stringify(r))).toEqual(['{"value":5}', '{"value":7}', '{"error":{}}']);
            expect(told).toEqual(['Error: t']);
        });
    }

    it('10 LIM-113: a `Promise[Symbol.species]` that throws: whenRejected and quietly do not throw (round 19: through `attach`); what they would tell is not told', async () => {
        const told: string[] = [];
        const out = [
            patched(speciesThrows, () => whenRejected({ then: (_: unknown, no: (e: unknown) => void) => no(new Error('t')) }, (e) => told.push(String(e)))),
            patched(speciesThrows, () => quietly(() => 5)),
            patched(speciesThrows, () => whenRejected({ a: 1 })),
        ];
        expect(out).toEqual(['ok', 'ok', 'ok']);
        for (let i = 0; i < 5; i++) await turn();
        expect(told).toEqual([]);
        // and with species as it was, the same call tells
        whenRejected({ then: (_: unknown, no: (e: unknown) => void) => no(new Error('t')) }, (e) => told.push(String(e)));
        for (let i = 0; i < 5; i++) await turn();
        expect(told).toEqual(['Error: t']);
    });
});
