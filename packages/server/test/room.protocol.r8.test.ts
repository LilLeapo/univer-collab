/**
 * Round 8 of the protocol review, the room's side (reviewer B: R8P-B1, B2, B3, B5; the doubt QB1): what a storage hands
 * over is read once and checked as the copy that is used (06 REQ-S94), read back by value, not by text (REQ-S81), and
 * the client ids of replayed entries are what the keys of `seqs` must be (REQ-S73); a `clientId` that returns a promise
 * leaves no rejection unhandled (REQ-S74). Each test failed before the fix (the record of round 8's triage quotes the
 * lines).
 */
import type { Json, JsonObject } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { chainHash, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage, Room } from '../src/index';

/** a storage whose load hands over what the test built, as it is (no copy: getters stay getters) */
function handing(load: () => { snapshot: StoredSnapshot; entries: unknown[]; tail?: unknown[] }) {
    const saved: StoredSnapshot[] = [];
    const storage: Storage = {
        load: async () => {
            const l = load();
            return { snapshot: l.snapshot, entries: l.entries as Entry[], tail: (l.tail ?? []) as Entry[] };
        },
        create: async () => {},
        append: async () => {},
        saveSnapshot: async (_u: string, s: StoredSnapshot) => void saved.push(structuredClone(s)),
    };
    return { storage, saved };
}

/** the stored snapshot of a generated document, as `Room.create` stores it */
async function base(seed = 1): Promise<StoredSnapshot> {
    const mem = new MemoryStorage();
    await Room.create('doc', mem, genBook(seeded(seed)));
    return structuredClone((await mem.load('doc'))!.snapshot);
}

/** the paths of every number in `x` */
function numbers(x: Json, path: (string | number)[] = [], out: (string | number)[][] = []): (string | number)[][] {
    if (typeof x === 'number') out.push(path);
    else if (Array.isArray(x)) x.forEach((v, i) => numbers(v, [...path, i], out));
    else if (x !== null && typeof x === 'object') for (const [k, v] of Object.entries(x)) numbers(v, [...path, k], out);
    return out;
}

function setAt(x: JsonObject, path: (string | number)[], v: unknown): void {
    let o = x as Record<string | number, unknown>;
    for (const k of path.slice(0, -1)) o = o[k] as Record<string | number, unknown>;
    o[path.at(-1)!] = v;
}

async function opening(snapshot: StoredSnapshot, entries: unknown[] = []): Promise<string> {
    try {
        await Room.open('doc', handing(() => ({ snapshot, entries })).storage);
        return 'opened';
    } catch (e) {
        return (e as Error).message;
    }
}

describe('REQ-S81: a stored snapshot is read back by value (R8P-B1, QB1, QB2)', () => {
    it('REQ-S81 (R8P-B1, QB2): every number of a document set to Infinity, -Infinity, NaN or -0 in the stored snapshot: the room refuses to open it, with REQ-S81\'s words (of the 63 numbers of this document 61 were opened with Infinity, -Infinity or NaN, 62 with -0: the room held what no session reads)', async () => {
        const snap = await base();
        const paths = numbers(snap.data as Json, ['data']);
        expect(paths.length).toBeGreaterThan(30);
        const opened: string[] = [];
        const otherwise: string[] = [];
        for (const value of [Infinity, -Infinity, Number.NaN, -0]) {
            for (const path of paths) {
                const s = structuredClone(snap);
                setAt(s as unknown as JsonObject, path, value);
                const r = await opening(s);
                const where = `${path.join('.')} = ${Object.is(value, -0) ? '-0' : value}`;
                if (r === 'opened') opened.push(where);
                else if (!r.includes('(REQ-S81)')) otherwise.push(`${where}: ${r.slice(0, 120)}`);
            }
        }
        expect(opened).toEqual([]);
        expect(otherwise).toEqual([]);
    });

    it('REQ-S81 (R8P-B1): a backup put back whose text has 1e999 for a column count (reviewer B\'s f4): no session is served it, the operator is told why (it was: every session diverged for ever)', async () => {
        const mem = new MemoryStorage();
        await Room.create('doc', mem, genBook(seeded(1)));
        const copy = mem.backup('doc') as { snapshot: string };
        expect(copy.snapshot).toContain('"colCount":');
        mem.restore('doc', { ...copy, snapshot: copy.snapshot.replace(/"colCount":\d+/, '"colCount":1e999') } as never);
        const told: string[] = [];
        const clock = new FakeClock();
        const net = new Net(new Hub({ anonymousWriters: true, storage: mem, now: () => clock.t, onError: (_u, m) => void told.push(m) }));
        const s = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('x'), clock, newKey: () => 'k', firstSeq: () => 0 });
        const errors: string[] = [];
        s.on('error', (e) => errors.push(e.code));
        s.start();
        await net.settle();
        expect(s.phase).not.toBe('live');
        expect(errors[0]).toBe('INTERNAL');
        expect(told[0]).toMatch(/colCount is Infinity and is read back as null/);
        expect(told[0]).toContain('(REQ-S81)');
        s.close();
    });

    it('REQ-S81 (QB1): a member the model cannot read at all (a sheet, a row of cells that is null) is refused with REQ-S81\'s words, not a TypeError', async () => {
        const snap = await base();
        const data = snap.data as { sheets: Record<string, JsonObject> };
        const sheet = Object.keys(data.sheets)[0]!;
        for (const spoil of [(d: typeof data) => (d.sheets[sheet] = null as never), (d: typeof data) => (d.sheets[sheet]!.cells = null)]) {
            const s = structuredClone(snap);
            spoil(s.data as typeof data);
            const r = await opening(s);
            expect(r).toContain('(REQ-S81)');
            expect(r).toContain(`not valid under transform version ${OT_VERSION}`);
        }
    });

    it('REQ-S81: a snapshot whose members are in another order is the same value and opens; one with a member the text does not carry (undefined) does not', async () => {
        const snap = await base();
        const reverse = (x: unknown): unknown => (Array.isArray(x) ? x.map(reverse) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, reverse(v)])) : x);
        expect(await opening({ ...snap, data: reverse(snap.data) as JsonObject })).toBe('opened');
        const s = structuredClone(snap);
        (s.data as Record<string, unknown>).extra = undefined;
        expect(await opening(s)).toContain('(REQ-S81)');
    });
});

