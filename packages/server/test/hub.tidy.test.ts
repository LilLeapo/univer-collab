/**
 * The wrap-up tidy of the protocol (docs/reviews/2026-12-14-wrapup-triage-server.md), the hub, point tests:
 *
 * - R24P-A1, R24P-A2 (06 REQ-S189, REQ-S188, REQ-S40 point 3, REQ-S55): reviewer A's mutants S7 (a place's own settlement no
 *   longer takes it off the count), S13 (`early`'s `<=` made `<`) and O2 (`ownMembers` assigning instead of defining, so an
 *   own `__proto__` member of `room` becomes the copy's prototype) survived the project's tests; reviewer A's `q1-slots`
 *   cases D, P, I/J and O2 kill them, ported here.
 * - R24P-B2 (06 REQ-S40 step 1, REQ-S84): reviewer B's mutant of `Hub.message` without `if (finished || !open) return chain;`
 *   survived; B's `b10-closed-frames` kills it: frames that come after the connection was closed are not listened to, so an
 *   oversized `hello` or `presence` of a closed connection is no "stopped session" for the operator.
 *   The final tidy (docs/reviews/2026-12-14-final-tidy.md, wrap-up reviewer B's RW-B4): the condition's `!open` half on
 *   its own, a connection the hub closed itself whose transport has not said `closed()` yet (B's SH03 kept only
 *   `finished`; B's `t7-frames-after-hub-close` kills it, ported).
 * - R24P-B2, `room.ts`'s `told` (06 REQ-S154): B's mutant that sends a synchronous answer of `Connection.send` (`true`,
 *   `undefined`, a number) down the thenable path survived; it tells the ledger some reactions late. Killed here by the
 *   spec's order: the ledger is told in the step that sent the reject, before any reaction queued in that step.
 *
 * The count of a connection shows only one way, REQ-S40 point 3: `probe` hands pings to the connection all in one go (no
 * frame of it can be handled in between) and counts how many are taken before `too many frames waiting`; with
 * `maxPendingFrames` F and a count c, exactly F − c are taken. Keys, identities and states are ASCII letters and digits; the
 * only parsed text with `__proto__` has no backslash (LIM-46 cannot be involved).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Connection, HubOptions, Identity, Peer, RoomOptions } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../src/index';

const tick = () => new Promise<void>((r) => setImmediate(r));
const ticks = async (n = 8) => {
    for (let i = 0; i < n; i++) await tick();
};

/** appends wait while `stuck`: the room's queue waits on storage */
class Stuck extends MemoryStorage {
    stuck = false;
    private gos: (() => void)[] = [];
    override async append(unit: string, entry: Entry) {
        if (this.stuck) await new Promise<void>((r) => this.gos.push(r));
        return super.append(unit, entry);
    }
    go() {
        this.stuck = false;
        for (const g of this.gos.splice(0)) g();
    }
}

interface X {
    peer: Peer;
    closed: boolean;
    errors: string[];
    heard: string[];
}

/** a writer A, an observer O and a reader X (whose presence O hears) in one room; `stall` makes A's submit wait on storage */
async function setup(opts: Partial<HubOptions> = {}) {
    const storage = new Stuck();
    const authenticate = (token: unknown) => ({ user: String(token).replace(/^r:/, ''), role: String(token).startsWith('r:') ? 'reader' : 'writer' }) as Identity;
    const hub = new Hub({ storage, create: () => book(1, 4, 4), authenticate, room: { clientId: (k: string) => k }, maxFrameChars: 3000, ...opts });
    const open = (): X => {
        const c: X = { peer: undefined as unknown as Peer, closed: false, errors: [], heard: [] };
        c.peer = hub.accept({
            send: (raw) => {
                const f = JSON.parse(raw) as Record<string, unknown>;
                if (f.type === 'error') c.errors.push(String(f.msg));
                if (f.type === 'presence' && f.client === 'kx' && f.state !== undefined) c.heard.push(f.state === null ? 'null' : String((f.state as { n?: unknown }).n));
            },
            close: () => (c.closed = true),
        });
        return c;
    };
    const hello = (key: string, token: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: 1, token });
    const a = open();
    const o = open();
    const x = open();
    await a.peer.message(hello('ka', 'A'));
    await o.peer.message(hello('ko', 'r:O'));
    await x.peer.message(hello('kx', 'r:X'));
    o.heard.length = 0;
    const stall = async () => {
        storage.stuck = true;
        void a.peer.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('a') })] }));
        await ticks();
    };
    return { hub, storage, a, o, x, stall };
}

