/**
 * The wrap-up of rounds 25 and 26 of the protocol review (record docs/reviews/2026-12-15-wrapup-triage-protocol.md).
 *
 * R26P-B3 (05 REQ-P65, 07 REQ-C27 point 1): `nestsDeeperThan(value, max, most, written)` counted a Number object, a
 * Boolean object and a raw JSON value (`JSON.rawJSON`) as a level of their own, though `JSON.stringify` writes each as one
 * value: a presence state of MAX_PRESENCE_DEPTH levels with one of them at the bottom was refused by the session, its text
 * taken by the server (reviewer B's `p5-boxed.mjs`, `pr1.mjs`, `pr1.test.ts`; `p3-written.test.ts`: "boxed over",
 * "rawJSON over"). Now with `written` it measures the depth of the text: of every value below, its answer is the server's
 * on the text read back.
 *
 * R26P-B2 (05 REQ-P51, REQ-P57, 10 LIM-113), reviewer B's PB06: `whenRejected`'s last line (`if (!given) handled(x)`) survived
 * the protocol and client tests, and B's killer (another realm's rejected promise while this realm's species throws) does
 * not kill it: the rule's `attach` gave that promise its handlers already. It matters when the intrinsic `then` fails for
 * `x` twice (the rule's `attach` and its call of `x.then`) and then for the rule's own promise, and works for `x` after
 * that: a host's `Promise.prototype.constructor` getter that throws its first three times (each `then` reads it).
 */
import { describe, expect, it } from 'vitest';
import { seeded } from '../../testkit/src/rng';
import { MAX_PRESENCE_DEPTH, nestsDeeperThan, whenRejected } from '../src/index';

