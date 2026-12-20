/**
 * pw4, the protocol's narrow fix after its second wrap-up review (docs/reviews/2026-12-17-pw4-triage-protocol.md). Two
 * findings of that review were text that said more than holds; the worlds of the reviewers' probes are ported here, so
 * that the corrected text has a test:
 * - RWP2-A3 = RWP2-B3, 05 REQ-P16: a reject lost with its connection. The honest session never sees it and resends the
 *   changeset on its next connection (05 REQ-P11); the hub keeps no rejected seq (REQ-P4) and, the state having changed,
 *   commits it. The promise of a reject covers the copy whose reject the session received; the session's account is right
 *   (an ack, nothing reported). Reviewer A's p3-lost-reject, reviewer B's t6-lostreject.
 * - RWP2-B1, 05 REQ-P75 and 10 LIM-234: a reorder inside one open connection (a transport breaking REQ-P75). Two ops
 *   swapped show a gap (a protocol resync); a welcome overtaken by the op after it is not found: the op arrives while the
 *   hello is unanswered and is ignored (07 REQ-C9), the replica stays live and settled at the old revision until the
 *   room's next entry, as LIM-234's lost frame. Reviewer B's t3-reorder.
 * A real Hub (anonymous writers) and MemoryStorage, the model editor, the testkit's Net (each link in order; nothing moves
 * by itself) and FakeClock: deterministic. The only thing the network does that WebSocket over TCP does not is the one
 * cut (allowed: the connection closes) or the one swap (not allowed: 06 REQ-S210, 07 REQ-C111) named.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/session';
import { describe, expect, it } from 'vitest';
import { MAX_ROWS } from '@univer-collab/ot';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { replicatedState } from '../../testkit/src/sim';
import { ModelEditor } from '../src/editor';
import { Session } from '../src/session';

type Entry = { rev: number; client: string; seq: number; ops: Op[] };
type Report = Lost & { ev: string };
const marks = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const cell = (m: string, row: number, col: number): Op => ({ t: 'cells.set', sheet: 's1', cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const insertRow = (at: number): Op => ({ t: 'rows.insert', sheet: 's1', at, n: 1 }) as Op;
const removeRow = (at: number): Op => ({ t: 'rows.remove', sheet: 's1', at, n: 1 }) as Op;
const kind = (raw: string) => (JSON.parse(raw) as { type: string }).type;

/** a real Hub on a recording MemoryStorage, client ids readable (the key itself), sessions on the testkit's Net */
function world(rows: number, cols: number) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const committed: Entry[] = [];
    const append = storage.append.bind(storage);
    storage.append = async (unit, entry) => {
        await append(unit, entry);
        committed.push(JSON.parse(JSON.stringify(entry)) as Entry);
    };
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, rows, cols), room: { clientId: (key: string) => key }, now: () => clock.t });
    const net = new Net(hub);
    const mk = (name: string) => {
        const editor = new ModelEditor(book(1, rows, cols));
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, schedule: (f) => void clock.setTimeout(f, 0), random: () => 0.5, newKey: () => name, firstSeq: () => 0 });
        const reports: Report[] = [];
        session.on('resync', (i) => void reports.push({ ev: `resync:${i.reason}`, discarded: i.discarded, uncertain: i.uncertain }));
        session.on('stopped', (i) => void reports.push({ ev: `stopped:${i.code}`, discarded: i.discarded, uncertain: i.uncertain }));
        return { name, editor, session, reports };
    };
    /** the network settles and the clock moves on: reconnects, heartbeats, pings, checks (`seconds` of it, in steps of five) */
    const rest = async (seconds = 150) => {
        for (let i = 0; i < seconds / 5; i++) {
            await net.settle();
            clock.advance(5000);
        }
        await net.settle();
    };
    const room = async () => (await hub.peek('doc'))!;
    return { clock, hub, net, committed, mk, rest, room };
}
type World = ReturnType<typeof world>;
type Member = ReturnType<World['mk']>;

