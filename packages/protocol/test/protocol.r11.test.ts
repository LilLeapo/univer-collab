/**
 * Round 11 of the protocol review, the protocol's helpers (record docs/reviews/2026-12-09-r11-triage-protocol.md):
 *
 * - R11P-B3 (05 REQ-P54): `arrayFrom` takes the caller's limit and reads no element of a longer array (a Proxy whose
 *   length is 2^32 - 1 took an hour of CPU, a sparse array of 5 * 10^7 elements most of a second).
 * - R11P-B4 (05 REQ-P51 point 3): `settle` counts the first call back of a thenable, once.
 * - R11P-B5 (05 REQ-P55): a random source written as an `async` function leaves no rejection nobody handles (`unawaited`).
 * - QB1 (05 REQ-P56): `reasonOf` gives at most REASON_CHARS characters, `shownValue` reads at most SHOWN_VISITS members.
 * - R11P-B8: reviewer B's holes P03, P05, P08, P09, P10, P30, R03, in our words.
 */
import { describe, expect, it } from 'vitest';
import { indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { arrayFrom, memberOf, REASON_CHARS, reasonOf, seedIndexKeysOnce, settle, SHOWN_VISITS, shownValue, unawaited, whenRejected } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { MemoryStorage } from '../../server/src/index';
import { asksForReload, Room } from '../../server/src/room';

/** what reaches the process's handlers while `fn` and a few turns of the event loop after it run */
async function escapes(fn: () => unknown): Promise<unknown[]> {
    const seen: unknown[] = [];
    const on = (e: unknown) => void seen.push(e);
    const savedR = process.listeners('unhandledRejection');
    const savedU = process.listeners('uncaughtException');
    process.removeAllListeners('unhandledRejection');
    process.removeAllListeners('uncaughtException');
    process.on('unhandledRejection', on);
    process.on('uncaughtException', on);
    try {
        await fn();
        for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    } finally {
        process.removeListener('unhandledRejection', on);
        process.removeListener('uncaughtException', on);
        for (const l of savedR) process.on('unhandledRejection', l as never);
        for (const l of savedU) process.on('uncaughtException', l as never);
    }
    return seen;
}

const cpu = (fn: () => void): number => {
    const t = process.threadCpuUsage();
    fn();
    const d = process.threadCpuUsage(t);
    return (d.user + d.system) / 1000;
};

describe('R11P-B3 / REQ-P54: arrayFrom reads at most the caller\'s limit', () => {
    it('a Proxy that says its length is 2^32 - 1 is not read at all: null, and no element is asked for', () => {
        let reads = 0;
        const huge = new Proxy([], {
            get(t, k, r) {
                if (k === 'length') return 2 ** 32 - 1;
                reads++;
                return Reflect.get(t, k, r);
            },
        });
        let out: unknown[] | null = [];
        const ms = cpu(() => (out = arrayFrom(huge, 1000)));
        expect(out).toBe(null);
        expect(reads, 'no element read').toBe(0);
        expect(ms, 'thread CPU of the read, ms').toBeLessThan(50);
    });
    it('a sparse array of 5 * 10^7 elements is not copied when the limit is lower', () => {
        const sparse: unknown[] = [];
        sparse.length = 5e7;
        let out: unknown[] | null = [];
        const ms = cpu(() => (out = arrayFrom(sparse, 2_500_000)));
        expect(out).toBe(null);
        expect(ms).toBeLessThan(50);
    });
    it('exactly the limit is read, one more is not', () => {
        expect(arrayFrom([1, 2, 3], 3)).toEqual([1, 2, 3]);
        expect(arrayFrom([1, 2, 3], 2)).toBe(null);
        expect(arrayFrom([], 0)).toEqual([]);
    });
    it('P05: the length is read once (an array whose length grows with every read is copied at its first length)', () => {
        let reads = 0;
        const growing = new Proxy([1, 2, 3], {
            get(t, k, r) {
                if (k === 'length') return t.length + reads++;
                return Reflect.get(t, k, r);
            },
        });
        const out = arrayFrom(growing, 100);
        expect(reads).toBe(1);
        expect(out).toEqual([1, 2, 3]);
    });
});

describe('R11P-B4 / REQ-P51 point 3: settle counts the first call back, once', () => {
    it('a thenable fulfilled twice: the second value is not looked at (its then is never called)', async () => {
        let secondThen = 0;
        const second = {
            then() {
                secondThen++;
            },
        };
        const twice = {
            then(ok: (v: unknown) => void) {
                ok('first');
                ok(second);
            },
        };
        expect(await settle(() => twice)).toEqual({ value: 'first' });
        await new Promise((r) => setTimeout(r, 0));
        expect(secondThen).toBe(0);
    });
    it('one inner thenable handed over twice has its then called once', async () => {
        let innerThen = 0;
        const inner = {
            then(ok: (v: unknown) => void) {
                innerThen++;
                ok(7);
            },
        };
        const twice = {
            then(ok: (v: unknown) => void) {
                ok(inner);
                ok(inner);
            },
        };
        expect(await settle(() => twice)).toEqual({ value: 7 });
        expect(innerThen).toBe(1);
    });
    it('fulfilled, then rejected; rejected, then fulfilled; a then that calls back and throws: the first counts', async () => {
        expect(await settle(() => ({ then: (ok: (v: unknown) => void, no: (e: unknown) => void) => (ok(1), no(2)) }))).toEqual({ value: 1 });
        expect(await settle(() => ({ then: (ok: (v: unknown) => void, no: (e: unknown) => void) => (no(2), ok(1)) }))).toEqual({ error: 2 });
        const thrown = {
            then(ok: (v: unknown) => void) {
                ok('given');
                throw new Error('after');
            },
        };
        expect(await settle(() => thrown)).toEqual({ value: 'given' });
    });
    it('P09, P10: eight thenables, one inside the other, are followed; nine are a failure', async () => {
        const nest = (n: number): unknown => (n === 0 ? 'end' : { then: (ok: (v: unknown) => void) => ok(nest(n - 1)) });
        expect(await settle(() => nest(8))).toEqual({ value: 'end' });
        const nine = await settle(() => nest(9));
        expect('error' in nine).toBe(true);
    });
});

describe('R11P-B5 / REQ-P55: random sources that are async functions', () => {
    it('unawaited: the rejection of what the source returns is handled; what it gives is handed back', async () => {
        let r: unknown;
        const seen = await escapes(() => {
            r = unawaited(() => Promise.reject(new Error('async source')));
        });
        expect(seen).toEqual([]);
        expect(r).toHaveProperty('value');
        expect(unawaited(() => 0.25)).toEqual({ value: 0.25 });
        expect('error' in unawaited(() => {
            throw new Error('x');
        })).toBe(true);
    });
    it('the salt: an async getRandomValues and an async Math.random leave nothing unhandled, and the salt is the fixed one', async () => {
        const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        const random = Math.random;
        const salt = indexKeySalt();
        let random_ = true;
        try {
            Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: async () => Promise.reject(new Error('no entropy')) }, configurable: true, writable: true });
            Math.random = (async () => Promise.reject(new Error('no random'))) as unknown as () => number;
            seedIndexKeys(0);
            const seen = await escapes(() => {
                random_ = seedIndexKeysOnce();
            });
            expect(seen, 'rejections nobody handled').toEqual([]);
            expect(random_).toBe(false);
        } finally {
            Math.random = random;
            if (desc) Object.defineProperty(globalThis, 'crypto', desc);
            seedIndexKeys(salt);
        }
    });
    it('Room.create\'s random number for the genesis: an async Math.random leaves nothing unhandled, the room is made', async () => {
        const random = Math.random;
        try {
            Math.random = (async () => Promise.reject(new Error('no random'))) as unknown as () => number;
            const seen = await escapes(async () => {
                const room = await Room.create('doc', new MemoryStorage(), book(1, 2, 2), { clientId: (k) => k });
                expect(room.head).toBe(0);
            });
            expect(seen, 'rejections nobody handled').toEqual([]);
        } finally {
            Math.random = random;
        }
    });
});

