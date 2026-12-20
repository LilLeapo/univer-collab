/**
 * 02 REQ-M55 to REQ-M57 through the server (the wrap-up's fix of R15A-B6): the room judges the bound on the merges of a
 * sheet where it judges the other limits (06 REQ-S6: `tryApplyOps` with `limitCheck`), so an operation over it is
 * refused with APPLY_FAILED and `too many merged cells` and never reaches the log or a client; replay judges no limit
 * (06 REQ-S3), so a document stored before the bound (transform version 7) with merges beyond it opens as it is and is
 * never grown (REQ-M56); a client of transform version 7, which does not know the bound, is refused at its hello (05
 * REQ-P13). Of two concurrent operations that cross the bound together, the later one is refused (10 LIM-200).
 */
import type { Book, Op, Rect } from '@univer-collab/ot';
import type { ClientMessage, Entry, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity } from '../src/index';
import { describe, expect, it } from 'vitest';
import { bookToJson, extractBook, normalizeBook, OT_VERSION, sheetToRaw } from '@univer-collab/ot';
import { chainHash, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

const OVER = 'too many merged cells';
const weight = (r: Rect): number => (r.r1 - r.r0 + 1) * (r.c1 - r.c0 + 1 + 8);
const rect = (r0: number, r1: number, c0: number, c1: number): Rect => ({ r0, r1, c0, c1 });
const add = (...rects: Rect[]): Op => ({ t: 'merges.add', sheet: 's1', rects });

interface Conn extends Connection {
    sent: ServerMessage[];
    last: <T extends ServerMessage['type']>(type: T) => Extract<ServerMessage, { type: T }> | undefined;
}
function conn(): Conn {
    const c: Conn = {
        sent: [],
        send: (m) => void c.sent.push(JSON.parse(JSON.stringify(m)) as ServerMessage),
        close: () => {},
        last: (type) => c.sent.filter((m) => m.type === type).at(-1) as never,
    };
    return c;
}
const ID = { clientId: (key: string) => key };
const WRITER: Identity = { user: 'u', role: 'writer' };
let number = 0;
const hello = (key: string, ot = OT_VERSION): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot, unit: 'doc', key, conn: ++number });
const submit = (seq: number, base: number, ...ops: Op[]): Extract<ClientMessage, { type: 'submit' }> => ({ type: 'submit', seq, base, ops });
/** sheet s1 of rows x cols holding these merges */
function sheetWith(rows: number, cols: number, merges: Rect[] = []): Book {
    const b = book(1, rows, cols);
    b.sheets.get('s1')!.merges = merges.map((m) => ({ ...m }));
    return b;
}
const mergesOf = (room: Room, id = 's1'): Rect[] => room.state().sheets.get(id)!.merges;

async function open(initial: Book) {
    const room = await Room.create('doc', new MemoryStorage(), initial, ID);
    const join = async (key: string) => {
        const c = conn();
        await room.join(c, hello(key), WRITER);
        return c;
    };
    return { room, join };
}

describe('REQ-M55 through the room: an operation over the bound is refused where the other limits are, and changes nothing', () => {
    it('a merges.add over the bound: APPLY_FAILED, too many merged cells, nothing of its changeset stays; one of weight exactly 2^20 is committed', async () => {
        const { room, join } = await open(sheetWith(1100, 1100));
        const a = await join('a');
        const before = room.digest();
        await room.receive(a, submit(1, 0, setCell(1090, 0, { c: v(1) }), add(rect(0, 1024, 0, 1015))));
        expect(a.last('reject')).toMatchObject({ seq: 1, code: 'APPLY_FAILED' });
        expect(a.last('reject')!.msg).toContain(OVER);
        expect([room.head, room.digest()]).toEqual([0, before]);
        await room.receive(a, submit(2, 0, add(rect(0, 1023, 0, 1015))));
        expect(a.last('ack')).toMatchObject({ seq: 2, rev: 1 });
        expect(mergesOf(room).map(weight)).toEqual([2 ** 20]);
    });

    it('a rows.insert inside a merge that would cross the bound is refused; one below it, and one inside a merge whose growth fits, are committed', async () => {
        // 1 023 x 1 024 and 10 x 10: 1 047 652, 924 below the bound
        const { room, join } = await open(sheetWith(1100, 1100, [rect(0, 1022, 0, 1015), rect(1050, 1059, 0, 1)]));
        const a = await join('a');
        await room.receive(a, submit(1, 0, { t: 'rows.insert', sheet: 's1', at: 5, n: 1 }));
        expect(a.last('reject')).toMatchObject({ seq: 1, code: 'APPLY_FAILED' });
        expect(a.last('reject')!.msg).toContain(OVER);
        expect(room.head).toBe(0);
        await room.receive(a, submit(2, 0, { t: 'rows.insert', sheet: 's1', at: 1040, n: 3 }));
        expect(a.last('ack')).toMatchObject({ seq: 2, rev: 1 });
        // the small merge moved to 1 053..1 062; a row inside it adds 10
        await room.receive(a, submit(3, 1, { t: 'rows.insert', sheet: 's1', at: 1055, n: 1 }));
        expect(a.last('ack')).toMatchObject({ seq: 3, rev: 2 });
        expect(mergesOf(room)).toEqual([rect(0, 1022, 0, 1015), rect(1053, 1063, 0, 1)]);
        expect(mergesOf(room).map(weight).reduce((x, y) => x + y)).toBe(1023 * 1024 + 11 * 10);
    });

    it('a sheet.insert whose raw holds merges over the bound is refused; the copy of a sheet within it is committed', async () => {
        const { room, join } = await open(sheetWith(1100, 1100, [rect(0, 1023, 0, 1015)]));
        const a = await join('a');
        const s1 = room.state().sheets.get('s1')!;
        await room.receive(a, submit(1, 0, { t: 'sheet.insert', sheet: 'copy', index: 1, raw: { ...sheetToRaw(s1, 'copy'), name: 'Copy' } } as Op));
        expect(a.last('ack')).toMatchObject({ seq: 1, rev: 1 });
        const over = { ...sheetToRaw(s1, 'big'), name: 'Big', mergeData: [{ startRow: 0, endRow: 1024, startColumn: 0, endColumn: 1015 }] };
        await room.receive(a, submit(2, 1, { t: 'sheet.insert', sheet: 'big', index: 2, raw: over } as Op));
        expect(a.last('reject')).toMatchObject({ seq: 2, code: 'APPLY_FAILED' });
        expect(a.last('reject')!.msg).toContain(OVER);
        expect(room.state().order).toEqual(['s1', 'copy']);
    });

    it('LIM-200: two writers, each within the bound, together over it: the later one is refused after it is transformed against the earlier, which stays', async () => {
        const { room, join } = await open(sheetWith(3000, 1100, [rect(0, 999, 0, 999)]));
        const a = await join('a');
        const b = await join('b');
        // a grows the merge by 40 rows (1 048 320); b adds a merge of weight 1 000 at the same base
        await room.receive(a, submit(1, 0, { t: 'rows.insert', sheet: 's1', at: 500, n: 40 }));
        expect(a.last('ack')).toMatchObject({ seq: 1, rev: 1 });
        await room.receive(b, submit(1, 0, add(rect(2000, 2099, 0, 1))));
        expect(b.last('reject')).toMatchObject({ seq: 1, code: 'APPLY_FAILED' });
        expect(b.last('reject')!.msg).toContain(OVER);
        expect(room.head).toBe(1);
        expect(mergesOf(room)).toEqual([rect(0, 1039, 0, 999)]);
    });
});

