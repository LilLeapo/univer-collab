/**
 * Round 23 of the protocol review (docs/reviews/2026-12-14-r23-triage-protocol.md), R23P-A1: reviewer A's b1-merge-prop
 * (`.review-scratch/r23-protocol-a/b1-merge-prop.test.ts`), the property test of round 22's REQ-S187 and REQ-S188, taken into
 * the project unchanged but for its imports and its run count (HUB_R23_RUNS, default 400, as A's; A also ran 3 000). It is the
 * property behind 06 REQ-S189: a presence's count goes to its place (one record), and nothing of a merged frame stays.
 *
 * Random worlds at the hub's level: a real Hub; a storage whose appends (and snapshots) wait until the world lets them go,
 * and are sometimes refused (the room stops and reloads); four member connections (writers of two identities, two
 * connections of one of them, and a reader) plus an observer reader that sends nothing. Each step one of: a presence (a state
 * numbered by one counter for the whole world), a ping, a submit, a second hello on the same connection, a close, or a new
 * connection with the same key and a higher number; the storage lets one call go; the world yields. Connections pause
 * (REQ-S41: the next frame once the promise for the one before has settled) or not; `maxFrameChars` 3 000,
 * `maxPendingFrames` 1, 2, 3, 4, 8 or the default, `maxPendingChars` the default (6 000), 3 000, 3 050, 3 200 or 3 400.
 *
 * Checked at the end of each world (everything let go, the hub idle):
 *   P1 the observer hears each connection's states in the order it sent them; O1 its states and committed entries too;
 *   P2 the observer's last state of each connection still a member that sent one is the last it sent;
 *   P3 per key, no state of an older connection after a state of a newer one;
 *   P4 the rooms keep nothing for gone work (`lastPresence`, `turns`, `joining` empty);
 *   P5 REQ-S40's counts are back to 0: every live connection takes as many pings handed at once as REQ-S40 takes from a
 *      connection with nothing waiting;
 *   P6 a connection that pauses is never refused for waiting (REQ-S188 point 1).
 * A world, not a point test: it is not a killer in scripts/mutants.ts (hub.r23.test.ts is).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Identity, Peer, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../src/index';

const tick = () => new Promise<void>((r) => setImmediate(r));

/** reviewer A's world23.ts: xorshift32 */
function rng(seed: number) {
    let s = seed >>> 0 || 1;
    const next = () => {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        return s / 4294967296;
    };
    return { next, int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)), pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! };
}

class GateStorage extends MemoryStorage {
    readonly waiting: { go: () => void }[] = [];
    refuse = 0;
    override async append(unit: string, entry: Entry) {
        await new Promise<void>((r) => this.waiting.push({ go: r }));
        if (this.refuse > 0) {
            this.refuse--;
            throw new Error('refused');
        }
        return super.append(unit, entry);
    }
    override async saveSnapshot(unit: string, s: StoredSnapshot) {
        await new Promise<void>((r) => this.waiting.push({ go: r }));
        return super.saveSnapshot(unit, s);
    }
    release(i: number) {
        const w = this.waiting.splice(i % this.waiting.length, 1)[0];
        w?.go();
    }
}

interface C {
    id: number;
    key: string;
    token: string;
    number: number;
    peer: Peer;
    closedByHub: boolean;
    closedByMe: boolean;
    pausing: boolean;
    busy: boolean;
    queue: string[];
    errors: string[];
    seq: number;
    rev: number;
    /** states this connection sent, in order */
    sent: number[];
    /** what it sent, in order: `P<n>` for a state, `S<seq>` for a submit */
    log: string[];
    /** index in the observer's frames of this connection's last welcome */
    welcomed: boolean;
}

const stats = { p2checks: 0, sent: 0, heard: 0, lastMerged: 0 };

