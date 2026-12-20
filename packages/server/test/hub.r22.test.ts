/**
 * Round 22 of the protocol review (docs/reviews/2026-12-13-r22-triage-protocol.md), the hub and the room, point tests:
 *
 * - R22P-A1 (06 REQ-S187, REQ-S188, REQ-S40, REQ-S41, REQ-S186; 05 REQ-P20): a presence that comes right after a presence
 *   of the same connection still in the room's queue (no other frame of the connection between the two) takes its place:
 *   the room hands that place its state, the members hear the later state where they would have heard the earlier, and the
 *   frame it replaced counts no more (REQ-S40). A presence or a ping lets the connection's next frame through early only
 *   while that frame would be let in (REQ-S188); else the next frame follows once the room is done with it, as before round
 *   21, and a frame the hub waited for counts no more before the transport may read on. Before, every presence of a
 *   connection counted until the room was done with it, and a 07 session whose cursor moves sends one every 100 ms: an
 *   honest session behind a busy queue was refused "too many frames waiting" (reviewer A's c3-waiting; the worlds are in
 *   hub.worlds.r22.test.ts).
 * - Reviewer A's QA2 (06 REQ-S15, REQ-S186 point 2 (c)): a frame handed over in the same turn as `Peer.closed()` is not
 *   handled (the text said "a frame that comes after"; the pseudo-code and the code say "whose turn comes after").
 * - R22P-A2, reviewer A's R9, R10 and QA3 (06 REQ-S55): `room.limits` names only the protocol's own limits (`toString`,
 *   `constructor`, `valueOf` are no limits); a function is no object for `room` or `room.limits`; every own member of
 *   `room.limits` is read, the non-enumerable ones too, and a symbol key is refused.
 */
import type { ClientMessage, Entry, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity, Peer } from '../src/index';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../src/index';

/** what happened, in order, across every connection and the storage */
const log: string[] = [];

/** A storage whose appends each wait until `release` lets the oldest go */
class Gate extends MemoryStorage {
    private readonly waiting: (() => void)[] = [];
    open = true;
    override async append(unit: string, entry: Entry) {
        log.push(`append ${entry.client}:${entry.seq}`);
        if (!this.open) await new Promise<void>((r) => this.waiting.push(r));
        return super.append(unit, entry);
    }
    release(): void {
        this.waiting.shift()?.();
    }
}

const settle = async () => {
    for (let i = 0; i < 30; i++) await new Promise<void>((r) => setImmediate(r));
};

let connNo = 0;
const helloText = (key: string, token: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: ++connNo, token });
const submitText = (seq: number, base: number, text: string) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, 0, { c: v(text) })] });
const presenceText = (x: number, pad = 0) => JSON.stringify({ type: 'presence', state: { x, ...(pad > 0 ? { p: ''.padEnd(pad, 'p') } : {}) } });
const pingText = (t: number) => JSON.stringify({ type: 'ping', t });

interface Client {
    name: string;
    peer: Peer;
    closed: boolean;
    send(raw: string): Promise<void>;
}

/** a hub whose writers are named by their token (the identity), each connection's client id its key (its name) */
function hubWorld(opts: { maxPendingFrames?: number; maxFrameChars?: number } = {}) {
    log.length = 0;
    const storage = new Gate();
    const authenticate = (token: unknown) => ({ user: String(token), role: 'writer' }) as Identity;
    const hub = new Hub({ storage, create: () => book(1, 4, 4), authenticate, ...opts, room: { clientId: (k: string) => k }, onError: () => {} });
    /** a connection that sends its hello and is welcomed */
    const open = async (name: string, token: string): Promise<Client> => {
        const c: Client = { name, closed: false, peer: undefined as unknown as Peer, send: (raw) => c.peer.message(raw) };
        c.peer = hub.accept({
            send: (raw) => {
                const m = JSON.parse(raw) as Record<string, unknown>;
                if (m.type === 'presence') log.push(`${name} hears ${String(m.client)}${m.leave ? ' leave' : ` ${JSON.stringify((m.state as { x?: unknown } | null)?.x ?? null)}`}`);
                else log.push(`${name} ${String(m.type)}${m.rev !== undefined ? ` ${String(m.rev)}` : ''}${m.type === 'error' ? ` ${String(m.msg)}` : ''}`);
            },
            close: () => {
                c.closed = true;
            },
        });
        void c.send(helloText(name, token));
        await settle();
        return c;
    };
    return { storage, hub, open };
}

