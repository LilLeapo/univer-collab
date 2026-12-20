/**
 * The hub (spec 06 §2): one room per document whatever arrives at the same time, a shutdown that leaves nothing
 * running, and limits on what a single connection can make the server do. Connections are plain sinks.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { ResyncInfo } from '../../client/src/session';
import type { RoomEvent, Storage, StoredSnapshot } from '../src/index';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { LIMITS, parseServerMessage, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { FileStorage, Hub, MemoryStorage, Room } from '../src/index';

/**
 * 05 REQ-P30: every frame the hub sends in these tests passes the client's parser. The sinks below and the networks
 * of `world` parse each one; a refusal fails the test that made it (R6P-A1, R6P-A4, R6P-B6).
 */
const notParsed: { error: string; frame: string }[] = [];
const nets: Net[] = [];
function oracle(raw: string): void {
    const parsed = parseServerMessage(raw);
    if (!parsed.ok) notParsed.push({ error: parsed.error, frame: raw.slice(0, 300) });
}

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    const refused = [...notParsed.splice(0), ...nets.splice(0).flatMap((n) => n.refused)];
    expect(refused, 'frames of the server the client parser refuses (REQ-P30)').toEqual([]);
});

/** A refusal with the mark of REQ-S57: nothing more is taken for this document until it is loaded again. */
const reloadError = () => Object.assign(new Error('the document changed behind the storage; load it again'), { reload: true });

/** the hub's ledgers (internal; R5P-B6): one per document, and the records of failed appends in each */
const ledgersOf = (hub: Hub) => (hub as unknown as { ledgers: Map<string, { records: Map<string, unknown> }> }).ledgers;

/** A storage whose appends can be made to fail and whose snapshots can be held back. */
class Controlled implements Storage {
    failAppends = 0;
    /** while set, `saveSnapshot` waits for it */
    gate: Promise<void> | null = null;
    constructor(readonly inner: Storage) {}
    /**
     * REQ-S57: while set, appends and snapshots are refused with the mark `reload: true` (the storage found the
     * document changed behind its back) until the document is loaded again. `reloadAppends` marks chosen appends.
     */
    stale = false;
    reloadAppends: ((e: Entry) => boolean) | null = null;
    /** while set, every snapshot is refused with what it makes */
    snapshotRefusal: (() => Error) | null = null;
    loads = 0;
    load(unit: string) {
        this.loads++;
        this.stale = false;
        return this.inner.load(unit);
    }

    create(unit: string, s: StoredSnapshot) {
        return this.inner.create(unit, s);
    }

    /** entries the storage refuses whenever they are tried, and how many tries it refused (R3P-9) */
    refuses: ((e: Entry) => boolean) | null = null;
    refused = 0;
    async append(unit: string, e: Entry) {
        if (this.stale || this.reloadAppends?.(e)) throw reloadError();
        if (this.refuses?.(e)) {
            this.refused++;
            throw new Error('this entry cannot be stored');
        }
        if (this.failAppends > 0) {
            this.failAppends--;
            throw new Error('disk full');
        }
        return this.inner.append(unit, e);
    }

    /** while set, `saveSnapshot` fails too (an outage, R4P-A3); `snapshots` counts the calls */
    snapshotsFail = false;
    snapshots = 0;
    async saveSnapshot(unit: string, s: StoredSnapshot) {
        this.snapshots++;
        if (this.gate) await this.gate;
        if (this.stale) throw reloadError();
        if (this.snapshotRefusal) throw this.snapshotRefusal();
        if (this.snapshotsFail) throw new Error('disk full');
        return this.inner.saveSnapshot(unit, s);
    }
}

type Frame = { type: string; [k: string]: unknown };
function peer(hub: Hub) {
    const out: Frame[] = [];
    const state = { closed: false };
    const p = hub.accept({
        send: (raw) => {
            oracle(raw);
            out.push(JSON.parse(raw) as Frame);
        },
        close: () => void (state.closed = true),
    });
    return {
        p,
        out,
        get closed() {
            return state.closed;
        },
        of: (type: string) => out.filter((m) => m.type === type),
    };
}
const hello = (key: string, extra: object = {}) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, ...extra });
const submit = (seq: number, base: number, r: number, text: string) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(r, 0, { c: v(text) })] });
const ID = { clientId: (key: string) => key };
/**
 * 06 REQ-S176 (round 16, R16P-A1): a failed append holds every changeset of its author's identity back for a
 * cool-down. The writers of the tests below that stand for different people were all the anonymous identity '' until
 * round 16; they now each have their own: the hello carries the key as its token and `authenticate` takes it as the
 * user. Nothing else in those tests changed.
 */
const byKey = { authenticate: (token: string | undefined) => ({ user: token ?? '', role: 'writer' as const }) };
const helloAs = (key: string, extra: object = {}) => hello(key, { token: key, ...extra });

function fileHub(extra: Partial<ConstructorParameters<typeof Hub>[0]> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'uc-hub-'));
    dirs.push(dir);
    const files = new FileStorage(dir, { fsync: false });
    const storage = new Controlled(files);
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: ID, ...extra });
    const revisions = () => readFileSync(join(dir, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev);
    const reopen = async () => {
        files.close();
        const again = new FileStorage(dir, { fsync: false });
        try {
            return await Room.open('doc', again, ID);
        } finally {
            again.close();
        }
    };
    return { hub, storage, revisions, reopen };
}


/**
 * Round 21 (B's H04 of round 20, mutant H277): a sweep of the ledgers that looks at one again for ever is stopped with
 * an error. A mutant of `sweepLedgers` that never ends the sweep (`continue` for `break`) ran this file's worker in an
 * endless loop, and the vitest process ran until the mutant runner's timeout (120 s), after hub.r20's killer had failed
 * in 9 ms. A sweep looks at a ledger at most twice, and at SWEEP_STEPS more: far below the bound here.
 */
function sweepsEnd(hub: Hub): void {
    const h = hub as unknown as { sweepLedgers(): void; ledgers: Map<string, unknown> };
    const ledgers = h.ledgers;
    const sweep = h.sweepLedgers.bind(hub);
    const get = ledgers.get.bind(ledgers);
    let reads = -1;
    ledgers.get = (k: string) => {
        if (reads >= 0 && ++reads > 4 * ledgers.size + 10_000) throw new Error('the sweep did not end');
        return get(k);
    };
    h.sweepLedgers = () => {
        reads = 0;
        try {
            sweep();
        } finally {
            reads = -1;
        }
    };
}

describe('hub: one room per document', () => {
    it('R2P-1 / REQ-S17: a room that failed is replaced once, however many connections find it dead at the same moment', async () => {
        // round 16: A, B and C are three identities (REQ-S176: B and C are not held back by A's cool-down)
        const { hub, storage, revisions, reopen } = fileHub(byKey);
        const a = peer(hub);
        await a.p.message(helloAs('A'));
        const first = (await hub.peek('doc'))!;
        storage.failAppends = 1;
        await a.p.message(submit(1, 0, 0, 'x'));
        expect(first.dead).toBe(true);
        expect(a.closed).toBe(true);
        // The transport has not reported A's close yet, so the dead room is still the hub's room for the document.
        const b = peer(hub);
        const c = peer(hub);
        await Promise.all([b.p.message(helloAs('B')), c.p.message(helloAs('C'))]);
        expect(b.of('welcome')).toHaveLength(1);
        expect(c.of('welcome')).toHaveLength(1);
        const second = (await hub.peek('doc'))!;
        expect(second).not.toBe(first);
        expect(second.size).toBe(2); // both are members of the same room
        await b.p.message(submit(1, 0, 1, 'from B'));
        await c.p.message(submit(1, 0, 2, 'from C'));
        expect([...b.of('ack'), ...c.of('ack')].map((m) => m.rev)).toEqual([1, 2]);
        expect(c.of('op').map((m) => m.rev)).toEqual([1]);
        expect(b.of('op').map((m) => m.rev)).toEqual([2]);
        expect(revisions()).toEqual([1, 2]);
        expect((await reopen())!.head).toBe(2);
    });

    it('R2P-1 / REQ-S17: the same when the two joins are held up together by the authentication', async () => {
        let release!: () => void;
        const together = new Promise<void>((r) => (release = r));
        let slow = false;
        // round 16: A, B and C are three identities, as in the test before (it was 'u' for all three)
        const { hub, storage, revisions, reopen } = fileHub({
            authenticate: async (token) => {
                if (slow) await together;
                return { user: token ?? '', role: 'writer' };
            },
        });
        const a = peer(hub);
        await a.p.message(helloAs('A'));
        storage.failAppends = 1;
        await a.p.message(submit(1, 0, 0, 'x'));
        slow = true;
        const b = peer(hub);
        const c = peer(hub);
        const pb = b.p.message(helloAs('B'));
        await new Promise((r) => setImmediate(r));
        const pc = c.p.message(helloAs('C'));
        await new Promise((r) => setImmediate(r));
        release();
        await Promise.all([pb, pc]);
        expect((await hub.peek('doc'))!.size).toBe(2);
        await b.p.message(submit(1, 0, 1, 'from B'));
        await c.p.message(submit(1, 0, 2, 'from C'));
        expect(revisions()).toEqual([1, 2]);
        expect((await reopen())!.head).toBe(2);
    });

    it('a join that arrives while the room is being unloaded stays on the room the hub knows (REQ-S18)', async () => {
        const storage = new Controlled(new MemoryStorage());
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        await a.p.message(hello('A'));
        await a.p.message(submit(1, 0, 0, 'a')); // something for the unload to store
        let open!: () => void;
        storage.gate = new Promise<void>((r) => (open = r));
        const leaving = a.p.closed(); // the last connection goes: the room is flushed, then forgotten
        await new Promise((r) => setImmediate(r));
        const b = peer(hub);
        const joining = b.p.message(hello('B')); // ... but somebody arrives while the flush is waiting
        await new Promise((r) => setImmediate(r));
        storage.gate = null;
        open();
        await Promise.all([leaving, joining]);
        expect(b.of('welcome')).toHaveLength(1);
        const room = (await hub.peek('doc'))!;
        expect(room, 'the room B is on is still the hub\'s room').toBeTruthy();
        expect(room.size).toBe(1);
        await b.p.message(submit(1, 1, 1, 'b'));
        const c = peer(hub);
        await c.p.message(hello('C'));
        expect(c.of('welcome')[0]).toMatchObject({ rev: 2 }); // C found the same room, not a second one
        expect((await hub.peek('doc'))!.size).toBe(2);
    });
});

describe('hub: shutting down (REQ-S29)', () => {
    it('R2P-10: close stores what is new, disconnects every member, and refuses whoever comes after', async () => {
        const { hub, storage, revisions, reopen } = fileHub();
        const a = peer(hub);
        await a.p.message(hello('A'));
        await a.p.message(submit(1, 0, 0, '1'));
        let open!: () => void;
        storage.gate = new Promise<void>((r) => (open = r));
        const closing = hub.close(); // waits for the snapshot
        await new Promise((r) => setImmediate(r));
        const b = peer(hub);
        const pb = b.p.message(hello('B')); // arrives during the shutdown
        await new Promise((r) => setImmediate(r));
        storage.gate = null;
        open();
        await Promise.all([closing, pb]);
        expect(b.of('welcome')).toHaveLength(0);
        expect(b.of('error')[0]).toMatchObject({ code: 'UNAVAILABLE', fatal: false });
        expect(b.closed).toBe(true);
        expect(a.of('error')[0]).toMatchObject({ code: 'UNAVAILABLE', fatal: false });
        expect(a.closed).toBe(true);
        // neither the old member nor the newcomer can commit anything any more
        await a.p.message(submit(2, 1, 1, 'A'));
        await b.p.message(submit(1, 1, 2, 'B'));
        expect([...a.of('ack'), ...b.of('ack')].map((m) => m.rev)).toEqual([1]);
        expect(revisions()).toEqual([1]);
        const again = (await reopen())!;
        expect(again.head).toBe(1);
        const late = peer(hub);
        await late.p.message(hello('L'));
        expect(late.of('error')[0]).toMatchObject({ code: 'UNAVAILABLE' });
    });
});

