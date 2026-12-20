/**
 * Round 7 of the protocol review, reviewer B, the hub's side (spec 06; record docs/reviews/2026-12-08-r7-triage-protocol.md):
 *
 * - The identity `authenticate` returns is read once, and what was checked is what the frames carry (REQ-S82, R7P-B3).
 * - Families with holes are refused where they are given, by the predicate the parsers use (REQ-S86, 05 REQ-P39; R7P-B4),
 *   and the room keeps a copy.
 * - A frame larger than `maxFrameChars` that a session sends again on every attempt (its hello, its presence state)
 *   stops that session (VERSION) and goes to the operator (REQ-S84, 05 REQ-P40; R7P-B8): it reconnected for ever, and
 *   nobody was told.
 * - `authenticate` returning any false value is AUTH, fatal (REQ-S85, REQ-S16 point 1; QB6).
 */
import type { HubOptions } from '../src/index';
import type { SessionOptions } from '../../client/src/session';
import { describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { LIMITS, MAX_HELLO_CHARS, MAX_PRESENCE_FRAME_CHARS, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { Hub, MemoryStorage, Room } from '../src/index';

const ID = { clientId: (key: string) => key };

/** A hub and one session over the in-memory network; `run` lets fake time pass, delivering everything. */
function world(hubOpts: Partial<HubOptions> = {}, sessionOpts: Partial<SessionOptions> = {}) {
    const clock = new FakeClock();
    const reports: string[] = [];
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), now: () => clock.t, onError: (_u, m) => void reports.push(m), ...hubOpts, room: { ...ID, ...hubOpts.room } });
    const net = new Net(hub);
    let n = 0;
    const session = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('A'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => (n++ === 0 ? 'A' : `A#${n}`), firstSeq: () => 0, ...sessionOpts });
    const said: string[] = [];
    session.on('error', (e) => void said.push(`${e.code}${e.fatal ? ' (fatal)' : ''}: ${e.msg}`));
    const run = async (ms: number) => {
        for (let t = 0; t < ms; t += 1000) {
            await net.settle();
            clock.advance(1000);
        }
        await net.settle();
    };
    return { clock, hub, net, session, said, reports, run };
}

describe('REQ-S82 (R7P-B3): the identity is read once; what was checked is what the frames carry', () => {
    for (const good of [0, 1, 2, 3]) {
        it(`REQ-S82: a user that is "u" for ${good} read(s) and 7 from then on: one read per hello, and either the session is welcomed as "u" or it is refused and the operator told; no frame the client refuses`, async () => {
            let reads = 0;
            const authenticate = () => ({
                get user(): unknown {
                    return ++reads > good ? 7 : 'u';
                },
                role: 'writer',
            });
            const w = world({ authenticate: authenticate as never });
            w.session.start();
            await w.run(3000);
            const hellos = w.net.links.flatMap((l) => l.seen.up).filter((raw) => raw.startsWith('{"type":"hello"')).length;
            expect(reads, 'reads of user').toBe(hellos);
            expect(w.net.refused).toEqual([]);
            if (good >= 1) expect(w.session.user).toBe('u');
            else {
                expect(w.session.phase).not.toBe('live');
                expect(w.reports[0]).toBe('authentication returned an identity no session could read: user is 7');
            }
        });
    }

    it('REQ-S82: Room.join takes a copy too: an identity changed after the join changes nothing the others are told', async () => {
        const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 3), ID);
        const sent: { type: string; user?: unknown; peers?: { user: unknown }[] }[] = [];
        const identity = { user: 'u', role: 'writer' as const };
        await room.join({ send: (m) => void sent.push(m as never), close: () => {} }, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A' }, identity, 'A');
        identity.user = 'changed';
        const other: { type: string; peers?: { user: unknown }[] }[] = [];
        await room.join({ send: (m) => void other.push(m as never), close: () => {} }, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'B' }, { user: 'b', role: 'writer' }, 'B');
        expect(other[0]!.peers!.map((p) => p.user)).toEqual(['u']);
    });
});

describe('REQ-S86 / REQ-P39 (R7P-B4): families with holes are refused where they are given; the room keeps a copy', () => {
    const holey = (): string[] => {
        const a = ['cf', 'dv', 'x'];
        delete a[1];
        return a;
    };
    for (const [name, make] of [['an array with a hole', holey], ['new Array(2)', () => new Array<string>(2)]] as const) {
        it(`REQ-S86: room.families as ${name}: the hub, Room.create and Room.open refuse it (RangeError); no welcome is ever sent with null in caps`, async () => {
            expect(() => new Hub({ anonymousWriters: true, storage: new MemoryStorage(), room: { families: make() } })).toThrow(/^Hub: room\.families must be an array of at most 64 names of 1 to 128 characters/);
            await expect(Room.create('doc', new MemoryStorage(), book(1, 4, 3), { families: make() })).rejects.toThrow(RangeError);
            const storage = new MemoryStorage();
            await Room.create('doc', storage, book(1, 4, 3), ID);
            await expect(Room.open('doc', storage, { families: make() })).rejects.toThrow(/^RoomOptions\.families must be an array/);
        });
    }

    it('REQ-S86: the families a room was given, changed afterwards, are not what its welcomes carry', async () => {
        const families = ['cf'];
        const w = world({ room: { families } }, { families: ['cf'] });
        families.push(null as never);
        w.session.start();
        await w.run(2000);
        expect(w.net.refused).toEqual([]);
        expect(w.session.phase).toBe('live');
        expect(w.session.caps.families).toEqual(['cf']);
    });
});

