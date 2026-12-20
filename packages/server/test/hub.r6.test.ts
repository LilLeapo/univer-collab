/**
 * Round 6 of the protocol review, the server's side (spec 06): what a deployment's functions return is checked where
 * it enters (REQ-S74), a presence state no welcome could carry is refused (05 REQ-P30), a hello that can never be
 * accepted is refused with a code that stops the session (05 REQ-P31), the room's families are checked (REQ-S76),
 * and a limit given as `undefined` is the default (REQ-S55). Every frame the hub sends here passes the client's
 * parser (REQ-P30).
 */
import type { RoomEvent } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyBook, OT_VERSION } from '@univer-collab/ot';
import { LIMITS, parseServerMessage, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { FakeClock, Net } from '../../testkit/src/net';
import { Hub, MemoryStorage, Room } from '../src/index';

const notParsed: { error: string; frame: string }[] = [];
afterEach(() => {
    expect(notParsed.splice(0), 'frames of the server the client parser refuses (REQ-P30)').toEqual([]);
});

type Frame = { type: string; [k: string]: unknown };
function peer(hub: Hub) {
    const out: Frame[] = [];
    const state = { closed: false };
    const p = hub.accept({
        send: (raw) => {
            const parsed = parseServerMessage(raw);
            if (!parsed.ok) notParsed.push({ error: parsed.error, frame: raw.slice(0, 200) });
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
        last: () => out.at(-1),
    };
}
const hello = (key: string, extra: object = {}) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, ...extra });
const ID = { clientId: (k: string) => k };

/** An object nested `depth` levels (the object itself is level 1). */
function nest(depth: number): object {
    let x: object = {};
    for (let i = 1; i < depth; i++) x = { a: x };
    return x;
}

describe('REQ-P30 / R6P-A1: a presence state no welcome could carry is refused where it arrives', () => {
    for (const depth of [LIMITS.MAX_FRAME_DEPTH - 2, LIMITS.MAX_FRAME_DEPTH - 1]) {
        it(`REQ-P30: a reader's presence state of ${depth} levels is refused (PROTOCOL, not fatal: the sender's defect), is never kept, and a writer that joins afterwards is welcomed and commits`, async () => {
            const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, authenticate: (t) => ({ user: t ?? 'u', role: t === 'reader' ? 'reader' : 'writer' }) });
            const r = peer(hub);
            await r.p.message(hello('R', { token: 'reader' }));
            expect(r.out[0]!.type).toBe('welcome');
            await r.p.message(JSON.stringify({ type: 'presence', state: nest(depth) }));
            expect(r.last()).toEqual({ type: 'error', code: 'PROTOCOL', msg: 'presence: too deep', fatal: false });
            expect(r.closed).toBe(true);
            const w = peer(hub);
            await w.p.message(hello('W'));
            expect(w.out[0]).toMatchObject({ type: 'welcome', role: 'writer' });
            await w.p.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('w') })] }));
            expect(w.last()).toMatchObject({ type: 'ack', seq: 1, rev: 1 });
        });
    }

    it('REQ-P30: a state exactly MAX_FRAME_DEPTH − 3 levels deep is kept and reaches a later member in its welcome, which its parser reads', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
        const a = peer(hub);
        await a.p.message(hello('A'));
        await a.p.message(JSON.stringify({ type: 'presence', state: nest(LIMITS.MAX_FRAME_DEPTH - 3) }));
        expect(a.closed).toBe(false);
        const b = peer(hub);
        await b.p.message(hello('B'));
        const welcome = b.out[0]!;
        expect(welcome.type).toBe('welcome');
        expect((welcome.peers as { client: string }[]).map((p) => p.client)).toEqual(['A']);
    });

    it('REQ-P30 / REQ-C44: end to end, sessions on the network: a reader\'s session refuses the state itself, and a writer that joins later goes live', async () => {
        const clock = new FakeClock();
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID, authenticate: (t) => ({ user: t ?? 'u', role: t === 'reader' ? 'reader' : 'writer' }), now: () => clock.t });
        const net = new Net(hub);
        const mk = (name: string, token?: string) => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector(name), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => name, firstSeq: () => 0, ...(token ? { token } : {}) });
        const reader = mk('R', 'reader');
        reader.start();
        await net.settle();
        expect(() => reader.setPresence(nest(LIMITS.MAX_FRAME_DEPTH - 2) as never)).toThrow(/nested too deeply/);
        const writer = mk('W');
        writer.start();
        await net.settle();
        expect(writer.phase).toBe('live');
        expect(net.refused).toEqual([]);
    });
});

