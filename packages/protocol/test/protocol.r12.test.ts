/**
 * Round 12 of the protocol review, the protocol package (record docs/reviews/2026-12-09-r12-triage-protocol.md):
 *
 * - R12P-A2, R12P-B3, QB1 (05 REQ-P54): `arrayFrom` and `familiesOf` read `length` once and take it only when it is a
 *   number: a string "3" was read as 3, an object whose `valueOf` changed read past `most` (without end for Infinity).
 *   Reviewer A's Z4 (a NaN length taken for 0 elements).
 * - R12P-A3, R12P-B5 (05 REQ-P56): `shownValue` counts what it writes, not only what it visits; `reasonOf` writes an
 *   array with it.
 * - R12P-B1, R13SA-5 (05 REQ-P57): the one rule for a value that may be a thenable (`outcomeOf`, behind `whenRejected`,
 *   `settle`, `unawaited`, `quietly`); the child-process table of every shape and place is `server/test/thenable.r12`.
 */
import { describe, expect, it } from 'vitest';
import { arrayFrom, familiesOf, LIMITS, quietly, reasonOf, settle, SHOWN_CHARS, SHOWN_VISITS, shownValue, THENABLE_DEPTH, whenRejected } from '@univer-collab/protocol';

/** an array Proxy whose `length` is `length` (read through `get`), and whose element reads are counted */
function claiming(length: unknown) {
    const c = { elements: 0, lengths: 0 };
    const p = new Proxy(['a', 'b', 'c'], {
        get(t, k, r) {
            if (k === 'length') {
                c.lengths++;
                return length;
            }
            if (typeof k === 'string' && /^\d+$/.test(k)) {
                if (++c.elements > 100_000) throw new Error('the probe stops here');
            }
            return Reflect.get(t, k, r) as unknown;
        },
    });
    return { p, c };
}
const changing = (first: number, then: number) => {
    let n = 0;
    return { valueOf: () => (n++ === 0 ? first : then) };
};

describe('R12P-A2, R12P-B3, QB1 / 05 REQ-P54: a length that is no number is no array', () => {
    const cases: [string, unknown][] = [
        ['the string "3"', '3'],
        ['an object whose valueOf gives 0, then 100 000', changing(0, 100_000)],
        ['an object whose valueOf gives 0, then Infinity', changing(0, Infinity)],
        ['NaN (Z4)', Number.NaN],
        ['undefined', undefined],
        ['Infinity', Infinity],
    ];
    for (const [name, length] of cases) {
        it(`arrayFrom, ${name}: null, no element read, length read once`, () => {
            const { p, c } = claiming(length);
            expect(arrayFrom(p, 3)).toBeNull();
            expect([c.elements, c.lengths]).toEqual([0, 1]);
        });
        it(`familiesOf, ${name}: null, no element read`, () => {
            const { p, c } = claiming(length);
            expect(familiesOf(p)).toBeNull();
            expect([c.elements, c.lengths]).toEqual([0, 1]);
        });
    }

    it('a length of a number within the bound: every element, once', () => {
        const { p, c } = claiming(3);
        expect(arrayFrom(p, 3)).toEqual(['a', 'b', 'c']);
        expect(familiesOf(p)).toEqual(['a', 'b', 'c']);
        expect(c.elements).toBe(6);
        expect(familiesOf(new Array(LIMITS.MAX_FAMILIES + 1).fill('f'))).toBeNull();
    });
});

describe('R12P-A3, R12P-B5 / 05 REQ-P56: naming a value costs a bounded amount, whatever it holds', () => {
    const cpuMs = (f: () => void) => {
        let best = Infinity;
        for (let i = 0; i < 3; i++) {
            const t = process.threadCpuUsage();
            f();
            const d = process.threadCpuUsage(t);
            best = Math.min(best, (d.user + d.system) / 1000);
        }
        return best;
    };
    const mib = 'x'.repeat(1 << 20);
    const shapes: [string, unknown][] = [
        ['1 000 elements, one string of a MiB (reviewer B)', new Array<string>(SHOWN_VISITS).fill(mib)],
        ['999 elements, one string of 250 000 characters (reviewer A)', new Array<string>(999).fill('y'.repeat(250_000))],
        ['an object of 900 members, each key 10 000 characters long', Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`${i}`.padEnd(10_000, 'k'), 1]))],
        ['an object whose toJSON gives a string of a MiB, 900 times', new Array(900).fill({ toJSON: () => mib })],
    ];
    for (const [name, value] of shapes) {
        it(`shownValue of ${name}: at most 80 characters, and at most 5 ms of this thread's CPU`, () => {
            let shown = '';
            const ms = cpuMs(() => (shown = shownValue(value)));
            expect(shown.length).toBeLessThanOrEqual(81);
            // before: 476 ms (B), 144.5 ms (A); a value of short members costs about 0.05 ms
            expect(ms).toBeLessThan(5);
        });
    }

    it('one long string among few members is shown by its start, not by the kind of its value', () => {
        expect(shownValue({ a: 'x'.repeat(5000) })).toBe(`{"a":"${'x'.repeat(74)}…`);
        expect(shownValue(['y'.repeat(100), 1])).toMatch(/^\["y{78}/);
    });

    it('reasonOf of an error whose message is such an array, or of the array itself: bounded the same way', () => {
        const big = new Array<string>(999).fill('z'.repeat(250_000));
        const error = Object.assign(new Error('x'), { message: big as unknown as string });
        for (const e of [big, error]) {
            let text = '';
            const ms = cpuMs(() => (text = reasonOf(e)));
            expect(text).toBe('an array');
            expect(ms).toBeLessThan(5);
        }
        // what is not too large is written as before
        expect(reasonOf(['a', 1])).toBe('["a",1]');
        expect(SHOWN_CHARS).toBe(4000);
    });
});

