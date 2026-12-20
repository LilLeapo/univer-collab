/**
 * Family stored-state-validation (R5P-F1, R5C-1, R5T-B3, R7P-B2, R8P-B1, R8P-B2): a stored document is served only if
 * every session can read what it would be sent (05 REQ-P30, 02 REQ-M41), and a document is stored only if it could be
 * opened again.
 *
 * - D1, REQ-S65 / REQ-S73 / REQ-S81 / REQ-S94: `Room.open` of a document a room stored (a snapshot and the entries after
 *   it), changed in one way: opened exactly when each session would read it: no key a model may not hold (`__proto__`,
 *   a backslash) at any depth, in objects and in arrays; no value its text cannot carry or reads back otherwise (-0,
 *   Infinity, NaN, a hole, `merges: [null]`, a count that is a string, a row of cells that is an array), while members
 *   in another order are the same document; a welcome carrying it that the session's parser takes (depth, at and past
 *   MAX_FRAME_DEPTH); no entry after the snapshot whose operations are refused or whose client is no key `seqs` may
 *   hold; refused for such an entry, in REQ-S65's words, before its hash is looked at (a hash that does not chain
 *   too). An entry of the tail (the entries up to the snapshot) that step 3 refuses, or nested far deeper than any frame,
 *   ends the run that leads up to the snapshot (REQ-S65 point 3): the document opens, a session behind that entry is
 *   sent the snapshot, and no catch-up from the tail carries an operation step 3 refuses. Opened, the welcome a room
 *   sends is one the session's parser takes.
 * - D2, REQ-S75: `Room.create` either refuses an initial state, and nothing is stored, or stores one that opens again
 *   and is welcomed in words the session's parser takes.
 */