/** where a session stands against the room */
async function standing(w: World, m: Member) {
    const room = await w.room();
    return { phase: m.session.phase, settled: m.session.settled, rev: m.session.revision, head: room.head, equal: replicatedState(m.editor.book) === replicatedState(room.state()) };
}

describe('pw4, 05 REQ-P16: the promise of a reject covers the copy whose reject the session received (RWP2-A3 = RWP2-B3)', () => {
    /**
     * A sheet one row short of MAX_ROWS. B inserts a row (revision 1). A inserts a row on revision 0: the hub rejects it
     * (APPLY_FAILED, too many rows) and puts the reject on A's link. `read`: A reads it. `cut`: the connection breaks first,
     * the reject lost with it (REQ-P75 point 2 allows it: the connection closes). B removes a row (revision 2); A comes back.
     */
    async function lostReject(how: 'read' | 'cut') {
        const w = world(MAX_ROWS - 1, 4);
        const a = w.mk('a');
        const b = w.mk('b');
        a.session.start();
        b.session.start();
        await w.net.settle();
        expect(b.editor.local(insertRow(5))).toBe(null);
        b.session.pump();
        await w.net.settle(); // revision 1: the sheet has MAX_ROWS rows
        expect(a.editor.local(insertRow(10))).toBe(null); // one row too many
        a.session.pump();
        const la = w.net.live('a')[0]!;
        await w.net.stepUp(la); // the hub rejects it
        const answered = la.down.flatMap((e) => (e.kind === 'frame' && kind(e.raw) === 'reject' ? [JSON.parse(e.raw) as { seq: number; code: string }] : []));
        expect(answered).toMatchObject([{ seq: 1, code: 'APPLY_FAILED' }]);
        if (how === 'cut') {
            la.down.length = 0; // nothing of it arrives: the reject is lost with the connection
            await w.net.cut(la);
        }
        expect(b.editor.local(removeRow(0))).toBe(null);
        b.session.pump();
        await w.rest(200); // A reconnects, catches up, and resends what it did not hear the answer to (REQ-P11)
        const out = {
            a: await standing(w, a),
            b: (await standing(w, b)).equal,
            history: w.committed.map((e) => `${e.rev}:${e.client}:${e.seq}`),
            events: a.reports.map((r) => r.ev),
        };
        const lost = a.session.close();
        // A's insert: how often in the history, how often reported to the host (08 INV-10: one of the two, once)
        const isInsert = (op: Op) => op.t === 'rows.insert';
        const committed = w.committed.filter((e) => e.client === 'a').flatMap((e) => e.ops.filter(isInsert)).length;
        const reported = [...a.reports.flatMap((r) => [...r.discarded, ...r.uncertain]), ...lost.discarded, ...lost.uncertain].filter(isInsert).length;
        b.session.close();
        await w.hub.close();
        return { ...out, insert: { committed, reported } };
    }

    it('05 REQ-P16 / 07 REQ-C15, REQ-C34 row 1: the session reads the reject: it reports the insert discarded, and that copy is never committed', async () => {
        const r = await lostReject('read');
        expect(r.events).toEqual(['resync:APPLY_FAILED']);
        expect(r.insert).toEqual({ committed: 0, reported: 1 });
        expect(r.history).toEqual(['1:b:1', '2:b:2']);
        expect(r.a).toEqual({ phase: 'live', settled: true, rev: 2, head: 2, equal: true });
        expect(r.b).toBe(true);
    });

    it('05 REQ-P16 / REQ-P11 / REQ-P4, 08 INV-6: the reject is lost with the connection: the session resends a#1 on its next connection, the hub commits the seq it had rejected, and the session takes the ack: one account, nothing reported, every replica equal', async () => {
        const r = await lostReject('cut');
        expect(r.events).toEqual([]);
        expect(r.insert).toEqual({ committed: 1, reported: 0 });
        expect(r.history).toEqual(['1:b:1', '2:b:2', '3:a:1']);
        expect(r.a).toEqual({ phase: 'live', settled: true, rev: 3, head: 3, equal: true });
        expect(r.b).toBe(true);
    });
});

