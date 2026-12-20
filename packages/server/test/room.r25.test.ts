/**
 * Round 25 of the protocol review (docs/reviews/2026-12-14-p25-triage-protocol.md), R25P-A1 (06 REQ-S205): a `hello` that
 * replaces a connection whose changeset came before it and is held for its identity (REQ-S181) waits for that changeset's
 * task, as it waits behind a changeset in the queue. The changeset is handled as its connection's (05 REQ-P2: before the
 * replacement), and the welcome tells the session it is stored (`seq`), so nothing is sent again. Before, the hello replaced
 * the connection at once, the held changeset was ignored in its turn, and the resend went to the back of the line: every
 * give-up of the session (07 REQ-C102) threw the place away (the worlds: hub.worlds.r25.test.ts).
 */
import type { ClientMessage, Entry, ServerMessage } from '@univer-collab/protocol';
import type { AppendGuard, Connection, Identity, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

interface Conn extends Connection {
    name: string;
    sent: ServerMessage[];
    closed: boolean;
    all: <T extends ServerMessage['type']>(type: T) => Extract<ServerMessage, { type: T }>[];
}

/** what happened, in order, across every connection and the storage */
const log: string[] = [];

function conn(name: string): Conn {
    const c: Conn = {
        name,
        sent: [],
        closed: false,
        send: (m) => {
            if (c.closed) return;
            c.sent.push(m);
            if (m.type === 'welcome' || m.type === 'ack' || m.type === 'reject' || m.type === 'error') log.push(`${name} ${m.type}${'rev' in m && m.rev !== undefined ? ` ${m.rev}` : ''}${m.type === 'error' ? ` ${m.code}` : ''}`);
        },
        close: () => {
            c.closed = true;
        },
        all: (type) => c.sent.filter((m) => m.type === type) as never,
    };
    return c;
}

/** A storage whose appends each wait until `release` lets the oldest go; `refuse`: the clients whose appends fail */
class Gate extends MemoryStorage {
    readonly refuse = new Set<string>();
    private readonly waiting: (() => void)[] = [];
    open = false;
    override async append(unit: string, entry: Entry) {
        log.push(`append ${entry.client}:${entry.seq}`);
        if (!this.open) await new Promise<void>((r) => this.waiting.push(r));
        if (this.refuse.has(entry.client)) throw new Error('refused');
        return super.append(unit, entry);
    }
    release(): void {
        this.waiting.shift()?.();
    }
}

const U: Identity = { user: 'u', role: 'writer' };
const V: Identity = { user: 'v', role: 'writer' };
const W: Identity = { user: 'w', role: 'writer' };
const READER: Identity = { user: 'r', role: 'reader' };
let number = 0;
const hello = (key: string): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: ++number });
const change = (seq: number, base: number, text: string): Extract<ClientMessage, { type: 'submit' }> => ({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] });
const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
};
function track(p: Promise<unknown>): { done: boolean } {
    const s = { done: false };
    void p.then(() => (s.done = true));
    return s;
}

async function world(opts: RoomOptions = {}, more: [string, Identity][] = []) {
    log.length = 0;
    const storage = new Gate();
    storage.open = true;
    const room = await Room.create('doc', storage, book(1, 4, 4), { clientId: (k) => k, ...opts });
    const inside = room as unknown as { unrun?: Map<unknown, unknown>; joining: Map<string, number>; turns: Map<string, unknown[]> };
    const join = async (name: string, identity: Identity) => {
        const c = conn(name);
        await room.join(c, hello(name), identity);
        return c;
    };
    // u's first changeset (A2's) waits for the storage in the queue; A1's is held outside it (REQ-S181)
    const a1 = await join('A1', U);
    const a2 = await join('A2', U);
    const others = new Map<string, Conn>();
    for (const [name, identity] of more) others.set(name, await join(name, identity));
    storage.open = false;
    log.length = 0;
    const first = track(room.receive(a2, change(1, 0, 'a2')));
    await settle();
    return { storage, room, inside, a1, a2, first, others };
}

/** the log without what the storage was asked */
const told = () => log.filter((x) => !x.startsWith('append'));

