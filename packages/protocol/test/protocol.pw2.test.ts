/**
 * The protocol after its failed wrap-up round (record docs/reviews/2026-12-15-pw2-triage-protocol.md): the two presence
 * checks of 05 REQ-P63, REQ-P65 on Number and Boolean objects.
 *
 * RWP-B2 (REQ-P69): `valuesMoreThan` listed a Number or a Boolean object by its own members, which are in no text
 * (`JSON.stringify` writes the number, the boolean it holds): a state whose text the server takes (`{"a":1}`, its box
 * holding 5 000 members) was refused as too large (reviewer B's d2). Now it counts what is written.
 *
 * RWP-B3 (REQ-P70): a brand check that fails throws twice (its TypeError, and `attach`'s for `handled`), and the engine takes
 * `Error.stackTraceLimit` frames of the stack for each: 10.4 us an object at the default, 0.11 ms at 100 frames 150 deep
 * (B's d2, d3: 42 ms, 454 to 758 ms for 4 000 objects, where REQ-P65 says at most 50 ms). Now the limit is 0 while the brand
 * checks run (given back after them), and `nestsDeeperThan` asks the path of a value found deeper before the value, so
 * what is inside a value asks nothing (B's d2 shape: 4 000 members of one Number object). Where the limit is no writable
 * data member it is left alone (10 LIM-222: the throws cost what that setting makes them cost).
 *
 * RWP-B5 (REQ-P65): killers for B's PM2 (`levels` never reads what it learned: each object on the path asked again for
 * every value below it; REQ-P65 promises once) and PM11 (any object without a prototype taken for a raw JSON value).
 */
import { describe, expect, it } from 'vitest';
import { seeded } from '../../testkit/src/rng';
import { LIMITS, MAX_PRESENCE_DEPTH, nestsDeeperThan, valuesMoreThan } from '../src/index';

const MAX = MAX_PRESENCE_DEPTH;
const MOST = LIMITS.MAX_PRESENCE_CHARS;
const nest = (k: number, leaf: unknown): unknown => {
    let v = leaf;
    for (let i = 0; i < k; i++) v = { a: v };
    return v;
};
const withMembers = <T extends object>(box: T, n: number, member: (i: number) => unknown = () => 1): T => {
    for (let i = 0; i < n; i++) (box as Record<string, unknown>)[`k${i}`] = member(i);
    return box;
};
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};
/** the call `n` frames deeper than here */
const deep = <T>(n: number, f: () => T): T => (n <= 0 ? f() : deep(n - 1, f));
const stackTrace = Error as unknown as { stackTraceLimit: unknown };

/** the parts of an object whose own `rawJSON` is looked at: how often (REQ-P65's "each object on the path, once") */
function counted(target: object, looks: { n: number }): object {
    return new Proxy(target, {
        getOwnPropertyDescriptor(t, k) {
            if (k === 'rawJSON') looks.n++;
            return Reflect.getOwnPropertyDescriptor(t, k);
        },
    });
}

