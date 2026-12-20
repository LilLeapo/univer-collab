/**
 * Round 10 of the protocol review, the protocol package (record docs/reviews/2026-12-09-r10-triage-protocol.md):
 *
 * - 05 REQ-P50, REQ-P51 (R10P-B1..B5): the helpers through which the server and the session read and call what they
 *   are given. One per kind of read: `memberOf` (one member, read once), `arrayFrom` (a copy of an array), `attempt` (a
 *   call), `whenRejected` (the rejection of what a call returned), `settle` (a call whose result may be a promise),
 *   `quietly` (an observer). None throws, and no rejection is left unhandled, whatever the value: a revoked Proxy, a
 *   getter that throws, a thenable whose `then` throws or is `async`, `undefined` thrown.
 * - 05 REQ-P52 (R10P-A5 = R10P-B3): the salt is drawn whatever `crypto` and `Math.random` do; reviewer B's killers of its
 *   P11, P12, P14, P15 in our words (a throwing source is not asked again, a member that is no function is read once,
 *   `getRandomValues` is called on `crypto`, the salt is the low 30 bits).
 * - 05 REQ-P53: `shownValue` names any value without throwing.
 *
 * The salt is per process; each test of the seeding sets it back to 0 first and puts the globals back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { arrayFrom, attempt, memberOf, quietly, seedIndexKeysOnce, settle, shownValue, whenRejected } from '../src/index';

/** values that break a careless reader */
function revoked(): object {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
}
const throwingGetter = (key: string, what: unknown) =>
    Object.defineProperty({}, key, {
        get() {
            throw what;
        },
    });

/** collects the unhandled rejections of this process while `run` and a few turns after it run */
async function unhandledDuring(run: () => Promise<void> | void): Promise<unknown[]> {
    const seen: unknown[] = [];
    const on = (e: unknown) => void seen.push(e);
    process.on('unhandledRejection', on);
    try {
        await run();
        for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    } finally {
        process.off('unhandledRejection', on);
    }
    return seen;
}

describe('REQ-P50: memberOf and arrayFrom read a value from outside once, and never throw', () => {
    it('memberOf: a getter that throws undefined, a revoked Proxy, a primitive, an own member only', () => {
        expect(memberOf(throwingGetter('reload', undefined), 'reload')).toBe(undefined);
        expect(memberOf(revoked(), 'reload')).toBe(undefined);
        expect(memberOf(7, 'reload')).toBe(undefined);
        expect(memberOf(null, 'reload')).toBe(undefined);
        expect(memberOf({ reload: true }, 'reload', true)).toBe(true);
        expect(memberOf(Object.create({ reload: true }), 'reload', true), 'inherited, not own').toBe(undefined);
        expect(memberOf(Object.create({ reload: true }), 'reload'), 'inherited').toBe(true);
        let reads = 0;
        const counted = Object.defineProperty({}, 'captured', {
            get() {
                reads++;
                return [1];
            },
        });
        memberOf(counted, 'captured');
        expect(reads).toBe(1);
    });

    it('arrayFrom: a copy, element by element once; null for what is no array or cannot be read', () => {
        const a = [1, 2, 3];
        const copy = arrayFrom(a, 10);
        expect(copy).toEqual([1, 2, 3]);
        expect(copy).not.toBe(a);
        expect(arrayFrom(revoked(), 10)).toBe(null);
        expect(arrayFrom({ length: 1, 0: 'x' }, 10)).toBe(null);
        const lying = new Proxy([1, 2], {
            get(t, k) {
                if (k === '1') throw Symbol('element');
                return Reflect.get(t, k);
            },
        });
        expect(arrayFrom(lying, 10)).toBe(null);
    });
});

