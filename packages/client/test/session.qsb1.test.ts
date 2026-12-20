/**
 * QSB1 (spec review round 2, reviewer B; ruled a livelock by the coordinator): with a slow uplink the session resent one
 * changeset for ever and said nothing. 07 REQ-C12 gives the connection up when the changeset in flight is not answered
 * ACK_TIMEOUT_MS after its send, REQ-C11 when a ping is not answered PING_TIMEOUT_MS after it; REQ-C49 (R7P-A3) did not
 * count such a send, so MAX_SENDS and the `undeliverable` report (REQ-C24) were never reached that way. A frame that
 * needs longer than the timeouts to arrive whole never arrived: every connection was given up before it did, and a
 * healthy server never closed one (a transport whose peer answers its pings between the fragments of a long message is
 * not cut, 06 REQ-S41; the transport's side is pinned in packages/server/test/ws.qsb1.test.ts). Every later edit waited
 * behind it, with no event (08 INV-10).
 *
 * 07 REQ-C102: the session's own give-ups of the connection that carried the changeset are counted apart (`timeouts`);
 * with each one it waits twice as long for the changeset and through silence (60, 120, 240, 480 s for the changeset;
 * 45, 90, 180, 360 s of silence), and after the fourth the changeset is given up (`undeliverable`) at its next send. So a
 * slow but working uplink commits (a frame of up to six minutes), and a changeset no connection delivers is reported
 * within 960 s of waiting on the connections that carried it, plus the reconnections.
 *
 * The worlds: the real Hub, Room and Session on the testkit's network and a fake clock. Session A's uplink delivers its
 * frames whole and in order (head of line: a ping waits behind the frame before it); a submit longer than BIG characters
 * needs `upload` seconds, everything else none; what is on its way on a connection the session gives up is lost (B's
 * `slow-uplink` probe). Variants: the server's transport checks the connection every 45 s (06 REQ-S41's idle check: a
 * connection with no whole message and no pong since the last check is cut) and the peer answers the transport's pings
 * between the fragments of the long message, so it is never cut (`fragments`, the coordinator's probe); the same check
 * where the answer waits behind the whole frame (B's `slow-uplink-ws` model: the server cuts, and the cuts count,
 * REQ-C24); another member edits every 5 s, so frames keep arriving and only the changeset's own timeout runs (`busy`).
 */
import type { Op } from '@univer-collab/ot';
import type { Link } from '../../testkit/src/net';
import type { Phase, ResyncInfo } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { ModelEditor, Session } from '../src/index';

const S = 1000;
/** a submit longer than this is the slow one */
const BIG = 5_000;
/** the transport's idle check, every PING_TIMEOUT_MS (serveWebSocket's default) */
const IDLE_S = 45;
/** never, as far as these runs go */
const NEVER = 1_000_000;
/**
 * REQ-C102: what the session waits on the connections that carried a changeset before it gives it up: 60 + 120 + 240 +
 * 480 s, and a heartbeat (15 s) for each check to come round
 */
const WAITED_MOST = 900 + 4 * 15;

/** a paste of rows × cols cells into the top left of the sheet (about 21 000 characters for 20 × 40) */
function paste(rows: number, cols: number, tag = 'pasted'): Op {
    const cells: Record<number, Record<number, unknown>> = {};
    for (let r = 0; r < rows; r++) {
        const row: Record<number, unknown> = {};
        for (let c = 0; c < cols; c++) row[c] = { c: v(`${tag} ${r} ${c}`) };
        cells[r] = row;
    }
    return { t: 'cells.set', sheet: 's1', cells } as unknown as Op;
}

type Idle = 'none' | 'fragments' | 'whole';

