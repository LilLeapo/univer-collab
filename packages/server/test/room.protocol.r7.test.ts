/**
 * Round 7 of the protocol review, reviewer B, the room's side (spec 06; record docs/reviews/2026-12-08-r7-triage-protocol.md):
 *
 * - A stored snapshot the model does not read back as it is stored is not opened (REQ-S81, REQ-S65 point 5; R7P-B2): it
 *   opened, then the room failed at the first join, or the session could not load it (LOAD_FAILED), or loaded another
 *   state and resynced for ever (`diverged`).
 * - The room commits no revision the client's parser refuses (REQ-S83, 05 REQ-P41; R7P-B5): at 2^53 − 1 a changeset is
 *   refused (TOO_LARGE), the document stays open and readable, and opens again.
 * - What the project's tests did not pin (R7P-B9): the answer to a repeated submit (R01, R22), the bound of TOO_OLD (R08).
 */
import type { Entry } from '@univer-collab/protocol';
import type { RoomEvent, Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { bookToJson, emptyBook, OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { after, book, setCell, v } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { Hub, MemoryStorage, Room } from '../src/index';

const ID = { clientId: (key: string) => key };
const G = 'g0';

/** A storage that hands out copies of the snapshot it was given, and keeps what is appended (06 REQ-S3: open again). */
function given(snapshot: StoredSnapshot): Storage & { appended: Entry[] } {
    const appended: Entry[] = [];
    return {
        appended,
        load: async (unit) => (unit === 'doc' ? { snapshot: structuredClone(snapshot), entries: structuredClone(appended), tail: [] } : null),
        create: async () => {
            throw new Error('not in this test');
        },
        append: async (_unit, e) => void appended.push(structuredClone(e)),
        saveSnapshot: async () => {},
    };
}
const at = (rev: number, data: unknown, h = G): StoredSnapshot => ({ rev, h, g: G, data: data as never, seqs: {}, forgot: 0 });

/** One session on a hub over `storage`, run until it rests; what it ended with. */
async function serve(storage: Storage, edits: number[] = []) {
    const clock = new FakeClock();
    const events: RoomEvent[] = [];
    const errors: string[] = [];
    const hub = new Hub({ anonymousWriters: true, storage, room: { ...ID, onEvent: (e) => void events.push(e) }, now: () => clock.t, onError: (_u, m) => void errors.push(m) });
    const net = new Net(hub);
    const editor = new ModelEditor(emptyBook());
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => 'A', firstSeq: () => 0 });
    const said: string[] = [];
    session.on('error', (e) => void said.push(`${e.code}${e.fatal ? ' (fatal)' : ''}`));
    const resyncs: string[] = [];
    session.on('resync', (i) => void resyncs.push(`${i.reason}: ${i.discarded.length} discarded`));
    session.start();
    await net.settle();
    for (const i of edits) {
        expect(editor.local(setCell(i, 0, { c: v(`e${i}`) }))).toBe(null);
        for (let t = 0; t < 5; t++) {
            await net.settle();
            clock.advance(1000);
        }
    }
    await net.settle();
    const room = await hub.peek('doc');
    return { session, editor, room, net, events, errors, said, resyncs };
}

/** a document of one sheet with cells in two rows */
const document = () => bookToJson(after(book(1, 6, 4), setCell(0, 0, { c: v('x') }), setCell(0, 2, { c: v(7) }), setCell(1, 1, { c: v('y') }))) as Record<string, any>;
const sheet = (j: Record<string, any>) => j.sheets[Object.keys(j.sheets)[0]!];
const firstCell = (j: Record<string, any>, value: unknown) => {
    const row = sheet(j).cells[Object.keys(sheet(j).cells)[0]!];
    row[Object.keys(row)[0]!] = value;
};

describe('REQ-S81 / REQ-S65 (R7P-B2): a stored snapshot the model does not read back as it is stored is not opened', () => {
    const NOT_SERVED = /^document doc: the stored snapshot at revision 0 is not valid under transform version \d+: the model does not read it back as it is stored \(REQ-S81\): /;
    const cases: [string, (j: Record<string, any>) => void][] = [
        ['merges: [null]', (j) => void (sheet(j).merges = [null])],
        ['a row of cells that is {a: null}', (j) => void (sheet(j).cells[Object.keys(sheet(j).cells)[0]!] = { a: null })],
        ['a cell that is null', (j) => firstCell(j, null)],
        ['a cell that is 0', (j) => firstCell(j, 0)],
        ['a cell that is "x"', (j) => firstCell(j, 'x')],
        ['a cell that is 1.5', (j) => firstCell(j, 1.5)],
        ['a cell with a member the model has not', (j) => firstCell(j, { c: { v: 'x', t: 1 }, z: 1 })],
        ['rowCount "6"', (j) => void (sheet(j).rowCount = '6')],
        ['a sheet whose props are []', (j) => void (sheet(j).props = [])],
    ];
    for (const [name, change] of cases) {
        it(`REQ-S81: ${name}: refused at open, with what differs`, async () => {
            const data = document();
            change(data);
            await expect(Room.open('doc', given(at(0, data)), ID)).rejects.toThrow(NOT_SERVED);
        });
    }

    it('REQ-S81: the same document with the members of every object in another order is opened, and is the same state', async () => {
        const reversed = (x: unknown): unknown =>
            Array.isArray(x) ? x.map(reversed) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).reverse().map(([k, y]) => [k, reversed(y)])) : x;
        const data = document();
        const other = reversed(data);
        expect(JSON.stringify(other)).not.toBe(JSON.stringify(data));
        const a = (await Room.open('doc', given(at(0, data)), ID))!;
        const b = (await Room.open('doc', given(at(0, other)), ID))!;
        expect(b.digest()).toBe(a.digest());
    });

    it('REQ-S81: through a hub, a session is told INTERNAL (not fatal) and the operator why; no session loads a state the room does not hold', async () => {
        const data = document();
        firstCell(data, 0);
        const s = await serve(given(at(0, data)));
        expect(s.room).toBeNull();
        expect(s.said[0]).toBe('INTERNAL');
        expect(s.errors[0]).toMatch(/^the document could not be loaded: document doc: the stored snapshot at revision 0 is not valid under transform version \d+: the model does not read it back/);
        expect(s.net.refused).toEqual([]);
    });

    it('REQ-S81 / REQ-S3: the unchanged document is served, and what the room stores of it opens again', async () => {
        const storage = given(at(0, document()));
        const s = await serve(storage, [3, 4]);
        expect(s.session.settled).toBe(true);
        expect(s.editor.digest()).toBe(s.room!.digest());
        expect(storage.appended.map((e) => e.rev)).toEqual([1, 2]);
        // a snapshot the room writes is read back as it is written
        const again = new MemoryStorage();
        await Room.create('doc', again, after(book(2, 5, 3), setCell(1, 1, { c: v('z') })), ID);
        const room = (await Room.open('doc', again, ID))!;
        expect(room.digest()).toBe((await Room.open('doc', again, ID))!.digest());
    });
});

