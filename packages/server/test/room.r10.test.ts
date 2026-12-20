/**
 * Round 10 of the protocol review, the room (record docs/reviews/2026-12-09-r10-triage-protocol.md):
 *
 * - R10P-B4 (06 REQ-S124, 05 REQ-P50): a rejection reason whose `reload` cannot be read (a getter that throws, a revoked
 *   Proxy) is a refusal without the mark. It threw inside the handler: an append's failure was not told to the ledger
 *   and stopped the room with INTERNAL; a snapshot's stopped the room, which REQ-S10 says it must not.
 * - R10P-B5 (06 REQ-S124, REQ-S10, REQ-S104, 05 REQ-P51): a storage method that throws instead of returning a rejected
 *   promise fails as the rejection does: `saveSnapshot` stops nothing, `append` is a failure the ledger hears of, `load`
 *   and `create` fail the open.
 * - R10P-B7: reviewer B's killers of its R02, R07, R08, R11 in our words: the room names a value that is no Error in its
 *   messages (`reasonOf`, 05 REQ-P46), and tells the ledger whether a failed append carried the mark (REQ-S57). R11 is the
 *   mutant the project had as S76, retired (its description became the rule, REQ-S103), now S150.
 */
import type { Entry } from '@univer-collab/protocol';
import type { AppendGuard, RoomEvent, Storage, StoredSnapshot } from '../src/index';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

const hello = (key = 'k') => ({ type: 'hello' as const, v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: 1 });
const WRITER = { user: 'u', role: 'writer' as const };

function revoked(): object {
    const r = Proxy.revocable({}, {});
    r.revoke();
    return r.proxy;
}
const unreadableReload = (what: unknown) =>
    Object.defineProperty(new Error('refused'), 'reload', {
        get() {
            throw what;
        },
    });

/** a MemoryStorage whose methods can be replaced one at a time */
function storageWith(over: Partial<Record<keyof Storage, (...a: never[]) => unknown>>): Storage {
    const inner = new MemoryStorage();
    return {
        load: (u: string) => (over.load ? over.load() : inner.load(u)),
        create: (u: string, s: StoredSnapshot) => (over.create ? over.create() : inner.create(u, s)),
        append: (u: string, e: Entry) => (over.append ? over.append() : inner.append(u, e)),
        saveSnapshot: (u: string, s: StoredSnapshot) => (over.saveSnapshot ? over.saveSnapshot() : inner.saveSnapshot(u, s)),
    } as Storage;
}

/** a room of one writer, its first submit stored or not as the storage says; what the guard and the events heard */
async function oneSubmit(storage: Storage, limits: Record<string, number> = {}) {
    const events: RoomEvent[] = [];
    const calls: string[] = [];
    const guard: AppendGuard = {
        verdict: () => 'go',
        failed: (client, seq, reload) => void calls.push(`failed ${client} ${seq} ${reload}`),
        stored: (client, seq) => void calls.push(`stored ${client} ${seq}`),
        snapshot: (outcome) => void calls.push(`snapshot ${outcome}`),
    };
    const room = await Room.create('doc', storage, book(1, 8, 4), { clientId: (k: string) => k, appendGuard: guard, limits, onEvent: (e) => events.push(e) });
    const sent: { type: string; code?: string }[] = [];
    const conn = { send: (m: { type: string; code?: string }) => void sent.push(m), close: () => {} };
    await room.join(conn as never, hello(), WRITER);
    await room.receive(conn as never, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('a') })] });
    await room.idle();
    const failed = events.filter((e) => e.type === 'failed').map((e) => (e as { msg: string }).msg);
    const errors = events.filter((e) => e.type === 'error').map((e) => (e as { msg: string }).msg);
    return { room, events, calls, sent, failed, errors };
}

describe('R10P-B4 / REQ-S124: a refusal whose `reload` cannot be read is a refusal without the mark', () => {
    for (const [name, reason] of [
        ['a getter of `reload` that throws undefined', () => unreadableReload(undefined)],
        ['a revoked Proxy', revoked],
    ] as const) {
        it(`append refused with ${name}: the ledger hears of a failure without the mark, the room stops with UNAVAILABLE`, async () => {
            const r = await oneSubmit(storageWith({ append: () => Promise.reject(reason()) }));
            expect(r.calls).toEqual(['failed k 1 false']);
            expect(r.failed.length).toBe(1);
            expect(r.failed[0]).toMatch(/^append failed: /);
            expect(r.room.dead).toBe(true);
            await r.room.close();
        });

        it(`snapshot refused with ${name}: the room goes on (REQ-S10), the refusal is told`, async () => {
            const r = await oneSubmit(storageWith({ saveSnapshot: () => Promise.reject(reason()) }), { SNAPSHOT_EVERY: 1 });
            expect(r.calls).toEqual(['stored k 1', 'snapshot refused']);
            expect(r.sent.map((m) => m.type)).toContain('ack');
            expect(r.failed).toEqual([]);
            expect(r.errors.length).toBe(1);
            expect(r.room.dead).toBe(false);
            await r.room.close();
        });
    }
});