describe('REQ-S73: the client of a replayed entry is a key seqs may hold (R8P-B2)', () => {
    for (const client of ['__proto__', 'a\\b', 'x\\u005c']) {
        it(`REQ-S73 (R8P-B2): an entry of client ${JSON.stringify(client)} after the snapshot: the room is not opened (it was, and the next snapshot lost that client's record, or could never be stored)`, async () => {
            const snap = await base();
            const ops = [{ t: 'book.set', props: { name: 'N' } }];
            const entry = { rev: 1, client, seq: 7, user: 'u', ops, h: chainHash(snap.h, client, 7, ops as never) };
            const r = await opening(snap, [entry]);
            expect(r).toContain('(REQ-S73)');
            expect(r).toContain('which no snapshot may hold as a key of seqs');
        });
    }

    it('REQ-S73: the same client in the entries before the snapshot ends the run a catch-up may use (they are not served), and the document opens', async () => {
        const mem = new MemoryStorage();
        await Room.create('doc', mem, genBook(seeded(1)));
        const snap = structuredClone((await mem.load('doc'))!.snapshot);
        const ops = [{ t: 'book.set', props: { name: 'N' } }];
        const entry = { rev: 1, client: 'a\\b', seq: 7, user: 'u', ops, h: chainHash(snap.h, 'a\\b', 7, ops as never) };
        // the snapshot at revision 1, as if taken after that entry
        const room0 = await Room.open('doc', handing(() => ({ snapshot: snap, entries: [entry] })).storage).catch(() => null);
        expect(room0).toBe(null);
        const after: StoredSnapshot = { ...snap, rev: 1, h: entry.h, seqs: {} };
        const { storage } = handing(() => ({ snapshot: after, entries: [], tail: [entry] }));
        const room = await Room.open('doc', storage);
        expect(room!.head).toBe(1);
        expect(room!.entries()).toEqual([]);
    });
});

