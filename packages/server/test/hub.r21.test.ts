/**
 * Round 21 of the protocol review (docs/reviews/2026-12-13-r21-triage-protocol.md), the hub, point tests:
 *
 * - R21P-A2 (06 REQ-S186, REQ-S15, REQ-S40, REQ-S181 points 3, 4 (a), (h), 6): a presence or a ping calls no storage. The
 *   hub hands the connection's next frame to the room once it is in the room's queue, not once the room is done with it.
 *   Before, the hub waited for each frame to be done, and the room put another identity's held changeset in at the end
 *   of the queue in the same turn as the one ahead of it finished, before the hub handed the next frame over: each ping
 *   and presence of a connection cost a whole pass of the queue, and its next submit waited behind them (reviewer A's
 *   b4-presence: an honest user with a moving cursor next to an honest user with two tabs reconnected 48 times an hour).
 *   What stays: a hello or a submit is followed only once the room is done with it (a submit's time held outside the
 *   queue included), so a connection's frames still take effect in the order it sent them; a presence or a ping counts
 *   as waiting (REQ-S40) until the room is done with it, with the same errors (what is left: 10 LIM-186, parsed presences
 *   and pings in the queue, at most `maxPendingFrames` of a connection). What `Peer.message` returns settles when
 *   the next frame may follow (06 §2.2), so a transport that pauses reading (REQ-S41) reads on after a presence or a
 *   ping, and stays paused while a hello or a submit is not done.
 * - The worlds with real 07 sessions (pings at every tick, a moving cursor) are in hub.worlds.r21.test.ts.
 * - R21P-A3 (06 REQ-S76, REQ-S55; 05 REQ-P50): `room.families` that throws when read (a revoked Proxy, a trap, an element
 *   getter, a `length` that throws a non-Error) is the hub's and the room's RangeError (reviewer A's b6-families, 8 cells).
 * - Reviewer A's QA1 (06 REQ-S55): `room` and `room.limits` are objects or left out, and `room.limits` names only limits;
 *   QA2: `onError` is refused in the words of the other function options.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Identity, Peer } from '../src/index';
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
const presenceText = (x: number) => JSON.stringify({ type: 'presence', state: { x } });
const pingText = (t: number, pad = 0) => JSON.stringify({ type: 'ping', t }).padEnd(pad, ' ');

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
    /** a connection that sends its hello, and right behind it (without waiting for the welcome) the frames given */
    const open = async (name: string, token: string, ...then: string[]): Promise<Client> => {
        const c: Client = { name, closed: false, peer: undefined as unknown as Peer, send: (raw) => c.peer.message(raw) };
        c.peer = hub.accept({
            send: (raw) => {
                const m = JSON.parse(raw) as Record<string, unknown>;
                if (m.type === 'presence') log.push(`${name} hears ${String(m.client)}${m.leave ? ' leave' : ''}`);
                else log.push(`${name} ${String(m.type)}${m.rev !== undefined ? ` ${String(m.rev)}` : ''}${m.type === 'error' ? ` ${String(m.msg)}` : ''}`);
            },
            close: () => {
                c.closed = true;
            },
        });
        void c.send(helloText(name, token));
        for (const raw of then) void c.send(raw);
        await settle();
        return c;
    };
    return { storage, hub, open };
}

const appends = () => log.filter((x) => x.startsWith('append'));
const at = (x: string) => log.indexOf(x);

