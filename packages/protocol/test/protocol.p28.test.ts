/**
 * Round 28 of the protocol review (docs/reviews/2026-12-15-r28-triage-protocol.md), the protocol's helper for reviewer B's
 * R28P-B2 (05 REQ-P60, REQ-P73): `handledEach(xs, from)` gives every promise among `xs` from `from` on a handler that does
 * nothing (`handled`, REQ-P59), with `Error.stackTraceLimit` at 0 while it runs, given back after. The session calls it on
 * a copy put back (07 REQ-C85): what the copy refused before, and what it did not get to (`session.p28.test.ts`, "R28P-B2").
 * A promise given a handler by the intrinsic `then` has its species looked up (its `constructor` read once): that is what
 * these tests count; a rejected promise left without one would fail the run (vitest reports it).
 */
import { describe, expect, it } from 'vitest';
import { handledEach } from '../src/index';

/** a rejected promise whose `constructor` read (the intrinsic then's species look-up) is counted, and calls `seen` */
function counted(seen: () => void): { p: Promise<never>; reads: () => number } {
    let n = 0;
    const p = Promise.reject(new Error('a rejected element'));
    Object.defineProperty(p, 'constructor', {
        get() {
            n++;
            seen();
            return Promise;
        },
    });
    return { p, reads: () => n };
}

describe('R28P-B2 / 05 REQ-P60, REQ-P73: handledEach gives each promise from `from` on its handler, quietly', () => {
    it('from `from` on every promise gets a handler (its species read once), none before it; other values are passed over', async () => {
        const before = counted(() => {});
        const a = counted(() => {});
        const b = counted(() => {});
        const xs: unknown[] = [before.p, a.p, { then: 1 }, 7, null, b.p];
        handledEach(xs, 1);
        expect([before.reads(), a.reads(), b.reads()]).toEqual([0, 1, 1]);
        // the one before `from` is the caller's: handle it here, so that the run ends clean
        before.p.catch(() => {});
        await new Promise((r) => setTimeout(r, 0));
    });

    it('Error.stackTraceLimit is 0 while it runs (an error made meanwhile has no frames) and given back after', () => {
        const limits: unknown[] = [];
        const was = Error.stackTraceLimit;
        try {
            // a value no earlier call can have left behind
            Error.stackTraceLimit = 17;
            const x = counted(() => limits.push(Error.stackTraceLimit));
            handledEach([x.p], 0);
            expect(limits).toEqual([0]);
            expect(Error.stackTraceLimit).toBe(17);
        } finally {
            Error.stackTraceLimit = was;
        }
    });

    it('a stackTraceLimit that cannot be written is left as it is, and every promise still gets its handler', () => {
        const d = Reflect.getOwnPropertyDescriptor(Error, 'stackTraceLimit')!;
        const limits: unknown[] = [];
        try {
            Object.defineProperty(Error, 'stackTraceLimit', { value: 5, writable: false, configurable: true });
            const x = counted(() => limits.push(Error.stackTraceLimit));
            handledEach([x.p], 0);
            expect(limits).toEqual([5]);
            expect(Error.stackTraceLimit).toBe(5);
        } finally {
            Object.defineProperty(Error, 'stackTraceLimit', d);
        }
    });

    it('an empty list, or `from` past its end, does nothing and touches nothing', () => {
        const x = counted(() => {});
        handledEach([], 0);
        handledEach([x.p], 1);
        expect(x.reads()).toBe(0);
        x.p.catch(() => {});
    });
});
