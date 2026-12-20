/**
 * Family option-validation (R15P-A6, R18P-A4, R20P-QA1, R20P-QA2, R21P-QA1, R21P-QA2, R22P-QA3, R23P-B2, R5SA-6, R6S-4.2,
 * R6D-1): what the hub, the transport and a room are given is checked when they are made, read once, and used as given.
 *
 * - O1, REQ-S55 / REQ-S128 / REQ-S142 / REQ-S178 / REQ-S76 / REQ-S86: `new Hub(opts)` with at most one option that is not
 *   of its kind (a function option that is no function, `null` and `false` included; `room` or `room.limits` that is no
 *   plain object: `null`, a string, an array, a function, a revoked Proxy, one whose getter or trap throws; a limit that
 *   is no limit's name, a symbol key, a limit out of its range, `APPEND_WAITER_MS` below its least, `MAX_FRAME_CHARS`
 *   other than `maxFrameChars`; families no welcome can carry; a numeric option out of its range, up to 2^53 and past
 *   the longest string) throws exactly then, a TypeError or RangeError whose words are the shared ones naming it. Made,
 *   every room is given what was given: the clock (`room.now`, else the hub's, `undefined` counting as not given), the
 *   limits (non-enumerable and getter members as plain ones, `undefined` as the default), the families, `clientId`
 *   and `onEvent`; each own member read once (inherited and symbol-keyed members of `room` never).
 * - O2, REQ-S55 / R5SA-6: `serveWebSocket(hub, opts)` with a numeric option (`port`, `maxPayload`, `idleTimeoutMs`,
 *   `maxBufferedBytes`) out of its range (0, NaN, fractions, 2^31, 2^53, strings…) throws the RangeError naming it before
 *   anything is put on the server; in range, the transport is made (on a server of the test's own that never listens).
 * - O3, REQ-S76 / REQ-S86: `Room.create` and `Room.open` with families no welcome can carry throw the RangeError naming
 *   them; with families that can, every welcome carries them.
 *
 * Generated: option objects with every option absent, given as undefined, valid or invalid, as plain, non-enumerable or
 * getter members, on objects with inherited and symbol-keyed members; numbers at and past each bound.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { createServer } from 'node:http';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { LIMITS, limitsWith } from '@univer-collab/protocol';
import { book } from '../../../ot/test/helpers';
import { Hub, MemoryStorage, Room, serveWebSocket } from '../../src/index';
import { coverage } from './coverage';
import { inside } from './ledger-world';
import { connOf, hello } from './room-world';

const SEED = propsSeed(20270211);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const LONGEST = 0x1fffffe8;
const WAITER_LEAST = 60_000;

const revoked = (fn = false): unknown => {
    const p = Proxy.revocable(fn ? () => 1 : {}, {});
    p.revoke();
    return p.proxy;
};
const throwingTrap = (): unknown =>
    new Proxy(
        {},
        {
            ownKeys: () => {
                throw new Error('no keys');
            },
        }
    );
const throwingGetter = (): unknown =>
    Object.defineProperty({}, 'x', {
        enumerable: true,
        get: () => {
            throw new Error('no x');
        },
    });

/** values that are no function (a revoked Proxy of an object too) */
const NOT_FUNCTIONS: readonly (() => unknown)[] = [() => null, () => false, () => true, () => 0, () => 1, () => '', () => 'f', () => ({}), () => [], () => [() => 1], () => Symbol('f'), () => 10n, () => revoked()];
/** values that are no plain object (`room`, `room.limits`) */
const NOT_OBJECTS: readonly (() => unknown)[] = [() => null, () => 'abc', () => '', () => 5, () => true, () => [], () => [5], () => () => 1, () => Symbol('o'), () => 10n, () => revoked(), () => revoked(true), throwingTrap, throwingGetter];
/** numbers at and past every bound, and values that are no number */
const numberPool = (lo: number, hi: number): readonly unknown[] => [lo - 1, lo, lo + 1, lo + 0.5, hi - 1, hi, hi + 1, hi - 0.5, -0, Number.NaN, Infinity, -Infinity, 2 ** 31 - 1, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, 1e300, LONGEST, LONGEST + 1, 2 ** 29, 2 ** 29 + 1, '1', '', null, true, {}, [], [1], 10n];
const whole = (v: unknown, lo: number, hi: number): boolean => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