describe('R12P-B1, R13SA-5 / 05 REQ-P57: one rule for what may be a thenable', () => {
    const outcome = (x: unknown) => settle(() => x);
    const nested = (n: number, value: unknown): unknown => (n === 0 ? value : { then: (f: (v: unknown) => void) => f(nested(n - 1, value)) });

    it('a promise whose own `then` throws, or is a getter that throws: it is a promise like any other', async () => {
        const own = Promise.resolve(5);
        Object.defineProperty(own, 'then', { value: () => { throw new Error('own then'); } });
        const getter = Promise.reject(new Error('rejected'));
        Object.defineProperty(getter, 'then', { get: () => { throw new Error('then getter'); } });
        expect(await outcome(own)).toEqual({ value: 5 });
        const r = await outcome(getter);
        expect('error' in r && (r.error as Error).message).toBe('rejected');
    });

    it('a thenable whose `then` getter throws, or whose `then` throws: the error', async () => {
        const getter = Object.defineProperty({}, 'then', { get: () => { throw new Error('getter'); } });
        const throwing = { then: () => { throw new Error('then'); } };
        for (const [x, m] of [[getter, 'getter'], [throwing, 'then']] as const) {
            const r = await outcome(x);
            expect('error' in r && (r.error as Error).message).toBe(m);
        }
    });

    it('the first call of either function counts, once', async () => {
        let reads = 0;
        let later = 0;
        const second = Object.defineProperty({}, 'then', { get: () => (later++, undefined) });
        const t = {
            get then() {
                reads++;
                return (f: (v: unknown) => void, g: (e: unknown) => void) => {
                    f(1);
                    g(new Error('late'));
                    f(second);
                };
            },
        };
        expect(await outcome(t)).toEqual({ value: 1 });
        // R11P-B4: what comes after the first call is not read (its `then` neither)
        expect([reads, later]).toEqual([1, 0]);
    });

    it(`fulfilled with thenables ${THENABLE_DEPTH} deep: followed; one more: an error; a promise at the end is attached at any depth`, async () => {
        expect(await outcome(nested(THENABLE_DEPTH, 'deep'))).toEqual({ value: 'deep' });
        const r = await outcome(nested(THENABLE_DEPTH + 1, 'deeper'));
        expect('error' in r && r.error instanceof TypeError).toBe(true);
        const p = await outcome(nested(THENABLE_DEPTH, Promise.reject(new Error('at the end'))));
        expect('error' in p && (p.error as Error).message).toBe('at the end');
    });

    it('what a `then` returns, if it is a rejected promise, is handled; whenRejected tells of a rejection that comes later', async () => {
        const told: string[] = [];
        whenRejected({ then: (_f: unknown, g: (e: unknown) => void) => {
            setTimeout(() => g(new Error('later')), 1);
            return Promise.reject(new Error('returned'));
        } }, (e) => told.push((e as Error).message));
        quietly(() => ({ then: () => Promise.reject(new Error('returned too')) }));
        await new Promise((r) => setTimeout(r, 20));
        expect(told).toEqual(['later']);
    });

    it('a later change of Promise.prototype.then changes nothing (the intrinsic was taken when the module loaded)', async () => {
        const real = Promise.prototype.then;
        let calls = 0;
        try {
            // eslint-disable-next-line no-extend-native
            Promise.prototype.then = function (this: Promise<unknown>, ...a: unknown[]) {
                calls++;
                return real.apply(this, a as never);
            } as typeof real;
            const r = outcome(Promise.reject(new Error('r')));
            Promise.prototype.then = real;
            expect(await r).toMatchObject({ error: { message: 'r' } });
        } finally {
            Promise.prototype.then = real;
        }
        expect(calls).toBe(0);
    });
});