describe('hub: what a connection may say (REQ-S15)', () => {
    it('REQ-P14: anything before the hello ends the connection with PROTOCOL; it is not silently dropped', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
        for (const first of [submit(1, 0, 0, 'x'), JSON.stringify({ type: 'ping', t: 1 }), JSON.stringify({ type: 'presence', state: null })]) {
            const a = peer(hub);
            await a.p.message(first);
            expect(a.out).toEqual([{ type: 'error', code: 'PROTOCOL', msg: 'hello must come first', fatal: false }]);
            expect(a.closed).toBe(true);
            await a.p.closed();
        }
        expect(await hub.peek('doc')).toBeNull(); // and nothing was loaded or created for it
    });

    it('REQ-P14: a connection serves one document: a hello for another one ends it, and the first document is not disturbed', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        const b = peer(hub);
        await a.p.message(hello('a'));
        await b.p.message(hello('b'));
        await a.p.message(JSON.stringify({ ...(JSON.parse(hello('a')) as object), unit: 'other' }));
        expect(a.out.at(-1)).toEqual({ type: 'error', code: 'PROTOCOL', msg: 'a connection serves one document', fatal: false });
        expect(a.closed).toBe(true);
        await a.p.closed();
        expect(await hub.peek('other')).toBeNull();
        expect((await hub.peek('doc'))!.size).toBe(1);
        await b.p.message(submit(1, 0, 0, 'still served'));
        expect(b.of('ack')).toHaveLength(1);
    });

    it('REQ-P8 / REQ-P17: a frame that is not a message of the protocol ends the connection with PROTOCOL', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
        for (const raw of ['not json', '[]', JSON.stringify({ type: 'welcome' }), 42 as unknown as string]) {
            const a = peer(hub);
            await a.p.message(hello('a'));
            await a.p.message(raw);
            expect(a.out.at(-1)).toMatchObject({ type: 'error', code: 'PROTOCOL', fatal: false });
            expect(a.closed).toBe(true);
            await a.p.closed();
        }
    });
});

describe('hub: what one connection may cost', () => {
    it('R2P-8 / REQ-P14: a connection gets MAX_HELLOS hellos per window; the next one is refused and the connection closed', async () => {
        let t = 0;
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, now: () => t });
        const a = peer(hub);
        for (let i = 0; i < LIMITS.MAX_HELLOS; i++) {
            await a.p.message(hello('A'));
            t += 10;
        }
        expect(a.of('welcome')).toHaveLength(LIMITS.MAX_HELLOS);
        expect(a.closed).toBe(false);
        await a.p.message(hello('A'));
        expect(a.of('welcome')).toHaveLength(LIMITS.MAX_HELLOS);
        expect(a.of('error')[0]).toMatchObject({ code: 'PROTOCOL', fatal: false });
        expect(a.closed).toBe(true);
        // hellos spread over time are fine: the window slides
        const b = peer(hub);
        for (let i = 0; i < 3 * LIMITS.MAX_HELLOS; i++) {
            await b.p.message(hello('B'));
            t += LIMITS.HELLO_WINDOW_MS / LIMITS.MAX_HELLOS + 1;
        }
        expect(b.of('welcome')).toHaveLength(3 * LIMITS.MAX_HELLOS);
        expect(b.closed).toBe(false);
    });

    it('REQ-A3 / REQ-P12 / REQ-P13 / REQ-S16 / ENG-5: a client of another version is told so before it is authenticated or anything is loaded for it', async () => {
        const calls: string[] = [];
        const hub = new Hub({
            storage: new MemoryStorage(),
            authenticate: () => {
                calls.push('authenticate');
                return { user: 'u', role: 'writer' };
            },
            create: () => {
                calls.push('create');
                return book(1, 8, 4);
            },
        });
        const a = peer(hub);
        await a.p.message(hello('A', { v: PROTOCOL_VERSION + 1 }));
        expect(a.of('error')[0]).toMatchObject({ code: 'VERSION', fatal: true });
        expect(a.closed).toBe(true);
        const b = peer(hub);
        await b.p.message(hello('B', { ot: OT_VERSION + 1 }));
        expect(b.of('error')[0]).toMatchObject({ code: 'VERSION', fatal: true });
        expect(calls).toEqual([]);
        expect(await hub.peek('doc')).toBeNull();
    });
});

describe('hub: the contract with the transport (REQ-S32)', () => {
    it('REQ-S32: a frame has been handled when its promise resolves; closed() may come twice, and frames after it are ignored', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        const b = peer(hub);
        await a.p.message(hello('A'));
        expect(a.of('welcome')).toHaveLength(1);
        await b.p.message(hello('B'));
        await a.p.message(submit(1, 0, 0, 'before'));
        expect(a.of('ack').map((m) => m.rev)).toEqual([1]);
        expect(b.of('op').map((m) => m.rev)).toEqual([1]);
        await Promise.all([a.p.closed(), a.p.closed()]);
        await a.p.closed();
        expect(b.of('presence').filter((m) => m.client === 'A' && m.leave === true)).toHaveLength(1);
        await a.p.message(submit(2, 1, 1, 'after'));
        await a.p.message(hello('A'));
        await hub.idle();
        expect(a.of('ack')).toHaveLength(1);
        expect(a.of('welcome')).toHaveLength(1);
        expect(b.of('op').map((m) => m.rev)).toEqual([1]);
        const room = (await hub.peek('doc'))!;
        expect(room.head).toBe(1);
        expect(room.size).toBe(1);
    });
});

describe('hub: hellos that take a while (REQ-S15, REQ-S29)', () => {
    /** an authentication that waits until the test lets it go on */
    function held() {
        let release!: () => void;
        let holding = false;
        let gate = Promise.resolve();
        return {
            hold() {
                holding = true;
                gate = new Promise<void>((r) => (release = r));
            },
            release: () => release(),
            authenticate: async () => {
                if (holding) await gate;
                return { user: 'u', role: 'writer' as const };
            },
        };
    }

    it('REQ-S15 [X2]: a connection that closes while its hello is being authenticated does not join', async () => {
        const auth = held();
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, authenticate: auth.authenticate });
        const b = peer(hub);
        await b.p.message(hello('B'));
        auth.hold();
        const a = peer(hub);
        const pa = a.p.message(hello('A'));
        await new Promise((r) => setImmediate(r));
        const gone = a.p.closed();
        auth.release();
        await Promise.all([pa, gone]);
        await hub.idle();
        expect(a.of('welcome')).toEqual([]);
        expect(b.of('presence')).toEqual([]); // B never heard of A, not even of it leaving
        expect((await hub.peek('doc'))!.size).toBe(1);
    });

    it('REQ-S29 [X3]: a hello whose authentication spans the shutdown is refused with UNAVAILABLE and joins nothing', async () => {
        const auth = held();
        const storage = new MemoryStorage();
        const hub = new Hub({ storage, create: () => book(1, 8, 4), room: ID, authenticate: auth.authenticate });
        const b = peer(hub);
        await b.p.message(hello('B'));
        auth.hold();
        const a = peer(hub);
        const pa = a.p.message(hello('A'));
        await new Promise((r) => setImmediate(r));
        await hub.close();
        auth.release();
        await pa;
        expect(a.of('welcome')).toEqual([]);
        expect(a.of('error')).toEqual([{ type: 'error', code: 'UNAVAILABLE', msg: expect.any(String), fatal: false }]);
        expect(a.closed).toBe(true);
        expect(b.of('presence')).toEqual([]);
        // what was loaded for it is let go once the transport reports the closes
        await b.p.closed();
        await a.p.closed();
        expect(await hub.peek('doc')).toBeNull();
    });

    it('R5P-B4 / REQ-S29: after close() has returned the hub starts nothing on the storage: a hello that waited in authenticate neither loads nor creates the document (fuzz seeds 70228, 70614)', async () => {
        const auth = held();
        class Counting extends MemoryStorage {
            calls: string[] = [];
            override async load(unit: string) {
                this.calls.push('load');
                return super.load(unit);
            }

            override async create(unit: string, s: StoredSnapshot) {
                this.calls.push('create');
                return super.create(unit, s);
            }
        }
        const storage = new Counting();
        let creates = 0;
        const hub = new Hub({
            storage,
            room: ID,
            authenticate: auth.authenticate,
            create: () => {
                creates++;
                return book(1, 8, 4);
            },
        });
        auth.hold();
        const a = peer(hub);
        const pa = a.p.message(hello('A'));
        await new Promise((r) => setImmediate(r));
        await hub.close();
        auth.release();
        await pa;
        expect([storage.calls, creates]).toEqual([[], 0]);
        expect(a.of('error')).toEqual([{ type: 'error', code: 'UNAVAILABLE', msg: 'the server is shutting down; reconnect', fatal: false }]);
        expect(await hub.peek('doc')).toBeNull();
    });

    it('R5P-B4 / REQ-S29: a load under way when close() is called is waited for, and a document it did not find is not created any more; the hello is told the server is shutting down, not that the document does not exist', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        class Slow extends MemoryStorage {
            creates = 0;
            override async load(unit: string) {
                await gate;
                return super.load(unit);
            }

            override async create(unit: string, s: StoredSnapshot) {
                this.creates++;
                return super.create(unit, s);
            }
        }
        const storage = new Slow();
        let creates = 0;
        const hub = new Hub({ anonymousWriters: true,
            storage,
            room: ID,
            create: () => {
                creates++;
                return book(1, 8, 4);
            },
        });
        const a = peer(hub);
        const pa = a.p.message(hello('A'));
        await new Promise((r) => setImmediate(r));
        let closed = false;
        const pc = hub.close().then(() => (closed = true));
        await new Promise((r) => setImmediate(r));
        expect(closed, 'close() waits for the load under way').toBe(false);
        release();
        await Promise.all([pa, pc]);
        expect([creates, storage.creates]).toEqual([0, 0]);
        expect(a.of('error')).toEqual([{ type: 'error', code: 'UNAVAILABLE', msg: 'the server is shutting down; reconnect', fatal: false }]);
    });

    it('R5P-B4 / REQ-S29: a create under way when close() is called is waited for, and the book it returns is not stored: the hello is told the server is shutting down', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        class Counting extends MemoryStorage {
            creates = 0;
            override async create(unit: string, s: StoredSnapshot) {
                this.creates++;
                return super.create(unit, s);
            }
        }
        const storage = new Counting();
        const hub = new Hub({ anonymousWriters: true,
            storage,
            room: ID,
            create: async () => {
                await gate;
                return book(1, 8, 4);
            },
        });
        const a = peer(hub);
        const pa = a.p.message(hello('A'));
        await new Promise((r) => setImmediate(r));
        let closed = false;
        const pc = hub.close().then(() => (closed = true));
        await new Promise((r) => setImmediate(r));
        expect(closed, 'close() waits for the create under way').toBe(false);
        release();
        await Promise.all([pa, pc]);
        expect(storage.creates).toBe(0);
        expect(a.of('error')).toEqual([{ type: 'error', code: 'UNAVAILABLE', msg: 'the server is shutting down; reconnect', fatal: false }]);
    });

    it('LIM-45 / REQ-S18: an authenticate that has not returned holds its document: a connection waiting in it still counts after its transport closed it, so the room stays loaded; it is let go only once authenticate returns (no timeout on the deployment\'s callbacks)', async () => {
        const auth = held();
        const hub = new Hub({ storage: new MemoryStorage(), room: ID, authenticate: auth.authenticate, create: () => book(1, 8, 4) });
        const a = peer(hub);
        await a.p.message(hello('A'));
        expect(a.of('welcome')).toHaveLength(1);
        auth.hold();
        const b = peer(hub);
        void b.p.message(hello('B'));
        await new Promise((r) => setImmediate(r));
        // B's transport is gone, A leaves: the hello of B has not returned, and its reference is still counted
        const bClosed = b.p.closed();
        await a.p.closed();
        await hub.idle();
        expect(await hub.peek('doc'), 'still loaded').not.toBeNull();
        auth.release();
        await bClosed;
        expect(b.of('welcome')).toEqual([]);
        expect(await hub.peek('doc')).toBeNull();
    });
});

