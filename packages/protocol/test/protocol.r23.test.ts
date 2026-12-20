/**
 * Round 23 of the protocol review (docs/reviews/2026-12-14-r23-triage-protocol.md), the protocol's helpers:
 *
 * - R23P-B1 (05 REQ-P67 (2), REQ-P50, REQ-P62): to tell the engine's own "Invalid string length" from a value the host's
 *   `toJSON` threw, `writtenWithin` asked `instanceof RangeError` of the thrown value and read its own `message`: a revoked
 *   Proxy came out as the engine's TypeError instead of the value thrown, and a `getPrototypeOf` trap of any thrown value
 *   ran inside the helper (reviewer B's q8 (a), (b)). Now it reads as `stackOut` does (07 REQ-C71): intrinsics taken at load,
 *   inside `attempt`, the own `message` data member first and the prototype only when that is the engine's words; no getter
 *   runs, and a failure of the read throws the value on as it was. A Proxy that answers both as the engine's RangeError
 *   would is taken for one (B's q8 (c)): its traps run as REQ-P65's look runs a Proxy's, and the answer is the host's own.
 * - R23P-B3: reviewer B's killers of X06, X13, X14, X15 and X18 (its q11-rawshape), mutants of round 22's `rawText` and
 *   `writtenWithin` that survived the project's tests.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { NOT_JSON, rawText, TOO_LONG, valuesMoreThan, writtenWithin } from '../src/index';

const throwing = (e: unknown) => ({
    a: {
        toJSON() {
            throw e;
        },
    },
});
/** what `writtenWithin` did with a state whose toJSON throws `e`: its answer, or the value it threw */
const outcome = (e: unknown): { answer: unknown } | { threw: unknown } => {
    try {
        return { answer: writtenWithin(throwing(e), 4096) };
    } catch (thrown) {
        return { threw: thrown };
    }
};
const nul = (o: Record<string, unknown>) => Object.assign(Object.create(null) as Record<string, unknown>, o);

describe("R23P-B1 / 05 REQ-P67 (2), REQ-P50: writtenWithin reads a thrown value only as stackOut does, and throws it on as it was", () => {
    it("reviewer B's q8 (a): a revoked Proxy thrown by a toJSON is thrown on as it was (round 22: the engine's TypeError of `instanceof`)", () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const r = outcome(proxy);
        expect('threw' in r && r.threw === proxy).toBe(true);
    });

    it("reviewer B's q8 (b): no getPrototypeOf trap of the thrown value runs unless its own message is the engine's words; the value is thrown on", () => {
        let proto = 0;
        let own = 0;
        const thrown = new Proxy(
            { marker: 1 },
            {
                getPrototypeOf() {
                    proto++;
                    throw new Error('the trap');
                },
                getOwnPropertyDescriptor(t, k) {
                    own++;
                    return Reflect.getOwnPropertyDescriptor(t, k);
                },
            }
        );
        const r = outcome(thrown);
        expect('threw' in r && r.threw === thrown).toBe(true);
        expect(proto).toBe(0);
        expect(own).toBe(1);
        // a trap that throws in the read: the value is thrown on, not the trap's error
        const trapThrows = new Proxy(new RangeError('Invalid string length'), {
            getOwnPropertyDescriptor() {
                throw new Error('the trap');
            },
        });
        const t = outcome(trapThrows);
        expect('threw' in t && t.threw === trapThrows).toBe(true);
    });

    it("reviewer B's q8 (c), by design: a Proxy that answers as the engine's RangeError would (an own message in its words, RangeError.prototype) is TOO_LONG; one that does not, is thrown on", () => {
        let ran = 0;
        const posing = new Proxy(new RangeError('x'), {
            getOwnPropertyDescriptor(t, p) {
                ran++;
                return p === 'message' ? { value: 'Invalid string length: made up by the host', configurable: true, enumerable: false, writable: true } : Reflect.getOwnPropertyDescriptor(t, p);
            },
        });
        expect(outcome(posing)).toEqual({ answer: TOO_LONG });
        expect(ran).toBe(1);
        let proto = 0;
        const plain = new Proxy(
            {},
            {
                getOwnPropertyDescriptor: (_t, p) => (p === 'message' ? { value: 'Invalid string length', configurable: true, enumerable: false, writable: true } : undefined),
                getPrototypeOf() {
                    proto++;
                    return Object.prototype;
                },
            }
        );
        const r = outcome(plain);
        expect('threw' in r && r.threw === plain).toBe(true);
        expect(proto).toBe(1);
    });

    it("only this realm's own RangeError, its message an own data member beginning with the engine's words: a subclass, another realm's, an accessor message are thrown on (no getter runs)", () => {
        expect(outcome(new RangeError('Invalid string length'))).toEqual({ answer: TOO_LONG });
        class Mine extends RangeError {}
        const sub = new Mine('Invalid string length');
        expect(outcome(sub)).toEqual({ threw: sub });
        const foreign = runInNewContext("new RangeError('Invalid string length')") as unknown;
        expect(outcome(foreign)).toEqual({ threw: foreign });
        let got = 0;
        const accessor = Object.defineProperty(new RangeError('x'), 'message', {
            get() {
                got++;
                return 'Invalid string length';
            },
        });
        expect(outcome(accessor)).toEqual({ threw: accessor });
        expect(got).toBe(0);
        const inherited = Object.create(Object.assign(Object.create(RangeError.prototype) as object, { message: 'Invalid string length' })) as object;
        expect(outcome(inherited)).toEqual({ threw: inherited });
    });

    it('the read uses intrinsics taken when the module loaded: a host that replaced String.prototype.startsWith or Object.getPrototypeOf changes nothing', () => {
        const startsWith = String.prototype.startsWith;
        const getPrototypeOf = Object.getPrototypeOf;
        try {
            String.prototype.startsWith = () => {
                throw new Error('replaced');
            };
            Object.getPrototypeOf = () => {
                throw new Error('replaced');
            };
            expect(outcome(new RangeError('Invalid string length'))).toEqual({ answer: TOO_LONG });
        } finally {
            String.prototype.startsWith = startsWith;
            Object.getPrototypeOf = getPrototypeOf;
        }
    });
});