const at = (x: string) => log.indexOf(x);
const heard = (who: string) => log.filter((x) => x.startsWith(`${who} hears`));

/** a promise's state, without waiting for it */
function track(p: Promise<unknown>): { done: boolean } {
    const s = { done: false };
    void p.then(() => (s.done = true));
    return s;
}

/** a presence state's frame, as a transport that pauses reading hands it over (REQ-S41): the next one only once this one's
 * promise has settled. Bounded: a frame the hub has not followed after `settle()` fails the test at once (it waited for the
 * room, whose append is held: the test would hang until its timeout) */
async function paced(c: Client, raw: string): Promise<void> {
    const s = track(c.send(raw));
    for (let i = 0; i < 30 && !s.done; i++) await new Promise<void>((r) => setImmediate(r));
    if (!s.done) throw new Error(`the hub did not follow ${raw.slice(0, 40)}: it waits for the room (06 REQ-S186, REQ-S188)`);
}

/** Z has one changeset in the queue whose append waits; H is a member */
async function busy(opts: { maxPendingFrames?: number; maxFrameChars?: number } = {}) {
    const w = hubWorld(opts);
    const z = await w.open('Z', 'z');
    const h = await w.open('H', 'h');
    w.storage.open = false;
    log.length = 0;
    void z.send(submitText(1, 0, 'z'));
    await settle();
    expect(log).toEqual(['append Z:1']);
    return { ...w, z, h };
}

describe('R22P-A1 / 06 REQ-S187: a presence right after a presence of the same connection still in the queue takes its place', () => {
    it("H's five presences, each sent once the one before is in the queue, behind Z's append: Z hears one, the last state, where it would have heard the first", async () => {
        const { storage, z, h } = await busy();
        for (let i = 1; i <= 5; i++) await paced(h, presenceText(i));
        void h.send(submitText(1, 0, 'h'));
        await settle();
        expect(heard('Z')).toEqual([]);
        storage.open = true;
        storage.release();
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 5']);
        // the state took effect ahead of H's changeset, where the first presence was
        expect(at('Z hears H 5')).toBeLessThan(at('H ack 2'));
        expect(at('Z hears H 5')).toBeGreaterThan(at('Z ack 1'));
        void z;
    });

    it('a ping between two presences: no place is taken, Z hears both states, and H is answered between them', async () => {
        const { storage, h } = await busy();
        await paced(h, presenceText(1));
        await paced(h, pingText(1));
        await paced(h, presenceText(2));
        storage.open = true;
        storage.release();
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 1', 'Z hears H 2']);
        expect(at('H pong')).toBeGreaterThan(at('Z hears H 1'));
        expect(at('H pong')).toBeLessThan(at('Z hears H 2'));
    });

    it("a submit between two presences: no place is taken; the second state is heard only after H's ack", async () => {
        const { storage, h } = await busy();
        await paced(h, presenceText(1));
        void h.send(submitText(1, 0, 'h'));
        void h.send(presenceText(2));
        await settle();
        storage.open = true;
        storage.release();
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 1', 'Z hears H 2']);
        expect(at('Z hears H 1')).toBeLessThan(at('H ack 2'));
        expect(at('Z hears H 2')).toBeGreaterThan(at('H ack 2'));
    });

    it("presences of two connections take no place of each other's: Z hears H's last and V's last, in the order their first came", async () => {
        const { storage, open } = hubWorld();
        const z = await open('Z', 'z');
        const h = await open('H', 'h');
        const vv = await open('V', 'v');
        storage.open = false;
        void z.send(submitText(1, 0, 'z'));
        await settle();
        log.length = 0;
        await paced(h, presenceText(1));
        await paced(vv, presenceText(10));
        await paced(h, presenceText(2));
        await paced(vv, presenceText(20));
        storage.open = true;
        storage.release();
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 2', 'Z hears V 20']);
    });

    it("H goes after its presence took the place of an earlier one: Z hears the later state, then H's leave", async () => {
        const { storage, h } = await busy();
        await paced(h, presenceText(1));
        await paced(h, presenceText(2));
        const gone = h.peer.closed();
        await settle();
        storage.open = true;
        storage.release();
        await gone;
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 2', 'Z hears H leave']);
    });

    it('a presence once the place it would take has had its turn takes a place of its own (the queue was empty)', async () => {
        const { h, z } = await (async () => {
            const w = hubWorld();
            return { z: await w.open('Z', 'z'), h: await w.open('H', 'h') };
        })();
        log.length = 0;
        await paced(h, presenceText(1));
        await settle();
        await paced(h, presenceText(2));
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 1', 'Z hears H 2']);
        void z;
    });
});