describe('hub: the clock (REQ-S15, R3P-5)', () => {
    it('R3P-5 / REQ-S15: by default the hello window is measured on a monotonic clock: setting the wall clock back does not lock a connection out', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'performance'] });
        try {
            const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
            const a = peer(hub);
            for (let i = 0; i < 3 * LIMITS.MAX_HELLOS; i++) {
                await a.p.message(hello('A'));
                vi.advanceTimersByTime(LIMITS.HELLO_WINDOW_MS / LIMITS.MAX_HELLOS + 1);
                if (i === LIMITS.MAX_HELLOS) vi.setSystemTime(Date.now() - 3_600_000);
            }
            expect(a.of('error')).toEqual([]);
            expect(a.of('welcome')).toHaveLength(3 * LIMITS.MAX_HELLOS);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('hub: an append that keeps failing (REQ-S44, R3P-9)', () => {
    async function twoWriters() {
        let t = 0;
        const storage = new Controlled(new MemoryStorage());
        // round 16: each key its own identity (REQ-S176)
        const hub = new Hub({ ...byKey, storage, create: () => book(1, 8, 4), room: ID, now: () => t });
        const join = async (key: string, n: number) => {
            const p = peer(hub);
            await p.p.message(helloAs(key, { conn: n }));
            return p;
        };
        return { storage, hub, join, at: (ms: number) => void (t = ms) };
    }

    it('R3P-9 / REQ-S44: a changeset whose append failed is not tried again before its wait is over; only its author is sent away meanwhile', async () => {
        const { storage, hub, join, at } = await twoWriters();
        const a = await join('A', 1);
        const b = await join('B', 1);
        storage.failAppends = 1;
        await a.p.message(submit(1, 0, 0, 'a'));
        expect(a.of('error').map((m) => m.code)).toEqual(['UNAVAILABLE']);
        expect(b.of('error').map((m) => m.code)).toEqual(['UNAVAILABLE']); // the append itself failed: everybody goes
        await Promise.all([a.p.closed(), b.p.closed()]);
        // both come back at once; A sends its changeset again before APPEND_RETRY_MS has passed
        at(500);
        const a2 = await join('A', 2);
        const b2 = await join('B', 2);
        storage.failAppends = 1; // it would fail again, if it were tried
        await a2.p.message(submit(1, 0, 0, 'a'));
        expect(a2.of('error')).toEqual([{ type: 'error', code: 'UNAVAILABLE', msg: expect.any(String), fatal: false }]);
        expect(a2.closed).toBe(true);
        expect(storage.failAppends).toBe(1); // not tried
        expect(b2.of('error')).toEqual([]);
        expect(b2.closed).toBe(false);
        expect(b2.of('presence').map((m) => [m.client, m.leave ?? false])).toEqual([['A', true]]);
        storage.failAppends = 0;
        await b2.p.message(submit(1, 0, 1, 'b'));
        expect(b2.of('ack').map((m) => m.rev)).toEqual([1]);
        await a2.p.closed();
        // once the wait is over, it is tried again
        at(1000);
        const a3 = await join('A', 3);
        await a3.p.message(submit(1, 1, 0, 'a'));
        expect(a3.of('ack').map((m) => m.rev)).toEqual([2]);
        expect((await hub.peek('doc'))!.head).toBe(2);
    });

    it('R3P-9 / R2P-7 / REQ-S44: a single writer during an outage is never refused, however often its append fails; the waits double up to APPEND_RETRY_MAX_MS', async () => {
        // An outage refuses snapshots too: after the first failed append the document looks down, and what is tried
        // is the probe before an append (R5P-A2; R4P-A3 from MAX_APPEND_FAILURES failures on), and a failed probe
        // doubles the wait as a failed append does. A try is either an append or a probe's snapshot.
        const { storage, hub, join, at } = await twoWriters();
        let t = 0;
        let n = 0;
        const waits: number[] = [];
        let last = 0;
        storage.failAppends = 1000;
        storage.snapshotsFail = true;
        const tries = () => 1000 - storage.failAppends + storage.snapshots;
        for (let tried = 0; tried < 12; ) {
            const a = await join('A', ++n);
            await a.p.message(submit(1, 0, 0, 'a'));
            expect(a.of('reject')).toEqual([]);
            expect(a.of('error').map((m) => m.code)).toEqual(['UNAVAILABLE']);
            await a.p.closed();
            if (tries() > tried) {
                tried = tries();
                if (tried > 1) waits.push(t - last);
                last = t;
            }
            t += 1000;
            at(t);
        }
        // R6 (REQ-S70): its record is forgotten twice APPEND_RETRY_MAX_MS after its failure, and then it is the forced
        // append of a document that is down: the try at 601 s is an append, not a probe (it was [1, 11])
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([2, 10]);
        // tried after 1, 2, 4, ... s, at most every 5 minutes; the forced append does not wait for the document's wait
        // (it was 300 000 where it is 90 000 now: the probe at 511 s, the append at 601 s)
        expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 128_000, 256_000, 90_000, 300_000]);
        at(last + 300_000); // the storage is back
        storage.failAppends = 0;
        storage.snapshotsFail = false;
        const a = await join('A', ++n);
        await a.p.message(submit(1, 0, 0, 'a'));
        expect(a.of('ack').map((m) => m.rev)).toEqual([1]);
        expect((await hub.peek('doc'))!.head).toBe(1);
    });

    it('R3P-9 / REQ-S44: two changesets the storage refuses, sent in turn, each keep their own count: one does not reset the wait or the failures of the other', async () => {
        const { storage, hub, join, at } = await twoWriters();
        storage.refuses = (e) => e.client === 'A' || e.client === 'B';
        const outcome: Record<string, string[]> = { A: [], B: [] };
        let n = 0;
        let rev = 0;
        for (let round = 0; round < 20; round++) {
            at(round * 1000);
            for (const key of ['A', 'B']) {
                const p = await join(key, ++n);
                await p.p.message(submit(1, rev, key === 'A' ? 0 : 1, key));
                outcome[key]!.push(p.of('reject').map((m) => m.code).join() || p.of('error').map((m) => m.code).join());
                await p.p.closed();
            }
            // and someone else stores a changeset in between
            const c = await join('C', ++n);
            await c.p.message(submit(round + 1, rev, 2, `c${round}`));
            if (c.of('ack').length) rev++;
            await c.p.closed();
        }
        await hub.idle();
        // each was tried at 0, 1 and 3 s, and then refused for good
        expect(storage.refused).toBe(6);
        expect(outcome.A!.slice(0, 5)).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNSTORABLE']);
        expect(outcome.B!.slice(0, 5)).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNSTORABLE']);
        expect(rev).toBe(20);
    });

    it('LIM-30 / REQ-S44: an ordinary changeset that happens to fail three times, with others stored in between, is refused too: the hub cannot tell a flapping storage from one that refuses this changeset', async () => {
        const { storage, join, at } = await twoWriters();
        const outcome: string[] = [];
        let n = 0;
        for (const [time, fails] of [[0, 1], [1000, 1], [3000, 1], [7000, 0]] as const) {
            at(time);
            storage.failAppends = fails;
            const a = await join('A', ++n);
            await a.p.message(submit(1, 0, 0, 'a'));
            outcome.push(a.of('reject').map((m) => m.code).join() || a.of('error').map((m) => m.code).join() || 'ack');
            await a.p.closed();
            storage.failAppends = 0;
            const c = await join('C', ++n);
            await c.p.message(submit(n, 0, 2, 'c'));
            await c.p.closed();
        }
        expect(outcome).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNSTORABLE']);
    });

    it('REQ-S44: a failed changeset not tried again for twice APPEND_RETRY_MAX_MS is forgotten; tried later, it starts again from no wait', async () => {
        const { storage, join, at } = await twoWriters();
        storage.refuses = (e) => e.client === 'A';
        const tryA = async (n: number) => {
            const a = await join('A', n);
            await a.p.message(submit(1, 0, 0, 'a'));
            await a.p.closed();
            return a.of('reject').map((m) => m.code).join() || a.of('error').map((m) => m.code).join();
        };
        const storeC = async (n: number, seq: number) => {
            const c = await join('C', n);
            await c.p.message(submit(seq, 0, 2, 'c'));
            await c.p.closed();
        };
        expect(await tryA(1)).toBe('UNAVAILABLE');
        await storeC(2, 1);
        at(1000);
        expect(await tryA(3)).toBe('UNAVAILABLE'); // 2 failures, one strike
        at(1000 + 600_001);
        await storeC(4, 2); // A's record is older than 2 × APPEND_RETRY_MAX_MS: forgotten
        expect(await tryA(5)).toBe('UNAVAILABLE');
        expect(storage.refused).toBe(3);
        at(1000 + 600_001 + 500);
        expect(await tryA(6)).toBe('UNAVAILABLE'); // waits again (1 s), not refused
        expect(storage.refused).toBe(3);
    });

    it('R4P-A3 / R5P-A2 / REQ-S44: after a failed append the document looks down, and the room stores a snapshot before it tries the changeset again; when the storage refuses that too, only the author is sent away, no append is tried, and the wait starts again, twice as long', async () => {
        let t = 0;
        const events: RoomEvent[] = [];
        const storage = new Controlled(new MemoryStorage());
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: { ...ID, onEvent: (e) => events.push(e) }, now: () => t });
        let n = 0;
        const join = async (key: string) => {
            const p = peer(hub);
            await p.p.message(hello(key, { conn: ++n }));
            return p;
        };
        // an outage: neither appends nor snapshots are stored
        storage.failAppends = 1000;
        storage.snapshotsFail = true;
        // (round 4: three failed appends at 0, 1 and 3 s, each stopping the room, before the first probe at 7 s)
        for (const at of [0]) {
            t = at;
            const a = await join('A');
            const b = await join('B');
            await a.p.message(submit(1, 0, 0, 'a'));
            // the failed append stops the room: everybody goes
            expect([a.of('error').map((m) => m.code), b.of('error').map((m) => m.code)]).toEqual([['UNAVAILABLE'], ['UNAVAILABLE']]);
            await Promise.all([a.p.closed(), b.p.closed()]);
        }
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([1, 0]);
        // the wait after the failure (1 s) is over: the snapshot is refused; A goes, B stays, nothing is appended
        t = 1000;
        const a = await join('A');
        const b = await join('B');
        await a.p.message(submit(1, 0, 0, 'a'));
        expect(a.of('error')).toEqual([{ type: 'error', code: 'UNAVAILABLE', msg: 'the storage is unavailable; try again later', fatal: false }]);
        expect(a.closed).toBe(true);
        expect([b.of('error'), b.closed]).toEqual([[], false]);
        expect(b.of('presence').map((m) => [m.client, m.leave ?? false])).toEqual([['A', true]]);
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([1, 1]);
        expect(events.at(-1)).toEqual({ type: 'error', unit: 'doc', msg: 'probe snapshot failed: disk full' });
        expect(events.filter((e) => e.type === 'failed')).toHaveLength(1);
        expect((await hub.peek('doc'))!.dead).toBe(false);
        await a.p.closed();
        // the wait starts again from the probe, doubled as after a failed append: 2 s, not less (round 4: 8 s after
        // the third failure)
        t = 1000 + 1999;
        const a2 = await join('A');
        await a2.p.message(submit(1, 0, 0, 'a'));
        expect(a2.of('error').map((m) => m.code)).toEqual(['UNAVAILABLE']);
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([1, 1]);
        await a2.p.closed();
        // the storage is back: the probe is stored, and then the changeset
        storage.failAppends = 0;
        storage.snapshotsFail = false;
        t = 1000 + 2000;
        const a3 = await join('A');
        await a3.p.message(submit(1, 0, 0, 'a'));
        expect(a3.of('ack').map((m) => m.rev)).toEqual([1]);
        expect(b.of('op').map((m) => m.rev)).toEqual([1]);
        expect([storage.snapshots, b.of('error'), b.closed]).toEqual([2, [], false]);
    });

    it('R4P-A3 / REQ-S44: when the storage takes the probe snapshot but refuses the changeset again, that failure is a strike and the next try is refused (UNSTORABLE); with FileStorage, where the probe stores the snapshot of the revision it already has', async () => {
        let t = 0;
        const { hub, storage, reopen } = fileHub({ now: () => t });
        storage.refuses = (e) => e.client === 'A';
        const answers: string[] = [];
        let n = 0;
        let bErrors = 0;
        for (const at of [0, 1000, 3000, 7000, 7001]) {
            t = at;
            const a = peer(hub);
            await a.p.message(hello('A', { conn: ++n }));
            const b = peer(hub);
            await b.p.message(hello('B', { conn: n }));
            await a.p.message(submit(1, 0, 0, 'a'));
            answers.push(a.of('reject').map((m) => m.code).join() || a.of('error').map((m) => m.code).join());
            bErrors += b.of('error').length;
            await Promise.all([a.p.closed(), b.p.closed()]);
        }
        expect(answers).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNSTORABLE', 'UNSTORABLE']);
        // the first failure; then twice the probe of the document, stored, and a failure that is a strike (round 4:
        // three failures, then the probe, stored, and the fourth). Each failed append stopped the room.
        expect([storage.refused, storage.snapshots, bErrors]).toEqual([LIMITS.MAX_APPEND_FAILURES, 2, LIMITS.MAX_APPEND_FAILURES]);
        expect((await reopen())!.head).toBe(0);
    });

    /** a hub on a controlled in-memory storage and a clock the test sets; each `join` is a new connection */
    function controlledHub(extra: Partial<ConstructorParameters<typeof Hub>[0]> = {}) {
        const clock = { t: 0 };
        const storage = new Controlled(new MemoryStorage());
        // round 16: each key its own identity (REQ-S176)
        const hub = new Hub({ ...byKey, storage, create: () => book(1, 8, 4), room: ID, now: () => clock.t, ...extra });
        sweepsEnd(hub);
        let n = 0;
        const join = async (key: string) => {
            const p = peer(hub);
            await p.p.message(helloAs(key, { conn: ++n }));
            return p;
        };
        /** what a connection was told about its changesets, in order */
        const told = (p: ReturnType<typeof peer>) => p.out.filter((m) => ['ack', 'reject', 'error'].includes(m.type)).map((m) => (m.type === 'ack' ? 'ack' : (m.code as string)));
        return { clock, storage, hub, join, told };
    }
    const frame = (seq: number, base: number, ops: unknown[]) => JSON.stringify({ type: 'submit', seq, base, ops });

    it('R5P-B1 / REQ-S44: a changeset that failed MAX_APPEND_FAILURES times cannot make the room store a snapshot with every frame of its client and seq that the room refuses before any append (the reviewer\'s 40 frames)', async () => {
        const { clock, storage, hub, join, told } = controlledHub();
        storage.refuses = (e) => e.client === 'A' && e.seq === 5;
        for (let i = 0; i < LIMITS.MAX_APPEND_FAILURES; i++) {
            clock.t += 10_000;
            const a = await join('A');
            await a.p.message(frame(5, 0, [setCell(0, 0, { c: v('x') })]));
            await a.p.closed();
        }
        expect(storage.refused).toBe(LIMITS.MAX_APPEND_FAILURES);
        clock.t += 10_000;
        const w = await join('W');
        const snapshots = storage.snapshots;
        const checks = w.of('check').length;
        const a = await join('A');
        for (let i = 0; i < 40; i++) await a.p.message(frame(5, 0, [{ t: 'no.such.op' }]));
        await hub.idle();
        expect(storage.snapshots - snapshots, 'snapshots stored for 40 frames that never reach the storage').toBe(0);
        expect(w.of('check').length - checks).toBe(0);
        expect(new Set(told(a))).toEqual(new Set(['UNSTORABLE']));
    });

    it('R5P-B1 / REQ-S44: while the document is down the probe is made just before the append: a changeset refused before it (INVALID, APPLY_FAILED) never makes the room store a snapshot; one that gets there is probed once, then appended', async () => {
        const { clock, storage, hub, join, told } = controlledHub();
        const a = await join('A');
        storage.failAppends = 1;
        await a.p.message(submit(1, 0, 0, 'a'));
        expect(told(a)).toEqual(['UNAVAILABLE']); // the room stopped; the document looks down
        await a.p.closed();
        clock.t += 10_000;
        const c = await join('C');
        const snapshots = storage.snapshots;
        await c.p.message(frame(1, 0, [{ t: 'no.such.op' }]));
        await c.p.message(frame(2, 5, [setCell(1, 0, { c: v('c') })]));
        await c.p.message(frame(3, 0, [setCell(1, 0, { c: v('c') }), { t: 'merges.remove', sheet: 's1', rects: [{ r0: 0, r1: 1, c0: 0, c1: 1 }] }]));
        expect(told(c)).toEqual(['INVALID', 'INVALID', 'APPLY_FAILED']);
        expect(storage.snapshots - snapshots, 'snapshots for changesets the room refused before the append').toBe(0);
        await c.p.message(submit(4, 0, 1, 'c'));
        expect(told(c).at(-1)).toBe('ack');
        expect(storage.snapshots - snapshots, 'the probe of the document before the first append').toBe(1);
        // the probe was stored: the document is no longer down, the next changeset goes straight to the append
        await c.p.message(submit(5, 1, 2, 'c'));
        expect(told(c).at(-1)).toBe('ack');
        expect(storage.snapshots - snapshots).toBe(1);
        await hub.idle();
    });

    it('R5P-A2 / REQ-S44: in an outage only the first append stops the room; then the document is probed, not each changeset: every submit inside the document\'s wait sends only its author away, whoever it is, and a failed probe doubles that wait', async () => {
        const events: RoomEvent[] = [];
        const { clock, storage, hub, join, told } = controlledHub({ room: { ...ID, onEvent: (e) => events.push(e) } });
        storage.failAppends = 1000;
        storage.snapshotsFail = true;
        const a = await join('A');
        const b = await join('B');
        await a.p.message(submit(1, 0, 0, 'a'));
        expect([told(a), told(b)]).toEqual([['UNAVAILABLE'], ['UNAVAILABLE']]);
        await Promise.all([a.p.closed(), b.p.closed()]);
        // B, whose changeset has never been tried, comes back at once: the document is probed (no wait yet), the
        // probe is refused, B is sent away and the room goes on
        const a2 = await join('A');
        const b2 = await join('B');
        await b2.p.message(submit(1, 0, 1, 'b'));
        expect([told(b2), b2.closed, told(a2), a2.closed]).toEqual([['UNAVAILABLE'], true, [], false]);
        expect(b2.of('error')[0]!.msg).toBe('the storage is unavailable; try again later');
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([1, 1]);
        // for APPEND_RETRY_MS × 2 every submit only sends its author away, and nothing is tried
        clock.t = 2 * LIMITS.APPEND_RETRY_MS - 1;
        await a2.p.message(submit(1, 0, 0, 'a'));
        const c = await join('C');
        await c.p.message(submit(1, 0, 2, 'c'));
        expect([told(a2), told(c)]).toEqual([['UNAVAILABLE'], ['UNAVAILABLE']]);
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([1, 1]);
        // then the next submit probes again; refused, the wait doubles again
        clock.t = 2 * LIMITS.APPEND_RETRY_MS;
        const c2 = await join('C');
        await c2.p.message(submit(1, 0, 2, 'c'));
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([1, 2]);
        clock.t = 2 * LIMITS.APPEND_RETRY_MS + 4 * LIMITS.APPEND_RETRY_MS - 1;
        const c3 = await join('C');
        await c3.p.message(submit(1, 0, 2, 'c'));
        expect([1000 - storage.failAppends, storage.snapshots]).toEqual([1, 2]);
        expect(events.filter((e) => e.type === 'failed')).toHaveLength(1);
        expect((await hub.peek('doc'))!.dead).toBe(false);
        // the storage is back: the next probe is stored, then the changeset; the others follow without a probe
        storage.failAppends = 0;
        storage.snapshotsFail = false;
        clock.t = 6 * LIMITS.APPEND_RETRY_MS;
        const c4 = await join('C');
        await c4.p.message(submit(1, 0, 2, 'c'));
        // round 16 (REQ-S177, A's QA1): B, sent away when its probe was refused, waits for the document's turn, and A, which
        // failed, gives it B first (before, A was stored here, then B)
        const a3 = await join('A');
        await a3.p.message(submit(1, 1, 0, 'a'));
        expect(told(a3)).toEqual(['UNAVAILABLE']);
        const b3 = await join('B');
        await b3.p.message(submit(1, 1, 1, 'b'));
        const a4 = await join('A');
        await a4.p.message(submit(1, 2, 0, 'a'));
        expect([told(c4), told(b3), told(a4)]).toEqual([['ack'], ['ack'], ['ack']]);
        expect(storage.snapshots).toBe(3);
        expect((await hub.peek('doc'))!.head).toBe(3);
        // round 16 (REQ-S176): the ledger stays, with nothing in it, while A's cool-down may last (2M after its failure)
        expect(ledgersOf(hub).get('doc')?.records.size ?? 0, 'nothing is remembered of the changesets once everything is stored').toBe(0);
    });

    it('R5P-A2 / REQ-S44: a changeset the storage refuses while it takes everything else is refused (UNSTORABLE) after MAX_APPEND_FAILURES failures, whether or not anybody else writes; the others are never held up by it', async () => {
        for (const others of [false, true]) {
            const { clock, storage, hub, join, told } = controlledHub();
            storage.refuses = (e) => e.client === 'A';
            const answers: string[] = [];
            let seq = 0;
            for (const at of [0, 1000, 3000, 7000]) {
                clock.t = at;
                const a = await join('A');
                await a.p.message(submit(1, 0, 0, 'a'));
                answers.push(told(a).join());
                await a.p.closed();
                if (others) {
                    const c = await join('C');
                    await c.p.message(submit(++seq, seq - 1, 2, `c${seq}`));
                    expect(told(c), `C at ${at} ms`).toEqual(['ack']);
                    await c.p.closed();
                }
            }
            expect(answers, others ? 'with another writer' : 'alone').toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNSTORABLE']);
            expect(storage.refused).toBe(LIMITS.MAX_APPEND_FAILURES);
            await hub.idle();
            const stored = (await storage.inner.load('doc'))!;
            expect(stored.entries.at(-1)?.rev ?? stored.snapshot.rev).toBe(others ? 4 : 0);
        }
    });

    it('R5P-A2 / REQ-S44 / REQ-S70: a storage that refuses snapshots but takes appends (a snapshot too large for it): a failed append holds up the other writers behind probes that cannot succeed for APPEND_RETRY_MAX_MS at most; then one of them is appended without a probe and stored', async () => {
        // R6: the ledger no longer guesses the kind of storage (appendsOnly: a refused snapshot and an append stored
        // after it let every changeset go without a probe, also in an outage that started later, R6P-A3). The others
        // wait for the forced append instead (it was: B's next changeset acked 10 ms after A's failure).
        const { clock, storage, join, told } = controlledHub({ room: { ...ID, limits: { SNAPSHOT_EVERY: 2 } } });
        storage.snapshotsFail = true;
        const b = await join('B');
        await b.p.message(submit(1, 0, 1, 'b1'));
        await b.p.message(submit(2, 1, 1, 'b2')); // the periodic snapshot is refused
        await b.p.message(submit(3, 2, 1, 'b3')); // and an append is stored after it
        expect(told(b)).toEqual(['ack', 'ack', 'ack']);
        const a = await join('A');
        storage.refuses = (e) => e.client === 'A';
        await a.p.message(submit(1, 3, 0, 'a'));
        expect(told(a)).toEqual(['UNAVAILABLE']);
        const stop = clock.t;
        clock.t += 10;
        const b2 = await join('B');
        await b2.p.message(submit(4, 3, 1, 'b4'));
        expect(told(b2)).toEqual(['UNAVAILABLE']);
        expect(b2.of('error')[0]?.msg).toBe('the storage is unavailable; try again later');
        clock.t = stop + LIMITS.APPEND_RETRY_MAX_MS - 1;
        const b3 = await join('B');
        await b3.p.message(submit(4, 3, 1, 'b4'));
        expect(told(b3), 'just before the longest wait: a probe, refused').toEqual(['UNAVAILABLE']);
        clock.t = stop + LIMITS.APPEND_RETRY_MAX_MS;
        const b4 = await join('B');
        await b4.p.message(submit(4, 3, 1, 'b4'));
        expect(told(b4), 'the forced append').toEqual(['ack']);
    });

    it('R4P-A3 / R5P-A2 / REQ-S44: where snapshots are refused but appends taken, a changeset that failed MAX_APPEND_FAILURES times with nothing stored in between is not appended again before a probe: the room tries a snapshot, sends only the author away, and does not stop', async () => {
        const { clock, storage, join, told } = controlledHub({ room: { ...ID, limits: { SNAPSHOT_EVERY: 2 } } });
        storage.snapshotsFail = true;
        const b = await join('B');
        await b.p.message(submit(1, 0, 1, 'b1'));
        await b.p.message(submit(2, 1, 1, 'b2')); // the periodic snapshot is refused
        await b.p.message(submit(3, 2, 1, 'b3')); // and an append is stored after it
        storage.refuses = (e) => e.client === 'A';
        for (let i = 0; i < LIMITS.MAX_APPEND_FAILURES; i++) {
            const a = await join('A');
            await a.p.message(submit(1, 3, 0, 'a'));
            await a.p.closed();
            clock.t += 10_000;
        }
        // R6: appended once; nothing was stored after its failure, so each later try is a probe first (no appendsOnly
        // any more: it was appended MAX_APPEND_FAILURES times)
        expect(storage.refused).toBe(1);
        const snapshots = storage.snapshots;
        const reader = await join('R');
        const a = await join('A');
        await a.p.message(submit(1, 3, 0, 'a'));
        expect([storage.refused, storage.snapshots - snapshots, told(a)]).toEqual([1, 1, ['UNAVAILABLE']]);
        expect(a.of('error')[0]?.msg).toBe('the storage is unavailable; try again later');
        expect(reader.closed, 'the room did not stop').toBe(false);
    });

    it('R6SA-3 / REQ-S57: a snapshot the storage refuses with the mark `reload` stops the room (UNAVAILABLE), whatever kind it is, and the next hello loads the document again; without the mark the room goes on', async () => {
        for (const mark of [true, false]) {
            const events: RoomEvent[] = [];
            const { storage, hub, join, told } = controlledHub({ room: { ...ID, limits: { SNAPSHOT_EVERY: 2 }, onEvent: (e) => events.push(e) } });
            const a = await join('A');
            const b = await join('B');
            await a.p.message(submit(1, 0, 0, 'a1'));
            storage.snapshotRefusal = mark ? reloadError : () => new Error('disk full');
            await a.p.message(submit(2, 1, 0, 'a2')); // stored; the periodic snapshot after it is refused
            expect(told(a)).toEqual(mark ? ['ack', 'ack', 'UNAVAILABLE'] : ['ack', 'ack']);
            expect(b.of('op').map((m) => m.rev)).toEqual([1, 2]);
            expect(b.of('error').map((m) => m.code)).toEqual(mark ? ['UNAVAILABLE'] : []);
            expect((await hub.peek('doc'))!.dead).toBe(mark);
            expect(events.filter((e) => e.type === 'failed').length).toBe(mark ? 1 : 0);
            storage.snapshotRefusal = null;
            const loads = storage.loads;
            const b2 = await join('B');
            await b2.p.message(submit(1, 2, 1, 'b'));
            expect(told(b2)).toEqual(['ack']);
            expect(storage.loads - loads, 'loaded again').toBe(mark ? 1 : 0);
        }
    });

    it('R6SA-3 / REQ-S57: a probe the storage refuses with the mark `reload` stops the room, and the probe after the next load is stored: the changeset is stored, not sent away at every try for as long as the room stays loaded', async () => {
        const { clock, storage, hub, join, told } = controlledHub();
        const a = await join('A');
        storage.failAppends = 1;
        await a.p.message(submit(1, 0, 0, 'a'));
        await a.p.closed();
        clock.t = 1000;
        const a2 = await join('A');
        const b2 = await join('B'); // keeps the room loaded
        storage.stale = true; // found changed behind the storage's back, after this load
        await a2.p.message(submit(1, 0, 0, 'a'));
        expect([told(a2), told(b2)]).toEqual([['UNAVAILABLE'], ['UNAVAILABLE']]);
        expect((await hub.peek('doc'))!.dead).toBe(true);
        await Promise.all([a2.p.closed(), b2.p.closed()]);
        // a reload counts as a failed probe for the document's wait (no record of the changeset is touched)
        clock.t = 1000 + 2 * LIMITS.APPEND_RETRY_MS;
        const b3 = await join('B');
        const a3 = await join('A');
        await a3.p.message(submit(1, 0, 0, 'a'));
        expect(told(a3)).toEqual(['ack']);
        expect(b3.of('op').map((m) => m.rev)).toEqual([1]);
    });

    it('R9P-A1 / REQ-S71 / REQ-S57: an append the storage refuses with the mark `reload` every time while others are stored is refused UNSTORABLE after MAX_APPEND_FAILURES tries, as one refused without it (it was: never refused, tried and the room stopped for ever, its author\'s later edits behind it)', async () => {
        const { clock, storage, join, told } = controlledHub();
        storage.reloadAppends = (e) => e.client === 'A';
        const answers: string[] = [];
        let seq = 0;
        for (let round = 0; round < 12 && answers.at(-1) !== 'ack' && answers.at(-1) !== 'UNSTORABLE'; round++) {
            const a = await join('A');
            await a.p.message(submit(1, seq, 0, 'a'));
            answers.push(told(a).join());
            await a.p.closed();
            const c = await join('C');
            await c.p.message(submit(++seq, seq - 1, 2, `c${seq}`));
            expect(told(c)).toEqual(['ack']);
            await c.p.closed();
            clock.t += 60_000;
        }
        expect(answers).toEqual([...Array<string>(LIMITS.MAX_APPEND_FAILURES).fill('UNAVAILABLE'), 'UNSTORABLE']);
    });

    it('R6SA-3 / R9P-A1 / REQ-S57 / REQ-S71 / REQ-S103 / LIM-94: a storage that refuses everything with the mark `reload` until the document is loaded again, and goes on doing so after every load, stores nothing between the tries of a changeset: however often it is refused, it is never UNSTORABLE, and it is stored once the storage takes it', async () => {
        const { clock, storage, join, told } = controlledHub();
        // every write refused with the mark: appends and probes alike
        let marked = 0;
        const counted = <A extends unknown[]>(write: (...args: A) => Promise<void>) => async (...args: A) => {
            const stale = storage.stale;
            try {
                await write(...args);
            } catch (e) {
                if (stale) marked++;
                throw e;
            }
        };
        storage.append = counted(storage.append.bind(storage));
        storage.saveSnapshot = counted(storage.saveSnapshot.bind(storage));
        const answers: string[] = [];
        for (let round = 0; round < 24 && answers.at(-1) !== 'ack' && answers.at(-1) !== 'UNSTORABLE'; round++) {
            const a = await join('A');
            // the load cleared it; the storage finds the document changed again at once, for the first rounds
            if (round < LIMITS.MAX_APPEND_FAILURES + 4) storage.stale = true;
            await a.p.message(submit(1, 0, 0, 'a'));
            answers.push(told(a).join());
            await a.p.closed();
            clock.t += 6 * 60_000;
        }
        expect(answers.at(-1)).toBe('ack');
        expect(answers).not.toContain('UNSTORABLE');
        expect(marked, 'tries refused with the mark').toBeGreaterThan(LIMITS.MAX_APPEND_FAILURES);
    });

    it('R5P-A4 [Z16] / REQ-S44, REQ-S154 (round 13): a ledger keeps a record of every changeset that failed, up to APPEND_LEDGER_SIZE (1024); when it is full a new changeset waits, untried, until a record expires, which then makes room', async () => {
        const { clock, storage, hub, join } = controlledHub();
        storage.refuses = (e) => e.client.startsWith('p');
        const fail = async (key: string) => {
            clock.t += 10;
            const p = await join(key);
            await p.p.message(submit(1, 0, 0, key));
            await p.p.closed();
        };
        const records = () => ledgersOf(hub).get('doc')!.records;
        for (let i = 0; i < 1024; i++) await fail(`p${i}`);
        expect(records().size).toBe(1024);
        clock.t += 10_000;
        await fail('p0'); // tried again: now the most recently tried
        // a new one while no record may go (none expired, none refused and told): it is sent away untried (round 13,
        // R13P-A3: it took the place of the record tried longest ago, and with more than 1 024 in turn nobody was refused)
        await fail('p1024');
        expect([records().size, records().has('1 p0'), records().has('1 p1'), records().has('1 p1024')]).toEqual([1024, true, true, false]);
        // p1's record (tried at 20) expires, p2's (30) not yet: p1024 is tried, and p1's record makes room
        clock.t = 20 + 2 * LIMITS.APPEND_RETRY_MAX_MS + 1 - 10;
        await fail('p1024');
        expect([records().size, records().has('1 p0'), records().has('1 p1'), records().has('1 p2'), records().has('1 p1024')]).toEqual([1024, true, false, true, true]);
    }, 120_000);

    it('R5P-B7 [L10] / REQ-S44 / REQ-S176: once the changeset that failed is stored, nothing of it is kept; the ledger stays (with no record) while the cool-down of its author may last, and goes at the first load after that', async () => {
        const { clock, storage, hub, join, told } = controlledHub();
        const a = await join('A');
        storage.failAppends = 1;
        await a.p.message(submit(1, 0, 0, 'a'));
        expect(ledgersOf(hub).size, 'the failed append is remembered').toBe(1);
        clock.t += 10_000;
        const a2 = await join('A');
        await a2.p.message(submit(1, 0, 0, 'a'));
        expect(told(a2)).toEqual(['ack']);
        // round 16 (REQ-S176): the ledger went with its last record here; it now stays until no cool-down can be left
        // (2M after the last failed append), or an attacker whose refused seq it then stored would start again from R
        expect(ledgersOf(hub).get('doc')?.records.size, 'stored: its record goes').toBe(0);
        clock.t = 2 * LIMITS.APPEND_RETRY_MAX_MS + 1;
        const q = peer(hub);
        await q.p.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'other', key: 'Q', token: 'Q' }));
        expect(q.of('welcome')).toHaveLength(1);
        expect(ledgersOf(hub).size, '2M after the failure, one load: no ledger').toBe(0);
    });

    it('R5P-B6 / REQ-S44: ledgers are forgotten without a later success in their document: a hub keeps at most MAX_LEDGERS of documents that have no room and had nobody within M (round 11, REQ-S129: those REQ-S126 protects are kept beyond it), and after twice APPEND_RETRY_MAX_MS the next load sweeps them all', async () => {
        const { clock, storage, hub } = controlledHub();
        const helloTo = (unit: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key: 'A' });
        for (let i = 0; i < 2000; i++) {
            const p = peer(hub);
            await p.p.message(helloTo(`d${i}`));
            storage.failAppends = 1;
            await p.p.message(submit(1, 0, 0, 'a'));
            expect(p.closed).toBe(true);
            await p.p.closed();
            clock.t += 10;
        }
        // round 11 (R11P-A1, REQ-S129): every writer left within M (20 s in all), so REQ-S126 keeps every ledger, beyond
        // MAX_LEDGERS (10 LIM-110); it was at most 1 024, and a writer that came back found its ledger gone
        expect(ledgersOf(hub).size, 'ledgers of 2 000 documents, each with one failed append, their writers gone within M').toBe(2000);
        clock.t += LIMITS.APPEND_RETRY_MAX_MS + 1;
        const q = peer(hub);
        await q.p.message(helloTo('fresh0'));
        expect(q.of('welcome')).toHaveLength(1);
        // round 19 (R19P-A1, REQ-S129): the cap forgets no ledger whose document had a failed append within 2M (it was
        // MAX_LEDGERS here); `hub.r11.test.ts` (H29) has it forget those whose failed appends are older
        expect(ledgersOf(hub).size, 'M after the last writer left, one load: all, within 2M of their failed appends').toBe(2000);
        clock.t += 2 * LIMITS.APPEND_RETRY_MAX_MS + 1;
        const p = peer(hub);
        await p.p.message(helloTo('fresh'));
        expect(p.of('welcome')).toHaveLength(1);
        expect(ledgersOf(hub).size, 'after twice APPEND_RETRY_MAX_MS, one load').toBe(0);
    }, 120_000);

    it('R5P-B7 [H8] / R6SB-5 [H18] / REQ-S17: a hello whose room is dead gets a fresh room twice; the third dead one is refused (three loads in all)', async () => {
        const proto = Room.prototype as unknown as object;
        const original = Object.getOwnPropertyDescriptor(proto, 'dead')!;
        const { storage, join } = controlledHub();
        await (await join('A')).p.closed(); // the document exists
        const loads = storage.loads;
        Object.defineProperty(proto, 'dead', { get: () => true, configurable: true });
        try {
            const c = await join('K');
            expect(c.of('error')).toEqual([{ type: 'error', code: 'UNAVAILABLE', msg: 'the document cannot be served right now', fatal: false }]);
            expect(storage.loads - loads, 'rooms loaded for one hello').toBe(3);
        } finally {
            Object.defineProperty(proto, 'dead', original);
        }
    });
});