/** Node 22 and later (the TypeScript library here has no declaration of it) */
const rawJSON = (JSON as unknown as { rawJSON: (text: string) => object }).rawJSON;
const nest = (k: number, leaf: unknown): unknown => {
    let v = leaf;
    for (let i = 0; i < k; i++) v = { a: v };
    return v;
};
/** the server's answer: the depth of the text, read back (05 REQ-P30) */
const ofText = (v: unknown, max: number): boolean => nestsDeeperThan(JSON.parse(JSON.stringify(v)) as unknown, max);
const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('R26P-B3 / 05 REQ-P65: nestsDeeperThan with `written` measures the depth of the text', () => {
    const leaves: [string, () => unknown][] = [
        ['1', () => 1],
        ['new Number(1)', () => new Number(1)],
        ['new Boolean(true)', () => new Boolean(true)],
        ['new String("x")', () => new String('x')],
        ['new Date(0)', () => new Date(0)],
        ['JSON.rawJSON("1")', () => rawJSON('1')],
        ['JSON.rawJSON(\'"x"\')', () => rawJSON('"x"')],
        ['new Number(1) with a member { x: {} }', () => Object.assign(new Number(1), { x: { y: {} } })],
        ['new Boolean(false) with a member [[]]', () => Object.assign(new Boolean(false), { x: [[]] })],
        ['{}', () => ({})],
        ['Object(Symbol("s")), written as {}', () => Object(Symbol('s')) as unknown],
    ];
    for (const [name, leaf] of leaves) {
        it(`MAX_PRESENCE_DEPTH levels over ${name}: the answer is the text's (B's p5-boxed.mjs, pr1)`, () => {
            for (const k of [MAX_PRESENCE_DEPTH - 1, MAX_PRESENCE_DEPTH]) {
                const v = nest(k, leaf());
                expect(nestsDeeperThan(v, MAX_PRESENCE_DEPTH, Infinity, true), `${k} levels`).toBe(ofText(v, MAX_PRESENCE_DEPTH));
            }
        });
    }

    it('the leaves of B\'s report at the limit are within it', () => {
        for (const leaf of [new Number(1), new Boolean(true), rawJSON('1')]) expect(nestsDeeperThan(nest(MAX_PRESENCE_DEPTH, leaf), MAX_PRESENCE_DEPTH, Infinity, true)).toBe(false);
        // and one more level is deeper, as the text
        expect(nestsDeeperThan(nest(MAX_PRESENCE_DEPTH, { b: new Number(1) }), MAX_PRESENCE_DEPTH, Infinity, true)).toBe(true);
    });

    it('random values with boxed and raw leaves, members of their own and arrays: the answer is the text\'s at every limit (2 000 values)', () => {
        const r = seeded(26_003);
        const gen = (d: number): unknown => {
            const k = r.int(0, d <= 0 ? 7 : 11);
            switch (k) {
                case 0:
                    return r.int(0, 9);
                case 1:
                    return 'x';
                case 2:
                    return null;
                case 3:
                    return new Number(r.int(0, 9));
                case 4:
                    return new Boolean(r.int(0, 1) === 1);
                case 5:
                    return rawJSON(['1e5', '"x"', 'true', 'null'][r.int(0, 3)]!);
                case 6:
                    return new String('s');
                case 7:
                    return {};
                case 8:
                    return Object.assign(r.int(0, 1) ? new Number(1) : new Boolean(true), { m: gen(d - 1) });
                case 9:
                    return Array.from({ length: r.int(0, 3) }, () => gen(d - 1));
                default: {
                    const o: Record<string, unknown> = {};
                    for (let i = r.int(0, 3); i > 0; i--) o[`k${i}`] = gen(d - 1);
                    return o;
                }
            }
        };
        let deeper = 0;
        // where every object counted as a level (as before; for these values, the walk without `written`) is not the text
        let differs = 0;
        const bad: string[] = [];
        for (let n = 0; n < 2_000; n++) {
            const v = gen(r.int(1, 7));
            for (let max = 1; max <= 7; max++) {
                const text = ofText(v, max);
                if (text) deeper++;
                if (nestsDeeperThan(v, max) !== text) differs++;
                if (nestsDeeperThan(v, max, Infinity, true) !== text) bad.push(`#${n} max ${max}: text ${text} ${JSON.stringify(v).slice(0, 80)}`);
            }
        }
        expect(bad.slice(0, 5)).toEqual([]);
        expect(deeper).toBeGreaterThan(200);
        expect(differs).toBeGreaterThan(100);
    });

    it('without `written` (a value read from JSON, the server\'s) nothing changes: an object is a level wherever it is', () => {
        // such a value has no boxed or raw values; what is shaped as one is an object as any (`{"rawJSON":"1"}`)
        expect(nestsDeeperThan(nest(2, { rawJSON: '1' }), 2)).toBe(true);
        expect(nestsDeeperThan(nest(2, new Number(1)), 2)).toBe(true);
    });

    it('what is only shaped as a raw JSON value is counted as one value (as `valuesMoreThan` counts it): one level fewer than its text, which the session reads back and measures again (07 REQ-C27)', () => {
        const shaped = Object.assign(Object.create(null) as object, { rawJSON: '1' });
        expect(JSON.stringify(nest(1, shaped))).toBe('{"a":{"rawJSON":"1"}}');
        expect(nestsDeeperThan(nest(MAX_PRESENCE_DEPTH, shaped), MAX_PRESENCE_DEPTH, Infinity, true)).toBe(false);
        expect(ofText(nest(MAX_PRESENCE_DEPTH, shaped), MAX_PRESENCE_DEPTH)).toBe(true);
    });
});

describe('R26P-B2 / 05 REQ-P51 point 2, REQ-P57, 10 LIM-113 (reviewer B\'s PB06): `x` is given a handler when the rule could not attach its own promise', () => {
    it('a `Promise.prototype.constructor` getter that throws three times: the rule\'s attach of `x`, its call of `x.then`, the attach of its own promise; `x` is handled after them', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            const x = Promise.reject(new Error('refused by the host'));
            const d = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor')!;
            let reads = 0;
            Object.defineProperty(Promise.prototype, 'constructor', {
                configurable: true,
                get() {
                    if (++reads <= 3) throw new Error('host constructor');
                    return Promise;
                },
            });
            let threw = false;
            try {
                whenRejected(x);
            } catch {
                threw = true;
            } finally {
                Object.defineProperty(Promise.prototype, 'constructor', d);
            }
            expect(threw).toBe(false);
            // three refusals, then `handled(x)`'s attach reads it a fourth time and works
            expect(reads).toBe(4);
            for (let i = 0; i < 5; i++) await turn();
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});
