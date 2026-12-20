/**
 * Family hostile-host-value (R10P-B4, R10P-B5, R11P-A4, R12P-A5, R19P-A3, R20P-A2, R7P-B3, R8P-B5): what the deployment
 * hands the hub and the rooms (options, a clock, an identity, a storage's answers and what it stored) may be hostile: a
 * getter that throws or answers otherwise at each read, a revoked Proxy, a value whose `toString` throws, a function that
 * throws instead of answering. Each is read once, through a guard, and what it does stays a fault of its own.
 *
 * - V1, REQ-S57 / REQ-S124: a storage's refusal asks for a reload exactly when its reason has an own `reload` that reads
 *   `true`, read once; a reason whose `reload` cannot be read (a getter or trap that throws, a revoked Proxy) is a plain
 *   refusal: the room goes on (no INTERNAL), and the guard hears `failed(…, false)` or `snapshot('refused')`.
 * - V2, REQ-S124: a storage's `append` or `saveSnapshot` that throws at once does to the room, its sessions and the guard
 *   exactly what the same rejection does.
 * - V3, REQ-S128: the hub's options are read once, when it is made: changing the options object, `room` or `room.limits`
 *   afterwards (or a getter that answers otherwise later) reaches neither a hello nor a room.
 * - V4, REQ-S142 / REQ-S153: the hub's clock and a room's own clock may throw or give what is no finite number at any
 *   reading: nothing stops, nobody is refused, every changeset is acknowledged; the operator hears of the hub's clock
 *   the first time and once in every 1 024 faults, the room's `onEvent` of the room's the same way. A failure while a
 *   connection is let go (here a room whose flush fails) is told to the operator.
 * - V5, REQ-S55 / 05 REQ-P50 / REQ-P53: an option that is a hostile value (a revoked Proxy, an object without a
 *   prototype, one whose `toString` or `Symbol.toPrimitive` throws, a symbol) is refused with the hub's own TypeError or
 *   RangeError naming the option, and nothing of the value is called.
 * - V6, REQ-S82: the identity `authenticate` returns is read once (each of `user` and `role`), and the copy is what
 *   every frame names.
 * - V7, REQ-S94: what `load` hands over (the snapshot's fields, each entry's fields) is read once each; the welcome
 *   carries what was read.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { Entry, ServerMessage } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { flushAll, helloFrame, hubOf, submitFrame, wire, type Wire } from './hub-world';
import { inside } from './ledger-world';
import { connOf, drain, hello, RecordingGuard, submit, turns, type Ev } from './room-world';

const SEED = propsSeed(20270221);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

// ---- hostile reasons (V1, V2) -----------------------------------------------------------------------------------------
interface Reason {
    name: string;
    make: () => unknown;
    /** whether the reason asks for a reload (an own `reload` read as true) */
    mark: boolean;
}
const thrower = (): never => {
    throw new Error('hostile');
};
const REASONS: readonly Reason[] = [
    { name: 'plain error', make: () => new Error('refused'), mark: false },
    { name: 'own reload true', make: () => Object.assign(new Error('refused'), { reload: true }), mark: true },
    { name: 'own reload getter true, then false', make: () => {
        let n = 0;
        return Object.defineProperty(new Error('refused'), 'reload', { get: () => n++ === 0 });
    }, mark: true },
    { name: 'own reload getter that throws', make: () => Object.defineProperty(new Error('refused'), 'reload', { get: thrower }), mark: false },
    { name: 'inherited reload true', make: () => Object.create({ reload: true }) as object, mark: false },
    { name: 'reload "true"', make: () => ({ reload: 'true' }), mark: false },
    { name: 'reload 1', make: () => ({ reload: 1 }), mark: false },
    { name: 'revoked Proxy', make: () => {
        const p = Proxy.revocable({ reload: true }, {});
        p.revoke();
        return p.proxy;
    }, mark: false },
    { name: 'Proxy whose get throws', make: () => new Proxy({ reload: true }, { get: thrower }), mark: false },
    { name: 'Proxy whose descriptor trap throws', make: () => new Proxy({ reload: true }, { getOwnPropertyDescriptor: thrower }), mark: false },
    { name: 'Proxy whose has trap throws (an own member is read without it)', make: () => new Proxy({ reload: true }, { has: thrower }), mark: true },
    { name: 'a string', make: () => 'refused', mark: false },
    { name: 'null', make: () => null, mark: false },
];

