/**
 * pw4, the protocol's narrow fix after its second wrap-up review (docs/reviews/2026-12-17-pw4-triage-protocol.md). The code
 * fix of RWP2-A1 (docs/reviews/2026-12-17-rwp2-a1-fix.md) makes 06 REQ-S6 step 4b refuse `base < forgot` too, so that a
 * forgotten client's identical submit is not committed again after a restart that raised MAX_BEHIND (its own test is the
 * fourth of hub.pw3.test.ts). This file pins what the text of 05, 06 and 08 now says around it:
 * - RWP2-A4: step 4b's `head − base > MAX_BEHIND` branch refuses on its own (hub.pw3's third test passes on `base < floor`
 *   alone, reviewer A's HA9);
 * - the author's check of RWP2-A1 (05 REQ-P23, 06 REQ-S12): under unchanged limits, also across a restart, `base < forgot`
 *   never refuses on its own (the watermark is a snapshot's revision minus MAX_BEHIND, so a base below it is more than
 *   MAX_BEHIND behind); after a restart that raised MAX_BEHIND it refuses on its own only bases below the revision of every
 *   welcome since, which no honest session sends: a session whose changeset was in flight across the restart resends it on
 *   the revision it reached, and it is committed;
 * - RWP2-B2 (08 INV-6, 05 REQ-P10, REQ-P76 point 1): a key holder the hub forgot writes a new submit under an old seq: it is
 *   committed, and the log holds the same (client, seq) twice; the room and the honest member stay equal;
 * - RWP2-A2 (05 REQ-P1, REQ-P3): REQ-P4's repeated ack carries the revision of the commit, no later than the last revision
 *   the connection has, and takes none: the stream of revisions goes on from the welcome's;
 * - reviewer A's QWA1 (05 REQ-P14 point 3, REQ-P76 point 2): of hellos sent without waiting, the one after a hello answered
 *   with an error that closes the connection gets no answer and does nothing.
 *
 * A real Hub (anonymous writers, 06 REQ-S169) on a recording MemoryStorage; raw connections (hub.accept) whose frames the
 * test writes; honest members are Sessions with the model editor on the testkit's Net. Deterministic: a fake clock, fixed
 * keys and seqs.
 */
import type { Op } from '@univer-collab/ot';
import type { Hub as HubT, Peer } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { replicatedState } from '../../testkit/src/sim';
import { Hub, MemoryStorage } from '../src/index';

type Entry = { rev: number; client: string; seq: number };
type Frame = Record<string, unknown>;
type Limits = { SNAPSHOT_EVERY: number; MAX_BEHIND: number };

interface Raw {
    frames: Frame[];
    send: (o: unknown) => Promise<void>;
    close: () => Promise<void>;
}

/** a connection of the hub whose frames the test writes */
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
const kinds = (c: Raw) => c.frames.map((f) => (f.type === 'error' ? `error ${String(f.code)}` : String(f.type)));
const cell = (m: string, row: number, col: number, sheet = 's1'): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;

function world(limits: Limits, rows = 20) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const committed: Entry[] = [];
    const append = storage.append.bind(storage);
    storage.append = async (unit, entry) => {
        await append(unit, entry);
        committed.push({ rev: entry.rev, client: entry.client, seq: entry.seq });
    };
    /** a hub over this storage: the first, or the one a restart makes (with the same or other limits) */
    const hubOf = (l: Limits) => new Hub({ anonymousWriters: true, storage, create: () => book(1, rows, 4), room: { clientId: (key: string) => key, limits: l }, now: () => clock.t });
    const net = new Net(hubOf(limits));
    /** an honest member: a Session with the model editor on the Net (which a restart points at the new hub) */
    const member = (name: string) => {
        const editor = new ModelEditor(book(1, rows, 4));
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, schedule: (f) => void clock.setTimeout(f, 0), random: () => 0.5, newKey: () => name, firstSeq: () => 0 });
        const resyncs: string[] = [];
        session.on('resync', (i) => void resyncs.push(i.reason));
        /** an edit; the network settles (the submit, the answers, the ops to every member) */
        const edit = async (op: Op) => {
            expect(editor.local(op)).toBe(null);
            session.pump();
            await net.settle();
        };
        return { name, editor, session, resyncs, edit };
    };
    /** the network settles and the clock moves on (reconnects, heartbeats), `seconds` of it in steps of five */
    const rest = async (seconds: number) => {
        for (let i = 0; i < seconds / 5; i++) {
            await net.settle();
            clock.advance(5000);
        }
        await net.settle();
    };
    const room = async () => (await net.hub.peek('doc'))!;
    const equal = async (m: ReturnType<typeof member>) => {
        await net.settle();
        return replicatedState(m.editor.book) === replicatedState((await room()).state());
    };
    const log = () => committed.map((e) => `${e.rev}:${e.client}:${e.seq}`);
    return { clock, storage, committed, hubOf, net, member, rest, room, equal, log };
}

