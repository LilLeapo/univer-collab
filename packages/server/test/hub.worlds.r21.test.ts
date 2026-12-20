/**
 * Round 21 of the protocol review (docs/reviews/2026-12-13-r21-triage-protocol.md): worlds of a real Hub and real 07
 * sessions (`Session` with a `ModelEditor`) on a simulated clock, with a storage whose appends take simulated time
 * (reviewer A's `world21.ts`, trimmed). Kept out of the files every mutant of the protocol runs (scripts/mutants.ts),
 * like hub.worlds.r20.test.ts.
 *
 * R21P-A2 (06 REQ-S186, REQ-S181 points 1, 3, 6; REQ-S168 point 3's q): a 07 session pings at every 15 s tick and sends
 * its presence (at most one frame per 100 ms) while its cursor moves. Before round 21 the hub handed a connection's
 * next frame to the room only once the room was done with the last one, and the room put another identity's held
 * changeset in at the end of the queue in the same turn as the one ahead of it finished: next to an identity with two
 * connections that have something to store, each ping and presence of H0 cost a whole pass of the queue, its next
 * submit waited behind them until the ack timeout, and H0 reconnected about once a minute (reviewer A's b4-presence: 48
 * connections and 49 entries an hour against 1 and 360 in the control; the coordinator's cases with appends of 30 to
 * 50 s: 25 to 37 connections). Now a presence or a ping is followed once it is in the room's queue: H0 keeps its
 * connection and stores about as in the control.
 *
 * - reviewer A's b4-presence (seven cases) and the two cases of b2-pings with Z (pings only), and the coordinator's
 *   c4-presence-extreme (six cases), each an hour;
 * - the same cases through a transport that pauses reading while what `Peer.message` returned for a frame of the
 *   connection has not settled (06 REQ-S41, as serveWebSocket does): it settles for a presence or a ping once it is in
 *   the room's queue (06 §2.2), so the numbers are the same (had it settled only once the room was done with them, a
 *   burst of them would hold the next submit back by one more pass: H0 reconnected 46 times an hour next to Z's two
 *   connections of 40 s);
 * - a property: random worlds of H0 (cursor or not), an honest user U with 1 to 3 tabs, a writer Z with 1 to 4 busy
 *   connections and appends of 1 to 40 s (`R21_RUNS`, default 6; `R21_FIRST`).
 *
 * Each case prints its numbers and its thread CPU.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Peer, Storage, StoredSnapshot } from '../src/index';
import type { Clock, Connect } from '../../client/src/session';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { LIMITS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;
const ACK = LIMITS.ACK_TIMEOUT_MS;

const threadMs = () => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

/** a small seeded random source (xorshift) */
function rng(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        return s / 4294967296;
    };
}

class Sim {
    t = 0;
    private n = 0;
    private q: { t: number; n: number; run: () => void }[] = [];
    at(t: number, run: () => void): void {
        const e = { t: Math.max(t, this.t), n: this.n++, run };
        let lo = 0;
        let hi = this.q.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            const m = this.q[mid]!;
            if (m.t < e.t || (m.t === e.t && m.n < e.n)) lo = mid + 1;
            else hi = mid;
        }
        this.q.splice(lo, 0, e);
    }
    async run(end: number): Promise<void> {
        while (this.q.length > 0 && this.q[0]!.t <= end) {
            const e = this.q.shift()!;
            this.t = e.t;
            e.run();
            await new Promise<void>((r) => setImmediate(r));
        }
        this.t = end;
    }
}