describe('REQ-S84 / REQ-P40 (R7P-B8): a frame larger than maxFrameChars that the session sends again on every attempt', () => {
    it('REQ-S84: maxFrameChars smaller than the hello: the session stops (VERSION, fatal), does not reconnect, and the operator is told once', async () => {
        const w = world({ maxFrameChars: 60 });
        w.session.start();
        await w.run(600_000);
        expect(w.session.phase).toBe('closed');
        expect(w.said).toEqual(['VERSION (fatal): frame too large: this server takes frames of at most 60 characters']);
        expect(w.net.links).toHaveLength(1);
        expect(w.reports).toHaveLength(1);
        expect(w.reports[0]).toMatch(/^a session's hello of \d+ characters is larger than maxFrameChars \(60\), and the session would send it again on every attempt: it is stopped \(REQ-S84\)$/);
    });

    it('REQ-S84: maxFrameChars smaller than a presence state the session may send: the session stops (VERSION, fatal) instead of reconnecting for ever, and the operator is told', async () => {
        const w = world({ maxFrameChars: 300 });
        w.session.start();
        await w.run(2000);
        expect(w.session.phase).toBe('live');
        w.session.setPresence({ note: 'x'.repeat(400) });
        await w.run(600_000);
        expect(w.session.phase).toBe('closed');
        expect(w.said).toEqual(['VERSION (fatal): frame too large: this server takes frames of at most 300 characters']);
        expect(w.reports).toEqual([expect.stringMatching(/^a session's presence of 4\d\d characters is larger than maxFrameChars \(300\)/)]);
        expect(w.session.stats.connects).toBe(1);
    });

    it('REQ-S84: any other frame that is too large is refused as before (PROTOCOL, not fatal, not reported): one that does not start as a session writes a hello, and one longer than any hello', async () => {
        const reported: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 4, 3), room: ID, maxFrameChars: 200, onError: (_u, m) => void reported.push(m) });
        const answers: unknown[] = [];
        for (const raw of [JSON.stringify({ type: 'ping', t: 1 }).padEnd(201, ' '), ` ${JSON.stringify({ type: 'hello', v: 1 }).padEnd(300, ' ')}`, `{"type":"hello",${'x'.repeat(MAX_HELLO_CHARS)}`]) {
            const p = hub.accept({ send: (m) => void answers.push(JSON.parse(m)), close: () => {} });
            await p.message(raw);
        }
        expect(answers).toEqual(Array.from({ length: 3 }, () => ({ type: 'error', code: 'PROTOCOL', msg: 'frame too large', fatal: false })));
        expect(reported).toEqual([]);
    });

    it('REQ-P40: the bounds hold what a session writes at the longest: a hello with every field at its longest and every character escaped, and a presence of MAX_PRESENCE_CHARS', () => {
        const id = '\u0001'.repeat(LIMITS.MAX_ID_LENGTH);
        const hello = JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: id, key: id, conn: Number.MAX_SAFE_INTEGER, token: '\u0001'.repeat(8192), have: { rev: Number.MAX_SAFE_INTEGER, h: '\u0001'.repeat(64) }, families: Array.from({ length: LIMITS.MAX_FAMILIES }, () => id) });
        expect(hello.length).toBeLessThanOrEqual(MAX_HELLO_CHARS);
        const state = JSON.stringify({ n: 'x'.repeat(LIMITS.MAX_PRESENCE_CHARS - 8) });
        expect(state.length).toBe(LIMITS.MAX_PRESENCE_CHARS);
        expect(`{"type":"presence","state":${state}}`.length).toBe(MAX_PRESENCE_FRAME_CHARS);
    });
});

describe('LIM-73 (QB1, QB2): what the server sends has no bound of its own', () => {
    it('LIM-73: a user of 100 000 characters is served, and goes into the welcome of every other member', async () => {
        const long = 'u'.repeat(100_000);
        const w = world({ authenticate: (() => ({ user: long, role: 'writer' })) as never });
        w.session.start();
        await w.run(2000);
        expect(w.session.phase).toBe('live');
        expect(w.session.user).toBe(long);
        const other = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: w.net.connector('B'), clock: w.clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => 'B', firstSeq: () => 0 });
        other.start();
        await w.run(2000);
        expect(other.phase).toBe('live');
        expect([...other.peers.values()].map((p) => p.user.length)).toEqual([100_000]);
        expect(w.net.refused).toEqual([]);
    });
});

describe('REQ-S85 / REQ-S16 (QB6): authenticate returning any false value is AUTH, fatal', () => {
    for (const no of [null, undefined, false, 0, '']) {
        it(`REQ-S85: ${JSON.stringify(no) ?? 'undefined'}: the session stops with AUTH and does not reconnect`, async () => {
            const w = world({ authenticate: (() => no) as never });
            w.session.start();
            await w.run(60_000);
            expect(w.said).toEqual(['AUTH (fatal): not allowed']);
            expect(w.session.phase).toBe('closed');
            expect(w.net.links).toHaveLength(1);
            expect(w.reports).toEqual([]);
        });
    }
});