describe('REQ-S94: what the storage hands over is read once, and the copy is what is checked and used (R8P-B5)', () => {
    /** `value` once, `later` from the second read on, counting the reads */
    function flipping<T extends object>(o: T, key: string, later: unknown, reads: Record<string, number>, name = key): T {
        const value = (o as Record<string, unknown>)[key];
        reads[name] = 0;
        return Object.defineProperty(o, key, { enumerable: true, configurable: true, get: () => (reads[name]!++ === 0 ? value : later) });
    }

    it('REQ-S94 (R8P-B5): a snapshot whose rev, h, g, forgot, seqs and data, and an entry whose every field, answer otherwise from the second read on: each is read once, the document opens, and every welcome passes the client\'s parser (a forgot of -1 and a user of 7 reached them)', async () => {
        const snap = await base();
        snap.seqs = { c0: [3, 0, snap.h] };
        const ops = [{ t: 'book.set', props: { name: 'N' } }];
        const good = { rev: 1, client: 'c1', seq: 1, user: 'u', ops, h: chainHash(snap.h, 'c1', 1, ops as never) };
        const reads: Record<string, number> = {};
        const load = () => {
            const s = structuredClone(snap);
            for (const [k, bad] of [['rev', -5], ['h', 12345], ['g', 7], ['forgot', -1], ['seqs', null], ['data', null]] as const) flipping(s, k, bad, reads, `snapshot.${k}`);
            const e = { ...good };
            for (const [k, bad] of [['rev', 9], ['client', 7], ['seq', -1], ['user', 7], ['ops', 'x'], ['h', 9]] as const) flipping(e, k, bad, reads, `entry.${k}`);
            return { snapshot: s, entries: [e] };
        };
        const clock = new FakeClock();
        const net = new Net(new Hub({ anonymousWriters: true, storage: handing(load).storage, now: () => clock.t }));
        // a session at revision 0 coming back (its catch-up carries the entry), and a new one (a snapshot welcome)
        const wire = net.connector('back')({ open: () => {}, message: () => {}, close: () => {} } as never);
        wire.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', conn: 1, have: { rev: 0, h: snap.h } }));
        await net.settle();
        expect(Object.entries(reads).filter(([, n]) => n !== 1)).toEqual([]);
        const fresh = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('new'), clock, newKey: () => 'n', firstSeq: () => 0 });
        fresh.start();
        await net.settle();
        expect(fresh.phase).toBe('live');
        expect(net.refused).toEqual([]);
        const room = (await net.hub.peek('doc'))!;
        expect(room.entries().map((e) => e.user)).toEqual(['u']);
        fresh.close();
    });

    it('LIM-85: what is inside data (and inside an entry\'s ops) is not copied: a number nested in the snapshot is read more than once while the room opens (the key walk, the depth, bookFromJson, the read-back), so one that answers otherwise between those reads is not caught by them', async () => {
        const snap = await base();
        const path = numbers(snap.data).find((p) => typeof p.at(-1) === 'string')!;
        let parent = snap.data as Record<string | number, unknown>;
        for (const k of path.slice(0, -1)) parent = parent[k] as Record<string | number, unknown>;
        const key = path.at(-1) as string;
        const value = parent[key];
        let reads = 0;
        Object.defineProperty(parent, key, { enumerable: true, configurable: true, get: () => (reads++, value) });
        expect(await opening(snap)).toBe('opened');
        expect(reads, `data.${path.join('.')} was read ${reads} times`).toBeGreaterThan(1);
    });
});

describe('REQ-S74: a clientId that returns a promise (R8P-B3)', () => {
    const seen: unknown[] = [];
    const listener = (e: unknown) => void seen.push(e);
    afterEach(() => {
        process.off('unhandledRejection', listener);
        seen.length = 0;
    });

    it('REQ-S74 (R8P-B3): the hub refuses the hello (INTERNAL), and the promise\'s rejection goes to onError, not unhandled (it was: one unhandled rejection per hello, which ends a Node process by default)', async () => {
        process.on('unhandledRejection', listener);
        const told: string[] = [];
        const clock = new FakeClock();
        const net = new Net(new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => genBook(seeded(2)), room: { clientId: () => Promise.reject(new Error('async clientId failed')) as never }, now: () => clock.t, onError: (_u, m) => void told.push(m) }));
        const s = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('x'), clock, newKey: () => 'k', firstSeq: () => 0 });
        const errors: string[] = [];
        s.on('error', (e) => errors.push(e.code));
        s.start();
        await net.settle();
        await new Promise((r) => setTimeout(r, 20));
        expect(seen.map(String)).toEqual([]);
        expect(errors[0]).toBe('INTERNAL');
        expect(told).toContain('clientId returned a promise that was rejected: async clientId failed');
        s.close();
    });

    it('REQ-S74 (R8P-B3): a room on its own (no hub) refuses the join, and its error event tells of the rejection', async () => {
        process.on('unhandledRejection', listener);
        const events: string[] = [];
        const room = await Room.create('doc', new MemoryStorage(), genBook(seeded(2)), { clientId: () => Promise.reject(new Error('later')) as never, onEvent: (e) => void (e.type === 'error' && events.push(e.msg)) });
        const out: { type: string; code?: string }[] = [];
        await room.join({ send: (m) => void out.push(m as never), close: () => {} }, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k' } as never, { user: 'u', role: 'writer' });
        await new Promise((r) => setTimeout(r, 20));
        expect(seen.map(String)).toEqual([]);
        expect(out.map((m) => m.code)).toEqual(['INTERNAL']);
        expect(events).toContain('clientId returned a promise that was rejected: later');
    });
});
