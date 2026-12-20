/**
 * Round 7 (R7P-A3): a connection the session gives up by its own timer does not count the send of the changeset in
 * flight on it (07 REQ-C49). A room waiting on a storage that is slow to fail answers nothing on that connection (its
 * queue holds the ping too), and the UNAVAILABLE it sends when the storage gives up comes after the session has left:
 * the send used to count, and after MAX_SENDS of them an honest changeset was given up as `undeliverable` although
 * the storage recovered. A connection the transport or the server closes still counts (REQ-C24: a changeset that
 * always breaks the connection is given up). Session + hub + room over the in-memory network; the hub is made to
 * swallow what the test says, so that nothing on the connection answers.
 *
 * QSB1 (spec review round 2, 07 REQ-C102): the session's own give-ups are counted apart instead, and each makes the next
 * connection wait twice as long for the changeset (60, 120, 240, 480 s; silence 45 … 360 s); after the fourth it is given
 * up. The tests below that pinned "six in a row, then committed" and LIM-65's endless resend were changed with it: the
 * first two now give up three connections by the session's timer (the most a changeset survives) and, in the first, three
 * more closed by the transport, so that it still needs a seventh send; LIM-65 now ends in a report after the fourth.
 */
import type { Op } from '@univer-collab/ot';
import type { ResyncInfo, SessionOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { ModelEditor, Session } from '../src/index';

const S = 1000;

/**
 * One writer, and a hub that drops the frames `swallow` picks before it sees them (a room busy with a slow storage
 * call answers nothing), and closes the connection on the frames `close` picks (as a transport closes one whose frame
 * it cannot take).
 */
function world(limits?: SessionOptions['limits']) {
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
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => (n++ === 0 ? 'A' : `A#${n}`), firstSeq: () => 0, limits });
    const resyncs: ResyncInfo[] = [];
    session.on('resync', (i) => resyncs.push(i));
    session.start();
    /** let time pass a second at a time, delivering everything */
    const run = async (seconds: number, each?: () => Promise<void>) => {
        for (let i = 0; i < seconds; i++) {
            clock.advance(S);
            await net.settle();
            await each?.();
        }
    };
    const edit = (op: Op) => expect(editor.local(op)).toBe(null);
    return { clock, hub, net, editor, session, resyncs, state, run, edit };
}

const isSubmit = (raw: string) => raw.startsWith('{"type":"submit"');
const isPing = (raw: string) => raw.startsWith('{"type":"ping"');

