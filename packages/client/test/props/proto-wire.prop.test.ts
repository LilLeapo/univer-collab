/**
 * Families stored-state-validation (R6P-A4) and capabilities (R1P-12) of the protocol batch: what the server puts on the
 * wire is what the client's parser takes (05 REQ-P30), whatever its storage holds, and a document's features are agreed
 * before anyone writes.
 *
 * - WI1, 06 REQ-S73 / REQ-S94 / REQ-S13 / 05 REQ-P30 (R6P-A4): a document a real room stored (commits, snapshots, a
 *   tail), handed back by a storage with one field malformed: of the snapshot (`rev`, `h`, `forgot`, `seqs`: its shape, a
 *   key, a value), of an entry after it (`rev`, `client`, `seq`, `user`, `ops`, `h`, a client that no `seqs` may hold), of
 *   an entry of the tail; or an entry with members besides its six, or one whose field reads otherwise the second time.
 *   `Room.open` refuses the snapshot and the entries after it with REQ-S73's words for the first field that is wrong; a
 *   tail entry ends the leading run there; and of what opens, every entry the room keeps and every frame a member gets has
 *   the six fields only, each read once, and passes the client's parser.
 * - WI2, 06 REQ-S9 point 3 / REQ-S76 / REQ-S6 step 3 / 05 REQ-P16 (R1P-12): a room with any families and `allowExclusive`,
 *   clients with any families: a client lacking one of the room's families is refused (VERSION, fatal, the missing ones
 *   named in the room's order) before it is a member; the others are welcomed with the room's `caps`; a changeset with an
 *   `opaque` operation of a family the room does not have, or an `exclusive` one in a room that takes none, is refused
 *   UNSUPPORTED, any other committed.
 *
 * Deviations (said so in the record): WI1's storage is a fixed object over a copy of what a `MemoryStorage` held
 * (`structuredClone`), changed in place, with a getter where a field reads otherwise the second time.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { type Entry, entryFault, parseServerMessage, type ServerMessage, shownValue } from '@univer-collab/protocol';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room, type Storage, type StoredSnapshot } from '../../../server/src/index';
import { connOf, hello, submit } from '../../../server/test/props/room-world';

const SEED = propsSeed(20271312);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const SIX = 'client,h,ops,rev,seq,user';
const keysOf = (e: object): string => Object.keys(e).sort().join(',');
const said = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type Loaded = { snapshot: StoredSnapshot; entries: Entry[]; tail?: Entry[] };

/** a field of an entry made wrong: the field, its value, and REQ-S73's words for it */
function badEntryField(r: Rng): { field: keyof Entry; value: unknown; fault: (value: unknown) => string } {
    const field = pick(r, ['rev', 'client', 'client', 'seq', 'user', 'ops', 'h'] as const);
    const value: unknown =
        field === 'rev' || field === 'seq'
            ? pick(r, [-1, 1.5, '2', null, 2 ** 53])
            : field === 'client'
              ? pick(r, ['', 'c'.repeat(129), 7, null, '__proto__'])
              : field === 'user'
                ? pick(r, [7, null, ['u'], { u: 1 }])
                : field === 'ops'
                  ? pick(r, [null, 'ops', { 0: 1 }, 3])
                  : pick(r, ['h'.repeat(65), 7, null, ['h']]);
    const fault = (x: unknown) => (field === 'client' && x === '__proto__' ? `client is "__proto__", which no snapshot may hold as a key of seqs` : `${field} is ${shownValue(x)}`);
    return { field, value, fault };
}