describe('REQ-P31 / R6P-B5: a hello that can never be accepted is refused with a code that stops the session', () => {
    const hub = () => new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: ID });
    const cases: [string, object, string, string][] = [
        ['a token over 8192 characters', { token: 't'.repeat(8193) }, 'AUTH', 'hello: bad token'],
        ['a token that is no string', { token: 7 }, 'AUTH', 'hello: bad token'],
        ['a family name over 128 characters', { families: ['f'.repeat(129)] }, 'VERSION', 'hello: bad families'],
        ['65 families', { families: Array.from({ length: 65 }, (_, i) => `f${i}`) }, 'VERSION', 'hello: bad families'],
        ['a unit over 128 characters', { unit: 'u'.repeat(129) }, 'VERSION', 'hello: bad unit or key'],
        ['a version that is no count', { v: 'five' }, 'VERSION', 'hello: bad version'],
        ['a connection number that is no count', { conn: -1 }, 'VERSION', 'hello: bad conn'],
        ['a have whose hash is too long', { have: { rev: 0, h: 'h'.repeat(65) } }, 'VERSION', 'hello: bad have'],
    ];
    for (const [name, fields, code, msg] of cases) {
        it(`REQ-P31: ${name}: error ${code}, fatal, and the connection is closed`, async () => {
            const c = peer(hub());
            await c.p.message(hello('k', fields));
            expect(c.out).toEqual([{ type: 'error', code, msg, fatal: true }]);
            expect(c.closed).toBe(true);
        });
    }

    it('REQ-P31 / LIM-59: a key the server cannot read, and what is wrong with the frame itself, stay PROTOCOL, not fatal', async () => {
        for (const raw of [hello(''), hello('k'.repeat(129)), 'not json', JSON.stringify({ type: 'hullo' })]) {
            const c = peer(hub());
            await c.p.message(raw);
            expect(c.out, raw.slice(0, 40)).toHaveLength(1);
            expect(c.out[0], raw.slice(0, 40)).toMatchObject({ type: 'error', code: 'PROTOCOL', fatal: false });
        }
    });
});