describe('REQ-S83 / REQ-P41 (R7P-B5): the room commits no revision past 2^53 − 1', () => {
    const MAX = Number.MAX_SAFE_INTEGER;

    it('REQ-S83: stored at 2^53 − 2: one changeset is committed at 2^53 − 1, the next is refused TOO_LARGE; no frame the client refuses, the operator hears of it, the document opens again', async () => {
        const storage = given(at(MAX - 1, bookToJson(book(1, 8, 4)), 'h'));
        const s = await serve(storage, [0, 1]);
        expect(storage.appended.map((e) => e.rev)).toEqual([MAX]);
        expect(s.net.refused, 'frames the client refuses').toEqual([]);
        expect(s.resyncs).toEqual(['TOO_LARGE: 1 discarded']);
        expect(s.events.filter((e) => e.type === 'reject').map((e) => (e as { msg: string }).msg)).toEqual(['the document has as many revisions as a frame can count']);
        expect(s.session.settled).toBe(true);
        expect(s.session.revision).toBe(MAX);
        expect((await Room.open('doc', storage, ID))!.head).toBe(MAX);
    });

    it('REQ-S83 / LIM-76: stored at 2^53 − 1: the document opens and is read; every changeset is refused, none committed', async () => {
        const storage = given(at(MAX, bookToJson(book(1, 8, 4)), 'h'));
        const s = await serve(storage, [0]);
        expect(storage.appended).toEqual([]);
        expect(s.net.refused).toEqual([]);
        expect(s.resyncs).toEqual(['TOO_LARGE: 1 discarded']);
        expect(s.session.revision).toBe(MAX);
    });
});

type Frame = { type: string; [k: string]: unknown };
/** a connection to the hub driven frame by frame; what it was sent, parsed */
function peer(hub: Hub) {
    const out: Frame[] = [];
    const p = hub.accept({ send: (raw) => void out.push(JSON.parse(raw) as Frame), close: () => {} });
    const say = async (msg: object) => {
        await p.message(JSON.stringify(msg));
        await hub.idle();
    };
    return { out, say, last: (type: string) => out.filter((m) => m.type === type).at(-1) };
}
const hello = (key: string) => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
const submit = (seq: number, base: number, r: number, text: string) => ({ type: 'submit', seq, base, ops: [setCell(r, 0, { c: v(text) })] });

describe('R7P-B9: what the room tests did not pin', () => {
    it('REQ-P4 (R01, R22): a submit that was committed, received again after others committed, gets the answer it got then: its own revision and history hash', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        const b = peer(hub);
        await a.say(hello('A'));
        await b.say(hello('B'));
        await a.say(submit(1, 0, 0, 'a'));
        const first = a.last('ack')!;
        expect(first).toMatchObject({ seq: 1, rev: 1 });
        await b.say(submit(1, 1, 1, 'b1'));
        await b.say(submit(2, 2, 2, 'b2'));
        expect((await hub.peek('doc'))!.head).toBe(3);
        await a.say(submit(1, 0, 0, 'a'));
        expect(a.out.filter((m) => m.type === 'ack')).toEqual([first, first]);
        const room = (await hub.peek('doc'))!;
        expect(first.h).toBe(room.entries()[0]!.h);
        expect(first.h).not.toBe(room.hash);
    });

    it('REQ-S6 / REQ-P15 (R08): a submit based exactly MAX_BEHIND revisions back is transformed and committed; one more is TOO_OLD', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: { ...ID, limits: { MAX_BEHIND: 2 } } });
        const a = peer(hub);
        const b = peer(hub);
        await a.say(hello('A'));
        await b.say(hello('B'));
        for (let i = 0; i < 3; i++) await b.say(submit(i + 1, i, 4 + i, `b${i}`));
        expect((await hub.peek('doc'))!.head).toBe(3);
        await a.say(submit(1, 0, 0, 'three behind'));
        expect(a.last('reject')).toMatchObject({ seq: 1, code: 'TOO_OLD' });
        await a.say(submit(2, 1, 0, 'two behind'));
        expect(a.last('ack')).toMatchObject({ seq: 2, rev: 4 });
    });
});
