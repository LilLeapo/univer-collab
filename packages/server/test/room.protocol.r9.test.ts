/**
 * Round 9 of the protocol review, the room's and the hub's side (record docs/reviews/2026-12-09-r9-triage-protocol.md):
 *
 * - R9P-B5 (06 REQ-S104, 05 REQ-P46): what a deployment's storage and callbacks reject or throw with is not always an
 *   `Error` (`Promise.reject()`, `throw null`, a string, an object without a prototype, one whose `toString` throws).
 *   Each is read with `reasonOf`, and the room does what it does for an `Error`: a snapshot that cannot be saved does not
 *   stop it (REQ-S10), an append that fails stops it with UNAVAILABLE (REQ-S2), the operator is told (REQ-S56). Reading
 *   `(e as Error).message` threw a TypeError inside the `catch` for `undefined` and `null`.
 * - R9P-B9 (reviewer B's killers, its k4): REQ-S81's read-back counts members (R11, R12; reviewer A's Z10, R9P-A6),
 *   `forgot` never goes down (R23, REQ-S12), MAX_CATCHUP_CHARS is inclusive (R24, REQ-S8).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor, Session } from '../../client/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage, Room } from '../src/index';

const cell = (tag: string, r = 0, c = 0) => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v: tag, t: 1 } } } } }) as never;

const VALUES: [string, () => unknown][] = [
    ['an Error', () => new Error('disk full')],
    ['undefined', () => undefined],
    ['null', () => null],
    ['a string', () => 'disk full'],
    ['an object without a prototype', () => Object.create(null)],
    ['an object whose toString throws', () => ({ toString() { throw new Error('toString'); } })],
];

class Flaky implements Storage {
    readonly inner = new MemoryStorage();
    append_: (() => unknown) | null = null;
    snap_: (() => unknown) | null = null;
    load_: (() => unknown) | null = null;
    async load(u: string) { if (this.load_) throw this.load_(); return this.inner.load(u); }
    create(u: string, s: StoredSnapshot) { return this.inner.create(u, s); }
    async append(u: string, e: Entry) { if (this.append_) throw this.append_(); return this.inner.append(u, e); }
    async saveSnapshot(u: string, s: StoredSnapshot) { if (this.snap_) throw this.snap_(); return this.inner.saveSnapshot(u, s); }
}

/** reviewer B's k2 rig: one session on a hub over a storage that rejects with what the test says */
function build(opts: Record<string, unknown> = {}, roomOpts: Record<string, unknown> = {}) {
    const clock = new FakeClock();
    const storage = new Flaky();
    const seen = { unhandled: [] as unknown[], hubErrors: [] as string[], roomEvents: [] as string[], codes: [] as string[] };
    const hub = new Hub({ anonymousWriters: true,
        storage, create: () => genBook(seeded(1)), now: () => clock.t,
        onError: (_u: string, m: string) => { seen.hubErrors.push(m); },
        room: { onEvent: (e: { type: string; msg?: string }) => seen.roomEvents.push(`${e.type}${e.msg ? `: ${e.msg}` : ''}`), ...roomOpts },
        ...opts,
    } as never);
    const net = new Net(hub);
    const editor = new ModelEditor(emptyBook());
    const tasks: (() => void)[] = [];
    const session = new Session({ unit: 'doc', editor, connect: net.connector('a'), clock, random: () => 0.5, schedule: (fn) => tasks.push(fn), newKey: () => 'k', firstSeq: () => 0 });
    session.on('error', (e) => seen.codes.push(`${e.code}${e.fatal ? ' fatal' : ''}`));
    session.on('stopped', (s) => seen.codes.push(`stopped ${s.code}`));
    const onUnhandled = (e: unknown) => { seen.unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    const settle = async (rounds = 3) => {
        for (let i = 0; i < rounds; i++) {
            while (tasks.length) tasks.shift()!();
            await net.settle();
            await new Promise((r) => setTimeout(r, 2));
        }
    };
    const done = () => {
        process.off('unhandledRejection', onUnhandled);
        session.close();
    };
    return { storage, editor, session, seen, settle, done };
}

describe('R9P-B5 / REQ-S104: whatever the storage rejects with', () => {
    for (const [name, make] of VALUES) {
        it(`REQ-S104 / REQ-S10: saveSnapshot rejects with ${name}: the room does not stop, the session stays live (it was, for undefined and null: the room stopped, a TypeError from inside the catch)`, async () => {
            const w = build({}, { limits: { SNAPSHOT_EVERY: 1 } });
            w.session.start();
            await w.settle();
            expect(w.session.phase).toBe('live');
            w.storage.snap_ = make;
            w.editor.local(cell('m1', 0, 0));
            await w.settle(4);
            w.editor.local(cell('m2', 1, 1));
            await w.settle(4);
            expect(w.seen.roomEvents.filter((e) => e.startsWith('failed'))).toEqual([]);
            expect(w.seen.roomEvents.some((e) => e.startsWith('error: snapshot failed'))).toBe(true);
            expect(w.seen.codes).toEqual([]);
            expect(w.session.phase).toBe('live');
            expect(w.seen.unhandled).toEqual([]);
            w.done();
        });
        it(`REQ-S104 / REQ-S2 / REQ-S56: append rejects with ${name}: the room stops once with UNAVAILABLE and says why`, async () => {
            const w = build();
            w.session.start();
            await w.settle();
            w.storage.append_ = make;
            w.editor.local(cell('m1', 0, 0));
            await w.settle(2);
            const failed = w.seen.roomEvents.filter((e) => e.startsWith('failed'));
            expect(failed.length).toBe(1);
            expect(failed[0]).toMatch(/^failed: append failed/);
            expect(w.seen.codes[0]).toBe('UNAVAILABLE');
            expect(w.seen.unhandled).toEqual([]);
            w.done();
        });
        it(`REQ-S104 / REQ-S56: storage.load rejects with ${name}: the client is told INTERNAL, the operator why`, async () => {
            const w = build();
            w.storage.load_ = make;
            w.session.start();
            await w.settle(3);
            expect(w.seen.unhandled).toEqual([]);
            expect(w.seen.codes[0]).toBe('INTERNAL');
            expect(w.seen.hubErrors[0]).toMatch(/^the document could not be loaded/);
            w.done();
        });
    }
});

describe('R9P-B5 / REQ-S104: whatever authenticate and clientId throw', () => {
    const where: [string, (make: () => unknown) => Record<string, unknown>, RegExp][] = [
        ['authenticate rejects', (make) => ({ authenticate: () => Promise.reject(make()) }), /^authentication is unavailable/],
        ['authenticate throws', (make) => ({ authenticate: () => { throw make(); } }), /^authentication is unavailable/],
        ['clientId throws', (make) => ({ room: { clientId: () => { throw make(); } } }), /^clientId failed/],
    ];
    for (const [w1, opt, words] of where) {
        for (const [name, make] of VALUES) {
            it(`REQ-S104 / REQ-S56: ${w1} with ${name}: INTERNAL to the client, the operator told in REQ-S56's words`, async () => {
                const w = build(opt(make));
                w.session.start();
                await w.settle(3);
                expect(w.seen.unhandled).toEqual([]);
                expect(w.seen.codes[0]).toBe('INTERNAL');
                expect(w.seen.hubErrors[0]).toMatch(words);
                w.done();
            });
        }
    }
    for (const [name, make] of VALUES) {
        it(`REQ-S104: Room.join without a hub, clientId throws ${name}: the connection is answered INTERNAL and closed, join does not throw`, async () => {
            const storage = new Flaky();
            const clock = new FakeClock();
            await Room.create('doc', storage, genBook(seeded(1)));
            const room = await Room.open('doc', storage, { now: () => clock.t, clientId: () => { throw make(); } } as never);
            const sent: unknown[] = [];
            let closed = 0;
            let threw: unknown = null;
            try {
                await room!.join({ send: (m: unknown) => { sent.push(m); }, close: () => { closed++; } } as never, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k', conn: 1 } as never, { user: 'u', role: 'writer' });
            } catch (e) {
                threw = e;
            }
            expect(threw).toBeNull();
            expect(closed).toBe(1);
            expect((sent[0] as { code?: string } | undefined)?.code).toBe('INTERNAL');
        });
    }
});

/** the snapshot a hub stores for a generated document */
async function baseSnapshot(seed: number): Promise<StoredSnapshot> {
    const mem = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage: mem, create: () => genBook(seeded(seed)) });
    const net = new Net(hub);
    const s = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('x'), clock: new FakeClock(), newKey: () => 'k', firstSeq: () => 0 });
    s.start();
    await net.settle();
    s.close();
    await hub.close();
    return structuredClone((await mem.load('doc'))!.snapshot);
}