describe('R21P-A2 / 06 REQ-S186: a presence or a ping is followed once it is in the room\'s queue', () => {
    it("H's ping, presence and submit, sent while Z has one changeset in the queue and one held: all three go in behind Z's first, so H's changeset is stored before Z's second (each waited a pass before)", async () => {
        const { storage, open } = hubWorld();
        const z1 = await open('Z1', 'z');
        const z2 = await open('Z2', 'z');
        const h = await open('H', 'h');
        storage.open = false;
        log.length = 0;
        void z1.send(submitText(1, 0, 'z1'));
        await settle();
        void z2.send(submitText(1, 0, 'z2'));
        await settle();
        void h.send(pingText(1));
        void h.send(presenceText(1));
        void h.send(submitText(1, 0, 'h'));
        await settle();
        expect(log).toEqual(['append Z1:1']);
        // Z1's append is done: Z2's held changeset goes in at the end of the queue, behind H's three frames
        storage.release();
        await settle();
        expect(appends()).toEqual(['append Z1:1', 'append H:1']);
        expect(at('H pong')).toBeGreaterThan(at('Z1 ack 1'));
        expect(at('Z1 hears H')).toBeGreaterThan(at('H pong'));
        expect(at('append H:1')).toBeGreaterThan(at('Z1 hears H'));
        storage.release();
        await settle();
        expect(appends()).toEqual(['append Z1:1', 'append H:1', 'append Z2:1']);
        storage.open = true;
        storage.release();
        await settle();
        expect(at('Z2 ack 3')).toBeGreaterThan(at('H ack 2'));
        void [z1, z2, h];
    });

    it("pings only (07 sends one at each 15 s tick): H's two pings and its submit all go in behind Z's first changeset", async () => {
        const { storage, open } = hubWorld();
        const z1 = await open('Z1', 'z');
        const z2 = await open('Z2', 'z');
        const h = await open('H', 'h');
        storage.open = false;
        log.length = 0;
        void z1.send(submitText(1, 0, 'z1'));
        await settle();
        void z2.send(submitText(1, 0, 'z2'));
        await settle();
        void h.send(pingText(1));
        void h.send(pingText(2));
        void h.send(submitText(1, 0, 'h'));
        await settle();
        storage.release();
        await settle();
        expect(appends()).toEqual(['append Z1:1', 'append H:1']);
        expect(log.filter((x) => x === 'H pong')).toHaveLength(2);
        storage.open = true;
        storage.release();
        storage.release();
        await settle();
        void [z1, z2, h];
    });
});

describe("R21P-A2 / 06 REQ-S186, REQ-S181 point 4 (a), (h): a connection's frames still take effect in the order it sent them", () => {
    it("B (u) sends a ping, a changeset held behind A of u, a presence: the ping goes in behind A's changeset, ahead of B's; the presence only after B's ack; V (v) is served meanwhile", async () => {
        const { storage, open } = hubWorld();
        const a = await open('A', 'u');
        const b = await open('B', 'u');
        const w = await open('V', 'v');
        storage.open = false;
        log.length = 0;
        void a.send(submitText(1, 0, 'a'));
        await settle();
        void b.send(pingText(1));
        void b.send(submitText(1, 0, 'b'));
        void b.send(presenceText(1));
        await settle();
        void w.send(pingText(2));
        void w.send(presenceText(2));
        await settle();
        expect(log).toEqual(['append A:1']);
        storage.open = true;
        storage.release();
        await settle();
        expect(at('A ack 1')).toBeGreaterThan(0);
        // B's ping went in before its changeset was held, so it is answered first; the presence after the changeset is
        // heard only after B's ack (it never overtakes the changeset held ahead of it)
        expect(at('B pong')).toBeGreaterThan(at('A ack 1'));
        expect(at('B ack 2')).toBeGreaterThan(at('B pong'));
        expect(at('A hears B')).toBeGreaterThan(at('B ack 2'));
        // V's ping and presence both went in behind A's changeset, ahead of B's held one (before round 21 V's presence
        // went in only once its ping was answered, behind B's changeset)
        expect(at('V pong')).toBeGreaterThan(at('A ack 1'));
        expect(at('A hears V')).toBeGreaterThan(at('V pong'));
        expect(at('A hears V')).toBeLessThan(at('B ack 2'));
        void [a, b, w];
    });

    it("a hello is followed only once the room is done with it: Z's three connections each send hello and submit back to back, and still one of Z's changesets is in the queue at a time (REQ-S181)", async () => {
        const { storage, open } = hubWorld();
        storage.open = false;
        const z1 = open('Z1', 'z', submitText(1, 0, 'z1'));
        const z2 = open('Z2', 'z', submitText(1, 0, 'z2'));
        const z3 = open('Z3', 'z', submitText(1, 0, 'z3'));
        await Promise.all([z1, z2, z3]);
        const h = open('H', 'h', submitText(1, 0, 'h'));
        await settle();
        expect(appends()).toEqual(['append Z1:1']);
        for (let i = 0; i < 3; i++) {
            storage.release();
            await settle();
        }
        // Z2's changeset went in when Z1's was done, ahead of H's, whose submit came to the room only once H was welcomed
        expect(appends()).toEqual(['append Z1:1', 'append Z2:1', 'append H:1', 'append Z3:1']);
        storage.open = true;
        storage.release();
        await settle();
        await h;
    });

    it('a connection that goes after its presence went into the queue: the presence is heard, then the leave', async () => {
        const { storage, open } = hubWorld();
        const z = await open('Z', 'z');
        const h = await open('H', 'h');
        storage.open = false;
        log.length = 0;
        void z.send(submitText(1, 0, 'z'));
        await settle();
        void h.send(presenceText(1));
        await settle();
        const gone = h.peer.closed();
        await settle();
        expect(log).toEqual(['append Z:1']);
        storage.open = true;
        storage.release();
        await gone;
        await settle();
        expect(at('Z hears H')).toBeGreaterThan(at('Z ack 1'));
        expect(at('Z hears H leave')).toBeGreaterThan(at('Z hears H'));
    });
});