/** loads and snapshots take 5 ms; each append takes what `appendTime` says for its identity; nothing fails */
class SlowStorage implements Storage {
    readonly inner = new MemoryStorage();
    readonly held = new Map<string, number>();
    readonly storedAt: { who: string; t: number }[] = [];
    readonly onStored: ((entry: Entry, t: number) => void)[] = [];
    constructor(private readonly sim: Sim, private readonly appendTime: (who: string) => number) {}
    private later<T>(after: number, run: () => Promise<T>): Promise<T> {
        return new Promise<T>((res, rej) => this.sim.at(this.sim.t + after, () => void run().then(res, rej)));
    }
    load(unit: string) {
        return this.later(5, () => this.inner.load(unit));
    }
    create(unit: string, s: StoredSnapshot) {
        return this.inner.create(unit, s);
    }
    append(unit: string, entry: Entry) {
        return this.later(this.appendTime(entry.user), async () => {
            const k = `${entry.client} ${entry.seq}`;
            this.held.set(k, (this.held.get(k) ?? 0) + 1);
            this.storedAt.push({ who: entry.user, t: this.sim.t });
            for (const f of this.onStored) f(entry, this.sim.t);
            return this.inner.append(unit, entry);
        });
    }
    saveSnapshot(unit: string, s: StoredSnapshot) {
        return this.later(5, () => this.inner.saveSnapshot(unit, s));
    }
}

interface World {
    sim: Sim;
    hub: Hub;
    storage: SlowStorage;
    /** a transport that pauses reading while a frame of the connection is not done (06 REQ-S41) */
    pausing: boolean;
    connNo: number;
}

function world(appendTime: (who: string) => number, pausing = false): World {
    const sim = new Sim();
    const storage = new SlowStorage(sim, appendTime);
    const hub = new Hub({
        storage,
        create: () => book(1, 64, 4),
        authenticate: (token: string | undefined) => (token === undefined ? null : { user: token, role: 'writer' as const }),
        room: { clientId: (k: string) => k },
        now: () => sim.t,
    });
    return { sim, hub, storage, pausing, connNo: 0 };
}

/**
 * What a connection's frames go through to reach the hub, `ow` ms after they were sent. Pausing (06 REQ-S41): while what
 * `Peer.message` returned for a frame has not settled, the frames that arrive meanwhile are kept, and handed over all
 * together once it has (serveWebSocket reads what the socket buffered in one go when it resumes).
 */
function inbound(w: World, peer: Peer, gone: () => boolean): (raw: string) => void {
    let pending = 0;
    let kept: string[] = [];
    const hand = (raw: string) => {
        pending++;
        void peer.message(raw).then(() => {
            if (--pending > 0 || kept.length === 0 || gone()) return;
            const now = kept;
            kept = [];
            for (const r of now) hand(r);
        });
    };
    return (raw) => {
        if (gone()) return;
        if (w.pausing && pending > 0) kept.push(raw);
        else hand(raw);
    };
}

const helloText = (key: string, conn: number, token: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'D', key, conn, token });
const submitText = (seq: number, base: number, text: string) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] });

/** reviewer A's `busyWriter`: `conns` connections of `name`, each sending a fresh changeset as soon as the last is acknowledged */
function busyWriter(w: World, name: string, conns: number, start: number): void {
    const ow = 50;
    for (let i = 0; i < conns; i++) {
        let seq = 0;
        let rev = 0;
        const key = `${name}c${i}`;
        const visit = () => {
            let done = false;
            let serverClosed = false;
            let clientGone = false;
            const send = (raw: string) => w.sim.at(w.sim.t + ow, () => (serverClosed ? undefined : deliver(raw)));
            const close = () => {
                clientGone = true;
                w.sim.at(w.sim.t + ow, () => {
                    if (!serverClosed) {
                        serverClosed = true;
                        void peer.closed();
                    }
                });
            };
            const onFrame = (f: { type: string; rev?: number; seq?: number }) => {
                if (f.type === 'welcome' || f.type === 'op' || f.type === 'ack') rev = f.rev ?? rev;
                if (done) return;
                if (f.type === 'welcome') {
                    if (seq === 0) seq = 1;
                    else if ((f.seq ?? 0) >= seq) seq++;
                    send(submitText(seq, rev, `${key}x${seq}`));
                } else if (f.type === 'ack' && f.seq === seq) {
                    seq++;
                    send(submitText(seq, rev, `${key}x${seq}`));
                } else if (f.type === 'error' || f.type === 'reject') {
                    done = true;
                    close();
                    w.sim.at(w.sim.t + 100, visit);
                }
            };
            const peer = w.hub.accept({
                send: (raw) => {
                    const f = JSON.parse(raw) as { type: string };
                    w.sim.at(w.sim.t + ow, () => (clientGone ? undefined : onFrame(f)));
                },
                close: () => {
                    if (serverClosed) return;
                    serverClosed = true;
                    void peer.closed();
                    w.sim.at(w.sim.t + ow, () => {
                        if (clientGone) return;
                        clientGone = true;
                        if (!done) w.sim.at(w.sim.t + 100, visit);
                        done = true;
                    });
                },
            });
            const deliver = inbound(w, peer, () => serverClosed);
            send(helloText(key, ++w.connNo, name));
        };
        w.sim.at(start + i, visit);
    }
}

