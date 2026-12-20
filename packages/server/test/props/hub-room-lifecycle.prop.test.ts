/**
 * Families race (R10P-A6, R2P-1) and shutdown (R2P-10, R5P-B4): one room per document at a time, and none after the hub
 * has closed.
 *
 * - R1, INV-8 / REQ-S18 / REQ-S57: after a room stopped (an append refused with the mark), the writers that come back
 *   at the same moment share one room: each changeset is acknowledged, each writer gets the others' commits, and the log
 *   is `1..head` with one record per revision.
 * - R2, INV-8 / REQ-S21: `FileStorage` takes only the next revision: an append that would leave a gap or repeat a
 *   revision is refused, and the log stays `1..head`.
 * - R3, REQ-S127 / 10 LIM-58 (4): the last connection leaves and, while the unload's snapshot is with the storage, its
 *   writer comes back: the hello waits for that flush; welcomed, the writer is never stopped, its changesets are
 *   acknowledged, and they reach the storage.
 * - R4, REQ-S29 / REQ-S101 / REQ-S17: `hub.close()` at any moment of a world of hellos (some held in `authenticate`, some
 *   in a load, or in the host's `create`, which may take its time), commits and leaves: once it has returned, nothing
 *   reaches the storage, no room is left, every member was told UNAVAILABLE, and the stored snapshot is at the head of
 *   every document that had a room; no document is created, and the host's `create` is not called, once `close()` was
 *   called (REQ-S17 point 2).
 * - R5, REQ-S29: `room.close()` stores what is new and lets nobody in: a join or a changeset that comes after it in the
 *   room's queue is neither welcomed nor stored.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { Identity } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { FileStorage, Hub, MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { flushAll, helloFrame, submitFrame, wire, type Wire } from './hub-world';
import { inside } from './ledger-world';
import { connOf, drain, hello, submit } from './room-world';
import { HeldStorage } from './held-storage';
import { withDir } from './tmp';

const SEED = propsSeed(20270251);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const revOf = (w: Wire): number => Math.max(0, ...w.frames.map((f) => (typeof (f as { rev?: unknown }).rev === 'number' ? (f as { rev: number }).rev : 0)));

/** the log of `unit` as the storage has it: its revisions, and whether they are snapshot + 1, … with none twice */
async function logOf(storage: MemoryStorage, unit: string): Promise<{ revs: number[]; ok: boolean; head: number; snapshot: number } | null> {
    const l = await MemoryStorage.prototype.load.call(storage, unit);
    if (!l) return null;
    const revs = l.entries.map((e) => e.rev);
    const ok = revs.every((r, i) => r === l.snapshot.rev + i + 1);
    return { revs, ok, head: l.snapshot.rev + revs.length, snapshot: l.snapshot.rev };
}

const writerAuth = (t: string | undefined): Identity | null => (t === undefined ? null : { user: t, role: 'writer' });