describe('REQ-P51: attempt, whenRejected, settle, quietly', () => {
    it('attempt: whatever is thrown, undefined included, is the error', () => {
        expect(attempt(() => 3)).toEqual({ value: 3 });
        expect(attempt(() => {
            throw undefined; // eslint-disable-line no-throw-literal
        })).toEqual({ error: undefined });
        const r = attempt(() => (revoked() as { x: number }).x);
        expect('error' in r).toBe(true);
    });

    it('whenRejected: a rejected promise is told and handled; a thenable whose then throws or is async leaves nothing unhandled; then is read once', async () => {
        const told: unknown[] = [];
        let reads = 0;
        const unhandled = await unhandledDuring(() => {
            whenRejected(Promise.reject('no'), (e) => told.push(e));
            whenRejected(throwingGetter('then', 'getter'));
            whenRejected({
                then() {
                    throw 'then threw'; // eslint-disable-line no-throw-literal
                },
            });
            // a `then` written as an async method: what it returns rejects
            whenRejected({
                async then() {
                    throw new Error('async then');
                },
            });
            whenRejected(revoked());
            whenRejected(
                Object.defineProperty({}, 'then', {
                    get() {
                        reads++;
                        return (_ok: unknown, bad: (e: unknown) => void) => bad('counted');
                    },
                }),
                (e) => told.push(e)
            );
            // an onRejected that throws is no problem of the caller's either
            whenRejected(Promise.reject('x'), () => {
                throw new Error('listener');
            });
        });
        expect(unhandled).toEqual([]);
        expect(told).toEqual(['counted', 'no']);
        expect(reads).toBe(1);
    });

    it('settle: a synchronous throw, a rejection, a then that throws, a then that is async, thenables nested too deep: each a failure, never a rejection; a value is handed over once', async () => {
        const unhandled = await unhandledDuring(async () => {
            expect(await settle(() => {
                throw undefined; // eslint-disable-line no-throw-literal
            })).toEqual({ error: undefined });
            expect(await settle(() => Promise.reject(null))).toEqual({ error: null });
            expect(await settle(() => 5)).toEqual({ value: 5 });
            expect(await settle(async () => 6)).toEqual({ value: 6 });
            expect(await settle(() => ({
                then() {
                    throw 'then'; // eslint-disable-line no-throw-literal
                },
            }))).toEqual({ error: 'then' });
            expect(await settle(() => throwingGetter('then', 'getter'))).toEqual({ error: 'getter' });
            const late = await settle(() => ({
                async then(ok: (v: unknown) => void) {
                    ok(7);
                    throw new Error('after');
                },
            }));
            expect(late).toEqual({ value: 7 });
            let deep: unknown = 1;
            for (let i = 0; i < 20; i++) {
                const inner = deep;
                deep = { then: (ok: (v: unknown) => void) => ok(inner) };
            }
            const r = await settle(() => deep);
            expect('error' in r, 'thenables more than 8 deep are a failure').toBe(true);
            let shallow: unknown = 'ok';
            for (let i = 0; i < 3; i++) {
                const inner = shallow;
                shallow = { then: (ok: (v: unknown) => void) => ok(inner) };
            }
            expect(await settle(() => shallow)).toEqual({ value: 'ok' });
            // what settle hands over is not read again for a `then`
            let reads = 0;
            const value = { get then() {
                reads++;
                return undefined;
            } };
            const v = await settle(() => value);
            expect(v).toEqual({ value });
            expect(reads).toBe(1);
        });
        expect(unhandled).toEqual([]);
    });

    it('quietly: what an observer throws, and the rejection of what it returns, are dropped', async () => {
        const unhandled = await unhandledDuring(() => {
            quietly(() => {
                throw revoked();
            });
            quietly(async () => {
                throw new Error('async listener');
            });
            quietly(() => throwingGetter('then', 1));
        });
        expect(unhandled).toEqual([]);
    });
});