function world(upload: number, opts: { idle?: Idle; busy?: boolean } = {}) {
    const idle = opts.idle ?? 'none';
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 40, 60), room: { clientId: (key) => key }, now: () => clock.t });
    const net = new Net(hub);
    const member = (name: string) => {
        let n = 0;
        const editor = new ModelEditor(emptyBook());
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
        return { editor, session };
    };
    const { editor, session } = member('A');
    const other = opts.busy ? member('B') : null;
    const resyncs: (ResyncInfo & { at: number })[] = [];
    session.on('resync', (i) => resyncs.push({ ...i, at: clock.t }));
    /** when each connection of A was given up or closed (it went offline) */
    const offline: number[] = [];
    session.on('phase', (p: Phase) => {
        if (p === 'offline') offline.push(clock.t);
    });

    // A's uplink: the frame at the head of a link, and when it has arrived whole; when the link is free again
    const head = new Map<Link, { frame: string; at: number }>();
    const free = new Map<Link, number>();
    /** the server's transport: whether a whole message (or a pong) came on a link since its last idle check */
    const alive = new Map<Link, boolean>();
    const counts = { cuts: 0, longSends: 0, longArrived: 0 };
    const pump = async () => {
        for (let guard = 0; guard < 10_000; guard++) {
            let moved = false;
            for (const link of net.live()) {
                while (await net.stepDown(link)) moved = true;
                if (link.name !== 'A') {
                    while (await net.stepUp(link)) moved = true;
                    continue;
                }
                const frame = link.up[0];
                if (frame === undefined) continue;
                let h = head.get(link);
                if (h === undefined || h.frame !== frame) {
                    const long = frame.startsWith('{"type":"submit"') && frame.length > BIG;
                    if (long) counts.longSends++;
                    h = { frame, at: Math.max(free.get(link) ?? 0, clock.t) + (long ? upload * S : 0) };
                    head.set(link, h);
                }
                if (h.at > clock.t) continue;
                if (h.frame.length > BIG) counts.longArrived++;
                free.set(link, h.at);
                head.delete(link);
                alive.set(link, true); // a whole message reached the server
                if (await net.stepUp(link)) moved = true;
            }
            if (!moved) return;
        }
        throw new Error('the network does not come to rest');
    };
    const idleCheck = async () => {
        for (const link of net.live('A')) {
            // the peer answers the transport's ping between two fragments of the long message (RFC 6455 §5.4, §5.5)
            if (idle === 'fragments') alive.set(link, true);
            if (alive.get(link) === false) {
                counts.cuts++;
                alive.delete(link);
                await net.cut(link);
                continue;
            }
            alive.set(link, false);
        }
    };
    let seconds = 0;
    let edits = 0;
    const second = async () => {
        clock.advance(S);
        seconds++;
        if (idle !== 'none' && seconds % IDLE_S === 0) await idleCheck();
        if (other && seconds % 5 === 0) expect(other.editor.local(setCell(30, edits++ % 60, { c: v(`b${edits}`) }))).toBe(null);
        await pump();
    };
    const start = async () => {
        session.start();
        other?.session.start();
        await pump();
        for (let i = 0; i < 3; i++) await second();
        expect(session.phase).toBe('live');
    };
    /** A pastes; time runs until the paste is acknowledged or reported, at most `limit` seconds */
    const pasteAndWait = async (op: Op, limit: number) => {
        const acked = session.stats.acked;
        const connects = session.stats.connects;
        expect(editor.local(op)).toBe(null);
        await pump();
        const t0 = clock.t;
        for (let i = 0; i < limit && session.stats.acked === acked && resyncs.length === 0; i++) await second();
        return { committed: session.stats.acked > acked, after: (clock.t - t0) / S, connections: session.stats.connects - connects, t0 };
    };
    return { clock, hub, net, editor, session, resyncs, offline, counts, start, pasteAndWait, second };
}

/**
 * One writer, and a hub that drops the frames `swallow` picks before it sees them and closes the connection on the frames
 * `close` picks (as in session.r7.test.ts)
 */