describe('R10P-B5 / REQ-S124: a storage method that throws instead of rejecting fails as the rejection does', () => {
    it('saveSnapshot throws a string: the changeset is acknowledged, the room goes on, the refusal is told in its words', async () => {
        const r = await oneSubmit(
            storageWith({
                saveSnapshot: () => {
                    throw 'disk full'; // eslint-disable-line no-throw-literal
                },
            }),
            { SNAPSHOT_EVERY: 1 }
        );
        expect(r.sent.map((m) => m.type)).toContain('ack');
        expect(r.failed, 'REQ-S10: a snapshot that cannot be stored stops nothing').toEqual([]);
        expect(r.errors).toEqual(['snapshot failed: disk full']);
        expect(r.calls).toEqual(['stored k 1', 'snapshot refused']);
        expect(r.room.dead).toBe(false);
        await r.room.close();
    });

    it('saveSnapshot throws an object with the mark: the room stops as for the rejection (REQ-S57)', async () => {
        const r = await oneSubmit(
            storageWith({
                saveSnapshot: () => {
                    throw Object.assign(new Error('load me again'), { reload: true });
                },
            }),
            { SNAPSHOT_EVERY: 1 }
        );
        expect(r.calls).toEqual(['stored k 1', 'snapshot reload']);
        expect(r.failed).toEqual(['snapshot failed: load me again']);
        await r.room.close();
    });

    it('append throws undefined: a failure of the append (the ledger hears of it), not an unexpected error', async () => {
        const r = await oneSubmit(
            storageWith({
                append: () => {
                    throw undefined; // eslint-disable-line no-throw-literal
                },
            })
        );
        expect(r.calls).toEqual(['failed k 1 false']);
        expect(r.failed).toEqual(['append failed: undefined']);
        expect(r.sent.some((m) => m.type === 'error' && m.code === 'UNAVAILABLE')).toBe(true);
        await r.room.close();
    });

    it('load and create that throw: the open fails with what they threw', async () => {
        const thrown = { why: 'no disk' };
        await expect(Room.open('doc', storageWith({ load: () => { throw thrown; } }))).rejects.toBe(thrown);
        await expect(Room.create('doc', storageWith({ create: () => { throw thrown; } }), book(1, 8, 4))).rejects.toBe(thrown);
    });
});

describe('R10P-B7: reviewer B\'s R02, R07, R08, R11', () => {
    it('R02 (REQ-S32, 05 REQ-P46): a send that throws a string stops the room in the words of the string', async () => {
        const events: RoomEvent[] = [];
        const room = await Room.create('doc', new MemoryStorage(), book(1, 8, 4), { clientId: (k: string) => k, onEvent: (e) => events.push(e) });
        const conn = {
            send: (m: { type: string }) => {
                if (m.type === 'ack') throw 'socket closed'; // eslint-disable-line no-throw-literal
            },
            close: () => {},
        };
        await room.join(conn as never, hello(), WRITER);
        await room.receive(conn as never, { type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('a') })] });
        await room.idle();
        expect(events.filter((e) => e.type === 'failed').map((e) => (e as { msg: string }).msg)).toEqual(['unexpected error: socket closed']);
        await room.close();
    });

    it('R07 (REQ-S57, 05 REQ-P46): a snapshot refused with the mark and a reason that is no Error: the stop says what the reason says', async () => {
        const r = await oneSubmit(storageWith({ saveSnapshot: () => Promise.reject({ reload: true, toString: () => 'disk gone' }) }), { SNAPSHOT_EVERY: 1 });
        expect(r.failed).toEqual(['snapshot failed: disk gone']);
        await r.room.close();
    });

    it('R08 (REQ-S74): a clientId that returns a promise rejected with a string: the operator is told the string', async () => {
        const events: RoomEvent[] = [];
        const room = await Room.create('doc', new MemoryStorage(), book(1, 8, 4), { clientId: (() => Promise.reject('nope')) as never, onEvent: (e) => events.push(e) });
        await room.join({ send: () => {}, close: () => {} } as never, hello(), WRITER);
        await room.idle();
        await new Promise((r) => setTimeout(r, 5));
        expect(events.filter((e) => e.type === 'error').map((e) => (e as { msg: string }).msg)).toContain('clientId returned a promise that was rejected: nope');
        await room.close();
    });

    for (const marked of [true, false]) {
        it(`R11 / S150 (REQ-S57, REQ-S71): an append refused ${marked ? 'with' : 'without'} the mark tells the ledger so`, async () => {
            const r = await oneSubmit(storageWith({ append: () => Promise.reject(Object.assign(new Error('refused'), marked ? { reload: true } : {})) }));
            expect(r.calls).toEqual([`failed k 1 ${marked}`]);
            await r.room.close();
        });
    }

    it('REQ-S57 (H67, H68 on the text of REQ-S124): an inherited `reload`, and a `reload` that is only truthy, are no mark', async () => {
        const reasons = [() => Object.assign(Object.create({ reload: true }) as object, { message: 'x' }), () => Object.assign(new Error('x'), { reload: 1 })];
        for (const reason of reasons) {
            const r = await oneSubmit(storageWith({ append: () => Promise.reject(reason()) }));
            expect(r.calls).toEqual(['failed k 1 false']);
            await r.room.close();
        }
    });
});

describe('05 REQ-P52 (R10P-A5 = R10P-B3): Room.create whatever Math.random does', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const sources: [string, () => unknown][] = [
        ['throws', () => {
            throw new Error('lockdown');
        }],
        ['gives a Symbol', () => Symbol('r')],
    ];
    for (const [name, random] of sources) {
        it(`a Math.random that ${name}: the document is created and opens (its genesis from the time and the content)`, async () => {
            vi.spyOn(Math, 'random').mockImplementation(random as () => number);
            const storage = new MemoryStorage();
            const room = await Room.create('doc', storage, book(1, 8, 4));
            expect((room as unknown as { rev: number }).rev).toBe(0);
            vi.restoreAllMocks();
            expect(await Room.open('doc', storage)).not.toBe(null);
        });
    }
});