describe('protocol: what the server puts on the wire (stored-state-validation, capabilities)', () => {
    it('WI1, REQ-S73 / REQ-S94 / REQ-S13 / REQ-P30: a stored field no session could read is refused where it enters, or never sent', async () => {
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                // a document a room stored
                const storage = new MemoryStorage();
                const every = r.int(2, 5);
                const made = await Room.create('doc', storage, book(1, 6, 6), { now: () => 0, limits: { SNAPSHOT_EVERY: every, MAX_BEHIND: 50 } });
                const writers = [connOf('a', { user: 'a', role: 'writer' }, 'ka'), connOf('b', { user: 'b', role: 'writer' }, 'kb')];
                for (const w of writers) await made.join(w.conn, hello(w.key), w.identity);
                const seqs = [0, 0];
                let head = 0;
                for (let i = r.int(0, 12); i > 0; i--) {
                    const k = r.int(0, 1);
                    await made.receive(writers[k]!.conn, submit(++seqs[k]!, head, [setCell(r.int(0, 5), r.int(0, 5), { c: v(`v${i}`) })]));
                    head = made.head;
                }
                const loaded = structuredClone((await storage.load('doc'))!) as Loaded;
                await made.close();
                const snap = loaded.snapshot as unknown as Record<string, unknown>;
                const entries = loaded.entries as unknown as Record<string, unknown>[];
                const tail = (loaded.tail ?? []) as unknown as Record<string, unknown>[];
                // one change
                const kinds = ['none', 'snapshot', 'snapshot', ...(entries.length ? ['entry', 'entry', 'extra', 'getter'] : []), ...(tail.length ? ['tail', 'tail', 'tail-extra'] : [])] as const;
                const kind = pick(r, kinds);
                let want: string | null = null;
                let cut: number | null = null;
                let what = kind as string;
                if (kind === 'snapshot') {
                    const field = pick(r, ['rev', 'h', 'forgot', 'forgot', 'seqs', 'seqs-key', 'seqs-value'] as const);
                    const rev0 = snap.rev;
                    let fault = '';
                    if (field === 'rev') {
                        snap.rev = pick(r, [-1, 1.5, '3', null, 2 ** 53]);
                        fault = `rev is ${shownValue(snap.rev)}`;
                    } else if (field === 'h') {
                        snap.h = pick(r, ['h'.repeat(65), 7, null]);
                        fault = `h is ${shownValue(snap.h)}`;
                    } else if (field === 'forgot') {
                        if (pick(r, [true, false])) delete snap.forgot;
                        else {
                            snap.forgot = pick(r, [-1, 1.5, '0', null]);
                            fault = `forgot is ${shownValue(snap.forgot)}`;
                        }
                    } else if (field === 'seqs') {
                        snap.seqs = pick(r, [null, [], 'x', 7]);
                        fault = `seqs is ${shownValue(snap.seqs)}`;
                    } else if (field === 'seqs-key') {
                        const key = pick(r, ['', 'c'.repeat(129), '__proto__', 'a\\b']);
                        const s: Record<string, unknown> = {};
                        Object.defineProperty(s, key, { value: [1, 0, ''], enumerable: true, writable: true, configurable: true });
                        for (const [k, x] of Object.entries(snap.seqs as object)) s[k] = x;
                        snap.seqs = s;
                        fault = `seqs has the client id ${shownValue(key)}`;
                    } else {
                        const last = pick(r, [[1, 0], [1.5, 0, ''], [1, 0, 'x'.repeat(65)], { 0: 1, 1: 0, 2: '' }, [1, 0, '', 4], [1, -1, ''], 'x']);
                        const s: Record<string, unknown> = { cbad: last };
                        for (const [k, x] of Object.entries(snap.seqs as object)) s[k] = x;
                        snap.seqs = s;
                        fault = `seqs["cbad"] is ${shownValue(last)}`;
                    }
                    if (fault) want = `document doc: the stored snapshot at revision ${String(field === 'rev' ? snap.rev : rev0)} has a field no session could read in a welcome (REQ-S73): ${fault}`;
                    what = `snapshot ${field}`;
                } else if (kind === 'entry') {
                    const i = r.int(0, entries.length - 1);
                    const b = badEntryField(r);
                    if (b.field === 'client' && b.value === '__proto__') Object.defineProperty(entries[i]!, 'client', { value: '__proto__', enumerable: true, writable: true, configurable: true });
                    else entries[i]![b.field] = b.value;
                    want = `document doc: stored revision ${(snap.rev as number) + i + 1} has a field no session could read in a frame (REQ-S73): ${b.fault(b.value)}`;
                    what = `entry ${i + 1} of ${entries.length} after the snapshot: ${b.field} ${show(b.value)}`;
                } else if (kind === 'tail') {
                    const j = r.int(0, tail.length - 1);
                    const b = badEntryField(r);
                    tail[j]![b.field] = b.value;
                    cut = tail[j]!.rev as number;
                    what = `tail entry ${j + 1} of ${tail.length} (revision ${show(cut)}): ${b.field} ${show(b.value)}`;
                    // a tail entry whose rev was made wrong is known by its place
                    if (b.field === 'rev') cut = (snap.rev as number) - (tail.length - 1 - j);
                } else if (kind === 'extra' || kind === 'tail-extra') {
                    const list = kind === 'extra' ? entries : tail;
                    const e = list[r.int(0, list.length - 1)]!;
                    e[pick(r, ['x', 'type', 'note', 'path'])] = pick(r, [1, 'op', { deep: true }, null]);
                } else if (kind === 'getter') {
                    // a field that reads as stored once, and otherwise after that (REQ-S94)
                    const e = entries[r.int(0, entries.length - 1)]!;
                    const field = pick(r, ['user', 'client', 'h', 'seq'] as const);
                    const first = e[field];
                    let reads = 0;
                    Object.defineProperty(e, field, { get: () => (reads++ === 0 ? first : pick(r, [7, null, 'h'.repeat(65), -1])), enumerable: true, configurable: true });
                    what = `getter on ${field}`;
                }
                const fixed: Storage = {
                    load: async () => loaded,
                    create: async () => undefined,
                    append: async () => undefined,
                    saveSnapshot: async () => undefined,
                };
                const name = `${every}: ${what}`;
                let room: Room | null = null;
                let threw: unknown = null;
                try {
                    room = await Room.open('doc', fixed, { now: () => 0, limits: { MAX_BEHIND: 50 } });
                } catch (e) {
                    threw = e;
                }
                try {
                    if (want !== null) {
                        holds(room === null && said(threw) === want, 'REQ-S73', () => `${name}: ${room ? 'opened' : `refused: ${said(threw)}`}; want ${want}`);
                        return;
                    }
                    holds(room !== null, 'REQ-S73,REQ-S13', () => `${name}: refused: ${said(threw)}`);
                    const kept = room!.entries();
                    for (const e of kept) holds(keysOf(e) === SIX && entryFault(e) === null, 'REQ-S73,REQ-S94,REQ-P30', () => `${name}: the room keeps ${show(e)}`);
                    if (cut !== null) holds(kept.every((e) => e.rev > cut!), 'REQ-S73,REQ-S13', () => `${name}: the room keeps revisions ${show(kept.map((e) => e.rev))} though ${cut} is malformed`);
                    // a member resuming from the room's floor, and one with a snapshot: every frame parses as a client reads it
                    const floor = kept.length ? kept[0]!.rev - 1 : room!.head;
                    const c = connOf('c', { user: 'c', role: 'writer' }, 'kc');
                    const d = connOf('d', { user: 'd', role: 'reader' }, 'kd');
                    await room!.join(c.conn, hello('kc', { have: { rev: floor, h: kept.length ? (kept[0] as Entry & { h: string }).h : '' } }), c.identity);
                    await room!.join(d.conn, hello('kd'), d.identity);
                    await room!.receive(c.conn, submit(1, room!.head, [setCell(5, 5, { c: v('new') })]));
                    for (const x of [c, d]) {
                        for (const f of x.frames) {
                            const text = JSON.stringify(f);
                            const p = parseServerMessage(text);
                            holds(p.ok, 'REQ-P30,REQ-S73', () => `${name}: ${x.name} got a frame its parser refuses (${show(p)}): ${text.slice(0, 300)}`);
                            const ops = (f as { ops?: unknown }).ops;
                            if (f.type === 'welcome' && Array.isArray(ops)) for (const e of ops as object[]) holds(keysOf(e) === SIX, 'REQ-S73', () => `${name}: a continuation carries ${show(e)}`);
                            if (f.type === 'op') holds(keysOf(f) === `type,${SIX}`.split(',').sort().join(','), 'REQ-S73', () => `${name}: an op frame carries ${show(f)}`);
                        }
                    }
                } finally {
                    await room?.close();
                }
            }),
        );
    });

    it('WI2, REQ-S9 / REQ-S76 / REQ-S6 / REQ-P16: a client lacking a family of the document is refused before it writes; unsupported changes are refused', async () => {
        const POOL = ['x.a', 'x.b', 'x.c', 'y.d'];
        await checkAsync(
            SEED + 1,
            400,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const roomFams = POOL.filter(() => pick(r, [true, false, false]));
                const exclusive = pick(r, [true, false]);
                const room = await Room.create('doc', new MemoryStorage(), book(1, 6, 6), { now: () => 0, families: roomFams, ...(exclusive ? { allowExclusive: true } : {}) });
                try {
                    const clientFams = pick(r, [roomFams, POOL.filter(() => pick(r, [true, false])), [...roomFams, 'z.e'], roomFams.slice(1)]);
                    const sent = clientFams.length === 0 && pick(r, [true, false]) ? undefined : clientFams;
                    const a = connOf('a', { user: 'a', role: 'writer' }, 'ka');
                    await room.join(a.conn, hello('ka', sent === undefined ? {} : { families: sent }), a.identity);
                    const missing = roomFams.filter((f) => !(sent ?? []).includes(f));
                    const name = `room families ${show(roomFams)}${exclusive ? ' and exclusive' : ''}, client families ${show(sent)}`;
                    for (const f of a.frames) holds(parseServerMessage(JSON.stringify(f)).ok, 'REQ-P30', () => `${name}: a frame its parser refuses: ${show(f)}`);
                    if (missing.length) {
                        const e = a.frames[0] as Extract<ServerMessage, { type: 'error' }> | undefined;
                        holds(a.frames.length === 1 && e?.type === 'error' && e.code === 'VERSION' && e.fatal === true && e.msg === `client lacks features this document uses: ${missing.join(', ')}` && a.closed, 'REQ-S9,REQ-S76', () => `${name}: answered ${show(a.frames)}, closed ${a.closed}`);
                        await room.receive(a.conn, submit(1, 0, [setCell(1, 1, { c: v('x') })]));
                        holds(room.head === 0, 'REQ-S9', () => `${name}: a refused client committed`);
                        return;
                    }
                    const w = a.frames[0] as Extract<ServerMessage, { type: 'welcome' }> | undefined;
                    holds(w?.type === 'welcome' && show(w.caps) === show({ families: roomFams, exclusive }) && !a.closed, 'REQ-S9,REQ-S76', () => `${name}: answered ${show(a.frames)}`);
                    let base = 0;
                    for (let seq = 1; seq <= 4; seq++) {
                        const kind = pick(r, ['opaque', 'opaque', 'exclusive', 'cell'] as const);
                        const family = pick(r, [...POOL, ...roomFams]);
                        const muts = [{ id: 'x.mutation', params: { v: seq } }];
                        const op = (kind === 'opaque' ? { t: 'opaque', family, muts } : kind === 'exclusive' ? { t: 'exclusive', muts } : setCell(2, 2, { c: v(`c${seq}`) })) as Op;
                        const ops = pick(r, [[op], [setCell(3, 3, { c: v(`d${seq}`) }), op]]);
                        const before = a.frames.length;
                        await room.receive(a.conn, submit(seq, base, ops));
                        const answer = a.frames.slice(before).find((f) => f.type === 'ack' || f.type === 'reject') as Extract<ServerMessage, { type: 'ack' | 'reject' }> | undefined;
                        const unsupported = (kind === 'exclusive' && !exclusive) || (kind === 'opaque' && !roomFams.includes(family));
                        if (unsupported) holds(answer?.type === 'reject' && answer.code === 'UNSUPPORTED' && answer.msg === 'this kind of change is not available in a shared document', 'REQ-S6,REQ-P16', () => `${name}: ${show(ops)} answered ${show(answer)}`);
                        else holds(answer?.type === 'ack', 'REQ-S6,REQ-P16', () => `${name}: ${show(ops)} answered ${show(answer)}`);
                        if (answer?.type === 'ack') base = answer.rev;
                    }
                } finally {
                    await room.close();
                }
            }),
        );
    });
});