describe('REQ-C49: a connection the session gives up by its own timer does not count the send on it (R7P-A3)', () => {
    it('REQ-C49 / REQ-C12 / REQ-C102: a changeset nobody answers on three connections in a row (pongs come) and that the transport closes on three more is sent a seventh time and committed: the session\'s own give-ups do not count towards MAX_SENDS (it was before round 7: given up as undeliverable at its fifth send), and it waited 60, 120, 240 s for them', async () => {
        const w = world();
        await w.net.settle();
        expect(w.session.phase).toBe('live');
        let left = 3;
        const at: number[] = [];
        w.state.swallow = (raw) => {
            if (!isSubmit(raw)) return false;
            at.push(w.clock.t);
            return left-- > 0;
        };
        let cuts = 3;
        w.state.close = (raw) => isSubmit(raw) && left < 0 && cuts-- > 0;
        w.edit(setCell(0, 0, { c: v('slow') }));
        await w.net.settle();
        await w.run(9 * 90);
        expect(w.state.swallowed, 'three submits swallowed, each connection given up for want of an ack').toBe(3);
        expect(w.state.closed, 'three closed by the transport (counted)').toBe(3);
        expect(at.length, 'seven sends').toBe(7);
        // REQ-C102: the k-th connection given up by the session waited 60 × 2^k s and at most a heartbeat more
        for (let k = 0; k < 3; k++) {
            expect(at[k + 1]! - at[k]!).toBeGreaterThan(60 * 2 ** k * S);
            expect(at[k + 1]! - at[k]!).toBeLessThanOrEqual((60 * 2 ** k + 16) * S);
        }
        expect(w.resyncs, 'not given up').toEqual([]);
        expect(w.session.settled).toBe(true);
        expect(w.session.stats.acked).toBe(1);
        expect((await w.hub.peek('doc'))!.head).toBe(1);
    });

    it('REQ-C49 / REQ-C11 / REQ-C102: the same when the connection goes silent (no pong either: the room\'s queue holds the ping behind the storage call) and the silence gives it up (no ack timeout here): three silent connections (45, 90, 180 s of silence), then committed', async () => {
        const w = world({ ACK_TIMEOUT_MS: 3_600_000 });
        await w.net.settle();
        let left = 3;
        const at: number[] = [];
        // a connection is silent from its submit on
        const silent = new WeakSet<object>();
        w.state.swallow = (raw, conn) => {
            if (isSubmit(raw)) at.push(w.clock.t);
            if (isSubmit(raw) && left > 0) {
                left--;
                silent.add(conn);
                return true;
            }
            return silent.has(conn) && isPing(raw);
        };
        w.edit(setCell(0, 0, { c: v('silent') }));
        await w.net.settle();
        await w.run(9 * 90);
        expect(w.state.swallowed, 'three submits and a ping after each').toBe(6);
        expect(w.resyncs, 'not given up').toEqual([]);
        expect(w.session.stats.acked).toBe(1);
        // REQ-C102: the k-th silent connection was given up 45 × 2^k s after its ping (sent at most a heartbeat after the
        // submit), at the heartbeat after that
        expect(at.length).toBe(4);
        for (let k = 0; k < 3; k++) {
            expect(at[k + 1]! - at[k]!).toBeGreaterThan(45 * 2 ** k * S);
            expect(at[k + 1]! - at[k]!).toBeLessThanOrEqual((45 * 2 ** k + 30 + 1) * S);
        }
    });

    it('REQ-C24 / REQ-C49: connections cut at the submit still count, timeouts in between do not: three given up for want of an ack, then four cut: given up as undeliverable at the fifth counted send', async () => {
        const w = world();
        await w.net.settle();
        let timeouts = 3;
        w.state.swallow = (raw) => isSubmit(raw) && timeouts-- > 0;
        // after the three timeouts, the connection is closed at every submit (a changeset that breaks it)
        w.state.close = (raw) => isSubmit(raw);
        w.edit(setCell(0, 0, { c: v('doomed') }));
        await w.net.settle();
        for (let i = 0; i < 40 * 60 && w.resyncs.length === 0; i++) await w.run(1);
        expect(w.state.swallowed).toBe(3);
        expect(w.state.closed, 'four counted sends, each closed').toBe(4);
        expect(w.resyncs.map((r) => r.reason)).toEqual(['undeliverable']);
        expect(w.resyncs[0]!.discarded).toEqual([setCell(0, 0, { c: v('doomed') })]);
    });

    it('LIM-65 / REQ-C102: a changeset the server never answers (a defect: the connection stays and answers pings, nothing comes back for the changeset) is resent on four connections, each waited for twice as long as the one before (60 to 75, 120 to 135, 240 to 255, 480 to 495 s), and then reported undeliverable (it was: resent after every ACK_TIMEOUT_MS for as long as the session lived, never reported: 12 to 16 times in 15 minutes)', async () => {
        const w = world();
        await w.net.settle();
        const at: number[] = [];
        let reportedAt = -1;
        w.session.on('resync', () => {
            reportedAt = w.clock.t;
        });
        w.state.swallow = (raw) => {
            if (!isSubmit(raw)) return false;
            at.push(w.clock.t);
            return true;
        };
        w.edit(setCell(0, 0, { c: v('never answered') }));
        await w.net.settle();
        await w.run(20 * 60);
        expect(w.state.swallowed, 'one send per connection, four connections').toBe(4);
        at.push(reportedAt);
        for (let k = 0; k < 4; k++) {
            // the ack timeout, stretched, checked at the 15 s heartbeat; the report follows the fourth at once
            expect(at[k + 1]! - at[k]!).toBeGreaterThan(60 * 2 ** k * S);
            expect(at[k + 1]! - at[k]!).toBeLessThanOrEqual((60 * 2 ** k + 16) * S);
        }
        expect(w.resyncs.map((r) => r.reason)).toEqual(['undeliverable']);
        expect(w.resyncs[0]!.discarded).toEqual([setCell(0, 0, { c: v('never answered') })]);
        expect(w.resyncs[0]!.uncertain).toEqual([]);
        expect(w.session.settled).toBe(true);
    });
});