describe('hub and sessions: what reaches a session of failed appends and of digests (R4P-A2, R4P-A3)', () => {
    /** Sessions on an in-memory network to a hub, on a fake clock, as in the session tests. */
    function world(storage: Storage, opts: { initial?: Book; onEvent?: (e: RoomEvent) => void } = {}) {
        const clock = new FakeClock();
        const initial = opts.initial ?? book(1, 8, 4);
        const net = new Net(new Hub({ anonymousWriters: true, storage, create: () => initial, room: { ...ID, onEvent: opts.onEvent }, now: () => clock.t }));
        nets.push(net);
        const join = (name: string) => {
            let n = 0;
            const editor = new ModelEditor(emptyBook());
            const session = new Session({
                unit: 'doc',
                editor,
                connect: net.connector(name),
                clock,
                schedule: (fn) => fn(),
                random: () => 0.5,
                newKey: () => (n++ === 0 ? name : `${name}#${n}`),
                firstSeq: () => 0,
            });
            const c = { name, editor, session, resyncs: [] as ResyncInfo[], edit: (op: Op) => expect(editor.local(op), name).toBe(null) };
            session.on('resync', (i) => c.resyncs.push(i));
            session.start();
            return c;
        };
        const room = async () => (await net.hub.peek('doc'))!;
        return {
            clock,
            net,
            join,
            room,
            /** how many connections a client has opened */
            connections: (name: string) => net.links.filter((l) => l.name === name).length,
            /** let `seconds` pass, a second at a time, delivering everything in between */
            run: async (seconds: number, each?: (s: number) => void) => {
                for (let s = 1; s <= seconds; s++) {
                    clock.advance(1000);
                    await net.settle();
                    each?.(s);
                }
                await net.settle();
            },
            converged: async (...cs: { editor: ModelEditor }[]) => {
                const digest = (await room()).digest();
                for (const c of cs) expect(c.editor.digest()).toBe(digest);
            },
        };
    }

    it('R4P-A3 / R5P-A2 / REQ-S44 / LIM-30: a changeset the storage always refuses, in a document nobody else writes to, is refused (UNSTORABLE) after MAX_APPEND_FAILURES tries (round 4: one more); the author is told and its later edits are committed; only the failed appends disconnect the reader', async () => {
        class Capped extends MemoryStorage {
            refused = 0;
            override async append(unit: string, entry: Entry) {
                if (JSON.stringify(entry).length > 50_000) {
                    this.refused++;
                    throw new Error('ENOSPC: no space left on device');
                }
                return super.append(unit, entry);
            }
        }
        const storage = new Capped();
        const w = world(storage);
        const a = w.join('a');
        const r = w.join('r'); // only watches
        await w.net.settle();
        const big = setCell(1, 1, { c: v('x'.repeat(100_000)) });
        const start = w.clock.t;
        a.edit(big);
        let told: number | null = null;
        let edits = 0;
        // ten minutes; the author goes on typing, one small edit a minute
        await w.run(600, (s) => {
            if (told === null && a.resyncs.length) told = w.clock.t - start;
            if (s % 60 === 0) a.edit(setCell(2 + (edits++ % 5), 0, { c: v(`a${s}`) }));
        });
        await w.run(5);
        console.log(`R4P-A3: refused after ${told} ms, ${storage.refused} appends, ${w.connections('r')} connections of the reader`);
        expect(a.resyncs.map((i) => [i.reason, i.discarded, i.uncertain])).toEqual([['UNSTORABLE', [big], []]]);
        expect(told).not.toBeNull();
        expect(told!).toBeLessThan(60_000);
        expect(storage.refused).toBe(LIMITS.MAX_APPEND_FAILURES);
        expect(w.connections('r')).toBe(1 + LIMITS.MAX_APPEND_FAILURES);
        expect((await w.room()).head).toBe(edits);
        expect(r.resyncs).toEqual([]);
        await w.converged(a, r);
    });

    it('R4P-A3 / R5P-A2 / R2P-7 / REQ-S44: in an outage the storage refuses the probe snapshot too: a single writer is never refused, after the first failure (round 4: MAX_APPEND_FAILURES) its retries no longer stop the room or disconnect the reader, and once the storage is back the changeset is stored', async () => {
        class Down extends MemoryStorage {
            down = false;
            appendTries = 0;
            snapshotTries = 0;
            override async append(unit: string, entry: Entry) {
                if (this.down) {
                    this.appendTries++;
                    throw new Error('disk full');
                }
                return super.append(unit, entry);
            }

            override async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
                if (this.down) {
                    this.snapshotTries++;
                    throw new Error('disk full');
                }
                return super.saveSnapshot(unit, snapshot);
            }
        }
        const storage = new Down();
        const w = world(storage);
        const a = w.join('a');
        const r = w.join('r');
        await w.net.settle();
        storage.down = true;
        a.edit(setCell(0, 0, { c: v('a') }));
        await w.run(600);
        console.log(`R4P-A3 outage: ${storage.appendTries} appends, ${storage.snapshotTries} probes in 10 minutes`);
        expect(storage.appendTries).toBe(1);
        expect(storage.snapshotTries).toBeGreaterThan(5);
        expect(w.connections('r')).toBe(1 + 1);
        expect([a.resyncs, (await w.room()).dead]).toEqual([[], false]);
        storage.down = false;
        // every failed probe doubled the wait: after ten minutes it is close to APPEND_RETRY_MAX_MS, and the author
        // comes back within its reconnect back-off after that
        await w.run((LIMITS.APPEND_RETRY_MAX_MS + 30_000) / 1000);
        expect((await w.room()).entries().map((e) => `${e.rev}:${e.client}:${e.seq}`)).toEqual(['1:a:1']);
        expect([a.resyncs, r.resyncs]).toEqual([[], []]);
        expect(w.connections('r')).toBe(1 + 1);
        await w.converged(a, r);
    });

    it('R4P-A3 / R2P-7 / REQ-S44: in an outage under the default limits every failed probe doubles the wait as a failed append does: the storage is tried at gaps that double from 1 s up to APPEND_RETRY_MAX_MS and stay there, not every few seconds for ever', async () => {
        const tries: { what: string; at: number }[] = [];
        let now = () => 0;
        class Down extends MemoryStorage {
            down = false;
            override async append(unit: string, entry: Entry) {
                if (!this.down) return super.append(unit, entry);
                tries.push({ what: 'append', at: now() });
                throw new Error('disk full');
            }

            override async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
                if (!this.down) return super.saveSnapshot(unit, snapshot);
                tries.push({ what: 'snapshot', at: now() });
                throw new Error('disk full');
            }
        }
        const storage = new Down();
        const w = world(storage);
        now = () => w.clock.t;
        const a = w.join('a');
        const r = w.join('r');
        await w.net.settle();
        storage.down = true;
        a.edit(setCell(0, 0, { c: v('a') }));
        await w.run(3600);
        const { APPEND_RETRY_MS, APPEND_RETRY_MAX_MS } = LIMITS;
        // one append first (round 4: MAX_APPEND_FAILURES of them), then probes (R5P-A2), which do not stop the room.
        // R6 (REQ-S70, REQ-S72): a changeset alone in a document that is down is appended again, without a probe, once
        // its record is forgotten, twice APPEND_RETRY_MAX_MS after its last failure; each such append stops the room
        // once (it was: only probes, for ever, and the room stopped once)
        const appends = tries.filter((t) => t.what === 'append').map((t) => t.at);
        expect(tries[0]!.what).toBe('append');
        appends.slice(1).forEach((at, i) => expect(at - appends[i]!, `append ${i + 1}`).toBeGreaterThan(2 * APPEND_RETRY_MAX_MS));
        expect(appends.length).toBeGreaterThan(1);
        expect(appends.length).toBeLessThanOrEqual(1 + Math.floor(3_600_000 / (2 * APPEND_RETRY_MAX_MS)));
        expect(w.connections('r')).toBe(1 + appends.length);
        // the wait before try i + 1 is APPEND_RETRY_MS × 2^i, at most APPEND_RETRY_MAX_MS; the author comes back
        // within its reconnect back-off (at most 30 s) after the wait is over. The forced append does not wait for it.
        const gaps = tries.slice(1).map((t, i) => t.at - tries[i]!.at);
        gaps.forEach((gap, i) => {
            if (tries[i + 1]!.what === 'append') return;
            const wait = Math.min(APPEND_RETRY_MAX_MS, APPEND_RETRY_MS * 2 ** i);
            expect(gap, `gap ${i}`).toBeGreaterThanOrEqual(wait);
            expect(gap, `gap ${i}`).toBeLessThan(wait + 30_000);
        });
        const probes = (ms: number) => tries.filter((t) => t.what === 'snapshot' && t.at - tries[0]!.at < ms).length;
        console.log(`R4P-A3 outage: ${probes(600_000)} probes in 10 minutes, ${probes(3_600_000)} in an hour; appends at ${appends.map((t) => Math.round((t - appends[0]!) / 1000)).join(', ')} s; gaps ${gaps.map((g) => Math.round(g / 1000)).join(', ')} s`);
        expect([a.resyncs, r.resyncs]).toEqual([[], []]);
    });

    it('R5P-A2 / REQ-S44 / REQ-S72: in an outage the room stops at most 2 + ⌊D / APPEND_RETRY_MAX_MS⌋ times (it was once: round 6 added the forced append) and the storage is probed at doubling gaps, whatever the number of writers (2, or 65: more than the 64 records of round 4); once the storage is back every changeset is committed once', async () => {
        class Down extends MemoryStorage {
            down = false;
            appendTries = 0;
            probeTries = 0;
            override async append(unit: string, entry: Entry) {
                if (!this.down) return super.append(unit, entry);
                this.appendTries++;
                throw new Error('EIO: the storage is down');
            }

            override async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
                if (!this.down) return super.saveSnapshot(unit, snapshot);
                this.probeTries++;
                throw new Error('EIO: the storage is down');
            }
        }
        const outage = async (writers: number) => {
            const storage = new Down();
            const stops: number[] = [];
            const w = world(storage, {
                initial: book(1, 80, 4),
                onEvent: (e) => {
                    if (e.type === 'failed') stops.push(w.clock.t);
                },
            });
            const cs = Array.from({ length: writers }, (_, i) => w.join(`w${i}`));
            await w.net.settle();
            storage.down = true;
            const t0 = w.clock.t;
            // every writer has one changeset in flight when the outage starts
            cs.forEach((c, i) => c.edit(setCell(i, 0, { c: v(`w${i}`) })));
            await w.run(20 * 60);
            const during = { stops: stops.map((t) => t - t0), appends: storage.appendTries, probes: storage.probeTries };
            storage.down = false;
            for (let s = 0; s < 20 * 60 && !cs.every((c) => c.session.settled); s += 10) await w.run(10);
            await w.run(5);
            const committed = (await w.room()).entries().map((e) => `${e.client}:${e.seq}`);
            await w.converged(...cs);
            return { ...during, settled: cs.every((c) => c.session.settled), committed, resyncs: cs.flatMap((c) => c.resyncs) };
        };
        const few = await outage(2);
        const many = await outage(65);
        console.log(`R5P-A2 outage of 20 minutes: 2 writers ${JSON.stringify({ ...few, committed: few.committed.length })}; 65 writers ${JSON.stringify({ ...many, committed: many.committed.length })}`);
        for (const [r, n] of [[few, 2], [many, 65]] as const) {
            // the append that found the storage down stopped the room; after it, probes, which do not stop it, and
            // (R6, REQ-S70, REQ-S72) one forced append each APPEND_RETRY_MAX_MS after the last stop, which does: at
            // most 2 + ⌊D / APPEND_RETRY_MAX_MS⌋ stops in an outage of D, whatever the number of writers (it was 1)
            expect(r.stops.length, `room stops with ${n} writers`).toBeLessThanOrEqual(2 + Math.floor((20 * 60_000) / LIMITS.APPEND_RETRY_MAX_MS));
            expect(r.stops[0]!, `the stop with ${n} writers`).toBeLessThan(60_000);
            r.stops.slice(1).forEach((s, i) => expect(s - r.stops[i]!, `stop ${i + 1} with ${n} writers`).toBeGreaterThanOrEqual(LIMITS.APPEND_RETRY_MAX_MS));
            expect(r.appends, `appends tried with ${n} writers`).toBe(r.stops.length);
            // after the outage: each changeset committed once, nothing refused or lost
            expect(r.settled).toBe(true);
            expect([...r.committed].sort()).toEqual(Array.from({ length: n }, (_, i) => `w${i}:1`).sort());
            expect(r.resyncs).toEqual([]);
        }
        // the document is probed, not each changeset: 65 writers do not make more probes than two
        expect(many.probes).toBeLessThanOrEqual(few.probes + 2);
        expect(many.probes).toBeLessThanOrEqual(15);
    }, 300_000);

    it('R4P-A2 / REQ-P19: two quiet sessions whose heartbeats are 5 s apart, while a writer commits every 5 s: a divergence of the later one is found within a few intervals, not at the next snapshot', async () => {
        const w = world(new MemoryStorage());
        const o1 = w.join('o1');
        await w.net.settle();
        w.clock.advance(5000);
        const o2 = w.join('o2');
        await w.net.settle();
        w.clock.advance(300);
        const wr = w.join('w');
        await w.net.settle();
        // a replica that has gone wrong (an adapter defect): its state differs, nothing it sends shows it
        o2.editor.book.sheets.get('s1')!.cells.set(7, new Map([[3, { c: { v: 'oops', t: 1 } }]]));
        const start = w.clock.t;
        let found: number | null = null;
        for (let ms = 0, n = 0; ms < 300_000 && found === null; ms += 500) {
            if (ms % 5000 === 0) wr.edit(setCell(n % 8, 0, { c: v(`w${n++}`) }));
            w.clock.advance(500);
            await w.net.settle();
            if (o2.resyncs.some((i) => i.reason === 'diverged')) found = w.clock.t - start;
        }
        // REQ-P19: within about two heartbeats after the interval (it took 996 s, at the snapshot of revision 200)
        expect(found).not.toBeNull();
        expect(found!).toBeLessThanOrEqual(45_000);
        expect([o1.resyncs, wr.resyncs]).toEqual([[], []]);
        await w.run(30);
        await w.converged(o1, o2, wr);
    });
});

