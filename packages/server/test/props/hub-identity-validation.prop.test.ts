/**
 * Family identity-validation (R15-ANON, R6P-B6, R6S-4.1): who a connection is, and the client id it gets, are checked
 * before anything is loaded for it, and what reaches the room and the frames is the copy that was checked.
 *
 * - I1, REQ-S169 / REQ-S55: without `authenticate`, a connection is `anonymous`, a writer exactly when
 *   `anonymousWriters` is `true` (a reader's changeset is refused FORBIDDEN); any other value than true, false or left
 *   out is a TypeError when the hub is made.
 * - I2, REQ-S74 / REQ-S82 / REQ-S123: an identity no session could read (no object, an array, a revoked Proxy, a `user`
 *   that is no string, a `role` that is neither writer nor reader, a getter that throws) is refused before anything is
 *   loaded (INTERNAL, not fatal; the operator told), through the hub; a room joined directly refuses it too; a sound one
 *   reaches the room as the copy that was read, and the client id is what `room.clientId` derives from the key.
 * - I3, REQ-S74 / LIM-51: a client id that is no id (`__proto__`, a backslash, empty, longer than MAX_ID_LENGTH, no
 *   string) from `room.clientId` is refused, through the hub and by a room joined directly; a stored snapshot whose
 *   `seqs` names one is not opened.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { StoredSnapshot } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { flushAll, helloFrame, submitFrame, wire } from './hub-world';
import { inside } from './ledger-world';
import { connOf, drain, hello, submit } from './room-world';

const SEED = propsSeed(20270241);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const thrower = (): never => {
    throw new Error('hostile');
};

interface IdentityCase {
    name: string;
    sound: boolean;
    make: () => unknown;
}
const IDENTITIES: readonly IdentityCase[] = [
    { name: 'a writer', sound: true, make: () => ({ user: 'ua', role: 'writer' }) },
    { name: 'a reader', sound: true, make: () => ({ user: 'ua', role: 'reader' }) },
    { name: 'getters, read once', sound: true, make: () => {
        let n = 0;
        let m = 0;
        return {
            get user() {
                return n++ === 0 ? 'ua' : 'someone else';
            },
            get role() {
                return m++ === 0 ? 'writer' : 'admin';
            },
        };
    } },
    { name: 'a role "admin"', sound: false, make: () => ({ user: 'ua', role: 'admin' }) },
    { name: 'no role', sound: false, make: () => ({ user: 'ua' }) },
    { name: 'a user that is a number', sound: false, make: () => ({ user: 5, role: 'writer' }) },
    { name: 'a user that is an object', sound: false, make: () => ({ user: { toString: () => 'ua' }, role: 'writer' }) },
    { name: 'an array', sound: false, make: () => ['ua', 'writer'] },
    { name: 'a string', sound: false, make: () => 'ua' },
    { name: 'a revoked Proxy', sound: false, make: () => {
        const p = Proxy.revocable({ user: 'ua', role: 'writer' }, {});
        p.revoke();
        return p.proxy;
    } },
    { name: 'a user getter that throws', sound: false, make: () => Object.defineProperty({ role: 'writer' }, 'user', { get: thrower, enumerable: true }) },
    { name: 'a role getter that throws', sound: false, make: () => Object.defineProperty({ user: 'ua' }, 'role', { get: thrower, enumerable: true }) },
    { name: 'a Proxy whose get throws', sound: false, make: () => new Proxy({}, { get: thrower }) },
];

const BAD_IDS: readonly unknown[] = ['__proto__', 'a\\b', '', 'x'.repeat(129), 5, null, undefined, ['k'], { id: 'k' }];
const GOOD_IDS: readonly string[] = ['k', 'c-1', 'x'.repeat(128), 'constructor', 'toString', 'ünï'];

describe('identity-validation: who a connection is, and its client id, are checked before anything is loaded', () => {
    it('I1, REQ-S169 / REQ-S55: without authenticate a connection is anonymous, a writer exactly when anonymousWriters is true', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED,
            120,
            fc.asyncProperty(fc.constantFrom<unknown>(true, false, undefined, 'none', 'true', 'false', 1, 0, null, {}, []), fc.boolean(), async (given, omit) => {
                const opts: Record<string, unknown> = { storage: new MemoryStorage(), create: () => book(1, 4, 4) };
                if (!(omit && given === undefined)) opts.anonymousWriters = given;
                let hub: Hub | null = null;
                let thrown: unknown = null;
                try {
                    hub = new Hub(opts as never);
                } catch (e) {
                    thrown = e;
                }
                tally[String(given)] = (tally[String(given)] ?? 0) + 1;
                const valid = given === true || given === false || given === undefined;
                if (!valid) {
                    holds(thrown instanceof TypeError && thrown.message.startsWith('Hub: anonymousWriters must be true, false or left out'), 'REQ-S169 / REQ-S55', () => `anonymousWriters ${show(given)}: ${thrown instanceof Error ? thrown.message : 'the hub was made'}`);
                    return;
                }
                holds(hub !== null, 'REQ-S169', () => `anonymousWriters ${show(given)}: new Hub threw ${String(thrown)}`);
                const A = wire(hub, 'A');
                await A.peer.message(helloFrame('ka'));
                await flushAll(2);
                await A.peer.message(submitFrame(1, 0, [setCell(1, 1, { c: v('a') })]));
                await flushAll(2);
                await hub.idle();
                const answer = A.frames.find((f) => (f.type === 'ack' || f.type === 'reject') && f.seq === 1) as { type: string; code?: string } | undefined;
                const writer = given === true;
                holds(writer ? answer?.type === 'ack' : answer?.type === 'reject' && answer.code === 'FORBIDDEN', 'REQ-S169', () => `anonymousWriters ${show(given)}: an anonymous changeset was answered ${show(answer ?? A.frames)}`);
                await hub.close();
            })
        );
        console.log(show(tally));
    });

    it('I2, REQ-S74 / REQ-S82 / REQ-S123: an identity no session could read is refused before anything is loaded; a sound one reaches the room as read', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 1,
            400,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const c = pick(r, IDENTITIES);
                const direct = r.int(0, 2) === 0;
                tally[`${direct ? 'room' : 'hub'} ${c.name}`] = (tally[`${direct ? 'room' : 'hub'} ${c.name}`] ?? 0) + 1;
                if (direct) {
                    const events: string[] = [];
                    const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: (k) => `c-${k}`, onEvent: (e) => void events.push(e.type) });
                    const other = connOf('o', { user: 'uo', role: 'writer' }, 'ko');
                    await room.join(other.conn, hello('ko', { conn: 1 }), other.identity, 'ko');
                    const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                    await room.join(a.conn, hello('ka', { conn: 1 }), c.make() as never, 'ka');
                    await room.receive(a.conn, { type: 'presence', state: { x: 1 } });
                    await drain();
                    const welcomed = a.frames.some((f) => f.type === 'welcome');
                    holds(welcomed === c.sound, 'REQ-S74 / REQ-S82', () => `a room joined with ${c.name}: ${show(a.frames)}`);
                    if (!c.sound) holds(a.frames.some((f) => f.type === 'error' && f.code === 'INTERNAL'), 'REQ-S74', () => `a room joined with ${c.name} answered ${show(a.frames)}`);
                    const named = other.frames.filter((f) => f.type === 'presence').map((f) => (f as { user?: unknown }).user);
                    holds(named.every((u) => u === 'ua'), 'REQ-S82', () => `the other member's frames name the newcomer ${show(named)}`);
                    await room.close();
                    return;
                }
                const reports: string[] = [];
                let created = 0;
                const hub = new Hub({
                    storage: new MemoryStorage(),
                    create: () => (created++, book(1, 4, 4)),
                    authenticate: (t) => (t === 'uo' ? { user: 'uo', role: 'writer' } : (c.make() as never)),
                    onError: (_u, m) => void reports.push(m),
                    room: { clientId: (k: string) => `c-${k}` },
                });
                const A = wire(hub, 'A');
                await A.peer.message(helloFrame('ka', { token: 'ua' }));
                await flushAll(2);
                await hub.idle();
                if (!c.sound) {
                    holds(A.frames.length === 1 && A.frames[0]!.type === 'error' && A.frames[0]!.code === 'INTERNAL' && A.frames[0]!.fatal === false, 'REQ-S74 / REQ-S123', () => `a hello authenticated as ${c.name} was answered ${show(A.frames)}`);
                    holds(created === 0 && inside(hub).rooms.size === 0, 'REQ-S74', () => `a hello authenticated as ${c.name} loaded the document (create called ${created} times, ${inside(hub).rooms.size} rooms)`);
                    // REQ-S123: what authenticate returns is settled first (05 REQ-P51): one whose `then` cannot be read is a
                    // failure of authenticate (REQ-S56's text); any other is the identity, checked (REQ-S74)
                    const thenThrows = c.name === 'a revoked Proxy' || c.name === 'a Proxy whose get throws';
                    const told = thenThrows ? 'authentication is unavailable: ' : 'authentication returned an identity no session could read';
                    holds(reports.length === 1 && reports[0]!.startsWith(told), 'REQ-S74 / REQ-S123', () => `a hello authenticated as ${c.name}: the operator was told ${show(reports)}, want one report "${told}…"`);
                } else {
                    const O = wire(hub, 'O');
                    await O.peer.message(helloFrame('ko', { token: 'uo' }));
                    await flushAll(2);
                    await A.peer.message(JSON.stringify({ type: 'presence', state: { x: 1 } }));
                    await flushAll(2);
                    await hub.idle();
                    const w = A.frames.find((f) => f.type === 'welcome') as { client?: string } | undefined;
                    holds(w !== undefined && w.client === 'c-ka', 'REQ-S74 / REQ-P22', () => `a hello authenticated as ${c.name} was welcomed as ${show(w ?? A.frames)}; room.clientId derives c-ka`);
                    const named = O.frames.filter((f) => f.type === 'presence' && (f as { client?: string }).client === 'c-ka').map((f) => (f as { user?: unknown }).user);
                    holds(named.length > 0 && named.every((u) => u === 'ua'), 'REQ-S82', () => `the other member's frames name the newcomer ${show(named)}`);
                }
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage(IDENTITIES.every((c) => (tally[`hub ${c.name}`] ?? 0) > 3 && (tally[`room ${c.name}`] ?? 0) > 1), 'generator', () => show(tally));
    });

    it('I3, REQ-S74 / LIM-51: a client id that is no id is refused, from clientId or from the seqs of a stored snapshot', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const bad = r.int(0, 2) > 0;
                const id = bad ? pick(r, BAD_IDS) : pick(r, GOOD_IDS);
                const where = pick(r, ['hub', 'room', 'seqs'] as const);
                tally[`${where} ${bad ? 'bad' : 'good'}`] = (tally[`${where} ${bad ? 'bad' : 'good'}`] ?? 0) + 1;
                if (where === 'seqs') {
                    const inner = new MemoryStorage();
                    const made = await Room.create('doc', inner, book(1, 4, 4));
                    await made.close();
                    const loaded = (await inner.load('doc'))!;
                    const seqs: Record<string, unknown> = {};
                    if (typeof id === 'string') Object.defineProperty(seqs, id, { value: [1, 0, loaded.snapshot.h], enumerable: true, configurable: true, writable: true });
                    else seqs[String(id)] = [1, 0, loaded.snapshot.h];
                    const snapshot = { ...loaded.snapshot, seqs } as StoredSnapshot;
                    const storage = Object.assign(Object.create(inner) as MemoryStorage, { load: async () => ({ snapshot, entries: [] }) });
                    let opened: Room | null = null;
                    let thrown: unknown = null;
                    try {
                        opened = await Room.open('doc', storage);
                    } catch (e) {
                        thrown = e;
                    }
                    const stringBad = typeof id !== 'string' ? false : bad;
                    if (stringBad) holds(opened === null && thrown instanceof Error, 'REQ-S74 / LIM-51', () => `a stored snapshot whose seqs names ${show(id)} was opened`);
                    else if (typeof id === 'string') holds(opened !== null, 'REQ-S74', () => `a stored snapshot whose seqs names ${show(id)} was not opened: ${String(thrown)}`);
                    if (opened) await opened.close();
                    return;
                }
                if (where === 'room') {
                    const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: () => id as string });
                    const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                    // no client id given: the room derives it with its clientId (06 §3.1)
                    await room.join(a.conn, hello('ka', { conn: 1 }), a.identity);
                    if (!bad) await room.receive(a.conn, submit(1, 0, [setCell(1, 1, { c: v('a') })]));
                    await drain();
                    const w = a.frames.find((f) => f.type === 'welcome') as { client?: string } | undefined;
                    if (bad) holds(w === undefined && a.frames.some((f) => f.type === 'error'), 'REQ-S74 / LIM-51', () => `a room whose clientId gave ${show(id)} answered ${show(a.frames)}`);
                    else holds(w?.client === id && a.frames.some((f) => f.type === 'ack'), 'REQ-S74', () => `a room whose clientId gave ${show(id)} answered ${show(a.frames)}`);
                    await room.close();
                    return;
                }
                const reports: string[] = [];
                const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 4), anonymousWriters: true, onError: (_u, m) => void reports.push(m), room: { clientId: () => id as string } });
                const A = wire(hub, 'A');
                await A.peer.message(helloFrame('ka'));
                await flushAll(2);
                await hub.idle();
                const w = A.frames.find((f) => f.type === 'welcome') as { client?: string } | undefined;
                if (bad) {
                    holds(w === undefined && A.frames.some((f) => f.type === 'error'), 'REQ-S74 / LIM-51', () => `a hub whose clientId gave ${show(id)} answered ${show(A.frames)}`);
                    holds(inside(hub).rooms.size === 0, 'REQ-S74', () => `a hub whose clientId gave ${show(id)} loaded the document`);
                    holds(reports.some((m) => m.startsWith('clientId returned what is no client id')), 'REQ-S74', () => `the operator was told ${show(reports)}`);
                } else holds(w?.client === id, 'REQ-S74', () => `a hub whose clientId gave ${show(id)} answered ${show(A.frames)}`);
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage(['hub', 'room', 'seqs'].every((w) => (tally[`${w} bad`] ?? 0) > 20 && (tally[`${w} good`] ?? 0) > 10), 'generator', () => show(tally));
    });
});
