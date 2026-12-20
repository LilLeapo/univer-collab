/**
 * 06 REQ-S75 (R5T-B3, R6P-B7 B-R3): `Room.create` runs the checks of `Room.open` before it stores anything, so that a
 * document is never stored that no room would open. From a `Book` those checks are not reached today: `normalizeBook`
 * keeps no key the model forbids and cuts custom data short (02 LIM-54). Here `normalizeBook` is replaced by one that
 * lets everything through, as a future gap in it would: what reaches the checks is then refused, and nothing is stored.
 * A file of its own, since the replacement holds for the whole file.
 */
import type { Book } from '@univer-collab/ot';
import type { Storage, StoredSnapshot } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { book } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

vi.mock('@univer-collab/ot', async (original) => ({ ...(await original<typeof import('@univer-collab/ot')>()), normalizeBook: (b: Book) => b }));

/** a storage that records what it was asked to create */
function recording(): Storage & { created: StoredSnapshot[] } {
    const inner = new MemoryStorage();
    const created: StoredSnapshot[] = [];
    return {
        created,
        load: (u) => inner.load(u),
        create: async (u, s) => {
            created.push(s);
            await inner.create(u, s);
        },
        append: (u, e) => inner.append(u, e),
        saveSnapshot: (u, s) => inner.saveSnapshot(u, s),
    };
}

/** a book whose cell (0, 0) holds `x` as custom data, set on the model directly (no extraction) */
function withCustom(x: unknown): Book {
    const b = book(1, 8, 4);
    b.sheets.get(b.order[0]!)!.cells.set(0, new Map([[0, { x } as never]]));
    return b;
}

describe('REQ-S75: Room.create refuses, before storing, what Room.open would refuse', () => {
    it('REQ-S75 / REQ-S65: a state nested deeper than a welcome may be: refused with the reason, nothing stored', async () => {
        let x: unknown = 1;
        for (let i = 0; i < 200; i++) x = { a: x };
        const storage = recording();
        await expect(Room.create('doc', storage, withCustom(x), { clientId: (k) => k })).rejects.toThrow(
            /^document doc: the initial state is nested deeper than 127 levels: no session could read a welcome that carries it$/
        );
        expect(storage.created).toEqual([]);
        expect(await storage.load('doc')).toBeNull();
    });

    it('REQ-S75 / REQ-S65: a state that holds a key the model does not allow ("__proto__" as an own member): refused with the reason, nothing stored', async () => {
        const proto = Object.defineProperty({}, '__proto__', { value: 1, enumerable: true, writable: true, configurable: true });
        const storage = recording();
        await expect(Room.create('doc', storage, withCustom({ k: [proto] }), { clientId: (k) => k })).rejects.toThrow(
            `document doc: the initial state is not valid under transform version ${OT_VERSION}: it holds the key "__proto__", which the model does not allow`
        );
        expect(storage.created).toEqual([]);
    });

    it('REQ-S75: a state within the bounds is created, stored once, and opens again', async () => {
        let x: unknown = 1;
        for (let i = 0; i < 100; i++) x = { a: x };
        const storage = recording();
        const room = await Room.create('doc', storage, withCustom(x), { clientId: (k) => k });
        expect(room.head).toBe(0);
        expect(storage.created).toHaveLength(1);
        expect(await Room.open('doc', storage, { clientId: (k) => k })).not.toBeNull();
    });
});