describe('R22P-A1 / 06 REQ-S187, REQ-S40: the frame whose place a later presence took counts no more', () => {
    it("maxPendingFrames 2: H sends 50 presences behind Z's append, each once the one before has settled (a transport that pauses): none is refused (before: the third was 'too many frames waiting')", async () => {
        const { storage, h } = await busy({ maxPendingFrames: 2 });
        for (let i = 1; i <= 50; i++) await paced(h, presenceText(i));
        await settle();
        expect(log.filter((x) => x.includes('error'))).toEqual([]);
        expect(h.closed).toBe(false);
        storage.open = true;
        storage.release();
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 50']);
    });

    it("maxPendingChars (twice maxFrameChars 1 000): H sends ten presences of about 900 characters behind Z's append, each once the one before has settled: none is refused (before: the third was 'too much waiting')", async () => {
        const { storage, h } = await busy({ maxFrameChars: 1000 });
        expect(presenceText(1, 860).length).toBeGreaterThan(880);
        for (let i = 1; i <= 10; i++) await paced(h, presenceText(i, 860));
        await settle();
        expect(log.filter((x) => x.includes('error'))).toEqual([]);
        storage.open = true;
        storage.release();
        await settle();
        expect(heard('Z')).toEqual(['Z hears H 10']);
    });

    it("what does not pause is still bounded: maxPendingFrames 3, H's four presences handed over at once, before the hub has handled any, are 'too many frames waiting' (REQ-S40 point 3)", async () => {
        const { storage, h } = await busy({ maxPendingFrames: 3 });
        for (let i = 1; i <= 4; i++) void h.send(presenceText(i));
        await settle();
        expect(log).toContain('H error too many frames waiting');
        expect(h.closed).toBe(true);
        storage.open = true;
        storage.release();
        await settle();
    });

    it("maxPendingFrames 3: four pings, each once the one before has settled, are never refused; the third (the next frame would not be let in) is followed only once the room is done with it", async () => {
        const { storage, h } = await busy({ maxPendingFrames: 3 });
        const p1 = track(h.send(pingText(1)));
        await settle();
        const p2 = track(h.send(pingText(2)));
        await settle();
        const p3 = track(h.send(pingText(3)));
        await settle();
        expect([p1.done, p2.done, p3.done]).toEqual([true, true, false]);
        expect(log.filter((x) => x.includes('error'))).toEqual([]);
        storage.open = true;
        storage.release();
        await settle();
        expect(p3.done).toBe(true);
        const p4 = track(h.send(pingText(4)));
        await settle();
        expect(p4.done).toBe(true);
        expect(log.filter((x) => x === 'H pong')).toHaveLength(4);
        expect(log.filter((x) => x.includes('error'))).toEqual([]);
    });
});

