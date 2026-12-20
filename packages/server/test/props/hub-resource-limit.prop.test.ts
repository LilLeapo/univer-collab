/**
 * Family resource-limit (R13P-A1, R13P-A2, R14P-A4, R15P-A4, R18-LIM131, R2P-8, R23P-A1): what a connection, a commit or
 * a document costs the hub is bounded.
 *
 * - B1, REQ-S151: a message is written to text once however many connections it goes to: every member gets the same
 *   text of a commit (an `op` frame that parses to the entry), no `op` frame is written by `JSON.stringify` (the room
 *   hands over the entry's text it measured), and a presence frame broadcast to N members is written once.
 * - B2, REQ-S152 / REQ-S141: the hub's queues of keys (the sweep's order) after any sequence of moves (`touch`, `drop`,
 *   `shift`: mixed, long runs of touches, or touches mostly of a few keys behind ones that stay at the front) hold the
 *   keys of a model queue in its order, and at most 2 × their number + 64 places.
 * - B3, REQ-S43 / 10 LIM-131: a document opened with a tail keeps the longest run of entries up to the snapshot that
 *   fits MAX_LOG_CHARS (the entry next to the snapshot always): a session that has a revision in that run catches up
 *   with the entries after it, one before it gets the state.
 * - B4, REQ-S15: a connection may send MAX_HELLOS hellos within HELLO_WINDOW_MS; the next is refused PROTOCOL
 *   ("too many hellos"); after the window, it may again.
 * - B5, REQ-S40 / REQ-S187 / REQ-S189: presence frames sent while the room's queue waits for the storage, one at a time
 *   or all at once, take one place: the connection is never refused, the last state is what the others end with; and
 *   the counts come back: a burst of changesets beyond what may wait is still refused afterwards.
 *
 * - B6, R2P-8 / 06 `maxBufferedBytes`: `serveWebSocket` holds no more than `maxBufferedBytes` waiting to be sent to a
 *   connection when another frame is due: one that does not read what it is sent (and asks for the state again and
 *   again) is dropped instead; after each frame handed to it, what waits is at most `maxBufferedBytes` and that frame.
 *
 * R15P-A4 (the told set held a second copy of each key) has no property: a string's identity is not observable (see
 * the record).
 */
import type { Socket } from 'node:net';
import { createServer } from 'node:http';
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { WebSocket } from 'ws';
import type { Rng } from '../../../testkit/src/rng';
import type { Entry } from '@univer-collab/protocol';
import type { Peer, Sink } from '../../src/index';
import { applied } from '@univer-collab/ot';
import { LIMITS, parseServerMessage } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, MemoryStorage, Room, serveWebSocket } from '../../src/index';
import { coverage } from './coverage';
import { HeldStorage } from './held-storage';
import { flushAll, helloFrame, submitFrame, wire, type Wire } from './hub-world';
import { inside } from './ledger-world';
import { connOf, hello, submit } from './room-world';

const SEED = propsSeed(20270301);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

afterEach(() => vi.restoreAllMocks());

interface QueueInside {
    touch(k: string): void;
    drop(k: string): void;
    shift(): void;
    first(): string | undefined;
    list(): string[];
    readonly size: number;
    keys: string[];
    head: number;
}