const presence = (n: number) => JSON.stringify({ type: 'presence', state: { n } });
const ping = (t: number) => JSON.stringify({ type: 'ping', t });

/** hands a frame the way a pausing transport does; whether the hub handed on (the promise settled) within a few reactions */
async function handedOn(x: X, raw: string): Promise<boolean> {
    let done = false;
    void x.peer.message(raw).then(() => (done = true));
    for (let i = 0; i < 6 && !done; i++) await tick();
    return done;
}

/** REQ-S40 point 3 read off: how many pings, handed all at once, are taken before `too many frames waiting` */
function probe(x: X, most: number): number {
    let taken = 0;
    for (let i = 0; i < most + 2; i++) {
        void x.peer.message(ping(1000 + i));
        if (x.closed) break;
        taken++;
    }
    return taken;
}

describe('tidy, R24P-A1/A2: the presence places of REQ-S189 come off the count (reviewer A\'s q1-slots, ported)', () => {
    it('q1-slots D: after the queue moves on nothing counts (merged places, pings, the places\' reactions)', async () => {
        const w = await setup({ maxPendingFrames: 8 });
        await w.stall();
        for (const f of [presence(1), presence(2), ping(1), presence(3), presence(4), presence(5), ping(2)]) expect(await handedOn(w.x, f)).toBe(true);
        w.storage.go();
        await w.hub.idle();
        await ticks();
        expect(w.o.heard).toEqual(['2', '5']);
        expect(probe(w.x, 8)).toBe(8);
    });
    it('q1-slots P: an idle room: 1 100 presences, each handled at once by its place\'s reaction, leave nothing counted', async () => {
        // what a cursor that moves for two minutes sends (07 REQ-C41: one in 100 ms); maxPendingChars Infinity so that the
        // probe reads the frames' count (with 6 000 the pings' characters end it first)
        const w = await setup({ maxPendingChars: Infinity });
        for (let i = 0; i < 1100; i++) expect(await handedOn(w.x, presence(i))).toBe(true);
        await w.hub.idle();
        await ticks();
        expect(w.o.heard.length).toBe(1100);
        expect(probe(w.x, 1024)).toBe(1024);
    });
});

describe('tidy, R24P-A1: REQ-S188\'s condition for handing a presence on early (reviewer A\'s q1-slots I/J, ported)', () => {
    it('I: maxPendingFrames 1: a presence is not handed on early (the place it takes would be the last)', async () => {
        const w = await setup({ maxPendingFrames: 1 });
        await w.stall();
        expect(await handedOn(w.x, presence(1))).toBe(false);
    });
    it('J: the characters condition is <=: equality hands on, one character less does not', async () => {
        const p = presence(2);
        const w2 = await setup({ maxFrameChars: 500, maxPendingChars: 500 + p.length });
        await w2.stall();
        expect(await handedOn(w2.x, p)).toBe(true);
        const w3 = await setup({ maxFrameChars: 500, maxPendingChars: 500 + p.length - 1 });
        await w3.stall();
        expect(await handedOn(w3.x, p)).toBe(false);
    });
});

describe('tidy, R24P-A2: the Hub reads room through ownMembers (06 REQ-S55; reviewer A\'s q1-slots O2, ported)', () => {
    it('O2: an own __proto__ member of room is a member, not the copy\'s prototype (its limits are not read)', () => {
        const room = JSON.parse('{"__proto__":{"limits":{"MAX_BEHIND":-1}}}') as object;
        expect(Object.getPrototypeOf(room)).toBe(Object.prototype);
        expect(Object.keys(room)).toEqual(['__proto__']);
        expect(() => new Hub({ storage: new MemoryStorage(), room })).not.toThrow();
    });
});