describe('R22P-A1 / 06 REQ-S188: a presence or a ping is followed early only while the next frame would be let in', () => {
    it('maxPendingFrames 1: a presence in the queue is followed only once the room is done with it, and the frame read then is let in', async () => {
        const { storage, h } = await busy({ maxPendingFrames: 1 });
        const p1 = track(h.send(presenceText(1)));
        await settle();
        expect(p1.done).toBe(false);
        storage.open = true;
        storage.release();
        await settle();
        expect(p1.done).toBe(true);
        // read on in the same reaction as the settling (a transport that resumes at once)
        let refused = false;
        await h.send(presenceText(2)).then(() => h.send(pingText(1)));
        await settle();
        refused = log.some((x) => x.includes('error'));
        expect(refused).toBe(false);
        expect(heard('Z')).toEqual(['Z hears H 1', 'Z hears H 2']);
    });

    it("a frame the hub waited for counts no more when what Peer.message returned settles: maxPendingFrames 1, a submit and the presence handed over in that settling's reaction", async () => {
        const { storage, h } = await busy({ maxPendingFrames: 1 });
        storage.open = true;
        storage.release();
        await settle();
        log.length = 0;
        await h.send(submitText(1, 1, 'h')).then(() => h.send(presenceText(1)));
        await settle();
        expect(log.filter((x) => x.includes('error'))).toEqual([]);
        expect(heard('Z')).toEqual(['Z hears H 1']);
    });

    it('maxFrameChars 1 000, maxPendingChars 1 010 (a next frame of 1 000 characters would not fit beside the ping): a ping in the queue is followed only once the room is done with it; with 1 100 at once', async () => {
        expect(await pingFollowed(1010)).toEqual([false, true]);
        expect(await pingFollowed(1100)).toEqual([true, true]);
    });
});

/** with `maxFrameChars` 1 000 and `maxPendingChars` `most`: whether H's ping behind Z's append was followed early, and once the room was done with it */
async function pingFollowed(most: number): Promise<boolean[]> {
    {
        const storage = new Gate();
        log.length = 0;
        const hub = new Hub({ storage, create: () => book(1, 4, 4), authenticate: (t: unknown) => ({ user: String(t), role: 'writer' }) as Identity, maxFrameChars: 1000, maxPendingChars: most, room: { clientId: (k: string) => k }, onError: () => {} });
        const peer = (name: string) => {
            const p = hub.accept({ send: (raw) => log.push(`${name} ${String((JSON.parse(raw) as { type: string }).type)}`), close: () => log.push(`${name} closed`) });
            void p.message(helloText(name, name));
            return p;
        };
        const z = peer('Z');
        const h = peer('H');
        await settle();
        storage.open = false;
        void z.message(submitText(1, 0, 'z'));
        await settle();
        const ping = track(h.message(pingText(1)));
        await settle();
        const early = ping.done;
        storage.open = true;
        storage.release();
        await settle();
        expect(log).not.toContain('H closed');
        return [early, ping.done];
    }
}

describe("reviewer A's QA2 / 06 REQ-S15, REQ-S186 point 2 (c): a frame handed over in the same turn as Peer.closed() is not handled", () => {
    it('a submit then closed() in the same turn: nothing is stored, Z hears only the leave; a turn later it is stored', async () => {
        const { storage, open } = hubWorld();
        storage.open = true;
        const z = await open('Z', 'z');
        const h = await open('H', 'h');
        log.length = 0;
        void h.send(submitText(1, 0, 'h'));
        void h.send(presenceText(1));
        await h.peer.closed();
        await settle();
        expect(log.filter((x) => x.startsWith('append'))).toEqual([]);
        expect(heard('Z')).toEqual(['Z hears H leave']);
        const k = await open('K', 'k');
        log.length = 0;
        void k.send(submitText(1, 0, 'k'));
        await settle();
        await k.peer.closed();
        await settle();
        expect(log.filter((x) => x.startsWith('append'))).toEqual(['append K:1']);
        void z;
    });
});