/** the session's clock on the simulated time */
function simClock(sim: Sim): Clock {
    let next = 1;
    const live = new Set<number>();
    return {
        now: () => sim.t,
        setTimeout: (fn, ms) => {
            const id = next++;
            live.add(id);
            sim.at(sim.t + Math.max(0, Number(ms) || 0), () => {
                if (live.delete(id)) fn();
            });
            return id;
        },
        clearTimeout: (h) => {
            live.delete(h as number);
        },
    };
}

/** a session's `connect` onto the world's hub: `ow` ms each way */
function simConnect(w: World, ow: number, onOpen: () => void): Connect {
    return (handlers) => {
        let alive = true;
        let serverClosed = false;
        onOpen();
        const peer = w.hub.accept({
            send: (raw) => w.sim.at(w.sim.t + ow, () => (alive ? handlers.message(raw) : undefined)),
            close: () => {
                if (serverClosed) return;
                serverClosed = true;
                void peer.closed();
                w.sim.at(w.sim.t + ow, () => {
                    if (!alive) return;
                    alive = false;
                    handlers.close();
                });
            },
        });
        const deliver = inbound(w, peer, () => serverClosed);
        w.sim.at(w.sim.t + ow, () => (alive ? handlers.open() : undefined));
        return {
            send: (raw) => {
                if (!alive) return;
                w.sim.at(w.sim.t + ow, () => (serverClosed ? undefined : deliver(raw)));
            },
            close: () => {
                if (!alive) return;
                alive = false;
                w.sim.at(w.sim.t + ow, () => {
                    if (serverClosed) return;
                    serverClosed = true;
                    void peer.closed();
                });
            },
        };
    };
}

interface Agent {
    name: string;
    identity: string;
    /** each local edit: when it was made, when the entry that carries it was stored, how often */
    edits: { at: number; stored: number | null; times: number }[];
    connections: number;
    welcomes: number;
    errors: string[];
}

const agentsOf = new WeakMap<World, Map<string, Agent>>();

/**
 * reviewer A's `sessionAgent`: a real `Session` (07) with a `ModelEditor` under identity `identity`; after its first welcome
 * it edits a cell of its own row every `editEvery` ms (value `<name>:<k>`), and moves its cursor every `presenceEvery` ms
 */