describe('QB1 / REQ-P56: reasonOf is bounded', () => {
    it('a message of 5 * 10^7 characters gives at most REASON_CHARS of it and says how long it was', () => {
        const r = reasonOf(new Error('x'.repeat(5e7)));
        expect(r.length).toBeLessThan(REASON_CHARS + 40);
        expect(r.startsWith('x'.repeat(REASON_CHARS))).toBe(true);
        expect(r).toContain('50000000 characters');
        const s = reasonOf('y'.repeat(REASON_CHARS + 1));
        expect(s.length).toBeLessThan(REASON_CHARS + 40);
        expect(reasonOf('y'.repeat(REASON_CHARS))).toBe('y'.repeat(REASON_CHARS));
    });

    it('shownValue reads at most SHOWN_VISITS members of a value: an array that says it has 2^32 - 1 elements is "an array"', () => {
        let reads = 0;
        const huge = new Proxy([], {
            get(t, k) {
                if (k === 'length') return 2 ** 32 - 1;
                if (typeof k === 'string' && /^\d+$/.test(k)) {
                    reads++;
                    return 1;
                }
                return Reflect.get(t, k);
            },
        });
        let shown = '';
        expect(cpu(() => (shown = shownValue(huge)))).toBeLessThan(200);
        expect(shown).toBe('an array');
        expect(reads).toBeLessThanOrEqual(SHOWN_VISITS + 1);
        expect(shownValue({ deep: [huge] })).toBe('an object');
        // what has fewer is written out as before
        expect(shownValue([1, 2, 3])).toBe('[1,2,3]');
        expect(shownValue(Array.from({ length: 998 }, () => 0))).toMatch(/^\[0,0,.*…$/);
    });
});

describe('R11P-B8: reviewer B\'s holes in the helpers, in our words', () => {
    it('P03: memberOf reads nothing of a primitive (a string has a length, a number a toFixed: not members of a value from outside)', () => {
        expect(memberOf('text', 'length')).toBeUndefined();
        expect(memberOf(3, 'toFixed')).toBeUndefined();
        expect(memberOf(false, 'valueOf')).toBeUndefined();
        expect(memberOf({ length: 2 }, 'length')).toBe(2);
    });
    it('P08: whenRejected: an onRejected that throws, called later, throws into nothing', async () => {
        const seen = await escapes(async () => {
            const later = {
                then(_ok: unknown, no: (e: unknown) => void) {
                    setTimeout(() => no(new Error('late')), 0);
                },
            };
            whenRejected(later, () => {
                throw new Error('the observer threw');
            });
            await new Promise((r) => setTimeout(r, 5));
        });
        expect(seen).toEqual([]);
    });
    it('P30: shownValue names a long object by its first 80 characters and an ellipsis', () => {
        const long = shownValue({ k: 'z'.repeat(300) });
        expect(long).toHaveLength(81);
        expect(long.endsWith('…')).toBe(true);
        expect(shownValue({ k: 1 })).toBe('{"k":1}');
    });
    it('R03: a function with an own reload === true is no mark of REQ-S57 (the reason is an object)', () => {
        expect(asksForReload(Object.assign(() => 0, { reload: true }))).toBe(false);
        expect(asksForReload({ reload: true })).toBe(true);
    });
});