describe('pw4, 05 REQ-P75 / 10 LIM-234: a reorder inside one open connection (RWP2-B1; breaks REQ-P75)', () => {
    /**
     * A's first connection: its hello reaches the hub and the welcome (revision 0) is on A's link; then B commits, and the op
     * of revision 1 for A queues behind the welcome. `none`: delivered as sent. `welcome-op`: the two swapped. `op-op`: B
     * commits twice and the two ops for A are swapped. Half an hour of heartbeats, then (`after`) B's next entry.
     */
    async function reorder(swap: 'none' | 'welcome-op' | 'op-op') {
        const w = world(20, 10);
        const a = w.mk('a');
        const b = w.mk('b');
        b.session.start();
        await w.net.settle();
        a.session.start();
        const la = w.net.live('a')[0]!;
        await w.net.stepDown(la); // open: A sends its hello
        await w.net.stepUp(la); // the hub answers it: the welcome of revision 0 is on A's link
        const types = () => la.down.map((e) => (e.kind === 'frame' ? kind(e.raw) : e.kind));
        expect(types()).toEqual(['welcome']);
        expect(b.editor.local(cell('m_b1', 1, 1))).toBe(null);
        b.session.pump();
        const lb = w.net.live('b')[0]!;
        while (await w.net.stepUp(lb));
        if (swap === 'op-op') {
            while (await w.net.stepDown(lb)); // B's ack, so that its next edit goes out
            expect(b.editor.local(cell('m_b2', 2, 1))).toBe(null);
            b.session.pump();
            while (await w.net.stepUp(lb));
            expect(types()).toEqual(['welcome', 'op', 'op']);
            [la.down[1], la.down[2]] = [la.down[2]!, la.down[1]!];
        } else expect(types()).toEqual(['welcome', 'op']);
        if (swap === 'welcome-op') [la.down[0], la.down[1]] = [la.down[1]!, la.down[0]!];
        await w.rest(1800);
        const quiet = await standing(w, a);
        const quietEvents = a.reports.map((r) => r.ev);
        // the room's next entry
        expect(b.editor.local(cell('m_b3', 3, 1))).toBe(null);
        b.session.pump();
        await w.rest(30);
        const after = await standing(w, a);
        const inHistory = w.committed.flatMap((e) => marks(e.ops));
        a.session.close();
        b.session.close();
        await w.hub.close();
        return { quiet, quietEvents, after, events: a.reports.map((r) => r.ev), inHistory };
    }

    it('premise kept (no reorder): A is equal to the room', async () => {
        const r = await reorder('none');
        expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 1, head: 1, equal: true });
        expect(r.after).toEqual({ phase: 'live', settled: true, rev: 2, head: 2, equal: true });
        expect(r.events).toEqual([]);
    });

    it('premise broken, two ops swapped (revision 2 before 1): the gap is found at once, a protocol resync, then equal', async () => {
        const r = await reorder('op-op');
        expect(r.quietEvents).toEqual(['resync:protocol']);
        expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 2, head: 2, equal: true });
        expect(r.after).toEqual({ phase: 'live', settled: true, rev: 3, head: 3, equal: true });
        expect(r.inHistory).toEqual(['m_b1', 'm_b2', 'm_b3']);
    });

    it('premise broken, the welcome overtaken by the op after it: the op is ignored (07 REQ-C9), A stays live and settled at revision 0 through half an hour of heartbeats, unequal; the room\'s next entry ends it with a protocol resync, nothing lost or committed twice', async () => {
        const r = await reorder('welcome-op');
        expect(r.quiet).toEqual({ phase: 'live', settled: true, rev: 0, head: 1, equal: false });
        expect(r.quietEvents).toEqual([]);
        // revision 2 after 0 is a gap (05 REQ-P1): A resyncs and is equal again, as LIM-234 says of a lost frame
        expect(r.after).toEqual({ phase: 'live', settled: true, rev: 2, head: 2, equal: true });
        expect(r.events).toEqual(['resync:protocol']);
        expect(r.inHistory).toEqual(['m_b1', 'm_b3']);
    });
});
