/**
 * pw3, the protocol's wrap-up tidy after rounds 30 and 31 (docs/reviews/2026-12-16-pw3-triage-protocol.md): 05 REQ-P76,
 * what the hub does with a frame a client itself sends again. The user's decision of 2026-12-16 on the round-31 boundary:
 * a transport that duplicates, loses or reorders a frame the sender sent once on one open connection breaks its contract
 * (05 REQ-P75; 10 LIM-234 to LIM-236), while a client that sends a frame again itself (on the same connection too), a
 * malicious resend, a reconnect and a replay across connections are untrusted input and are handled as such.
 *
 * The hub remembers only each client's last committed seq (05 REQ-P4), not the ones it rejected, so the promise of a
 * reject (05 REQ-P16) covers the copy the session sent, which an honest session never sends again (07 REQ-C15, REQ-C34
 * row 1). A client that sends a rejected seq again submits it anew. What it does falls on its own replica and account
 * only: the entry goes to every member, the room and the honest member stay equal, and no (client, seq) is committed twice.
 *
 * A real Hub (anonymous writers, 06 REQ-S169) on a recording MemoryStorage; the client that resends is a raw connection
 * (hub.accept) whose frames are written by the test; the honest member B is a Session with the model editor on the
 * testkit's Net. Deterministic: a fake clock, fixed keys and seqs.
 */
import type { Op } from '@univer-collab/ot';
import type { Hub as HubT, Peer } from '../src/index';
import { describe, expect, it } from 'vitest';
import { MAX_ROWS, OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { replicatedState } from '../../testkit/src/sim';
import { Hub, MemoryStorage } from '../src/index';

type Entry = { rev: number; client: string; seq: number };
type Frame = Record<string, unknown>;

interface Raw {
    frames: Frame[];
    send: (o: unknown) => Promise<void>;
    close: () => Promise<void>;
}

/** a connection of the hub whose frames the test writes: the client that sends a frame again itself */
function raw(hub: HubT): Raw {
    let peer: Peer | undefined;
    let closed = false;
    const c: Raw = {
        frames: [],
        send: (o) => peer!.message(JSON.stringify(o)),
        close: async () => {
            if (closed) return;
            closed = true;
            await peer!.closed();
        },
    };
    peer = hub.accept({
        send: (text) => {
            if (!closed) c.frames.push(JSON.parse(text) as Frame);
        },
        close: () => void c.close(),
    });
    return c;
}

const hello = (key: string, conn: number) => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn, families: [] });
const answers = (c: Raw, from = 0) =>
    c.frames.slice(from).filter((f) => f.type === 'ack' || f.type === 'reject').map((f) => (f.type === 'ack' ? `ack ${String(f.seq)}@${String(f.rev)}` : `reject ${String(f.seq)} ${String(f.code)}`));

function world(rows: number, limits?: { SNAPSHOT_EVERY: number; MAX_BEHIND: number }) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const committed: Entry[] = [];
    const append = storage.append.bind(storage);
    storage.append = async (unit, entry) => {
        await append(unit, entry);
        committed.push({ rev: entry.rev, client: entry.client, seq: entry.seq });
    };
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, rows, 4), room: { clientId: (key: string) => key, ...(limits ? { limits } : {}) }, now: () => clock.t });
    const net = new Net(hub);
    const editor = new ModelEditor(book(1, rows, 4));
    const b = new Session({ unit: 'doc', editor, connect: net.connector('b'), clock, schedule: (f) => void clock.setTimeout(f, 0), random: () => 0.5, newKey: () => 'b', firstSeq: () => 0 });
    const resyncs: string[] = [];
    b.on('resync', (i) => void resyncs.push(i.reason));
    /** B edits; the network settles (its submit, the hub's answers, the ops to every member) */
    const bEdits = async (op: Op) => {
        expect(editor.local(op)).toBe(null);
        b.pump();
        await net.settle();
    };
    /** the room against B, the honest member */
    const equal = async () => {
        await net.settle();
        const room = (await hub.peek('doc'))!;
        return { head: room.head, bRev: b.revision, equal: replicatedState(editor.book) === replicatedState(room.state()) };
    };
    const done = async () => {
        b.close();
        await hub.close();
    };
    return { hub, storage, net, b, bEdits, resyncs, committed, equal, done };
}