type How = 'ok' | 'reject' | 'throw';
/** a storage whose `append` and `saveSnapshot` answer as `plan` says: stored, rejected or thrown at once, with a reason */
class HostileStorage extends MemoryStorage {
    plan: (op: 'append' | 'saveSnapshot') => { how: How; reason: Reason } = () => ({ how: 'ok', reason: REASONS[0]! });
    override append(unit: string, entry: Entry): Promise<void> {
        const p = this.plan('append');
        if (p.how === 'throw') throw p.reason.make();
        if (p.how === 'reject') return Promise.reject(p.reason.make());
        return super.append(unit, entry);
    }
    override saveSnapshot(unit: string, snapshot: StoredSnapshot): Promise<void> {
        const p = this.plan('saveSnapshot');
        if (p.how === 'throw') throw p.reason.make();
        if (p.how === 'reject') return Promise.reject(p.reason.make());
        return super.saveSnapshot(unit, snapshot);
    }
}

/** what a session sees of a frame, without the hashes a new history makes (each `Room.create` starts its own) */
const seen = (f: ServerMessage): string => {
    const x = f as unknown as Record<string, unknown>;
    switch (f.type) {
        case 'welcome':
            return `welcome rev ${String(x.rev)} seq ${String(x.seq)}`;
        case 'ack':
            return `ack ${String(x.seq)} rev ${String(x.rev)}`;
        case 'op':
            return `op rev ${String(x.rev)} ${String(x.client)} ${String(x.seq)}`;
        case 'reject':
            return `reject ${String(x.seq)} ${String(x.code)}`;
        case 'error':
            return `error ${String(x.code)} ${String(x.fatal)}`;
        default:
            return f.type;
    }
};
const guardSeen = (e: Ev): string => JSON.stringify(e);

interface RoomRun {
    frames: string[];
    trace: string[];
    dead: boolean;
    events: string[];
}

/** One room, two writers, `n` submits; the storage answers each append and snapshot as `answers` says, in order. */
async function roomRun(answers: readonly { how: How; reason: Reason }[], subs: readonly { who: 0 | 1; cell: number }[], snapEvery: number): Promise<RoomRun> {
    const storage = new HostileStorage();
    let i = 0;
    const trace: Ev[] = [];
    const events: string[] = [];
    const guard = new RecordingGuard(trace, () => 'go');
    const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, appendGuard: guard, limits: { SNAPSHOT_EVERY: snapEvery }, onEvent: (e) => void events.push(e.type === 'error' || e.type === 'failed' ? `${e.type}: ${e.msg}` : e.type) });
    storage.plan = () => answers[i++ % answers.length]!;
    const cs = [connOf('a', { user: 'ua', role: 'writer' }, 'ka'), connOf('b', { user: 'ub', role: 'writer' }, 'kb')];
    for (const c of cs) await room.join(c.conn, hello(c.key, { conn: 1 }), c.identity, c.key);
    const seq = [0, 0];
    for (const s of subs) {
        const c = cs[s.who]!;
        if (c.closed) continue;
        void room.receive(c.conn, submit(++seq[s.who]!, room.head, [setCell(s.cell, 0, { c: v(`x${s.cell}`) })]));
        await turns();
    }
    await drain();
    await room.idle();
    if (!room.dead) await room.flush();
    await drain();
    return { frames: cs.flatMap((c) => c.frames.map((f) => `${c.name}: ${seen(f)}`)), trace: trace.map(guardSeen), dead: room.dead, events };
}