describe('REQ-P52 (R10P-A5, R10P-B3): the salt is drawn whatever the random sources do', () => {
    beforeEach(() => seedIndexKeys(0));
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        seedIndexKeys(0);
    });
    const withCrypto = (c: unknown) => vi.stubGlobal('crypto', c);

    it('`globalThis.crypto` whose getter throws: Math.random gives the salt (the constructors threw)', () => {
        const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            get() {
                throw new Error('no crypto here');
            },
        });
        try {
            vi.spyOn(Math, 'random').mockReturnValue(0.3);
            expect(seedIndexKeysOnce()).toBe(true);
            expect(indexKeySalt()).toBe(Math.floor(0.3 * 2 ** 32) & 0x3fffffff);
        } finally {
            if (desc) Object.defineProperty(globalThis, 'crypto', desc);
        }
    });

    for (const [name, value] of [
        ['throws', 'throw'],
        ['returns a Symbol', Symbol('r')],
        ['returns a BigInt', 1n],
        ['returns NaN', Number.NaN],
        ['returns 1', 1],
        ['returns -0.5', -0.5],
        ['returns an object whose valueOf throws', { valueOf: () => { throw new Error('valueOf'); } }],
    ] as const) {
        it(`no crypto, and a Math.random that ${name}: no throw, the fixed salt, false (LIM-96)`, () => {
            withCrypto(undefined);
            let calls = 0;
            vi.spyOn(Math, 'random').mockImplementation(() => {
                calls++;
                if (value === 'throw') throw new Error('lockdown');
                return value as number;
            });
            expect(seedIndexKeysOnce()).toBe(false);
            expect(indexKeySalt()).not.toBe(0);
            expect(calls, 'a source that is no source is not asked again').toBe(1);
        });
    }

    it('P11: a getRandomValues that throws is called once, then Math.random', () => {
        let calls = 0;
        withCrypto({
            getRandomValues: () => {
                calls++;
                throw new Error('no entropy');
            },
        });
        vi.spyOn(Math, 'random').mockReturnValue(0.3);
        expect(seedIndexKeysOnce()).toBe(true);
        expect(calls).toBe(1);
    });

    it('P12: a getRandomValues that is no function is read once', () => {
        let reads = 0;
        withCrypto({
            get getRandomValues() {
                reads++;
                return 'not a function';
            },
        });
        vi.spyOn(Math, 'random').mockReturnValue(0.3);
        expect(seedIndexKeysOnce()).toBe(true);
        expect(reads).toBe(1);
    });

    it('P14: getRandomValues is called on crypto (detached, it is an illegal invocation in browsers and in Node)', () => {
        const c = {
            receivers: [] as unknown[],
            getRandomValues(this: unknown, a: Uint32Array) {
                c.receivers.push(this);
                if (this !== c) throw new TypeError('Illegal invocation');
                a[0] = 0x12345678;
                return a;
            },
        };
        withCrypto(c);
        vi.spyOn(Math, 'random').mockImplementation(() => {
            throw new Error('not needed');
        });
        expect(seedIndexKeysOnce()).toBe(true);
        expect(c.receivers).toEqual([c]);
        expect(indexKeySalt()).toBe(0x12345678);
    });

    it('P15: the salt is the low 30 bits of the draw, and a draw whose low 30 bits are 0 is drawn again', () => {
        withCrypto({ getRandomValues: (a: Uint32Array) => ((a[0] = 0xffffffff), a) });
        expect(seedIndexKeysOnce()).toBe(true);
        expect(indexKeySalt()).toBe(0x3fffffff);
        seedIndexKeys(0);
        const draws = [0x40000000, 0x80000000, 7];
        withCrypto({ getRandomValues: (a: Uint32Array) => ((a[0] = draws.shift() ?? 0), a) });
        expect(seedIndexKeysOnce()).toBe(true);
        expect(indexKeySalt()).toBe(7);
    });
});

describe('REQ-P53: shownValue names any value and never throws', () => {
    it('a revoked Proxy, an object whose toJSON throws, a BigInt inside, a symbol, a function', () => {
        expect(shownValue(revoked())).toBe('an object');
        expect(shownValue({ toJSON: () => { throw new Error('toJSON'); } })).toBe('an object');
        expect(shownValue([1n])).toBe('an array');
        expect(shownValue(Symbol('s'))).toBe('symbol');
        expect(shownValue(() => 1)).toBe('function');
        expect(shownValue({ a: 1 })).toBe('{"a":1}');
    });
});