describe('R25P-A1 / 06 REQ-S205: a hello that replaces a connection waits for the changeset that connection sent before it', () => {
    it("A1's session connects again while A1's changeset is held: the changeset is stored as A1's, then the hello replaces A1 and is welcomed with its seq (05 REQ-P2)", async () => {
        const { storage, room, inside, a1, first } = await world();
        const held = track(room.receive(a1, change(1, 0, 'a1')));
        await settle();
        const again = conn('A1 again');
        const joined = track(room.join(again, hello('A1'), U));
        await settle();
        storage.release();
        await settle();
        // the hello came after u's first changeset was done: it waits for A1's, which is in the queue now
        expect(log).toEqual(['append A2:1', 'A2 ack 1', 'append A1:1']);
        expect(joined.done).toBe(false);
        expect(again.sent).toEqual([]);
        storage.open = true;
        storage.release();
        await settle();
        expect(log).toEqual(['append A2:1', 'A2 ack 1', 'append A1:1', 'A1 ack 2', 'A1 error REPLACED', 'A1 again welcome 2']);
        expect(again.all('welcome')[0]?.seq).toBe(1);
        expect([first.done, held.done, joined.done]).toEqual([true, true, true]);
        // the session sends it no more; a hostile one that does is answered from step 1, not stored again
        await room.receive(again, change(1, 0, 'a1, changed'));
        expect(log.filter((x) => x.startsWith('append A1'))).toEqual(['append A1:1']);
        expect(room.head).toBe(2);
        expect([inside.unrun?.size, inside.joining.size, inside.turns.size]).toEqual([0, 0, 0]);
    });

    it('a hello that came before the changeset replaces the connection first: the changeset is ignored in its turn (REQ-P2, as before)', async () => {
        const { storage, room, a1, first } = await world();
        const again = conn('A1 again');
        const joined = track(room.join(again, hello('A1'), U));
        const late = track(room.receive(a1, change(1, 0, 'a1')));
        await settle();
        storage.open = true;
        storage.release();
        await settle();
        expect(log).toEqual(['append A2:1', 'A2 ack 1', 'A1 error REPLACED', 'A1 again welcome 1']);
        expect(again.all('welcome')[0]?.seq).toBe(0);
        expect([first.done, joined.done, late.done]).toEqual([true, true, true]);
        expect(room.head).toBe(1);
    });

    it("only the connection it replaces: a hello of u's under another key, and one of another identity, wait for nothing held", async () => {
        const { storage, room, a1 } = await world();
        const held = track(room.receive(a1, change(1, 0, 'a1')));
        await settle();
        const a3 = conn('A3');
        const b = conn('B');
        const joins = [track(room.join(a3, hello('A3'), U)), track(room.join(b, hello('B'), V))];
        await settle();
        storage.release();
        await settle();
        expect(log).toEqual(['append A2:1', 'A2 ack 1', 'A3 welcome 1', 'B welcome 1', 'append A1:1']);
        expect(joins.map((j) => j.done)).toEqual([true, true]);
        storage.open = true;
        storage.release();
        await settle();
        expect(held.done).toBe(true);
    });

    it("the waiting hello goes into the queue at the end once the changeset is done: behind another identity's changeset queued meanwhile, ahead of u's next held one", async () => {
        const { storage, room, a1, others } = await world({}, [['A3', U], ['B', V]]);
        const sent = [track(room.receive(a1, change(1, 0, 'a1')))];
        await settle();
        const again = conn('A1 again');
        sent.push(track(room.join(again, hello('A1'), U)));
        sent.push(track(room.receive(others.get('B')!, change(1, 0, 'b'))));
        sent.push(track(room.receive(others.get('A3')!, change(1, 0, 'a3'))));
        await settle();
        storage.open = true;
        storage.release();
        await settle();
        expect(log).toEqual(['append A2:1', 'A2 ack 1', 'append B:1', 'B ack 2', 'append A1:1', 'A1 ack 3', 'A1 error REPLACED', 'A1 again welcome 3', 'append A3:1', 'A3 ack 4']);
        expect(sent.map((s) => s.done)).toEqual([true, true, true, true]);
    });

    it('two hellos wait for the same changeset: served in the order they came, the later one holds the id', async () => {
        const { storage, room, inside, a1 } = await world();
        const held = track(room.receive(a1, change(1, 0, 'a1')));
        await settle();
        const [b1, c1] = [conn('A1 b'), conn('A1 c')];
        const joins = [track(room.join(b1, hello('A1'), U)), track(room.join(c1, hello('A1'), U))];
        await settle();
        storage.open = true;
        storage.release();
        await settle();
        expect(told()).toEqual(['A2 ack 1', 'A1 ack 2', 'A1 error REPLACED', 'A1 b welcome 2', 'A1 b error REPLACED', 'A1 c welcome 2']);
        expect([held.done, ...joins.map((j) => j.done)]).toEqual([true, true, true]);
        expect([inside.unrun?.size, inside.joining.size, inside.turns.size]).toEqual([0, 0, 0]);
    });

    it('idle() waits for a hello that waits (it goes into the queue when the changeset is done)', async () => {
        const { storage, room, a1 } = await world();
        void room.receive(a1, change(1, 0, 'a1'));
        await settle();
        const again = conn('A1 again');
        void room.join(again, hello('A1'), U);
        const idle = track(room.idle());
        await settle();
        expect(idle.done).toBe(false);
        storage.open = true;
        storage.release();
        await room.idle();
        expect(again.all('welcome').map((m) => m.seq)).toEqual([1]);
    });

    it('close() while a hello waits: it is answered UNAVAILABLE when the changeset is done, as a hello queued after the stop', async () => {
        const { storage, room, a1 } = await world();
        const held = track(room.receive(a1, change(1, 0, 'a1')));
        await settle();
        const again = conn('A1 again');
        const joined = track(room.join(again, hello('A1'), U));
        await settle();
        storage.release();
        await settle();
        const closed = track(room.close());
        storage.open = true;
        storage.release();
        await settle();
        expect([held.done, joined.done, closed.done]).toEqual([true, true, true]);
        expect(again.sent.map((m) => (m.type === 'error' ? m.code : m.type))).toEqual(['UNAVAILABLE']);
        expect(again.closed).toBe(true);
    });

    it('a stop while a writer\'s hello waits registers that writer as waiting to join (REQ-S179: it still waits)', async () => {
        const aways: string[] = [];
        const guard: AppendGuard = { verdict: () => 'go', failed: () => {}, stored: () => {}, snapshot: () => {}, away: (who) => void aways.push(who) };
        const { storage, room, inside, a1 } = await world({ appendGuard: guard });
        void room.receive(a1, change(1, 0, 'a1'));
        await settle();
        // the key's next connection authenticates as w (the id comes from the key, REQ-P22)
        const again = conn('A1 again');
        const joined = track(room.join(again, hello('A1'), W));
        await settle();
        storage.release();
        await settle();
        expect(inside.joining.get('w')).toBe(1);
        storage.refuse.add('A1');
        storage.release();
        await settle();
        expect(room.dead).toBe(true);
        expect(aways.sort()).toEqual(['u', 'w']);
        expect(joined.done).toBe(true);
        expect(again.sent.map((m) => (m.type === 'error' ? m.code : m.type))).toEqual(['UNAVAILABLE']);
        expect(inside.joining.size).toBe(0);
    });

    it("a reader's hello that replaces a reader's connection waits for its submit too (rejected at step 2, no storage call)", async () => {
        const { storage, room, others } = await world({}, [['R', READER], ['RR', READER]]);
        // the reader's first submit takes r's turn behind A2's append; its other connection's is held
        const sent = [track(room.receive(others.get('RR')!, change(1, 0, 'rr'))), track(room.receive(others.get('R')!, change(1, 0, 'r')))];
        await settle();
        const again = conn('R again');
        sent.push(track(room.join(again, hello('R'), READER)));
        await settle();
        storage.open = true;
        storage.release();
        await settle();
        expect(told()).toEqual(['A2 ack 1', 'RR reject', 'R reject', 'R error REPLACED', 'R again welcome 1']);
        expect(sent.map((s) => s.done)).toEqual([true, true, true]);
    });
});