describe('hub: its options (REQ-S55)', () => {
    it('R5SA-6 / REQ-S55: the hub refuses numeric options outside their range when it is constructed', () => {
        const storage = new MemoryStorage();
        const bad: [string, unknown[]][] = [
            // 0x1fffffe8: the longest string V8 makes (R6 D6; it was 2^29, which no string reaches)
            ['maxFrameChars', [0, -1, 1.5, Number.NaN, Infinity, 0x1fffffe8 + 1, 2 ** 29, '1000', null]],
            ['maxPendingFrames', [0, -1, 1.5, Number.NaN, Infinity, '8', null]],
            ['maxPendingChars', [0, -1, 1.5, Number.NaN, -Infinity, '10', null]],
        ];
        const wrong: string[] = [];
        for (const [name, values] of bad) {
            for (const value of values) {
                try {
                    void new Hub({ anonymousWriters: true, storage, [name]: value } as never);
                    wrong.push(`${name}=${String(value)}: accepted`);
                } catch (e) {
                    if (!(e instanceof RangeError) || !e.message.startsWith(`Hub: ${name} must be`)) wrong.push(`${name}=${String(value)}: ${String(e)}`);
                }
            }
        }
        expect(wrong).toEqual([]);
        // the ends of each range are taken; the frame limit in effect can be read (the transport's default follows it)
        expect(new Hub({ anonymousWriters: true, storage }).maxFrameChars).toBe(LIMITS.MAX_FRAME_CHARS);
        expect(new Hub({ anonymousWriters: true, storage, maxFrameChars: 1, maxPendingFrames: 1, maxPendingChars: 1 }).maxFrameChars).toBe(1);
        expect(new Hub({ anonymousWriters: true, storage, maxFrameChars: 0x1fffffe8, maxPendingChars: Infinity }).maxFrameChars).toBe(0x1fffffe8);
        expect(() => new Hub({ anonymousWriters: true, storage, maxFrameChars: 2 ** 29 })).toThrow(/^Hub: maxFrameChars must be a whole number from 1 to 536870888 \(0x1fffffe8, the longest string\), got 536870912$/);
        expect(() => new Hub({ anonymousWriters: true, storage, onError: 'log' as never })).toThrow(TypeError);
    });

    it('R5P-A3 / REQ-S55: the numeric values of room.limits are checked too, and room.limits.MAX_FRAME_CHARS may only repeat the hub\'s maxFrameChars', () => {
        const storage = new MemoryStorage();
        const wrong: string[] = [];
        for (const [name, value] of [['SNAPSHOT_EVERY', Number.NaN], ['MAX_BEHIND', -1], ['MAX_TRANSFORM_WORK', 1.5], ['APPEND_RETRY_MS', '1000'], ['MAX_APPEND_FAILURES', null], ['DIGEST_INTERVAL_MS', -Infinity]] as const) {
            try {
                void new Hub({ anonymousWriters: true, storage, room: { limits: { [name]: value } } } as never);
                wrong.push(`${name}=${String(value)}: accepted`);
            } catch (e) {
                if (!(e instanceof RangeError) || !e.message.startsWith(`Hub: room.limits.${name} must be`)) wrong.push(`${name}=${String(value)}: ${String(e)}`);
            }
        }
        expect(wrong).toEqual([]);
        expect(() => new Hub({ anonymousWriters: true, storage, room: { limits: { SNAPSHOT_EVERY: 0, MAX_TRANSFORM_WORK: Infinity } } })).not.toThrow();
        // one source for the frame limit: a different one in room.limits is an error, not silently one or the other
        expect(() => new Hub({ anonymousWriters: true, storage, maxFrameChars: 1000, room: { limits: { MAX_FRAME_CHARS: 2000 } } })).toThrow(RangeError);
        expect(() => new Hub({ anonymousWriters: true, storage, room: { limits: { MAX_FRAME_CHARS: LIMITS.MAX_FRAME_CHARS - 1 } } })).toThrow(/room\.limits\.MAX_FRAME_CHARS/);
        expect(() => new Hub({ anonymousWriters: true, storage, maxFrameChars: 1000, room: { limits: { MAX_FRAME_CHARS: 1000 } } })).not.toThrow();
    });

    it('R5P-A3 / REQ-S55 / REQ-P27: a room the hub makes checks its entries against the hub\'s maxFrameChars, smaller or larger than the default; an entry that was not transformed is not said to be too large "after the transform"', async () => {
        const small = 4000;
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, maxFrameChars: small });
        const a = peer(hub);
        await a.p.message(hello('A'));
        const b = peer(hub);
        await b.p.message(hello('B'));
        // a frame the hub admits (under its limit) whose entry is over it: no member could be sent that entry
        const frameOf = (n: number) => submit(1, 0, 0, 'x'.repeat(n));
        const n = small - 10 - frameOf(0).length;
        expect(frameOf(n).length).toBeLessThan(small);
        await a.p.message(frameOf(n));
        expect(a.of('reject')).toEqual([{ type: 'reject', seq: 1, code: 'TOO_LARGE', msg: 'too large as an entry' }]);
        expect(b.of('op')).toEqual([]);
        // and the other way: a hub that admits frames twice the default stores an entry larger than the default
        const large = 2 * LIMITS.MAX_FRAME_CHARS;
        const hub2 = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, maxFrameChars: large });
        const c = peer(hub2);
        await c.p.message(hello('C'));
        const big = frameOf(LIMITS.MAX_FRAME_CHARS + 1000);
        expect(big.length).toBeLessThan(large);
        await c.p.message(big);
        expect(c.of('reject')).toEqual([]);
        expect(c.of('ack').map((m) => m.rev)).toEqual([1]);
    });
});