/**
 * The room's answer to a submit at every base from 0 to the head, from a client that has never committed (so step 1 lets
 * each through): its operation writes a sheet that does not exist, which only step 6 finds (APPLY_FAILED), so nothing is
 * committed and the head stays where the welcome put it. `codes[base]` is the code of the reject.
 */
async function sweep(hub: HubT, key: string) {
    const y = raw(hub);
    await y.send(hello(key, 1));
    const welcome = y.frames[0]!;
    expect(welcome.type).toBe('welcome');
    const head = welcome.rev as number;
    for (let base = 0; base <= head; base++) await y.send({ type: 'submit', seq: base + 1, base, ops: [cell('m_y', 0, 0, 'nope')] });
    const got = answers(y);
    await y.close();
    expect(got.map((a) => Number(a.split(' ')[1]))).toEqual(Array.from({ length: head + 1 }, (_, base) => base + 1));
    return { head, forgot: welcome.forgot as number, codes: got.map((a) => a.split(' ')[2]!) };
}

/**
 * X commits seq 1 at revision 1 and goes; B, an honest member, commits seven more. SNAPSHOT_EVERY 3, MAX_BEHIND 2: the
 * snapshot of revision 6 forgets X (1 < 6 − 2): the watermark is 4 and the floor 4 (06 REQ-S11, REQ-S12). `afterX` runs
 * when every member has the entry of revision 1
 */
async function forgotten(w: ReturnType<typeof world>, afterX?: () => Promise<void>) {
    const b = w.member('b');
    b.session.start();
    await w.net.settle();
    const x = raw(w.net.hub);
    await x.send(hello('x', 1));
    await x.send({ type: 'submit', seq: 1, base: 0, ops: [cell('m_x1', 15, 0)] });
    expect(answers(x)).toEqual(['ack 1@1']);
    await x.close();
    await w.net.settle();
    if (afterX) await afterX();
    for (let i = 0; i < 7; i++) await b.edit(cell(`m_b${i}`, i, 1));
    return b;
}