describe('room lifecycle: one room per document at a time, and none after the hub has closed', () => {
    it('R1, INV-8 / REQ-S18 / REQ-S57: writers coming back at once after their room stopped share one room and one log', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED,
            120,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const storage = new HeldStorage();
                let t = 1_000_000;
                const hub = new Hub({ storage, now: () => t, create: () => book(1, 8, 4), authenticate: writerAuth, room: { clientId: (k: string) => k } });
                const n = r.int(2, 4);
                const first = Array.from({ length: n }, (_, i) => wire(hub, `w${i}`));
                for (const [i, w] of first.entries()) await w.peer.message(helloFrame(`k${i}`, { token: `u${i}` }));
                await flushAll(2);
                // a few commits, then an append refused with the mark stops the room (REQ-S57)
                const before = r.int(0, 3);
                for (let i = 0; i < before; i++) await first[0]!.peer.message(submitFrame(i + 1, revOf(first[0]!), [setCell(i % 8, 0, { c: v(`b${i}`) })]));
                await flushAll(2);
                storage.refuse = (op) => (op === 'append' ? Object.assign(new Error('load it again'), { reload: true }) : null);
                await first[1]!.peer.message(submitFrame(1, revOf(first[1]!), [setCell(7, 3, { c: v('stop') })]));
                await flushAll(2);
                await hub.idle();
                storage.refuse = () => null;
                // the stopped room stays registered while one of its connections has not been let go
                const letGo = r.int(0, 2) === 0 ? first : first.slice(1);
                for (const w of letGo) await w.peer.closed();
                tally[letGo === first ? 'all let go' : 'one kept'] = (tally[letGo === first ? 'all let go' : 'one kept'] ?? 0) + 1;
                // the writers come back, at the same moment, before anything of theirs has been handled: at once (the
                // ledger may send their changesets away, REQ-S44), or once the stop has expired (2M, REQ-S70)
                if (r.int(0, 2) > 0) t += 2 * 300_000 + 1000;
                storage.hold = (op) => op === 'load' && r.int(0, 1) === 0;
                const back = Array.from({ length: n }, (_, i) => wire(hub, `b${i}`));
                const hellos = back.map((w, i) => w.peer.message(helloFrame(`k${i}`, { token: `u${i}` })));
                for (let i = 0; i < 6; i++) {
                    await flushAll(1);
                    storage.release(r.int(1, 2));
                }
                storage.hold = () => false;
                while (storage.release() > 0) await flushAll(1);
                await Promise.all(hellos);
                await flushAll(2);
                const welcomed = back.filter((w) => w.frames.some((f) => f.type === 'welcome'));
                tally[`welcomed ${welcomed.length} of ${n}`] = (tally[`welcomed ${welcomed.length} of ${n}`] ?? 0) + 1;
                const mine = new Map<Wire, number[]>();
                for (const w of welcomed) {
                    const start = (w.frames.find((f) => f.type === 'welcome') as { seq?: number }).seq ?? 0;
                    const k = r.int(1, 2);
                    mine.set(w, []);
                    for (let i = 1; i <= k; i++) {
                        mine.get(w)!.push(start + i);
                        void w.peer.message(submitFrame(start + i, revOf(w), [setCell(r.int(0, 7), r.int(0, 3), { c: v(`${w.name}${i}`) })]));
                    }
                }
                await flushAll(4);
                await hub.idle();
                await flushAll(2);
                // the ledger may send a changeset away to wait (REQ-S44: the document failed a moment ago), and the
                // connection with it; every other is committed, and each writer still there has the others' commits
                const away = (w: Wire) => w.frames.some((f) => f.type === 'error' && f.code === 'UNAVAILABLE' && f.msg === 'this changeset could not be stored; try again later');
                const acked = (w: Wire) => mine.get(w)!.filter((s) => w.frames.some((f) => f.type === 'ack' && f.seq === s)).length;
                for (const w of welcomed) {
                    if (away(w)) tally['a writer sent away to wait'] = (tally['a writer sent away to wait'] ?? 0) + 1;
                    for (const s of mine.get(w)!) holds(w.frames.some((f) => f.type === 'ack' && f.seq === s) || away(w), 'INV-8 / REQ-S18', () => `${w.name}'s changeset ${s} was answered ${show(w.frames.filter((f) => f.type !== 'presence'))}`);
                    if (w.closes > 0) continue;
                    const others = welcomed.filter((x) => x !== w).reduce((a, x) => a + acked(x), 0);
                    const got = w.frames.slice(w.frames.findIndex((f) => f.type === 'welcome')).filter((f) => f.type === 'op').length;
                    holds(got >= others, 'INV-8 / REQ-S18', () => `${w.name} got ${got} commits of the others, who made ${others}: they are not in one room (${welcomed.map((x) => `${x.name}: ${show(x.frames.map((f) => (f.type === 'error' ? f : f.type === 'welcome' || f.type === 'ack' || f.type === 'op' ? `${f.type} ${(f as { rev?: number }).rev}` : f.type)))}`).join('; ')})`);
                }
                const log = await logOf(storage, 'doc');
                holds(log !== null && log.ok, 'INV-8', () => `the log is ${show(log)}`);
                await hub.close();
            })
        );
        console.log(show(tally));
    });

    it('R2, INV-8 / REQ-S21: FileStorage takes only the next revision, and its log stays 1..head', async () => {
        await withDir('lifecycle', async (dir) => {
            let k = 0;
            await checkAsync(
                SEED + 1,
                60,
                fc.asyncProperty(fc.array(fc.integer({ min: -1, max: 3 }), { minLength: 1, maxLength: 8 }), async (steps) => {
                    const storage = new FileStorage(dir);
                    const unit = `d${k++}`;
                    const made = await Room.create(unit, storage, book(1, 2, 2));
                    await made.close();
                    const at = (await storage.load(unit))!;
                    const h = at.snapshot.h;
                    let head = 0;
                    for (const [i, d] of steps.entries()) {
                        const rev = head + d;
                        let refused = false;
                        try {
                            await storage.append(unit, { rev, client: 'c', seq: i + 1, user: 'u', ops: [], h });
                        } catch {
                            refused = true;
                        }
                        holds(refused === (rev !== head + 1), 'INV-8 / REQ-S21', () => `an append of rev ${rev} with head ${head} was ${refused ? 'refused' : 'taken'}`);
                        if (!refused) head = rev;
                    }
                    const l = (await storage.load(unit))!;
                    const revs = l.entries.map((e) => e.rev);
                    holds(revs.every((r, i) => r === i + 1) && revs.length === head, 'INV-8', () => `the log holds ${show(revs)}, head ${head}`);
                })
            );
        });
    });

    it('R3, REQ-S127 / LIM-58 (4): a writer that comes back while its room is being unloaded waits, and is never stopped', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 2,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const storage = new HeldStorage();
                const hub = new Hub({ storage, create: () => book(1, 8, 4), authenticate: writerAuth, room: { clientId: (k: string) => k } });
                const A = wire(hub, 'A');
                await A.peer.message(helloFrame('ka', { token: 'ua' }));
                await flushAll(2);
                for (let i = 1; i <= r.int(1, 3); i++) await A.peer.message(submitFrame(i, revOf(A), [setCell(i, 0, { c: v(`a${i}`) })]));
                await flushAll(2);
                await hub.idle();
                // the unload's snapshot is held; the writer comes back meanwhile
                storage.hold = (op) => op === 'saveSnapshot';
                const leaving = A.peer.closed();
                await flushAll(r.int(0, 2));
                const B = wire(hub, 'B');
                const back = B.peer.message(helloFrame('ka', { token: 'ua' }));
                await flushAll(r.int(0, 3));
                const outcome = pick(r, ['stored', 'refused', 'refused with the mark'] as const);
                if (outcome !== 'stored') storage.refuse = (op) => (op === 'saveSnapshot' ? Object.assign(new Error('no room on the disk'), outcome === 'refused' ? {} : { reload: true }) : null);
                storage.hold = () => false;
                while (storage.release() > 0) await flushAll(1);
                storage.refuse = () => null;
                await leaving;
                await back;
                await flushAll(2);
                await hub.idle();
                tally[outcome] = (tally[outcome] ?? 0) + 1;
                holds(B.frames.some((f) => f.type === 'welcome'), 'REQ-S127', () => `the writer that came back got ${show(B.frames)}`);
                const k = r.int(1, 3);
                const base = (B.frames.find((f) => f.type === 'welcome') as { seq?: number } | undefined)?.seq ?? 0;
                for (let i = 1; i <= k; i++) await B.peer.message(submitFrame(base + i, revOf(B), [setCell(i, 2, { c: v(`b${i}`) })]));
                await flushAll(2);
                await hub.idle();
                holds(!B.frames.some((f) => f.type === 'error'), 'REQ-S127', () => `the writer that came back was stopped: ${show(B.frames.filter((f) => f.type === 'error'))}`);
                for (let i = 1; i <= k; i++) holds(B.frames.some((f) => f.type === 'ack' && f.seq === base + i), 'REQ-S127', () => `the writer's changeset ${base + i} was answered ${show(B.frames.filter((f) => f.type !== 'presence'))}`);
                const log = await logOf(storage, 'doc');
                holds(log !== null && log.ok && log.head === revOf(B), 'INV-8 / REQ-S127', () => `the log is ${show(log)}, the writer saw rev ${revOf(B)}`);
                await hub.close();
            })
        );
        console.log(show(tally));
    });

    it('R4, REQ-S29 / REQ-S101 / REQ-S17: once hub.close() has returned nothing reaches the storage and no room is left; no document is created, and the host not asked to create one, once it was called', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 3,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const storage = new HeldStorage();
                const auths: (() => void)[] = [];
                const holdAuth = r.int(0, 2) === 0;
                // the host's create may take its time too (a promise the test settles); each call is noted, with whether
                // hub.close() had been called by then
                const creates: (() => void)[] = [];
                const holdCreate = r.int(0, 2) === 0;
                let closeCalled = false;
                const asked: boolean[] = [];
                const hub = new Hub({
                    storage,
                    create: () => {
                        asked.push(closeCalled);
                        if (!holdCreate || r.int(0, 1) === 0) return book(1, 8, 4);
                        return new Promise<ReturnType<typeof book>>((ok) => creates.push(() => ok(book(1, 8, 4))));
                    },
                    authenticate: (t) => {
                        if (!holdAuth || r.int(0, 1) === 0) return writerAuth(t);
                        return new Promise((ok) => auths.push(() => ok(writerAuth(t))));
                    },
                    room: { clientId: (k: string) => k },
                });
                storage.hold = (op) => r.int(0, 3) === 0 && op !== 'saveSnapshot';
                const units = ['doc', 'two'];
                const wires: Wire[] = [];
                const seq = new Map<Wire, number>();
                const left = new Set<Wire>();
                const hello1 = (u: string) => {
                    const w = wire(hub, `w${wires.length}`);
                    wires.push(w);
                    void w.peer.message(JSON.stringify({ ...JSON.parse(helloFrame(`k${wires.length}`, { token: `u${wires.length % 3}` })), unit: u }));
                };
                let closing: Promise<void> | null = null;
                let closed = false;
                const closeAt = r.int(0, 12);
                const steps = closeAt + r.int(2, 8);
                const step = async (i: number) => {
                    const x = r.int(0, 9);
                    if (x < 3 || wires.length === 0) hello1(pick(r, units));
                    else if (x < 7) {
                        const w = pick(r, wires);
                        if (w.frames.some((f) => f.type === 'welcome')) {
                            seq.set(w, (seq.get(w) ?? 0) + 1);
                            void w.peer.message(submitFrame(seq.get(w)!, revOf(w), [setCell(r.int(0, 7), r.int(0, 3), { c: v(`x${i}`) })]));
                        }
                    } else if (x < 8) {
                        const w = pick(r, wires);
                        left.add(w);
                        void w.peer.closed();
                    }
                    else {
                        storage.release(r.int(1, 3));
                        for (const a of auths.splice(0, r.int(1, 2))) a();
                        for (const c of creates.splice(0, r.int(0, 1))) c();
                    }
                    await flushAll(1);
                };
                for (let i = 0; i < steps; i++) {
                    if (i === closeAt) {
                        storage.clock = 1;
                        count(`close with ${storage.held.length > 0 ? 'calls held' : 'nothing held'}${auths.length > 0 ? ', hellos in authenticate' : ''}`);
                        if (creates.length > 0) count('close with a create under way');
                        if (storage.held.some((h) => h.op === 'load')) count('close with a load under way');
                        closeCalled = true;
                        closing = hub.close().then(() => {
                            closed = true;
                            storage.clock = 2;
                        });
                    }
                    await step(i);
                }
                // everything held goes, until close() has returned; then the world goes on a little
                for (let i = 0; i < 200 && !closed; i++) {
                    storage.release();
                    for (const a of auths.splice(0)) a();
                    for (const c of creates.splice(0)) c();
                    await flushAll(1);
                }
                await closing;
                holds(closed, 'REQ-S29', () => 'hub.close() never returned');
                const roomsAfter = inside(hub).rooms.size;
                for (let i = 0; i < 4; i++) await step(steps + i);
                storage.hold = () => false;
                for (let i = 0; i < 6; i++) {
                    storage.release();
                    for (const a of auths.splice(0)) a();
                    for (const c of creates.splice(0)) c();
                    await flushAll(1);
                }
                const late = storage.calls.filter((c) => c.at === 2 && c.op !== 'load');
                holds(late.length === 0, 'REQ-S29', () => `after hub.close() returned the storage was called: ${show(late)}`);
                const created = storage.calls.filter((c) => c.at >= 1 && c.op === 'create');
                holds(created.length === 0, 'REQ-S29 / R5P-B4', () => `a document was created after hub.close() was called: ${show(storage.calls)}`);
                // REQ-S17 point 2 / REQ-S29 point 1: a load that finds no document once the hub is shutting down does not ask
                // the host to create it
                holds(!asked.includes(true), 'REQ-S17 / REQ-S29', () => `the host's create was called after hub.close() was called (${asked.filter((x) => x).length} of ${asked.length} calls)`);
                holds(roomsAfter === 0 && inside(hub).rooms.size === 0, 'REQ-S29', () => `${roomsAfter} rooms when close() returned, ${inside(hub).rooms.size} afterwards`);
                for (const w of wires) {
                    const welcomed = w.frames.findIndex((f) => f.type === 'welcome');
                    if (welcomed < 0 || left.has(w)) continue;
                    const told = w.frames.slice(welcomed).some((f) => f.type === 'error');
                    holds(told || w.closes > 0, 'REQ-S29', () => `${w.name} was welcomed and never told the hub is shutting down: ${show(w.frames.map((f) => f.type))}`);
                }
                for (const u of units) {
                    const log = await logOf(storage, u);
                    if (!log) continue;
                    holds(log.ok && log.snapshot === log.head, 'REQ-S29 / INV-8', () => `${u} after hub.close(): the snapshot is at ${log.snapshot}, the head at ${log.head} (${show(log.revs)})`);
                }
                count(`${storage.calls.filter((c) => c.op === 'append').length > 0 ? 'commits' : 'no commits'}`);
            })
        );
        console.log(show(tally));
        coverage((tally['close with calls held'] ?? 0) + (tally['close with calls held, hellos in authenticate'] ?? 0) > 30 && (tally['close with calls held, hellos in authenticate'] ?? 0) + (tally['close with nothing held, hellos in authenticate'] ?? 0) > 10 && (tally.commits ?? 0) > 60 && (tally['close with a create under way'] ?? 0) > 10 && (tally['close with a load under way'] ?? 0) > 10, 'generator', () => show(tally));
    });

    it('R5, REQ-S29: room.close() stores what is new, and lets in nothing that comes after it', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 4,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const storage = new HeldStorage();
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, limits: { SNAPSHOT_EVERY: r.int(2, 9) } });
                const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                await room.join(a.conn, hello('ka', { conn: 1 }), a.identity, 'ka');
                let s = 0;
                for (let i = r.int(0, 4); i > 0; i--) await room.receive(a.conn, submit(++s, room.head, [setCell(i, 0, { c: v(`a${i}`) })]));
                await drain();
                const head = room.head;
                const closing = room.close();
                // after the close, in the room's queue: a join, and a changeset of the member
                const b = connOf('b', { user: 'ub', role: 'writer' }, 'kb');
                const joined = room.join(b.conn, hello('kb', { conn: 1 }), b.identity, 'kb');
                const sent = room.receive(a.conn, submit(++s, head, [setCell(7, 3, { c: v('late') })]));
                await closing;
                storage.clock = 2;
                await joined;
                await sent;
                await drain();
                const late = storage.calls.filter((c) => c.at === 2);
                tally[head > 0 ? 'with commits' : 'without'] = (tally[head > 0 ? 'with commits' : 'without'] ?? 0) + 1;
                holds(!b.frames.some((f) => f.type === 'welcome'), 'REQ-S29', () => `a join after room.close() got ${show(b.frames)}`);
                holds(late.length === 0, 'REQ-S29', () => `after room.close() the storage was called: ${show(late)}`);
                holds(a.frames.some((f) => f.type === 'error' && f.code === 'UNAVAILABLE'), 'REQ-S29', () => `the member was not told: ${show(a.frames.map((f) => f.type))}`);
                const log = await logOf(storage, 'doc');
                holds(log !== null && log.ok && log.head === head && log.snapshot === head, 'REQ-S29', () => `after room.close() at head ${head} the storage holds ${show(log)}`);
            })
        );
        console.log(show(tally));
    });
});