describe("R23P-B3: reviewer B's q11-rawshape (X06, X13, X14, X15, X18)", () => {
    it("R1 (X06, 05 REQ-P63): a rawJSON member that is no string is no raw value, though it has a length: valuesMoreThan looks into it", () => {
        const wide: Record<string, unknown> = { length: 3 };
        for (let i = 0; i < 500; i++) wide[`k${i}`] = 1;
        const v = nul({ rawJSON: wide });
        expect(rawText(v)).toBe(null);
        expect(valuesMoreThan(v, 100)).toBe(true);
        expect(rawText(nul({ rawJSON: Array.from({ length: 5 }, () => 1) }))).toBe(null);
    });

    it('R2 (X13, 05 REQ-P67): a Proxy of a raw value that the engine walks into is counted as an object (1) and its member as any other: 17 characters, refused at 16', () => {
        const p = new Proxy(nul({ rawJSON: '12345' }), {});
        expect(writtenWithin(p, 16)).toBe(TOO_LONG);
        expect(writtenWithin(p, 17)).toBe('{"rawJSON":"12345"}');
    });

    it('R3 (X14, 05 REQ-P67): a shaped raw value whose keys the engine lists as 2 001 is TOO_LONG for 4 096 (its text is taken back once, at its own member only)', () => {
        let listed = 0;
        const target = nul({ rawJSON: 'x'.repeat(3000) });
        const keys = ['rawJSON', ...Array.from({ length: 2000 }, (_, i) => `k${i}`)];
        const p = new Proxy(target, {
            ownKeys: () => (++listed <= 1 ? ['rawJSON'] : keys),
            getOwnPropertyDescriptor: (t, k) => (k === 'rawJSON' ? Reflect.getOwnPropertyDescriptor(t, k) : { value: 1, enumerable: true, configurable: true, writable: true }),
            get: (t, k) => (k === 'rawJSON' ? (t as { rawJSON: string }).rawJSON : 1),
        });
        expect(writtenWithin(p, 4096)).toBe(TOO_LONG);
    });

    it('R4 (X15, 05 REQ-P67): a cycle through a shaped raw value is NOT_JSON, not the engine\'s TypeError', () => {
        const target = nul({ rawJSON: '12345' });
        const p: object = new Proxy(target, { get: (_t, k) => (k === 'rawJSON' ? { back: p } : undefined) });
        expect(writtenWithin(p, 4096)).toBe(NOT_JSON);
    });

    it("R5 (X18, 05 REQ-P67 (2)): a RangeError whose message only mentions the engine's words (not at its start) is thrown on", () => {
        const e = new RangeError('the host says: Invalid string length');
        expect(outcome(e)).toEqual({ threw: e });
    });
});
