/**
 * Round 21 of the protocol review (docs/reviews/2026-12-13-r21-triage-protocol.md), the protocol package:
 *
 * - R21P-A1 (05 REQ-P67): `writtenWithin` counts the key of every member it writes, once on every path to its object: a
 *   diamond 10 levels deep with two keys of 10^5 characters was written out to 2 * 10^8 characters before it was refused,
 *   and with keys of 3 * 10^5 the engine threw `RangeError: Invalid string length` (reviewer A's b3-written). What the
 *   engine would refuse to write (a cycle, a BigInt) is NOT_JSON, not the engine's TypeError.
 * - R21P-B4 (05 REQ-P65, REQ-P63): `valuesMoreThan` looks at the `toJSON` first, as `JSON.stringify` does: a typed array with
 *   one is one value (reviewer B's p6-presence-typed-tojson), Node's Buffer, whose `toJSON` gives every element, by its
 *   elements still.
 * - R21P-A3 (05 REQ-P50, 06 REQ-S76): `familiesOf` reads what it is given through `arrayFrom`: it never throws.
 * - R21P-B5: reviewer B's killers of T23 and T25 (B's k21p.test.ts): numbers, booleans, null and empty strings count.
 */
import { describe, expect, it } from 'vitest';
import { familiesOf, NOT_JSON, TOO_LONG, valuesMoreThan, writtenWithin } from '../src/index';
import { seeded } from '../../testkit/src/rng';

const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

const show = (o: unknown): string => (o === TOO_LONG ? 'TOO_LONG' : o === NOT_JSON ? 'NOT_JSON' : typeof o === 'string' ? (o.length > 60 ? `a text of ${o.length} characters` : o) : String(o));