describe('REQ-M56: a document stored before the bound (transform version 7) that holds merges beyond it', () => {
    const G = 'genesis-of-doc';
    function entry(rev: number, prev: string, ops: Op[], client = 'w'): Entry {
        return { rev, client, seq: rev, user: 'u', h: chainHash(prev, client, rev, ops), ops };
    }
    /** its snapshot holds a merge of weight 1 500 x 1 508; its log, entries that crossed the bound under version 7 */
    function stored(): MemoryStorage {
        const data = bookToJson(normalizeBook(extractBook({ sheets: { s1: { name: 'Old', rowCount: 3000, columnCount: 2000, mergeData: [{ startRow: 0, endRow: 1499, startColumn: 0, endColumn: 1499 }] } }, sheetOrder: ['s1'] } as never)));
        const e1 = entry(1, G, [{ t: 'rows.insert', sheet: 's1', at: 5, n: 100 }]);
        const e2 = entry(2, e1.h, [add(rect(2000, 2999, 0, 1999))]);
        const storage = new MemoryStorage();
        storage.restore('doc', { snapshot: JSON.stringify({ rev: 0, h: G, g: G, data, seqs: {}, forgot: 0 }), at: 0, entries: [e1, e2].map((e) => JSON.stringify(e)), last: 2 });
        return storage;
    }

    it('opens as it is: replay applies the entries that crossed the bound (it judges no limit, 06 REQ-S3); a joiner gets that state; edits that do not grow the merges are committed, growth is refused', async () => {
        const room = (await Room.open('doc', stored(), ID))!;
        expect(room.head).toBe(2);
        expect(mergesOf(room)).toEqual([rect(0, 1599, 0, 1499), rect(2000, 2999, 0, 1999)]);
        const c = conn();
        await room.join(c, hello('a'), WRITER);
        const welcome = c.last('welcome') as { rev: number } | undefined;
        expect(welcome?.rev).toBe(2);
        await room.receive(c, submit(1, 2, setCell(1700, 0, { c: v(1) }), { t: 'rows.remove', sheet: 's1', at: 10, n: 5 }));
        expect(c.last('ack')).toMatchObject({ seq: 1, rev: 3 });
        await room.receive(c, submit(2, 3, { t: 'rows.insert', sheet: 's1', at: 7, n: 1 }));
        expect(c.last('reject')).toMatchObject({ seq: 2, code: 'APPLY_FAILED' });
        expect(c.last('reject')!.msg).toContain(OVER);
        await room.receive(c, submit(3, 3, add(rect(1700, 1700, 0, 1))));
        expect(c.last('reject')).toMatchObject({ seq: 3, code: 'APPLY_FAILED' });
        // removing the merges makes room again
        await room.receive(c, submit(4, 3, { t: 'merges.remove', sheet: 's1', rects: [rect(0, 1594, 0, 1499), rect(1995, 2994, 0, 1999)] }, add(rect(1700, 1700, 0, 1))));
        expect(c.last('ack')).toMatchObject({ seq: 4, rev: 4 });
    });
});

describe('05 REQ-P13: this is transform version 8; a client of version 7, which does not know the bound, is refused at its hello', () => {
    it('hello with ot 7: VERSION, fatal, and the connection is closed', async () => {
        const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), ID);
        let closed = false;
        const c = { ...conn(), close: () => void (closed = true) };
        await room.join(c, hello('old', 7), WRITER);
        expect(OT_VERSION).toBe(8);
        expect(c.sent.at(-1)).toMatchObject({ type: 'error', code: 'VERSION', fatal: true });
        expect(closed).toBe(true);
    });
});
