/**
 * Round 18 of the protocol review: the OT side's hand-over of 10 LIM-131 (OT round 12, reviewer A's QA2). Opening a
 * document from a snapshot checked (`validateOps`) and hashed (`chainHash`) every entry of the leading tail the storage
 * kept, up to MAX_BEHIND (5 000), and then kept only MAX_LOG_CHARS characters of them (06 REQ-S43, `trimLog` right after
 * the replay). A measured 1.43 s and 2.84 s of CPU for one tail entry near a frame: hours for 5 000. The tail is now
 * read only as far as the room keeps it (06 REQ-S13 as of round 18): the entry next to the snapshot always, older ones
 * while the run stays within MAX_LOG_CHARS. Checked here: the calls of the two checks while a room opens, and that the
 * room keeps the same entries as before (the newest suffix within MAX_LOG_CHARS) and serves catch-ups from them.
 */
import type { ClientMessage, Entry, ServerMessage } from '@univer-collab/protocol';
import type { Connection, Identity, RoomOptions } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { MemoryStorage, Room } from '../src/index';

const calls = vi.hoisted(() => ({ hash: 0, validate: 0 }));
vi.mock('@univer-collab/protocol', async (importOriginal) => {
    const m = await importOriginal<typeof import('@univer-collab/protocol')>();
    return {
        ...m,
        chainHash: (...a: Parameters<typeof m.chainHash>) => {
            calls.hash++;
            return m.chainHash(...a);
        },
    };
});
vi.mock('@univer-collab/ot', async (importOriginal) => {
    const m = await importOriginal<typeof import('@univer-collab/ot')>();
    return {
        ...m,
        validateOps: (...a: Parameters<typeof m.validateOps>) => {
            calls.validate++;
            return m.validateOps(...a);
        },
    };
});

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
const WRITER: Identity = { user: 'u', role: 'writer' };
let number = 0;
const hello = (client: string, have?: { rev: number; h: string }): Extract<ClientMessage, { type: 'hello' }> => ({
    type: 'hello',
    v: PROTOCOL_VERSION,
    ot: OT_VERSION,
    unit: 'doc',
    key: client,
    conn: ++number,
    ...(have ? { have } : {}),
});

/** a document of `n` changesets of about 300 characters each, its snapshot at the head (so all n are its leading tail) */
async function stored(n: number, limits: RoomOptions['limits']) {
    const storage = new MemoryStorage();
    const opts: RoomOptions = { clientId: (k) => k, limits };
    const room = await Room.create('doc', storage, book(1, 4, 4), opts);
    const a = conn();
    await room.join(a, hello('a'), WRITER);
    for (let i = 1; i <= n; i++) await room.receive(a, { type: 'submit', seq: i, base: i - 1, ops: [setCell(i % 4, 0, { c: v(`${i}`.padEnd(250, 'x')) })] });
    await room.flush();
    const loaded = (await storage.load('doc'))!;
    const tail = loaded.tail as Entry[];
    return { storage, opts, tail, hashes: new Map(tail.map((e) => [e.rev, e.h])) };
}

/** what REQ-S43 keeps of `log`: the newest entries within `max` characters of JSON, the newest one always */
function kept(log: readonly Entry[], max: number): number[] {
    let chars = 0;
    const revs: number[] = [];
    for (let i = log.length - 1; i >= 0; i--) {
        const size = JSON.stringify(log[i]).length;
        if (revs.length > 0 && chars + size > max) break;
        chars += size;
        revs.unshift(log[i]!.rev);
    }
    return revs;
}

describe('LIM-131 / REQ-S13 (round 18): opening a document reads the leading tail only as far as the room keeps it (REQ-S43)', () => {
    it('40 tail entries, MAX_LOG_CHARS for three of them: four are checked and three hashed, not 40 and 40; the room keeps the same ones', async () => {
        const MAX_LOG_CHARS = 1500;
        const { storage, opts, tail, hashes } = await stored(40, { MAX_LOG_CHARS, MAX_BEHIND: 5000, SNAPSHOT_EVERY: 1000 });
        expect(tail.map((e) => e.rev)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
        const keep = kept(tail, MAX_LOG_CHARS);
        expect(keep).toEqual([38, 39, 40]);
        calls.hash = 0;
        calls.validate = 0;
        const again = (await Room.open('doc', storage, opts))!;
        const work = { ...calls };
        expect(again.entries().map((e) => e.rev)).toEqual(keep);
        // one more checked than kept (the one that would go past MAX_LOG_CHARS), none more hashed; before: 40 and 40
        expect(work, `${keep.length} kept`).toEqual({ hash: keep.length, validate: keep.length + 1 });
        // catch-ups from what is kept, a snapshot from before it, as before
        const first = keep[0]!;
        const c = conn();
        await again.join(c, hello('c', { rev: first, h: hashes.get(first)! }), WRITER);
        expect(c.last('welcome')!.ops!.map((e) => e.rev)).toEqual(keep.slice(1));
        // the floor (the revision before the oldest kept entry) is caught up with ops, one older gets a snapshot
        const floor = conn();
        await again.join(floor, hello('floor', { rev: first - 1, h: hashes.get(first - 1)! }), WRITER);
        expect(floor.last('welcome')!.ops!.map((e) => e.rev)).toEqual(keep);
        const far = conn();
        await again.join(far, hello('far', { rev: first - 2, h: hashes.get(first - 2)! }), WRITER);
        expect(far.last('welcome')!.snapshot).toBeTruthy();
    });

    it('with room for all of them, all 40 are read, as before', async () => {
        const { storage, opts, tail } = await stored(40, { MAX_LOG_CHARS: 1_000_000, MAX_BEHIND: 5000, SNAPSHOT_EVERY: 1000 });
        calls.hash = 0;
        calls.validate = 0;
        const again = (await Room.open('doc', storage, opts))!;
        expect(again.entries().map((e) => e.rev)).toEqual(tail.map((e) => e.rev));
        expect({ ...calls }).toEqual({ hash: 40, validate: 40 });
    });

    it('an entry next to the snapshot larger than MAX_LOG_CHARS is kept, as REQ-S43 keeps the newest one', async () => {
        const { storage, opts, tail } = await stored(6, { MAX_LOG_CHARS: 100, MAX_BEHIND: 5000, SNAPSHOT_EVERY: 1000 });
        calls.hash = 0;
        calls.validate = 0;
        const again = (await Room.open('doc', storage, opts))!;
        expect(again.entries().map((e) => e.rev)).toEqual([tail.at(-1)!.rev]);
        expect({ ...calls }).toEqual({ hash: 1, validate: 2 });
    });
});