describe('R21P-A2 / 06 REQ-S40, §2.2: a presence or a ping in the room\'s queue still waits until the room is done with it', () => {
    it("maxPendingFrames 3: three pings in the room's queue behind an append, one more is 'too many frames waiting'", async () => {
        const { storage, open } = hubWorld({ maxPendingFrames: 3 });
        const z = await open('Z', 'z');
        const h = await open('H', 'h');
        storage.open = false;
        log.length = 0;
        void z.send(submitText(1, 0, 'z'));
        await settle();
        void h.send(pingText(1));
        void h.send(pingText(2));
        void h.send(pingText(3));
        await settle();
        expect(log).toEqual(['append Z:1']);
        void h.send(pingText(4));
        await settle();
        expect(log).toContain('H error too many frames waiting');
        expect(h.closed).toBe(true);
        storage.open = true;
        storage.release();
        await settle();
        void z;
    });

    it("maxPendingChars (twice maxFrameChars 1 000): two pings of 900 characters in the room's queue, a third is 'too much waiting'", async () => {
        const { storage, open } = hubWorld({ maxFrameChars: 1000 });
        const z = await open('Z', 'z');
        const h = await open('H', 'h');
        storage.open = false;
        log.length = 0;
        void z.send(submitText(1, 0, 'z'));
        await settle();
        void h.send(pingText(1, 900));
        void h.send(pingText(2, 900));
        await settle();
        expect(log).toEqual(['append Z:1']);
        void h.send(pingText(3, 900));
        await settle();
        expect(log).toContain('H error too much waiting');
        storage.open = true;
        storage.release();
        await settle();
        void z;
    });

    it("what Peer.message returns (06 §2.2): for a ping or a presence once it is in the room's queue, before it is answered, so a transport that pauses reads on (REQ-S41); for a submit only once the room is done with it", async () => {
        const { storage, open } = hubWorld();
        const z = await open('Z', 'z');
        const h = await open('H', 'h');
        storage.open = false;
        log.length = 0;
        void z.send(submitText(1, 0, 'z'));
        await settle();
        const settled: string[] = [];
        void h.send(pingText(1)).then(() => settled.push('ping'));
        void h.send(presenceText(1)).then(() => settled.push('presence'));
        await settle();
        expect(settled).toEqual(['ping', 'presence']);
        expect(log).toEqual(['append Z:1']);
        void h.send(submitText(1, 0, 'h')).then(() => settled.push('submit'));
        await settle();
        expect(settled).toEqual(['ping', 'presence']);
        storage.open = true;
        storage.release();
        await settle();
        expect(settled).toEqual(['ping', 'presence', 'submit']);
        expect(log).toContain('H ack 2');
        void z;
    });
});

