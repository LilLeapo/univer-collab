/**
 * Round 17 of the protocol review (R17P-B2, found by the author in the final runs: 05 REQ-P51, REQ-P57; 10 LIM-182; record
 * docs/reviews/2026-12-12-r17-triage-protocol.md). `whenRejected` gives what a caller's function returned 05 REQ-P57's
 * rule in a promise of its own (`outcomeOf`), and never throws. With the caller's stack nearly full, the rule itself can
 * run out of stack in that promise's executor (reading `then`, `attach`, `handled`): the promise was rejected with the
 * RangeError, and nothing handled it (a rejection nobody handles ends a Node process by default; vitest counted 16 in
 * session.r17's sweeps, where the session gives a refused element of a flush to `whenRejected`), and a rejected promise
 * handed over got no handler either. Now that rejection is handled, and the value is given a handler from the fresh
 * stack of the rejection's callback.
 *
 * Swept: a recursion to each depth, then `whenRejected` on a rejected promise, on an object with no `then`, and on a
 * thenable that rejects, until 300 depths in a row are not reached. Every rejection nobody handled is counted. Where
 * `whenRejected` itself throws (the stack ran out on the way in: LIM-182, any call may), the caller knows and handles the
 * value itself, as this sweep does; what is counted is what the rule leaves behind when it returned.
 *
 * What is left (10 LIM-182): a rejected promise handed over in the last few depths the stack allows is given its handler
 * by the rule (`attach`), but Node notes "a handler was added after the rejection" in JavaScript of its own on the same
 * stack (V8's PromiseRejectCallback), which runs out of it (Node prints `Exception in PromiseRejectCallback`): Node then
 * reports the promise as unhandled although it has a handler, and nothing in JavaScript can tell Node otherwise. So for
 * a rejected promise, the promise's own rejection may be reported at the stack's end (16 of 10 008 depths, the deepest
 * 16), and nothing else: no rejection of the rule's own (the RangeError) at any depth.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { whenRejected } from '../src/index';

let unhandled: { reason: unknown; promise: Promise<unknown> }[] = [];
const onUnhandled = (reason: unknown, promise: Promise<unknown>): void => {
    unhandled.push({ reason, promise });
};
/** the depth at which each value of the sweep was handed over */
let depthOf = new WeakMap<object, number>();
beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
});

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

let told = 0;

function sweep(make: () => unknown): { reached: number; threw: number } {
    let reached = 0;
    let threw = 0;
    told = 0;
    let missed = 0;
    depthOf = new WeakMap();
    for (let target = 0; target <= 60_000 && missed < 300; target++) {
        const value = make();
        depthOf.set(value as object, target);
        let at = false;
        const deep = (n: number): void => {
            if (n < target) return deep(n + 1);
            at = true;
            whenRejected(value, () => told++);
        };
        let thrown = false;
        try {
            deep(0);
        } catch {
            thrown = true;
        }
        // the caller's own: a value whenRejected never got (a depth not reached), or got and threw at, is handled here
        if (!at || thrown) {
            if (value instanceof Promise) value.then(undefined, () => undefined);
        }
        if (thrown && at) threw++;
        if (!at) {
            missed++;
            continue;
        }
        missed = 0;
        reached = target;
    }
    return { reached, threw };
}

describe('R17P-B2 / 05 REQ-P51, REQ-P57, 10 LIM-182: whenRejected with the caller\'s stack nearly full leaves no rejection unhandled', () => {
    for (const [name, make] of [
        ['a rejected promise', () => Promise.reject(new Error('refused'))],
        ['an object with no then', () => ({ a: 1 })],
        ['a thenable that rejects', () => ({ then: (_: unknown, no: (e: unknown) => void) => no(new Error('refused')) })],
    ] as const) {
        it(`${name}, at every depth`, async () => {
            const r = sweep(make);
            for (let i = 0; i < 5; i++) await turn();
            // the value's own rejection, reported by Node at the stack's end although the rule gave it a handler (above)
            const atEnd = unhandled.filter((u) => String(u.reason) === 'Error: refused' && (depthOf.get(u.promise) ?? -1) >= r.reached - 100);
            const other = unhandled.filter((u) => !atEnd.includes(u)).map((u) => `${String(u.reason).slice(0, 60)} at ${depthOf.get(u.promise) ?? 'a promise of the rule'}`);
            console.log(`R17WHEN ${name}: ${r.reached} depths reached, whenRejected threw at ${r.threw}; ${told} told (onRejected); ${unhandled.length} rejection(s) nobody handled: ${atEnd.length} the value's own at the stack's end (Node), ${other.length} other`);
            expect(r.reached).toBeGreaterThan(1000);
            expect(other).toEqual([]);
            if (name !== 'a rejected promise') expect(atEnd).toEqual([]);
        });
    }
});