describe('REQ-S74 / R6P-B6: what authenticate and clientId return is checked before it reaches a frame', () => {
    async function joinWith(o: { authenticate?: (t?: string) => unknown; clientId?: (k: string) => unknown }) {
        const reports: { unit: string | undefined; msg: string }[] = [];
        const events: RoomEvent[] = [];
        const hub = new Hub({ anonymousWriters: true,
            storage: new MemoryStorage(), create: () => book(1, 8, 4),
            authenticate: o.authenticate as never, room: { clientId: (o.clientId ?? ((k: string) => k)) as never, onEvent: (e) => void events.push(e) },
            onError: (unit, msg) => void reports.push({ unit, msg }),
        });
        const c = peer(hub);
        await c.p.message(hello('k'));
        return { c, reports, hub, events };
    }

    const identities: [string, unknown, string][] = [
        ['a role that is neither writer nor reader', { user: 'u', role: 'editor' }, 'role is "editor"'],
        ['a user that is a number', { user: 7, role: 'writer' }, 'user is 7'],
        ['no user', { role: 'writer' }, 'user is undefined'],
        ['a string', 'yes', 'it is "yes"'],
        ['true', true, 'it is true'],
    ];
    for (const [name, identity, why] of identities) {
        it(`REQ-S74: authenticate returns ${name}: the hello is refused (INTERNAL, not fatal, in fixed words), the operator is told why, nothing of it is sent`, async () => {
            const { c, reports, hub } = await joinWith({ authenticate: () => identity });
            expect(c.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'authentication is unavailable', fatal: false }]);
            expect(c.closed).toBe(true);
            expect(reports).toEqual([{ unit: 'doc', msg: `authentication returned an identity no session could read: ${why}` }]);
            // nothing was loaded or created for it
            expect(await hub.peek('doc')).toBeNull();
        });
    }

    it('REQ-S74: the identity is taken as it was when it was checked: an object that changes afterwards changes nothing that is sent', async () => {
        const identity = { user: 'u', role: 'writer' as string };
        const { c } = await joinWith({ authenticate: () => identity });
        identity.role = 'editor';
        identity.user = 7 as never;
        await c.p.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] }));
        expect(c.out.map((m) => m.type)).toEqual(['welcome', 'ack']);
        expect(c.out[0]).toMatchObject({ role: 'writer', user: 'u' });
    });

    const ids: [string, (k: string) => unknown, string][] = [
        ['129 characters', () => 'x'.repeat(129), 'a string of 129 characters'],
        ['empty', () => '', '""'],
        ['a number', () => 7, '7'],
        ['"__proto__" (no key of a snapshot may be that)', () => '__proto__', '"__proto__"'],
    ];
    for (const [name, clientId, shown] of ids) {
        it(`REQ-S74 / LIM-51: clientId returns ${name}: the hello is refused (INTERNAL, not fatal), the operator is told why, nothing of it is sent`, async () => {
            const { c, reports } = await joinWith({ clientId });
            expect(c.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'the client id is unavailable', fatal: false }]);
            expect(reports).toEqual([{ unit: 'doc', msg: `clientId returned what is no client id: ${shown}` }]);
        });
    }

    it('REQ-S74: a clientId that throws is reported the same way', async () => {
        const { c, reports } = await joinWith({
            clientId: () => {
                throw new Error('no derivation here');
            },
        });
        expect(c.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'the client id is unavailable', fatal: false }]);
        expect(reports).toEqual([{ unit: 'doc', msg: 'clientId failed: no derivation here' }]);
    });

    it('REQ-S74: a room joined without a hub checks the identity and the id it derives the same way, and takes the identity as it was checked: INTERNAL, not fatal, an error event with the reason, nothing else sent', async () => {
        const events: RoomEvent[] = [];
        const room = await Room.create('doc', new MemoryStorage(), book(1, 8, 4), { clientId: (k) => (k === 'long' ? 'x'.repeat(129) : k), onEvent: (e) => void events.push(e) });
        const join = async (key: string, identity: unknown) => {
            const out: Frame[] = [];
            const state = { closed: false };
            const c = { send: (m: unknown) => void out.push(JSON.parse(JSON.stringify(m)) as Frame), close: () => void (state.closed = true) };
            await room.join(c, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key }, identity as never);
            for (const m of out) expect(parseServerMessage(JSON.stringify(m)).ok, JSON.stringify(m).slice(0, 80)).toBe(true);
            return { c, out, state };
        };
        const a = await join('a', { user: 'u', role: 'editor' });
        expect(a.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'authentication is unavailable', fatal: false }]);
        expect(a.state.closed).toBe(true);
        const b = await join('long', { user: 'u', role: 'writer' });
        expect(b.out).toEqual([{ type: 'error', code: 'INTERNAL', msg: 'the client id is unavailable', fatal: false }]);
        expect(events.filter((e) => e.type === 'error').map((e) => (e as { msg: string }).msg)).toEqual([
            'the identity of a join is one no session could read: role is "editor"',
            'clientId returned what is no client id: a string of 129 characters',
        ]);
        // one that passes is welcomed, as it was when it was checked
        const identity = { user: 'u', role: 'writer' as string };
        const c = await join('c', identity);
        identity.role = 'reader';
        await room.receive(c.c, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] });
        expect(c.out.map((m) => m.type)).toEqual(['welcome', 'ack']);
    });

    it('REQ-S74 / R6P-B6: end to end: a session never retries silently against an identity it cannot read, the operator hears of every refusal, and no frame its parser refuses reaches it', async () => {
        const clock = new FakeClock();
        const reports: string[] = [];
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 4), authenticate: () => ({ user: 'u', role: 'editor' }) as never, now: () => clock.t, onError: (_u, m) => void reports.push(m) });
        const net = new Net(hub);
        const errors: string[] = [];
        const session = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('a'), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => 'a', firstSeq: () => 0 });
        session.on('error', (e) => void errors.push(`${e.code}: ${e.msg}`));
        session.start();
        for (let i = 0; i < 10; i++) {
            await net.settle();
            clock.advance(31_000);
        }
        expect(net.refused).toEqual([]);
        expect(new Set(errors)).toEqual(new Set(['INTERNAL: authentication is unavailable']));
        expect(reports.length).toBe(errors.length);
    });
});

describe('REQ-S76: the families a room replicates are names a welcome can carry', () => {
    it('REQ-S76: the hub refuses room.families that are no ids, or more than MAX_FAMILIES, when it is constructed; Room.create and Room.open do as well', async () => {
        const storage = new MemoryStorage();
        for (const families of [[''], ['f'.repeat(LIMITS.MAX_ID_LENGTH + 1)], [7], Array.from({ length: LIMITS.MAX_FAMILIES + 1 }, (_, i) => `f${i}`), 'cf']) {
            expect(() => new Hub({ anonymousWriters: true, storage, room: { families: families as never } }), JSON.stringify(families).slice(0, 40)).toThrow(/^Hub: room\.families must be /);
            await expect(Room.create('doc', new MemoryStorage(), book(1, 8, 4), { families: families as never }), JSON.stringify(families).slice(0, 40)).rejects.toThrow(/^RoomOptions\.families must be /);
        }
        expect(() => new Hub({ anonymousWriters: true, storage, room: { families: ['cf', 'f'.repeat(LIMITS.MAX_ID_LENGTH)] } })).not.toThrow();
    });
});