describe("R21P-A3 / 06 REQ-S76: room.families that throws when read (reviewer A's b6-families)", () => {
    const revoked = (): unknown => {
        const r = Proxy.revocable([], {});
        r.revoke();
        return r.proxy;
    };
    const getterAt0 = (): unknown => {
        const a: unknown[] = [];
        Object.defineProperty(a, 0, {
            get: () => {
                throw new Error('element getter was called');
            },
            enumerable: true,
        });
        return a;
    };
    const values: [string, () => unknown][] = [
        ['a string (control)', () => 'sheets'],
        ['a revoked proxy of an array', revoked],
        [
            'a proxy of an array whose get trap throws',
            () =>
                new Proxy(['x'], {
                    get: () => {
                        throw new Error('get trap was called');
                    },
                }),
        ],
        ['an array whose element 0 is a throwing getter', getterAt0],
        [
            'an array whose length (a proxy) throws a non-Error',
            () =>
                new Proxy([], {
                    get: (t, k) => {
                        if (k === 'length') throw 42;
                        return Reflect.get(t, k);
                    },
                }),
        ],
    ];
    const outcome = async (f: () => unknown): Promise<string> => {
        try {
            await f();
            return 'accepted';
        } catch (e) {
            return `${(e as Error)?.constructor?.name ?? typeof e}: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
        }
    };
    for (const [what, value] of values) {
        it(`${what}: new Hub and Room.create throw their RangeError`, async () => {
            expect(await outcome(() => new Hub({ storage: new MemoryStorage(), room: { families: value() as never } }))).toMatch(/^RangeError: Hub: room\.families must be an array of at most 64 names/);
            expect(await outcome(() => Room.create('D', new MemoryStorage(), book(1, 4, 4), { families: value() as never }))).toMatch(/^RangeError: RoomOptions\.families must be an array of at most 64 names/);
        });
    }
});

describe("reviewer A's QA1, QA2 / 06 REQ-S55: the option containers, the limits' names, onError", () => {
    const made = (opts: Record<string, unknown>): string => {
        try {
            new Hub({ storage: new MemoryStorage(), ...opts } as never);
            return 'made';
        } catch (e) {
            return `${(e as Error).name}: ${(e as Error).message}`;
        }
    };
    const revoked = (): unknown => {
        const r = Proxy.revocable({}, {});
        r.revoke();
        return r.proxy;
    };

    it('room and room.limits: an object or left out; a revoked Proxy, a string, an array, null or a trap that throws is a TypeError', () => {
        expect(made({ room: revoked() })).toBe('TypeError: Hub: room must be an object or left out, got an object');
        expect(made({ room: { limits: revoked() } })).toBe('TypeError: Hub: room.limits must be an object or left out, got an object');
        expect(made({ room: { limits: 'abc' } })).toBe('TypeError: Hub: room.limits must be an object or left out, got "abc"');
        expect(made({ room: { limits: [5] } })).toBe('TypeError: Hub: room.limits must be an object or left out, got [5]');
        expect(made({ room: null })).toBe('TypeError: Hub: room must be an object or left out, got null');
        expect(made({ room: { limits: new Proxy({}, { ownKeys: () => { throw new Error('trap'); } }) } })).toBe('TypeError: Hub: room.limits must be an object or left out, got an object');
        expect(made({ room: {} })).toBe('made');
        expect(made({ room: { limits: {} } })).toBe('made');
        expect(made({})).toBe('made');
    });

    it('room.limits names only limits: a misspelt name or a limit of the session is a RangeError; an inherited member is not read', () => {
        expect(made({ room: { limits: { MAX_BEHND: 10 } } })).toBe('RangeError: Hub: room.limits must name only limits of the protocol\'s LIMITS, got "MAX_BEHND"');
        expect(made({ room: { limits: { CATCHUP_SLICE_WORK: 1 } } })).toBe('RangeError: Hub: room.limits must name only limits of the protocol\'s LIMITS, got "CATCHUP_SLICE_WORK"');
        expect(made({ room: { limits: { MAX_BEHIND: 10, SNAPSHOT_EVERY: 5 } } })).toBe('made');
        expect(made({ room: { limits: Object.create({ MAX_BEHIND: -1 }) } })).toBe('made');
    });

    it('onError: a function or left out, in the words of the other function options', () => {
        expect(made({ onError: 'log' })).toBe('TypeError: Hub: onError must be a function or left out, got string');
        expect(made({ onError: null })).toBe('TypeError: Hub: onError must be a function or left out, got null');
        expect(made({ onError: [] })).toBe('TypeError: Hub: onError must be a function or left out, got an array');
        expect(made({ onError: () => {} })).toBe('made');
    });
});
