/**
 * Families of the submit pipeline and the handshake (06 §3.10, §2.3): dedup (R1P-5), error-code (R2Q-05#1),
 * handshake-order (R2Q-06#7), digest (R4P-A2), frame-limit (R4P-A5), reload-mark (R6SA-3), numeric-bound (R7P-B5),
 * initial-state-validation (R4S-own2). api-surface (R2Q-06#8, a `private` that only the type checker sees) has no
 * property: see the record.
 *
 * - P1, REQ-P4 / INV-6: a changeset is committed at most once: the same seq again (on the same connection, or on the one
 *   that replaced it) is acknowledged again with the same revision and hash; an older one is dropped.
 * - P2, REQ-S6 step 3: an `opaque` operation of a family the room does not replicate, or an `exclusive` one the room does
 *   not allow, is refused UNSUPPORTED (not INVALID), and nothing is stored.
 * - P3, REQ-S29 / 05 REQ-P31: a hello of another protocol or transform version is refused VERSION (fatal) before anything
 *   else: `authenticate`, `create` and the storage are never called for it; a room joined directly refuses it too.
 * - P4, REQ-S45: a digest computed for a pong goes to every other member as a check of that revision.
 * - P5, REQ-S6 step 5e / REQ-P27: no entry larger than a frame (MAX_FRAME_CHARS) is committed: a changeset whose entry
 *   would be is refused TOO_LARGE, nothing is stored, and every `op` frame a member gets fits.
 * - P6, REQ-S57: a snapshot the storage refuses with the mark stops the room (its members told UNAVAILABLE); refused
 *   without it, the room goes on.
 * - P7, REQ-S83: no revision past 2^53 − 1 is committed: at the last one the next changeset is refused TOO_LARGE, and
 *   the one before it still commits.
 * - P8, INV-M5 / 04 LIM-AD11: `Room.create` refuses an initial state whose sheets are all hidden, and stores nothing;
 *   one with a visible sheet is created.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { ServerMessage } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../../src/index';
import { isHiddenValue, normalizeBook, OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { HeldStorage } from './held-storage';
import { flushAll, wire } from './hub-world';
import { connOf, drain, hello, submit } from './room-world';

const SEED = propsSeed(20270281);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
type Frame = ServerMessage & Record<string, unknown>;
const answerOf = (frames: readonly ServerMessage[], seq: number): Frame | undefined => frames.find((f) => (f.type === 'ack' || f.type === 'reject') && f.seq === seq) as Frame | undefined;

describe('pipeline: the submit pipeline and the handshake', () => {
    it('P1, REQ-P4 / INV-6: a changeset is committed at most once; the same seq is acknowledged again alike, an older one dropped', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const storage = new MemoryStorage();
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k });
                let c = connOf('a1', { user: 'ua', role: 'writer' }, 'ka');
                await room.join(c.conn, hello('ka', { conn: 1 }), c.identity, 'ka');
                const other = connOf('o', { user: 'uo', role: 'writer' }, 'ko');
                await room.join(other.conn, hello('ko', { conn: 1 }), other.identity, 'ko');
                let seq = 0;
                let conns = 1;
                const first = new Map<number, Frame>();
                for (let i = 0; i < r.int(3, 12); i++) {
                    const x = r.int(0, 9);
                    if (x < 5 || seq === 0) {
                        seq++;
                        await room.receive(c.conn, submit(seq, room.head, [setCell(r.int(0, 7), r.int(0, 3), { c: v(`a${seq}`) })]));
                        const a = answerOf(c.frames, seq);
                        if (a) first.set(seq, a);
                        if (r.int(0, 3) === 0) await room.receive(other.conn, submit(i + 1, room.head, [setCell(0, 0, { c: v(`o${i}`) })]));
                    } else if (x < 7) {
                        count('the same seq again');
                        const before = c.frames.length;
                        await room.receive(c.conn, submit(seq, room.head, [setCell(1, 1, { c: v('again') })]));
                        const a = c.frames.slice(before).find((f) => f.type === 'ack' || f.type === 'reject') as Frame | undefined;
                        const was = first.get(seq);
                        if (was?.type === 'ack') holds(a?.type === 'ack' && a.rev === was.rev && a.h === was.h, 'REQ-P4', () => `seq ${seq} again was answered ${show(a)}; it was acknowledged ${show(was)}`);
                    } else if (x < 8 + (seq > 1 ? 1 : 0) && seq > 1) {
                        count('an older seq');
                        const before = c.frames.length;
                        await room.receive(c.conn, submit(r.int(1, seq - 1), room.head, [setCell(2, 2, { c: v('old') })]));
                        holds(!c.frames.slice(before).some((f) => f.type === 'ack' || f.type === 'reject'), 'REQ-P4', () => `an older seq was answered ${show(c.frames.slice(before))}`);
                    } else {
                        // the session's connection is replaced, and it sends its last changeset again
                        count('replaced, then the same seq');
                        conns++;
                        c = connOf(`a${conns}`, { user: 'ua', role: 'writer' }, 'ka');
                        await room.join(c.conn, hello('ka', { conn: conns }), c.identity, 'ka');
                        if (seq > 0) {
                            await room.receive(c.conn, submit(seq, room.head, [setCell(3, 3, { c: v('resent') })]));
                            const a = answerOf(c.frames, seq);
                            const was = first.get(seq);
                            if (was?.type === 'ack') holds(a?.type === 'ack' && a.rev === was.rev && a.h === was.h, 'REQ-P4', () => `seq ${seq} resent on a new connection was answered ${show(a)}; it was acknowledged ${show(was)}`);
                        }
                    }
                }
                await room.idle();
                const log = (await storage.load('doc'))!;
                const keys = log.entries.map((e) => `${e.client} ${e.seq}`);
                holds(new Set(keys).size === keys.length, 'REQ-P4 / INV-6', () => `the log holds a changeset twice: ${show(keys)}`);
                await room.close();
            })
        );
        console.log(show(tally));
        coverage((tally['the same seq again'] ?? 0) > 100 && (tally['an older seq'] ?? 0) > 50 && (tally['replaced, then the same seq'] ?? 0) > 50, 'generator', () => show(tally));
    });

    it('P2, REQ-S6 step 3: an operation of a family the room does not replicate is refused UNSUPPORTED', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 1,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const families = ['fa', 'fb', 'fc'].filter(() => r.int(0, 1) === 0);
                const exclusive = r.int(0, 1) === 0;
                const storage = new MemoryStorage();
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, families, allowExclusive: exclusive });
                const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                // the client has the room's families (06 §3.1: else VERSION)
                await room.join(c.conn, hello('ka', { conn: 1, families: [...families] }), c.identity, 'ka');
                const kind = pick(r, ['opaque', 'exclusive'] as const);
                const family = pick(r, ['fa', 'fb', 'fc', 'other']);
                const op = kind === 'opaque' ? { t: 'opaque', family, muts: [{ id: 'm', params: { x: 1 } }] } : { t: 'exclusive', muts: [{ id: 'm', params: { x: 1 } }] };
                const ops = r.int(0, 1) === 0 ? [op] : [setCell(1, 1, { c: v('a') }), op];
                await room.receive(c.conn, submit(1, 0, ops as never));
                await room.idle();
                const allowed = kind === 'opaque' ? families.includes(family) : exclusive;
                const a = answerOf(c.frames, 1);
                tally[`${kind} ${allowed ? 'allowed' : 'not'}`] = (tally[`${kind} ${allowed ? 'allowed' : 'not'}`] ?? 0) + 1;
                if (!allowed) {
                    holds(a?.type === 'reject' && a.code === 'UNSUPPORTED', 'REQ-S6', () => `${kind} ${family} (families ${show(families)}, exclusive ${exclusive}) was answered ${show(a)}`);
                    holds((await storage.load('doc'))!.entries.length === 0, 'REQ-S6', () => `${kind} ${family} was refused and stored`);
                } else holds(a?.type !== 'reject' || a.code !== 'UNSUPPORTED', 'REQ-S6', () => `${kind} ${family} (families ${show(families)}, exclusive ${exclusive}) was refused UNSUPPORTED`);
                await room.close();
            })
        );
        console.log(show(tally));
    });

    it('P3, REQ-P31: a hello of another version is refused VERSION before anything else, by the hub and by a room', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 2,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const wrong = pick(r, ['v', 'ot', 'both', 'none'] as const);
                const hv = wrong === 'v' || wrong === 'both' ? PROTOCOL_VERSION + pick(r, [1, -1, 100]) : PROTOCOL_VERSION;
                const ho = wrong === 'ot' || wrong === 'both' ? (typeof OT_VERSION === 'number' ? (OT_VERSION as number) + 1 : `${String(OT_VERSION)}x`) : OT_VERSION;
                tally[wrong] = (tally[wrong] ?? 0) + 1;
                if (r.int(0, 1) === 0) {
                    let auths = 0;
                    let creates = 0;
                    const storage = new HeldStorage();
                    const hub = new Hub({ storage, authenticate: (t) => (auths++, t === undefined ? null : { user: t, role: 'writer' }), create: () => (creates++, book(1, 4, 4)) });
                    const A = wire(hub, 'A');
                    await A.peer.message(JSON.stringify({ type: 'hello', v: hv, ot: ho, unit: 'doc', key: 'ka', token: 'ua' }));
                    await flushAll(2);
                    await hub.idle();
                    if (wrong === 'none') holds(A.frames.some((f) => f.type === 'welcome'), 'REQ-P31', () => `a hello of this version got ${show(A.frames)}`);
                    else {
                        holds(A.frames.length >= 1 && A.frames[0]!.type === 'error' && A.frames[0]!.code === 'VERSION' && A.frames[0]!.fatal === true, 'REQ-P31', () => `a hello of version ${show(hv)}/${show(ho)} got ${show(A.frames)}`);
                        holds(auths === 0 && creates === 0 && storage.calls.length === 0, 'REQ-P31 / R2Q-06#7', () => `a hello of another version called authenticate ${auths} times, create ${creates} times and the storage ${storage.calls.length} times`);
                    }
                    await hub.close();
                } else {
                    const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: (k) => k });
                    const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                    await room.join(c.conn, { ...hello('ka', { conn: 1 }), v: hv, ot: ho } as never, c.identity, 'ka');
                    await drain();
                    const welcomed = c.frames.some((f) => f.type === 'welcome');
                    if (wrong === 'none') holds(welcomed, 'REQ-P31', () => `a join of this version got ${show(c.frames)}`);
                    else holds(!welcomed && c.frames.some((f) => f.type === 'error' && f.code === 'VERSION'), 'REQ-P31', () => `a join of version ${show(hv)}/${show(ho)} got ${show(c.frames)}`);
                    await room.close();
                }
            })
        );
        console.log(show(tally));
    });

    it('P4, REQ-S45: a digest computed for a pong goes to every other member as a check', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 3,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                let t = 1000;
                const interval = r.int(1, 5) * 100;
                const room = await Room.create('doc', new MemoryStorage(), book(1, 8, 4), { clientId: (k) => k, now: () => t, limits: { DIGEST_INTERVAL_MS: interval } });
                const cs = Array.from({ length: r.int(2, 4) }, (_, i) => connOf(`c${i}`, { user: `u${i}`, role: 'writer' }, `k${i}`));
                for (const c of cs) await room.join(c.conn, hello(c.key, { conn: 1 }), c.identity, c.key);
                const seq = new Map<string, number>();
                for (let i = 0; i < r.int(4, 14); i++) {
                    const c = pick(r, cs);
                    const x = r.int(0, 3);
                    if (x === 0) {
                        seq.set(c.key, (seq.get(c.key) ?? 0) + 1);
                        await room.receive(c.conn, submit(seq.get(c.key)!, room.head, [setCell(r.int(0, 7), 0, { c: v(`x${i}`) })]));
                    } else if (x === 1) t += r.int(0, 2) * interval;
                    else {
                        const before = new Map(cs.map((o) => [o, o.frames.length]));
                        const known = new Set(cs.flatMap((o) => o.frames.filter((f) => (f.type === 'pong' && f.digest !== undefined) || f.type === 'check').map((f) => `${(f as { rev: number }).rev}`)));
                        await room.receive(c.conn, { type: 'ping', t: i, rev: room.head });
                        const pong = c.frames.slice(before.get(c)!).find((f) => f.type === 'pong') as { rev?: number; digest?: string } | undefined;
                        if (pong?.digest === undefined || known.has(String(pong.rev))) continue;
                        tally.fresh = (tally.fresh ?? 0) + 1;
                        for (const o of cs) {
                            if (o === c) continue;
                            const check = o.frames.slice(before.get(o)!).find((f) => f.type === 'check') as { rev?: number; digest?: string } | undefined;
                            holds(check !== undefined && check.rev === pong.rev && check.digest === pong.digest, 'REQ-S45', () => `${c.name}'s pong carried a new digest of rev ${pong.rev}; ${o.name} got ${show(check ?? 'no check')}`);
                        }
                    }
                }
                await room.close();
            })
        );
        console.log(show(tally));
        coverage((tally.fresh ?? 0) > 100, 'generator', () => show(tally));
    });

    it('P5, REQ-S6 step 5e / REQ-P27: no entry larger than a frame is committed', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 4,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const limit = r.int(1500, 6000);
                const storage = new MemoryStorage();
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, limits: { MAX_FRAME_CHARS: limit } });
                const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                const b = connOf('b', { user: 'ub', role: 'writer' }, 'kb');
                for (const c of [a, b]) await room.join(c.conn, hello(c.key, { conn: 1 }), c.identity, c.key);
                let committed = 0;
                for (let i = 1; i <= r.int(2, 6); i++) {
                    const len = r.int(Math.floor(limit / 2), limit + 200);
                    const behind = r.int(0, 1) === 0 && room.head > 0 ? room.head - 1 : room.head;
                    await room.receive(a.conn, submit(i, behind, [setCell(r.int(0, 7), r.int(0, 3), { c: v('x'.repeat(len)) })]));
                    const ans = answerOf(a.frames, i);
                    if (ans?.type === 'ack') committed++;
                    tally[ans?.type === 'ack' ? 'committed' : `refused ${String(ans?.code)}`] = (tally[ans?.type === 'ack' ? 'committed' : `refused ${String(ans?.code)}`] ?? 0) + 1;
                    if (r.int(0, 1) === 0) await room.receive(b.conn, submit(i, room.head, [setCell(r.int(0, 7), r.int(0, 3), { c: v('y') })]));
                }
                await room.idle();
                // REQ-P27 bounds the entry; the op frame is the entry's text after `{"type":"op",` (REQ-S151)
                const big = b.frames.filter((f) => f.type === 'op' && JSON.stringify(f).length - '"type":"op",'.length > limit);
                holds(big.length === 0, 'REQ-P27', () => `members got op frames whose entries are ${show(big.map((f) => JSON.stringify(f).length - '"type":"op",'.length))} characters, the limit is ${limit}`);
                const stored = (await storage.load('doc'))!.entries.filter((e) => JSON.stringify(e).length > limit);
                holds(stored.length === 0, 'REQ-P27', () => `entries of ${show(stored.map((e) => JSON.stringify(e).length))} characters were stored, the limit is ${limit}`);
                void committed;
                await room.close();
            })
        );
        console.log(show(tally));
        coverage((tally['refused TOO_LARGE'] ?? 0) > 50 && (tally.committed ?? 0) > 50, 'generator', () => show(tally));
    });

    it('P6, REQ-S57: a snapshot refused with the mark stops the room; refused without it, the room goes on', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 5,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const storage = new HeldStorage();
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, limits: { SNAPSHOT_EVERY: r.int(1, 3) } });
                const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                await room.join(c.conn, hello('ka', { conn: 1 }), c.identity, 'ka');
                const how = pick(r, ['marked', 'plain', 'stored'] as const);
                storage.refuse = (op) => (op === 'saveSnapshot' && how !== 'stored' ? Object.assign(new Error('the disk is gone'), how === 'marked' ? { reload: true } : {}) : null);
                for (let i = 1; i <= 3; i++) await room.receive(c.conn, submit(i, room.head, [setCell(i, 0, { c: v(`x${i}`) })]));
                await room.idle();
                await drain();
                tally[how] = (tally[how] ?? 0) + 1;
                const told = c.frames.some((f) => f.type === 'error' && f.code === 'UNAVAILABLE');
                holds(room.dead === (how === 'marked') && told === (how === 'marked'), 'REQ-S57', () => `a snapshot ${how}: the room ${room.dead ? 'stopped' : 'went on'}, the member was ${told ? '' : 'not '}told UNAVAILABLE`);
                if (!room.dead) await room.close();
            })
        );
        console.log(show(tally));
    });

    it('P7, REQ-S83: no revision past 2^53 − 1 is committed, and the last one is', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 6,
            100,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const inner = new MemoryStorage();
                await (await Room.create('doc', inner, book(1, 8, 4))).close();
                const loaded = (await inner.load('doc'))!;
                const k = r.int(0, 3);
                const snapshot: StoredSnapshot = { ...loaded.snapshot, rev: MAX_SAFE - k };
                const storage = Object.assign(Object.create(new MemoryStorage()) as MemoryStorage, { load: async () => ({ snapshot, entries: [] }), append: async () => undefined, saveSnapshot: async () => undefined });
                const room = (await Room.open('doc', storage, { clientId: (x) => x }))!;
                const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                await room.join(c.conn, hello('ka', { conn: 1 }), c.identity, 'ka');
                for (let i = 1; i <= k + 2; i++) {
                    const head = room.head;
                    await room.receive(c.conn, submit(i, head, [setCell(i % 8, 0, { c: v(`x${i}`) })]));
                    const a = answerOf(c.frames, i);
                    if (head < MAX_SAFE) holds(a?.type === 'ack' && a.rev === head + 1, 'REQ-S83', () => `at revision ${head} (2^53 − 1 − ${MAX_SAFE - head}) a changeset was answered ${show(a)}`);
                    else holds(a?.type === 'reject' && a.code === 'TOO_LARGE', 'REQ-S83', () => `at revision 2^53 − 1 a changeset was answered ${show(a)}`);
                }
                tally[`k ${k}`] = (tally[`k ${k}`] ?? 0) + 1;
                holds(room.head === MAX_SAFE, 'REQ-S83', () => `the head is ${room.head}`);
                await room.close();
            })
        );
        console.log(show(tally));
    });

    it('P8, INV-M5 / LIM-AD11: a document whose sheets are all hidden is not created, and nothing is stored', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 7,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const n = r.int(1, 3);
                const initial = book(n, 4, 4);
                const values = [undefined, null, 0, 1, true] as const;
                for (let i = 1; i <= n; i++) {
                    const h = pick(r, r.int(0, 1) === 0 ? [1, true] : values);
                    if (h !== undefined) (initial.sheets.get(`s${i}`)!.props as Record<string, unknown>).hidden = h;
                }
                // what is hidden is decided on the document as the model reads it (normalizeBook: a `null` is no 0)
                const normal = normalizeBook(initial);
                const visible = normal.order.filter((id) => !isHiddenValue(normal.sheets.get(id)!.props.hidden)).length;
                const storage = new MemoryStorage();
                let made: Room | null = null;
                let thrown: unknown = null;
                try {
                    made = await Room.create('doc', storage, initial);
                } catch (e) {
                    made = null;
                    thrown = e;
                }
                const stored = await storage.load('doc');
                tally[visible > 0 ? 'some visible' : 'all hidden'] = (tally[visible > 0 ? 'some visible' : 'all hidden'] ?? 0) + 1;
                if (visible === 0) holds(made === null && stored === null, 'INV-M5', () => `a document of ${n} hidden sheets was ${made ? 'created' : 'refused'} and ${stored ? 'stored' : 'not stored'}`);
                else holds(made !== null && stored !== null, 'INV-M5', () => `a document with ${visible} visible sheets (hidden ${show(initial.order.map((id) => initial.sheets.get(id)!.props.hidden))}) was not created: ${String(thrown)}`);
                if (made) await made.close();
            })
        );
        console.log(show(tally));
        coverage((tally['all hidden'] ?? 0) > 30, 'generator', () => show(tally));
    });
});
