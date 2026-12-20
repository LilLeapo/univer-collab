/**
 * Family hostile-host-value (9 bugs: R10-HOSTILE, R10P-A5, R10P-B1, R21P-A3, R23P-B1, R7P-B4, R9P-B5, R9P-B7, and the
 * random sources of R10P-A5): what the host's callbacks and sources give (any value thrown, a hostile thenable, a value of
 * the wrong type, a member that cannot be read) never escapes, never stops the code that read it, and is read as the spec
 * says.
 *
 * - HV1, 05 REQ-P47 / REQ-P52 / REQ-P55: `seedIndexKeysOnce` with sources of every behaviour (a `crypto` that cannot be
 *   read, a `getRandomValues` that fills zeros, fills nothing, returns another array or a rejected promise, throws; a
 *   `Math.random` that gives 0, NaN, 1, a string, a rejected promise, throws) sets the salt the spec's draws give (at most
 *   8 of each, the array it was given read, the low 30 bits), or the fixed one and false; never throws, leaves nothing
 *   unhandled.
 * - HV2, 07 REQ-C66 / REQ-C70: the default key, with the same kinds of `getRandomValues`, `randomUUID` and `Math.random`,
 *   is the one the spec's sources give (48 hex digits of the array, the UUID, 48 digits of `Math.random` unless it gives
 *   one digit only, else the clocks), ends with the count; `new Session` never throws for it.
 * - HV3, REQ-P52 / REQ-P55: `Room.create` with a `Math.random` and a `crypto` of those kinds creates the room.
 * - HV4, 07 REQ-C63 / REQ-C64 / REQ-C66 / REQ-C107: `token`, `connect` and `random` that throw any value or give what is
 *   no Wire / no number: a first `connect` that fails throws out of `start()` and leaves the session unstarted (no timer,
 *   `start()` again works); a later one is CONNECT_FAILED and the next attempt follows the back-off; a `token` that
 *   throws is TOKEN_FAILED and the next attempt follows; nothing escapes to the transport or the clock; once they
 *   recover the session is live within the back-off's bound.
 * - HV5, 06 REQ-S123 / REQ-S56 / REQ-S104: the hub's `authenticate` and `create` that throw any value or return hostile
 *   thenables: the hello is answered INTERNAL (not fatal) in the spec's words, the operator told with `reasonOf`'s text,
 *   nothing left unhandled, the next hello served.
 * - HV6, 05 REQ-P46 / 06 REQ-S104: `reasonOf` of any value is the spec's naming and never throws; the room and the hub put
 *   it, and nothing else, into their events and reports (an append and a snapshot rejected, a `clientId` that throws).
 * - HV7, 05 REQ-P39 / REQ-P54 / 07 REQ-C53: `familiesOf` of hostile lists (revoked proxies, traps, element getters, holes,
 *   lengths that are no count) is the spec's answer, reads the length once and each element at most once, never throws;
 *   the session's hello carries the copy of its families taken when it was made.
 * - HV8, 05 REQ-P67 (round 23) / REQ-P50: what a `toJSON` throws comes out of `writtenWithin` as it was thrown, but the
 *   engine's own "Invalid string length" (an own data `message` in those words, of this realm's `RangeError.prototype`),
 *   which is TOO_LONG; a thrown Proxy's prototype trap runs only when its `message` is in those words.
 *
 * Deviations (declared in the record): HV1 to HV3 replace `crypto` (its members), `Math.random` and the index key salt
 * (`seedIndexKeys`, put back after each run); HV4 builds the scripted peer with a connect of its own.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show, total } from '../../../testkit/src/props/harness';
import { familiesOf, LIMITS, RECONNECT_MOST_MS, reasonOf, seedIndexKeysOnce, TOO_LONG, writtenWithin } from '@univer-collab/protocol';
import { indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room } from '../../../server/src/index';
import { helloFrame, hubOf } from '../../../server/test/props/hub-world';
import { connOf, hello, submit } from '../../../server/test/props/room-world';
import type { Link } from './proto-peer';
import { Peer } from './proto-peer';
import { newThenProbe, SHAPES, turns, Unhandled } from './proto-thenables';

const SEED = propsSeed(20271303);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const FIXED_SALT = 0x2545f491 & 0x3fffffff;
/** a value as text, whatever it is (a revoked proxy, a symbol) */
const said = (x: unknown): string => {
    try {
        return String(x);
    } catch {
        return 'an unprintable value';
    }
};
const MASK = 0x3fffffff;

/** a value no code may convert (05 REQ-P46's kinds) */
function hostileValue(r: Rng): { name: string; x: unknown } {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const k = r.int(0, 12);
    switch (k) {
        case 0:
            return { name: 'null', x: null };
        case 1:
            return { name: 'undefined', x: undefined };
        case 2:
            return { name: 'a symbol', x: Symbol('s') };
        case 3:
            return { name: 'an object without a prototype', x: Object.create(null) };
        case 4:
            return {
                name: 'an object whose toString throws',
                x: {
                    toString: () => {
                        throw new Error('no');
                    },
                },
            };
        case 5:
            return { name: 'an object whose toString gives an object', x: { toString: () => ({}), valueOf: () => ({}) } };
        case 6:
            return { name: 'a revoked proxy', x: revoked.proxy };
        case 7:
            return {
                name: 'an Error whose message getter throws',
                x: Object.defineProperty(new Error('m'), 'message', {
                    get: () => {
                        throw new Error('getter');
                    },
                }),
            };
        case 8:
            return { name: 'an Error with a number message', x: Object.defineProperty(new Error('m'), 'message', { value: 42 }) };
        case 9:
            return { name: 'a BigInt', x: BigInt(r.int(0, 9)) };
        case 10:
            return { name: 'a long string', x: 'z'.repeat(r.int(1, 1) ? r.int(1990, 2010) : 5) };
        case 11:
            return {
                name: 'a proxy whose prototype trap throws',
                x: new Proxy(
                    {},
                    {
                        getPrototypeOf: () => {
                            throw new Error('trap');
                        },
                    }
                ),
            };
        default:
            return { name: 'an Error', x: new Error(`plain ${r.int(0, 9)}`) };
    }
}