// ---- the room on its own (06 §3): what the hub reads from it ----

interface Conn extends Connection {
    name: string;
    sent: ServerMessage[];
}

function conn(name: string): Conn {
    const c: Conn = {
        name,
        sent: [],
        send: (m) => {
            c.sent.push(m);
            if (m.type === 'presence') log.push(`${name} hears ${m.client}${m.leave ? ' leave' : ` ${JSON.stringify((m.state as { x?: unknown } | null)?.x ?? null)}`}`);
            else if (m.type === 'welcome' || m.type === 'ack' || m.type === 'pong') log.push(`${name} ${m.type}`);
        },
        close: () => {},
    };
    return c;
}

let number = 0;
const hello = (key: string): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: ++number });
const W: Identity = { user: 'w', role: 'writer' };

describe('R22P-A1 / 06 REQ-S187: the room', () => {
    async function roomWorld() {
        log.length = 0;
        const storage = new Gate();
        const room = await Room.create('doc', storage, book(1, 4, 4), { clientId: (k) => k });
        const z = conn('Z');
        const h = conn('H');
        await room.join(z, hello('Z'), { user: 'z', role: 'writer' });
        await room.join(h, hello('H'), W);
        storage.open = false;
        log.length = 0;
        void room.receive(z, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('z') })] });
        await settle();
        return { storage, room, z, h };
    }

    it('the presence that took the place of one gets that one\'s promise; a presence after another frame a promise of its own', async () => {
        const { storage, room, h } = await roomWorld();
        const a = room.receive(h, { type: 'presence', state: { x: 1 } });
        const b = room.receive(h, { type: 'presence', state: { x: 2 } });
        const c = room.receive(h, { type: 'ping', t: 1 });
        const d = room.receive(h, { type: 'presence', state: { x: 3 } });
        expect(b).toBe(a);
        expect(d).not.toBe(a);
        storage.open = true;
        storage.release();
        await Promise.all([a, c, d]);
        expect(heard('Z')).toEqual(['Z hears H 2', 'Z hears H 3']);
    });

    it('a null state takes the place too (the member stops showing a cursor), and a state after it the null one\'s', async () => {
        const { storage, room, h } = await roomWorld();
        const a = room.receive(h, { type: 'presence', state: { x: 1 } });
        room.receive(h, { type: 'presence', state: null });
        storage.open = true;
        storage.release();
        await a;
        expect(heard('Z')).toEqual(['Z hears H null']);
    });

    it("a hello of the connection between two presences (a join again): the second takes no place of the first's", async () => {
        const { storage, room, h } = await roomWorld();
        const a = room.receive(h, { type: 'presence', state: { x: 1 } });
        const j = room.join(h, hello('H'), W);
        const b = room.receive(h, { type: 'presence', state: { x: 2 } });
        expect(b).not.toBe(a);
        storage.open = true;
        storage.release();
        await Promise.all([a, j, b]);
        expect(heard('Z')).toEqual(['Z hears H 1', 'Z hears H 2']);
    });

    it("a leave between two presences: the second takes no place of the first's, and is not heard (the connection is gone)", async () => {
        const { storage, room, h } = await roomWorld();
        const a = room.receive(h, { type: 'presence', state: { x: 1 } });
        const l = room.leave(h);
        const b = room.receive(h, { type: 'presence', state: { x: 2 } });
        expect(b).not.toBe(a);
        storage.open = true;
        storage.release();
        await Promise.all([a, l, b]);
        expect(heard('Z')).toEqual(['Z hears H 1', 'Z hears H leave']);
    });
});

