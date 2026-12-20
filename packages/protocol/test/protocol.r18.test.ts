/**
 * Round 18 of the protocol review (record docs/reviews/2026-12-12-r18-triage-protocol.md).
 *
 * R18P-B3 (05 REQ-P51, REQ-P57 point 2): `whenRejected` gave its own promise its handlers through the live
 * `Promise.prototype.then`, and so did `quietly` (which is `whenRejected`): a host that replaced `then` after the protocol
 * module loaded (a polyfill, a zone library, instrumentation, a test double) made them throw, and the session calls every
 * listener through `quietly`. And the rule adopted the outcome of a thenable fulfilled with a thenable by `resolve(promise)`,
 * which reads the live `then` too: a `then` that throws rejected the outcome that never rejects. Now both use the intrinsic
 * taken when the module loads (B's `p4-then-patched.mjs`).
 *
 * R18P-B6 (05 REQ-P51 point 2, 10 LIM-182): the two ways `whenRejected` gives `x` a handler after the stack ran out inside
 * the rule had no test (B's mutants P01, P03). The same effect as the overflow, injected (B's `k18-whenrejected.mjs`):
 * - attach: the intrinsic `then` fails at its call twice (the rule's `attach`, then its call of `x.then`): the outcome is a
 *   failure while `x` has no handler; the callback, on a fresh stack, gives it one;
 * - executor: the rule's own promise is rejected with the RangeError (the stack ran out in its executor): that rejection
 *   and `x` are both handled.
 * A rejection nobody handles is counted here (vitest reports it too); the test asserts there is none.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handled, quietly, settle, whenRejected } from '../src/index';

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
const real = Promise.prototype.then;

describe('R18P-B3 / 05 REQ-P57 point 2, REQ-P51: a `then` replaced after the module loaded changes nothing in the helpers', () => {
    /** runs `fn` while `Promise.prototype.then` throws; the original is back before anything is awaited */
    const patched = (fn: () => void): string => {
        Promise.prototype.then = function () {
            throw new Error('patched then');
        } as typeof Promise.prototype.then;
        try {
            fn();
            return 'ok';
        } catch (e) {
            return `THREW ${String(e)}`;
        } finally {
            Promise.prototype.then = real;
        }
    };

    it('whenRejected, quietly, handled and settle do not throw (B: p4-then-patched.mjs)', async () => {
        const p = real.call(Promise.reject(new Error('refused')), undefined, () => undefined) as Promise<unknown>;
        const told: unknown[] = [];
        const out = {
            'whenRejected(object)': patched(() => whenRejected({ a: 1 })),
            'whenRejected(promise)': patched(() => whenRejected(p)),
            'whenRejected(rejected promise, onRejected)': patched(() => whenRejected(Promise.reject(new Error('told')), (e) => told.push(e))),
            'quietly(() => promise)': patched(() => quietly(() => p)),
            'handled(promise)': patched(() => handled(p)),
            'settle(() => promise)': patched(() => void settle(() => p)),
        };
        expect(out).toEqual({
            'whenRejected(object)': 'ok',
            'whenRejected(promise)': 'ok',
            'whenRejected(rejected promise, onRejected)': 'ok',
            'quietly(() => promise)': 'ok',
            'handled(promise)': 'ok',
            'settle(() => promise)': 'ok',
        });
        for (let i = 0; i < 5; i++) await turn();
        expect(told.map(String)).toEqual(['Error: told']);
    });

    it('a thenable fulfilled with a promise: the outcome is its value, not the patched `then`\'s throw', async () => {
        let outcome: Promise<{ value: unknown } | { error: unknown }> | undefined;
        // the thenable calls back at once, so the rule adopts the inner outcome while `then` is replaced
        const thenable = { then: (yes: (v: unknown) => void) => yes(Promise.resolve(5)) };
        expect(patched(() => (outcome = settle(() => thenable)))).toBe('ok');
        const r = await outcome!.then(
            (v) => v,
            (e: unknown) => ({ rejected: String(e) })
        );
        expect(r).toEqual({ value: 5 });
    });
});

describe('R18P-B6 / 05 REQ-P51 point 2, 10 LIM-182: the stack runs out inside the rule; `x` still gets a handler (P01, P03)', () => {
    let unhandled: string[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(String((reason as { message?: unknown })?.message ?? reason).slice(0, 60));
    beforeEach(() => {
        unhandled = [];
        process.on('unhandledRejection', onUnhandled);
    });
    afterEach(() => {
        process.off('unhandledRejection', onUnhandled);
    });
    const overflow = (): RangeError => new RangeError('Maximum call stack size exceeded');

    it('attach: the intrinsic `then` fails twice, the outcome is a failure: `x` is handled from the callback (P01)', async () => {
        const x = Promise.reject(new Error('refused by the editor'));
        const call = Function.prototype.call;
        let n = 2;
        Function.prototype.call = function (this: unknown, ...a: unknown[]) {
            if (n > 0 && this === real) {
                n--;
                throw overflow();
            }
            return call.apply(this as (...b: unknown[]) => unknown, a as [unknown, ...unknown[]]);
        } as typeof Function.prototype.call;
        try {
            whenRejected(x);
        } finally {
            Function.prototype.call = call;
        }
        expect(n).toBe(0);
        for (let i = 0; i < 5; i++) await turn();
        expect(unhandled).toEqual([]);
    });

    it('executor: the rule\'s own promise is rejected with the RangeError: it and `x` are handled (P03)', async () => {
        // round 19 (R19P-B4): the rule makes its promise with the constructor taken when the module loaded, so a replaced
        // global `Promise` no longer reaches it (protocol.r19.test.ts). The same world, made here another way: the
        // intrinsic `then` fails twice (P01: neither `attach` nor the call of `then` gives `x` its handlers), and the rule's
        // `resolve({ error })` reads the `then` of what it resolves with: a getter on `Object.prototype` that throws the
        // RangeError once rejects the rule's own promise with it, as running out of stack in its executor does
        const x = Promise.reject(new Error('refused by the editor'));
        const call = Function.prototype.call;
        let n = 2;
        let armed = true;
        Function.prototype.call = function (this: unknown, ...a: unknown[]) {
            if (n > 0 && this === real) {
                n--;
                throw overflow();
            }
            return call.apply(this as (...b: unknown[]) => unknown, a as [unknown, ...unknown[]]);
        } as typeof Function.prototype.call;
        Object.defineProperty(Object.prototype, 'then', {
            configurable: true,
            get(this: unknown) {
                if (armed && this !== null && typeof this === 'object' && Object.prototype.hasOwnProperty.call(this, 'error')) {
                    armed = false;
                    throw overflow();
                }
                return undefined;
            },
        });
        try {
            whenRejected(x);
        } finally {
            Function.prototype.call = call;
        }
        try {
            for (let i = 0; i < 5; i++) await turn();
        } finally {
            delete (Object.prototype as { then?: unknown }).then;
        }
        expect(n).toBe(0);
        expect(armed).toBe(false);
        for (let i = 0; i < 5; i++) await turn();
        expect(unhandled).toEqual([]);
    });
});