// ---- clocks (V4) ------------------------------------------------------------------------------------------------------
type Reading = 'ok' | 'throw' | 'nan' | 'string' | 'promise';
const faultyClock = (pattern: readonly Reading[], count: { reads: number; faults: number }, base: () => number) => (): number => {
    const k = pattern[count.reads++ % pattern.length]!;
    if (k === 'ok') return base();
    count.faults++;
    if (k === 'throw') throw new Error('the clock is gone');
    if (k === 'nan') return Number.NaN;
    if (k === 'promise') return Promise.reject(new Error('an async clock')) as unknown as number;
    return 'noon' as unknown as number;
};
/** how often a fault is told: the first, then one in `every` */
const toldTimes = (faults: number, every: number): number => (faults === 0 ? 0 : Math.floor((faults - 1) / every) + 1);
const revOf = (w: Wire): number => Math.max(0, ...w.frames.map((f) => (typeof (f as { rev?: unknown }).rev === 'number' ? (f as { rev: number }).rev : 0)));

// ---- hostile option values (V5) ---------------------------------------------------------------------------------------
interface Odd {
    name: string;
    make: (calls: { n: number }) => unknown;
}
const ODD: readonly Odd[] = [
    { name: 'revoked Proxy', make: () => {
        const p = Proxy.revocable({}, {});
        p.revoke();
        return p.proxy;
    } },
    { name: 'revoked Proxy of an array', make: () => {
        const p = Proxy.revocable([], {});
        p.revoke();
        return p.proxy;
    } },
    { name: 'no prototype', make: () => Object.create(null) as object },
    { name: 'toString throws', make: (calls) => ({ toString: () => (calls.n++, thrower()), valueOf: () => (calls.n++, thrower()) }) },
    { name: 'toPrimitive throws', make: (calls) => ({ [Symbol.toPrimitive]: () => (calls.n++, thrower()) }) },
    { name: 'symbol', make: () => Symbol('odd') },
    { name: 'Proxy whose every trap throws', make: () => new Proxy({}, { get: thrower, has: thrower, ownKeys: thrower, getOwnPropertyDescriptor: thrower, getPrototypeOf: thrower }) },
    { name: 'bigint', make: () => 12n },
];
const FUNCTION_OPTIONS = ['authenticate', 'create', 'onError', 'now', 'room.clientId', 'room.now', 'room.onEvent'] as const;
const NUMBER_OPTIONS = ['maxFrameChars', 'maxPendingFrames', 'maxPendingChars', 'room.limits.MAX_BEHIND', 'room.limits.SNAPSHOT_EVERY', 'room.limits.APPEND_WAITER_MS'] as const;

// ---- a stored document handed over through getters (V7) ---------------------------------------------------------------
/** `x` with each own member a getter that answers `x`'s value the first time and `later(value)` after, counting reads */
function once<T extends object>(x: T, reads: Map<string, number>, prefix: string, later: (key: string, v: unknown) => unknown): T {
    const out = {} as T;
    for (const k of Object.keys(x)) {
        const name = `${prefix}.${k}`;
        reads.set(name, 0);
        Object.defineProperty(out, k, {
            enumerable: true,
            get: () => {
                const n = reads.get(name)!;
                reads.set(name, n + 1);
                return n === 0 ? (x as Record<string, unknown>)[k] : later(k, (x as Record<string, unknown>)[k]);
            },
        });
    }
    return out;
}

const errorText = (e: unknown): string => (e instanceof Error ? `${e.constructor.name}: ${e.message}` : `a throw of ${typeof e}`);