describe('hub: what the client is told and what only the operator learns (REQ-S56, QB4)', () => {
    /** a hub whose reports to the operator are kept */
    function reporting(opts: Partial<ConstructorParameters<typeof Hub>[0]>) {
        const reports: [string | undefined, string][] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, onError: (unit, msg) => void reports.push([unit, msg]), ...opts });
        return { hub, reports };
    }

    it('QB4 / REQ-S17 / REQ-S56: a document that cannot be loaded is reported to the client in fixed words; the reason, which may name paths of the server, goes to onError', async () => {
        class Broken extends MemoryStorage {
            override async load(): Promise<never> {
                throw new Error('EACCES: permission denied, open \'/srv/collab/data/doc/log.jsonl.tmp\'');
            }
        }
        const { hub, reports } = reporting({ storage: new Broken() });
        const a = peer(hub);
        await a.p.message(hello('A'));
        expect(a.out.map((m) => m.msg)).toEqual(['the document could not be loaded']);
        expect(a.out[0]).toEqual({ type: 'error', code: 'INTERNAL', msg: 'the document could not be loaded', fatal: false });
        expect(a.closed).toBe(true);
        expect(reports).toEqual([['doc', 'the document could not be loaded: EACCES: permission denied, open \'/srv/collab/data/doc/log.jsonl.tmp\'']]);
    });

    it('QB4 / REQ-S15 / REQ-S56: an exception while a frame is handled is reported to the client as INTERNAL in fixed words, and the connection is closed; the reason goes to onError', async () => {
        const { hub, reports } = reporting({});
        // round 12 (06 REQ-S142): the clock no longer gets to the catch-all; a fault of the hub itself, put in here
        (hub as unknown as { unloading: unknown }).unloading = { get: () => {
            throw new Error('clock broke');
        } };
        const a = peer(hub);
        await a.p.message(hello('A'));
        expect(a.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'unexpected error', fatal: false }]);
        expect(a.closed).toBe(true);
        expect(reports).toEqual([['doc', 'unexpected error: clock broke']]);
    });

    it('REQ-S16 / REQ-S56: an authentication that throws is reported to the client in fixed words, as before; its reason now reaches onError', async () => {
        const { hub, reports } = reporting({ authenticate: () => {
            throw new Error('identity service at 10.0.0.7 refused');
        } });
        const a = peer(hub);
        await a.p.message(hello('A'));
        expect(a.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'authentication is unavailable', fatal: false }]);
        expect(reports).toEqual([['doc', 'authentication is unavailable: identity service at 10.0.0.7 refused']]);
    });

    it('REQ-S56: an onError that throws changes nothing of what the client is told, and the hub goes on', async () => {
        let broken = true;
        class Flaky extends MemoryStorage {
            override async load(unit: string) {
                if (broken) throw new Error('disk gone');
                return super.load(unit);
            }
        }
        const hub = new Hub({ anonymousWriters: true, storage: new Flaky(), create: () => book(1, 8, 4), room: ID, onError: () => {
            throw new Error('the log is full');
        } });
        const a = peer(hub);
        await a.p.message(hello('A'));
        expect(a.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'the document could not be loaded', fatal: false }]);
        broken = false;
        const b = peer(hub);
        await b.p.message(hello('B'));
        expect(b.of('welcome')).toHaveLength(1);
    });

    it('R5P-B3 / REQ-S30 / REQ-S56: an onError or onEvent that is async and rejects, or returns a promise of another realm that rejects, is no unhandled rejection (which ends a Node process); the hub and the room go on', async () => {
        const { runInNewContext } = await import('node:vm');
        const unhandled: unknown[] = [];
        const onUnhandled = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', onUnhandled);
        try {
            const hub = new Hub({
                storage: new MemoryStorage(),
                create: () => book(1, 8, 4),
                authenticate: (token) => {
                    if (token === 'bad') throw new Error('the directory is down');
                    return { user: 'u', role: 'writer' };
                },
                room: {
                    ...ID,
                    onEvent: async () => {
                        throw new Error('the metrics sink is down');
                    },
                },
                onError: () => runInNewContext('(async () => { throw new Error("the error reporter is down") })()') as void,
            });
            const a = peer(hub);
            await a.p.message(hello('A'));
            await a.p.message(submit(1, 0, 0, 'a')); // a commit event
            const b = peer(hub);
            await b.p.message(hello('B', { token: 'bad' })); // reported to onError
            expect(b.of('error').map((m) => m.code)).toEqual(['INTERNAL']);
            await a.p.message(submit(2, 1, 0, 'a2'));
            for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
            expect(unhandled).toEqual([]);
            expect(a.of('ack').map((m) => m.rev)).toEqual([1, 2]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});

describe('hub: a transport whose send throws (REQ-S32, QB3)', () => {
    /** a connection whose transport throws on every send from the `from`-th on (the first is 1) */
    function brittle(hub: Hub, from = 1) {
        const out: Frame[] = [];
        const st = { sends: 0, closes: 0 };
        const p = hub.accept({
            send: (raw) => {
                oracle(raw);
                st.sends++;
                if (st.sends >= from) throw new Error('EPIPE: the pipe is closed');
                out.push(JSON.parse(raw) as Frame);
            },
            close: () => void st.closes++,
        });
        return { p, out, st };
    }

    it('QB3 / REQ-S32: a send that throws is taken for a connection that is gone: it is dismissed once, and nothing rejects or throws out of Peer.message()', async () => {
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, maxFrameChars: 1000, onError: (_unit, msg) => void reports.push(msg) });
        const outcomes: string[] = [];
        // refused while it is handled; refused on arrival; welcomed
        for (const raw of ['not json', 'x'.repeat(1001), hello('A')]) {
            const c = brittle(hub);
            let outcome: string;
            try {
                await c.p.message(raw);
                outcome = 'resolved';
            } catch (e) {
                outcome = `threw ${(e as Error).message}`;
            }
            outcomes.push(`${outcome}, sends ${c.st.sends}, closes ${c.st.closes}`);
            await c.p.closed();
        }
        expect(outcomes).toEqual(['resolved, sends 1, closes 1', 'resolved, sends 1, closes 1', 'resolved, sends 1, closes 1']);
        expect(reports).toEqual(Array.from({ length: 3 }, () => 'the transport could not send: EPIPE: the pipe is closed'));
        expect(await hub.peek('doc')).toBeNull(); // the one that joined has left, and the room was let go
    });

    it('QB3 / REQ-S32: a close that throws is reported; the connection counts as closed, and nothing rejects or throws out of Peer.message()', async () => {
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, maxFrameChars: 1000, onError: (_unit, msg) => void reports.push(msg) });
        const outcomes: string[] = [];
        // refused while it is handled; refused on arrival
        for (const raw of ['not json', 'x'.repeat(1001)]) {
            const out: Frame[] = [];
            let closes = 0;
            const p = hub.accept({
                send: (frame) => {
                    oracle(frame);
                    out.push(JSON.parse(frame) as Frame);
                },
                close: () => {
                    closes++;
                    throw new Error('EBADF: the socket is gone');
                },
            });
            let outcome: string;
            try {
                await p.message(raw);
                outcome = 'resolved';
            } catch (e) {
                outcome = `threw ${(e as Error).message}`;
            }
            await p.message(hello('A')); // not read: the connection counts as closed
            outcomes.push(`${outcome}: ${out.map((m) => m.msg).join()}, closes ${closes}`);
            await p.closed();
        }
        expect(outcomes).toEqual(['resolved: frame is not JSON, closes 1', 'resolved: frame too large, closes 1']);
        expect(reports).toEqual(['the transport could not close: EBADF: the socket is gone', 'the transport could not close: EBADF: the socket is gone']);
        expect(await hub.peek('doc')).toBeNull();
    });

    it('QB3 / REQ-S32: a member whose transport throws when a commit is sent out does not stop the room: the author is acknowledged, the room goes on, and nothing more is sent to that member', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        await a.p.message(hello('A'));
        const b = brittle(hub, 2); // takes its welcome, and throws from then on
        await b.p.message(hello('B'));
        expect(b.out.map((m) => m.type)).toEqual(['welcome']);
        await a.p.message(submit(1, 0, 0, 'x'));
        expect([a.of('ack').map((m) => m.rev), a.of('error'), a.closed]).toEqual([[1], [], false]);
        const room = (await hub.peek('doc'))!;
        expect(room.dead).toBe(false);
        expect(b.st).toEqual({ sends: 2, closes: 1 });
        await a.p.message(submit(2, 1, 1, 'y'));
        expect(a.of('ack').map((m) => m.rev)).toEqual([1, 2]);
        expect(b.st).toEqual({ sends: 2, closes: 1 });
        await b.p.closed();
        expect(room.size).toBe(1);
    });
});