describe('RWP-B2 / 05 REQ-P69: valuesMoreThan counts a Number or a Boolean object as the one value it is written as', () => {
    it("reviewer B's d2: `{a: new Number(1)}` whose box holds 5 000 members of its own is `{\"a\":1}`: within the budget", () => {
        const state = { a: withMembers(new Number(1), 5000) };
        expect(JSON.stringify(state)).toBe('{"a":1}');
        expect(valuesMoreThan(state, MOST)).toBe(false);
        expect(valuesMoreThan({ a: withMembers(new Boolean(false), 5000, () => ({})) }, MOST)).toBe(false);
        // a box whose prototype is changed is still a box, written as a value (here `null`: NaN)
        const moved = withMembers(Object.setPrototypeOf(new Number(1), Object.prototype) as object, 5000);
        expect(JSON.stringify({ a: moved })).toBe('{"a":null}');
        expect(valuesMoreThan({ a: moved }, MOST)).toBe(false);
        // what really is too large still is
        expect(valuesMoreThan({ a: withMembers({}, 5000) }, MOST)).toBe(true);
        expect(valuesMoreThan(Array.from({ length: 5000 }, () => new Number(1)), MOST)).toBe(true);
    });

    it('2 000 random states of plain objects, arrays, numbers, strings and boxes with members: the answer of the text read back', () => {
        const rng = seeded(69);
        const make = (depth: number): unknown => {
            const k = rng.int(0, 9);
            if (depth > 3 || k < 3) return k === 0 ? 'x' : k;
            if (k < 5) return Array.from({ length: rng.int(0, 4) }, () => make(depth + 1));
            if (k < 7) {
                const o: Record<string, unknown> = {};
                for (let i = rng.int(0, 4); i > 0; i--) o[`m${i}`] = make(depth + 1);
                return o;
            }
            const box = k === 7 ? new Number(rng.int(0, 99)) : new Boolean(rng.int(0, 1) === 1);
            return withMembers(box, rng.int(0, 12), () => make(depth + 1));
        };
        let disagreed = 0;
        let both = 0;
        for (let i = 0; i < 2000; i++) {
            const v = make(0);
            const most = rng.int(0, 60);
            const mine = valuesMoreThan(v, most);
            const text = valuesMoreThan(JSON.parse(JSON.stringify(v)) as unknown, most);
            if (mine !== text) disagreed++;
            if (mine) both++;
        }
        console.log(`RWP-B2: 2 000 random states, ${both} over their budget, ${disagreed} answers unlike the text's`);
        expect(disagreed).toBe(0);
        expect(both).toBeGreaterThan(100);
    });

    it('one walk, boxes or not: no member is read twice, and no more than most + 1 are read (05 REQ-P63, R15P-B5)', () => {
        for (const box of [false, true]) {
            let reads = 0;
            const o: Record<string, unknown> = {};
            for (let i = 0; i < 1000; i++) Object.defineProperty(o, `g${i}`, { enumerable: true, get: () => (reads++, 1) });
            const state = box ? { a: withMembers(new Number(1), 50), o } : { o };
            expect(valuesMoreThan(state, 100)).toBe(true);
            // a walk taken again once the count was over the budget read them twice (202 where 101 is the bound)
            expect(reads, `members read (a box in the state: ${box})`).toBeLessThanOrEqual(101);
        }
    });
});

