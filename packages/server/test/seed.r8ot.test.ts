/**
 * R8T-A4 (05 REQ-P45, the OT review's round 8): a room seeds the salt of the index maps before it reads any state.
 * In a server process no Session runs, so the room's seeding is the only one; a room that seeded after reading its
 * state (reviewer A's mutant MA7: in a microtask) kept a state built with the salt 0, whose rows anyone can choose to
 * share a bucket of V8's hash tables (02 REQ-M50; one cell edited cost 35 times what it costs on random rows). The
 * project's tests looked at the salt only after `await Room.create`.
 *
 * Deterministic: a map stores `key ^ salt` (indexed.ts), so the keys of the room's own matrix, read past the map's
 * methods, show which salt the state was built with. Its own file: the salt is per process, and vitest gives each test
 * file its own module state; each test sets it back to 0 first.
 */
import type { Book, Cell } from '@univer-collab/ot';
import { beforeEach, describe, expect, it } from 'vitest';
import { emptyBook, extractSheet, IndexMap, indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { MemoryStorage, Room } from '../src/index';

/** V8's ComputeUnseededHash (src/utils/utils.h), as packages/ot/test/apply.cost.test.ts has it */
function unseeded(key: number): number {
    let h = key >>> 0;
    h = (~h + (h << 15)) >>> 0;
    h = (h ^ (h >>> 12)) >>> 0;
    h = (h + (h << 2)) >>> 0;
    h = (h ^ (h >>> 4)) >>> 0;
    h = Math.imul(h, 2057) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return h & 0x3fffffff;
}
/** reviewer A's rows: the first 1 900 below a million that share bucket 0 of 512 when stored as they are */
const ROWS: number[] = [];
for (let k = 0; ROWS.length < 1900; k++) if ((unseeded(k) & 511) === 0) ROWS.push(k);

/** a book whose sheet has one cell in each of ROWS, built in memory under the salt 0 (as a host's `create` may) */
function rowsBook(): Book {
    const b = emptyBook();
    b.props.name = '';
    const s = extractSheet({ name: 'T', rowCount: 1_000_010, columnCount: 20 });
    for (const r of ROWS) s.cells.set(r, new IndexMap<Cell>([[0, { c: { v: 1, t: 2 } }]]));
    b.sheets.set('s1', s);
    b.order.push('s1');
    return b;
}

/** the keys the room's own matrix holds, as the hash table stores them */
function stored(room: Room): number[] {
    const model = (room as unknown as { model: Book }).model;
    return [...Map.prototype.keys.call(model.sheets.get('s1')!.cells as Map<number, unknown>)] as number[];
}

function expectSalted(keys: number[], salt: number): void {
    expect(salt).not.toBe(0);
    expect(keys.length).toBe(ROWS.length);
    // the rows come back in their order (the snapshot's JSON writes them ascending), each stored mixed with the salt
    expect(keys.filter((k, i) => k === ROWS[i]).length, 'rows stored as they are').toBe(0);
    expect(keys.map((k) => k ^ salt)).toEqual(ROWS);
}

describe('R8T-A4 / REQ-P45: a room seeds the salt before it reads any state', () => {
    beforeEach(() => seedIndexKeys(0));

    it('R8T-A4 / REQ-P45: Room.create in a process nothing has seeded: the state it reads back from the book it is given is built with the salt', async () => {
        expect(indexKeySalt()).toBe(0);
        const room = await Room.create('a', new MemoryStorage(), rowsBook());
        expectSalted(stored(room), indexKeySalt());
    });

    it('R8T-A4 / REQ-P45: Room.open in a process nothing has seeded: the state it reads from storage is built with the salt', async () => {
        const storage = new MemoryStorage();
        await Room.create('b', storage, rowsBook());
        seedIndexKeys(0);
        expect(indexKeySalt()).toBe(0);
        const room = await Room.open('b', storage);
        expect(room).not.toBeNull();
        expectSalted(stored(room!), indexKeySalt());
    });
});