class Stub implements Storage {
    saved: StoredSnapshot[] = [];
    constructor(public snap: StoredSnapshot) {}
    async load() { return { snapshot: structuredClone(this.snap), entries: [] as Entry[], tail: [] as Entry[] }; }
    async create() {}
    async append() {}
    async saveSnapshot(_u: string, s: StoredSnapshot) { this.saved.push(structuredClone(s)); }
}
const opens = async (snap: StoredSnapshot): Promise<string> => {
    try {
        return (await Room.open('doc', new Stub(snap))) ? 'opened' : 'null';
    } catch (e) {
        return `refused: ${(e as Error).message}`;
    }
};
const firstSheet = (snap: StoredSnapshot) => {
    const sheets = (snap.data as unknown as { sheets: Record<string, Record<string, unknown>> }).sheets;
    return sheets[Object.keys(sheets).sort()[0]!]!;
};

describe('R9P-B9 / R9P-A6: reviewer B\'s killers of the room\'s mutants', () => {
    it('R11 / Z10 / REQ-S81: a stored sheet that lacks a member the room writes (`merges`), or a book without `opaque`, is refused', async () => {
        const snap = await baseSnapshot(11);
        expect(await opens(snap)).toBe('opened');
        const noMerges = structuredClone(snap);
        delete firstSheet(noMerges).merges;
        expect(await opens(noMerges)).toMatch(/^refused: .*not valid/);
        const noOpaque = structuredClone(snap);
        delete (noOpaque.data as unknown as Record<string, unknown>).opaque;
        expect(await opens(noOpaque)).toMatch(/^refused: .*not valid/);
    });
    it('R12 / REQ-S81: a member that is `undefined` (its text drops it) is refused, also when another member is missing so that the counts agree', async () => {
        const snap = await baseSnapshot(12);
        const sheet = firstSheet(snap);
        delete sheet.merges;
        sheet.zzz = undefined;
        expect(await opens(snap)).toMatch(/^refused: .*not valid/);
    });
    it('R23 / REQ-S12: `forgot` never goes down: a document stored with forgot 70 at revision 120, opened with a larger MAX_BEHIND, keeps it when a client is forgotten', async () => {
        const base = await baseSnapshot(23);
        const rec = new Stub({ ...base, rev: 120, forgot: 70, seqs: { C: [1, 10, 'aaaaaaaaaaaaaaaa'] } });
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage: rec, now: () => clock.t, room: { limits: { MAX_BEHIND: 100, SNAPSHOT_EVERY: 1 } } } as never);
        const net = new Net(hub);
        const ed = new ModelEditor(emptyBook());
        const s = new Session({ unit: 'doc', editor: ed, connect: net.connector('x'), clock, newKey: () => 'k', firstSeq: () => 0 });
        s.start();
        await net.settle();
        ed.local(cell('m', 0, 0));
        s.pump();
        await net.settle();
        await net.settle();
        s.close();
        expect(rec.saved.length).toBeGreaterThan(0);
        for (const x of rec.saved) expect(x.forgot, `forgot at revision ${x.rev}`).toBeGreaterThanOrEqual(70);
        expect(rec.saved.some((x) => !('C' in x.seqs))).toBe(true);
    });

    /** a writer commits one entry while a reader is away; the kind of welcome the reader gets back, under the limit given */
    async function returning(limit: number | undefined): Promise<{ size: number; kind: string }> {
        const clock = new FakeClock();
        const appended: Entry[] = [];
        const mem = new MemoryStorage();
        const storage: Storage = { load: (u) => mem.load(u), create: (u, sn) => mem.create(u, sn), saveSnapshot: (u, sn) => mem.saveSnapshot(u, sn), append: async (u, e) => { await mem.append(u, e); appended.push(structuredClone(e)); } };
        const hub = new Hub({ anonymousWriters: true, storage, create: () => genBook(seeded(1)), now: () => clock.t, ...(limit === undefined ? {} : { room: { limits: { MAX_CATCHUP_CHARS: limit } } }) } as never);
        const net = new Net(hub);
        const welcomes: Record<string, unknown>[] = [];
        net.onDown = (link, raw) => {
            if (link.name === 'b') {
                const m = JSON.parse(raw) as Record<string, unknown>;
                if (m.type === 'welcome') welcomes.push(m);
            }
        };
        const mk = (name: string) => {
            const editor = new ModelEditor(emptyBook());
            const tasks: (() => void)[] = [];
            const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (f) => tasks.push(f), newKey: () => name, firstSeq: () => 0 });
            session.start();
            return { editor, session, tasks };
        };
        const a = mk('a');
        const b = mk('b');
        for (let i = 0; i < 3; i++) await net.settle();
        await net.cut(net.live('b')[0]!);
        a.editor.local(cell('m1', 0, 0));
        while (a.tasks.length) a.tasks.shift()!();
        for (let i = 0; i < 3; i++) await net.settle();
        clock.advance(5000);
        while (b.tasks.length) b.tasks.shift()!();
        for (let i = 0; i < 4; i++) {
            await net.settle();
            clock.advance(2000);
        }
        const last = welcomes.at(-1)!;
        a.session.close();
        b.session.close();
        return { size: JSON.stringify(appended[0]).length, kind: Array.isArray(last.ops) ? 'catch-up' : 'snapshot' };
    }
    it('R24 / REQ-S8: a gap of exactly MAX_CATCHUP_CHARS characters is sent as a catch-up; one character more is a snapshot', async () => {
        const free = await returning(undefined);
        expect(free.kind).toBe('catch-up');
        expect((await returning(free.size)).kind).toBe('catch-up');
        expect((await returning(free.size - 1)).kind).toBe('snapshot');
    });
});