function picky() {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: { clientId: (key) => key }, now: () => clock.t });
    const state = { swallow: (_raw: string, _conn: object) => false, close: (_raw: string) => false, swallowed: 0, closed: 0 };
    const accept = hub.accept.bind(hub);
    hub.accept = (sink) => {
        const peer = accept(sink);
        const conn = {};
        return {
            message: async (raw) => {
                if (typeof raw === 'string' && state.swallow(raw, conn)) {
                    state.swallowed++;
                    return;
                }
                if (typeof raw === 'string' && state.close(raw)) {
                    state.closed++;
                    sink.close();
                    return;
                }
                return peer.message(raw);
            },
            closed: () => peer.closed(),
        };
    };
    const net = new Net(hub);
    const editor = new ModelEditor(emptyBook());
    let n = 0;
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => (n++ === 0 ? 'A' : `A#${n}`), firstSeq: () => 0 });
    const resyncs: ResyncInfo[] = [];
    session.on('resync', (i) => resyncs.push(i));
    session.start();
    const run = async (seconds: number) => {
        for (let i = 0; i < seconds; i++) {
            clock.advance(S);
            await net.settle();
        }
    };
    return { clock, hub, net, editor, session, resyncs, state, run };
}

const isSubmit = (raw: string) => raw.startsWith('{"type":"submit"');
const isHello = (raw: string) => raw.startsWith('{"type":"hello"');

/** REQ-C102: the give-ups of the connections that carried the changeset, k = 0, 1, …: each after at most 2^k × 60 s and a heartbeat */
function expectStretched(offline: number[], t0: number, silent: boolean) {
    let from = t0;
    offline.forEach((t, k) => {
        const waited = (t - from) / S;
        // given up by the silence (45 × 2^k after a ping sent at most a heartbeat after the send) or by the ack timeout
        expect(waited, `connection ${k + 1}`).toBeGreaterThan((silent ? 45 : 60) * 2 ** k);
        expect(waited, `connection ${k + 1}`).toBeLessThanOrEqual(60 * 2 ** k + 15 + 1);
        from = t;
    });
}

