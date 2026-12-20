/**
 * Round 20 of the protocol review (docs/reviews/2026-12-13-r20-triage-protocol.md), the protocol package:
 *
 * - R20P-B3 (05 REQ-P67): `writtenWithin`, `JSON.stringify` within a budget of characters, which the session's
 *   `setPresence` writes a state with (07 REQ-C80): what a `toJSON` gives is counted as it is written, so a diamond or a
 *   typed array is given up at once (B's p5: 1.3 s and 537 MiB, 5.8 s and 2.2 GiB); it never takes a text for longer
 *   than it is (a property against `JSON.stringify` itself).
 * - R20P-B4: reviewer B's killers of P04, P05, P06 (B's k20p.test.ts): `parseWritten`'s fault carries the error of a read
 *   that threw. `JSON.parse` / `JSON.stringify` are replaced for one call made inside `parseWritten`; no stack runs out.
 * - R20P-B5: a fast killer of B's P03 (`handled` does not handle the reason of a rejection): the rejected promise that is
 *   the reason is given a handler, which a species getter of its own class sees (no unhandled rejection is waited for).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { handled, NOT_JSON, parseWritten, TOO_LONG, writtenWithin } from '../src/index';
import { seeded } from '../../testkit/src/rng';

const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

describe('R20P-B3 / 05 REQ-P67: writtenWithin', () => {
    const diamond = (n: number): unknown => {
        let v: unknown = { leaf: 1 };
        for (let i = 0; i < n; i++) v = { l: v, r: v };
        return v;
    };

    it('what a toJSON gives is counted as it is written: a diamond 30 levels deep, typed arrays, a shared String object, an array of holes are given up at once', () => {
        const t = cpuMs();
        expect(writtenWithin({ toJSON: () => diamond(30) }, 4096)).toBe(TOO_LONG);
        expect(writtenWithin({ toJSON: () => new Float64Array(50_000_000) }, 4096)).toBe(TOO_LONG);
        expect(writtenWithin({ a: [{ toJSON: () => new Uint8Array(4097) }] }, 4096)).toBe(TOO_LONG);
        const big = new String('x'.repeat(1_000_000));
        expect(writtenWithin({ toJSON: () => Array(10_000).fill(big) }, 4096)).toBe(TOO_LONG);
        expect(writtenWithin({ toJSON: () => new Array(10_000_000) }, 4096)).toBe(TOO_LONG);
        expect(writtenWithin({ toJSON: () => Array(100_000).fill(() => 1) }, 4096)).toBe(TOO_LONG);
        const shared = 'y'.repeat(100_000);
        expect(writtenWithin({ toJSON: () => Array(1_000).fill(shared) }, 4096)).toBe(TOO_LONG);
        const ms = cpuMs() - t;
        console.log(`REQ-P67: seven values given up in ${ms.toFixed(1)} ms of thread CPU`);
        expect(ms).toBeLessThan(200);
    });

    it('the text JSON.stringify writes, at and under the bound: undefined, functions and symbols as members count nothing; null; undefined at the top', () => {
        const quiet: Record<string, unknown> = { a: 1 };
        for (let i = 0; i < 5000; i++) quiet[`f${i}`] = i % 3 === 0 ? undefined : i % 3 === 1 ? () => i : Symbol('s');
        expect(writtenWithin(quiet, 10)).toBe('{"a":1}');
        expect(writtenWithin({ toJSON: () => quiet }, 10)).toBe('{"a":1}');
        expect(writtenWithin(null, 1)).toBe('null');
        expect(writtenWithin(undefined, 0)).toBe(undefined);
        expect(writtenWithin(() => 1, 0)).toBe(undefined);
        expect(writtenWithin({ toJSON: () => undefined }, 0)).toBe(undefined);
        expect(writtenWithin(new Date(0), 100)).toBe(JSON.stringify(new Date(0)));
        expect(writtenWithin({ s: new String('abc'), n: new Number(1), t: new Uint8Array([1, 2]) }, 100)).toBe('{"s":"abc","n":1,"t":{"0":1,"1":2}}');
        // exactly at the bound: 'x' * (n - 8) in {"s":"…"} is n characters
        expect(writtenWithin({ s: 'x'.repeat(92) }, 100)).toBe(`{"s":"${'x'.repeat(92)}"}`);
        // as elements of an array they are written as null: one character each at least
        expect(writtenWithin([undefined, () => 1], 3)).toBe('[null,null]');
        expect(writtenWithin([undefined, () => 1], 2)).toBe(TOO_LONG);
    });

    it('what a toJSON or a getter throws is thrown; a cycle and a BigInt, which JSON.stringify throws for, are NOT_JSON (round 21, R21P-A1: protocol.r21.test.ts)', () => {
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        expect(writtenWithin(cyclic, 1000)).toBe(NOT_JSON);
        expect(writtenWithin({ n: 1n }, 1000)).toBe(NOT_JSON);
        expect(() =>
            writtenWithin(
                {
                    toJSON() {
                        throw new Error('from toJSON');
                    },
                },
                1000
            )
        ).toThrow('from toJSON');
        expect(() =>
            writtenWithin(
                {
                    get a() {
                        throw new RangeError('from a getter');
                    },
                },
                1000
            )
        ).toThrow('from a getter');
    });

    it('property: never takes a text for longer than it is; a text within the bound is the one JSON.stringify writes (2 000 random values)', () => {
        const rng = seeded(20);
        const rnd = (): number => rng.int(0, 999_999) / 1_000_000;
        const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
        const gen = (depth: number): unknown => {
            const k = Math.floor(rnd() * (depth > 3 ? 7 : 12));
            switch (k) {
                case 0:
                    return null;
                case 1:
                    return rnd() < 0.5;
                case 2:
                    return Math.floor(rnd() * 1e6) / 7;
                case 3:
                    return 'é"\\\n'.slice(0, Math.floor(rnd() * 4)) + 'x'.repeat(Math.floor(rnd() * 30));
                case 4:
                    return pick([undefined, () => 1, Symbol('s')]);
                case 5:
                    return new String('s'.repeat(Math.floor(rnd() * 20)));
                case 6:
                    return new Uint8Array(Math.floor(rnd() * 20));
                case 7:
                case 8:
                    return Array.from({ length: Math.floor(rnd() * 6) }, () => gen(depth + 1));
                case 9: {
                    const inner = gen(depth + 1);
                    return { toJSON: () => inner };
                }
                default:
                    return Object.fromEntries(Array.from({ length: Math.floor(rnd() * 6) }, (_, i) => [`k${i}`, gen(depth + 1)]));
            }
        };
        let within = 0;
        let over = 0;
        for (let i = 0; i < 2000; i++) {
            const v = gen(0);
            const text = JSON.stringify(v);
            const most = text === undefined ? 0 : Math.floor(rnd() * (text.length + 10));
            const got = writtenWithin(v, most);
            if (got === TOO_LONG) {
                over++;
                expect(text!.length).toBeGreaterThan(most);
            } else {
                within++;
                expect(got).toBe(text);
            }
            if (text !== undefined) expect(writtenWithin(v, text.length)).toBe(text);
        }
        expect(within).toBeGreaterThan(200);
        expect(over).toBeGreaterThan(200);
    });
});

describe("R20P-B4: reviewer B's killers P04, P05, P06 (B's k20p.test.ts): parseWritten carries the error of a read that threw", () => {
    const parse = JSON.parse;
    const stringify = JSON.stringify;
    afterEach(() => {
        JSON.parse = parse;
        JSON.stringify = stringify;
    });
    const inside = (): boolean => /parseWritten/.test(new Error().stack ?? '');
    const overflow = (): RangeError => new RangeError('Maximum call stack size exceeded');

    it('P06: JSON.parse throws a RangeError: the fault carries it', () => {
        let fired = 0;
        JSON.parse = ((t: string, r?: never) => {
            if (!fired && inside()) {
                fired++;
                throw overflow();
            }
            return parse(t, r);
        }) as typeof JSON.parse;
        const r = parseWritten('{"a":1}');
        JSON.parse = parse;
        expect(fired).toBe(1);
        expect(r).toMatchObject({ fault: expect.stringContaining('is not JSON') });
        expect((r as { error?: unknown }).error).toBeInstanceOf(RangeError);
    });

    it('P04: the write-back of what was read (a text with an escape) throws a RangeError: the fault carries it', () => {
        let fired = 0;
        JSON.stringify = ((v: unknown, ...rest: never[]) => {
            if (!fired && inside()) {
                fired++;
                throw overflow();
            }
            return (stringify as (...a: unknown[]) => string)(v, ...rest);
        }) as typeof JSON.stringify;
        const r = parseWritten('{"a":"\\u0041"}');
        JSON.stringify = stringify;
        expect(fired).toBe(1);
        expect(r).toMatchObject({ fault: expect.stringContaining('is not read back as written') });
        expect((r as { error?: unknown }).error).toBeInstanceOf(RangeError);
    });

    it('P05: the write-back differs from the text (as when the engine misread it, LIM-46), and the second read throws its RangeError (nested deeper than MAX_FRAME_DEPTH): the fault carries it', () => {
        const text = `${'['.repeat(129)}"\\u0041"${']'.repeat(129)}`;
        let fired = 0;
        JSON.stringify = ((v: unknown, ...rest: never[]) => {
            if (!fired && inside()) {
                fired++;
                return 'not the text';
            }
            return (stringify as (...a: unknown[]) => string)(v, ...rest);
        }) as typeof JSON.stringify;
        const r = parseWritten(text);
        JSON.stringify = stringify;
        expect(fired).toBe(1);
        expect(r).toMatchObject({ fault: expect.stringContaining('is not read back as written') });
        expect((r as { error?: unknown }).error).toBeInstanceOf(RangeError);
    });
});

describe("R20P-B5 / 05 REQ-P62: a fast killer of reviewer B's P03", () => {
    it('handled(Promise.reject(p)) gives the rejected promise p that is the reason a handler (its species is read by the intrinsic then); THENABLE_DEPTH deep and no deeper', async () => {
        let looked = 0;
        class Seen<T> extends Promise<T> {
            static override get [Symbol.species]() {
                looked++;
                return Promise;
            }
        }
        const inner = Seen.reject(new Error('inner'));
        handled(Promise.reject(inner));
        for (let i = 0; i < 5; i++) await Promise.resolve();
        const seen = looked;
        // handled here, whatever happened above, before the microtasks run out (no unhandled rejection either way)
        inner.catch(() => {});
        expect(seen).toBe(1);
    });
});