describe("R22P-A2, reviewer A's R9, R10, QA3 / 06 REQ-S55: room and room.limits", () => {
    const made = (opts: Record<string, unknown>): string => {
        try {
            new Hub({ storage: new MemoryStorage(), ...opts } as never);
            return 'made';
        } catch (e) {
            return `${(e as Error).name}: ${(e as Error).message}`;
        }
    };

    it("R9: a name the protocol's LIMITS only inherits (toString, constructor, valueOf, hasOwnProperty, __proto__) is no limit", () => {
        for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']) {
            expect(made({ room: { limits: { [name]: 5 } } })).toBe(`RangeError: Hub: room.limits must name only limits of the protocol's LIMITS, got "${name}"`);
        }
        expect(made({ room: { limits: JSON.parse('{"__proto__": 5}') as unknown } })).toBe(`RangeError: Hub: room.limits must name only limits of the protocol's LIMITS, got "__proto__"`);
    });

    it('R10: a function is no object for room or room.limits (TypeError), whatever members it has', () => {
        const f = Object.assign(() => {}, { limits: { MAX_BEHIND: 10 } });
        expect(made({ room: f })).toBe('TypeError: Hub: room must be an object or left out, got function');
        expect(made({ room: { limits: Object.assign(() => {}, { MAX_BEHIND: 10 }) } })).toBe('TypeError: Hub: room.limits must be an object or left out, got function');
        expect(made({ room: { limits: class {} } })).toBe('TypeError: Hub: room.limits must be an object or left out, got function');
    });

    it('QA3: a non-enumerable own member of room.limits is read and checked; a symbol key is no limit', () => {
        const hidden = (value: unknown) => Object.defineProperty({}, 'MAX_BEHIND', { value, enumerable: false });
        expect(made({ room: { limits: hidden(-1) } })).toBe('RangeError: Hub: room.limits.MAX_BEHIND must be a whole number, 0 or more, or Infinity, got -1');
        expect(made({ room: { limits: hidden(10) } })).toBe('made');
        expect(made({ room: { limits: Object.defineProperty({}, 'MAX_BEHND', { value: 1, enumerable: false }) } })).toBe(`RangeError: Hub: room.limits must name only limits of the protocol's LIMITS, got "MAX_BEHND"`);
        expect(made({ room: { limits: { [Symbol('MAX_BEHIND')]: 10 } } })).toBe("RangeError: Hub: room.limits must name only limits of the protocol's LIMITS, got a symbol");
        // a non-enumerable getter is read once, as a spread reads an enumerable one
        let reads = 0;
        const getter = Object.defineProperty({}, 'SNAPSHOT_EVERY', {
            get: () => {
                reads++;
                return 5;
            },
            enumerable: false,
        });
        expect(made({ room: { limits: getter } })).toBe('made');
        expect(reads).toBe(1);
    });

    it('QA3: a non-enumerable limit takes effect: with MAX_BEHIND 0 defined so, a changeset one revision behind is TOO_OLD (with the default it is transformed)', async () => {
        const outcome = async (limits: object): Promise<string[]> => {
            const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 4), authenticate: (t: unknown) => ({ user: String(t), role: 'writer' }) as Identity, room: { clientId: (k: string) => k, limits: limits as never } });
            const got: string[] = [];
            const w = hub.accept({ send: (raw) => got.push(String((JSON.parse(raw) as { type: string; code?: string }).code ?? (JSON.parse(raw) as { type: string }).type)), close: () => {} });
            await w.message(helloText('W', 'w'));
            await w.message(submitText(1, 0, 'a'));
            await w.message(submitText(2, 0, 'b'));
            await settle();
            return got.filter((x) => x !== 'presence');
        };
        expect(await outcome(Object.defineProperty({}, 'MAX_BEHIND', { value: 0, enumerable: false }))).toEqual(['welcome', 'ack', 'TOO_OLD']);
        expect(await outcome({})).toEqual(['welcome', 'ack', 'ack']);
    });
});