describe('RWP-B3 / 05 REQ-P70: what the brand checks cost, at any Error.stackTraceLimit and stack depth', () => {
    const shapes: [string, () => unknown, (v: unknown) => boolean, boolean][] = [
        // B's d2 (1): a Number object at depth 125, its 4 000 plain members at 126: written as `1`
        ['d2: a Number object holding 4 000 plain objects below the limit', () => nest(MAX - 1, withMembers(new Number(1), 4000, () => ({}))), (v) => nestsDeeperThan(v, MAX, MOST + 1, true), false],
        // d2 (5): 4 000 Boolean objects at depth 126 under plain levels: the first brand check fails for each
        ['d2: 4 000 Boolean objects below the limit under plain levels', () => nest(MAX - 1, withMembers({}, 4000, () => new Boolean(true))), (v) => nestsDeeperThan(v, MAX, MOST + 1, true), false],
        // the budget's walk at its most: 5 000 empty objects, every one it looks at asked (MOST + 1 of them)
        ['valuesMoreThan: 5 000 empty objects, each asked', () => Array.from({ length: 5000 }, () => ({})), (v) => valuesMoreThan(v, MOST), true],
    ];
    for (const limit of [10, 100, Infinity]) {
        for (const frames of [5, 150]) {
            it(`stackTraceLimit ${limit}, ${frames} frames deep: each call at most 50 ms of thread CPU, and the limit is given back`, () => {
                const was = stackTrace.stackTraceLimit;
                stackTrace.stackTraceLimit = limit;
                try {
                    const rows: string[] = [];
                    for (const [name, make, call, expected] of shapes) {
                        const v = make();
                        expect(deep(frames, () => call(v)), name).toBe(expected);
                        let best = Infinity;
                        for (let i = 0; i < 3; i++) {
                            const t = cpuMs();
                            deep(frames, () => call(v));
                            best = Math.min(best, cpuMs() - t);
                        }
                        expect(stackTrace.stackTraceLimit, 'given back').toBe(limit);
                        rows.push(`${best.toFixed(2)} ms  ${name}`);
                        expect(best, name).toBeLessThan(50);
                    }
                    console.log(`RWP-B3: stackTraceLimit ${limit}, ${frames} frames deep (thread CPU, the best of 3)\n${rows.join('\n')}`);
                } finally {
                    stackTrace.stackTraceLimit = was;
                }
            });
        }
    }

    it('a stackTraceLimit that is no writable data member (frozen, an accessor) is left alone: its accessor is never called, and the answers are the same', () => {
        const d = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit')!;
        expect(d.configurable).toBe(true);
        const v = nest(MAX - 1, withMembers({}, 20, () => new Boolean(true)));
        const box = { a: withMembers(new Number(1), 5000) };
        try {
            Object.defineProperty(Error, 'stackTraceLimit', { value: 10, writable: false, configurable: true });
            expect(nestsDeeperThan(v, MAX, MOST + 1, true)).toBe(false);
            expect(valuesMoreThan(box, MOST)).toBe(false);
            expect(stackTrace.stackTraceLimit).toBe(10);
            const calls = { get: 0, set: 0 };
            Object.defineProperty(Error, 'stackTraceLimit', {
                get: () => (calls.get++, 10),
                set: () => void calls.set++,
                configurable: true,
            });
            expect(nestsDeeperThan(v, MAX, MOST + 1, true)).toBe(false);
            expect(valuesMoreThan(box, MOST)).toBe(false);
            expect(calls).toEqual({ get: 0, set: 0 });
        } finally {
            Object.defineProperty(Error, 'stackTraceLimit', d);
        }
    });

    it("the path first: what is inside a value found deeper is not asked (B's d2 shape, its members counted)", () => {
        const looks = { n: 0 };
        const box = withMembers(new Number(1), 50, () => counted({}, looks));
        expect(nestsDeeperThan(nest(MAX - 1, box), MAX, MOST + 1, true)).toBe(false);
        expect(looks.n, 'members of a Number object looked at').toBe(0);
    });
});

describe('RWP-B5 / 05 REQ-P65: killers for reviewer B\'s PM2 and PM11', () => {
    it('PM2: each object on the path of the values found deeper is asked once, however many values are below it', () => {
        const looks = Array.from({ length: MAX - 1 }, () => ({ n: 0 }));
        // 50 Number objects at depth MAX + 1 (values: none is deeper), in a plain object at MAX, under MAX − 1 counted levels
        let v: unknown = withMembers({}, 50, (i) => new Number(i));
        for (let i = MAX - 2; i >= 0; i--) v = counted({ a: v }, looks[i]!);
        expect(nestsDeeperThan(v, MAX, MOST + 1, true)).toBe(false);
        expect(looks.map((l) => l.n)).toEqual(looks.map(() => 1));
    });

    it("PM11: an object without a prototype that is no raw JSON value is a level of the text (B's k1: empty, with a member, with `rawJSON` and another key)", () => {
        for (const make of [() => Object.create(null) as object, () => Object.assign(Object.create(null), { a: 1 }) as object, () => Object.assign(Object.create(null), { rawJSON: '1', b: 2 }) as object]) {
            const v = nest(MAX, make());
            expect(nestsDeeperThan(JSON.parse(JSON.stringify(v)) as unknown, MAX)).toBe(true);
            expect(nestsDeeperThan(v, MAX, Infinity, true)).toBe(true);
        }
    });
});