describe('R21P-A1 / 05 REQ-P67: writtenWithin counts keys', () => {
    /** reviewer A's b3-written: a diamond whose every level is one object with two members, both the next level, under two keys */
    const diamond = (levels: number, ka: string, kb: string): unknown => {
        let x: unknown = 0;
        for (let i = 0; i < levels; i++) x = { [ka]: x, [kb]: x };
        return x;
    };

    it("reviewer A's b3 shapes: a diamond 10 levels deep (2 047 values) with keys of 2 * 10^3 to 3 * 10^5 characters is given up at once, the engine's RangeError never reached", () => {
        const got: string[] = [];
        const t = cpuMs();
        for (const K of [2_000, 20_000, 100_000, 300_000]) got.push(`K ${K}: ${show(writtenWithin(diamond(10, 'a'.repeat(K), 'b'.repeat(K)), 4096))}`);
        // A's control: the same shape with the keys `a` and `b` is 12 277 characters of text
        got.push(`a, b: ${show(writtenWithin(diamond(10, 'a', 'b'), 4096))}`);
        const ms = cpuMs() - t;
        console.log(`R21P-A1: ${got.join('; ')} (${ms.toFixed(1)} ms of thread CPU)`);
        expect(got).toEqual(['K 2000: TOO_LONG', 'K 20000: TOO_LONG', 'K 100000: TOO_LONG', 'K 300000: TOO_LONG', 'a, b: TOO_LONG']);
        expect(ms).toBeLessThan(100);
    });

    it('a key is counted for every member written, with its quotes and colon; an element of an array has none; a member written as nothing counts nothing', () => {
        const k = 'k'.repeat(100);
        expect(writtenWithin({ [k]: 1 }, 50)).toBe(TOO_LONG);
        // the text is 106 characters: 1 + 103 + 1 counted
        expect(writtenWithin({ [k]: 1 }, 105)).toBe(`{"${k}":1}`);
        expect(writtenWithin({ [k]: 1 }, 104)).toBe(TOO_LONG);
        // the same key on every path: 100 members of one array, each an object with that key
        expect(writtenWithin(Array.from({ length: 100 }, () => ({ [k]: 0 })), 4096)).toBe(TOO_LONG);
        // a typed array's elements are written as members with their indexes as keys
        expect(writtenWithin(new Uint8Array(1000), 4096)).toBe(TOO_LONG);
        expect(writtenWithin({ t: new Uint8Array([1, 2]) }, 100)).toBe('{"t":{"0":1,"1":2}}');
        // members written as nothing write no key
        expect(writtenWithin({ [k]: undefined, a: 1, [`${k}x`]: () => 1 }, 10)).toBe('{"a":1}');
        // the key of the top value (JSON.stringify's own holder) is none
        expect(writtenWithin('', 1)).toBe('""');
    });

    it('what JSON.stringify refuses to write is NOT_JSON: a cycle a toJSON gave (or a plain one), a BigInt (after its toJSON); a value shared on two paths is no cycle', () => {
        const cyclic: Record<string, unknown> = { a: 1 };
        cyclic.self = cyclic;
        expect(writtenWithin(cyclic, 1000)).toBe(NOT_JSON);
        expect(writtenWithin({ toJSON: () => cyclic }, 1000)).toBe(NOT_JSON);
        const deep: Record<string, unknown> = {};
        let at = deep;
        for (let i = 0; i < 50; i++) at = (at.next = {}) as Record<string, unknown>;
        at.back = deep;
        expect(writtenWithin({ x: [deep] }, 100_000)).toBe(NOT_JSON);
        expect(writtenWithin({ n: 1n }, 1000)).toBe(NOT_JSON);
        expect(writtenWithin([1, { toJSON: () => 2n }], 1000)).toBe(NOT_JSON);
        expect(writtenWithin({ n: { toJSON: () => '1' } }, 1000)).toBe('{"n":"1"}');
        const shared = { s: 1 };
        expect(writtenWithin({ a: shared, b: [shared, shared], c: { d: shared } }, 1000)).toBe(JSON.stringify({ a: shared, b: [shared, shared], c: { d: shared } }));
        const twice = { toJSON: () => shared };
        expect(writtenWithin([twice, twice], 1000)).toBe('[{"s":1},{"s":1}]');
        // round 21: a boxed BigInt is still the engine's TypeError (10 LIM-169's companion in 05 REQ-P67)
        expect(() => writtenWithin({ n: Object(1n) }, 1000)).toThrow(TypeError);
        // what a toJSON or a getter throws is thrown, as before
        expect(() => writtenWithin({ toJSON: () => { throw new Error('from toJSON'); } }, 1000)).toThrow('from toJSON');
    });

    it('property: with keys of every kind (long, empty, escaped), never takes a text for longer than it is; a text within the bound is the one JSON.stringify writes (2 000 random values)', () => {
        const rng = seeded(21);
        const rnd = (): number => rng.int(0, 999_999) / 1_000_000;
        const keyOf = (): string => {
            const k = Math.floor(rnd() * 6);
            if (k === 0) return '';
            if (k === 1) return 'k'.repeat(Math.floor(rnd() * 300));
            if (k === 2) return '"\\\n\u0001é'.slice(0, 1 + Math.floor(rnd() * 5)).repeat(1 + Math.floor(rnd() * 20));
            return `k${Math.floor(rnd() * 50)}`;
        };
        const gen = (depth: number): unknown => {
            const k = Math.floor(rnd() * (depth > 3 ? 6 : 11));
            switch (k) {
                case 0:
                    return null;
                case 1:
                    return Math.floor(rnd() * 1e6) / 7;
                case 2:
                    return '\u0002"x'.slice(0, Math.floor(rnd() * 3)) + 'x'.repeat(Math.floor(rnd() * 30));
                case 3:
                    return [undefined, () => 1, Symbol('s')][Math.floor(rnd() * 3)];
                case 4:
                    return new Uint8Array(Math.floor(rnd() * 12));
                case 5:
                    return rnd() < 0.5;
                case 6:
                case 7:
                    return Array.from({ length: Math.floor(rnd() * 6) }, () => gen(depth + 1));
                case 8: {
                    const inner = gen(depth + 1);
                    return { toJSON: () => inner };
                }
                default: {
                    const o: Record<string, unknown> = {};
                    const n = Math.floor(rnd() * 6);
                    for (let i = 0; i < n; i++) o[keyOf()] = gen(depth + 1);
                    return o;
                }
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

describe("R21P-B5: reviewer B's killers of T23 and T25 (05 REQ-P67): every value counts, numbers, booleans, null and empty strings too", () => {
    it('T25: an array of 10^6 numbers / booleans / nulls is given up at once (TOO_LONG), not written whole', () => {
        for (const filler of [0, 1.5, true, null]) {
            const r = writtenWithin(new Array(1_000_000).fill(filler), 100);
            expect(r === TOO_LONG, `filler ${String(filler)}: ${show(r)}`).toBe(true);
        }
    });
    it('T23: an array of 10^6 empty strings is given up at once (each is two characters of text: the quotes)', () => {
        const r = writtenWithin(new Array(1_000_000).fill(''), 100);
        expect(r === TOO_LONG, show(r)).toBe(true);
    });
    it('control: the same shapes within the bound are written as JSON.stringify writes them', () => {
        for (const v of [new Array(30).fill(0), new Array(30).fill(''), new Array(30).fill(null), [true, false, null, '', 0]]) expect(writtenWithin(v, 100)).toBe(JSON.stringify(v));
    });
});

describe('R21P-B4 / 05 REQ-P65: valuesMoreThan looks at a typed array\'s toJSON first, as JSON.stringify does', () => {
    it("reviewer B's p6: a typed array of 10^4 elements with a toJSON of its own (or its class's) is one value; with none, or Node's Buffer one, its elements count", () => {
        const own = Object.assign(new Uint8Array(10_000), { toJSON: () => 'x' });
        class Hex extends Uint8Array {
            toJSON(): string {
                return 'ff';
            }
        }
        expect(valuesMoreThan({ a: own }, 4096)).toBe(false);
        expect(valuesMoreThan(own, 4096)).toBe(false);
        expect(valuesMoreThan({ h: new Hex(10_000) }, 4096)).toBe(false);
        expect(writtenWithin({ a: own, h: new Hex(10_000) }, 4096)).toBe('{"a":"x","h":"ff"}');
        expect(valuesMoreThan({ a: new Uint8Array(10_000) }, 4096)).toBe(true);
        expect(valuesMoreThan({ b: Buffer.alloc(10_000) }, 4096)).toBe(true);
        // a Buffer is still counted by its elements, at once (the toJSON of Node's would make 10^7 numbers first)
        const t = cpuMs();
        expect(valuesMoreThan({ b: Buffer.alloc(10_000_000) }, 4096)).toBe(true);
        expect(cpuMs() - t).toBeLessThan(20);
        // a Buffer whose toJSON is its own is what that gives
        expect(valuesMoreThan({ b: Object.assign(Buffer.alloc(10_000), { toJSON: () => 1 }) }, 4096)).toBe(false);
    });
});

describe('R21P-A3 / 05 REQ-P50: familiesOf never throws', () => {
    const revoked = (): unknown => {
        const r = Proxy.revocable([], {});
        r.revoke();
        return r.proxy;
    };
    const getterAt0 = (): unknown => {
        const a: unknown[] = [];
        Object.defineProperty(a, 0, { get: () => { throw new Error('element getter was called'); }, enumerable: true });
        return a;
    };
    const cells: [string, () => unknown][] = [
        ['a revoked proxy of an array', revoked],
        ['a proxy of an array whose get trap throws', () => new Proxy(['x'], { get: () => { throw new Error('get trap was called'); } })],
        ['an array whose element 0 is a throwing getter', getterAt0],
        ['an array whose length (a proxy) throws a non-Error', () => new Proxy([], { get: (t, k) => { if (k === 'length') throw 42; return Reflect.get(t, k); } })],
    ];
    for (const [what, make] of cells) {
        it(`${what}: no list (new Hub and Room.create: hub.r21.test.ts)`, () => {
            expect(familiesOf(make())).toBe(null);
        });
    }
    it('a list is the copy that was checked; a hole, a non-id or one too many is none', () => {
        const given = ['sheets', 'x'];
        const got = familiesOf(given);
        expect(got).toEqual(['sheets', 'x']);
        expect(got).not.toBe(given);
        // eslint-disable-next-line no-sparse-arrays
        expect(familiesOf(['a', , 'b'])).toBe(null);
        expect(familiesOf(['a', 1])).toBe(null);
        expect(familiesOf(Array.from({ length: 65 }, (_, i) => `f${i}`))).toBe(null);
        expect(familiesOf('sheets')).toBe(null);
    });
});
