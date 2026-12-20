/**
 * Family queue-fairness (R20P-A1, R21P-A2, R22P-A1, R25P-A1): the room's queue is shared fairly between identities, and
 * what calls no storage does not wait for what does.
 *
 * - Q1, REQ-S181 / REQ-S205: in a room whose appends take as long as the test says, with identities of several
 *   connections, presence, pings, connections replaced (a hello of the same key) and let go: a changeset or a hello
 *   waits for at most one changeset of each other identity (appends begun after it came and before its own append, or
 *   its welcome); every changeset of a connection the test did not let go is answered (one held outside the queue when
 *   its connection is replaced too: the replacing welcome names it); `idle()` resolves only once all are.
 * - Q2, REQ-S187 / 05 REQ-P20 / REQ-P2: what each member sees of another's presence: its states in the order they were sent,
 *   none older after a newer, the last one in the end; a presence sent after a changeset is seen after its commit; the
 *   presence frames a connection sends while the first of them waits behind an append, with nothing else between, are
 *   seen at most once; the last state of a run of presence frames that another frame of the connection ends (a ping, a
 *   changeset, a leave) is seen by every member that was there; one handed to the room after the connection's leave is
 *   seen by nobody (REQ-P2). One identity may be the writer `anonymous` (REQ-S169), one identity like any other.
 * - Q3, REQ-S40 / REQ-S181 / REQ-S188 / REQ-S189: through the hub, with a small `maxPendingFrames`, an honest session
 *   that sends one frame at a time (pings, presence, changesets at their acks) next to an identity with several
 *   connections that keep its appends busy is never refused, and each of its changesets and pings waits for at most one
 *   append of the other identity; a session that sends more changesets than may wait, all at once, is refused.
 * - Q4, REQ-S15 / REQ-S40 / REQ-S186 / REQ-S188 / REQ-S189: through the hub, while the room's queue waits on an append, a
 *   session sends pings and presence frames one at a time: each is let through at once (its `Peer.message` settles)
 *   exactly while the frame that comes next, whatever it is, would be let in, by the count the spec gives (a ping until
 *   the room is done with it; a run of presence frames one place, with the characters of its last frame; limits of
 *   frames and characters as generated); the session is never refused. A hello sent meanwhile is not let through before
 *   its join is done (REQ-S15).
 * - Q5, REQ-S179 / REQ-S205 / REQ-S181 / REQ-S177: in a room with a guard, a hello that replaces a connection whose
 *   changeset waits outside the queue is served once that changeset is done, whatever ends it (its append refused, the
 *   room stopped by another append, a member's transport that throws at its commit): it is turned away, and every
 *   promise the room gave settles; a stop by a failed append registers (`away(who, true)`) every writer member and the
 *   writer whose hello waits; another stop registers none.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { Entry, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, Room } from '../../src/index';
import { coverage } from './coverage';
import { HeldStorage } from './held-storage';
import { flushAll, helloFrame, submitFrame, wire, type Wire } from './hub-world';
import { connOf, drain, hello, RecordingGuard, ScriptStorage, submit, turns, type Ev as RwEv } from './room-world';

const SEED = propsSeed(20270271);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

type Ev = { k: 'append'; client: string; seq: number; t: number } | { k: 'frame'; to: string; msg: ServerMessage; t: number } | { k: 'release'; t: number };

/** a storage that records the appends it began, in the world's time */
class Recording extends HeldStorage {
    constructor(private readonly ev: Ev[], private readonly now: () => number) {
        super();
    }
    override async append(unit: string, e: Entry) {
        this.ev.push({ k: 'append', client: e.client, seq: e.seq, t: this.now() });
        return super.append(unit, e);
    }
}

interface Peer {
    name: string;
    key: string;
    identity: Identity;
    conn: Connection;
    frames: ServerMessage[];
    left: boolean;
    /** a hello of its key came after it: it sends nothing more */
    replaced: boolean;
    seq: number;
    /** what it sent: changesets and presence states, with when */
    sent: ({ k: 'submit'; seq: number; t: number; late?: boolean } | { k: 'presence'; n: number; t: number; blocked: boolean; afterLeave?: boolean } | { k: 'ping'; t: number } | { k: 'leave'; t: number })[];
    joinedAt: number;
    /** a changeset of it is with the room: as the hub does, its next frame waits for that (REQ-S186) */
    busy: boolean;
    /** its `join` settled before it was welcomed or refused (REQ-S205: settled once it was served, after any wait) */
    settledEarly?: boolean;
}