describe('resource-limit: what a connection, a commit or a document costs is bounded', () => {
    it('B1, REQ-S151: a commit and a presence are written to text once, whatever the number of members', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED,
            60,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const n = r.int(1, 10);
                const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), authenticate: (t) => (t === undefined ? null : { user: t, role: t.startsWith('r') ? 'reader' : 'writer' }), room: { clientId: (k: string) => k } });
                const W = wire(hub, 'w');
                await W.peer.message(helloFrame('kw', { token: 'w' }));
                const readers: Wire[] = [];
                for (let i = 0; i < n; i++) {
                    const x = wire(hub, `r${i}`);
                    readers.push(x);
                    await x.peer.message(helloFrame(`kr${i}`, { token: `r${i}` }));
                }
                await flushAll(2);
                const k = r.int(1, 4);
                const sent: string[] = [];
                for (let i = 1; i <= k; i++) sent.push(submitFrame(i, i - 1, [setCell(r.int(0, 7), r.int(0, 3), { c: v('x'.repeat(r.int(1, 300))) })]), JSON.stringify({ type: 'presence', state: { i } }));
                const spy = vi.spyOn(JSON, 'stringify');
                for (const raw of sent) await W.peer.message(raw);
                await flushAll(2);
                await hub.idle();
                const calls = spy.mock.calls.map((c) => c[0] as { type?: string } | null);
                spy.mockRestore();
                const opWrites = calls.filter((x) => x !== null && typeof x === 'object' && x.type === 'op').length;
                const presenceWrites = calls.filter((x) => x !== null && typeof x === 'object' && x.type === 'presence' && 'client' in x).length;
                tally[`members ${n > 5 ? 'many' : 'few'}`] = (tally[`members ${n > 5 ? 'many' : 'few'}`] ?? 0) + 1;
                holds(opWrites === 0, 'REQ-S151', () => `${k} commits to ${n} readers: op frames were written by JSON.stringify ${opWrites} times`);
                holds(presenceWrites <= k, 'REQ-S151', () => `${k} presence frames to ${n} readers were written ${presenceWrites} times`);
                const parse = (raw: string): { type?: string; rev?: number } | undefined => {
                    try {
                        return JSON.parse(raw) as { type?: string; rev?: number };
                    } catch {
                        return undefined;
                    }
                };
                for (let i = 1; i <= k; i++) {
                    const texts = readers.map((x) => x.raws.find((raw) => raw.startsWith('{"type":"op"') && parse(raw)?.rev === i));
                    holds(texts.every((t) => t !== undefined && t === texts[0]), 'REQ-S151', () => `the commit of rev ${i} reached the readers as different texts or not at all: ${show(readers.map((x) => x.raws.filter((raw) => raw.startsWith('{"type":"op"')).map((raw) => raw.slice(0, 40))))}`);
                    const parsed = parseServerMessage(texts[0]!);
                    holds(parsed.ok && parsed.msg.type === 'op' && JSON.stringify(JSON.parse(texts[0]!)) === texts[0], 'REQ-S151 / REQ-P8', () => `the commit's text ${texts[0]!.slice(0, 120)} is not the op frame JSON.stringify writes`);
                }
                await hub.close();
            })
        );
        console.log(show(tally));
    });

    it('B2, REQ-S152 / REQ-S141: the hub\'s queues hold a model queue\'s keys in its order, in at most 2 × size + 64 places', () => {
        const Q = (inside(new Hub({ storage: new MemoryStorage() })) as unknown as { order: object }).order.constructor as new () => QueueInside;
        const tally: Record<string, number> = {};
        check(
            SEED + 1,
            300,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const q = new Q();
                const model: string[] = [];
                const keys = r.int(1, 200);
                // moves of every kind; or long runs of touches (nothing taken from the queue between, REQ-S152 cuts after a
                // touch too); or touches mostly of a few keys while the ones touched once stay at the front (the places left
                // behind lie between live ones)
                const mode = pick(r, ['mixed', 'touches', 'hot'] as const);
                tally[mode] = (tally[mode] ?? 0) + 1;
                const hot = Array.from({ length: r.int(1, 3) }, () => `k${r.int(0, keys)}`);
                const touchShare = mode === 'mixed' ? 5 : mode === 'touches' ? 97 : 90;
                const dropShare = mode === 'mixed' ? 8 : mode === 'touches' ? 99 : 97;
                const moves = r.int(100, 3000);
                for (let i = 0; i < moves; i++) {
                    const y = r.int(0, 99);
                    const x = mode === 'mixed' ? Math.floor(y / 10) : y < touchShare ? 0 : y < dropShare ? 5 : 8;
                    if (x < 5) {
                        const k = mode === 'hot' && r.int(0, 9) > 0 ? pick(r, hot) : `k${r.int(0, keys)}`;
                        q.touch(k);
                        const at = model.indexOf(k);
                        if (at >= 0) model.splice(at, 1);
                        model.push(k);
                        tally.touch = (tally.touch ?? 0) + 1;
                    } else if (x < 8) {
                        const k = r.int(0, 1) === 0 && model.length ? pick(r, model) : `k${r.int(0, keys)}`;
                        q.drop(k);
                        const at = model.indexOf(k);
                        if (at >= 0) model.splice(at, 1);
                        tally.drop = (tally.drop ?? 0) + 1;
                    } else {
                        q.shift();
                        model.shift();
                        tally.shift = (tally.shift ?? 0) + 1;
                    }
                    holds(q.first() === model[0] && q.size === model.length, 'REQ-S141', () => `the queue's front is ${q.first()} of ${q.size}, the model's ${model[0]} of ${model.length}`);
                    holds(q.keys.length - 0 <= 2 * q.size + 64, 'REQ-S152', () => `${q.keys.length} places for ${q.size} keys after a ${x < 5 ? 'touch' : x < 8 ? 'drop' : 'shift'}`);
                }
                holds(show(q.list()) === show(model), 'REQ-S141', () => `the queue holds ${show(q.list())}, the model ${show(model)}`);
            })
        );
        console.log(show(tally));
        coverage((tally.touches ?? 0) > 30 && (tally.hot ?? 0) > 30 && (tally.mixed ?? 0) > 30, 'generator', () => show(tally));
    });

    it('B3, REQ-S43 / LIM-131: a document opened with a tail keeps the run up to the snapshot that fits MAX_LOG_CHARS, the last entry always', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const inner = new MemoryStorage();
                const made = await Room.create('doc', inner, book(1, 8, 4), { clientId: (k) => k, limits: { SNAPSHOT_EVERY: 1000 } });
                const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                await made.join(c.conn, hello('ka', { conn: 1 }), c.identity, 'ka');
                const k = r.int(1, 8);
                for (let i = 1; i <= k; i++) await made.receive(c.conn, submit(i, i - 1, [setCell(r.int(0, 7), r.int(0, 3), { c: v('y'.repeat(r.int(1, 400))) })]));
                await made.idle();
                await made.flush();
                await made.close();
                const after = (await inner.load('doc'))!;
                const snapshot = after.snapshot;
                const tail: Entry[] = after.tail ?? [];
                if (snapshot.rev !== k || tail.length !== k || tail[0]!.rev !== 1) throw new Error(`the world: a snapshot at ${snapshot.rev} and a tail of ${tail.length} from ${tail[0]?.rev}`);
                const sizes = tail.map((e) => JSON.stringify(e).length);
                // the limit: below the entry next to the snapshot, at a sum of the last entries (or one off), or anywhere
                const sums: number[] = [];
                for (let i = sizes.length - 1, sum = 0; i >= 0; i--) sums.push((sum += sizes[i]!));
                const how = r.int(0, 2);
                const max = how === 0 ? r.int(1, sizes[sizes.length - 1]! - 1) : how === 1 ? Math.max(1, pick(r, sums) + r.int(-1, 1)) : r.int(1, sums[sums.length - 1]! + 50);
                // the reference (REQ-S43): from the snapshot back, while the run fits (the entry next to the snapshot always)
                let kept = 0;
                let chars = 0;
                for (let i = tail.length - 1; i >= 0; i--) {
                    if (kept > 0 && chars + sizes[i]! > max) break;
                    chars += sizes[i]!;
                    kept++;
                }
                const floor = snapshot.rev - kept;
                const read = new Set<number>();
                const watched = new Proxy(tail, {
                    get(t, p, rcv) {
                        if (typeof p === 'string' && /^[0-9]+$/.test(p)) read.add(Number(p));
                        return Reflect.get(t, p, rcv) as unknown;
                    },
                });
                const storage = Object.assign(Object.create(inner) as MemoryStorage, { load: async () => ({ snapshot, entries: after.entries, tail: watched }) });
                const room = (await Room.open('doc', storage, { clientId: (x) => x, limits: { MAX_LOG_CHARS: max, MAX_CATCHUP_CHARS: 1e12 } }))!;
                // LIM-131 (round 18): the room reads the tail only as far as it keeps it, and one entry more
                holds(read.size <= Math.min(tail.length, kept + 1), 'LIM-131 / REQ-S43', () => `opening with MAX_LOG_CHARS ${max} (sizes ${show(sizes)}, ${kept} kept) read ${read.size} entries of the tail`);
                const j = Math.min(snapshot.rev - 1, Math.max(0, pick(r, [floor - 1, floor, floor, r.int(0, snapshot.rev - 1)])));
                const h = j === 0 ? snapshot.g : tail[j - 1]!.h;
                const d = connOf('d', { user: 'ud', role: 'reader' }, 'kd');
                await room.join(d.conn, hello('kd', { conn: 1, have: { rev: j, h } }), d.identity, 'kd');
                const w = d.frames.find((f) => f.type === 'welcome') as { ops?: unknown[]; snapshot?: unknown } | undefined;
                const want = j >= floor ? 'ops' : 'snapshot';
                const got = w?.ops !== undefined ? 'ops' : w?.snapshot !== undefined ? 'snapshot' : 'nothing';
                const key = `${want}${how === 0 ? ' (one entry over the limit)' : ''}`;
                tally[key] = (tally[key] ?? 0) + 1;
                if (read.size < tail.length) tally['read less than the tail'] = (tally['read less than the tail'] ?? 0) + 1;
                holds(got === want, 'REQ-S43 / LIM-131', () => `a session at rev ${j} of ${snapshot.rev} (sizes ${show(sizes)}, MAX_LOG_CHARS ${max}, the run kept from ${floor}) got the ${got}`);
                await room.close();
            })
        );
        console.log(show(tally));
        coverage((tally['ops (one entry over the limit)'] ?? 0) > 5 && (tally.snapshot ?? 0) > 20 && (tally['read less than the tail'] ?? 0) > 20, 'generator', () => show(tally));
    });

    it('B4, REQ-S15: a connection gets MAX_HELLOS hellos a window, the next is refused', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 3,
            40,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                let t = 1_000_000;
                const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 4), anonymousWriters: true, now: () => t });
                const A = wire(hub, 'A');
                const sent: number[] = [];
                const many = LIMITS.MAX_HELLOS + r.int(1, 5);
                for (let i = 0; i < many; i++) {
                    if (r.int(0, 4) === 0) t += r.int(0, LIMITS.HELLO_WINDOW_MS / 4);
                    sent.push(t);
                    await A.peer.message(helloFrame('ka', { conn: i + 1 }));
                    await flushAll(1);
                    if (A.closes > 0) break;
                }
                await hub.idle();
                // the reference: a hello is refused when MAX_HELLOS were taken within the window before it
                let taken: number[] = [];
                let refusedAt = -1;
                for (const [i, at] of sent.entries()) {
                    taken = taken.filter((x) => at - x < LIMITS.HELLO_WINDOW_MS);
                    if (taken.length >= LIMITS.MAX_HELLOS) {
                        refusedAt = i;
                        break;
                    }
                    taken.push(at);
                }
                const refusal = A.frames.find((f) => f.type === 'error' && f.code === 'PROTOCOL' && /too many hellos/.test(String(f.msg)));
                tally[refusedAt >= 0 ? 'refused' : 'not'] = (tally[refusedAt >= 0 ? 'refused' : 'not'] ?? 0) + 1;
                holds((refusal !== undefined) === refusedAt >= 0, 'REQ-S15', () => `${sent.length} hellos at ${show(sent.map((x) => x - 1_000_000))}: the reference refuses #${refusedAt}, the hub ${refusal ? 'refused one' : 'refused none'}`);
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage((tally.refused ?? 0) > 10, 'generator', () => show(tally));
    });

    it('B5, REQ-S40 / REQ-S187..S189: presence frames into a room whose queue waits are counted as the spec\'s model counts them, one reaction a place', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 4,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const storage = new HeldStorage();
                const F = r.int(1000, 2000);
                const N = r.int(1, 4);
                const C = r.int(0, 3) === 0 ? 2 * F : r.int(Math.floor(F / 2), 3 * F);
                const pausing = r.int(0, 2) === 0;
                const hub = new Hub({ storage, create: () => book(1, 8, 4), maxFrameChars: F, maxPendingFrames: N, maxPendingChars: C, authenticate: (t) => (t === undefined ? null : { user: t, role: t.startsWith('r') ? 'reader' : 'writer' }), room: { clientId: (k: string) => k, limits: { SNAPSHOT_EVERY: 1000 } } });
                const Z = wire(hub, 'z');
                const R = wire(hub, 'r');
                const O = wire(hub, 'o');
                await Z.peer.message(helloFrame('kz', { token: 'z' }));
                await R.peer.message(helloFrame('kr', { token: 'r' }));
                await O.peer.message(helloFrame('ko', { token: 'ro' }));
                await flushAll(2);
                // the reactions the hub makes on the room's promise of each presence place (REQ-S189: one, and the wait of REQ-S188)
                const room = (await (inside(hub).rooms.get('doc') as Promise<Room | null>))!;
                const reactions = new Map<object, number>();
                const wrapped = new WeakMap<Promise<void>, Promise<void>>();
                const receive = room.receive.bind(room);
                room.receive = (conn, msg) => {
                    const p = receive(conn, msg);
                    if (msg.type !== 'presence') return p;
                    let w = wrapped.get(p);
                    if (w === undefined) {
                        const t = {
                            then: (ok?: (v: void) => unknown, no?: (e: unknown) => unknown) => {
                                reactions.set(t, (reactions.get(t) ?? 0) + 1);
                                return p.then(ok, no);
                            },
                        };
                        w = t as unknown as Promise<void>;
                        wrapped.set(p, w);
                        reactions.set(t, 0);
                    }
                    return w;
                };
                // the spec's model of R's connection (06 REQ-S15's handle, REQ-S40's message): its counts, its place, its chain
                const m = { waiting: 0, chars: 0, place: null as number | null, pending: [] as { i: number; chars: number }[], blocked: false, open: true, resolved: new Set<number>(), refusedAt: -1, earlies: 0 };
                const early = () => m.waiting < N && m.chars + F <= C;
                const modelSend = (i: number, chars: number): void => {
                    if (!m.open) return;
                    if (m.waiting >= N || (m.waiting > 0 && m.chars + chars > C)) {
                        m.open = false;
                        m.refusedAt = i;
                        return;
                    }
                    m.waiting++;
                    m.chars += chars;
                    m.pending.push({ i, chars });
                };
                const modelRun = (): void => {
                    while (m.open && !m.blocked && m.pending.length) {
                        const f = m.pending.shift()!;
                        if (m.place !== null) {
                            m.waiting--;
                            m.chars -= m.place;
                        }
                        m.place = f.chars;
                        if (early()) {
                            m.resolved.add(f.i);
                            m.earlies++;
                        } else m.blocked = true;
                    }
                };
                const modelRelease = (): void => {
                    m.waiting = 0;
                    m.chars = 0;
                    m.place = null;
                    m.pending = [];
                    m.blocked = false;
                    m.earlies = 0;
                };
                const done = new Map<number, boolean>();
                const all: Promise<void>[] = [];
                let i = 0;
                let last = -1;
                let zseq = 0;
                const phases = r.int(1, 3);
                for (let phase = 0; phase < phases && m.open; phase++) {
                    storage.hold = (op) => op === 'append';
                    zseq++;
                    all.push(Z.peer.message(submitFrame(zseq, zseq - 1, [setCell(zseq % 8, 0, { c: v(`z${zseq}`) })])));
                    await flushAll(2);
                    if (storage.held.length !== 1) throw new Error(`the world: ${storage.held.length} appends held, not 1`);
                    const groups = r.int(1, 6);
                    for (let gi = 0; gi < groups && m.open; gi++) {
                        if (pausing && [...done.values()].some((x) => !x)) break;
                        const size = pausing ? 1 : r.int(1, N + 2);
                        for (let k = 0; k < size && m.open; k++) {
                            i++;
                            const base = JSON.stringify({ type: 'presence', state: { i, p: '' } }).length;
                            const want = r.int(0, 2) === 0 ? r.int(base, base + 40) : r.int(Math.max(base, Math.floor(F / 3)), F);
                            const raw = JSON.stringify({ type: 'presence', state: { i, p: 'p'.repeat(Math.max(0, want - base)) } });
                            const at = i;
                            done.set(at, false);
                            modelSend(at, raw.length);
                            if (m.refusedAt !== at) last = at;
                            all.push(R.peer.message(raw).then(() => void done.set(at, true)));
                        }
                        await flushAll(2);
                        modelRun();
                        const refused = R.frames.find((f) => f.type === 'error');
                        holds((refused !== undefined) === (m.refusedAt >= 0), 'REQ-S40 / REQ-S188 / REQ-S189', () => `after frame ${i} (maxPendingFrames ${N}, maxPendingChars ${C}, maxFrameChars ${F}${pausing ? ', a pausing transport' : ''}): the model ${m.refusedAt >= 0 ? `refuses frame ${m.refusedAt}` : 'refuses none'}, the hub ${refused ? show(refused) : 'none'}`);
                        if (!m.open) break;
                        for (const [at, ok] of done) holds(ok === m.resolved.has(at), 'REQ-S186 / REQ-S188 / REQ-S189', () => `frame ${at}'s Peer.message ${ok ? 'settled' : 'did not settle'} while the queue waited; the model ${m.resolved.has(at) ? 'lets the next frame follow at once' : 'waits for the room'} (maxPendingFrames ${N}, maxPendingChars ${C}, maxFrameChars ${F}, counted ${m.waiting} frames, ${m.chars} characters)`);
                    }
                    tally[m.blocked ? 'a frame waited for the room' : 'none waited'] = (tally[m.blocked ? 'a frame waited for the room' : 'none waited'] ?? 0) + 1;
                    if (m.earlies >= 2) tally['two frames on a place let the next follow'] = (tally['two frames on a place let the next follow'] ?? 0) + 1;
                    storage.hold = () => false;
                    storage.release();
                    await flushAll(3);
                    await hub.idle();
                    await flushAll(2);
                    if (m.open) {
                        modelRelease();
                        for (const at of done.keys()) m.resolved.add(at);
                    }
                }
                if (m.refusedAt >= 0) {
                    tally.refused = (tally.refused ?? 0) + 1;
                    await Promise.race([R.peer.closed(), flushAll(6)]);
                }
                storage.hold = () => false;
                storage.release();
                await Promise.race([Promise.all(all), flushAll(6)]);
                holds([...done.values()].every((x) => x), 'REQ-S15', () => `once the storage answered, the hub had not let ${[...done].filter(([, x]) => !x).map(([at]) => at).join(', ')} go`);
                if (m.refusedAt < 0 && last > 0) {
                    const seen = O.frames.filter((f) => f.type === 'presence' && f.client === 'kr' && 'state' in f).map((f) => ((f as { state?: { i?: number } | null }).state ?? {}).i);
                    holds(seen[seen.length - 1] === last, 'REQ-S187', () => `the others end with R's state ${show(seen[seen.length - 1])}, R sent ${last} last`);
                }
                for (const [, n] of reactions) holds(n <= 2, 'REQ-S189', () => `the hub made ${n} reactions on the room's promise of one presence place (at most one, and REQ-S188's wait)`);
                const most = Math.max(0, ...reactions.values());
                tally[`reactions ${most}`] = (tally[`reactions ${most}`] ?? 0) + 1;
                tally[pausing ? 'pausing' : 'bursts'] = (tally[pausing ? 'pausing' : 'bursts'] ?? 0) + 1;
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage((tally.refused ?? 0) > 10 && (tally['a frame waited for the room'] ?? 0) > 10 && (tally['none waited'] ?? 0) > 10 && (tally['reactions 2'] ?? 0) > 5 && (tally['two frames on a place let the next follow'] ?? 0) > 10, 'generator', () => show(tally));
    });
    it('B6, R2P-8: serveWebSocket keeps no more than maxBufferedBytes and a frame waiting for a connection that does not read', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 5,
            6,
            fc.asyncProperty(fc.limitShrink(fc.gen(), 10), async (g) => {
                const r = rngOf(g);
                const X = r.int(0, 1_000_000);
                const cells = r.int(60, 100);
                const initial = applied(book(1, cells, 2), Array.from({ length: cells }, (_, i) => setCell(i, 0, { c: v(`${i}:`.padEnd(10_000, 'x')) })));
                const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => initial });
                const http = createServer();
                const sockets: Socket[] = [];
                http.on('connection', (x) => void sockets.push(x));
                await new Promise<void>((ok) => http.listen(0, '127.0.0.1', () => ok()));
                const over: string[] = [];
                let welcomes = 0;
                let gone = false;
                const waiters: (() => void)[] = [];
                const wake = () => {
                    for (const w of waiters.splice(0)) w();
                };
                // the hub as the transport sees it: each frame it is handed is followed by a look at what waits to be sent
                const front = {
                    maxFrameChars: hub.maxFrameChars,
                    accept: (sink: Sink): Peer => {
                        const peer = hub.accept({
                            send: (raw: string) => {
                                const out = sink.send(raw);
                                const socket = sockets[0];
                                if (socket && !socket.destroyed && socket.writableLength > X + Buffer.byteLength(raw) + 16) over.push(`${socket.writableLength} bytes wait after a frame of ${Buffer.byteLength(raw)}`);
                                if (raw.startsWith('{"type":"welcome"')) welcomes++;
                                wake();
                                return out;
                            },
                            close: () => sink.close(),
                        });
                        return {
                            message: (raw: string) => peer.message(raw),
                            closed: () => {
                                gone = true;
                                wake();
                                return peer.closed();
                            },
                        };
                    },
                };
                const server = await serveWebSocket(front as unknown as Hub, { server: http, maxBufferedBytes: X });
                const port = (http.address() as { port: number }).port;
                const ws = new WebSocket(`ws://127.0.0.1:${port}`);
                try {
                    await new Promise<void>((ok, no) => {
                        ws.once('open', () => ok());
                        ws.once('error', no);
                    });
                    // it stops reading; what the server sends from now on stays in the buffers
                    (ws as unknown as { _socket: { pause(): void } })._socket.pause();
                    const n = LIMITS.MAX_HELLOS - 2;
                    for (let i = 0; i < n; i++) ws.send(helloFrame('k1'));
                    while (!gone && welcomes < n) await new Promise<void>((ok) => waiters.push(ok));
                    tally[gone ? 'dropped' : 'every welcome sent'] = (tally[gone ? 'dropped' : 'every welcome sent'] ?? 0) + 1;
                    holds(over.length === 0, 'R2P-8 / REQ-S41 (maxBufferedBytes)', () => `maxBufferedBytes ${X}, welcomes of about ${cells * 10} kB to a connection that does not read: ${over.slice(0, 3).join('; ')}`);
                } finally {
                    ws.terminate();
                    await server.close();
                    await new Promise<void>((ok) => http.close(() => ok()));
                    await hub.close();
                }
            })
        );
        console.log(show(tally));
    });
});