describe('hub: one frame cannot make the process misread keys (REQ-P29, REQ-P28, R4T-F2)', () => {
    // Frames with a key that holds a backslash are written here as text, never as object literals: on Node 24
    // (V8 13.6) an object of the shape {a, "\"} anywhere in the process, parsed or written as a literal, makes
    // JSON.parse read a later key "\n" in that place as "\" (R4T-F2). None of these tests may make one.
    /** K1 in the place of K2 below: the key after "a" is one backslash (the JSON text has `"\\"`) */
    const K1 = '{"a":0,"\\\\":1}';
    /** a writer B commits a cell whose custom data has the key "\n" after "a"; what was stored, and B's answers */
    async function k2Commit(hub: Hub, storage: MemoryStorage) {
        const b = peer(hub);
        await b.p.message(hello('B'));
        const sent = { a: 0, '\n': 1 };
        await b.p.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { x: sent })] }));
        await hub.idle();
        const stored = (await storage.load('doc'))!.entries.map((e) => Object.keys(((e.ops[0] as { cells: Record<string, Record<string, { x: object }>> }).cells['0']!['0']!).x));
        return { stored, answers: b.out.filter((m) => m.type === 'ack' || m.type === 'error').map((m) => (m.type === 'ack' ? 'ack' : `${m.code as string} ${m.msg as string}`)) };
    }
    const refusedK1 = [{ type: 'error', code: 'PROTOCOL', msg: 'frame has a key with a backslash', fatal: false }];

    it('R4T-F2 / REQ-P29 / LIM-46: a frame whose presence state has a key with a backslash, sent before any hello, is refused before it is parsed; another writer\'s cell with the key "\\n" in that place is then committed with "\\n"', async () => {
        const storage = new MemoryStorage();
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        await a.p.message(`{"type":"presence","state":${K1}}`);
        expect(a.out).toEqual(refusedK1);
        expect(await k2Commit(hub, storage)).toEqual({ stored: [['a', '\n']], answers: ['ack'] });
    });

    it('R4T-F2 / REQ-P29: the same when the key with a backslash is in a field the parser would drop (a ping with a stray field)', async () => {
        const storage = new MemoryStorage();
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        await a.p.message(hello('A'));
        await a.p.message(`{"type":"ping","t":1,"stray":${K1}}`);
        expect(a.of('error')).toEqual(refusedK1);
        expect(await k2Commit(hub, storage)).toEqual({ stored: [['a', '\n']], answers: ['ack'] });
    });

    it('R4T-F2 / REQ-P29: the same when the key with a backslash is in the custom data of a cell of a submit', async () => {
        const storage = new MemoryStorage();
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        await a.p.message(hello('A'));
        await a.p.message(`{"type":"submit","seq":1,"base":0,"ops":[{"t":"cells.set","sheet":"s1","cells":{"1":{"0":{"x":${K1}}}}}]}`);
        expect(a.of('error')).toEqual(refusedK1);
        expect(await k2Commit(hub, storage)).toEqual({ stored: [['a', '\n']], answers: ['ack'] });
    });
});