interface NumberRule {
    readonly lo: number;
    readonly hi: number;
    readonly ok: (v: unknown) => boolean;
    readonly what: string;
}
/** 06 §2.1: the hub's numeric options */
const HUB_NUMBERS: Record<string, NumberRule> = {
    maxFrameChars: { lo: 1, hi: LONGEST, ok: (v) => whole(v, 1, LONGEST), what: `a whole number from 1 to ${LONGEST}` },
    maxPendingFrames: { lo: 1, hi: MAX_SAFE, ok: (v) => whole(v, 1, MAX_SAFE), what: 'a whole number, 1 or more' },
    maxPendingChars: { lo: 1, hi: MAX_SAFE, ok: (v) => whole(v, 1, MAX_SAFE) || v === Infinity, what: 'a whole number, 1 or more, or Infinity' },
};
/** 06 §7: the transport's numeric options */
const WS_NUMBERS: Record<string, NumberRule> = {
    port: { lo: 0, hi: 65_535, ok: (v) => whole(v, 0, 65_535), what: 'a whole number from 0 to 65535' },
    maxPayload: { lo: 1, hi: 2 ** 31 - 1, ok: (v) => whole(v, 1, 2 ** 31 - 1), what: 'a whole number from 1 to 2^31 - 1' },
    idleTimeoutMs: { lo: 1, hi: 2 ** 31 - 1, ok: (v) => whole(v, 1, 2 ** 31 - 1), what: 'a whole number from 1 to 2^31 - 1' },
    maxBufferedBytes: { lo: 0, hi: MAX_SAFE, ok: (v) => whole(v, 0, MAX_SAFE), what: 'a whole number from 0 to 2^53 - 1' },
};
const LIMIT_NAMES = Object.keys(LIMITS);
const limitOk = (name: string, v: unknown): boolean => v === undefined || (name === 'APPEND_WAITER_MS' ? whole(v, WAITER_LEAST, MAX_SAFE) : v === Infinity || whole(v, 0, MAX_SAFE));
const limitPool = (name: string): readonly unknown[] => (name === 'APPEND_WAITER_MS' ? [...numberPool(WAITER_LEAST, MAX_SAFE), undefined, 120_000, 0, 5] : [...numberPool(0, MAX_SAFE), undefined, 7, 1000]);

/** families a welcome can carry (REQ-S76), and ones it cannot */
const FAMILIES_OK: readonly (() => unknown)[] = [() => undefined, () => [], () => ['f'], () => ['sheets', 'docs'], () => Array.from({ length: 64 }, (_, i) => `f${i}`), () => ['x'.repeat(128)]];
const FAMILIES_BAD: readonly (() => unknown)[] = [() => null, () => 'f', () => 5, () => ({}), () => [''], () => ['f', 5], () => ['x'.repeat(129)], () => Array.from({ length: 65 }, (_, i) => `f${i}`), () => [, 'f'], () => [null], () => revoked()];

type Fault = { kind: 'TypeError' | 'RangeError'; starts: string; site: string } | null;

/** Puts a member on `target` as a plain member, a non-enumerable one, or a getter of either kind, counting a getter's reads. */
function put(r: Rng, target: object, key: string | symbol, value: unknown, reads: Map<string, number>, name: string, getters = true): void {
    const mode = r.int(0, 9);
    // only a getter can count its reads
    reads.delete(name);
    if (!getters || mode < 4) Object.defineProperty(target, key, { value, enumerable: mode !== 3 || !getters, writable: true, configurable: true });
    else if (mode < 6) Object.defineProperty(target, key, { value, enumerable: false, writable: true, configurable: true });
    else {
        reads.set(name, 0);
        Object.defineProperty(target, key, {
            enumerable: mode < 8,
            configurable: true,
            get: () => {
                reads.set(name, (reads.get(name) ?? 0) + 1);
                return value;
            },
        });
    }
}