describe('hostile-host-value: what the deployment hands over is read once, through a guard', () => {
    it('V1, REQ-S57 / REQ-S124: a refusal asks for a reload exactly when its own reload reads true; one that cannot be read is a plain refusal', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED,
            600,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const reason = pick(r, REASONS);
                const op = pick(r, ['append', 'saveSnapshot'] as const);
                const how = pick(r, ['reject', 'throw'] as const);
                const answers = op === 'append' ? [{ how, reason }] : [{ how: 'ok' as How, reason }];
                const storage = new HostileStorage();
                const trace: Ev[] = [];
                const events: string[] = [];
                const guard = new RecordingGuard(trace, () => 'go');
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, appendGuard: guard, limits: { SNAPSHOT_EVERY: 1 }, onEvent: (e) => void events.push(e.type === 'error' || e.type === 'failed' ? `${e.type}: ${e.msg}` : e.type) });
                storage.plan = (o) => (o === op ? { how, reason } : answers[0]!);
                const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                await room.join(c.conn, hello('ka', { conn: 1 }), c.identity, 'ka');
                void room.receive(c.conn, submit(1, room.head, [setCell(1, 1, { c: v('x') })]));
                await drain();
                await room.idle();
                count(`${op} ${reason.name}`);
                const unexpected = events.filter((e) => e.includes('unexpected'));
                holds(unexpected.length === 0, 'REQ-S124', () => `${op} ${how}s ${reason.name}: the room stopped on an unexpected error: ${show(unexpected)}`);
                if (op === 'append') {
                    const failed = trace.find((e): e is Extract<Ev, { k: 'failed' }> => e.k === 'failed');
                    holds(failed !== undefined && failed.reload === reason.mark, 'REQ-S57 / REQ-S124', () => `append ${how}s ${reason.name}: the guard heard ${show(failed ?? 'no failure')}, the mark is ${reason.mark}`);
                } else {
                    const snap = trace.find((e): e is Extract<Ev, { k: 'snapshot' }> => e.k === 'snapshot');
                    // a snapshot no verdict asked for is told as it was (§3.11): refused, or refused with the mark
                    holds(snap !== undefined && snap.outcome === (reason.mark ? 'reload' : 'refused'), 'REQ-S57 / REQ-S124', () => `saveSnapshot ${how}s ${reason.name}: the guard heard ${show(snap ?? 'nothing')}, the mark is ${reason.mark}`);
                    if (!reason.mark) holds(!room.dead, 'REQ-S124', () => `saveSnapshot ${how}s ${reason.name} (no mark) and the room stopped: ${show(events)}`);
                }
            })
        );
        console.log(show(tally));
        coverage(REASONS.every((x) => (tally[`append ${x.name}`] ?? 0) > 3 && (tally[`saveSnapshot ${x.name}`] ?? 0) > 3), 'generator', () => show(tally));
    });

    it('V2, REQ-S124: a storage call that throws at once is the same failure as its rejection, for the room, its sessions and the guard', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 1,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const n = r.int(1, 8);
                const answers: { how: How; reason: Reason }[] = [];
                for (let i = 0; i < r.int(1, 6); i++) answers.push({ how: r.int(0, 2) === 0 ? 'ok' : 'reject', reason: pick(r, REASONS) });
                const subs = Array.from({ length: n }, () => ({ who: r.int(0, 1) as 0 | 1, cell: r.int(0, 7) }));
                const snapEvery = r.int(1, 4);
                const rejected = await roomRun(answers, subs, snapEvery);
                const thrown = await roomRun(
                    answers.map((a) => (a.how === 'reject' ? { how: 'throw' as How, reason: a.reason } : a)),
                    subs,
                    snapEvery
                );
                count(answers.some((a) => a.how === 'reject') ? 'with failures' : 'all stored');
                holds(show(thrown.frames) === show(rejected.frames), 'REQ-S124', () => `the sessions saw\n${show(thrown.frames)}\nwhen the storage threw, and\n${show(rejected.frames)}\nwhen it rejected`);
                holds(show(thrown.trace) === show(rejected.trace), 'REQ-S124', () => `the guard heard\n${show(thrown.trace)}\nwhen the storage threw, and\n${show(rejected.trace)}\nwhen it rejected`);
                holds(thrown.dead === rejected.dead, 'REQ-S124', () => `the room ${thrown.dead ? 'stopped' : 'went on'} when the storage threw, and ${rejected.dead ? 'stopped' : 'went on'} when it rejected: ${show(thrown.events)}`);
            })
        );
        console.log(show(tally));
        coverage((tally['with failures'] ?? 0) > 100, 'generator', () => show(tally));
    });

    it('V3, REQ-S128: the options, room and room.limits changed after the hub is made reach neither a hello nor a room', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 2,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const reads = new Map<string, number>();
                const getter = (name: string, first: unknown, later: unknown) => ({
                    enumerable: true,
                    configurable: true,
                    get: () => {
                        const k = reads.get(name) ?? 0;
                        reads.set(name, k + 1);
                        return k === 0 ? first : later;
                    },
                });
                const auth = (token: string | undefined) => (token === undefined ? null : { user: token, role: 'writer' as const });
                const limits: Record<string, unknown> = { MAX_BEHIND: 50, SNAPSHOT_EVERY: 7 };
                const room: Record<string, unknown> = { clientId: (k: string) => `c-${k}`, limits };
                const opts: Record<string, unknown> = { storage: new MemoryStorage(), create: () => book(1, 4, 4), room };
                const asGetter = r.int(0, 1) === 0;
                if (asGetter) Object.defineProperty(opts, 'authenticate', getter('authenticate', auth, () => null));
                else opts.authenticate = auth;
                const hub = new Hub(opts as never);
                // afterwards: everything changed
                const change = r.int(0, 3);
                if (change === 0 || change === 3) {
                    if (!asGetter) opts.authenticate = () => null;
                    opts.create = () => null;
                    opts.storage = { load: thrower, create: thrower, append: thrower, saveSnapshot: thrower };
                }
                if (change === 1 || change === 3) {
                    room.clientId = () => 'stolen';
                    room.limits = { MAX_BEHIND: 0 };
                }
                if (change === 2 || change === 3) {
                    limits.MAX_BEHIND = 0;
                    limits.SNAPSHOT_EVERY = -1;
                    limits.MAX_BEHlND = 3;
                }
                count(`change ${change}${asGetter ? ' getter' : ''}`);
                const ro = (inside(hub) as unknown as { roomOptions(u: string): { limits: Record<string, unknown> } }).roomOptions('doc');
                holds(ro.limits.MAX_BEHIND === 50 && ro.limits.SNAPSHOT_EVERY === 7 && !('MAX_BEHlND' in ro.limits), 'REQ-S128', () => `room.limits changed after the hub was made reached the rooms: ${show(ro.limits)}`);
                const A = wire(hub, 'A');
                await A.peer.message(helloFrame('ka', { token: 'ua' }));
                await flushAll(2);
                await hub.idle();
                const w = A.frames.find((f) => f.type === 'welcome') as { client?: string } | undefined;
                holds(w !== undefined, 'REQ-S128', () => `the hello was answered ${show(A.frames)}: an option changed after the hub was made reached it`);
                holds(w.client === 'c-ka', 'REQ-S128', () => `the client id is ${show(w!.client)}, not what room.clientId given when the hub was made derives`);
                for (const [n, k] of reads) holds(k === 1, 'REQ-S128', () => `${n} was read ${k} times`);
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage([0, 1, 2, 3].every((c) => (tally[`change ${c}`] ?? 0) + (tally[`change ${c} getter`] ?? 0) > 20), 'generator', () => show(tally));
    });

    it('V4, REQ-S142 / REQ-S153: a clock that throws or gives no number stops nothing and is told the first time and once in 1 024', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        const unhandled: unknown[] = [];
        const catcher = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', catcher);
        try {
        await checkAsync(
            SEED + 3,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                let t = 1_000_000;
                const tick = () => (t += r.int(0, 50));
                const readings: Reading[] = ['ok', 'ok', 'throw', 'nan', 'string', 'promise'];
                const hubPattern = Array.from({ length: r.int(1, 9) }, () => (r.int(0, 2) === 0 ? pick(r, readings) : 'ok'));
                const roomPattern = Array.from({ length: r.int(1, 9) }, () => (r.int(0, 1) === 0 ? pick(r, readings) : 'ok'));
                const hubCount = { reads: 0, faults: 0 };
                const roomCount = { reads: 0, faults: 0 };
                const ownRoomClock = r.int(0, 1) === 0;
                const reports: string[] = [];
                const events: string[] = [];
                const hub = hubOf({
                    storage: new MemoryStorage(),
                    create: () => book(1, 8, 4),
                    now: faultyClock(hubPattern, hubCount, tick),
                    onError: (_u, m) => void reports.push(m),
                    room: { ...(ownRoomClock ? { now: faultyClock(roomPattern, roomCount, tick) } : {}), onEvent: (e) => void events.push(e.type === 'error' || e.type === 'failed' ? `${e.type}: ${e.msg}` : e.type), limits: { DIGEST_INTERVAL_MS: r.int(0, 3) * 20 } },
                });
                const wires = [wire(hub, 'A'), wire(hub, 'B')];
                const rejected: string[] = [];
                const send = (w: Wire, raw: string) => w.peer.message(raw).catch((e: unknown) => void rejected.push(`${w.name}: ${errorText(e)}`));
                for (const w of wires) await send(w, helloFrame(`k${w.name}`, { token: `u${w.name}` }));
                await flushAll(2);
                const seq = new Map<Wire, number>();
                for (let i = r.int(3, 12); i > 0; i--) {
                    const w = pick(r, wires);
                    const k = r.int(0, 3);
                    if (k <= 1) {
                        seq.set(w, (seq.get(w) ?? 0) + 1);
                        void send(w, submitFrame(seq.get(w)!, revOf(w), [setCell(r.int(0, 7), r.int(0, 3), { c: v(`x${i}`) })]));
                    } else if (k === 2) void send(w, JSON.stringify({ type: 'ping', t: i, rev: revOf(w) }));
                    else void send(w, JSON.stringify({ type: 'presence', state: { i } }));
                    await flushAll(1);
                }
                // a long outage of the hub's clock: more than 1 024 faults in a row
                // whatever the hub does with its clock throws nothing out of it (REQ-S142)
                const escaped: string[] = [];
                const guarded = async (what: string, call: () => unknown) => {
                    try {
                        await call();
                    } catch (e) {
                        escaped.push(`${what}: ${errorText(e)}`);
                    }
                };
                if (r.int(0, 3) === 0) {
                    const now = inside(hub).now;
                    await guarded("the hub's reading of its clock", () => {
                        for (let i = 0; i < 2100; i++) now();
                    });
                    count('long outage');
                }
                await flushAll(2);
                await guarded('hub.idle()', () => hub.idle());
                await flushAll(2);
                const errors = wires.flatMap((w) => w.frames.filter((f) => f.type === 'error' || f.type === 'reject').map((f) => `${w.name}: ${JSON.stringify(f)}`));
                const unacked = wires.flatMap((w) => Array.from({ length: seq.get(w) ?? 0 }, (_, i) => i + 1).filter((s) => !w.frames.some((f) => f.type === 'ack' && f.seq === s)).map((s) => `${w.name} ${s}`));
                count(`hub faults ${hubCount.faults > 0 ? 'some' : 'none'}, room clock ${ownRoomClock ? (roomCount.faults > 0 ? 'faulty' : 'sound') : 'the hub\'s'}`);
                const what = () => `hub clock ${show(hubPattern)}, room clock ${ownRoomClock ? show(roomPattern) : "the hub's"}`;
                holds(escaped.length === 0, 'REQ-S142', () => `a clock that faults threw out of the hub: ${show(escaped)}; ${what()}`);
                holds(rejected.length === 0, 'REQ-S142', () => `a frame's handling failed: ${show(rejected)}; ${what()}`);
                holds(errors.length === 0, 'REQ-S142', () => `the sessions were refused: ${show(errors)}; ${what()}`);
                holds(unacked.length === 0, 'REQ-S142', () => `changesets not acknowledged: ${show(unacked)}; ${what()}`);
                const roomStops = events.filter((e) => e.startsWith('failed'));
                holds(roomStops.length === 0, 'REQ-S142', () => `the room stopped: ${show(roomStops)}; ${what()}`);
                const clockReports = reports.filter((m) => m.startsWith('the clock '));
                holds(clockReports.length === toldTimes(hubCount.faults, 1024), 'REQ-S142', () => `the hub's clock failed ${hubCount.faults} times and the operator was told ${clockReports.length} times; ${what()}`);
                holds(reports.length === clockReports.length, 'REQ-S142', () => `the operator was told ${show(reports.filter((m) => !m.startsWith('the clock ')))}; ${what()}`);
                const clockEvents = events.filter((e) => e.startsWith('error: the clock '));
                holds(clockEvents.length === toldTimes(roomCount.faults, 1024), 'REQ-S142', () => `the room's clock failed ${roomCount.faults} times and onEvent was told ${clockEvents.length} times; ${what()}`);
                await hub.close();
                await flushAll(1);
                holds(unhandled.length === 0, 'REQ-S142 / REQ-P57', () => `rejections nobody handled: ${unhandled.map((e) => errorText(e)).join('; ')}; ${what()}`);
            })
        );
        } finally {
            process.off('unhandledRejection', catcher);
        }
        console.log(show(tally));
        coverage((tally['long outage'] ?? 0) > 15 && (tally["hub faults some, room clock faulty"] ?? 0) > 15, 'generator', () => show(tally));
    });

    it('V4b, REQ-S142: a failure while a connection is let go is told to the operator', async () => {
        await checkAsync(
            SEED + 4,
            40,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const reports: string[] = [];
                const hub = hubOf({ storage: new MemoryStorage(), create: () => book(1, 8, 4), onError: (_u, m) => void reports.push(m) });
                const A = wire(hub, 'A');
                await A.peer.message(helloFrame('ka', { token: 'ua' }));
                await flushAll(2);
                const room = (await inside(hub).rooms.get('doc')) as Room;
                // a room whose flush fails (fault injection: the room's own flush never rejects)
                const how = r.int(0, 1) === 0 ? 'reject' : 'throw';
                room.flush = () => (how === 'reject' ? Promise.reject(new Error('the flush failed')) : thrower());
                await A.peer.closed();
                await flushAll(2);
                const told = reports.filter((m) => m.startsWith('letting the connection go failed'));
                holds(told.length === 1, 'REQ-S142', () => `the flush ${how === 'reject' ? 'rejected' : 'threw'} as the connection was let go, and the operator was told ${show(reports)}`);
                holds(!inside(hub).refs.has('doc'), 'REQ-S142', () => 'the connection that was let go is still counted');
            })
        );
    });

    it('V5, REQ-S55 / REQ-P50 / REQ-P53: an option that is a hostile value is refused in the hub\'s words, and nothing of it is called', () => {
        const tally: Record<string, number> = {};
        check(
            SEED + 5,
            300,
            fc.property(fc.constantFrom(...FUNCTION_OPTIONS, ...NUMBER_OPTIONS), fc.constantFrom(...ODD), (name, odd) => {
                const calls = { n: 0 };
                const value = odd.make(calls);
                const opts: Record<string, unknown> = { storage: new MemoryStorage() };
                if (name.startsWith('room.limits.')) opts.room = { limits: { [name.slice('room.limits.'.length)]: value } };
                else if (name.startsWith('room.')) opts.room = { [name.slice('room.'.length)]: value };
                else opts[name] = value;
                let thrown: unknown = null;
                try {
                    new Hub(opts as never);
                } catch (e) {
                    thrown = e;
                }
                const fn = (FUNCTION_OPTIONS as readonly string[]).includes(name);
                tally[name] = (tally[name] ?? 0) + 1;
                const kind = fn ? TypeError : RangeError;
                holds(thrown instanceof kind && thrown.message.startsWith(`Hub: ${name} must be `), 'REQ-S55 / REQ-P50 / REQ-P53', () => `${name} given ${odd.name}: want the hub's ${kind.name}, got ${thrown === null ? 'a hub' : errorText(thrown)}`);
                holds(calls.n === 0, 'REQ-P53', () => `${name} given ${odd.name}: the value's own functions were called ${calls.n} times`);
            })
        );
        console.log(show(tally));
    });

    it('V6, REQ-S82: the identity authenticate returns is read once, and every frame names the copy', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 6,
            100,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const reads = { user: 0, role: 0 };
                const shape = r.int(0, 2);
                const identity = (token: string): object => {
                    const first = { user: token, role: 'writer' };
                    const later = { user: `${token}-changed`, role: 'reader' };
                    if (shape === 0)
                        return {
                            get user() {
                                return reads.user++ === 0 ? first.user : later.user;
                            },
                            get role() {
                                return reads.role++ === 0 ? first.role : later.role;
                            },
                        };
                    return new Proxy(shape === 1 ? {} : first, {
                        get: (_t, k) => (k === 'user' ? (reads.user++ === 0 ? first.user : later.user) : k === 'role' ? (reads.role++ === 0 ? first.role : later.role) : undefined),
                    });
                };
                const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), authenticate: (token) => (token === 'ub' ? { user: 'ub', role: 'writer' } : (identity(String(token)) as never)) });
                const B = wire(hub, 'B');
                await B.peer.message(helloFrame('kb', { token: 'ub' }));
                const A = wire(hub, 'A');
                await A.peer.message(helloFrame('ka', { token: 'ua' }));
                await flushAll(2);
                await A.peer.message(submitFrame(1, revOf(A), [setCell(1, 1, { c: v('a') })]));
                await A.peer.message(JSON.stringify({ type: 'presence', state: { x: 1 } }));
                await flushAll(2);
                await hub.idle();
                count(`shape ${shape}`);
                holds(reads.user === 1 && reads.role === 1, 'REQ-S82', () => `the identity's user was read ${reads.user} times and its role ${reads.role}`);
                const named = B.frames.filter((f) => f.type === 'presence' || f.type === 'op').map((f) => (f as { user?: string }).user);
                holds(named.length > 0 && named.every((u) => u === 'ua'), 'REQ-S82', () => `B's frames name A as ${show(named)}`);
                holds(A.frames.some((f) => f.type === 'ack' && f.seq === 1), 'REQ-S82', () => `A, a writer when it was read, was answered ${show(A.frames.map((f) => f.type))}`);
                await hub.close();
            })
        );
        console.log(show(tally));
    });

    it('V7, REQ-S94: the snapshot and the entries load hands over are read once, field by field, and the welcome carries what was read', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 7,
            100,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const inner = new MemoryStorage();
                const made = await Room.create('doc', inner, book(1, 8, 4), { clientId: (k) => k, limits: { SNAPSHOT_EVERY: r.int(1, 20) } });
                const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                await made.join(c.conn, hello('ka', { conn: 1 }), c.identity, 'ka');
                for (let i = 1; i <= r.int(1, 12); i++) {
                    await made.receive(c.conn, submit(i, made.head, [setCell(r.int(0, 7), r.int(0, 3), { c: v(`x${i}`) })]));
                }
                await made.idle();
                if (r.int(0, 3) === 0) await made.flush();
                // what is stored now: the last snapshot and the entries after it (closing would store a snapshot of all)
                const loaded = await inner.load('doc');
                await made.close();
                const reads = new Map<string, number>();
                const lie = (k: string, x: unknown): unknown => (k === 'forgot' ? 7 : k === 'rev' ? 0 : k === 'seq' || k === 'h' || k === 'client' ? (typeof x === 'number' ? x + 1 : `${String(x)}-other`) : x);
                const storage = Object.assign(Object.create(inner) as MemoryStorage, {
                    load: async () => ({
                        snapshot: once(loaded!.snapshot, reads, 'snapshot', lie),
                        entries: loaded!.entries.map((e, i) => once(e, reads, `entry ${i}`, lie)),
                        ...(loaded!.tail ? { tail: loaded!.tail.map((e, i) => once(e, reads, `tail ${i}`, lie)) } : {}),
                    }),
                });
                let room: Room | null = null;
                let thrown: unknown = null;
                try {
                    room = await Room.open('doc', storage, { clientId: (k) => k });
                } catch (e) {
                    thrown = e;
                }
                holds(room !== null, 'REQ-S94', () => `the document stored was not opened${thrown ? `: ${errorText(thrown)}` : ''} (what load handed over is to be read once, field by field)`);
                const d = connOf('d', { user: 'ud', role: 'reader' }, 'kd');
                await room.join(d.conn, hello('kd', { conn: 1 }), d.identity, 'kd');
                const w = d.frames.find((f) => f.type === 'welcome') as { rev: number; forgot?: number } | undefined;
                count(`entries ${loaded!.entries.length > 0 ? 'some' : 'none'}`);
                const over = [...reads].filter(([, k]) => k > 1);
                holds(over.length === 0, 'REQ-S94', () => `fields read more than once: ${show(over)}`);
                holds(w !== undefined && w.rev === loaded!.snapshot.rev + loaded!.entries.length && (w.forgot ?? 0) === loaded!.snapshot.forgot, 'REQ-S94', () => `the welcome ${show(w)} is not what was stored (rev ${loaded!.snapshot.rev} + ${loaded!.entries.length} entries, forgot ${loaded!.snapshot.forgot})`);
                await room.close();
            })
        );
        console.log(show(tally));
        coverage((tally['entries some'] ?? 0) > 30, 'generator', () => show(tally));
    });
});