describe('pw4, 06 REQ-S6 step 4b: what refuses TOO_OLD, now that `base < forgot` does too (RWP2-A1)', () => {
    it('RWP2-A4 / 06 REQ-S6 step 4b: the MAX_BEHIND branch alone refuses a base MAX_BEHIND + 1 revisions back (no snapshot yet: the floor and the watermark are 0); a base MAX_BEHIND back is transformed and committed', async () => {
        const w = world({ SNAPSHOT_EVERY: 1000, MAX_BEHIND: 3 });
        const b = w.member('b');
        b.session.start();
        await w.net.settle();
        for (let i = 0; i < 5; i++) await b.edit(cell(`m_b${i}`, i, 0)); // revisions 1..5
        const x = raw(w.net.hub);
        await x.send(hello('x', 1));
        expect(x.frames[0]).toMatchObject({ type: 'welcome', rev: 5, forgot: 0 });
        await x.send({ type: 'submit', seq: 1, base: 1, ops: [cell('m_x1', 10, 1)] }); // head − base = 4 > 3
        expect(answers(x)).toEqual(['reject 1 TOO_OLD']);
        await x.send({ type: 'submit', seq: 2, base: 2, ops: [cell('m_x2', 10, 2)] }); // head − base = 3: transformed over 3..5
        expect(answers(x)).toEqual(['reject 1 TOO_OLD', 'ack 2@6']);
        expect(w.log()).toEqual(['1:b:1', '2:b:2', '3:b:3', '4:b:4', '5:b:5', '6:x:2']);
        expect(await w.equal(b)).toBe(true);
        expect(b.resyncs).toEqual([]);
        await x.close();
        b.session.close();
        await w.net.hub.close();
    });

    it('06 REQ-S12 / 05 REQ-P23 (the author\'s check of RWP2-A1): under unchanged limits, also across a restart, `base < forgot` never refuses on its own: at every base, TOO_OLD exactly when head − base > MAX_BEHIND; the honest member goes on', async () => {
        const MB = 2;
        const w = world({ SNAPSHOT_EVERY: 3, MAX_BEHIND: MB });
        const b = await forgotten(w);
        const before = await sweep(w.net.hub, 'y');
        // REQ-P23 point 2: the watermark is a snapshot's revision minus MAX_BEHIND, so below the head minus MAX_BEHIND
        expect(before).toMatchObject({ head: 8, forgot: 4 });
        expect(before.forgot).toBeLessThanOrEqual(before.head - MB);
        // bases 4 and 5 are not below the watermark (nor the floor, 4): only the MAX_BEHIND branch refuses them
        expect(before.codes).toEqual(before.codes.map((_, base) => (before.head - base > MB ? 'TOO_OLD' : 'APPLY_FAILED')));
        expect(before.codes).toEqual(['TOO_OLD', 'TOO_OLD', 'TOO_OLD', 'TOO_OLD', 'TOO_OLD', 'TOO_OLD', 'APPLY_FAILED', 'APPLY_FAILED', 'APPLY_FAILED']);
        // a restart with the same limits
        const first = w.net.hub;
        await w.net.restart(w.hubOf({ SNAPSHOT_EVERY: 3, MAX_BEHIND: MB }));
        await first.close();
        const after = await sweep(w.net.hub, 'z');
        expect(after).toMatchObject({ head: 8, forgot: 4 });
        expect(after.codes).toEqual(after.codes.map((_, base) => (after.head - base > MB ? 'TOO_OLD' : 'APPLY_FAILED')));
        expect(w.committed).toHaveLength(8);
        // the honest member comes back and edits: committed
        await w.rest(30);
        await b.edit(cell('m_b_after', 9, 1));
        expect(w.log().at(-1)).toBe('9:b:8');
        expect(await w.equal(b)).toBe(true);
        expect(b.resyncs).toEqual([]);
        b.session.close();
        await w.net.hub.close();
    });

    it('06 REQ-S12 / 05 REQ-P76 point 1 (the author\'s check of RWP2-A1): after a restart that raised MAX_BEHIND, `base < forgot` refuses on its own exactly the bases below the watermark, all below the welcome\'s revision; an honest session whose changeset (based below the watermark) was in flight across the restart resends it on the revision it reached, and it is committed', async () => {
        const w = world({ SNAPSHOT_EVERY: 3, MAX_BEHIND: 2 });
        const a = w.member('a');
        a.session.start();
        const submits: Frame[] = [];
        const b = await forgotten(w, async () => {
            // A at revision 1 edits; its submit (base 1) is lost with its connection, never processed: in flight, unanswered
            expect(a.session.revision).toBe(1);
            expect(a.editor.local(cell('m_a1', 12, 3))).toBe(null);
            a.session.pump();
            const la = w.net.live('a')[0]!;
            expect(la.up.map((r) => JSON.parse(r) as Frame).map((f) => [f.type, f.base])).toEqual([['submit', 1]]);
            la.up.length = 0;
            await w.net.cut(la);
            w.net.onUp = (link, r) => {
                if (link.name === 'a' && r.startsWith('{"type":"submit"')) submits.push(JSON.parse(r) as Frame);
            };
        });
        // the restart raises MAX_BEHIND
        const first = w.net.hub;
        await w.net.restart(w.hubOf({ SNAPSHOT_EVERY: 3, MAX_BEHIND: 100 }));
        await first.close();
        const raised = await sweep(w.net.hub, 'y');
        expect(raised).toMatchObject({ head: 8, forgot: 4 });
        // A's changeset was based below the watermark; every welcome since the restart is at a revision of at least the
        // watermark (REQ-P23 point 2), and so is the base of every submit an honest session sends on that connection
        // (07: base = serverRev, which starts at welcome.rev)
        expect(raised.head).toBeGreaterThanOrEqual(raised.forgot);
        // the floor is 0 (the leading tail rebuilt under MAX_BEHIND 100) and head − base ≤ 100: only the watermark refuses
        expect(raised.codes).toEqual(raised.codes.map((_, base) => (base < raised.forgot ? 'TOO_OLD' : 'APPLY_FAILED')));
        // A and B come back: A catches up from revision 1 and resends its changeset (05 REQ-P11) on revision 8: committed
        await w.rest(60);
        expect(submits.map((f) => [f.seq, f.base])).toEqual([[1, 8]]);
        expect(w.log().slice(-1)).toEqual(['9:a:1']);
        expect([a.resyncs, b.resyncs]).toEqual([[], []]);
        expect([await w.equal(a), await w.equal(b)]).toEqual([true, true]);
        a.session.close();
        b.session.close();
        await w.net.hub.close();
    });
});