describe('REQ-S55 / R7SB-3: a limit of room.limits given as undefined is the default', () => {
    async function run(limits: Record<string, number | undefined>, commits: number, opsPerCommit = 1) {
        const storage = new MemoryStorage();
        const events: RoomEvent[] = [];
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 4, 2), room: { limits: limits as never, onEvent: (e) => void events.push(e), clientId: (k) => k } });
        const c = peer(hub);
        await c.p.message(hello('a'));
        let base = 0;
        let answer: Frame | undefined;
        for (let i = 1; i <= commits; i++) {
            const ops = Array.from({ length: opsPerCommit }, (_, k) => setCell(k % 4, 0, { c: v(`${i}`) }));
            await c.p.message(JSON.stringify({ type: 'submit', seq: i, base, ops }));
            // the answer to this submit (a check may follow it)
            answer = c.out.find((m) => (m.type === 'ack' || m.type === 'reject') && m.seq === i);
            if (answer?.type !== 'ack') break;
            base = answer.rev as number;
        }
        await hub.idle();
        const stored = await storage.load('doc');
        return { last: answer, failed: events.filter((e) => e.type === 'failed' || e.type === 'error'), snapshotRev: stored?.snapshot.rev };
    }

    it('R7SB-3a: MAX_OPS_PER_CHANGESET undefined: a changeset of more operations than the default is refused (TOO_LARGE)', async () => {
        const r = await run({ MAX_OPS_PER_CHANGESET: undefined }, 1, LIMITS.MAX_OPS_PER_CHANGESET + 1);
        expect(r.last).toMatchObject({ type: 'reject', code: 'TOO_LARGE' });
    });

    it('R7SB-3b: SNAPSHOT_EVERY undefined: a snapshot is stored after SNAPSHOT_EVERY commits', async () => {
        const r = await run({ SNAPSHOT_EVERY: undefined }, LIMITS.SNAPSHOT_EVERY + 5);
        expect(r.snapshotRev).toBe(LIMITS.SNAPSHOT_EVERY);
    });

    it('R7SB-3c: MAX_BEHIND undefined: the first snapshot does not stop the room', async () => {
        const r = await run({ SNAPSHOT_EVERY: 3, MAX_BEHIND: undefined }, 4);
        expect(r.failed).toEqual([]);
        expect(r.last).toMatchObject({ type: 'ack', rev: 4 });
    });

    it('REQ-S55: the limits of the hub\'s memory of failed appends (REQ-S44) given as undefined are the defaults too: the answers to a changeset whose append keeps failing are the same as with nothing given', async () => {
        /**
         * a storage whose appends all fail; the same changeset sent again on a new connection, 8 times, 30 ms apart:
         * the answers, and how many appends were tried (the waits between them are what the limits decide)
         */
        async function answers(limits: Record<string, number | undefined>): Promise<string[]> {
            const inner = new MemoryStorage();
            let t = 0;
            let tried = 0;
            const storage = {
                load: (u: string) => inner.load(u), create: (u: string, s: never) => inner.create(u, s), saveSnapshot: (u: string, s: never) => inner.saveSnapshot(u, s),
                append: async () => {
                    tried++;
                    throw new Error('down');
                },
            };
            const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 4, 2), room: { limits: limits as never, ...ID }, now: () => t });
            const out: string[] = [];
            for (let i = 0; i < 8; i++) {
                const c = peer(hub);
                await c.p.message(hello('a', { conn: i + 1 }));
                await c.p.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] }));
                await hub.idle();
                out.push(`${c.out.filter((m) => m.type !== 'welcome').map((m) => `${m.type}:${String(m.code)}`).join(',') || 'nothing'} (${tried} tried)`);
                t += 30;
            }
            return out;
        }
        const plain = await answers({});
        expect(await answers({ MAX_APPEND_FAILURES: undefined, APPEND_RETRY_MS: undefined, APPEND_RETRY_MAX_MS: undefined })).toEqual(plain);
        // and the scenario depends on those limits: other values answer otherwise
        expect(await answers({ MAX_APPEND_FAILURES: 1000, APPEND_RETRY_MS: 0, APPEND_RETRY_MAX_MS: 0 })).not.toEqual(plain);
    });

    it('REQ-S55: the same for a room made without a hub (Room.create, Room.open)', async () => {
        const storage = new MemoryStorage();
        const room = await Room.create('doc', storage, book(1, 4, 2), { limits: { MAX_OPS_PER_CHANGESET: undefined } as never, clientId: (k) => k });
        const sent: Frame[] = [];
        const conn = { send: (m: unknown) => void sent.push(m as Frame), close: () => {} };
        await room.join(conn, { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'a' }, { user: 'u', role: 'writer' });
        await room.receive(conn, { type: 'submit', seq: 1, base: 0, ops: Array.from({ length: LIMITS.MAX_OPS_PER_CHANGESET + 1 }, () => setCell(0, 0, { c: v(1) })) });
        expect(sent.at(-1)).toMatchObject({ type: 'reject', code: 'TOO_LARGE' });
    });
});