interface Built {
    opts: Record<string, unknown>;
    fault: Fault;
    reads: Map<string, number>;
    /** what the rooms must be given when the hub is made */
    want: { maxFrameChars: number; roomNow: unknown; clientId: unknown; onEvent: unknown; families: unknown; limits: Record<string, unknown> };
    /** members that must never be read (inherited, symbol-keyed) */
    never: string[];
}

const FUNCTION_SITES = ['authenticate', 'create', 'onError', 'now'] as const;
const ROOM_FUNCTIONS = ['clientId', 'now', 'onEvent'] as const;
const SITES = [...FUNCTION_SITES, 'anonymousWriters', 'maxFrameChars', 'maxPendingFrames', 'maxPendingChars', 'room', 'room.limits', 'room.limits.symbol', 'room.limits.name', 'room.limits.value', 'room.limits.APPEND_WAITER_MS', 'room.limits.MAX_FRAME_CHARS', 'room.clientId', 'room.now', 'room.onEvent', 'room.families'] as const;

function build(r: Rng, clock: () => number): Built {
    const site = r.int(0, 9) < 3 ? null : pick(r, SITES);
    const reads = new Map<string, number>();
    const never: string[] = [];
    let fault: Fault = null;
    const opts: Record<string, unknown> = {};
    put(r, opts, 'storage', new MemoryStorage(), reads, 'storage');
    const fns: Record<string, () => unknown> = { authenticate: () => ({ user: 'u', role: 'writer' }), create: () => null, onError: () => undefined, now: clock };
    for (const name of FUNCTION_SITES) {
        if (site === name) {
            put(r, opts, name, pick(r, NOT_FUNCTIONS)(), reads, name);
            fault = { kind: 'TypeError', starts: `Hub: ${name} must be a function or left out, got `, site };
        } else if (r.int(0, 2) > 0) put(r, opts, name, r.int(0, 4) === 0 ? undefined : fns[name], reads, name);
    }
    if (site === 'anonymousWriters') {
        put(r, opts, 'anonymousWriters', pick(r, [null, 0, 1, 'true', 'false', '', {}, []] as unknown[]), reads, 'anonymousWriters');
        fault = { kind: 'TypeError', starts: 'Hub: anonymousWriters must be true, false or left out, got ', site };
    } else if (r.int(0, 2) === 0) put(r, opts, 'anonymousWriters', pick(r, [true, false, undefined]), reads, 'anonymousWriters');
    let maxFrameChars: number = LIMITS.MAX_FRAME_CHARS;
    for (const [name, rule] of Object.entries(HUB_NUMBERS)) {
        const pool = numberPool(rule.lo, rule.hi);
        if (site === name) {
            const bad = pool.filter((v) => !rule.ok(v));
            put(r, opts, name, pick(r, bad), reads, name);
            fault = { kind: 'RangeError', starts: `Hub: ${name} must be ${rule.what}`, site };
        } else if (r.int(0, 2) === 0) {
            // a frame limit of the test's size, or one at its bounds
            const good = name === 'maxFrameChars' ? [1, 100, 70_000, LONGEST - 1, LONGEST, undefined] : pool.filter((v) => rule.ok(v)).concat([undefined]);
            const v = pick(r, good);
            put(r, opts, name, v, reads, name);
            if (name === 'maxFrameChars' && v !== undefined) maxFrameChars = v as number;
        }
    }
    const want: Built['want'] = { maxFrameChars, roomNow: undefined, clientId: undefined, onEvent: undefined, families: [], limits: { ...LIMITS, MAX_FRAME_CHARS: maxFrameChars } };
    if (site === 'room') {
        put(r, opts, 'room', pick(r, NOT_OBJECTS)(), reads, 'room');
        return { opts, fault: { kind: 'TypeError', starts: 'Hub: room must be an object or left out, got ', site }, reads, want, never };
    }
    if (site === null && r.int(0, 4) === 0) {
        if (r.int(0, 1) === 0) put(r, opts, 'room', undefined, reads, 'room');
        return { opts, fault, reads, want, never };
    }
    // `room`: own members of every kind; inherited ones and a symbol-keyed one that are never read
    const proto: object = {};
    if (r.int(0, 2) === 0) {
        for (const k of ['limits', 'clientId', 'now', 'families']) {
            const name = `inherited room.${k}`;
            never.push(name);
            reads.set(name, 0);
            Object.defineProperty(proto, k, {
                enumerable: true,
                get: () => {
                    reads.set(name, (reads.get(name) ?? 0) + 1);
                    return 'not an option';
                },
            });
        }
    }
    const room: Record<string, unknown> = Object.create(proto) as Record<string, unknown>;
    if (r.int(0, 3) === 0) {
        never.push('room[symbol]');
        reads.set('room[symbol]', 0);
        Object.defineProperty(room, Symbol('now'), {
            enumerable: r.int(0, 1) === 0,
            get: () => {
                reads.set('room[symbol]', (reads.get('room[symbol]') ?? 0) + 1);
                return 'not an option';
            },
        });
    }
    put(r, opts, 'room', room, reads, 'room');
    const roomFns: Record<string, unknown> = { clientId: (k: string) => `c-${k}`, now: () => 5, onEvent: () => undefined };
    for (const name of ROOM_FUNCTIONS) {
        if (site === `room.${name}`) {
            put(r, room, name, pick(r, NOT_FUNCTIONS)(), reads, `room.${name}`);
            fault = { kind: 'TypeError', starts: `Hub: room.${name} must be a function or left out, got `, site };
        } else if (r.int(0, 2) > 0) {
            const v = r.int(0, 3) === 0 ? undefined : roomFns[name];
            put(r, room, name, v, reads, `room.${name}`);
            if (name === 'now') want.roomNow = v;
            else want[name] = v;
        }
    }
    if (site === 'room.families') {
        put(r, room, 'families', pick(r, FAMILIES_BAD)(), reads, 'room.families');
        fault = { kind: 'RangeError', starts: 'Hub: room.families must be an array of at most 64 names', site };
    } else if (r.int(0, 1) === 0) {
        const f = pick(r, FAMILIES_OK)();
        put(r, room, 'families', f, reads, 'room.families');
        want.families = f ?? [];
    }
    if (site === 'room.limits') {
        put(r, room, 'limits', pick(r, NOT_OBJECTS)(), reads, 'room.limits');
        return { opts, fault: { kind: 'TypeError', starts: 'Hub: room.limits must be an object or left out, got ', site }, reads, want, never };
    }
    const limitSites = ['room.limits.symbol', 'room.limits.name', 'room.limits.value', 'room.limits.APPEND_WAITER_MS', 'room.limits.MAX_FRAME_CHARS'];
    if (!limitSites.includes(site as string) && r.int(0, 3) === 0) return { opts, fault, reads, want, never };
    const limitsProto: object = {};
    if (r.int(0, 3) === 0) {
        never.push('inherited limit');
        reads.set('inherited limit', 0);
        Object.defineProperty(limitsProto, 'MAX_BEHIND', {
            enumerable: true,
            get: () => {
                reads.set('inherited limit', (reads.get('inherited limit') ?? 0) + 1);
                return -1;
            },
        });
    }
    const limits = Object.create(limitsProto) as Record<string, unknown>;
    put(r, room, 'limits', limits, reads, 'room.limits');
    const names = new Set<string>();
    for (let i = r.int(0, 5); i > 0; i--) names.add(pick(r, LIMIT_NAMES.filter((n) => n !== 'MAX_FRAME_CHARS')));
    for (const name of names) {
        const v = pick(r, limitPool(name).filter((x) => limitOk(name, x)));
        put(r, limits, name, v, reads, `room.limits.${name}`);
        if (v !== undefined) want.limits[name] = v;
    }
    if (r.int(0, 3) === 0 && site !== 'room.limits.MAX_FRAME_CHARS') put(r, limits, 'MAX_FRAME_CHARS', r.int(0, 1) === 0 ? undefined : maxFrameChars, reads, 'room.limits.MAX_FRAME_CHARS');
    if (site === 'room.limits.symbol') {
        put(r, limits, Symbol('MAX_BEHIND'), 5, reads, 'room.limits[symbol]', false);
        fault = { kind: 'RangeError', starts: 'Hub: room.limits must name only limits of the protocol\'s LIMITS, got a symbol', site };
    } else if (site === 'room.limits.name') {
        const name = pick(r, ['MAX_BEHlND', 'max_behind', 'RECONNECT_MOST_MS', 'MAX_TOKEN_CHARS', '', '__proto__', 'toString', 'constructor', 'APPEND_WAITER_LEAST_MS']);
        put(r, limits, name, 5, reads, `room.limits.${name}`);
        fault = { kind: 'RangeError', starts: 'Hub: room.limits must name only limits of the protocol\'s LIMITS, got ', site };
    } else if (site === 'room.limits.value') {
        const name = pick(r, LIMIT_NAMES.filter((n) => n !== 'APPEND_WAITER_MS' && !names.has(n)));
        put(r, limits, name, pick(r, limitPool(name).filter((x) => !limitOk(name, x))), reads, `room.limits.${name}`);
        fault = { kind: 'RangeError', starts: `Hub: room.limits.${name} must be a whole number, 0 or more, or Infinity, got `, site };
    } else if (site === 'room.limits.APPEND_WAITER_MS') {
        if (names.has('APPEND_WAITER_MS')) delete limits.APPEND_WAITER_MS;
        put(r, limits, 'APPEND_WAITER_MS', pick(r, limitPool('APPEND_WAITER_MS').filter((x) => !limitOk('APPEND_WAITER_MS', x))), reads, 'room.limits.APPEND_WAITER_MS');
        fault = { kind: 'RangeError', starts: `Hub: room.limits.APPEND_WAITER_MS must be a whole number, ${WAITER_LEAST} or more, got `, site };
    } else if (site === 'room.limits.MAX_FRAME_CHARS') {
        put(r, limits, 'MAX_FRAME_CHARS', pick(r, [maxFrameChars + 1, maxFrameChars - 1, 0, Infinity, 2 ** 40]), reads, 'room.limits.MAX_FRAME_CHARS');
        fault = { kind: 'RangeError', starts: 'Hub: room.limits.MAX_FRAME_CHARS must be left out or equal maxFrameChars', site };
    }
    return { opts, fault, reads, want, never };
}