describe('pw4, 08 INV-6 / 05 REQ-P10: a (client, seq) the log holds twice is a key holder\'s new changeset under an old seq (RWP2-B2)', () => {
    it('08 INV-6 / 05 REQ-P10 / REQ-P76 point 1 / 06 REQ-S12: after the hub forgot X, a new submit under its old seq is committed: two entries for (x, 1); the room and the honest member stay equal; X\'s first frame again is answered by REQ-P4 for the new entry and committed no more', async () => {
        const w = world({ SNAPSHOT_EVERY: 3, MAX_BEHIND: 4 });
        const b = w.member('b');
        b.session.start();
        await w.net.settle();
        const x1 = raw(w.net.hub);
        await x1.send(hello('x', 1));
        const first = { type: 'submit', seq: 1, base: 0, ops: [cell('m_x1', 15, 0)] };
        await x1.send(first);
        expect(answers(x1)).toEqual(['ack 1@1']);
        await x1.close();
        for (let i = 0; i < 9; i++) await b.edit(cell(`m_b${i}`, i, 1)); // revisions 2..10: the snapshots forget X
        const x2 = raw(w.net.hub);
        await x2.send(hello('x', 2));
        const welcome = x2.frames[0]!;
        expect(welcome).toMatchObject({ type: 'welcome', seq: 0, rev: 10 });
        expect(welcome.forgot as number).toBeGreaterThan(1);
        await x2.send(first); // the identical frame: refused (base 0 < forgot), hub.pw3's third test
        expect(answers(x2)).toEqual(['reject 1 TOO_OLD']);
        await x2.send({ type: 'submit', seq: 1, base: 10, ops: [cell('m_x1_new', 16, 0)] }); // a NEW changeset, the old seq
        expect(answers(x2)).toEqual(['reject 1 TOO_OLD', 'ack 1@11']);
        expect(w.committed.filter((e) => e.client === 'x').map((e) => `${e.rev}:${e.seq}`)).toEqual(['1:1', '11:1']);
        expect(await w.equal(b)).toBe(true);
        expect(b.resyncs).toEqual([]);
        // the hub remembers (x, 1) at revision 11 now: X's first frame is answered with that ack (REQ-P4), not committed
        await x2.send(first);
        expect(answers(x2)).toEqual(['reject 1 TOO_OLD', 'ack 1@11', 'ack 1@11']);
        expect(w.committed).toHaveLength(11);
        await x2.close();
        b.session.close();
        await w.net.hub.close();
    });
});

