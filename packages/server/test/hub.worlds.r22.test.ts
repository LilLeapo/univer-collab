/**
 * Round 22 of the protocol review (docs/reviews/2026-12-13-r22-triage-protocol.md): worlds of a real Hub and real 07
 * sessions (`Session` with a `ModelEditor`) on a simulated clock, with a storage whose appends take simulated time
 * (hub.worlds.r21.test.ts's world, with readers and three transports). Kept out of the files every mutant of the protocol
 * runs (scripts/mutants.ts), like hub.worlds.r20 and hub.worlds.r21.
 *
 * R22P-A1 (06 REQ-S187, REQ-S188, REQ-S40, REQ-S41, REQ-S186; 05 REQ-P20; 10 LIM-186): since round 21 (REQ-S186) a transport
 * that pauses reading (REQ-S41, serveWebSocket) reads on once a presence or a ping is in the room's queue, and REQ-S40 counted
 * each of them until the room was done with it. A 07 session sends a presence every 100 ms while its cursor moves: once the
 * queue ahead of it stayed busy for longer than about `maxPendingFrames` × 100 ms, the honest session was refused (PROTOCOL
 * "too many frames waiting"), resynced from a snapshot and its unacknowledged edits were discarded (reviewer A's
 * c3-waiting: with `maxPendingFrames` 128 next to one writer whose appends take 15 s, a reader 33 times in 20 minutes, an
 * editing writer 27 times with 553 of 600 edits' operations discarded; with the default limits under honest congestion a
 * reader 10 or 11 times in 30 minutes). Now a presence that comes right after a presence of the same connection still in
 * the queue takes its place (REQ-S187: one place for a run of them, the frame it replaced counts no more), and a presence or
 * a ping lets the next frame through early only while that frame would be let in (REQ-S188).
 *
 * - reviewer A's ten c3-waiting cases (`one`: the transport hands the hub a frame once what `Peer.message` returned for the
 *   one before has settled, A's model of REQ-S41; `direct`: as they come);
 * - REQ-S188: the same world with `maxPendingFrames` 1, 2, 4 and 8 (a pausing transport is never refused; with very low
 *   limits a connection's frames wait for the room as before round 21);
 * - the same honest congestion through a transport that hands over everything it kept at once when it reads again
 *   (`burst`, hub.worlds.r21's), at the default limits (10 LIM-36: a burst read after a long pause is bounded by REQ-S40);
 * - round 21's worlds (reviewer A's b4-presence, b2-pings, the coordinator's c4-presence-extreme) through the `one`
 *   transport: H0 keeps its connection and stores as in the control (R21P-A2 does not come back).
 *
 * Each case prints its numbers and its thread CPU.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Peer, Storage, StoredSnapshot } from '../src/index';
import type { Clock, Connect } from '../../client/src/session';
import { describe, expect, it } from 'vitest';
import { LIMITS, OT_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;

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

/**
 * How a connection's frames reach the hub (06 REQ-S41). `direct`: each as it comes. `one`: while what `Peer.message`
 * returned for a frame has not settled, the frames that come meanwhile wait in the transport, and are handed over one at a
 * time, each once the one before it has settled (reviewer A's model). `burst`: they wait the same, and are handed over all
 * together once it has (hub.worlds.r21's: serveWebSocket reads what the socket buffered in one go when it resumes).
 */
type Transport = 'direct' | 'one' | 'burst';

interface World {
    sim: Sim;
    hub: Hub;
    storage: SlowStorage;
    transport: Transport;
    /** the most frames one connection had handed to the hub whose promise had not settled */
    mostHanded: number;
}

function world(appendTime: (who: string) => number, transport: Transport, maxPendingFrames?: number): World {
    const sim = new Sim();
    const storage = new SlowStorage(sim, appendTime);
    const hub = new Hub({
        storage,
        create: () => book(1, 64, 4),
        // a token `r:<user>` is a reader
        authenticate: (token: string | undefined) => (token === undefined ? null : token.startsWith('r:') ? { user: token.slice(2), role: 'reader' as const } : { user: token, role: 'writer' as const }),
        room: { clientId: (k: string) => k },
        now: () => sim.t,
        ...(maxPendingFrames !== undefined ? { maxPendingFrames } : {}),
    });
    return { sim, hub, storage, transport, mostHanded: 0 };
}

