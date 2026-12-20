/**
 * Who may speak for a client (spec 05 REQ-P22; review finding R2P-2). Client ids are public: they are in every
 * `op` and in presence. What a connection proves is a key, and the id follows from the key by a one-way function.
 * These tests run with the real derivation; most other tests replace it by the identity to keep ids readable.
 */
import type { ClientMessage, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity } from '../src/index';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { identityOf } from '../src/identity';
import { clientIdOf, MemoryStorage, Room } from '../src/index';

type Conn = Connection & { sent: ServerMessage[]; closed: boolean; last: <T extends ServerMessage['type']>(t: T) => Extract<ServerMessage, { type: T }> | undefined };
function conn(): Conn {
    const c: Conn = {
        sent: [],
        closed: false,
        send: (m) => void c.sent.push(JSON.parse(JSON.stringify(m)) as ServerMessage),
        close: () => void (c.closed = true),
        last: (t) => c.sent.filter((m) => m.type === t).at(-1) as never,
    };
    return c;
}
const hello = (key: string): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
const ALICE: Identity = { user: 'alice', role: 'writer' };
const MALLORY: Identity = { user: 'mallory', role: 'writer' };
const READER: Identity = { user: 'eve', role: 'reader' };

describe('clientIdOf (REQ-P22)', () => {
    it('is the first 22 characters of the base64url SHA-256 of the key', () => {
        expect(clientIdOf('k')).toBe(createHash('sha256').update('k').digest('base64url').slice(0, 22));
        expect(clientIdOf('k')).toHaveLength(22);
        expect(clientIdOf('k')).toBe(clientIdOf('k'));
        expect(clientIdOf('k')).not.toBe(clientIdOf('K'));
        expect(clientIdOf('k')).not.toContain('k'.repeat(2));
        // an id used as a key leads somewhere else
        expect(clientIdOf(clientIdOf('k'))).not.toBe(clientIdOf('k'));
    });
});

describe('R2P-2 / ASM-3: knowing a client id is not enough to use it', () => {
    async function setup() {
        const storage = new MemoryStorage();
        const room = await Room.create('doc', storage, book(1, 6, 4)); // the default derivation
        const a = conn();
        await room.join(a, hello('alice-secret'), ALICE);
        const idA = a.last('welcome')!.client;
        return { room, a, idA };
    }

    it('the welcome names the derived id, and that id is what the others see', async () => {
        const { room, a, idA } = await setup();
        expect(idA).toBe(clientIdOf('alice-secret'));
        const b = conn();
        await room.join(b, hello('bob-secret'), ALICE);
        expect(b.last('welcome')!.peers).toEqual([{ client: idA, user: 'alice', state: null }]);
        await room.receive(a, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v(1) })] });
        expect(b.last('op')).toMatchObject({ client: idA, seq: 1 });
        expect(room.entries()[0]!.client).toBe(idA);
    });

    it('a member who presents the id of another gets an id of its own: it neither replaces the connection nor continues the numbering', async () => {
        const { room, a, idA } = await setup();
        await room.receive(a, { type: 'submit', seq: 7, base: 0, ops: [setCell(0, 0, { c: v('alice 1') })] });
        const m = conn();
        await room.join(m, hello(idA), MALLORY);
        const w = m.last('welcome')!;
        expect(w.client).not.toBe(idA);
        expect(w.seq).toBe(0); // not Alice's 7
        expect(a.closed).toBe(false); // Alice was not knocked off
        // Mallory "answers" Alice's next seq; it is a changeset of Mallory's id and does not use up Alice's seq
        await room.receive(m, { type: 'submit', seq: 8, base: 1, ops: [setCell(1, 0, { c: v('forged') })] });
        expect(room.entries()[1]).toMatchObject({ client: w.client, user: 'mallory', seq: 8 });
        await room.receive(a, { type: 'submit', seq: 8, base: 1, ops: [setCell(2, 0, { c: v('alice 2') })] });
        expect(a.last('ack')).toMatchObject({ seq: 8, rev: 3 });
        expect(room.entries().map((e) => `${e.client === idA ? 'alice' : 'other'}:${e.seq}`)).toEqual(['alice:7', 'other:8', 'alice:8']);
    });

    it('a reader cannot knock a writer off by presenting its id', async () => {
        const { room, a, idA } = await setup();
        for (let i = 0; i < 5; i++) {
            const r = conn();
            await room.join(r, { ...hello(idA), conn: i + 1 }, READER); // each a newer connection than the one before (REQ-P24)
            expect(r.last('welcome')!.client).not.toBe(idA);
        }
        expect(a.closed).toBe(false);
        await room.receive(a, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('still here') })] });
        expect(a.last('ack')).toMatchObject({ seq: 1, rev: 1 });
    });

    it('the holder of the key is recognised again: a second connection with the same key and a larger number replaces the first (REQ-P24)', async () => {
        const { room, a, idA } = await setup();
        await room.receive(a, { type: 'submit', seq: 3, base: 0, ops: [setCell(0, 0, { c: v(1) })] });
        const again = conn();
        await room.join(again, { ...hello('alice-secret'), conn: 1 }, ALICE);
        expect(again.last('welcome')).toMatchObject({ client: idA, seq: 3 });
        expect(a.closed).toBe(true);
        // the connection that was replaced is told why (R2P-3): a session still using it knows its key is shared
        expect(a.sent.at(-1)).toEqual({ type: 'error', code: 'REPLACED', msg: expect.any(String), fatal: false });
        expect(again.sent.some((m) => m.type === 'error')).toBe(false);
    });
});

/**
 * Round 16 (survivors S201, H182 of `scripts/mutants.ts`; 05 REQ-P60, REQ-P57): what `authenticate` returned is refused
 * for its `user` or its `role`, and the refused `role` is a thenable that is no promise and hands its callbacks to a
 * rejected promise inside it (a lazy query object of an ORM, a `PromiseLike` wrapper). `memberOf`'s `handled` reaches
 * only promises; `whenRejected` follows a thenable by the rule (its `then` called once), which hands that promise a
 * handler. Without it nobody does, and the rejection ends the process (Node's default) or fails the run (vitest).
 */
describe('S201, H182 (round 16) / 05 REQ-P60: a refused role that is a thenable over a rejected promise is followed, so that promise is handled', () => {
    const cases: [string, (role: unknown) => unknown][] = [
        ['the user is no string (S201: the role refused with it)', (role) => ({ user: 5, role })],
        ['the role itself is refused (H182)', (role) => ({ user: 'u', role })],
    ];
    for (const [name, make] of cases) {
        it(name, async () => {
            const unhandled: unknown[] = [];
            const on = (e: unknown) => void unhandled.push(e);
            process.on('unhandledRejection', on);
            let called = 0;
            try {
                const inner = Promise.reject(new Error('the role could not be read'));
                const lazy = {
                    then(ok: (v: unknown) => unknown, no: (e: unknown) => unknown) {
                        called++;
                        return inner.then(ok, no);
                    },
                };
                expect('fault' in identityOf(make(lazy))).toBe(true);
                for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
            } finally {
                process.off('unhandledRejection', on);
            }
            expect([called, unhandled]).toEqual([1, []]);
        });
    }
});