describe('tidy, R24P-B2: a frame after the connection was closed is not listened to (06 REQ-S40 step 1; reviewer B\'s b10)', () => {
    it('oversized hello and presence frames, a number and a long string after close: nothing sent, closed again or reported', async () => {
        const reports: string[] = [];
        const hub = new Hub({ storage: new MemoryStorage(), create: () => emptyBook(), anonymousWriters: true, maxFrameChars: 200, onError: (_u, m) => void reports.push(m) });
        let sends = 0;
        let closes = 0;
        const peer = hub.accept({ send: () => void sends++, close: () => void closes++ });
        await peer.closed();
        const c0 = closes;
        const big = JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', token: 'x'.repeat(400) });
        expect(big.length).toBeGreaterThan(200);
        await peer.message(big);
        await peer.message(123 as unknown as string);
        await peer.message('y'.repeat(500));
        await peer.message(JSON.stringify({ type: 'presence', state: { a: 'z'.repeat(400) } }));
        await hub.idle();
        expect({ sends, closes: closes - c0, reports }).toEqual({ sends: 0, closes: 0, reports: [] });
    });
    it('RW-B4: closed by the hub (a bad hello), before the transport\'s closed(): an oversized hello and a ping handed after that are not listened to (reviewer B\'s t7)', async () => {
        const reports: string[] = [];
        const hub = new Hub({ storage: new MemoryStorage(), create: () => emptyBook(), anonymousWriters: true, maxFrameChars: 200, onError: (_u, m) => void reports.push(m) });
        let sends = 0;
        let closes = 0;
        const peer = hub.accept({ send: () => void sends++, close: () => void closes++ });
        await peer.message(JSON.stringify({ type: 'hello', v: 'nope' }));
        // the hub answered the bad hello and closed the connection; the transport has not called closed()
        expect({ sends, closes, reports: reports.length }).toEqual({ sends: 1, closes: 1, reports: 0 });
        const big = JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', token: 'x'.repeat(400) });
        expect(big.length).toBeGreaterThan(200);
        await peer.message(big);
        await peer.message(JSON.stringify({ type: 'ping', t: 2 }));
        await hub.idle();
        expect({ sends, closes, reports }).toEqual({ sends: 1, closes: 1, reports: [] });
    });
    it('control: the same oversized hello on an open connection is reported (REQ-S84), so the case above can fail', async () => {
        const reports: string[] = [];
        const hub = new Hub({ storage: new MemoryStorage(), create: () => emptyBook(), anonymousWriters: true, maxFrameChars: 200, onError: (_u, m) => void reports.push(m) });
        const peer = hub.accept({ send: () => {}, close: () => {} });
        await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', token: 'x'.repeat(400) }));
        await hub.idle();
        expect(reports.length).toBe(1);
    });
});

describe('tidy, R24P-B2: the ledger is told in the step that sent the reject when send answers at once (06 REQ-S154; room.ts told)', () => {
    it('answers undefined, true and 0: told before a reaction queued by the send itself runs', async () => {
        for (const answer of [undefined, true, 0]) {
            const told: string[] = [];
            const guard = { verdict: () => 'refuse' as const, failed: () => {}, stored: () => {}, snapshot: () => {}, told: (c: string, s: number) => void told.push(`${c} ${s}`) };
            const room = (await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { clientId: (k: string) => k, appendGuard: guard } as RoomOptions))!;
            let seen: string[] | null = null;
            const conn: Connection = {
                send: (m) => {
                    if (m.type === 'reject') queueMicrotask(() => (seen = [...told]));
                    return answer as never;
                },
                close: () => {},
            };
            await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'A', conn: 1 }, { user: 'u', role: 'writer' } as Identity);
            await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
            expect(seen).toEqual(['A 1']);
            expect(told).toEqual(['A 1']);
        }
    });
});