function inbound(w: World, peer: Peer, gone: () => boolean): (raw: string) => void {
    let pending = 0;
    let kept: string[] = [];
    const hand = (raw: string) => {
        pending++;
        w.mostHanded = Math.max(w.mostHanded, pending);
        void peer.message(raw).then(() => {
            pending--;
            if (pending > 0 || kept.length === 0 || gone()) return;
            if (w.transport === 'burst') {
                const now = kept;
                kept = [];
                for (const r of now) hand(r);
            } else hand(kept.shift()!);
        });
    };
    return (raw) => {
        if (gone()) return;
        if (w.transport !== 'direct' && pending > 0) kept.push(raw);
        else hand(raw);
    };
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
    /** each local edit: when it was made, when the entry that carries it was stored, how often */
    edits: { at: number; stored: number | null; times: number }[];
    connections: number;
    welcomes: number;
    /** the error events: code, `!` if fatal, and the message */
    errors: string[];
    resyncs: string[];
    /** operations its resyncs reported discarded */
    discarded: number;
}

const agentsOf = new WeakMap<World, Map<string, Agent>>();

/**
 * a real `Session` (07) with a `ModelEditor` under identity `identity` (a reader: `reader`); after its first welcome it
 * moves its cursor every `presenceEvery` ms and, unless a reader, edits a cell of its own row every `editEvery` ms (value
 * `<name>:<k>`)
 */
function sessionAgent(w: World, name: string, o: { identity?: string; reader?: boolean; editEvery?: number; start: number; seed: number; row: number; presenceEvery?: number }): Agent {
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
    const identity = o.identity ?? name;
    let keys = 0;
    const st: Agent = { name, edits: [], connections: 0, welcomes: 0, errors: [], resyncs: [], discarded: 0 };
    agents.set(name, st);
    const session = new Session({
        unit: 'D',
        editor,
        connect: simConnect(w, 50, () => st.connections++),
        token: o.reader ? `r:${identity}` : identity,
        clock: simClock(w.sim),
        random,
        newKey: () => `${name}k${keys++}`,
        firstSeq: () => 1,
    });
    session.on('error', (e) => st.errors.push(`${e.code}${e.fatal ? '!' : ''} (${e.msg})`));
    session.on('resync', (info) => {
        st.resyncs.push(String(info.reason));
        st.discarded += info.discarded.length;
    });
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
        if (o.reader || o.editEvery === undefined) return;
        const edit = () => {
            if (session.phase === 'closed') return;
            const k = st.edits.length;
            if (editor.local(setCell(o.row, k % 4, { c: v(`${name}:${k}`) })) === null) st.edits.push({ at: w.sim.t, stored: null, times: 0 });
            w.sim.at(w.sim.t + o.editEvery!, edit);
        };
        edit();
    });
    w.sim.at(o.start, () => session.start());
    return st;
}

/** reviewer A's `busyWriter` is not needed here: the other writers are 07 sessions editing every 2 s */

interface Case {
    name: string;
    transport: Transport;
    /** writer identities W0.. (one 07 session each, an edit every 2 s) and their append time */
    writers: number;
    L: number;
    maxPendingFrames?: number;
    /** R0: a reader (default), a writer that does not edit, or one that edits every 2 s */
    r0?: 'reader' | 'idle' | 'editing';
    minutes: number;
}

interface Outcome {
    r0: Agent;
    entries: Record<string, number>;
    duplicates: number;
    mostHanded: number;
    cpu: number;
}

async function runCase(c: Case): Promise<Outcome> {
    const cpu0 = threadMs();
    const w = world(() => c.L, c.transport, c.maxPendingFrames);
    const role = c.r0 ?? 'reader';
    const r0 = sessionAgent(w, 'R0', { reader: role === 'reader', ...(role === 'editing' ? { editEvery: 2 * S } : {}), start: 1 * S, seed: 1, row: 0, presenceEvery: 100 });
    for (let i = 0; i < c.writers; i++) sessionAgent(w, `W${i}`, { editEvery: 2 * S, start: 1 * S + 100 + i * 100, seed: 10 + i, row: 1 + i });
    await w.sim.run(c.minutes * 60 * S);
    const entries: Record<string, number> = {};
    for (const s of w.storage.storedAt) entries[s.who] = (entries[s.who] ?? 0) + 1;
    const duplicates = [...w.storage.held.values()].filter((n) => n > 1).length + r0.edits.filter((e) => e.times > 1).length;
    return { r0, entries, duplicates, mostHanded: w.mostHanded, cpu: threadMs() - cpu0 };
}