describe('pw4, 05 REQ-P1 / REQ-P3: REQ-P4\'s repeated ack is outside the stream of revisions (RWP2-A2)', () => {
    it('05 REQ-P1 / REQ-P3 / REQ-P4: a remembered seq sent again is answered with the ack of the revision it was committed at, no later than the last revision the connection has (the welcome\'s, or the last ack or op); it takes no revision, and the next entry is still the welcome\'s revision + 1', async () => {
        const w = world({ SNAPSHOT_EVERY: 1000, MAX_BEHIND: 5000 });
        const b = w.member('b');
        b.session.start();
        await w.net.settle();
        const stream = (c: Raw) => c.frames.filter((f) => ['welcome', 'ack', 'op'].includes(f.type as string)).map((f) => (f.type === 'ack' ? `ack ${String(f.seq)}@${String(f.rev)}` : `${String(f.type)} ${String(f.rev)}`));
        const x1 = raw(w.net.hub);
        await x1.send(hello('x', 1));
        const first = { type: 'submit', seq: 1, base: 0, ops: [cell('m_x1', 15, 0)] };
        await x1.send(first);
        await x1.send(first); // on the same connection: the stream has reached revision 1
        expect(stream(x1)).toEqual(['welcome 0', 'ack 1@1', 'ack 1@1']);
        await x1.close();
        await b.edit(cell('m_b0', 0, 1)); // revision 2
        // on a new connection: the welcome is at revision 2 and remembers seq 1; the repeated ack carries revision 1
        const x2 = raw(w.net.hub);
        await x2.send(hello('x', 2));
        expect(x2.frames[0]).toMatchObject({ type: 'welcome', rev: 2, seq: 1 });
        await x2.send(first);
        await b.edit(cell('m_b1', 1, 1)); // revision 3, the welcome's revision + 1
        expect(stream(x2)).toEqual(['welcome 2', 'ack 1@1', 'op 3']);
        expect(w.log()).toEqual(['1:x:1', '2:b:1', '3:b:2']);
        expect(await w.equal(b)).toBe(true);
        expect(b.resyncs).toEqual([]);
        await x2.close();
        b.session.close();
        await w.net.hub.close();
    });
});

describe('pw4, 05 REQ-P14 point 3 / REQ-P76 point 2: every hello gets at most one answer, and one exactly while the connection is open (reviewer A\'s QWA1)', () => {
    it('reviewer A\'s QWA1 / 05 REQ-P14 point 3 / REQ-P76 point 2 / REQ-P17: of hellos sent without waiting, the one after a hello answered with an error that closes the connection gets no answer and does nothing', async () => {
        const w = world({ SNAPSHOT_EVERY: 1000, MAX_BEHIND: 5000 });
        // a version the server does not speak, then a good hello right behind it
        const v = raw(w.net.hub);
        await Promise.all([v.send({ ...hello('v', 1), v: PROTOCOL_VERSION + 1 }), v.send(hello('v', 1))]);
        expect(kinds(v)).toEqual(['error VERSION']);
        // x1 holds client x with conn 5; x2's hello with conn 1 is refused (REPLACED, 05 REQ-P24), and its hello with conn 9
        // sent right behind it, which would replace x1 on an open connection, is not answered and replaces nothing
        const x1 = raw(w.net.hub);
        await x1.send(hello('x', 5));
        const x2 = raw(w.net.hub);
        await Promise.all([x2.send(hello('x', 1)), x2.send(hello('x', 9))]);
        expect(kinds(x2)).toEqual(['error REPLACED']);
        await x1.send({ type: 'submit', seq: 1, base: 0, ops: [cell('m_x1', 1, 1)] });
        expect(kinds(x1)).toEqual(['welcome', 'ack']);
        expect((await w.room()).size).toBe(1);
        expect(w.log()).toEqual(['1:x:1']);
        await x1.close();
        await w.net.hub.close();
    });
});
