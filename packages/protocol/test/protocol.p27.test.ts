/**
 * Round 27 of the protocol review (docs/reviews/2026-12-15-r27-triage-protocol.md), the protocol module:
 * - R27P-B1 (05 REQ-P71): no brand check throws for anything a frame holds. `boxedString` asked the intrinsic
 *   `String.prototype.valueOf` of every object with an own `length`, and every JSON object with that key (any client's,
 *   before it is known: `parseJson` -> `nestsDeeperThan`) paid for a TypeError and `attach`'s, at the default
 *   `stackTraceLimit` (reviewer B's p5, p6: a 3.9 MB frame 1.35 to 1.65 s of CPU against 24 to 27 ms). The test counts the
 *   brand checks themselves (deterministic, whatever the machine's load): the intrinsics are wrapped before this file
 *   loads the module (it takes them when it loads), and given back at once; a count runs only around the calls it counts.
 * - R27P-B2 (05 REQ-P72): a Boolean object made in the shape of a raw JSON value (no prototype, one own `rawJSON`) is
 *   written by the engine as `true` or `false`, not as that text: `rawText` gives null for it (B's p10).
 * - R27P-B3 (05 REQ-P63): a member holding a symbol is written as nothing and counted as nothing (reviewer B's V7: counted,
 *   and every test of the project passed).
 */
import { afterAll, describe, expect, it } from 'vitest';

type Brand = 'String' | 'Number' | 'Boolean';
const counts: Record<Brand, number> = { String: 0, Number: 0, Boolean: 0 };
const failed: Record<Brand, number> = { String: 0, Number: 0, Boolean: 0 };
const real = { String: String.prototype.valueOf, Number: Number.prototype.valueOf, Boolean: Boolean.prototype.valueOf } as const;
let counting = false;
function wrap(brand: Brand): void {
    const intrinsic = real[brand] as (this: unknown) => unknown;
    const counted = function (this: unknown): unknown {
        if (!counting) return intrinsic.call(this);
        counts[brand]++;
        try {
            return intrinsic.call(this);
        } catch (e) {
            failed[brand]++;
            throw e;
        }
    };
    (globalThis[brand].prototype as { valueOf: unknown }).valueOf = counted;
}
wrap('String');
wrap('Number');
wrap('Boolean');
// the module takes the intrinsics when it loads (the wrapped ones, here): nothing of this file loaded it before
const P = await import('../src/index');
String.prototype.valueOf = real.String;
Number.prototype.valueOf = real.Number;
Boolean.prototype.valueOf = real.Boolean;
afterAll(() => {
    counting = false;
});

/** the brand checks `f` made: of a String object (calls/throws), and of a Number or a Boolean object (calls/throws) */
function counted(f: () => unknown): { string: string; boxes: string } {
    for (const b of ['String', 'Number', 'Boolean'] as const) counts[b] = failed[b] = 0;
    counting = true;
    try {
        f();
    } finally {
        counting = false;
    }
    return { string: `${counts.String}/${failed.String}`, boxes: `${counts.Number + counts.Boolean}/${failed.Number + failed.Boolean}` };
}
const NONE = { string: '0/0', boxes: '0/0' };

const N = 20_000;
const many = (member: string): string => Array.from({ length: N }, () => member).join(',');