function show(c: Case, o: Outcome): void {
    const r = o.r0;
    console.log(
        `${c.name}: entries by identity ${JSON.stringify(o.entries)}; duplicates ${o.duplicates}; most frames handed and unsettled on one connection ${o.mostHanded}; R0 connections ${r.connections}, welcomes ${r.welcomes}, errors [${r.errors.join('; ')}], resyncs [${r.resyncs.join(',')}], operations reported discarded ${r.discarded}; thread CPU ${(o.cpu / S).toFixed(2)} s`
    );
}

const refusedForWaiting = (a: Agent) => a.errors.filter((e) => e.startsWith('PROTOCOL'));

/** reviewer A's c3-waiting, as A wrote them (the numbers in comments: A's, on round 21's code) */
const C3: Case[] = [
    // A: 34 connections, 33 refusals
    { name: "A's c3: one, maxPendingFrames 128, one writer L 15 s, reader R0 cursor", transport: 'one', writers: 1, L: 15 * S, maxPendingFrames: 128, minutes: 20 },
    // A: 20 refusals
    { name: "A's c3: one, maxPendingFrames 256, two writers L 15 s, reader R0 cursor", transport: 'one', writers: 2, L: 15 * S, maxPendingFrames: 256, minutes: 20 },
    // A: 33 refusals
    { name: "A's c3: one, maxPendingFrames 128, one writer L 15 s, idle writer R0 cursor", transport: 'one', writers: 1, L: 15 * S, maxPendingFrames: 128, r0: 'idle', minutes: 20 },
    // A: 27 refusals, 553 of 600 edits' operations discarded, 27 entries stored (round 21's behaviour: 0, 0, 40)
    { name: "A's c3: one, maxPendingFrames 128, one writer L 15 s, editing writer R0 cursor", transport: 'one', writers: 1, L: 15 * S, maxPendingFrames: 128, r0: 'editing', minutes: 20 },
    // A: 11, 10, 10 refusals
    { name: "A's c3: one, default limits, three writers L 40 s, reader R0 cursor", transport: 'one', writers: 3, L: 40 * S, minutes: 30 },
    { name: "A's c3: one, default limits, six writers L 20 s, reader R0 cursor", transport: 'one', writers: 6, L: 20 * S, minutes: 30 },
    { name: "A's c3: one, default limits, eight writers L 15 s, reader R0 cursor", transport: 'one', writers: 8, L: 15 * S, minutes: 30 },
    // A: 0 refusals (the ack timeout holds its presences back), 18 connections
    { name: "A's c3: one, default limits, three writers L 40 s, editing writer R0 cursor", transport: 'one', writers: 3, L: 40 * S, r0: 'editing', minutes: 30 },
    { name: "A's c3 control: one, default limits, one writer L 15 s, reader R0 cursor", transport: 'one', writers: 1, L: 15 * S, minutes: 20 },
    // A: 33 refusals on round 21's code and on round 20's (a transport that does not pause is bound by REQ-S40)
    { name: "A's c3 control: direct, maxPendingFrames 128, one writer L 15 s, reader R0 cursor", transport: 'direct', writers: 1, L: 15 * S, maxPendingFrames: 128, minutes: 20 },
];