/** 05 REQ-P46's naming of a caught value (no arrays or typed arrays here: REQ-P56 names those by `shownValue`) */
function specReason(x: unknown): string {
    let text: string;
    try {
        if (x instanceof Error) {
            const m: unknown = x.message;
            text = typeof m === 'string' ? m : String(m);
        } else text = String(x);
    } catch {
        try {
            return Object.prototype.toString.call(x);
        } catch {
            return 'an unreadable value';
        }
    }
    return text.length > 2000 ? `${text.slice(0, 2000)}… (${text.length} characters)` : text;
}

// ---- the random sources, replaced for a run --------------------------------------------------------------------------

type Fill = { kind: 'fill'; v: number } | { kind: 'zeros' } | { kind: 'nothing-returns-undefined' } | { kind: 'other-array'; v: number } | { kind: 'promise'; v: number } | { kind: 'throw' };
type Draw = { kind: 'num'; v: number } | { kind: 'nan' } | { kind: 'one' } | { kind: 'string' } | { kind: 'promise' } | { kind: 'throw' } | { kind: 'symbol' };

const fillOf = (r: Rng): Fill => {
    const k = r.int(0, 7);
    return k <= 1 ? { kind: 'fill', v: r.int(0, 1) ? r.int(1, 2 ** 31) : pick(r, [2 ** 30, 2 ** 31, 2 ** 32 - 1, 1]) } : k === 2 ? { kind: 'zeros' } : k === 3 ? { kind: 'nothing-returns-undefined' } : k === 4 ? { kind: 'other-array', v: r.int(1, 2 ** 30) } : k === 5 ? { kind: 'promise', v: r.int(1, 2 ** 30) } : k === 6 ? { kind: 'throw' } : { kind: 'zeros' };
};
const drawOf = (r: Rng): Draw => {
    const k = r.int(0, 8);
    return k <= 2 ? { kind: 'num', v: r.int(0, 1) ? r.int(0, 10 ** 6) / 10 ** 6 : pick(r, [0, 2 ** -33, 0.5, 0.9999999]) } : k === 3 ? { kind: 'nan' } : k === 4 ? { kind: 'one' } : k === 5 ? { kind: 'string' } : k === 6 ? { kind: 'promise' } : k === 7 ? { kind: 'throw' } : { kind: 'symbol' };
};
const drawValue = (d: Draw): unknown => {
    switch (d.kind) {
        case 'num':
            return d.v;
        case 'nan':
            return Number.NaN;
        case 'one':
            return 1;
        case 'string':
            return '0.5';
        case 'promise':
            return Promise.reject(new Error('an async Math.random'));
        case 'symbol':
            return Symbol('r');
        case 'throw':
            throw new Error('Math.random threw');
    }
};

interface Sources {
    crypto: 'normal' | 'unreadable' | 'absent' | 'no-getRandomValues';
    fills: Fill[];
    draws: Draw[];
    uuid?: { kind: 'ok'; v: string } | { kind: 'bad'; v: unknown } | { kind: 'throw' } | { kind: 'promise' } | { kind: 'absent' };
}

/** runs `f` with `globalThis.crypto` and `Math.random` replaced as `s` says, counting the calls; puts them back */
function withSources<T>(s: Sources, f: () => T): { result: T; fills: number; draws: number } {
    const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const realRandom = Math.random;
    let fills = 0;
    let draws = 0;
    const fake: Record<string, unknown> = {};
    if (s.crypto !== 'no-getRandomValues') {
        fake.getRandomValues = function (a: Uint8Array | Uint32Array) {
            const fl = s.fills[fills++] ?? { kind: 'zeros' };
            switch (fl.kind) {
                case 'fill':
                    if (a instanceof Uint32Array) a[0] = fl.v >>> 0;
                    else for (let i = 0; i < a.length; i++) a[i] = (fl.v >>> ((i % 4) * 8)) & 0xff;
                    return a;
                case 'zeros':
                    return a;
                case 'nothing-returns-undefined':
                    return undefined;
                case 'other-array':
                    return a instanceof Uint32Array ? new Uint32Array([fl.v]) : new Uint8Array(a.length).fill(9);
                case 'promise':
                    if (a instanceof Uint32Array) a[0] = fl.v >>> 0;
                    else a.fill(fl.v & 0xff || 1);
                    return Promise.reject(new Error('an async getRandomValues'));
                case 'throw':
                    throw new Error('getRandomValues threw');
            }
        };
    }
    const u = s.uuid ?? { kind: 'absent' };
    if (u.kind !== 'absent') {
        fake.randomUUID = () => {
            if (u.kind === 'throw') throw new Error('randomUUID threw');
            if (u.kind === 'promise') return Promise.reject(new Error('an async randomUUID'));
            return u.v;
        };
    }
    try {
        if (s.crypto === 'unreadable') {
            Object.defineProperty(globalThis, 'crypto', {
                get: () => {
                    throw new Error('crypto cannot be read');
                },
                configurable: true,
            });
        } else if (s.crypto === 'absent') Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
        else Object.defineProperty(globalThis, 'crypto', { value: fake, configurable: true, writable: true });
        Math.random = () => drawValue(s.draws[draws++] ?? { kind: 'num', v: 0.25 }) as number;
        return { result: f(), fills, draws };
    } finally {
        Math.random = realRandom;
        if (cryptoDesc) Object.defineProperty(globalThis, 'crypto', cryptoDesc);
        else delete (globalThis as { crypto?: unknown }).crypto;
    }
}