describe('queue-fairness: the queue is shared fairly between identities', () => {
    it('Q1, Q2, REQ-S181 / REQ-S187 / REQ-S205: each waits for at most one changeset of each other identity; presence keeps its order; nothing is lost', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED,
            500,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                let t = 0;
                const now = () => t;
                const ev: Ev[] = [];
                const storage = new Recording(ev, now);
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, limits: { SNAPSHOT_EVERY: 1000 } });
                storage.hold = (op) => op === 'append';
                const users = ['x', 'y', 'z'].slice(0, r.int(2, 3));
                // REQ-S169: one identity may be the writer `anonymous` (an identity like any other: one turn for all its
                // connections, REQ-S181)
                const anon = r.int(0, 2) === 0 ? pick(r, users) : null;
                if (anon !== null) count('anonymous');
                const keys = users.flatMap((u) => Array.from({ length: r.int(1, 3) }, (_, i) => `${u}${i}`));
                const peers: Peer[] = [];
                let names = 0;
                let presenceN = 0;
                const join = (key: string): Peer => {
                    const user = key.slice(0, 1) === anon ? 'anonymous' : key.slice(0, 1);
                    const p: Peer = {
                        name: `p${++names}`,
                        key,
                        identity: { user, role: 'writer' },
                        frames: [],
                        left: false,
                        replaced: false,
                        seq: 0,
                        sent: [],
                        joinedAt: ++t,
                        busy: false,
                        conn: {
                            send: (msg: ServerMessage) => {
                                p.frames.push(msg);
                                ev.push({ k: 'frame', to: p.name, msg, t: ++t });
                                return undefined;
                            },
                            close: () => undefined,
                        },
                    };
                    // a replacing connection starts from what its welcome says was stored
                    const before = peers.filter((x) => x.key === key);
                    p.seq = Math.max(0, ...before.map((x) => x.seq));
                    peers.push(p);
                    void room.join(p.conn, hello(key, { conn: before.length + 1 }), p.identity, key).then(() => {
                        if (!p.frames.some((f) => f.type === 'welcome' || f.type === 'error')) p.settledEarly = true;
                    });
                    return p;
                };
                for (const k of keys) join(k);
                await drain();
                const blocked = () => storage.held.length > 0;
                const live = () => peers.filter((p) => !p.left && !p.replaced && p.frames.some((f) => f.type === 'welcome') && !p.frames.some((f) => f.type === 'error'));
                for (let step = 0; step < 50; step++) {
                    const x = r.int(0, 99);
                    // the hub hands a connection's next frame over once the room has dealt with its `submit` (REQ-S186)
                    const ps = live().filter((p) => !p.busy);
                    if (x < 40 && ps.length > 0) {
                        const p = pick(r, ps);
                        p.seq++;
                        p.sent.push({ k: 'submit', seq: p.seq, t: ++t });
                        p.busy = true;
                        void room.receive(p.conn, submit(p.seq, room.head, [setCell(r.int(0, 7), r.int(0, 3), { c: v(`${p.name}-${p.seq}`) })])).finally(() => void (p.busy = false));
                    } else if (x < 62 && ps.length > 0) {
                        const p = pick(r, ps);
                        const n = ++presenceN;
                        const last = p.sent[p.sent.length - 1];
                        // a run of presence frames with nothing between, all sent while an append holds the queue
                        const run = last?.k === 'presence' && last.blocked && blocked() && !ev.slice(ev.findIndex((e) => e.t >= last.t)).some((e) => e.k === 'release');
                        p.sent.push({ k: 'presence', n, t: ++t, blocked: run || (last?.k !== 'presence' && blocked()) });
                        void room.receive(p.conn, { type: 'presence', state: { n } });
                    } else if (x < 67 && ps.length > 0) {
                        const p = pick(r, ps);
                        // a ping between two presence frames ends their merging (REQ-S187)
                        p.sent.push({ k: 'ping', t: ++t });
                        void room.receive(p.conn, { type: 'ping', t: step, rev: room.head });
                    } else if (x < 85) {
                        if (storage.release(1) > 0) {
                            ev.push({ k: 'release', t: ++t });
                            count('release');
                        }
                    } else if (x < 93) {
                        // a hello of a key already there: its connection is replaced (REQ-S205), maybe while a changeset of it waits
                        const p = pick(r, peers.filter((q) => !q.left));
                        if (p && r.int(0, 3) === 0) {
                            // or another connection of its identity, of a key of its own (another tab)
                            const key = `${p.key.slice(0, 1)}${peers.filter((q) => q.key.slice(0, 1) === p.key.slice(0, 1)).length + 3}`;
                            count(blocked() ? 'a new key while the queue waits' : 'a new key');
                            join(key);
                        } else if (p) {
                            count(p.sent.some((s) => s.k === 'submit') && blocked() ? 'replace while held' : 'replace');
                            for (const o of peers) if (o.key === p.key) o.replaced = true;
                            join(p.key);
                            // a changeset of the replaced connection that comes after the hello (one on its way on the old
                            // transport): it is no changeset of a member once the hello is served (REQ-P2), and the hello
                            // waits for none that came after it (REQ-S205)
                            if (!p.busy && r.int(0, 1) === 0) {
                                p.seq++;
                                p.sent.push({ k: 'submit', seq: p.seq, t: ++t, late: true });
                                p.busy = true;
                                count(blocked() ? 'a changeset after the replacing hello, the queue waiting' : 'a changeset after the replacing hello');
                                void room.receive(p.conn, submit(p.seq, room.head, [setCell(r.int(0, 7), r.int(0, 3), { c: v(`${p.name}-${p.seq}`) })])).finally(() => void (p.busy = false));
                            }
                        }
                    } else if (live().length > 1) {
                        // a connection may go while a changeset of it is with the room (its transport closed)
                        const p = pick(r, live());
                        p.left = true;
                        count(p.busy ? 'leave while a changeset is with the room' : 'leave');
                        p.sent.push({ k: 'leave', t: ++t });
                        void room.leave(p.conn);
                        // a caller of the room may still hand it a presence of the connection after its leave: a leave ends the
                        // composing of presence frames (REQ-S187), and the frame has no say (REQ-P2)
                        if (r.int(0, 1) === 0) {
                            const n = ++presenceN;
                            p.sent.push({ k: 'presence', n, t: ++t, blocked: false, afterLeave: true });
                            count(blocked() ? 'presence after a leave, the queue waiting' : 'presence after a leave');
                            void room.receive(p.conn, { type: 'presence', state: { n } });
                        }
                    }
                    await turns(8);
                }
                // the queue drains
                storage.hold = () => false;
                let idle = false;
                // what is not answered at the moment idle() resolves (REQ-S181: idle once every changeset is dealt with,
                // those held outside the queue too)
                let pendingAtIdle: string[] = [];
                void room.idle().then(() => {
                    idle = true;
                    pendingAtIdle = peers.filter((p) => !p.left && p.busy).map((p) => `${p.name} (${p.key}) ${p.seq}`);
                });
                for (let i = 0; i < 200 && !idle; i++) {
                    if (storage.release() > 0) ev.push({ k: 'release', t: ++t });
                    await turns(8);
                }
                await drain();
                holds(idle, 'REQ-S181', () => 'room.idle() never resolved');
                holds(pendingAtIdle.length === 0, 'REQ-S181', () => `room.idle() resolved while changesets were still with the room: ${show(pendingAtIdle)}`);
                // with the queue empty, a member sends two presence frames, the first handled before the second comes: the
                // first's task has started, so the second takes a place of its own (REQ-S187)
                for (const p of live()) {
                    if (r.int(0, 1) === 0) continue;
                    count('two presence frames on an idle queue');
                    for (let k = 0; k < 2; k++) {
                        const n = ++presenceN;
                        p.sent.push({ k: 'presence', n, t: ++t, blocked: false });
                        void room.receive(p.conn, { type: 'presence', state: { n } });
                        await drain();
                    }
                }
                const unanswered: string[] = [];
                for (const p of peers) {
                    if (p.left) continue;
                    // REQ-S205: what a connection sent before the hello that replaced it is answered to it
                    const replacedAt = Math.min(Infinity, ...peers.filter((q) => q.key === p.key && q.joinedAt > p.joinedAt).map((q) => q.joinedAt));
                    for (const s of p.sent) {
                        if (s.k !== 'submit') continue;
                        const answered = p.frames.some((f) => (f.type === 'ack' || f.type === 'reject') && f.seq === s.seq) || (s.t > replacedAt && p.frames.some((f) => f.type === 'error'));
                        if (!answered) unanswered.push(`${p.name} (${p.key}) ${s.seq}`);
                    }
                }
                holds(unanswered.length === 0, 'REQ-S181 / REQ-S205', () => `changesets never answered once the room was idle: ${show(unanswered)}`);
                // every hello is answered too: welcomed, or refused (REQ-S205: one that replaces a connection, once the
                // changeset of it held outside the queue was dealt with)
                const unwelcomed = peers.filter((p) => !p.left && !p.frames.some((f) => f.type === 'welcome' || f.type === 'error')).map((p) => `${p.name} (${p.key})`);
                holds(unwelcomed.length === 0, 'REQ-S181 / REQ-S205', () => `hellos never answered once the room was idle: ${show(unwelcomed)}`);
                // REQ-S205: a join settles once it was served, after any wait
                const early = peers.filter((p) => p.settledEarly).map((p) => `${p.name} (${p.key})`);
                holds(early.length === 0, 'REQ-S205', () => `joins settled before their connections were welcomed or refused: ${show(early)}`);
                // REQ-P2 / REQ-S205: a changeset the replaced connection sent after the replacing hello is not handled as its
                // (the hello waits only for those that came before it; once it is served the old connection has no say)
                for (const p of peers) {
                    for (const s of p.sent) {
                        if (s.k !== 'submit' || !s.late) continue;
                        const a = p.frames.find((f) => (f.type === 'ack' || f.type === 'reject') && f.seq === s.seq);
                        holds(a === undefined, 'REQ-P2 / REQ-S205', () => `${p.name} (${p.key})'s changeset ${s.seq}, sent after the hello that replaced it, was answered ${show(a)}: the hello waited for it`);
                    }
                }
                // Q1: appends of each other identity begun after a changeset came, before its own append
                const appends = ev.filter((e): e is Extract<Ev, { k: 'append' }> => e.k === 'append');
                const userOf = (client: string) => client.slice(0, 1);
                /**
                 * changesets of `user` sent before `at` and not answered by then: each takes a turn of that identity before
                 * one that comes at `at` (REQ-S181), appended or not (refused, or ignored once its connection has gone)
                 */
                const ownAhead = (user: string, at: number, but: Peer) => {
                    let n = 0;
                    for (const q of peers) {
                        if (userOf(q.key) !== user) continue;
                        for (const x of q.sent) {
                            if (x.k !== 'submit' || x.t >= at || (q === but && x.t >= at)) continue;
                            const answer = ev.find((e) => e.k === 'frame' && e.to === q.name && (e.msg.type === 'ack' || e.msg.type === 'reject') && (e.msg as { seq: number }).seq === x.seq);
                            if (!answer || answer.t > at) n++;
                        }
                    }
                    return n;
                };
                for (const p of peers) {
                    for (const s of p.sent) {
                        if (s.k !== 'submit' || s.late) continue;
                        const mine = appends.find((a) => a.client === p.key && a.seq === s.seq && a.t > s.t);
                        if (!mine) continue;
                        // REQ-S181: one changeset of an identity in the queue; the next of it goes in at the end when that one is
                        // done. So each other identity gets one turn before it, and one more for each changeset of its own
                        // identity (any connection) that went before it
                        const ahead = new Map<string, number>();
                        let own = 0;
                        for (const a of appends) {
                            if (!(a.t > s.t && a.t < mine.t)) continue;
                            if (userOf(a.client) === userOf(p.key)) own++;
                            else ahead.set(userOf(a.client), (ahead.get(userOf(a.client)) ?? 0) + 1);
                        }
                        const most = Math.max(0, ...ahead.values());
                        const turns = Math.max(own, ownAhead(userOf(p.key), s.t, p));
                        count(`waited ${Math.min(most - turns, 1)}${turns > 0 ? ' behind its own' : ''}`);
                        holds(most <= turns + 1, 'REQ-S181', () => `${p.name}'s changeset ${s.seq} waited for ${show([...ahead])} appends of other identities, behind ${own} appends (${turns} changesets) of its own identity`);
                    }
                    // a hello waits for at most one changeset of each identity too
                    const w = ev.find((e) => e.k === 'frame' && e.to === p.name && e.msg.type === 'welcome');
                    if (w) {
                        const ahead = new Map<string, number>();
                        // of other identities, one turn each and one more for each changeset of its own identity before it
                        // (REQ-S205: a replacing hello waits for the changesets of the connection it replaces)
                        let own = 0;
                        for (const a of appends) {
                            if (!(a.t > p.joinedAt && a.t < w.t)) continue;
                            if (userOf(a.client) === userOf(p.key)) own++;
                            else ahead.set(userOf(a.client), (ahead.get(userOf(a.client)) ?? 0) + 1);
                        }
                        const turns = Math.max(own, ownAhead(userOf(p.key), p.joinedAt, p));
                        holds(Math.max(0, ...ahead.values()) <= turns + 1, 'REQ-S181 / REQ-S205', () => `${p.name}'s hello (${p.key}) waited for ${show([...ahead])} appends of other identities, behind ${own} appends (${turns} changesets) of its own`);
                        // REQ-S205: a replacing welcome comes after the replaced connection's changesets were dealt with
                        const welcome = (w as { msg: { seq: number } }).msg;
                        const before = peers.filter((q) => q !== p && q.key === p.key && q.joinedAt < p.joinedAt);
                        const committed = ev.filter((e): e is Extract<Ev, { k: 'frame' }> => e.k === 'frame' && e.t < w.t && e.msg.type === 'ack' && before.some((q) => q.name === e.to)).map((e) => (e.msg as { seq: number }).seq);
                        const most = Math.max(0, ...committed);
                        holds(welcome.seq >= most, 'REQ-S205', () => `${p.name}'s welcome names seq ${welcome.seq}; ${most} of its key was acknowledged before it`);
                    }
                }
                // REQ-S181 point 6 / REQ-S205: a hello of a key no connection holds is not held: it goes into the queue as it
                // comes, so every changeset held outside the queue then (one of its identity was ahead of it, unanswered) is
                // answered after its welcome
                const answerAt = (q: Peer, seq: number) => ev.find((e) => e.k === 'frame' && e.to === q.name && (e.msg.type === 'ack' || e.msg.type === 'reject') && (e.msg as { seq: number }).seq === seq)?.t;
                for (const p of peers) {
                    if (peers.some((q) => q.key === p.key && q.joinedAt < p.joinedAt)) continue;
                    const w = ev.find((e) => e.k === 'frame' && e.to === p.name && e.msg.type === 'welcome');
                    if (!w) continue;
                    for (const q of peers) {
                        for (const c of q.sent) {
                            if (c.k !== 'submit' || c.late || c.t > p.joinedAt) continue;
                            const ahead = peers.some((o) => !o.left && userOf(o.key) === userOf(q.key) && o.sent.some((d) => d.k === 'submit' && !d.late && d !== c && d.t < c.t && (answerAt(o, d.seq) ?? Infinity) > p.joinedAt));
                            if (!ahead) continue;
                            const at = answerAt(q, c.seq);
                            if (at === undefined) continue;
                            count('a fresh hello while a changeset is held');
                            holds(at > w.t, 'REQ-S181 / REQ-S205', () => `${p.name}'s hello (${p.key}, a key no connection held) was welcomed after ${q.name}'s changeset ${c.seq}, held outside the queue when the hello came, was answered`);
                        }
                    }
                }
                // REQ-S205: a hello that replaces a connection whose changeset E came before it and was not done goes into the
                // queue no later than E's task ends, ahead of the changesets of its identity held behind E: each of those is
                // answered after the welcome
                for (const p of peers) {
                    const olds = peers.filter((q) => q.key === p.key && q.joinedAt < p.joinedAt);
                    const w = ev.find((e) => e.k === 'frame' && e.to === p.name && e.msg.type === 'welcome');
                    if (olds.length === 0 || !w) continue;
                    for (const q of olds) {
                        for (const e of q.sent) {
                            if (e.k !== 'submit' || e.late || e.t > p.joinedAt) continue;
                            const eAt = answerAt(q, e.seq);
                            if (eAt === undefined || eAt < p.joinedAt) continue;
                            for (const o of peers) {
                                if (userOf(o.key) !== userOf(p.key)) continue;
                                for (const c of o.sent) {
                                    if (c.k !== 'submit' || c.late || c === e || c.t < e.t || c.t > eAt) continue;
                                    const at = answerAt(o, c.seq);
                                    if (at === undefined) continue;
                                    count('a replacing hello and a changeset held behind the one it waits for');
                                    holds(at > w.t, 'REQ-S205', () => `${p.name}'s hello (${p.key}) waited for ${q.name}'s changeset ${e.seq}, and ${o.name}'s changeset ${c.seq}, held behind that one, was answered before the welcome`);
                                }
                            }
                        }
                    }
                }
                // Q2: presence as each member sees it
                for (const o of peers) {
                    for (const p of peers) {
                        if (o === p || p.left) continue;
                        const seen = o.frames.filter((f) => f.type === 'presence' && f.client === p.key && !f.leave).map((f) => ((f as { state?: { n?: number } | null }).state?.n ?? 0));
                        const sent = p.sent.filter((s): s is Extract<Peer['sent'][number], { k: 'presence' }> => s.k === 'presence');
                        const mine = seen.filter((n) => sent.some((s) => s.n === n));
                        holds(mine.every((n, i) => i === 0 || n > mine[i - 1]!), 'REQ-S187 / REQ-P20', () => `${o.name} saw ${p.name}'s states ${show(mine)}, sent ${show(sent.map((s) => s.n))}`);
                        if (o.left || !o.frames.some((f) => f.type === 'welcome')) continue;
                        // the runs sent while an append held the queue are seen at most once each
                        let run: number[] = [];
                        const runs: number[][] = [];
                        for (const s of p.sent) {
                            if (s.k === 'presence' && s.blocked) run.push(s.n);
                            else {
                                if (run.length > 1) runs.push(run);
                                run = s.k === 'presence' && !s.blocked ? [] : [];
                            }
                        }
                        if (run.length > 1) runs.push(run);
                        for (const ru of runs) {
                            const got = mine.filter((n) => ru.includes(n));
                            if (ru.length > 1) count('presence run');
                            holds(got.length <= 1, 'REQ-S187', () => `${o.name} saw ${got.length} states of ${p.name}'s run ${show(ru)} sent while the queue waited`);
                        }
                        // a presence after a changeset is seen after its commit
                        for (const [i, s] of p.sent.entries()) {
                            if (s.k !== 'presence') continue;
                            const at = o.frames.findIndex((f) => f.type === 'presence' && f.client === p.key && (f as { state?: { n?: number } }).state?.n === s.n);
                            if (at < 0) continue;
                            for (const b of p.sent.slice(0, i)) {
                                if (b.k !== 'submit') continue;
                                if (!p.frames.some((f) => f.type === 'ack' && f.seq === b.seq)) continue;
                                const op = o.frames.findIndex((f) => f.type === 'op' && f.client === p.key && f.seq === b.seq);
                                if (op < 0) continue;
                                holds(op < at, 'REQ-S187 / REQ-P20', () => `${o.name} saw ${p.name}'s presence ${s.n} before the commit of its changeset ${b.seq}, sent before it`);
                            }
                        }
                    }
                }
                // REQ-S187: a run of presence frames of a connection (nothing else of it between) ends at its next other frame
                // (a ping, a changeset, a leave): the run's last state goes to every member that was there throughout, and
                // no later state takes its place
                for (const p of peers) {
                    let run: Extract<Peer['sent'][number], { k: 'presence' }>[] = [];
                    for (const s of p.sent) {
                        if (s.k === 'presence') {
                            if (!s.afterLeave) run.push(s);
                            continue;
                        }
                        const last = run[run.length - 1];
                        const first = run[0];
                        run = [];
                        if (!last || !first || s.k === 'leave') continue;
                        count('a presence run ended by another frame');
                        for (const o of peers) {
                            if (o === p || o.left || o.replaced || o.frames.some((f) => f.type === 'error')) continue;
                            const w = ev.find((e) => e.k === 'frame' && e.to === o.name && e.msg.type === 'welcome');
                            if (!w || w.t > first.t) continue;
                            const seen = o.frames.some((f) => f.type === 'presence' && f.client === p.key && (f as { state?: { n?: number } | null }).state?.n === last.n);
                            holds(seen, 'REQ-S187 / REQ-P20', () => `${o.name} never saw ${p.name}'s state ${last.n}, the last of a run ended by its ${s.k}: sent ${show(p.sent.map((x) => (x.k === 'presence' ? x.n : x.k)))}`);
                        }
                    }
                }
                // REQ-P2 / REQ-S187: a presence handed to the room after the connection's leave is seen by nobody
                for (const p of peers) {
                    for (const s of p.sent) {
                        if (s.k !== 'presence' || !s.afterLeave) continue;
                        const who = peers.filter((o) => o.frames.some((f) => f.type === 'presence' && (f as { state?: { n?: number } | null }).state?.n === s.n)).map((o) => o.name);
                        holds(who.length === 0, 'REQ-P2 / REQ-S187', () => `${show(who)} saw the state ${s.n} ${p.name} sent after its leave: sent ${show(p.sent.map((x) => (x.k === 'presence' ? x.n : x.k)))}`);
                    }
                }
                // the last state stands
                for (const p of peers) {
                    const last = [...p.sent].reverse().find((s) => s.k === 'presence' && !s.afterLeave);
                    // a connection replaced by another of its key: the new member's join says `state: null` (05 REQ-P20 point 3)
                    if (!last || p.left || p.replaced) continue;
                    for (const o of peers) {
                        if (o === p || o.left || !o.frames.some((f) => f.type === 'welcome') || o.joinedAt > last.t) continue;
                        if (o.frames.some((f) => f.type === 'error')) continue;
                        // what the welcome's peers said of it (05 REQ-P20 point 3), then each presence frame after it
                        const welcome = o.frames.find((f) => f.type === 'welcome') as { peers?: { client: string; state?: unknown }[] } | undefined;
                        const peer = welcome?.peers?.find((x) => x.client === p.key);
                        const seen = [...(peer ? [{ state: peer.state }] : []), ...o.frames.filter((f) => f.type === 'presence' && f.client === p.key)];
                        const final = seen[seen.length - 1] as { state?: { n?: number } | null; leave?: boolean } | undefined;
                        if (final?.leave) continue;
                        holds(final?.state?.n === (last as { n: number }).n, 'REQ-S187', () => `${o.name} last saw ${p.name}'s state ${show(final?.state)}; its last sent was ${(last as { n: number }).n}`);
                    }
                }
                await room.close();
            })
        );
        console.log(show(tally));
        coverage(
            (tally['replace while held'] ?? 0) > 30 &&
                (tally['presence run'] ?? 0) > 30 &&
                (tally['waited 1'] ?? 0) > 100 &&
                (tally['a presence run ended by another frame'] ?? 0) > 200 &&
                (tally['presence after a leave, the queue waiting'] ?? 0) > 100 &&
                (tally['two presence frames on an idle queue'] ?? 0) > 50 &&
                (tally['anonymous'] ?? 0) > 50,
            'generator',
            () => show(tally)
        );
    });

    it('Q3, REQ-S40 / REQ-S181 / REQ-S188 / REQ-S189: through the hub, a session that sends one frame at a time is never refused and waits for at most one append of another identity', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 1,
            120,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                let t = 0;
                const ev: Ev[] = [];
                const storage = new Recording(ev, () => ++t);
                const maxPendingFrames = r.int(1, 4);
                const hub = new Hub({ storage, create: () => book(1, 8, 4), authenticate: (tok) => (tok === undefined ? null : tok.startsWith('r') ? { user: tok, role: 'reader' } : { user: tok.slice(0, 1), role: 'writer' }), maxPendingFrames, room: { clientId: (k: string) => k, limits: { SNAPSHOT_EVERY: 1000 } } });
                // z, an identity of several connections; y, sometimes another one: then a changeset of z may wait in the
                // queue behind y's append when h's comes
                const zs = [...Array.from({ length: r.int(2, 4) }, (_, i) => wire(hub, `z${i}`)), ...Array.from({ length: r.int(0, 2) }, (_, i) => wire(hub, `y${i}`))];
                const H = wire(hub, 'h');
                const R = wire(hub, 'r');
                for (const z of zs) await z.peer.message(helloFrame(z.name, { token: z.name }));
                await H.peer.message(helloFrame('h0', { token: 'h0' }));
                await R.peer.message(helloFrame('r0', { token: 'r0' }));
                await flushAll(2);
                storage.hold = (op) => op === 'append';
                const zSeq = new Map<Wire, number>();
                const zSend = (z: Wire) => {
                    zSeq.set(z, (zSeq.get(z) ?? 0) + 1);
                    void z.peer.message(submitFrame(zSeq.get(z)!, 0, [setCell(r.int(0, 7), 0, { c: v(`${z.name}`) })]));
                };
                for (const z of zs) zSend(z);
                await flushAll(1);
                // the honest session sends one frame at a time: it waits for the hub to take each
                const sent: { what: string; seq?: number; t: number }[] = [];
                let hSeq = 0;
                let rounds = 0;
                const honest = (async () => {
                    for (let i = 0; i < r.int(4, 10); i++) {
                        const k = r.int(0, 3);
                        let raw: string;
                        if (k === 0) {
                            raw = JSON.stringify({ type: 'ping', t: i, rev: 0 });
                            sent.push({ what: 'ping', t: ++t });
                        } else if (k === 1) {
                            raw = JSON.stringify({ type: 'presence', state: { i } });
                            sent.push({ what: 'presence', t: ++t });
                        } else {
                            hSeq++;
                            raw = submitFrame(hSeq, 0, [setCell(r.int(0, 7), 3, { c: v(`h${hSeq}`) })]);
                            sent.push({ what: 'submit', seq: hSeq, t: ++t });
                        }
                        await H.peer.message(raw);
                        if (r.int(0, 1) === 0) await R.peer.message(JSON.stringify(r.int(0, 1) === 0 ? { type: 'presence', state: { i } } : { type: 'ping', t: i, rev: 0 }));
                    }
                })();
                // the appends go, one at a time; each Z connection sends its next changeset at its ack
                for (let i = 0; i < 80; i++) {
                    await flushAll(1);
                    if (storage.release(1) > 0) {
                        rounds++;
                        ev.push({ k: 'release', t: ++t });
                    }
                    for (const z of zs) {
                        const acked = z.frames.filter((f) => f.type === 'ack').length;
                        if (acked === zSeq.get(z) && acked < 6) zSend(z);
                    }
                }
                storage.hold = () => false;
                storage.release();
                await honest;
                await flushAll(3);
                await hub.idle();
                await flushAll(2);
                count(`rounds ${rounds > 10 ? 'many' : 'few'}`);
                for (const w of [H, R]) holds(!w.frames.some((f) => f.type === 'error'), 'REQ-S40 / REQ-S188 / REQ-S189', () => `the honest ${w.name} (maxPendingFrames ${maxPendingFrames}) was refused: ${show(w.frames.filter((f) => f.type === 'error'))}`);
                const appends = ev.filter((e): e is Extract<Ev, { k: 'append' }> => e.k === 'append');
                for (const s of sent) {
                    if (s.what !== 'submit') continue;
                    holds(H.frames.some((f) => f.type === 'ack' && f.seq === s.seq), 'REQ-S181', () => `h's changeset ${s.seq} was never acknowledged`);
                    const mine = appends.find((a) => a.client === 'h0' && a.seq === s.seq);
                    if (!mine) continue;
                    const ahead = (u: string) => appends.filter((a) => a.client.startsWith(u) && a.t > s.t && a.t < mine.t).length;
                    const zAhead = Math.max(ahead('z'), ahead('y'));
                    count(`h waited ${zAhead}`);
                    holds(zAhead <= 1, 'REQ-S181 / REQ-S188', () => `h's changeset ${s.seq} waited for ${ahead('z')} appends of z and ${ahead('y')} of y`);
                }
                const pings = sent.filter((s) => s.what === 'ping').length;
                const pongs = H.frames.filter((f) => f.type === 'pong').length;
                holds(pongs === pings, 'REQ-S181', () => `h sent ${pings} pings and got ${pongs} pongs`);
                // a burst of changesets beyond what may wait is refused (REQ-S40)
                const B = wire(hub, 'b');
                await B.peer.message(helloFrame('b0', { token: 'b0' }));
                await flushAll(2);
                storage.hold = (op) => op === 'append';
                const bz = zs[0]!;
                zSend(bz);
                await flushAll(1);
                const burst = maxPendingFrames + 2;
                const all: Promise<void>[] = [];
                for (let i = 1; i <= burst; i++) all.push(B.peer.message(submitFrame(i, 0, [setCell(i, 1, { c: v(`b${i}`) })])));
                await flushAll(2);
                const refused = B.frames.some((f) => f.type === 'error');
                holds(refused, 'REQ-S40', () => `b sent ${burst} changesets at once with maxPendingFrames ${maxPendingFrames} while the room waited, and was not refused: ${show(B.frames.map((f) => f.type))}`);
                storage.hold = () => false;
                storage.release();
                await Promise.all(all);
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage((tally['h waited 1'] ?? 0) > 30 && (tally['rounds many'] ?? 0) > 60, 'generator', () => show(tally));
    });

    it('Q4, REQ-S15 / REQ-S40 / REQ-S186 / REQ-S188 / REQ-S189: a presence or a ping lets the next frame in at once exactly while whatever comes next would be let in; each counts until the room is done with it, a presence by its place', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 2,
            400,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                let t = 0;
                const ev: Ev[] = [];
                const storage = new Recording(ev, () => ++t);
                const maxPendingFrames = pick(r, [1, 2, 2, 3, 3, 4, 6, 64]);
                // frames near the frame limit only with a small one; with the default (4 MiB) the frames stay small
                const small = r.int(0, 1) === 0;
                const maxFrameChars = small ? r.int(1500, 4000) : undefined;
                const frameMax = maxFrameChars ?? 4 * 1024 * 1024;
                const maxPendingChars = r.int(0, 2) === 0 ? undefined : small ? r.int(200, 3 * frameMax) : pick(r, [r.int(200, 4000), r.int(frameMax, 3 * frameMax)]);
                const hub = new Hub({
                    storage,
                    create: () => book(1, 8, 4),
                    authenticate: (tok) => (tok === undefined ? null : tok.startsWith('r') ? { user: tok, role: 'reader' } : { user: tok.slice(0, 1), role: 'writer' }),
                    maxPendingFrames,
                    ...(maxFrameChars !== undefined ? { maxFrameChars } : {}),
                    ...(maxPendingChars !== undefined ? { maxPendingChars } : {}),
                    room: { clientId: (k: string) => k, limits: { SNAPSHOT_EVERY: 1000 } },
                });
                const pendingChars = maxPendingChars ?? 2 * frameMax;
                const Z = wire(hub, 'z');
                const H = wire(hub, 'h');
                const R = wire(hub, 'r');
                for (const w of [Z, H, R]) await w.peer.message(helloFrame(`${w.name}0`, { token: `${w.name}0` }));
                await flushAll(2);
                holds([Z, H, R].every((w) => w.frames.some((f) => f.type === 'welcome')), 'REQ-S15', () => `not welcomed: ${show([Z, H, R].map((w) => w.frames.map((f) => f.type)))}`);
                // z's append holds the room's queue: nothing behind it is handled until the test lets it go
                storage.hold = (op) => op === 'append';
                void Z.peer.message(submitFrame(1, 0, [setCell(0, 0, { c: v('z') })]));
                await flushAll(2);
                holds(storage.held.length === 1, 'REQ-S181', () => `z's append did not begin: ${storage.held.length}`);
                // REQ-S15: a hello is handled (its join in the room's queue included) before the connection's next frame
                const J = r.int(0, 1) === 0 ? wire(hub, 'j') : null;
                let jTaken = false;
                const jDone = J ? J.peer.message(helloFrame('j0', { token: 'j0' })).then(() => void (jTaken = true)) : Promise.resolve();
                // the frames h sends, one at a time, while the queue waits: its places (a run of presence frames is one), each
                // counted until the room is done with it (REQ-S40, REQ-S189); nothing is done with them meanwhile
                const places: { kind: 'ping' | 'presence'; chars: number }[] = [];
                const pings: number[] = [];
                let last: Promise<void> = Promise.resolve();
                let lastPresence: unknown = undefined;
                const n = r.int(1, 12);
                for (let i = 0; i < n; i++) {
                    const ping = r.int(0, 2) === 0;
                    const pad = small && r.int(0, 2) === 0 ? r.int(0, frameMax - 60) : r.int(0, 40);
                    const state = { i, pad: 'x'.repeat(pad) };
                    const raw = ping ? JSON.stringify({ type: 'ping', t: i, rev: 0 }) : JSON.stringify({ type: 'presence', state });
                    if (raw.length > frameMax) continue;
                    // the hub's count once this frame is placed: a presence right after a presence of h takes its place
                    const prev = places[places.length - 1];
                    const merges = !ping && prev?.kind === 'presence';
                    if (merges) prev.chars = raw.length;
                    else places.push({ kind: ping ? 'ping' : 'presence', chars: raw.length });
                    if (ping) pings.push(i);
                    else lastPresence = state;
                    const waiting = places.length;
                    const chars = places.reduce((a, p) => a + p.chars, 0);
                    // REQ-S188: let in at once only while the frame that comes next, whatever it is, would be let in
                    const early = waiting < maxPendingFrames && chars + frameMax <= pendingChars;
                    let taken = false;
                    last = H.peer.message(raw).then(() => void (taken = true));
                    await flushAll(2);
                    count(`${ping ? 'ping' : merges ? 'presence merged' : 'presence'} ${early ? 'let through' : 'waits'}`);
                    holds(!H.frames.some((f) => f.type === 'error'), 'REQ-S40 / REQ-S188', () => `the honest h was refused: ${show(H.frames.filter((f) => f.type === 'error'))}`);
                    holds(
                        taken === early,
                        'REQ-S186 / REQ-S188 / REQ-S40 / REQ-S189',
                        () =>
                            `h's ${ping ? 'ping' : 'presence'} ${i} (${raw.length} characters) was ${taken ? 'let through' : 'held'} with ${waiting} places waiting (${show(places)}, ${chars} characters; maxPendingFrames ${maxPendingFrames}, maxPendingChars ${pendingChars}, maxFrameChars ${frameMax}): it ${early ? 'is let through' : 'waits for the room'}`
                    );
                    if (!early) break;
                }
                holds(!J || !jTaken, 'REQ-S15', () => `j's hello was let through before the room was done with its join: ${show(J!.frames.map((f) => f.type))}`);
                holds(!H.frames.some((f) => f.type === 'pong'), 'REQ-S181', () => 'a ping was answered while the queue waited');
                // the queue goes on: everything is answered, the last state stands
                storage.hold = () => false;
                storage.release();
                await last;
                await jDone;
                await flushAll(3);
                await hub.idle();
                await flushAll(2);
                if (J) holds(J.frames.some((f) => f.type === 'welcome'), 'REQ-S15', () => `j was not welcomed: ${show(J.frames.map((f) => f.type))}`);
                holds(H.frames.filter((f) => f.type === 'pong').length === pings.length, 'REQ-S181', () => `h sent ${pings.length} pings and got ${H.frames.filter((f) => f.type === 'pong').length} pongs`);
                holds(!H.frames.some((f) => f.type === 'error'), 'REQ-S40 / REQ-S188', () => `the honest h was refused: ${show(H.frames.filter((f) => f.type === 'error'))}`);
                if (lastPresence !== undefined) {
                    const seen = R.frames.filter((f) => f.type === 'presence' && f.client === 'h0');
                    const final = (seen[seen.length - 1] as { state?: unknown } | undefined)?.state;
                    holds(show(final) === show(lastPresence), 'REQ-S187', () => `r last saw h's state ${show(final).slice(0, 80)}`);
                }
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage(
            (tally['presence merged let through'] ?? 0) > 40 && (tally['ping let through'] ?? 0) > 100 && (tally['ping waits'] ?? 0) > 30 && (tally['presence waits'] ?? 0) > 30,
            'generator',
            () => show(tally)
        );
    });

    it('Q5, REQ-S179 / REQ-S205 / REQ-S181: a hello that waits for the changeset of the connection it replaces still waits to join; whatever ends that changeset, the hello is served', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 3,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const trace: RwEv[] = [];
                const storage = new ScriptStorage(trace, (op) => (op === 'append' ? 'defer' : 'ok'));
                const guard = new RecordingGuard(trace);
                const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k) => k, appendGuard: guard, limits: { SNAPSHOT_EVERY: 1000 } });
                const A0 = connOf('a0', { user: 'a', role: 'writer' });
                const A1 = connOf('a1', { user: 'a', role: 'writer' });
                const X = r.int(0, 2) > 0 ? connOf('x0', { user: 'x', role: 'writer' }) : null;
                const Rd = r.int(0, 1) === 0 ? connOf('r0', { user: 'r', role: 'reader' }) : null;
                const members = [A0, A1, ...(X ? [X] : []), ...(Rd ? [Rd] : [])];
                for (const c of members) void room.join(c.conn, hello(c.key), c.identity, c.key);
                await drain();
                // a1's changeset holds the queue (its append waits); a0's waits outside it, for its identity's turn (REQ-S181)
                const settled = new Set<string>();
                const track = (what: string, p: Promise<unknown>) => void p.then(() => settled.add(what));
                track('a1 1', room.receive(A1.conn, submit(1, room.head, [setCell(0, 0, { c: v('a1') })])));
                await drain();
                track('a0 1', room.receive(A0.conn, submit(1, room.head, [setCell(1, 0, { c: v('a0') })])));
                await drain();
                // a hello of a0's key: served once a1's changeset is done, it waits for a0's (REQ-S205)
                const nIdentity: Identity = pick(r, [{ user: 'b', role: 'writer' }, { user: 'b', role: 'reader' }, { user: 'a', role: 'writer' }]);
                const N = connOf('n', nIdentity, 'a0');
                track('n', room.join(N.conn, hello('a0', { conn: 2 }), nIdentity, 'a0'));
                if (X) track('x0 1', room.receive(X.conn, submit(1, room.head, [setCell(2, 0, { c: v('x0') })])));
                await drain();
                storage.release('ok');
                await drain();
                // what ends a0's changeset: its append refused (plain or with the mark), the append of x's changeset ahead of it
                // refused (the room stops while the hello waits), or a member's transport that throws at a0's commit
                const mode = pick(r, ['refused', 'refused', ...(X ? ['x refused'] : []), 'throws'] as const);
                count(`${mode}, ${nIdentity.user} ${nIdentity.role}`);
                const thrower = pick(r, [A1, ...(X ? [X] : []), ...(Rd ? [Rd] : [])]);
                if (mode === 'throws') {
                    thrower.answer = (msg) => {
                        if (msg.type === 'op' && (msg as { client?: string }).client === 'a0') throw new Error('the transport is gone');
                        return 'none';
                    };
                }
                if (X) {
                    storage.release(mode === 'x refused' ? pick(r, ['plain', 'marked'] as const) : 'ok');
                    await drain();
                }
                if (mode !== 'x refused') {
                    storage.release(mode === 'refused' ? pick(r, ['plain', 'marked'] as const) : 'ok');
                    await drain();
                }
                await drain();
                // REQ-S205: the hello is served once a0's changeset is done, however it ended: the room stopped, so it is
                // turned away (§3.4); and nothing the room gave stays unsettled
                holds(N.frames.some((f) => f.type === 'error') && !N.frames.some((f) => f.type === 'welcome'), 'REQ-S205 / REQ-S181', () => `the waiting hello got ${show(N.frames.map((f) => f.type))} once the room stopped (${mode})`);
                const all = ['a1 1', 'a0 1', 'n', ...(X ? ['x0 1'] : [])];
                const open = all.filter((w) => !settled.has(w));
                holds(open.length === 0, 'REQ-S181 / REQ-S205', () => `never settled once the room stopped (${mode}): ${show(open)}`);
                // REQ-S177 (2) / REQ-S179: a failed append that stops the room registers every writer member and every writer
                // whose join is still waiting, the one waiting for a0's changeset too; a stop of another kind registers none
                const away = trace.filter((e): e is Extract<RwEv, { k: 'away' }> => e.k === 'away');
                const want = mode === 'throws' ? [] : [...new Set(['a', ...(X ? ['x'] : []), ...(nIdentity.role === 'writer' ? [nIdentity.user] : [])])].sort();
                const got = away.map((e) => `${e.who}${e.stop === true ? '' : ' (no stop)'}`).sort();
                holds(show(got) === show(want), 'REQ-S177 / REQ-S179 / REQ-S205', () => `the stop (${mode}) registered ${show(got)}; the writers then were ${show(want)} (the hello of ${nIdentity.user}, a ${nIdentity.role}, waiting for a0's changeset)`);
                await room.close();
            })
        );
        console.log(show(tally));
        coverage(Object.keys(tally).length >= 9, 'generator', () => show(tally));
    });
});