function sessionAgent(w: World, name: string, o: { identity?: string; editEvery: number; start: number; seed: number; row: number; presenceEvery?: number }): Agent {
    let agents = agentsOf.get(w);
    if (!agents) {
        const all = new Map<string, Agent>();
        agents = all;
        agentsOf.set(w, all);
        // one changeset in flight: an entry that carries edit k of an agent stores every earlier edit of it not stored yet
        w.storage.onStored.push((entry, t) => {
            const top = new Map<Agent, number>();
            for (const op of entry.ops as { t: string; cells?: Record<string, Record<string, { c?: { v?: unknown } }>> }[]) {
                if (op.t !== 'cells.set' || !op.cells) continue;
                for (const row of Object.values(op.cells)) {
                    for (const cell of Object.values(row)) {
                        const val = cell?.c?.v;
                        if (typeof val !== 'string') continue;
                        const i = val.lastIndexOf(':');
                        const a = all.get(val.slice(0, i));
                        const e = a?.edits[Number(val.slice(i + 1))];
                        if (!a || !e) continue;
                        e.times++;
                        top.set(a, Math.max(top.get(a) ?? -1, Number(val.slice(i + 1))));
                    }
                }
            }
            for (const [a, k] of top) for (let i = 0; i <= k; i++) if (a.edits[i]!.stored === null) a.edits[i]!.stored = t;
        });
    }
    const random = rng(o.seed);
    const editor = new ModelEditor(book(1, 64, 4));
    let keys = 0;
    const st: Agent = { name, identity: o.identity ?? name, edits: [], connections: 0, welcomes: 0, errors: [] };
    agents.set(name, st);
    const session = new Session({
        unit: 'D',
        editor,
        connect: simConnect(w, 50, () => st.connections++),
        token: st.identity,
        clock: simClock(w.sim),
        random,
        newKey: () => `${name}k${keys++}`,
        firstSeq: () => 1,
    });
    session.on('error', (e) => st.errors.push(`${e.code}${e.fatal ? '!' : ''}`));
    session.on('phase', (p) => {
        if (p === 'live') st.welcomes++;
    });
    let ready = false;
    session.on('ready', () => {
        if (ready) return;
        ready = true;
        if (o.presenceEvery !== undefined) {
            let p = 0;
            const move = () => {
                if (session.phase === 'closed') return;
                session.setPresence({ sel: p++ % 64 });
                w.sim.at(w.sim.t + o.presenceEvery!, move);
            };
            move();
        }
        const edit = () => {
            if (session.phase === 'closed') return;
            const k = st.edits.length;
            if (editor.local(setCell(o.row, k % 4, { c: v(`${name}:${k}`) })) === null) st.edits.push({ at: w.sim.t, stored: null, times: 0 });
            w.sim.at(w.sim.t + o.editEvery, edit);
        };
        edit();
    });
    w.sim.at(o.start, () => session.start());
    return st;
}

/** the longest wait of an agent's edits (the ones not stored yet: until `end`) */
function longestWait(a: Agent, end: number): number {
    let longest = 0;
    for (const e of a.edits) longest = Math.max(longest, (e.stored ?? end) - e.at);
    return longest;
}

interface Case {
    name: string;
    /** H0's cursor: a presence state every so many ms (none: no cursor) */
    presenceEvery?: number;
    /** sessions of the honest user U (each editing every 2 s) */
    tabs?: number;
    /** Z's connections and its append time */
    zConns?: number;
    zL?: number;
    /** every other append */
    L: number;
    /** what H0 stored in the hour before round 21 (reviewer A's and the coordinator's logs), and its connections */
    before?: string;
}

interface Outcome {
    h0: Agent;
    entries: Record<string, number>;
    /** one append of each other identity and one of H0's: what H0's changeset waits for in a pass (REQ-S181 point 6) */
    pass: number;
    longest: number;
    duplicates: number;
    cpu: number;
}

/** an hour of H0 (07 session, pings, a cursor or not) next to U's tabs and Z's busy connections */
async function runCase(c: Case, pausing: boolean, minutes = 60): Promise<Outcome> {
    const cpu0 = threadMs();
    const w = world((who) => (who === 'Z' ? c.zL! : c.L), pausing);
    const h0 = sessionAgent(w, 'H0', { editEvery: 2 * S, start: 1 * S, seed: 1, row: 0, ...(c.presenceEvery !== undefined ? { presenceEvery: c.presenceEvery } : {}) });
    for (let i = 0; i < (c.tabs ?? 0); i++) sessionAgent(w, `U${i}`, { identity: 'U', editEvery: 2 * S, start: 1 * S + 100 + i * 100, seed: 10 + i, row: 1 + i });
    if (c.zConns) busyWriter(w, 'Z', c.zConns, 2 * S);
    const end = minutes * 60 * S;
    await w.sim.run(end);
    const entries: Record<string, number> = {};
    for (const s of w.storage.storedAt) entries[s.who] = (entries[s.who] ?? 0) + 1;
    const pass = (c.zConns ? c.zL! : 0) + ((c.tabs ?? 0) > 0 ? c.L : 0) + c.L;
    const duplicates = [...w.storage.held.values()].filter((n) => n > 1).length + h0.edits.filter((e) => e.times > 1).length;
    return { h0, entries, pass, longest: longestWait(h0, end), duplicates, cpu: threadMs() - cpu0 };
}