const insertRow = (at: number): Op => ({ t: 'rows.insert', sheet: 's1', at, n: 1 }) as Op;
const removeRow = (at: number): Op => ({ t: 'rows.remove', sheet: 's1', at, n: 1 }) as Op;

describe('pw3, 05 REQ-P76: a frame the client itself sends again is untrusted input; the hub answers it by REQ-P4 and its pipeline', () => {
    it('05 REQ-P16 / REQ-P4: a rejected seq sent again after the state changed is a new submit and is committed; the room and the honest member stay equal, and the same frame once more is answered with the same ack', async () => {
        const w = world(MAX_ROWS - 1);
        w.b.start();
        await w.net.settle();
        const x = raw(w.hub);
        await x.send(hello('x', 1));
        expect(x.frames.map((f) => f.type)).toEqual(['welcome']);
        await w.bEdits(insertRow(5)); // revision 1: the sheet has MAX_ROWS rows
        const frame = { type: 'submit', seq: 1, base: 1, ops: [insertRow(10)] };
        await x.send(frame);
        expect(answers(x)).toEqual(['reject 1 APPLY_FAILED']); // not committed: the copy the hub processed
        await w.bEdits(removeRow(0)); // revision 2: MAX_ROWS - 1 rows again
        const before = x.frames.length;
        await x.send(frame); // the client sends the very same frame again itself
        // the hub remembers no rejected seq (REQ-P4): it is a new submit, transformed against revision 2 and committed
        expect(answers(x, before)).toEqual(['ack 1@3']);
        expect(w.committed.map((e) => `${e.rev}:${e.client}:${e.seq}`)).toEqual(['1:b:1', '2:b:2', '3:x:1']);
        expect(await w.equal()).toEqual({ head: 3, bRev: 3, equal: true });
        // once committed, the same frame again is the same answer, nothing committed twice
        const after = x.frames.length;
        await x.send(frame);
        expect(answers(x, after)).toEqual(['ack 1@3']);
        expect(w.committed).toHaveLength(3);
        expect(await w.equal()).toEqual({ head: 3, bRev: 3, equal: true });
        expect(w.resyncs).toEqual([]);
        await x.close();
        await w.done();
    });

    it('05 REQ-P4: a rejected seq sent again after a later seq of the client was committed is not answered and not committed', async () => {
        const w = world(MAX_ROWS - 1);
        w.b.start();
        await w.net.settle();
        const x = raw(w.hub);
        await x.send(hello('x', 1));
        await w.bEdits(insertRow(5)); // revision 1: MAX_ROWS rows
        const rejected = { type: 'submit', seq: 1, base: 1, ops: [insertRow(10)] };
        await x.send(rejected);
        await x.send({ type: 'submit', seq: 2, base: 1, ops: [removeRow(0)] }); // revision 2
        await w.net.settle();
        expect(answers(x)).toEqual(['reject 1 APPLY_FAILED', 'ack 2@2']);
        const before = x.frames.length;
        await x.send(rejected); // room for the row now, but 1 < 2, the seq the hub remembers: a late old copy
        expect(x.frames.slice(before)).toEqual([]);
        expect(w.committed.map((e) => `${e.rev}:${e.client}:${e.seq}`)).toEqual(['1:b:1', '2:x:2']);
        expect(await w.equal()).toEqual({ head: 2, bRev: 2, equal: true });
        await x.close();
        await w.done();
    });

    it('05 REQ-P4 / REQ-P23, 06 REQ-S12: a committed seq sent again on a new connection gets the same ack; after the hub forgot the client, the same frame is too far behind (TOO_OLD) and is not committed again', async () => {
        const LIMITS = { SNAPSHOT_EVERY: 3, MAX_BEHIND: 4 };
        const w = world(20, LIMITS);
        w.b.start();
        await w.net.settle();
        const x1 = raw(w.hub);
        await x1.send(hello('x', 1));
        const frame = { type: 'submit', seq: 1, base: 0, ops: [insertRow(3)] };
        await x1.send(frame);
        expect(answers(x1)).toEqual(['ack 1@1']);
        await x1.close(); // a reconnect
        const x2 = raw(w.hub);
        await x2.send(hello('x', 2));
        expect(x2.frames[0]).toMatchObject({ type: 'welcome', seq: 1 });
        await x2.send(frame); // the same frame on the new connection: remembered, the same ack
        expect(answers(x2)).toEqual(['ack 1@1']);
        await x2.close();
        // x is away while B commits enough for a snapshot to forget it (its last commit, revision 1 < snapshot - MAX_BEHIND)
        for (let i = 0; i < 9; i++) await w.bEdits(insertRow(i));
        const x3 = raw(w.hub);
        await x3.send(hello('x', 3));
        const welcome = x3.frames[0]!;
        expect(welcome).toMatchObject({ type: 'welcome', seq: 0 });
        expect(welcome.forgot as number).toBeGreaterThan(1);
        await x3.send(frame); // the same frame again, with MAX_BEHIND unchanged
        expect(answers(x3)).toEqual(['reject 1 TOO_OLD']);
        expect(w.committed.filter((e) => e.client === 'x').map((e) => `${e.rev}:${e.seq}`)).toEqual(['1:1']);
        expect(await w.equal()).toEqual({ head: 10, bRev: 10, equal: true });
        expect(w.resyncs).toEqual([]);
        await x3.close();
        await w.done();
    });

    it('RWP2-A1 / INV-6 / REQ-S6 / REQ-S12: raising MAX_BEHIND on restart cannot reopen a forgotten submit', async () => {
        const w = world(20, { SNAPSHOT_EVERY: 3, MAX_BEHIND: 2 });
        w.b.start();
        await w.net.settle();
        const x = raw(w.hub);
        await x.send(hello('x', 1));
        const frame = { type: 'submit', seq: 1, base: 0, ops: [insertRow(3)] };
        await x.send(frame);
        expect(answers(x)).toEqual(['ack 1@1']);
        await x.close();
        for (let i = 0; i < 6; i++) await w.bEdits(insertRow(i));
        await w.done();

        const restarted = new Hub({
            storage: w.storage, anonymousWriters: true, now: () => 0,
            room: { clientId: (key) => key, limits: { SNAPSHOT_EVERY: 3, MAX_BEHIND: 100 } },
        });
        const back = raw(restarted);
        try {
            await back.send(hello('x', 2));
            const welcome = back.frames[0];
            expect(welcome).toMatchObject({ type: 'welcome', seq: 0, rev: 7 });
            const forgot = welcome?.forgot;
            if (typeof forgot !== 'number' || forgot <= 1) throw new Error('expected x to be forgotten');
            await back.send(frame);
            expect(answers(back)).toEqual(['reject 1 TOO_OLD']);
            await back.send({ ...frame, seq: 2, base: forgot - 1 });
            expect(answers(back).at(-1)).toBe('reject 2 TOO_OLD');
            expect(w.committed).toHaveLength(7);
            await back.send({ ...frame, seq: 3, base: forgot });
            expect(answers(back).at(-1)).toBe('ack 3@8');
            expect(w.committed.filter((e) => e.client === 'x').map((e) => e.seq)).toEqual([1, 3]);
        } finally {
            await back.close();
            await restarted.close();
        }
    });
});