async function world(seed: number): Promise<string[]> {
    // the seed mixed and the first draws dropped: xorshift's first outputs for small seeds are all small (every world of my
    // first runs had maxPendingFrames 1)
    const r = rng((Math.imul(seed + 1, 2654435761) ^ 0x9e3779b9) >>> 0);
    for (let i = 0; i < 8; i++) r.next();
    const maxPendingFrames = r.pick([1, 2, 3, 4, 8, undefined]);
    const maxPendingChars = r.pick([undefined, undefined, 3000, 3050, 3200, 3400]);
    const storage = new GateStorage();
    const authenticate = (token: unknown) => ({ user: String(token).replace(/^r:/, ''), role: String(token).startsWith('r:') ? 'reader' : 'writer' }) as Identity;
    const hub = new Hub({ storage, create: () => book(1, 8, 4), authenticate, room: { clientId: (k: string) => k }, maxFrameChars: 3000, ...(maxPendingFrames !== undefined ? { maxPendingFrames } : {}), ...(maxPendingChars !== undefined ? { maxPendingChars } : {}) });
    const faults: string[] = [];
    let ids = 0;
    let numbers = 0;
    let state = 0;
    /** state number -> connection id */
    const owner = new Map<number, number>();
    const obsFrames: Record<string, unknown>[] = [];
    const all: C[] = [];
    const deliver = (c: C, raw: string) => {
        c.busy = true;
        void c.peer.message(raw).then(() => {
            c.busy = false;
            if (c.pausing && c.queue.length > 0) deliver(c, c.queue.shift()!);
        });
    };
    const send = (c: C, raw: string) => {
        if (c.closedByMe) return;
        if (!c.pausing) return void c.peer.message(raw);
        if (c.busy) c.queue.push(raw);
        else deliver(c, raw);
    };
    const open = (key: string, token: string, pausing: boolean): C => {
        const c: C = { id: ids++, key, token, number: ++numbers, peer: undefined as unknown as Peer, closedByHub: false, closedByMe: false, pausing, busy: false, queue: [], errors: [], seq: 0, rev: 0, sent: [], log: [], welcomed: false };
        c.peer = hub.accept({
            send: (raw) => {
                const f = JSON.parse(raw) as Record<string, unknown>;
                if (f.type === 'error') c.errors.push(`${String(f.code)} ${String(f.msg)}`);
                if (f.type === 'welcome') {
                    c.welcomed = true;
                    c.rev = f.rev as number;
                    c.seq = Math.max(c.seq, f.seq as number);
                }
                if (f.type === 'op' || f.type === 'ack') c.rev = Math.max(c.rev, f.rev as number);
            },
            close: () => {
                c.closedByHub = true;
                void c.peer.closed();
            },
        });
        all.push(c);
        send(c, JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: c.number, token }));
        return c;
    };
    // the observer (it comes back when a stop disconnects it; a welcome's peers count as heard)
    let obsNumber = 1;
    let obsRev = 0;
    let obsClosed = false;
    const openObserver = async () => {
        obsClosed = false;
        const peer: Peer = hub.accept({
            send: (raw) => {
                const f = JSON.parse(raw) as Record<string, unknown>;
                if (f.type === 'welcome') obsRev = f.rev as number;
                if (f.type === 'op') obsRev = Math.max(obsRev, f.rev as number);
                if (f.type === 'welcome') for (const p of f.peers as { client: string; state: unknown }[]) obsFrames.push({ type: 'presence', client: p.client, state: p.state, fromWelcome: true });
                else obsFrames.push(f);
            },
            close: () => {
                obsClosed = true;
                void peer.closed();
            },
        });
        await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'obs', conn: obsNumber++, token: 'r:O' }));
    };
    await openObserver();
    const pausing = r.next() < 0.6;
    const live: C[] = [open('ka', 'A', pausing), open('kb', 'A', pausing), open('kc', 'B', pausing), open('kr', 'r:R', pausing)];
    for (let i = 0; i < 10; i++) await tick();
    const steps = r.int(20, 80);
    for (let s = 0; s < steps; s++) {
        const c = live[r.int(0, live.length - 1)]!;
        const x = r.next();
        if (x < 0.4) {
            const n = ++state;
            owner.set(n, c.id);
            if (!c.closedByMe && !c.closedByHub) c.sent.push(n);
            c.log.push(`P${n}`);
            send(c, JSON.stringify({ type: 'presence', state: { x: n } }));
        } else if (x < 0.5) send(c, JSON.stringify({ type: 'ping', t: s }));
        else if (x < 0.62) {
            if (!c.token.startsWith('r:')) {
                const seq = ++c.seq;
                c.log.push(`S${seq}`);
                send(c, JSON.stringify({ type: 'submit', seq, base: c.rev, ops: [setCell(r.int(0, 7), r.int(0, 3), { c: v(`${c.key}${seq}`) })] }));
            }
        } else if (x < 0.66) send(c, JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: c.key, conn: c.number, token: c.token }));
        else if (x < 0.7) {
            // close and come back on a new connection (same key, higher number), or replace without closing
            const replaceOnly = r.next() < 0.5;
            if (!replaceOnly) {
                c.closedByMe = true;
                void c.peer.closed();
            }
            const n = open(c.key, c.token, c.pausing);
            n.seq = c.seq;
            n.rev = c.rev;
            live[live.indexOf(c)] = n;
        } else if (x < 0.85) {
            if (storage.waiting.length > 0) {
                if (r.next() < 0.08) storage.refuse = 1;
                storage.release(r.int(0, 99));
            }
        } else {
            const k = r.int(1, 3);
            for (let i = 0; i < k; i++) await tick();
        }
        if (obsClosed) await openObserver();
        // a fresh connection for one that the hub closed (its session would reconnect)
        for (let i = 0; i < live.length; i++) {
            const d = live[i]!;
            if (d.closedByHub && !d.closedByMe && r.next() < 0.5) {
                d.closedByMe = true;
                const n = open(d.key, d.token, d.pausing);
                n.seq = d.seq;
                n.rev = d.rev;
                live[i] = n;
            }
        }
    }
    const letGo = async () => {
        for (let round = 0; round < 400; round++) {
            await tick();
            if (storage.waiting.length > 0) storage.release(0);
            else if (round > 20) break;
        }
        await hub.idle();
        for (let i = 0; i < 20; i++) await tick();
        if (obsClosed) {
            await openObserver();
            await hub.idle();
            for (let i = 0; i < 20; i++) await tick();
        }
    };
    await letGo();
    // the end: a fresh writer of its own identity, whose first changeset (seq 1, base 0) is sure to reach the storage and wait
    // there, and every live connection sends three states in a row behind it (so that the last state of each is one merged
    // into a place: P2 then checks the merging)
    if (storage.refuse > 0) storage.refuse = 0;
    const endFrames: string[] = [];
    const endPeer = hub.accept({ send: (raw) => void endFrames.push(raw), close: () => {} });
    await endPeer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'kend', conn: 1, token: 'E' }));
    void endPeer.message(JSON.stringify({ type: 'submit', seq: 1, base: obsRev, ops: [setCell(7, 3, { c: v('end') })] }));
    for (let i = 0; i < 5; i++) await tick();
    if (storage.waiting.length === 0) faults.push(`harness: the end writer's changeset is not waiting in the storage: ${endFrames.slice(-2).join(' ')}`);
    for (const c of live) {
        for (let k = 0; k < 3; k++) {
            const n = ++state;
            owner.set(n, c.id);
            if (!c.closedByMe && !c.closedByHub) c.sent.push(n);
            c.log.push(`P${n}`);
            send(c, JSON.stringify({ type: 'presence', state: { x: n } }));
        }
    }
    await tick();
    if (process.env.HUB_R23_DEBUG) console.log(`seed ${seed} end: waiting ${storage.waiting.length}; live ${live.map((c) => `${c.key}#${c.number} closedByHub ${c.closedByHub} closedByMe ${c.closedByMe} busy ${c.busy} queue ${c.queue.length} sent ${c.sent.slice(-3).join(',')} errors ${c.errors.join(';')}`).join(' | ')}`);
    await letGo();
    if (process.env.HUB_R23_DEBUG) console.log(`seed ${seed} heard: ${obsFrames.filter((f) => f.type === 'presence').slice(-12).map((f) => `${String(f.client)}:${JSON.stringify(f.state)}`).join(' ')}`);
    // P6
    for (const c of all) if (c.pausing) for (const e of c.errors) if (e.includes('waiting')) faults.push(`P6 pausing connection ${c.key}#${c.number} refused: ${e}`);
    // P1, P3 from the observer's frames
    const lastOf = new Map<number, number>();
    const leftAt = new Map<string, number>();
    obsFrames.forEach((f, i) => {
        if (f.type !== 'presence') return;
        if (f.leave) {
            leftAt.set(f.client as string, i);
            return;
        }
        const st = f.state as { x?: number } | null;
        if (!st || typeof st.x !== 'number') return;
        const id = owner.get(st.x)!;
        const prev = lastOf.get(id);
        if (prev !== undefined && prev >= st.x) faults.push(`P1 connection ${id}: state ${st.x} heard after ${prev}`);
        lastOf.set(id, st.x);
    });
    // P3: per key, no state of an older connection after a state of a newer one (the newer joined after the older was
    // replaced or gone; a state of the older merged before the newer's join is heard before it, REQ-S187 point 2)
    const newestOf = new Map<string, number>();
    for (const f of obsFrames) {
        if (f.type !== 'presence' || f.leave) continue;
        const st = f.state as { x?: number } | null;
        if (!st || typeof st.x !== 'number') continue;
        const c = all.find((d) => d.id === owner.get(st.x!))!;
        const newest = newestOf.get(c.key) ?? -1;
        if (c.id < newest) faults.push(`P3 state ${st.x} of ${c.key}#${c.number} (connection ${c.id}) heard after a state of connection ${newest} of the same key`);
        newestOf.set(c.key, Math.max(newest, c.id));
    }
    // O1: per connection, what the observer heard of it (states and committed entries) in the order the connection sent it
    const where = new Map<string, { id: number; i: number }>();
    for (const c of all) c.log.forEach((item, i) => where.set(item.startsWith('S') ? `${c.key} ${item}` : item, { id: c.id, i }));
    const lastIndex = new Map<number, { i: number; item: string }>();
    for (const f of obsFrames) {
        let item: string | undefined;
        if (f.type === 'op') item = `${String(f.client)} S${String(f.seq)}`;
        else if (f.type === 'presence' && !f.leave && !f.fromWelcome) {
            const st = f.state as { x?: number } | null;
            if (st && typeof st.x === 'number') item = `P${st.x}`;
        }
        if (item === undefined) continue;
        const w = where.get(item);
        if (!w) continue;
        const prev = lastIndex.get(w.id);
        if (prev && prev.i >= w.i) faults.push(`O1 connection ${w.id}: ${item} (sent #${w.i}) heard after ${prev.item} (sent #${prev.i})`);
        lastIndex.set(w.id, { i: w.i, item });
    }
    // P2: members still open that sent states: the observer's last state of their key is their last state
    for (const c of live) {
        if (c.closedByHub || c.closedByMe || c.sent.length === 0) continue;
        stats.p2checks++;
        if (!obsFrames.some((f) => f.type === 'presence' && !f.fromWelcome && (f.state as { x?: number } | null)?.x === c.sent.at(-1))) stats.lastMerged++;
        let last: number | undefined;
        for (const f of obsFrames) if (f.type === 'presence' && f.client === c.key && !f.leave) last = (f.state as { x?: number } | null)?.x;
        if (last !== c.sent.at(-1)) faults.push(`P2 ${c.key}#${c.number}: the observer's last state ${String(last)}, sent last ${String(c.sent.at(-1))}`);
    }
    stats.sent += state;
    stats.heard += obsFrames.filter((f) => f.type === 'presence' && !f.leave && !f.fromWelcome && (f.state as { x?: number } | null)?.x !== undefined).length;
    // P4
    const rooms = (hub as unknown as { rooms: Map<string, Promise<unknown>> }).rooms;
    for (const p of rooms.values()) {
        const room = (await p) as { lastPresence: Map<unknown, unknown>; turns: Map<unknown, unknown>; joining: Map<unknown, unknown> } | null;
        if (!room) continue;
        if (room.lastPresence.size || room.turns.size || room.joining.size) faults.push(`P4 room keeps lastPresence ${room.lastPresence.size}, turns ${room.turns.size}, joining ${room.joining.size}`);
    }
    // P5
    // as many pings as REQ-S40 takes from a connection with nothing waiting: maxPendingFrames, and no more characters than
    // maxPendingChars (the first is always taken)
    const pingText = (i: number) => JSON.stringify({ type: 'ping', t: 9e6 + (i % 10) });
    const most = Math.max(1, Math.min(maxPendingFrames ?? 1024, Math.floor((maxPendingChars ?? 6000) / pingText(0).length)));
    for (const c of live) {
        if (c.closedByHub || c.closedByMe) continue;
        const before = c.errors.length;
        for (let i = 0; i < most; i++) void c.peer.message(pingText(i));
        await tick();
        if (c.errors.length > before) faults.push(`P5 ${c.key}#${c.number} refused ${c.errors.slice(before).join('; ')} for ${most} pings at once`);
    }
    await hub.idle();
    return faults.map((f) => `seed ${seed} (maxPendingFrames ${String(maxPendingFrames)}, maxPendingChars ${String(maxPendingChars)}, ${pausing ? 'pausing' : 'direct'}): ${f}`);
}

const RUNS = Number(process.env.HUB_R23_RUNS ?? 400);
const FIRST = Number(process.env.HUB_R23_FIRST ?? 0);

describe('R23P-A1 / 06 REQ-S189, REQ-S187, REQ-S188, REQ-S186, REQ-S40, REQ-S15, REQ-S181 point 4: merged presence and the hand-on at random (reviewer A\'s b1-merge-prop)', () => {
    it(`${RUNS} worlds from seed ${FIRST}`, async () => {
        const faults: string[] = [];
        let worlds = 0;
        for (let s = FIRST; s < FIRST + RUNS; s++) {
            faults.push(...(await world(s)));
            worlds++;
            await tick();
        }
        console.log(`${worlds} worlds${process.env.UC_MUTANT ? ' [UC_MUTANT set]' : ''} (P2 checked ${stats.p2checks} connections, ${stats.lastMerged} of them with a last state the observer did not hear as a broadcast; states sent ${stats.sent}, heard by the observer ${stats.heard}); ${faults.length} faults${faults.length ? `:\n${faults.slice(0, 40).join('\n')}` : ''}`);
        expect(faults).toEqual([]);
    }, 1_200_000);
});