interface RoomOpts {
    now?: () => number;
    clientId?: unknown;
    onEvent?: unknown;
    families?: unknown;
    limits: Record<string, unknown>;
}

const errorText = (e: unknown): string => (e instanceof Error ? `${e.constructor.name}: ${e.message}` : `a throw of ${show(e, 80)}`);

describe('option-validation: options are checked when made, read once, and used as given', () => {
    it('O1, REQ-S55 / REQ-S128 / REQ-S142 / REQ-S178 / REQ-S86: new Hub throws for the one option not of its kind, in its words; else the rooms get what was given', () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        check(
            SEED,
            1500,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const t = 1000 + r.int(0, 100);
                const b = build(r, () => t);
                let hub: Hub | null = null;
                let thrown: unknown = null;
                try {
                    hub = new Hub(b.opts as never);
                } catch (e) {
                    thrown = e;
                }
                count(b.fault ? `fault ${b.fault.site}` : 'valid');
                const said = thrown === null ? 'made the hub' : errorText(thrown);
                for (const n of b.never) holds((b.reads.get(n) ?? 0) === 0, 'REQ-S55 / R23P-B2', () => `${n} was read (${b.reads.get(n)} times); ${said}`);
                for (const [n, k] of b.reads) holds(k <= 1, 'REQ-S128', () => `${n} was read ${k} times; ${said}`);
                if (b.fault) {
                    const f = b.fault;
                    holds(thrown !== null, 'REQ-S55', () => `${f.site} was not of its kind and new Hub made the hub`);
                    holds(thrown instanceof Error && thrown.constructor.name === f.kind && thrown.message.startsWith(f.starts), 'REQ-S55 / REQ-S178', () => `${f.site} was not of its kind: want ${f.kind} "${f.starts}…", got ${said}`);
                    return;
                }
                holds(hub !== null, 'REQ-S55', () => `every option was of its kind and new Hub threw ${said}`);
                for (const [n, k] of b.reads) if (!b.never.includes(n)) holds(k === 1, 'REQ-S128 / R23P-B2', () => `${n} was given and read ${k} times`);
                const ro = (inside(hub) as unknown as { roomOptions(u: string): RoomOpts }).roomOptions('doc');
                holds(hub.maxFrameChars === b.want.maxFrameChars, 'REQ-S55', () => `maxFrameChars ${hub!.maxFrameChars}, given ${b.want.maxFrameChars}`);
                const clock = b.want.roomNow ?? inside(hub).now;
                holds(ro.now === clock, 'REQ-S142 / R15P-A6', () => `the rooms' clock is ${ro.now === undefined ? 'undefined' : ro.now === inside(hub!).now ? "the hub's" : 'another'}; room.now was ${b.want.roomNow === undefined ? 'not given (or given as undefined)' : 'given'}`);
                holds(ro.clientId === b.want.clientId && ro.onEvent === b.want.onEvent, 'REQ-S55 / R23P-B2', () => `the rooms' clientId or onEvent is not the one given (given: ${b.want.clientId === undefined ? 'none' : 'one'}, ${b.want.onEvent === undefined ? 'none' : 'one'})`);
                holds(JSON.stringify(ro.families) === JSON.stringify(b.want.families), 'REQ-S76 / REQ-S86', () => `the rooms' families ${show(ro.families)}, given ${show(b.want.families)}`);
                // the rooms fill in the defaults themselves (`limitsWith`): what they run by is compared
                const used = limitsWith(LIMITS, ro.limits as never) as unknown as Record<string, unknown>;
                holds(show(used) === show(b.want.limits), 'REQ-S55 / R22P-QA3', () => `the rooms run by the limits ${show(used)} (given them ${show(ro.limits)}); the deployment gave ${show(b.want.limits)}`);
            })
        );
        console.log(show(tally));
        coverage(SITES.every((s) => (tally[`fault ${s}`] ?? 0) >= 20) && (tally.valid ?? 0) > 200, 'generator', () => show(tally));
    });

    it('O2, REQ-S55 / R5SA-6: serveWebSocket throws the RangeError naming a numeric option out of its range, before anything is made', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        const hub = new Hub({ storage: new MemoryStorage() });
        await checkAsync(
            SEED + 1,
            600,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const opts: Record<string, unknown> = {};
                const names = Object.keys(WS_NUMBERS);
                const name = pick(r, names);
                const rule = WS_NUMBERS[name]!;
                const v = pick(r, numberPool(rule.lo, rule.hi));
                opts[name] = v;
                for (const other of names) if (other !== name && r.int(0, 2) === 0) opts[other] = pick(r, numberPool(WS_NUMBERS[other]!.lo, WS_NUMBERS[other]!.hi).filter((x) => WS_NUMBERS[other]!.ok(x)));
                const server = createServer();
                const before = server.listenerCount('upgrade') + server.listenerCount('request');
                opts.server = server;
                let made: Promise<{ close(): Promise<void> }> | null = null;
                let thrown: unknown = null;
                try {
                    made = serveWebSocket(hub, opts as never) as never;
                } catch (e) {
                    thrown = e;
                }
                const after = server.listenerCount('upgrade') + server.listenerCount('request');
                let handle: { close(): Promise<void> } | null = null;
                let rejected: unknown = null;
                if (made) {
                    try {
                        handle = await made;
                    } catch (e) {
                        rejected = e;
                    }
                    const h = handle as { close(): Promise<void> } | null;
                    if (h !== null) await h.close();
                }
                const ok = rule.ok(v);
                count(`${name} ${ok ? 'in range' : 'out of range'}`);
                if (ok) holds(handle !== null, 'REQ-S55', () => `${name} ${show(v)} is in range and serveWebSocket ${thrown ? `threw ${errorText(thrown)}` : `rejected ${errorText(rejected)}`}`);
                else {
                    holds(thrown instanceof RangeError && thrown.message.startsWith(`serveWebSocket: ${name} must be ${rule.what}`), 'REQ-S55 / R5SA-6', () => `${name} ${show(v)} is out of range and serveWebSocket ${thrown ? `threw ${errorText(thrown)}` : made ? (handle ? 'made the transport' : `rejected ${errorText(rejected)}`) : 'returned nothing'}`);
                    holds(after === before, 'REQ-S55', () => `${name} ${show(v)} was refused after something was put on the server`);
                }
            })
        );
        console.log(show(tally));
        coverage(Object.keys(WS_NUMBERS).every((n) => (tally[`${n} out of range`] ?? 0) > 20 && (tally[`${n} in range`] ?? 0) > 5), 'generator', () => show(tally));
    });

    it('O3, REQ-S76 / REQ-S86: a room is not made with families no welcome can carry, and every welcome carries those it was given', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const bad = r.int(0, 1) === 0;
                const families = pick(r, bad ? FAMILIES_BAD : FAMILIES_OK)();
                const storage = new MemoryStorage();
                const how = r.int(0, 1) === 0 ? 'create' : 'open';
                if (how === 'open') await (await Room.create('doc', storage, book(1, 2, 2))).close();
                let room: Room | null = null;
                let thrown: unknown = null;
                try {
                    room = how === 'create' ? await Room.create('doc', storage, book(1, 2, 2), { families: families as string[] }) : await Room.open('doc', storage, { families: families as string[] });
                } catch (e) {
                    thrown = e;
                }
                count(`${how} ${bad ? 'bad' : 'good'}`);
                if (bad) {
                    holds(thrown instanceof RangeError && thrown.message.startsWith('RoomOptions.families must be an array of at most 64 names'), 'REQ-S76 / REQ-S86', () => `Room.${how} with families ${show(families)}: ${thrown ? errorText(thrown) : 'made the room'}`);
                    const made = room as Room | null;
                    if (made !== null) await made.close();
                    return;
                }
                holds(room !== null, 'REQ-S76', () => `Room.${how} with families ${show(families)} threw ${errorText(thrown)}`);
                const c = connOf('c1', { user: 'u', role: 'writer' }, 'k1');
                // the client has every family the room was given (06 §3.1: else VERSION)
                await room.join(c.conn, hello('k1', { conn: 1, families: [...((families as string[] | undefined) ?? [])] }), c.identity, 'k1');
                const w = c.frames.find((f) => f.type === 'welcome') as { caps?: { families?: unknown } } | undefined;
                holds(w !== undefined && JSON.stringify(w.caps?.families) === JSON.stringify(families ?? []), 'REQ-S76', () => `the welcome carries ${show(w?.caps)}, the room was given ${show(families)}`);
                await room.close();
            })
        );
        console.log(show(tally));
        coverage(['create bad', 'open bad', 'create good', 'open good'].every((k) => (tally[k] ?? 0) > 20), 'generator', () => show(tally));
    });
});