describe("R22P-A1 / 06 REQ-S187, REQ-S40: reviewer A's c3-waiting: an honest 07 session with a moving cursor is not refused for its waiting frames", () => {
    for (const c of C3) {
        it(c.name, async () => {
            const o = await runCase(c);
            show(c, o);
            expect(o.duplicates, 'nothing stored twice').toBe(0);
            expect(refusedForWaiting(o.r0), "R0's frames refused (REQ-S40): an honest session").toEqual([]);
            expect(o.r0.resyncs, 'R0 never resyncs').toEqual([]);
            // without congestion beyond the ack timeout R0 keeps its one connection
            if (c.writers * c.L < 60 * S) expect(o.r0.connections, 'R0 keeps its connection').toBe(1);
            // the editing writer stores one entry a pass, as with round 21's behaviour (A: 40)
            if (c.r0 === 'editing' && c.maxPendingFrames === 128) expect(o.entries.R0 ?? 0).toBeGreaterThanOrEqual(38);
        });
    }
});

/** REQ-S188: very low limits, a transport that pauses (A's model); and the same with the default limits (the gate never shuts) */
const GATE: Case[] = [
    ...[1, 2, 4, 8].map((n): Case => ({ name: `one, maxPendingFrames ${n}, one writer L 15 s, reader R0 cursor`, transport: 'one', writers: 1, L: 15 * S, maxPendingFrames: n, minutes: 20 })),
    ...[1, 2, 4, 8].map((n): Case => ({ name: `one, maxPendingFrames ${n}, one writer L 15 s, editing writer R0 cursor`, transport: 'one', writers: 1, L: 15 * S, maxPendingFrames: n, r0: 'editing', minutes: 20 })),
    { name: 'one, maxPendingFrames 8, three writers L 40 s, reader R0 cursor', transport: 'one', writers: 3, L: 40 * S, maxPendingFrames: 8, minutes: 30 },
];

describe('R22P-A1 / 06 REQ-S188, REQ-S41: through a transport that pauses reading, an honest session is never refused for its waiting frames, whatever maxPendingFrames is', () => {
    for (const c of GATE) {
        it(c.name, async () => {
            const o = await runCase(c);
            show(c, o);
            expect(o.duplicates, 'nothing stored twice').toBe(0);
            expect(refusedForWaiting(o.r0), "R0's frames refused (REQ-S40)").toEqual([]);
            expect(o.r0.resyncs, 'R0 never resyncs').toEqual([]);
            expect(o.mostHanded, 'the transport hands one frame at a time').toBe(1);
            // with `maxPendingFrames` 1 each frame waits for the room as before round 21 (the gate is shut): one presence
            // a pass, and a frame the hub waited for counts no more before the transport reads on
            expect(o.r0.connections, 'R0 keeps its connection').toBe(1);
            if (c.r0 === 'editing') expect(o.entries.R0 ?? 0, 'the editing writer stores one entry a pass').toBeGreaterThanOrEqual(38);
        });
    }
});

const BURST: Case[] = [
    { name: 'burst, default limits, three writers L 40 s, reader R0 cursor', transport: 'burst', writers: 3, L: 40 * S, minutes: 30 },
    { name: 'burst, default limits, eight writers L 15 s, reader R0 cursor', transport: 'burst', writers: 8, L: 15 * S, minutes: 30 },
    { name: 'burst, default limits, three writers L 40 s, editing writer R0 cursor', transport: 'burst', writers: 3, L: 40 * S, r0: 'editing', minutes: 30 },
    { name: 'burst, maxPendingFrames 128, one writer L 15 s, reader R0 cursor', transport: 'burst', writers: 1, L: 15 * S, maxPendingFrames: 128, minutes: 20 },
];

describe('R22P-A1 / 06 REQ-S187, 10 LIM-36: a transport that hands over what it kept all at once when it reads again', () => {
    for (const c of BURST) {
        it(c.name, async () => {
            const o = await runCase(c);
            show(c, o);
            expect(o.duplicates, 'nothing stored twice').toBe(0);
            expect(refusedForWaiting(o.r0), "R0's frames refused (REQ-S40)").toEqual([]);
            expect(o.r0.resyncs).toEqual([]);
        });
    }
});

// ---- round 21's worlds (R21P-A2 must not come back) through the transport that hands one frame at a time ----