describe('QSB1 / REQ-C102: a changeset no connection delivers in time is waited for longer each time, and reported after the fourth', () => {
    it('QSB1 (reviewer B\'s world): a healthy server, no transport cut, a paste whose frame needs 100 s to arrive whole: committed on the second connection (it was: a new connection every 60 to 75 s, for ever, no event)', async () => {
        const w = world(100);
        await w.start();
        const r = await w.pasteAndWait(paste(20, 40), 1200);
        expect(r.committed, `neither committed nor reported in ${r.after} s (${r.connections} connections)`).toBe(true);
        expect(w.resyncs).toEqual([]);
        expect(r.connections, 'one connection given up (60 to 75 s), the next one waited for it').toBe(1);
        expect(r.after).toBeLessThanOrEqual(75 + 100 + 2);
        expect(w.counts).toEqual({ cuts: 0, longSends: 2, longArrived: 1 });
        expectStretched(w.offline, r.t0, true);
        await w.second();
        expect(w.session.settled).toBe(true);
        expect(w.editor.digest()).toBe((await w.hub.peek('doc'))!.digest());
    });

    it('QSB1 (reviewer B\'s world): frames that need 30, 50 or 70 s: committed on the first connection, as before (the 70 s frame is in before the heartbeat that would give up)', async () => {
        for (const upload of [30, 50, 70]) {
            const w = world(upload);
            await w.start();
            const r = await w.pasteAndWait(paste(20, 40), 1200);
            expect(r.committed, `${upload} s`).toBe(true);
            expect(r.connections, `${upload} s`).toBe(0);
            expect(w.resyncs).toEqual([]);
        }
    });

    it('QSB1 / REQ-C102: an uplink that never delivers the frame: sent on four connections, given up after 45 to 75, 90 to 135, 180 to 255 and 360 to 495 s, then reported undeliverable with the paste discarded, within 960 s of waiting (it was: no event for ever)', async () => {
        const w = world(NEVER);
        await w.start();
        const op = paste(20, 40);
        const r = await w.pasteAndWait(op, 1500);
        expect(w.resyncs.map((x) => x.reason), `nothing in ${r.after} s (${r.connections} connections)`).toEqual(['undeliverable']);
        expect(w.resyncs[0]!.detail).toBe('changeset 1 could not be delivered: no answer on 4 connections');
        expect(w.resyncs[0]!.discarded).toEqual([op]);
        expect(w.resyncs[0]!.uncertain).toEqual([]);
        expect(r.committed).toBe(false);
        expect(w.counts.longSends, 'sent four times').toBe(4);
        expect(w.offline.length, 'four connections given up').toBe(4);
        expectStretched(w.offline, r.t0, true);
        expect(r.after, 'reported within the waits and the reconnections').toBeLessThanOrEqual(WAITED_MOST + 5);
        // the session goes on: the next edit is committed
        expect(w.editor.local(setCell(0, 0, { c: v('after') }))).toBe(null);
        await w.second();
        expect(w.session.settled).toBe(true);
        expect((await w.hub.peek('doc'))!.digest()).toBe(w.editor.digest());
    });

    it('QSB1 (the coordinator\'s premise): the server\'s idle check, with the peer answering its pings between the fragments of the long message: never cut, and the same outcomes (committed after 100 s on the second connection; never delivered: reported after four)', async () => {
        const w = world(100, { idle: 'fragments' });
        await w.start();
        const r = await w.pasteAndWait(paste(20, 40), 1200);
        expect(r.committed, `neither committed nor reported in ${r.after} s`).toBe(true);
        expect(r.connections).toBe(1);
        expect(w.counts.cuts, 'the transport cut nothing').toBe(0);
        expect(w.resyncs).toEqual([]);

        const n = world(NEVER, { idle: 'fragments' });
        await n.start();
        const op = paste(20, 40);
        const rn = await n.pasteAndWait(op, 1500);
        expect(n.resyncs.map((x) => x.reason), `nothing in ${rn.after} s (${rn.connections} connections)`).toEqual(['undeliverable']);
        expect(n.resyncs[0]!.discarded).toEqual([op]);
        expect(n.counts.cuts, 'the transport cut nothing: every give-up was the session\'s').toBe(0);
        expect(n.offline.length).toBe(4);
        expect(rn.after).toBeLessThanOrEqual(WAITED_MOST + 5);
    });

    it('QSB1 (control, reviewer B\'s slow-uplink-ws model): the transport\'s answer waits behind the whole frame, so the server cuts the connection; the cuts count (REQ-C24) with the session\'s own give-ups, and the paste is reported within the same bound', async () => {
        const w = world(100, { idle: 'whole' });
        await w.start();
        const op = paste(20, 40);
        const r = await w.pasteAndWait(op, 1500);
        expect(w.resyncs.map((x) => x.reason), `nothing in ${r.after} s`).toEqual(['undeliverable']);
        expect(w.resyncs[0]!.discarded).toEqual([op]);
        expect(w.counts.cuts).toBeGreaterThan(0);
        expect(r.after).toBeLessThanOrEqual(WAITED_MOST + 5);
    });

    it('QSB1 (a busy document): another member edits every 5 s, so frames keep coming and only the changeset\'s own timeout runs: a 100 s frame is committed on the second connection, one never delivered is reported after four (it was: a new connection every 60 to 75 s, for ever)', async () => {
        const w = world(100, { busy: true });
        await w.start();
        const r = await w.pasteAndWait(paste(20, 40), 1200);
        expect(r.committed, `neither committed nor reported in ${r.after} s (${r.connections} connections)`).toBe(true);
        expect(r.connections).toBe(1);
        expect(w.resyncs).toEqual([]);
        expectStretched(w.offline, r.t0, false);

        const n = world(NEVER, { busy: true });
        await n.start();
        const op = paste(20, 40);
        const rn = await n.pasteAndWait(op, 1500);
        expect(n.resyncs.map((x) => x.reason), `nothing in ${rn.after} s (${rn.connections} connections)`).toEqual(['undeliverable']);
        // the paste was transformed against the other member's edits (another row): the same operation
        expect(n.resyncs[0]!.discarded).toEqual([op]);
        expect(n.offline.length).toBe(4);
        expectStretched(n.offline, rn.t0, false);
        expect(rn.after).toBeLessThanOrEqual(WAITED_MOST + 5);
    });

    it('REQ-C102 / LIM-217: where the stretched timeouts end: a frame (or a room silent on the changeset) of 300 s on every connection is waited out on the fourth; of 500 s it is not, and the paste is reported after the fourth', async () => {
        const w = world(300);
        await w.start();
        const r = await w.pasteAndWait(paste(20, 40), 2000);
        expect(r.committed, `neither committed nor reported in ${r.after} s (${r.connections} connections)`).toBe(true);
        expect(r.connections, 'given up three times (45 to 75, 90 to 135, 180 to 255 s), then waited for').toBe(3);
        expect(w.resyncs).toEqual([]);

        const n = world(500);
        await n.start();
        const op = paste(20, 40);
        const rn = await n.pasteAndWait(op, 2000);
        expect(n.resyncs.map((x) => x.reason)).toEqual(['undeliverable']);
        expect(n.resyncs[0]!.discarded).toEqual([op]);
        expect(n.counts.longArrived, 'no connection waited 500 s').toBe(0);
    });

    it('REQ-C102: the count is the changeset\'s: a second paste after one committed on its second connection starts again from 60 s (committed on its own second connection)', async () => {
        const w = world(100);
        await w.start();
        const first = await w.pasteAndWait(paste(20, 40), 1200);
        expect(first.committed).toBe(true);
        expect(first.connections).toBe(1);
        const offlineBefore = w.offline.length;
        const second = await w.pasteAndWait(paste(20, 40, 'again'), 1200);
        expect(second.committed).toBe(true);
        expect(second.connections).toBe(1);
        // its first connection was given up as the first one of the first paste was, after 45 to 75 s (no stretch carried over)
        expectStretched(w.offline.slice(offlineBefore), second.t0, true);
        expect(w.resyncs).toEqual([]);
    });

    it('REQ-C102: only a connection that carried the changeset counts: three given up for want of an ack, the fourth closed by the transport at the submit (counted, REQ-C24), the hello on the next one never answered (given up, but it never carried the changeset): sent a fifth time and committed', async () => {
        const w = picky();
        await w.net.settle();
        expect(w.session.phase).toBe('live');
        let submits = 0;
        let hellosAfter = 0;
        // the connection after the one closed at the fourth submit says nothing from its hello on
        const silent = new WeakSet<object>();
        w.state.swallow = (raw, conn) => {
            if (isSubmit(raw)) return ++submits <= 3;
            if (isHello(raw) && submits === 4 && ++hellosAfter === 1) silent.add(conn);
            return silent.has(conn);
        };
        w.state.close = (raw) => isSubmit(raw) && submits === 4;
        expect(w.editor.local(setCell(0, 0, { c: v('carried') }))).toBe(null);
        await w.net.settle();
        await w.run(20 * 60);
        expect(submits, 'five sends').toBe(5);
        expect(w.state.closed).toBe(1);
        expect(hellosAfter, 'one hello unanswered, its connection given up by the hello timeout (REQ-C32)').toBeGreaterThanOrEqual(1);
        expect(w.resyncs, 'not given up: three timeouts of its own, one counted send').toEqual([]);
        expect(w.session.stats.acked).toBe(1);
        expect(w.session.settled).toBe(true);
    });
});
