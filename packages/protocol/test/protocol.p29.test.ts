/**
 * Round 29 of the protocol review (docs/reviews/2026-12-15-r29-triage-protocol.md), the protocol's helper for what still
 * left a residue after the warm-up of reviewer A's R29P-A1 (05 REQ-P74; 07 REQ-C110, 10 LIM-182): `warmRules()` runs
 * `handledEach`, `handled`, the brand check of `attach` and the rule of `whenRejected` for an object (`outcomeOf`), on an
 * object that is no promise and whose `then` is no function. The session calls it at the end of every step, so that V8's
 * bytecode flushing never leaves these to be compiled again at the end of the host's stack (`session.cold.p29.test.ts`).
 * What may run of anybody's code is only the intrinsic `then`'s species look-up of the rule's own promise (10 LIM-113):
 * these tests count it through `Promise.prototype.constructor`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { warmRules } from '../src/index';

const ctor = Reflect.getOwnPropertyDescriptor(Promise.prototype, 'constructor')!;
afterEach(() => void Object.defineProperty(Promise.prototype, 'constructor', ctor));

/** counts the reads of `Promise.prototype.constructor` (the species look-up of the intrinsic `then`), calling `seen` */
function countReads(seen: () => void): () => number {
    let n = 0;
    Object.defineProperty(Promise.prototype, 'constructor', {
        configurable: true,
        get() {
            n++;
            seen();
            return Promise;
        },
    });
    return () => n;
}

describe('05 REQ-P74: warmRules runs the rule once, quietly, calling nobody', () => {
    it('returns, throws nothing, leaves no rejection; what runs meanwhile is the look-up of its own promise, with stackTraceLimit 0, given back after', async () => {
        const limits: unknown[] = [];
        const was = Error.stackTraceLimit;
        try {
            // a value no earlier call can have left behind
            Error.stackTraceLimit = 17;
            const reads = countReads(() => limits.push(Error.stackTraceLimit));
            expect(warmRules()).toBeUndefined();
            Object.defineProperty(Promise.prototype, 'constructor', ctor);
            expect(reads()).toBe(1);
            expect(limits).toEqual([0]);
            expect(Error.stackTraceLimit).toBe(17);
        } finally {
            Error.stackTraceLimit = was;
        }
        // its handlers run (nothing): a rejection left would fail the run
        await new Promise((r) => setTimeout(r, 0));
    });

    it('a stackTraceLimit that cannot be written is left as it is', () => {
        const d = Reflect.getOwnPropertyDescriptor(Error, 'stackTraceLimit')!;
        try {
            Object.defineProperty(Error, 'stackTraceLimit', { value: 5, writable: false, configurable: true });
            warmRules();
            expect(Error.stackTraceLimit).toBe(5);
        } finally {
            Object.defineProperty(Error, 'stackTraceLimit', d);
        }
    });

    it("a species look-up that throws (the host's getter) is caught: warmRules still returns", () => {
        let threw: unknown = null;
        Object.defineProperty(Promise.prototype, 'constructor', {
            configurable: true,
            get() {
                throw new Error('host constructor');
            },
        });
        try {
            warmRules();
        } catch (e) {
            threw = e;
        } finally {
            // before the runner awaits anything (it reads a promise's constructor)
            Object.defineProperty(Promise.prototype, 'constructor', ctor);
        }
        expect(threw).toBeNull();
    });
});