/** reviewer A's `busyWriter`: `conns` connections of `name`, each sending a fresh changeset as soon as the last is acknowledged */
function busyWriter(w: World, name: string, conns: number, start: number): void {
    const ow = 50;
    for (let i = 0; i < conns; i++) {
        let seq = 0;
        let rev = 0;
        const key = `${name}c${i}`;
        let connNo = 0;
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
            const submit = () => send(JSON.stringify({ type: 'submit', seq, base: rev, ops: [setCell(63, i % 4, { c: v(`${key}x${seq}`) })] }));
            const onFrame = (f: { type: string; rev?: number; seq?: number }) => {
                if (f.type === 'welcome' || f.type === 'op' || f.type === 'ack') rev = f.rev ?? rev;
                if (done) return;
                if (f.type === 'welcome') {
                    if (seq === 0) seq = 1;
                    else if ((f.seq ?? 0) >= seq) seq++;
                    submit();
                } else if (f.type === 'ack' && f.seq === seq) {
                    seq++;
                    submit();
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
            send(JSON.stringify({ type: 'hello', v: 7, ot: OT_VERSION, unit: 'D', key, conn: ++connNo, token: name }));
        };
        w.sim.at(start + i, visit);
    }
}

interface Case21 {
    name: string;
    presenceEvery?: number;
    tabs?: number;
    zConns?: number;
    zL?: number;
    L: number;
}

const R21: Case21[] = [
    { name: 'b4 U with two tabs, H0 cursor every 500 ms, L 5 s', presenceEvery: 500, tabs: 2, L: 5 * S },
    { name: 'b4 Z two connections 20 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 2, zL: 20 * S, L: 5 },
    { name: 'b2 Z four connections 20 s (pings only), H0 L 5 ms', zConns: 4, zL: 20 * S, L: 5 },
    { name: 'c4 Z two connections 50 s, H0 cursor every 200 ms, L 5 ms', presenceEvery: 200, zConns: 2, zL: 50 * S, L: 5 },
    { name: 'c4 U with two tabs, H0 cursor every 500 ms, L 20 s', presenceEvery: 500, tabs: 2, L: 20 * S },
];

describe("R22P-A1 / 06 REQ-S186: round 21's worlds through the transport that hands one frame at a time (H0 keeps its connection, R21P-A2 does not come back)", () => {
    for (const c of R21) {
        it(c.name, async () => {
            const cpu0 = threadMs();
            const w = world((who) => (who === 'Z' ? c.zL! : c.L), 'one');
            const h0 = sessionAgent(w, 'H0', { editEvery: 2 * S, start: 1 * S, seed: 1, row: 0, ...(c.presenceEvery !== undefined ? { presenceEvery: c.presenceEvery } : {}) });
            for (let i = 0; i < (c.tabs ?? 0); i++) sessionAgent(w, `U${i}`, { identity: 'U', editEvery: 2 * S, start: 1 * S + 100 + i * 100, seed: 10 + i, row: 1 + i });
            if (c.zConns) busyWriter(w, 'Z', c.zConns, 2 * S);
            const end = 60 * 60 * S;
            await w.sim.run(end);
            const entries: Record<string, number> = {};
            for (const s of w.storage.storedAt) entries[s.who] = (entries[s.who] ?? 0) + 1;
            const pass = (c.zConns ? c.zL! : 0) + ((c.tabs ?? 0) > 0 ? c.L : 0) + c.L;
            let longest = 0;
            for (const e of h0.edits) longest = Math.max(longest, (e.stored ?? end) - e.at);
            const duplicates = [...w.storage.held.values()].filter((n) => n > 1).length + h0.edits.filter((e) => e.times > 1).length;
            console.log(`one ${c.name}: entries by identity ${JSON.stringify(entries)}; one pass ${(pass / S).toFixed(1)} s; H0 longest wait ${(longest / S).toFixed(1)} s, connections ${h0.connections}, errors [${h0.errors.join('; ')}]; duplicates ${duplicates}; thread CPU ${((threadMs() - cpu0) / S).toFixed(2)} s`);
            expect(duplicates).toBe(0);
            expect(h0.errors).toEqual([]);
            expect(h0.connections, 'H0 keeps its connection').toBe(1);
            expect(longest).toBeLessThanOrEqual(2 * pass + 2 * S);
            expect(entries.H0 ?? 0, 'H0 stores about one entry a pass').toBeGreaterThanOrEqual(Math.floor((60 * 60 * S) / (2 * Math.max(pass, 2 * S))));
        });
    }
});

void LIMITS;