function show(c: Case, o: Outcome, how: string): void {
    console.log(
        `${how} ${c.name}: entries by identity ${JSON.stringify(o.entries)}; one pass ${(o.pass / S).toFixed(1)} s; H0 longest wait ${(o.longest / S).toFixed(1)} s, connections ${o.h0.connections}, welcomes ${o.h0.welcomes}, errors [${o.h0.errors.join(',')}]; duplicates ${o.duplicates}; thread CPU ${(o.cpu / S).toFixed(2)} s${c.before ? ` (before round 21: ${c.before})` : ''}`
    );
}

/** what H0 stores at the least: one entry for every two passes (it stores one a pass here), or every two edits (one per 2 s) */
const enough = (o: Outcome, minutes = 60) => Math.floor((minutes * 60 * S) / (2 * Math.max(o.pass, 2 * S)));

const B4: Case[] = [
    { name: 'b4 control: U with one tab, H0 cursor every 500 ms, L 5 s', presenceEvery: 500, tabs: 1, L: 5 * S, before: '360 entries, 1 connection' },
    { name: 'b4 U with two tabs, H0 cursor every 500 ms, L 5 s', presenceEvery: 500, tabs: 2, L: 5 * S, before: '49 entries, 48 connections' },
    { name: 'b4 U with two tabs, H0 cursor every 500 ms, L 10 s', presenceEvery: 500, tabs: 2, L: 10 * S, before: '40 entries, 41 connections' },
    { name: 'b4 U with two tabs, H0 without a cursor, L 10 s', tabs: 2, L: 10 * S, before: '120 entries, 1 connection' },
    { name: 'b4 control: Z one connection 20 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 1, zL: 20 * S, L: 5, before: '180 entries, 1 connection' },
    { name: 'b4 Z two connections 20 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 2, zL: 20 * S, L: 5, before: '31 entries, 31 connections' },
    { name: 'b4 Z two connections 5 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 2, zL: 5 * S, L: 5, before: '49 entries, 48 connections' },
];
const B2: Case[] = [
    { name: 'b2 Z four connections 20 s (pings only), H0 L 5 ms', zConns: 4, zL: 20 * S, L: 5, before: '63 entries, 20 connections' },
    { name: 'b2 Z four connections 25 s (pings only), H0 L 10 s', zConns: 4, zL: 25 * S, L: 10 * S },
];
const C4: Case[] = [
    { name: 'c4 Z two connections 30 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 2, zL: 30 * S, L: 5, before: '24 entries, 25 connections' },
    { name: 'c4 Z two connections 40 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 2, zL: 40 * S, L: 5, before: '30 entries, 31 connections' },
    { name: 'c4 Z two connections 50 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 2, zL: 50 * S, L: 5, before: '18 entries, 37 connections' },
    { name: 'c4 Z two connections 40 s, H0 without a cursor, L 5 ms', zConns: 2, zL: 40 * S, L: 5, before: '60 entries, 31 connections' },
    { name: 'c4 control: Z one connection 40 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 1, zL: 40 * S, L: 5, before: '90 entries, 1 connection' },
    { name: 'c4 U with two tabs, H0 cursor every 500 ms, L 20 s', presenceEvery: 500, tabs: 2, L: 20 * S, before: '30 entries, 31 connections' },
];

describe("R21P-A2 / 06 REQ-S186, REQ-S181: an hour of a 07 session with pings and a cursor next to an identity with several busy connections (reviewer A's b4-presence, b2-pings; the coordinator's c4)", () => {
    for (const c of [...B4, ...B2, ...C4]) {
        it(c.name, async () => {
            const o = await runCase(c, false);
            show(c, o, 'direct');
            expect(o.duplicates, 'nothing stored twice').toBe(0);
            expect(o.h0.errors, "H0's frames refused (REQ-S40) or anything else").toEqual([]);
            expect(o.h0.connections, 'H0 keeps its connection').toBe(1);
            expect(o.longest, "H0's longest wait: one pass and its own batching (an edit made just after a changeset went out waits for it and the next)").toBeLessThanOrEqual(2 * o.pass + 2 * S);
            expect(o.entries.H0 ?? 0, 'H0 stores about one entry a pass').toBeGreaterThanOrEqual(enough(o));
        });
    }
});

describe('R21P-A2 / 06 REQ-S41, REQ-S181 point 6: the same worlds through a transport that pauses reading while a frame is not done', () => {
    for (const c of [...B4, ...B2, ...C4].filter((x) => !x.name.includes('control'))) {
        it(c.name, async () => {
            const o = await runCase(c, true);
            show(c, o, 'pausing');
            expect(o.duplicates, 'nothing stored twice').toBe(0);
            expect(o.h0.errors).toEqual([]);
            // what Peer.message returns for a ping or a presence settles once it is in the room's queue (06 §2.2), so the
            // transport reads on: the same as without the pause
            expect(o.h0.connections, 'H0 keeps its connection').toBe(1);
            expect(o.longest).toBeLessThanOrEqual(2 * o.pass + 2 * S);
            expect(o.entries.H0 ?? 0).toBeGreaterThanOrEqual(enough(o));
        });
    }
});

describe('R21P-A2 / 06 REQ-S186 as a property: random worlds of H0 (07 session), U (1 to 3 tabs), Z (1 to 4 busy connections)', () => {
    const runs = Number(process.env.R21_RUNS ?? 6);
    const first = Number(process.env.R21_FIRST ?? 1);
    it(`${runs} worlds from seed ${first}, 30 simulated minutes each`, async () => {
        const bad: string[] = [];
        let cpu = 0;
        let worst = 0;
        for (let seed = first; seed < first + runs; seed++) {
            const r = rng(seed * 7919);
            const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
            const c: Case = {
                name: `seed ${seed}`,
                ...(r() < 0.75 ? { presenceEvery: pick([100, 200, 500, 1000]) } : {}),
                tabs: pick([0, 1, 2, 3]),
                zConns: pick([0, 1, 2, 3, 4]),
                zL: pick([1, 5, 10, 20, 30, 40]) * S,
                L: pick([5, 1 * S, 5 * S]),
            };
            // one pass under the ack timeout (honest congestion beyond it: REQ-S181 point 7)
            if ((c.zConns ? c.zL! : 0) + 2 * c.L >= ACK - 15 * S) c.zL = 20 * S;
            const pausing = r() < 0.5;
            const o = await runCase(c, pausing, 30);
            cpu += o.cpu;
            // a changeset waits a pass; an edit made just after one went out, that one and the next
            worst = Math.max(worst, o.longest / (2 * o.pass + 2 * S));
            const what = `${c.name} (${pausing ? 'pausing' : 'direct'}; cursor ${c.presenceEvery ?? 'none'}, tabs ${c.tabs}, Z ${c.zConns} × ${(c.zL! / S).toFixed(0)} s, L ${c.L} ms): H0 ${o.entries.H0 ?? 0} entries, ${o.h0.connections} connections, longest ${(o.longest / S).toFixed(1)} s, pass ${(o.pass / S).toFixed(1)} s, errors [${o.h0.errors.join(',')}], duplicates ${o.duplicates}`;
            const ok = o.duplicates === 0 && o.h0.errors.length === 0 && o.longest <= 2 * o.pass + 2 * S && o.h0.connections === 1 && (o.entries.H0 ?? 0) >= enough(o, 30);
            if (!ok) bad.push(what);
        }
        console.log(`property: ${runs} worlds, worst wait ${(worst * 100).toFixed(1)} % of its bound, thread CPU ${(cpu / S).toFixed(2)} s; ${bad.length} bad${bad.length ? `:\n${bad.join('\n')}` : ''}`);
        expect(bad).toEqual([]);
    });
});
