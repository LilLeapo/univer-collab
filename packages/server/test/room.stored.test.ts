/**
 * A stored document that today's rules refuse is not opened (06 REQ-S65, REQ-S73, R5P-F1, R6P-A4): a snapshot with a
 * key the model does not allow, a log entry `validateOps` refuses, a kept tail whose older entries are such entries,
 * and a snapshot or an entry with a field that no session could read in the frame that carries it.
 *
 * This file stays apart from the others: it builds objects that hold a key with a backslash, which on Node 24
 * (V8 13.6) makes JSON.parse misread later escaped keys in the same place (02 REQ-M41, 10 LIM-46, LIM-50). Nothing
 * here must start clean afterwards. Such objects are built with `Object.fromEntries` and `Object.defineProperty`,
 * never parsed, and handed to the room by a storage that gives out the objects it was given (`given`):
 * `MemoryStorage`, like `FileStorage`, does not parse a text with such a key (06 REQ-S67, R6 D7).
 */
import type { Op } from '@univer-collab/ot';
import type { Entry, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { applyOp, bookToJson, emptyBook, OT_VERSION, validateOps } from '@univer-collab/ot';
import { chainHash, nestsDeeperThan, parseServerMessage, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { Hub, MemoryStorage, Room } from '../src/index';

/**
 * A storage that hands out the objects it was given, unparsed (06 REQ-S65 is the room's check; this is what a storage
 * of a deployment may hand it). `loads` counts the loads.
 */
function given(snapshot: StoredSnapshot, entries: Entry[] = [], tail: Entry[] = []): Storage & { loads: number } {
    const s = {
        loads: 0,
        load: async (unit: string) => {
            s.loads++;
            return unit === 'doc' ? { snapshot, entries, tail } : null;
        },
        create: async () => {
            throw new Error('not in this test');
        },
        append: async () => {
            throw new Error('not in this test');
        },
        saveSnapshot: async () => {
            throw new Error('not in this test');
        },
    };
    return s;
}

/** The snapshot at revision 0 of a sheet of 8 × 4, with `cells` as the cells of its one sheet. */
function withCells(cells: object): StoredSnapshot {
    const data = bookToJson(book(1, 8, 4)) as { sheets: Record<string, { cells: object }> };
    const ids = Object.keys(data.sheets);
    expect(ids, 'one sheet').toHaveLength(1);
    data.sheets[ids[0]!]!.cells = cells;
    return { rev: 0, h: G, g: G, data: data as never, seqs: {}, forgot: 0 };
}

/** `{ [key]: value }`, built without an object literal or a parse */
const keyed = (key: string, value: unknown) => Object.fromEntries([[key, value]]) as Record<string, unknown>;

const ID = { clientId: (key: string) => key };
const G = 'genesis-of-doc';

function entry(rev: number, prev: string, ops: Op[], client = 'w'): Entry {
    return { rev, client, seq: rev, user: 'u', h: chainHash(prev, client, rev, ops), ops };
}

/** A chain of entries from G, each with one operation. */
function chain(ops: Op[]): Entry[] {
    const out: Entry[] = [];
    for (const op of ops) out.push(entry(out.length + 1, out.at(-1)?.h ?? G, [op]));
    return out;
}

/** A stored document as texts, the way the storage keeps it; `cells` replaces the empty cells of sheet s1 as text. */
function stored(o: { rev?: number; h?: string; data?: unknown; cells?: string; entries?: Entry[] }): MemoryStorage {
    const rev = o.rev ?? 0;
    let snapshot = JSON.stringify({ rev, h: o.h ?? G, g: G, data: o.data ?? bookToJson(book(1, 8, 4)), seqs: {}, forgot: 0 });
    if (o.cells !== undefined) {
        expect(snapshot.split('"cells":{}').length, 'one sheet without cells').toBe(2);
        snapshot = snapshot.replace('"cells":{}', `"cells":${o.cells}`);
    }
    const entries = (o.entries ?? []).map((e) => JSON.stringify(e));
    const storage = new MemoryStorage();
    storage.restore('doc', { snapshot, at: rev, entries, last: Math.max(rev, o.entries?.at(-1)?.rev ?? 0) });
    return storage;
}

function conn() {
    const sent: ServerMessage[] = [];
    const c: Connection & { sent: ServerMessage[] } = { sent, send: (m) => void sent.push(JSON.parse(JSON.stringify(m)) as ServerMessage), close: () => {} };
    return c;
}
const hello = (key: string, have?: { rev: number; h: string }) => ({ type: 'hello' as const, v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, ...(have ? { have } : {}) });
const WRITER = { user: 'u', role: 'writer' as const };

describe('REQ-S65 / R5P-F1: a stored document that today\'s rules refuse is not opened', () => {
    it('REQ-S65: a snapshot that holds a key the model does not allow, at any depth, in an object or in an array', async () => {
        // "__proto__" as an own member, as JSON.parse makes it
        const proto = Object.defineProperty({}, '__proto__', { value: 1, enumerable: true, writable: true, configurable: true });
        const cells: [string, object][] = [
            // a key with a backslash in a cell's custom data
            ['backslash', { 0: { 0: { x: keyed('\\', 1) } } }],
            // "__proto__" under an array in a cell's custom data
            ['__proto__', { 0: { 0: { x: [{ a: [proto] }] } } }],
            // a key with a backslash deeper down, under arrays
            ['deeper', { 3: { 2: { x: { k: { m: [[keyed('a\\b', 0)]] } } } } }],
        ];
        for (const [name, c] of cells) {
            await expect(Room.open('doc', given(withCells(c)), ID), name).rejects.toThrow(
                new RegExp(`^document doc: the stored snapshot at revision 0 is not valid under transform version ${OT_VERSION}: it holds the key "`)
            );
        }
        // the same document without it opens (a backslash in a value is no key)
        expect(await Room.open('doc', given(withCells({ 0: { 0: { x: { k: '\\' } } } })), ID)).not.toBeNull();
    });

    it('REQ-S65 / REQ-S3: a replayed entry with a key the model does not allow is refused with its revision and the reason of validateOps', async () => {
        const entries = chain([setCell(0, 0, { c: v(1) }), setCell(0, 0, { x: keyed('\\', 1) } as never), setCell(1, 0, { c: v(3) })]);
        await expect(Room.open('doc', given(withCells({}), entries), ID)).rejects.toThrow(
            `document doc: stored revision 2 is not valid under transform version ${OT_VERSION}: ops[0]: op must be plain JSON with finite numbers and bounded depth`
        );
    });

    it('REQ-S65 / REQ-S3: a replayed entry that validateOps refuses for another reason (valid before R3T-4: a formula type without a formula) is refused', async () => {
        const old = setCell(0, 0, { c: { v: 1, t: 2, ft: 'x' } });
        const why = validateOps([old]);
        expect(why, 'valid under transform version 2, not since').not.toBeNull();
        const entries = chain([setCell(0, 0, { c: v(1) }), old]);
        await expect(Room.open('doc', stored({ entries }), ID)).rejects.toThrow(`document doc: stored revision 2 is not valid under transform version ${OT_VERSION}: ${why}`);
    });

    it('REQ-S65 / REQ-S13: in the kept tail, an entry validateOps refuses ends the run: a client behind it gets a snapshot, one after it gets the entries', async () => {
        // revision 1 is refused today; revision 2 writes over what it wrote, so the snapshot at 4 is clean
        const entries = chain([setCell(0, 0, { c: { v: 1, t: 2, ft: 'x' } }), setCell(0, 0, { c: v(2) }), setCell(1, 1, { c: v(3) }), setCell(2, 2, { c: v(4) })]);
        expect(validateOps(entries[0]!.ops)).not.toBeNull();
        for (const e of entries.slice(1)) expect(validateOps(e.ops)).toBeNull();
        const state = book(1, 8, 4);
        for (const e of entries) for (const op of e.ops) applyOp(state, op);
        const data = bookToJson(state);
        expect(JSON.stringify(data)).not.toContain('"ft"');
        const room = (await Room.open('doc', stored({ rev: 4, h: entries[3]!.h, data, entries }), ID))!;
        expect(room.entries().map((e) => e.rev)).toEqual([2, 3, 4]);
        const after = conn();
        await room.join(after, hello('after', { rev: 1, h: entries[0]!.h }), WRITER);
        const w1 = after.sent.find((m) => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>;
        expect(w1.ops?.map((e) => e.rev)).toEqual([2, 3, 4]);
        const behind = conn();
        await room.join(behind, hello('behind', { rev: 0, h: G }), WRITER);
        const w0 = behind.sent.find((m) => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>;
        expect(w0.ops, 'no entry refused today is served').toBeUndefined();
        expect(w0.snapshot).toEqual(data);
    });

    it('REQ-S65 / REQ-S3 / REQ-S13: an entry nested deeper than any stack is refused by validateOps before its hash is computed (the hash walks the operations recursively), in the replay and in the tail', async () => {
        const deep = (rev: number, h: string) => `{"rev":${rev},"client":"w","seq":${rev},"user":"u","h":"${h}","ops":[{"t":"cells.set","sheet":"s1","cells":{"0":{"0":{"x":${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}}}}}]}`;
        const at0 = new MemoryStorage();
        at0.restore('doc', { snapshot: JSON.stringify({ rev: 0, h: G, g: G, data: bookToJson(book(1, 8, 4)), seqs: {}, forgot: 0 }), at: 0, entries: [deep(1, 'whatever')], last: 1 });
        await expect(Room.open('doc', at0, ID)).rejects.toThrow(`document doc: stored revision 1 is not valid under transform version ${OT_VERSION}: ops[0]: op must be plain JSON with finite numbers and bounded depth`);
        // the tail: revision 1 is that entry, revision 2 a good one chained to it, the snapshot at 2
        const ops2 = [setCell(1, 1, { c: v(2) })];
        const e2: Entry = { rev: 2, client: 'w', seq: 2, user: 'u', h: chainHash('h1', 'w', 2, ops2), ops: ops2 };
        const tail = new MemoryStorage();
        tail.restore('doc', { snapshot: JSON.stringify({ rev: 2, h: e2.h, g: G, data: bookToJson(book(1, 8, 4)), seqs: {}, forgot: 0 }), at: 2, entries: [deep(1, 'h1'), JSON.stringify(e2)], last: 2 });
        const room = (await Room.open('doc', tail, ID))!;
        expect(room.entries().map((e) => e.rev)).toEqual([2]);
    });

    it('REQ-S65 / REQ-S17 / REQ-S56 [R5P-F1]: through a hub, a session never receives a frame its parser refuses; it is told the document could not be loaded, retries with its backoff, and the operator gets the reason', async () => {
        const storage = given(withCells({ 0: { 0: { x: keyed('\\', 1) } } }));
        const clock = new FakeClock();
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: ID, now: () => clock.t, onError: (_unit, msg) => void reports.push(msg) });
        const net = new Net(hub);
        const session = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('A'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => 'A', firstSeq: () => 0 });
        const errors: { code: string; msg: string; fatal: boolean }[] = [];
        session.on('error', (e) => errors.push(e));
        const connectsAt: number[] = [];
        let seen = 0;
        session.start();
        await net.settle();
        while (clock.t < 300_000) {
            clock.advance(100);
            await net.settle();
            if (session.stats.connects > seen) {
                connectsAt.push(clock.t);
                seen = session.stats.connects;
            }
        }
        const frames = (net as unknown as { links: { seen: { down: string[] } }[] }).links.flatMap((l) => l.seen.down);
        expect(frames.length).toBeGreaterThan(0);
        for (const raw of frames) expect(parseServerMessage(raw).ok, raw.slice(0, 80)).toBe(true);
        expect(frames.every((raw) => !raw.startsWith('{"type":"welcome"'))).toBe(true);
        expect(new Set(errors.map((e) => JSON.stringify(e)))).toEqual(new Set([JSON.stringify({ code: 'INTERNAL', msg: 'the document could not be loaded', fatal: false })]));
        expect(session.phase).toBe('connecting');
        // one load per connection: nothing is kept of a document that failed to open
        expect(storage.loads).toBe(session.stats.connects);
        expect(errors.length).toBe(session.stats.connects);
        expect(reports.length).toBe(session.stats.connects);
        for (const r of reports) expect(r).toMatch(new RegExp(`^the document could not be loaded: document doc: the stored snapshot at revision 0 is not valid under transform version ${OT_VERSION}: it holds the key "\\\\\\\\"`));
        console.log('REQ-S65 hub', JSON.stringify({ seconds: clock.t / 1000, connects: session.stats.connects, loads: storage.loads, gapsMs: connectsAt.slice(1).map((t, i) => t - connectsAt[i]!) }));
    });
});

describe('REQ-S65: a snapshot nested deeper than a welcome may be is not opened, and no document is created from one', () => {
    /** custom data of cell (0, 0) nested `n` objects deep, as the text of the cells of a sheet */
    const inner = (n: number) => `${'{"a":'.repeat(n)}1${'}'.repeat(n)}`;
    const nested = (n: number) => `{"0":{"0":{"x":${inner(n)}}}}`;

    it('REQ-S65: the deepest stored snapshot the room opens is the deepest a session reads in a welcome; one level more is refused, with the reason', async () => {
        let n = 100;
        for (; n < 140; n++) {
            try {
                await Room.open('doc', stored({ cells: nested(n) }), ID);
            } catch {
                break;
            }
        }
        // some depth between is the first one refused (extraction keeps custom data of any depth, so 140 levels must not open)
        expect(n).toBeGreaterThan(100);
        expect(n).toBeLessThan(140);
        const room = (await Room.open('doc', stored({ cells: nested(n - 1) }), ID))!;
        const c = conn();
        await room.join(c, hello('k'), WRITER);
        const welcome = c.sent.find((m) => m.type === 'welcome')!;
        const text = JSON.stringify(welcome);
        expect(text.split(inner(n - 1)).length).toBe(2);
        expect(parseServerMessage(text).ok).toBe(true);
        // the same welcome one level deeper is what the session's parser refuses: the room's bound is the parser's
        expect(parseServerMessage(text.replace(inner(n - 1), inner(n)))).toEqual({ ok: false, error: 'frame is nested too deeply' });
        await expect(Room.open('doc', stored({ cells: nested(n) }), ID)).rejects.toThrow(
            /^document doc: the stored snapshot at revision 0 is nested deeper than 127 levels: no session could read a welcome that carries it$/
        );
        await expect(Room.open('doc', stored({ cells: nested(5000) }), ID)).rejects.toThrow(/is nested deeper than 127 levels/);
    });

    it('REQ-S65 / REQ-S75 / LIM-54: Room.create from a state with custom data nested 200 levels stores what extraction keeps of it (bounded far below a welcome\'s bound), and the document opens again; refusing a deeper state is create\'s own check, tested in room.create.r6.test.ts', async () => {
        const deep = (n: number) => {
            let x: unknown = 1;
            for (let i = 0; i < n; i++) x = { a: x };
            const b = book(1, 8, 4);
            applyOp(b, setCell(0, 0, { x } as never));
            return b;
        };
        const storage = new MemoryStorage();
        const room = await Room.create('doc', storage, deep(200), ID);
        expect(room.head).toBe(0);
        const loaded = (await storage.load('doc'))!;
        // 02 LIM-54: extraction cuts the custom data short; what is stored a welcome can carry
        expect(nestsDeeperThan(loaded.snapshot.data, 64 + 8)).toBe(false);
        const again = (await Room.open('doc', storage, ID))!;
        const c = conn();
        await again.join(c, hello('k'), WRITER);
        expect(parseServerMessage(JSON.stringify(c.sent.find((m) => m.type === 'welcome'))).ok).toBe(true);
    });
});

describe('REQ-S73 / R6P-A4: what a stored document carries into frames is checked as the client\'s parser checks it', () => {
    const good = (): StoredSnapshot => ({ rev: 0, h: G, g: G, data: bookToJson(book(1, 8, 4)), seqs: {}, forgot: 0 });
    const SNAPSHOT = /^document doc: the stored snapshot at revision \S+ has a field no session could read in a welcome \(REQ-S73\): /;

    it('REQ-S73 / REQ-P30: a snapshot whose hash, revision, forgetting mark or last changesets no welcome may carry is not opened, and the field is named', async () => {
        const cases: [string, Partial<StoredSnapshot> | Record<string, unknown>, string][] = [
            ['h of 65 characters', { h: 'h'.repeat(65) }, 'h is a string of 65 characters'],
            ['rev 1.5', { rev: 1.5 }, 'rev is 1.5'],
            ['forgot -1', { forgot: -1 }, 'forgot is -1'],
            ['forgot 2.5', { forgot: 2.5 }, 'forgot is 2.5'],
            ['forgot "1"', { forgot: '1' }, 'forgot is "1"'],
            ['a last seq of 1.5', { seqs: { a: [1.5, 0, G] } }, 'seqs["a"] is [1.5,0,"genesis-of-doc"]'],
            ['a last hash of 65 characters', { seqs: { a: [1, 0, 'h'.repeat(65)] } }, `seqs["a"] is [1,0,"${'h'.repeat(65)}"]`],
            ['a last changeset of two fields', { seqs: { a: [1, 0] } }, 'seqs["a"] is [1,0]'],
            ['seqs null', { seqs: null }, 'seqs is null'],
            ['an empty client id', { seqs: { '': [1, 0, G] } }, 'seqs has the client id ""'],
            ['a client id of 129 characters', { seqs: { ['c'.repeat(129)]: [1, 0, G] } }, 'seqs has the client id a string of 129 characters'],
            ['a client id with a backslash', { seqs: keyed('a\\b', [1, 0, G]) }, 'seqs has the client id "a\\\\b"'],
        ];
        for (const [name, fields, why] of cases) {
            const e = await Room.open('doc', given({ ...good(), ...fields } as StoredSnapshot), ID).then(() => null, (x: Error) => x.message);
            expect(e, name).toMatch(SNAPSHOT);
            expect(e!.replace(SNAPSHOT, ''), name).toBe(why);
        }
        // what the parser takes is taken
        const room = (await Room.open('doc', given({ ...good(), h: 'h'.repeat(64), seqs: { a: [2 ** 53 - 1, 0, 'h'.repeat(64)] }, forgot: 0 }), ID))!;
        const c = conn();
        await room.join(c, hello('a'), WRITER);
        const welcome = c.sent.find((m) => m.type === 'welcome')!;
        expect(parseServerMessage(JSON.stringify(welcome)).ok).toBe(true);
        expect(welcome).toMatchObject({ seq: 2 ** 53 - 1, h: 'h'.repeat(64) });
    });

    it('REQ-S73 / REQ-S3: a replayed entry whose client, seq, user or hash no frame may carry is not opened, and the field is named', async () => {
        const ops = [setCell(0, 0, { c: v(1) })];
        const at1 = (o: Partial<Record<keyof Entry, unknown>>): Entry => {
            const e = { rev: 1, client: 'w', seq: 1, user: 'u', ops, ...o } as Entry;
            return { ...e, h: (o.h as string | undefined) ?? chainHash(G, e.client, e.seq, ops) };
        };
        const cases: [string, Entry, string][] = [
            ['seq 1.5', at1({ seq: 1.5 }), 'seq is 1.5'],
            ['an empty client', at1({ client: '' }), 'client is ""'],
            ['a client of 129 characters', at1({ client: 'c'.repeat(129) }), 'client is a string of 129 characters'],
            ['a user that is a number', at1({ user: 7 }), 'user is 7'],
            ['a hash of 65 characters', at1({ h: 'h'.repeat(65) }), 'h is a string of 65 characters'],
        ];
        for (const [name, e, why] of cases) {
            await expect(Room.open('doc', given(good(), [e]), ID), name).rejects.toThrow(`document doc: stored revision 1 has a field no session could read in a frame (REQ-S73): ${why}`);
        }
        expect(await Room.open('doc', given(good(), [at1({})]), ID)).not.toBeNull();
    });

    it('REQ-S73 / REQ-S13: in the kept tail, an entry whose fields no frame may carry ends the run, as one validateOps refuses does: a client behind it gets a snapshot', async () => {
        const ops1 = [setCell(0, 0, { c: v(1) })];
        const e1 = { rev: 1, client: 'w', seq: 1.5, user: 'u', ops: ops1, h: chainHash(G, 'w', 1.5, ops1) } as Entry;
        const ops2 = [setCell(1, 1, { c: v(2) })];
        const e2: Entry = { rev: 2, client: 'w', seq: 2, user: 'u', ops: ops2, h: chainHash(e1.h, 'w', 2, ops2) };
        const state = book(1, 8, 4);
        for (const op of [...ops1, ...ops2]) applyOp(state, op);
        const room = (await Room.open('doc', given({ rev: 2, h: e2.h, g: G, data: bookToJson(state), seqs: { w: [2, 2, e2.h] }, forgot: 0 }, [], [e1, e2]), ID))!;
        expect(room.entries().map((e) => e.rev)).toEqual([2]);
        const behind = conn();
        await room.join(behind, hello('behind', { rev: 0, h: G }), WRITER);
        const w0 = behind.sent.find((m) => m.type === 'welcome')!;
        expect(parseServerMessage(JSON.stringify(w0)).ok).toBe(true);
        expect((w0 as { ops?: unknown }).ops).toBeUndefined();
    });

    it('REQ-S73 / REQ-P30: a member of a stored entry that no frame carries is never sent: an entry with one more member, nested 200 levels, is served in catch-ups as the six fields of an entry, which the parser reads', async () => {
        let deep: unknown = 1;
        for (let i = 0; i < 200; i++) deep = { a: deep };
        const ops1 = [setCell(0, 0, { c: v(1) })];
        const e1 = { ...entry(1, G, ops1), note: deep } as Entry;
        const ops2 = [setCell(1, 1, { c: v(2) })];
        const e2 = { ...entry(2, e1.h, ops2), note: deep } as Entry;
        const s1 = book(1, 8, 4);
        applyOp(s1, ops1[0]!);
        // e1 in the kept tail (the snapshot is at revision 1), e2 replayed after it
        const room = (await Room.open('doc', given({ rev: 1, h: e1.h, g: G, data: bookToJson(s1), seqs: { w: [1, 1, e1.h] }, forgot: 0 }, [e2], [e1]), ID))!;
        expect(room.entries().map((e) => e.rev)).toEqual([1, 2]);
        const behind = conn();
        await room.join(behind, hello('behind', { rev: 0, h: G }), WRITER);
        const welcome = behind.sent.find((m) => m.type === 'welcome')! as { ops?: Entry[] };
        expect(parseServerMessage(JSON.stringify(welcome)).ok).toBe(true);
        expect(welcome.ops!.map((e) => Object.keys(e).sort())).toEqual([0, 1].map(() => ['client', 'h', 'ops', 'rev', 'seq', 'user']));
    });
});