import { describe, it, vi } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { Book, Json, JsonObject } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../../src/index';
import { chainHash, LIMITS, parseServerMessage } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { validateOps } from '@univer-collab/ot';
import { MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { connOf, hello, submit } from './room-world';

/**
 * D2 sets `bypass` to hand Room.create a model that normalizeBook has not cleaned (as `room.create.r6.test.ts` does): its
 * own checks (REQ-S75) are what keeps such a state from being stored. Everything else gets the real normalizeBook.
 */
const ctl = vi.hoisted(() => ({ bypass: false }));
vi.mock('@univer-collab/ot', async (original) => {
    const ot = await original<typeof import('@univer-collab/ot')>();
    return { ...ot, normalizeBook: (b: Book) => (ctl.bypass ? b : ot.normalizeBook(b)) };
});

const SEED = propsSeed(20270261);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

/** an object with these own members, set without assignment (`__proto__` an own member) */
const own = (entries: readonly (readonly [string, unknown])[]): Record<string, unknown> => {
    const o: Record<string, unknown> = {};
    for (const [k, x] of entries) Object.defineProperty(o, k, { value: x, enumerable: true, writable: true, configurable: true });
    return o;
};
/** a deep copy that keeps every own member (`__proto__` too), holes, -0 and non-finite numbers */
const copy = (x: unknown): unknown => {
    if (x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) {
        const out: unknown[] = new Array(x.length);
        for (let i = 0; i < x.length; i++) if (i in x) out[i] = copy(x[i]);
        return out;
    }
    return own(Object.keys(x).map((k) => [k, copy((x as Record<string, unknown>)[k])] as const));
};
/** `x` with its members in reverse order, all the way down */
const reordered = (x: unknown): unknown => {
    if (x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) return x.map(reordered);
    return own(Object.keys(x).reverse().map((k) => [k, reordered((x as Record<string, unknown>)[k])] as const));
};
const nest = (k: number, leaf: unknown): unknown => (k <= 0 ? leaf : { a: nest(k - 1, leaf) });

/** a stored document: its snapshot, the entries after it, and the entries up to it the storage still has (`tail`) */
interface Doc {
    snapshot: StoredSnapshot;
    entries: Entry[];
    tail: Entry[];
    /** the revision of the entry of the tail whose operations were made ones step 3 refuses */
    leadBroken?: number;
}
interface Change {
    name: string;
    /** whether a session reads the result; `parse` for what the parser of a welcome decides */
    opens: boolean | 'parse';
    /** refused, the words REQ-S65 gives for it */
    reason?: RegExp;
    apply: (doc: Doc, r: Rng) => void;
}
/** REQ-S65 point 2: a replayed entry step 3 refuses, before its hash is looked at */
const NOT_VALID = /^document doc: stored revision \d+ is not valid under transform version \d+: /;
/** puts `x` somewhere inside the document's own members (`props`), under an object or in an array */
const somewhere = (r: Rng, x: unknown): unknown => {
    let out = x;
    for (let i = r.int(0, 3); i > 0; i--) out = r.int(0, 1) === 0 ? own([[pick(r, ['p', 'q', 'r']), out]]) : [1, out];
    return out;
};
const putOpaque = (doc: { snapshot: StoredSnapshot }, x: unknown) => {
    // the document's own members (`props`), which the model keeps as they are (the families' `opaque` holds text)
    const data = doc.snapshot.data as Record<string, unknown>;
    (data.props as Record<string, unknown>).fam = x;
};
const sheet = (doc: { snapshot: StoredSnapshot }): Record<string, unknown> => ((doc.snapshot.data as Record<string, Record<string, unknown>>).sheets!.s1 as Record<string, unknown>);
/**
 * the entry of the tail at revision `rev` with operations step 3 refuses, and the hashes after it chained again (the
 * tail's, the snapshot's, the entries'), as a document whose history held it would be stored (REQ-S65 point 3)
 */
const breakLead = (doc: Doc, r: Rng) => {
    if (doc.tail.length === 0) return;
    const i = r.int(0, doc.tail.length - 1);
    doc.tail[i]!.ops = [{ t: 'no.such.op', sheet: 's1' }] as never;
    doc.leadBroken = doc.tail[i]!.rev;
    let h = i > 0 ? doc.tail[i - 1]!.h : doc.tail[i]!.rev === 1 ? doc.snapshot.g : null;
    if (h === null) return;
    for (const e of doc.tail.slice(i)) h = e.h = chainHash(h, e.client, e.seq, e.ops);
    if (doc.tail[doc.tail.length - 1]!.rev === doc.snapshot.rev) doc.snapshot.h = h;
    for (const e of doc.entries) h = e.h = chainHash(h, e.client, e.seq, e.ops);
};
/**
 * the entry of the tail at revision `rev` with an operation nested far deeper than any frame (built without recursion;
 * its hash kept, so that the walk from the snapshot reaches it): REQ-S65 points 2 and 3, step 3's check bounds the depth
 * before the hash walks the operations (`canon` is recursive)
 */
const deepLead = (doc: Doc, r: Rng) => {
    if (doc.tail.length === 0) return;
    const i = r.int(0, doc.tail.length - 1);
    let deep: unknown = 1;
    for (let k = 0; k < 60000; k++) deep = { a: deep };
    doc.tail[i]!.ops = [{ t: 'cell.set', sheet: 's1', r: 0, c: 0, v: deep }] as never;
    doc.leadBroken = doc.tail[i]!.rev;
};
/** one more entry after the last, its hash chained, as a room that took it would have stored it */
const addEntry = (doc: Doc, client: string, ops: unknown[]) => {
    const last = doc.entries[doc.entries.length - 1];
    const rev = (last?.rev ?? doc.snapshot.rev) + 1;
    const h = chainHash(last?.h ?? doc.snapshot.h, client, 1, ops as never);
    doc.entries.push({ rev, client, seq: 1, user: 'u', ops: ops as never, h });
};

const CHANGES: readonly Change[] = [
    { name: 'none', opens: true, apply: () => undefined },
    { name: 'members in another order', opens: true, apply: (d) => void (d.snapshot.data = reordered(d.snapshot.data) as JsonObject) },
    { name: 'members of the document', opens: true, apply: (d, r) => putOpaque(d, somewhere(r, own([['x', [1, 'two', { three: 3 }]]]))) },
    { name: 'members nested', opens: 'parse', apply: (d, r) => putOpaque(d, nest(r.int(110, 135), 1)) },
    { name: 'members nested in arrays', opens: 'parse', apply: (d, r) => putOpaque(d, [nest(r.int(110, 130), [1])]) },
    { name: '__proto__ in an object', opens: false, apply: (d, r) => putOpaque(d, somewhere(r, own([['ok', 1], ['__proto__', { a: 1 }]]))) },
    { name: '__proto__ in an array', opens: false, apply: (d, r) => putOpaque(d, somewhere(r, [1, own([['__proto__', 1]])])) },
    { name: '__proto__ deep', opens: false, apply: (d, r) => putOpaque(d, nest(r.int(2, 6), own([['__proto__', 'x']]))) },
    { name: 'a backslash in a key', opens: false, apply: (d, r) => putOpaque(d, somewhere(r, own([['a\\b', 1]]))) },
    { name: '-0', opens: false, apply: (d, r) => putOpaque(d, somewhere(r, own([['n', -0]]))) },
    { name: '-0 in an array', opens: false, apply: (d, r) => putOpaque(d, somewhere(r, [1, -0])) },
    { name: 'Infinity', opens: false, apply: (d, r) => putOpaque(d, somewhere(r, own([['n', pick(r, [Infinity, -Infinity, Number.NaN])]]))) },
    { name: 'a hole', opens: false, apply: (d, r) => putOpaque(d, somewhere(r, [1, , 3])) },
    { name: 'a cell value -0', opens: false, apply: (d) => void ((sheet(d).cells as Record<string, Record<string, unknown>>)['1'] = own([['1', own([['v', -0], ['t', 2]])]])) },
    { name: 'merges [null]', opens: false, apply: (d) => void (sheet(d).merges = [null]) },
    { name: 'rowCount a string', opens: false, apply: (d) => void (sheet(d).rowCount = String(sheet(d).rowCount)) },
    { name: 'a row of cells that is an array', opens: false, apply: (d) => void ((sheet(d).cells as Record<string, unknown>)['2'] = [own([['v', 1], ['t', 2]])]) },
    { name: 'an entry whose operation is none', opens: false, reason: NOT_VALID, apply: (d) => addEntry(d, 'c9', [{ t: 'no.such.op', sheet: 's1' }]) },
    {
        name: 'an entry whose operation is none, its hash another',
        opens: false,
        reason: NOT_VALID,
        apply: (d) => {
            addEntry(d, 'c9', [{ t: 'no.such.op', sheet: 's1' }]);
            d.entries[d.entries.length - 1]!.h = '0123456789abcdef';
        },
    },
    { name: 'an entry of the tail whose operation is none', opens: true, apply: (d, r) => breakLead(d, r) },
    { name: 'an entry of the tail nested deeper than any frame', opens: true, apply: (d, r) => deepLead(d, r) },
    { name: 'an entry of client __proto__', opens: false, apply: (d) => addEntry(d, '__proto__', [setCell(3, 1, { c: v('p') })]) },
    { name: 'an entry of a client with a backslash', opens: false, apply: (d) => addEntry(d, 'a\\b', [setCell(3, 1, { c: v('p') })]) },
    { name: 'a sound entry', opens: true, apply: (d) => addEntry(d, 'c9', [setCell(3, 1, { c: v('p') })]) },
];

/** whether a session's parser takes a welcome that carries `data` (the room's welcome otherwise) */
const welcomeTakes = (welcome: Record<string, unknown>, data: unknown): boolean => {
    const text = JSON.stringify({ ...welcome, snapshot: data });
    return parseServerMessage(text).ok;
};

/** a document a room stored: its snapshot (periodic, or the first) and the entries after it */
async function storedDocument(r: Rng): Promise<Doc & { welcome: Record<string, unknown> }> {
    const inner = new MemoryStorage();
    const room = await Room.create('doc', inner, book(1, 8, 4), { clientId: (k) => k, limits: { SNAPSHOT_EVERY: r.int(2, 50) } });
    const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
    await room.join(c.conn, hello('ka', { conn: 1 }), c.identity, 'ka');
    for (let i = 1; i <= r.int(0, 6); i++) await room.receive(c.conn, submit(i, room.head, [setCell(r.int(0, 7), r.int(0, 3), { c: v(`x${i}`) })]));
    await room.idle();
    // sometimes the room is closed: its snapshot is at the head, and the entries up to it are the storage's tail
    if (r.int(0, 2) === 0) await room.close();
    const loaded = (await inner.load('doc'))!;
    const welcome = c.frames.find((f) => f.type === 'welcome') as unknown as Record<string, unknown>;
    return { snapshot: copy(loaded.snapshot) as StoredSnapshot, entries: copy(loaded.entries) as Entry[], tail: copy(loaded.tail ?? []) as Entry[], welcome };
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message.slice(0, 300) : String(e));

describe('stored-state-validation: a stored document is served only if every session can read it', () => {
    it('D1, REQ-S65 / REQ-S73 / REQ-S81 / REQ-S13: Room.open opens a stored document exactly when every session would read what it is sent', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED,
            500,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const doc = await storedDocument(r);
                const change = pick(r, CHANGES);
                change.apply(doc, r);
                const want = change.opens === 'parse' ? welcomeTakes(doc.welcome, doc.snapshot.data) : change.opens;
                const storage = Object.assign(Object.create(new MemoryStorage()) as MemoryStorage, { load: async () => ({ snapshot: doc.snapshot, entries: doc.entries, tail: doc.tail }) });
                let room: Room | null = null;
                let thrown: unknown = null;
                try {
                    room = await Room.open('doc', storage, { clientId: (k) => k });
                } catch (e) {
                    thrown = e;
                }
                const key = `${change.name}: ${want ? 'opens' : 'refused'}`;
                tally[key] = (tally[key] ?? 0) + 1;
                holds((room !== null) === want, 'REQ-S65 / REQ-S73 / REQ-S81', () => `a stored document with ${change.name} was ${room ? 'opened' : `refused: ${errorText(thrown)}`}; every session would ${want ? '' : 'not '}read it`);
                if (!room && change.reason) holds(change.reason.test(errorText(thrown)), 'REQ-S65', () => `a stored document with ${change.name} was refused in other words: ${errorText(thrown)}`);
                if (!room) return;
                // REQ-S65 point 3 / REQ-S13: an entry of the tail step 3 refuses ends the run that leads up to the snapshot: a
                // session behind it is sent the snapshot, never that entry; no operation a welcome carries is one step 3
                // refuses
                if (doc.leadBroken !== undefined) {
                    tally['a session behind the refused entry of the tail'] = (tally['a session behind the refused entry of the tail'] ?? 0) + 1;
                    const at = r.int(0, doc.leadBroken - 1);
                    const h = at === 0 ? doc.snapshot.g : doc.tail.find((e) => e.rev === at)?.h;
                    if (h !== undefined) {
                        const b = connOf('b', { user: 'ub', role: 'reader' }, 'kb');
                        await room.join(b.conn, hello('kb', { conn: 1, have: { rev: at, h } }), b.identity, 'kb');
                        const w = b.frames.find((f) => f.type === 'welcome') as { ops?: Entry[]; snapshot?: unknown } | undefined;
                        holds(w !== undefined && w.ops === undefined && w.snapshot !== undefined, 'REQ-S65 / REQ-S13', () => `a session at revision ${at}, behind the entry ${doc.leadBroken} of the tail that step 3 refuses, was sent ${w?.ops ? `the entries ${show(w.ops.map((e) => e.rev))}` : show(w)}`);
                    }
                }
                const d = connOf('d', { user: 'ud', role: 'reader' }, 'kd');
                await room.join(d.conn, hello('kd', { conn: 1 }), d.identity, 'kd');
                const w = d.frames.find((f) => f.type === 'welcome');
                holds(w !== undefined && parseServerMessage(JSON.stringify(w)).ok, 'REQ-S73 / REQ-S81', () => `a stored document with ${change.name} was opened, and its welcome is ${w ? 'one the parser refuses' : 'not sent'}`);
                // and a session that has some revision of the tail gets what follows it, each entry one step 3 takes
                if (doc.tail.length > 0) {
                    const e = pick(r, doc.tail);
                    const c = connOf('c', { user: 'uc', role: 'reader' }, 'kc');
                    await room.join(c.conn, hello('kc', { conn: 1, have: { rev: e.rev, h: e.h } }), c.identity, 'kc');
                    const cw = c.frames.find((f) => f.type === 'welcome') as { ops?: Entry[] } | undefined;
                    const bad = (cw?.ops ?? []).filter((x) => validateOps(x.ops) !== null).map((x) => x.rev);
                    if (cw?.ops) tally['a catch-up from the tail'] = (tally['a catch-up from the tail'] ?? 0) + 1;
                    holds(bad.length === 0, 'REQ-S65 / REQ-S13', () => `a session at revision ${e.rev} was sent the entries ${show(bad)}, which step 3 refuses`);
                }
                await room.close();
            })
        );
        console.log(show(tally));
        coverage(
            CHANGES.every((c) => Object.keys(tally).some((k) => k.startsWith(`${c.name}:`) && tally[k]! > 5)) &&
                (tally['members nested: opens'] ?? 0) > 5 &&
                (tally['members nested: refused'] ?? 0) > 5 &&
                (tally['a session behind the refused entry of the tail'] ?? 0) > 5 &&
                (tally['a catch-up from the tail'] ?? 0) > 20,
            'generator',
            () => show(tally)
        );
    });

    it('D2, REQ-S75: Room.create refuses an initial state with nothing stored, or stores one that opens again', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const initial = book(1, 4, 4);
                const kind = pick(r, ['clean', '__proto__', 'backslash', 'deep', '-0', 'Infinity', 'hole', 'data'] as const);
                const value: Json | unknown =
                    kind === '__proto__' ? somewhere(r, own([['__proto__', 1]])) : kind === 'backslash' ? somewhere(r, own([['a\\b', 1]])) : kind === 'deep' ? nest(r.int(115, 130), 1) : kind === '-0' ? somewhere(r, [-0]) : kind === 'Infinity' ? somewhere(r, own([['n', Infinity]])) : kind === 'hole' ? [1, , 2] : somewhere(r, own([['x', 1]]));
                // as custom data of a cell, set on the model directly (what normalizeBook keeps of it is what Room.create
                // is to check, 06 REQ-S75)
                if (kind !== 'clean') initial.sheets.get(initial.order[0]!)!.cells.set(r.int(0, 3), new Map([[r.int(0, 3), { x: value } as never]]));
                const storage = new MemoryStorage();
                let made: Room | null = null;
                let thrown: unknown = null;
                ctl.bypass = r.int(0, 3) > 0;
                try {
                    made = await Room.create('doc', storage, initial, { clientId: (k) => k });
                } catch (e) {
                    thrown = e;
                } finally {
                    ctl.bypass = false;
                }
                const stored = await storage.load('doc');
                tally[`${kind} ${made ? 'made' : 'refused'}`] = (tally[`${kind} ${made ? 'made' : 'refused'}`] ?? 0) + 1;
                if (!made) {
                    holds(stored === null, 'REQ-S75', () => `Room.create refused ${kind} (${errorText(thrown)}) and the storage holds it`);
                    return;
                }
                holds(stored !== null, 'REQ-S75', () => `Room.create made a room of ${kind} and stored nothing`);
                await made.close();
                let again: Room | null = null;
                try {
                    again = await Room.open('doc', storage, { clientId: (k) => k });
                } catch (e) {
                    thrown = e;
                }
                holds(again !== null, 'REQ-S75', () => `Room.create stored ${kind}, which Room.open refuses: ${errorText(thrown)}`);
                const d = connOf('d', { user: 'ud', role: 'reader' }, 'kd');
                await again.join(d.conn, hello('kd', { conn: 1 }), d.identity, 'kd');
                const w = d.frames.find((f) => f.type === 'welcome');
                holds(w !== undefined && parseServerMessage(JSON.stringify(w)).ok, 'REQ-S75 / REQ-S73', () => `the room made of ${kind} sends a welcome the parser refuses`);
                await again.close();
            })
        );
        console.log(show(tally));
        coverage(Object.keys(tally).some((k) => k.endsWith('refused')) && (tally['clean made'] ?? 0) > 10, 'generator', () => show(tally));
    });
});

void LIMITS;