describe('R27P-B1 / 05 REQ-P71: no brand check throws for what a frame holds', () => {
    it('the wrapping counts: a String object in a state the host gives is looked at by its brand check, an arguments object is not', () => {
        const args = (function (..._a: unknown[]) {
            // biome-ignore lint: an arguments object, on purpose
            return arguments;
        })(1, 2);
        // (`valuesMoreThan` asks `boxedValue` of each object it would list: the host's own state, at most `most` of them)
        expect(counted(() => P.valuesMoreThan({ s: new String('abc') }, 10)).string).toBe('1/0');
        expect(counted(() => P.valuesMoreThan({ a: args }, 10)).string).toBe('0/0');
    });

    for (const [name, member] of [
        ['{"length":1}', '{"length":1}'],
        ['{"length":"x","rawJSON":"1"}', '{"length":"x","rawJSON":"1"}'],
        ['{"rawJSON":"1"}', '{"rawJSON":"1"}'],
        ['[{"length":[{"length":0}]}]', '[{"length":[{"length":0}]}]'],
    ] as const) {
        it(`${N} of ${name}: the server's parse of a submit, a ping and a presence frame, and the session's of a frame from the server, make no brand check`, () => {
            const submit = `{"type":"submit","seq":1,"base":0,"ops":[${many(member)}]}`;
            const ping = `{"type":"ping","t":1,"x":[${many(member)}]}`;
            const presence = `{"type":"presence","state":{"a":[${Array.from({ length: 200 }, () => member).join(',')}]}}`;
            const fromServer = `{"type":"presence","client":"c","user":"u","state":{"a":[${Array.from({ length: 200 }, () => member).join(',')}]}}`;
            expect(counted(() => expect(P.parseClientMessage(submit).ok).toBe(true))).toEqual(NONE);
            expect(counted(() => expect(P.parseClientMessage(ping).ok).toBe(true))).toEqual(NONE);
            expect(counted(() => P.parseClientMessage(presence))).toEqual(NONE);
            expect(counted(() => P.parseServerMessage(fromServer))).toEqual(NONE);
            // the session's own look at a presence state it was sent (07 REQ-C80), and what a refusal names (`shownValue`)
            const state = JSON.parse(`{"a":[${many(member)}]}`) as unknown;
            expect(counted(() => P.nestsDeeperThan(state, P.MAX_PRESENCE_DEPTH))).toEqual(NONE);
            expect(counted(() => P.shownValue(state))).toEqual(NONE);
        });
    }

    it('a frame nested deeper than the frame may be (refused): no brand check either', () => {
        const deep = `{"type":"ping","t":1,"x":${'{"length":'.repeat(P.LIMITS.MAX_FRAME_DEPTH + 5)}1${'}'.repeat(P.LIMITS.MAX_FRAME_DEPTH + 5)}}`;
        expect(counted(() => expect(P.parseClientMessage(deep).ok).toBe(false))).toEqual(NONE);
        const state = JSON.parse(`{"a":${'{"length":'.repeat(P.MAX_PRESENCE_DEPTH + 5)}1${'}'.repeat(P.MAX_PRESENCE_DEPTH + 5)}}`) as unknown;
        expect(counted(() => expect(P.nestsDeeperThan(state, P.MAX_PRESENCE_DEPTH)).toBe(true))).toEqual(NONE);
    });

    it('a String object is still one: its own `length` is the one StringCreate makes (not writable, not enumerable, not configurable), whatever its prototype; an object only claiming one is not', () => {
        const s = Object.setPrototypeOf(new String('abc'), null) as object;
        // listed by its keys, it would be 2 + 3 values
        expect(P.valuesMoreThan({ s }, 2)).toBe(false);
        expect(P.writtenWithin({ s: new String('x'.repeat(50)) }, 10)).toBe(P.TOO_LONG);
        const claims = Object.defineProperty({}, 'length', { value: 3, writable: false, enumerable: false, configurable: false });
        expect(counted(() => P.valuesMoreThan({ claims }, 10)).string).toBe('1/1');
        expect(P.shownValue(new String('abc'))).toBe('a String object ("abc")');
        expect(P.shownValue({ length: 1 })).toBe('{"length":1}');
    });
});

describe('R27P-B2 / 05 REQ-P72: a Number or a Boolean object shaped as a raw JSON value is no raw value', () => {
    const shaped = (box: object, text: string): object => {
        Object.setPrototypeOf(box, null);
        Object.defineProperty(box, 'rawJSON', { value: text, enumerable: true, writable: true, configurable: true });
        return box;
    };
    it("reviewer B's p10: a Boolean object so shaped is written as `true`, and counted so, as a member, in an array and deep", () => {
        for (const len of [10, 5000, 300_000]) {
            const b = shaped(new Boolean(true), 'x'.repeat(len));
            expect(P.rawText(b)).toBeNull();
            for (const state of [{ k: b }, { k: [b, b] }, { a: { b: [{ c: b }] } }]) {
                const text = JSON.stringify(state);
                expect(text.length).toBeLessThan(40);
                expect(P.valuesMoreThan(state, 4096)).toBe(false);
                expect(P.writtenWithin(state, 4096)).toBe(text);
                expect(P.nestsDeeperThan(state, P.MAX_PRESENCE_DEPTH, 4097, true)).toBe(false);
            }
        }
    });
    it('a Number object so shaped: no raw value either (the engine throws its TypeError for it, and so does `writtenWithin`)', () => {
        const n = shaped(new Number(1), 'x'.repeat(5000));
        expect(P.rawText(n)).toBeNull();
        expect(() => JSON.stringify({ k: n })).toThrow(TypeError);
        expect(() => P.writtenWithin({ k: n }, 4096)).toThrow(TypeError);
    });
    it("the engine's raw JSON value, and an object made in its shape, are still taken by their text", () => {
        const plain = Object.create(null) as Record<string, unknown>;
        plain.rawJSON = '12345';
        expect(P.rawText(plain)).toBe('12345');
        const rawJSON = (JSON as unknown as { rawJSON?: (t: string) => object }).rawJSON;
        if (rawJSON) {
            expect(P.rawText(rawJSON('123456789'))).toBe('123456789');
            expect(P.writtenWithin({ k: rawJSON('1'.repeat(5000)) }, 4096)).toBe(P.TOO_LONG);
        }
    });
});

describe('R27P-B3 / 05 REQ-P63: members written as nothing are counted as nothing', () => {
    for (const [name, make] of [
        ['a symbol', () => Symbol('s')],
        ['undefined', () => undefined],
        ['a function', () => () => 1],
    ] as const) {
        it(`reviewer B's p12: a state of 4 200 members each holding ${name} is written as {} and is no more than 4 096 values`, () => {
            const state: Record<string, unknown> = {};
            for (let i = 0; i < 4200; i++) state[`k${i}`] = make();
            expect(JSON.stringify(state)).toBe('{}');
            expect(P.valuesMoreThan(state, 4096)).toBe(false);
            expect(P.writtenWithin(state, 4096)).toBe('{}');
        });
    }
});