/** 05 REQ-P47 / REQ-P52: the salt the draws give (null: none) */
function specSalt(s: Sources): number | null {
    if (s.crypto === 'normal') {
        for (let i = 0; i < 8; i++) {
            const fl = s.fills[i] ?? { kind: 'zeros' };
            if (fl.kind === 'throw') break;
            // the array it was given is read, not what it returns
            const got = fl.kind === 'fill' || fl.kind === 'promise' ? fl.v >>> 0 : 0;
            if ((got & MASK) !== 0) return got & MASK;
        }
    }
    for (let i = 0; i < 8; i++) {
        const d = s.draws[i] ?? { kind: 'num', v: 0.25 };
        if (d.kind !== 'num') break;
        const salt = Math.floor(d.v * 2 ** 32) & MASK;
        if (salt !== 0) return salt;
    }
    return null;
}

describe('hostile-host-value: what the host gives never escapes, and is read as the spec says', () => {
    it('HV1, REQ-P47 / REQ-P52 / REQ-P55: seedIndexKeysOnce draws as the spec says from any sources, and never throws', async () => {
        const watch = new Unhandled().on();
        const before = indexKeySalt();
        try {
            await checkAsync(
                SEED,
                600,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const s: Sources = {
                        crypto: pick(r, ['normal', 'normal', 'normal', 'unreadable', 'absent', 'no-getRandomValues'] as const),
                        fills: Array.from({ length: r.int(0, 10) }, () => fillOf(r)),
                        draws: Array.from({ length: r.int(0, 10) }, () => drawOf(r)),
                    };
                    watch.take();
                    seedIndexKeys(0);
                    let got: { result: boolean; fills: number; draws: number };
                    try {
                        got = withSources(s, () => total('REQ-P52', 'seedIndexKeysOnce', () => seedIndexKeysOnce()));
                    } finally {
                        // the salt the run set is checked below; the process keeps the one it had
                    }
                    const salt = indexKeySalt();
                    seedIndexKeys(before);
                    await turns(1);
                    const left = watch.take();
                    const want = specSalt(s);
                    const name = `${s.crypto} crypto, fills ${show(s.fills)}, draws ${show(s.draws.map((d) => (d.kind === 'num' ? d.v : d.kind)))}`;
                    holds(got.result === (want !== null), 'REQ-P47', () => `${name}: returned ${got.result}, the spec's draws give ${want}`);
                    holds(salt === (want ?? FIXED_SALT), 'REQ-P47,REQ-P52', () => `${name}: the salt is ${salt}, the spec's draws give ${want ?? `the fixed ${FIXED_SALT}`}`);
                    holds(got.fills <= 8 && got.draws <= 8, 'REQ-P47', () => `${name}: ${got.fills} calls of getRandomValues, ${got.draws} of Math.random`);
                    holds(left.length === 0, 'REQ-P55', () => `${name}: rejections nobody handled: ${show(left)}`);
                })
            );
        } finally {
            seedIndexKeys(before);
            watch.off();
        }
    });

    it('HV2, REQ-C66 / REQ-C70: the default key is the one the spec\'s sources give, and new Session never throws for it', async () => {
        // the index key salt is set before: a Session made with a salt of 0 would draw it from the sources below first
        seedIndexKeysOnce();
        const watch = new Unhandled().on();
        try {
            await checkAsync(
                SEED + 1,
                400,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    // most runs reach Math.random: the crypto sources give nothing
                    const fill: Fill = r.int(0, 2) === 0 ? fillOf(r) : pick(r, [{ kind: 'zeros' }, { kind: 'throw' }, { kind: 'nothing-returns-undefined' }] as Fill[]);
                    const uuidKind = r.int(0, 5);
                    const uuid: Sources['uuid'] =
                        uuidKind === 0 ? { kind: 'ok', v: `u-${r.int(0, 999)}` } : uuidKind === 1 ? { kind: 'bad', v: pick(r, ['', 'x'.repeat(65), 42, null]) } : uuidKind === 2 ? { kind: 'throw' } : uuidKind === 3 ? { kind: 'promise' } : { kind: 'absent' };
                    const style = r.int(0, 5);
                    const one = r.int(0, 15);
                    const draws: Draw[] = Array.from({ length: 48 }, (_, i) => {
                        if (style === 0) return { kind: 'num', v: 0.5 };
                        if (style === 1) return { kind: 'num', v: (one + r.int(0, 999) / 1000) / 16 };
                        if (style === 2 && i === r.int(0, 60)) return drawOf(r);
                        return { kind: 'num', v: r.int(0, 10 ** 6 - 1) / 10 ** 6 };
                    });
                    const s: Sources = { crypto: r.int(0, 4) === 0 ? pick(r, ['unreadable', 'absent', 'no-getRandomValues'] as const) : 'normal', fills: [fill], draws, uuid };
                    watch.take();
                    let peer: InstanceType<typeof Peer> | null = null;
                    let threw: unknown = null;
                    try {
                        withSources(s, () => {
                            peer = new Peer({ options: { newKey: undefined } });
                            peer.session.start();
                            peer.open();
                        });
                    } catch (e) {
                        threw = e;
                    }
                    const key = String((peer as InstanceType<typeof Peer> | null)?.hello()?.key ?? '');
                    (peer as InstanceType<typeof Peer> | null)?.end();
                    await turns(1);
                    const left = watch.take();
                    // the spec's sources (REQ-C66): the array, the UUID, Math.random's 48 digits, the clocks
                    let want: string;
                    const bytes = new Uint8Array(24);
                    const fl = fill;
                    if (s.crypto === 'normal' && fl.kind !== 'throw' && (fl.kind === 'fill' || fl.kind === 'promise')) {
                        if (fl.kind === 'fill') for (let i = 0; i < 24; i++) bytes[i] = (fl.v >>> ((i % 4) * 8)) & 0xff;
                        else bytes.fill(fl.v & 0xff || 1);
                    }
                    if (bytes.some((b) => b !== 0)) want = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
                    else if ((s.crypto === 'normal' || s.crypto === 'no-getRandomValues') && uuid.kind === 'ok') want = uuid.v;
                    else {
                        let digits = '';
                        for (const d of draws) {
                            if (d.kind !== 'num' || !(d.v >= 0 && d.v < 1)) break;
                            digits += Math.floor(d.v * 16).toString(16);
                        }
                        want = digits.length === 48 && new Set(digits).size > 1 ? digits : 'nokey';
                    }
                    const name = `${s.crypto} crypto, fill ${show(fill)}, uuid ${show(uuid)}, draws of style ${style}`;
                    holds(threw === null, 'REQ-C66', () => `${name}: new Session or start threw ${said(threw)}`);
                    const stem = key.slice(0, key.lastIndexOf('.'));
                    holds(want === 'nokey' ? key.startsWith('nokey.') : stem === want, 'REQ-C66,REQ-C70', () => `${name}: the key is ${key}, the spec's sources give ${want}.<count>`);
                    holds(/\.\d+$/.test(key), 'REQ-C70', () => `${name}: the key ${key} does not end with the count`);
                    holds(left.length === 0, 'REQ-C70', () => `${name}: rejections nobody handled: ${show(left)}`);
                })
            );
        } finally {
            watch.off();
        }
    });

    it('HV3, REQ-P52 / REQ-P55: Room.create with any random sources creates the room', async () => {
        const watch = new Unhandled().on();
        const before = indexKeySalt();
        try {
            await checkAsync(
                SEED + 2,
                150,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const s: Sources = { crypto: pick(r, ['normal', 'unreadable', 'absent'] as const), fills: [fillOf(r), fillOf(r)], draws: Array.from({ length: 10 }, () => drawOf(r)) };
                    watch.take();
                    if (r.int(0, 1)) seedIndexKeys(0);
                    let made: Promise<Room> | null = null;
                    let threw: unknown = null;
                    try {
                        withSources(s, () => {
                            made = Room.create('doc', new MemoryStorage(), book(1, 4, 4));
                        });
                    } catch (e) {
                        threw = e;
                    }
                    let room: Room | null = null;
                    let failed: unknown = null;
                    if (made) await (made as Promise<Room>).then((x) => void (room = x), (e) => void (failed = e ?? 'undefined'));
                    if (room) await (room as Room).close();
                    seedIndexKeys(before);
                    await turns(1);
                    const left = watch.take();
                    const name = `${s.crypto} crypto, fills ${show(s.fills)}, draws ${show(s.draws.map((d) => (d.kind === 'num' ? d.v : d.kind)))}`;
                    holds(threw === null && failed === null && room !== null, 'REQ-P52', () => `${name}: Room.create ${threw !== null ? `threw ${String(threw)}` : `failed with ${String(failed)}`}`);
                    holds(left.length === 0, 'REQ-P55', () => `${name}: rejections nobody handled: ${show(left)}`);
                })
            );
        } finally {
            seedIndexKeys(before);
            watch.off();
        }
    });

    it('HV4, REQ-C63 / REQ-C64 / REQ-C66 / REQ-C107: token, connect and random of any behaviour: told, retried, live once they recover', async () => {
        type Call = 'ok' | 'throw' | 'none';
        const watch = new Unhandled().on();
        const tally: Record<string, number> = {};
        try {
            await checkAsync(
                SEED + 3,
                300,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const connects: Call[] = [...Array.from({ length: r.int(0, 4) }, () => pick(r, ['throw', 'none', 'ok'] as const)), 'ok'];
                    const tokens: Call[] = [...Array.from({ length: r.int(0, 4) }, () => pick(r, ['throw', 'ok'] as const)), 'ok'];
                    const randoms = Array.from({ length: 12 }, () => pick(r, [0.3, 1, 0, 'throw', 'nan', 'promise', 'big', 'symbol'] as const));
                    const thrown = Array.from({ length: 12 }, () => hostileValue(r));
                    // REQ-C10 / REQ-C61: the back-off of these options, and REQ-C66's reading of a draw (what is no number
                    // from 0 to 1, or a throw, counts as 0.5)
                    // a long least delay too: a back-off past the next heartbeat, which a late clock fires first
                    const minMs = pick(r, [false, true]) ? r.int(1, 4000) : r.int(4000, 2 ** 31 - 1);
                    const maxMs = r.int(1000, RECONNECT_MOST_MS);
                    const fractionOf = (k: (typeof randoms)[number]): number => (typeof k === 'number' && k >= 0 && k <= 1 ? k : 0.5);
                    // what happened after start() succeeded, in order, at the fake clock's time: a connection the session let
                    // go of or a later connect that failed ('close'), a draw of `random`, a call of `connect`
                    const log: { what: 'close' | 'draw' | 'connect'; at: number; f?: number }[] = [];
                    let looping = false;
                    const jumps: { from: number; to: number }[] = [];
                    watch.take();
                    let c = 0;
                    let t = 0;
                    let q = 0;
                    let peerRef: InstanceType<typeof Peer> | null = null;
                    const peer = new Peer({
                        options: {
                            token: () => {
                                const k = tokens[Math.min(t, tokens.length - 1)]!;
                                const x = thrown[t++ % thrown.length]!.x;
                                if (k === 'throw') throw x;
                                return 'tok';
                            },
                            backoff: { minMs, maxMs },
                            connect: (handlers) => {
                                const k = connects[Math.min(c, connects.length - 1)]!;
                                const x = thrown[c++ % thrown.length]!.x;
                                if (looping) log.push({ what: 'connect', at: peerRef!.clock.t });
                                if (looping && k !== 'ok') log.push({ what: 'close', at: peerRef!.clock.t });
                                if (k === 'throw') throw x;
                                if (k === 'none') return pick(r, [null, {}, { send: 1, close: () => {} }, 'wire']) as never;
                                const link: Link = { handlers, sent: [], closed: false, opened: false };
                                peerRef!.links.push(link);
                                return {
                                    send: (raw: string) => void link.sent.push(raw),
                                    close: () => {
                                        link.closed = true;
                                        if (looping) log.push({ what: 'close', at: peerRef!.clock.t });
                                    },
                                };
                            },
                            random: () => {
                                const k = randoms[q++ % randoms.length]!;
                                if (looping) log.push({ what: 'draw', at: peerRef!.clock.t, f: fractionOf(k) });
                                if (k === 'throw') throw new Error('random threw');
                                return (k === 'nan' ? Number.NaN : k === 'promise' ? Promise.reject(new Error('an async random')) : k === 'big' ? 2 : k === 'symbol' ? Symbol('r') : k) as number;
                            },
                        },
                    });
                    peerRef = peer;
                    let live = false;
                    let starts = 0;
                    const bad: string[] = [];
                    try {
                        // REQ-C64 (1): a first connect that fails throws out of start(), and the session is as before
                        for (; starts < 8; starts++) {
                            const before = c;
                            let threw: unknown = null;
                            let threwAtAll = false;
                            try {
                                peer.session.start();
                            } catch (e) {
                                threw = e;
                                threwAtAll = true;
                            }
                            const k = connects[Math.min(before, connects.length - 1)]!;
                            if (k === 'ok') {
                                if (threwAtAll) bad.push(`start() threw ${said(threw)} with a connect that works`);
                                looping = true;
                                break;
                            }
                            const x = thrown[before % thrown.length]!.x;
                            if (!threwAtAll) bad.push(`a first connect that ${k === 'throw' ? 'threw' : 'gave no Wire'} did not throw out of start()`);
                            else if (k === 'throw' && threw !== x) bad.push(`start() threw ${said(threw)}, not what connect threw`);
                            else if (k === 'none' && !(threw instanceof TypeError)) bad.push(`start() threw ${said(threw)} for no Wire, not a TypeError`);
                            if (peer.clock.timers.size !== 0) bad.push(`after a first connect that failed, ${peer.clock.timers.size} timers are armed`);
                        }
                        // then: open what is connected, answer the hello; or wait the back-off out
                        for (let round = 0; round < 40 && !live && bad.length === 0; round++) {
                            const link = peer.link;
                            if (link && !link.opened && !link.closed) {
                                peer.open();
                                if (peer.hello() && !link.closed) {
                                    peer.welcome();
                                    peer.runTasks();
                                    live = peer.session.phase === 'live';
                                }
                            } else if (pick(r, [false, true])) {
                                // REQ-C86: a clock that is late (the machine slept): what fell due meanwhile fires only now, in
                                // the order it fell due; a heartbeat before the back-off's timer, or a call of the host's that
                                // comes first (tick()), connects at the end of its step
                                const from = peer.clock.t;
                                peer.clock.t = from + r.int(1, RECONNECT_MOST_MS + 1);
                                jumps.push({ from, to: peer.clock.t });
                                if (pick(r, [false, true])) {
                                    try {
                                        peer.session.tick();
                                    } catch (e) {
                                        bad.push(`tick() threw ${said(e)}`);
                                    }
                                }
                                peer.clock.advance(0);
                            } else peer.clock.advance(RECONNECT_MOST_MS + 1);
                        }
                    } finally {
                        looping = false;
                        peer.end();
                    }
                    // REQ-C10 / REQ-C64 (2) / REQ-C63: each connection let go of, and each later connect that failed (as a
                    // connection that closed at once), arms the next attempt: at once the first time after start(), then after
                    // backoff(attempts - 1) with one draw of `random`, taken there and then; the next connect comes at that time
                    const timing: string[] = [];
                    let closes = 0;
                    let pending: { at: number; k: number; d: number | null } | null = null;
                    for (const e of log) {
                        if (e.what === 'close') {
                            if (pending) timing.push(`close ${closes} at ${e.at} while close ${pending.k} (at ${pending.at}) had no connect after it`);
                            pending = { at: e.at, k: closes, d: closes === 0 ? 0 : null };
                            closes++;
                        } else if (e.what === 'draw') {
                            if (!pending || pending.d !== null || e.at !== pending.at) {
                                timing.push(`random drawn at ${e.at}, with no back-off to take there (${pending ? `close ${pending.k} at ${pending.at}` : 'no close'})`);
                                continue;
                            }
                            pending.d = Math.min(maxMs, minMs * 2 ** Math.min(pending.k - 1, 20)) * (0.5 + e.f! / 2);
                        } else {
                            if (!pending) timing.push(`connect at ${e.at} with nothing let go of before it`);
                            else if (pending.d === null) timing.push(`close ${pending.k} at ${pending.at}: no back-off drawn before the connect at ${e.at}`);
                            else {
                                // due while the clock was late: at the time it came back
                                const due = pending.at + pending.d;
                                const jump = jumps.find((j) => j.from <= due && due <= j.to);
                                const want = jump ? jump.to : due;
                                if (Math.abs(e.at - want) > 1e-6) timing.push(`close ${pending.k} at ${pending.at}: the next connect came at ${e.at}, not at ${want}${jump ? ` (due at ${due}, the clock late from ${jump.from})` : ''}`);
                            }
                            pending = null;
                        }
                    }
                    await turns(1);
                    const left = watch.take();
                    const told = (code: string) => peer.heard('error').filter((a) => (a[0] as { code?: string }).code === code);
                    const tokenThrows = tokens.slice(0, t).filter((k) => k === 'throw').length;
                    const laterConnectFails = connects.slice(starts + 1, c).filter((k) => k !== 'ok').length;
                    tally[live ? 'live' : 'not live'] = (tally[live ? 'live' : 'not live'] ?? 0) + 1;
                    const name = `connects ${show(connects)}, tokens ${show(tokens)}, randoms ${show(randoms.slice(0, 4))}…`;
                    holds(bad.length === 0, 'REQ-C64', () => `${name}: ${bad.join('; ')}`);
                    holds(timing.length === 0, 'REQ-C10,REQ-C61,REQ-C64,REQ-C66', () => `${name}, backoff {${minMs}, ${maxMs}}: ${timing.slice(0, 3).join('; ')}`);
                    holds(peer.escaped.length === 0 && peer.clock.escaped.length === 0, 'REQ-C107,REQ-C64', () => `${name}: escaped ${show([...peer.escaped, ...peer.clock.escaped].map(said))}`);
                    holds(live, 'REQ-C63,REQ-C64,REQ-C66', () => `${name}: not live after the callbacks recovered (connect called ${c} times, token ${t}; heard ${show(peer.events.map((e) => e.name))})`);
                    holds(told('TOKEN_FAILED').length === tokenThrows && told('TOKEN_FAILED').every((a) => (a[0] as { fatal?: boolean }).fatal === false), 'REQ-C63', () => `${name}: ${tokenThrows} token throws, TOKEN_FAILED told ${show(told('TOKEN_FAILED'))}`);
                    holds(told('CONNECT_FAILED').length === laterConnectFails, 'REQ-C64', () => `${name}: ${laterConnectFails} later connects failed, CONNECT_FAILED told ${told('CONNECT_FAILED').length} times`);
                    holds(left.length === 0, 'REQ-C64,REQ-C66', () => `${name}: rejections nobody handled: ${show(left)}`);
                })
            );
        } finally {
            watch.off();
        }
        holds((tally.live ?? 0) > 100, 'generator', () => show(tally));
    });

    it('HV5, REQ-S123 / REQ-S56 / REQ-S104: authenticate and create that throw anything or return hostile thenables', async () => {
        const watch = new Unhandled().on();
        try {
            await checkAsync(
                SEED + 4,
                300,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const where = pick(r, ['authenticate', 'create'] as const);
                    const how = pick(r, ['throw', 'shape'] as const);
                    const hostile = hostileValue(r);
                    const shape = pick(r, SHAPES.filter((s) => s.rejects || /twice|returns a rejected/.test(s.name)));
                    const later: (() => void)[] = [];
                    const probe = newThenProbe();
                    watch.take();
                    const reports: string[] = [];
                    let first = true;
                    const hostileCall = (): unknown => {
                        if (!first) return undefined;
                        first = false;
                        if (how === 'throw') throw hostile.x;
                        return shape.make(later, probe);
                    };
                    const frames: { type: string; code?: string; msg?: string; fatal?: boolean }[] = [];
                    const framesB: { type: string }[] = [];
                    const hub = hubOf({
                        storage: new MemoryStorage(),
                        onError: (_u, m) => void reports.push(m),
                        create: () => (where === 'create' && first ? (hostileCall() as never) : book(1, 4, 4)),
                        authenticate: (token) => (where === 'authenticate' && first ? (hostileCall() as never) : token === undefined ? null : { user: token, role: 'writer' }),
                    });
                    const a = hub.accept({ send: (raw) => void frames.push(JSON.parse(raw)), close: () => {} });
                    // the hello waits for what authenticate or create hands over, which may call back later
                    const answered = a.message(helloFrame('ka', { token: 'ua' }));
                    await turns(2);
                    for (let i = 0; i < 3 && later.length; i++) {
                        for (const f of later.splice(0)) f();
                        await turns(2);
                    }
                    await answered;
                    const b = hub.accept({ send: (raw) => void framesB.push(JSON.parse(raw)), close: () => {} });
                    await b.message(helloFrame('kb', { token: 'ub' }));
                    await turns(2);
                    await hub.idle();
                    await hub.close();
                    await turns(1);
                    const left = watch.take();
                    const what = how === 'throw' ? `${where} threw ${hostile.name}` : `${where} returned a ${shape.name}`;
                    const err = frames.find((f) => f.type === 'error');
                    const words = where === 'authenticate' ? 'authentication is unavailable' : 'the document could not be loaded';
                    holds(left.length === 0, 'REQ-S123,REQ-P51', () => `${what}: rejections nobody handled: ${show(left)}`);
                    holds(framesB.some((f) => f.type === 'welcome'), 'REQ-S123', () => `${what}: the next hello got ${show(framesB.map((f) => f.type))}`);
                    if (how === 'throw') {
                        holds(err !== undefined && err.code === 'INTERNAL' && err.msg === words && err.fatal === false, 'REQ-S123,REQ-S56', () => `${what}: the hello was answered ${show(frames)}`);
                        if (where === 'authenticate') {
                            const want = `${words}: ${specReason(hostile.x)}`;
                            holds(reports.includes(want), 'REQ-S104,REQ-S123', () => `${what}: the operator was told ${show(reports)}, not ${show(want)}`);
                        }
                    }
                })
            );
        } finally {
            watch.off();
        }
    });

    it('HV6, REQ-P46 / REQ-S104: reasonOf names any value as the spec says; the room and the hub tell nothing else', async () => {
        check(SEED + 5, 400, fc.property(fc.gen(), (g) => {
            const h = hostileValue(rngOf(g));
            const got = total('REQ-P46', `reasonOf(${h.name})`, () => reasonOf(h.x));
            holds(got === specReason(h.x), 'REQ-P46', () => `reasonOf(${h.name}) gave ${show(got)}, the spec's naming ${show(specReason(h.x))}`);
        }));
        const watch = new Unhandled().on();
        try {
            await checkAsync(
                SEED + 6,
                250,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const h = hostileValue(r);
                    const site = pick(r, ['append', 'snapshot', 'roomClientId', 'hubClientId'] as const);
                    watch.take();
                    const events: string[] = [];
                    let want = '';
                    if (site === 'hubClientId') {
                        const reports: string[] = [];
                        const hub = hubOf({
                            storage: new MemoryStorage(),
                            create: () => book(1, 4, 4),
                            onError: (_u, m) => void reports.push(m),
                            room: {
                                clientId: () => {
                                    throw h.x;
                                },
                            },
                        });
                        const a = hub.accept({ send: () => {}, close: () => {} });
                        await a.message(helloFrame('ka', { token: 'ua' }));
                        await hub.idle();
                        await hub.close();
                        events.push(...reports);
                        want = `clientId failed: ${specReason(h.x)}`;
                    } else {
                        class Faulty extends MemoryStorage {
                            override append(...args: Parameters<MemoryStorage['append']>): ReturnType<MemoryStorage['append']> {
                                if (site === 'append') return Promise.reject(h.x) as never;
                                return super.append(...args);
                            }
                            override saveSnapshot(...args: Parameters<MemoryStorage['saveSnapshot']>): ReturnType<MemoryStorage['saveSnapshot']> {
                                if (site === 'snapshot') return Promise.reject(h.x) as never;
                                return super.saveSnapshot(...args);
                            }
                        }
                        const room = await Room.create('doc', new Faulty(), book(1, 4, 4), {
                            clientId: site === 'roomClientId' ? () => { throw h.x; } : (k) => k,
                            limits: { SNAPSHOT_EVERY: 1 },
                            onEvent: (e) => void events.push('msg' in e ? e.msg : e.type),
                        });
                        const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                        await room.join(a.conn, hello('ka', { conn: 1 }), a.identity);
                        if (site !== 'roomClientId') await room.receive(a.conn, submit(1, room.head, [setCell(0, 0, { c: v('a') })]));
                        await room.idle();
                        await turns(1);
                        await room.close();
                        want = site === 'append' ? `append failed: ${specReason(h.x)}` : site === 'snapshot' ? `snapshot failed: ${specReason(h.x)}` : `clientId failed: ${specReason(h.x)}`;
                    }
                    await turns(1);
                    const left = watch.take();
                    holds(events.includes(want), 'REQ-S104,REQ-P46', () => `${h.name} at ${site}: told ${show(events)}, not ${show(want)}`);
                    holds(left.length === 0, 'REQ-P51', () => `${h.name} at ${site}: rejections nobody handled: ${show(left)}`);
                })
            );
        } finally {
            watch.off();
        }
    });

    it('HV7, REQ-P39 / REQ-P54 / REQ-C53: familiesOf of any list is the spec\'s answer, each element read once; the session keeps its copy', () => {
        const isId = (x: unknown): boolean => typeof x === 'string' && x.length >= 1 && x.length <= LIMITS.MAX_ID_LENGTH;
        check(SEED + 7, 1000, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const kind = r.int(0, 6);
            const n = r.int(0, 1) ? r.int(0, LIMITS.MAX_FAMILIES + 2) : r.int(0, 4);
            const items: unknown[] = Array.from({ length: n }, () => (r.int(0, 9) === 0 ? pick(r, ['', 42, null, 'x'.repeat(LIMITS.MAX_ID_LENGTH + 1)]) : `f${r.int(0, 9)}`));
            if (r.int(0, 4) === 0 && n > 0) delete items[r.int(0, n - 1)];
            let lengthReads = 0;
            const reads = new Map<string, number>();
            let want: string[] | null;
            let x: unknown;
            if (kind === 0) {
                const p = Proxy.revocable(items, {});
                p.revoke();
                x = p.proxy;
                want = null;
            } else if (kind === 1) {
                const len: unknown = pick(r, [n, n, '2', Number.NaN, { valueOf: () => n }, n + 0.5]);
                x = new Proxy(items, {
                    get(t, k, rec) {
                        if (k === 'length') {
                            lengthReads++;
                            return len;
                        }
                        if (typeof k === 'string' && /^\d+$/.test(k)) reads.set(k, (reads.get(k) ?? 0) + 1);
                        return Reflect.get(t, k, rec) as unknown;
                    },
                });
                want = typeof len === 'number' && Number.isInteger(len) && len <= LIMITS.MAX_FAMILIES ? items.slice(0, len) as string[] : null;
                if (want && !(want.length === len && Array.from({ length: want.length }, (_, i) => want![i]).every(isId))) want = null;
            } else if (kind === 2) {
                // elements that are getters: each read once
                const arr: unknown[] = [];
                for (let i = 0; i < n; i++) Object.defineProperty(arr, i, { get: () => (reads.set(String(i), (reads.get(String(i)) ?? 0) + 1), items[i]), enumerable: true, configurable: true });
                x = arr;
                want = n <= LIMITS.MAX_FAMILIES && Array.from({ length: n }, (_, i) => items[i]).every(isId) ? (items.slice() as string[]) : null;
            } else if (kind === 3) {
                x = pick(r, [42, 'f1', { length: 1, 0: 'f1' }, null, undefined]);
                want = null;
            } else {
                x = items;
                want = n <= LIMITS.MAX_FAMILIES && Array.from({ length: n }, (_, i) => items[i]).every(isId) ? (items.slice() as string[]) : null;
            }
            const got = total('REQ-P39,REQ-P54', 'familiesOf', () => familiesOf(x));
            holds(show(got) === show(want), 'REQ-P39', () => `familiesOf(kind ${kind}, ${show(items)}) gave ${show(got)}, the spec ${show(want)}`);
            holds(lengthReads <= 1 && [...reads.values()].every((k) => k <= 1), 'REQ-P54', () => `familiesOf(kind ${kind}) read the length ${lengthReads} times, elements ${show([...reads])}`);
        }));
        check(SEED + 8, 100, fc.property(fc.array(fc.constantFrom('a', 'b', 'c'), { minLength: 0, maxLength: 4 }), fc.array(fc.constantFrom('x', 'y'), { minLength: 1, maxLength: 3 }), (given, changed) => {
            const families: string[] = [...given];
            const peer = new Peer({ options: { families } });
            try {
                families.splice(0, families.length, ...changed);
                peer.session.start();
                peer.open();
                const sent = peer.hello()?.families;
                holds(show(sent) === show(given), 'REQ-C53', () => `the families ${show(given)}, changed afterwards to ${show(changed)}: the hello carries ${show(sent)}`);
            } finally {
                peer.end();
            }
        }));
    });

    it('HV8, REQ-P67 / REQ-P50: what a toJSON throws comes out as it was thrown, but the engine\'s own length failure', () => {
        const ENGINE = 'Invalid string length';
        check(SEED + 9, 600, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const k = r.int(0, 10);
            let trapCalls = 0;
            const words = r.int(0, 1) ? ENGINE : r.int(0, 1) ? `${ENGINE}: 12` : 'Maximum call stack size exceeded';
            const engineWords = words.startsWith(ENGINE);
            const revoked = Proxy.revocable({}, {});
            revoked.revoke();
            const cases: [string, () => unknown, boolean][] = [
                ['a RangeError', () => new RangeError(words), engineWords],
                ['an Error', () => new Error(words), false],
                ['a subclass of RangeError', () => new (class Sub extends RangeError {})(words), false],
                ['an accessor message on RangeError.prototype', () => Object.create(RangeError.prototype, { message: { get: () => words } }), false],
                ['an inherited message', () => Object.create(Object.create(RangeError.prototype, { message: { value: words } })), false],
                ['a revoked proxy', () => revoked.proxy, false],
                [
                    'a proxy answering as a RangeError',
                    () =>
                        new Proxy(
                            {},
                            {
                                getPrototypeOf: () => {
                                    trapCalls++;
                                    return RangeError.prototype;
                                },
                                getOwnPropertyDescriptor: (_t, key) => (key === 'message' ? { value: words, writable: true, enumerable: false, configurable: true } : undefined),
                            }
                        ),
                    engineWords,
                ],
                ['the words as a string', () => words, false],
                ['null', () => null, false],
                ['a RangeError made in a toJSON of a member', () => new RangeError(words), engineWords],
                ['a frozen RangeError', () => Object.freeze(new RangeError(words)), engineWords],
            ];
            const [name, make, tooLong] = cases[k]!;
            const x = make();
            const thrower = {
                toJSON: () => {
                    throw x;
                },
            };
            const where = r.int(0, 2);
            const value = where === 0 ? thrower : where === 1 ? { a: thrower } : [1, thrower];
            let got: unknown;
            let threw: { e: unknown } | null = null;
            try {
                // a budget the values before the throw stay within (the throw comes before anything more is counted)
                got = writtenWithin(value, r.int(16, 4096));
            } catch (e) {
                threw = { e };
            }
            const about = `${name} with the message ${show(words)}`;
            if (tooLong) holds(threw === null && got === TOO_LONG, 'REQ-P67', () => `${about}: writtenWithin ${threw ? `threw ${String(threw.e)}` : `gave ${String(got)}`}, not TOO_LONG`);
            else holds(threw !== null && threw.e === x, 'REQ-P67,REQ-P50', () => `${about}: writtenWithin ${threw ? `threw ${(() => { try { return String(threw.e); } catch { return 'an unprintable value'; } })()}` : `gave ${String(got)}`}, not the value thrown`);
            if (name === 'a proxy answering as a RangeError') holds(trapCalls === (engineWords ? 1 : 0), 'REQ-P67,REQ-P50', () => `${about}: its prototype trap ran ${trapCalls} times`);
        }));
    });
});
