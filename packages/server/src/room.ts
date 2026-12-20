/**
 * One document on the server (spec 06): orders changesets, transforms each against what its author had not
 * seen, checks it on the current state, stores it, and tells everybody.
 * Only `@univer-collab/ot` is used here (REQ-A2): the server never runs Univer.
 */
import type { Book, Json, JsonObject, Op } from '@univer-collab/ot';
import type { Caps, ClientMessage, Entry, Limits, PeerInfo, RejectCode, Role, ServerMessage } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from './storage';
import { bookFromJson, bookToJson, cellCount, cloneBook, digestBook, hashStr, isAllowedKey, isHiddenValue, limitCheck, normalizeBook, OT_VERSION, transformSeq, tryApplyOps, validateOps } from '@univer-collab/ot';
import { attempt, chainHash, clockReading, entryFault, familiesOf, handled, isCount, isHash, LIMITS, limitsWith, memberOf, nestsDeeperThan, parseWritten, PROTOCOL_VERSION, quietly, reasonOf, seedIndexKeysOnce, settle, shownValue, unawaited, whenRejected } from '@univer-collab/protocol';
import { clientIdFault, clientIdOf, identityOf } from './identity';

export interface Connection {
    /**
     * A message for this connection. The same message object may go to every member (a broadcast, the `op` frame of a
     * commit): it is not changed afterwards, and `frameText` gives its text, written once (REQ-S151). 06 REQ-S154 (round 14,
     * R14P-A2): `false` when it was not handed to a transport (the connection is gone); anything else (nothing), it was.
     */
    send(msg: ServerMessage): unknown;
    close(): void;
}

/**
 * 06 REQ-S151 (round 13, R13P-A1): the text of each message, written once however many connections it goes to. Step 9
 * of a commit handed every member the entry and the hub wrote it as JSON for each (a 4 MB commit with 400 readers: 6.5 s
 * of thread CPU, 0.37 s with none). The room hands every member the same frame, whose text is the entry's text it
 * measured in step 5e; the hub's `send` takes the text from here (`frameText`). Held while the message is.
 */
const texts = new WeakMap<object, string>();

/** REQ-S151: the text of a message (JSON.stringify's), written the first time it is asked for, or given by the room. */
export function frameText(msg: ServerMessage): string {
    let text = texts.get(msg);
    if (text === undefined) {
        text = JSON.stringify(msg);
        texts.set(msg, text);
    }
    return text;
}

export interface Identity {
    user: string;
    role: Role;
}

export interface RoomOptions {
    limits?: Partial<Limits>;
    /** families of opaque operations this deployment replicates; none by default */
    families?: readonly string[];
    /**
     * Whether uninterpreted (exclusive) operations are accepted. Off by default: the server cannot check
     * them, and every client must run the same Univer plugins to apply them.
     */
    allowExclusive?: boolean;
    /**
     * How the public id of a client follows from the key in its hello. Default: `clientIdOf`, a one-way
     * function. Tests pass the identity to keep ids readable; a deployment must not (REQ-P22).
     */
    clientId?: (key: string) => string;
    /** an observer: what it throws, and the rejection of a promise it returns, are ignored (REQ-S30, R5P-B3) */
    onEvent?: (event: RoomEvent) => void;
    /** milliseconds, monotonic; for pacing digests (REQ-S45). Default: `performance.now` */
    now?: () => number;
    /** what the hub remembers of appends that failed, across reloads of the room (REQ-S44). Default: nothing */
    appendGuard?: AppendGuard;
}

/**
 * What the storage did with this document's writes, remembered outside the room (it is replaced after every failed
 * append), REQ-S44. Before a changeset is handled the room asks what to do with it: go on, send its author away for
 * now (a wait is not over), find out first whether the storage stores anything at all (`probe`: store a snapshot
 * just before the append), or refuse it for good (UNSTORABLE). The room reports every append and every snapshot.
 */
/**
 * 06 REQ-S154 point 1 (round 17, R17P-A2): filled in by a verdict that said `refuse`: the number of that refusal, which
 * the room hands back with `told` once the refusal reached the author's connection
 */
export interface Refusal {
    refusal?: number;
}

export interface AppendGuard {
    /**
     * 06 REQ-S168 (round 15, R15P-A1): `who` is the identity (`user`) of the changeset's author, here and in `failed` and
     * `stored`: the hub's ledger shares its records and the document's tries out by identity
     */
    verdict(client: string, seq: number, who?: string, out?: Refusal): 'go' | 'wait' | 'probe' | 'refuse';
    /** its append was refused; `reload`: with the mark of REQ-S57, which says nothing about this changeset */
    failed(client: string, seq: number, reload: boolean, who?: string): void;
    /** its append was stored */
    stored(client: string, seq: number, who?: string): void;
    /**
     * 06 REQ-S130 (round 11): it is in the log (an append that failed stored it after all, REQ-S21): what was recorded of
     * it goes; nothing is said about the storage now. Left out: nothing to forget.
     */
    known?(client: string, seq: number): void;
    /** a snapshot of any kind was stored, refused, or refused with the mark of REQ-S57; `probe`: one `verdict` asked for */
    snapshot(outcome: 'stored' | 'refused' | 'reload', probe: boolean): void;
    /**
     * 06 REQ-S101 (R9P-A3, A4): the document is down (a try failed since the last store, REQ-S44): `flush` makes no
     * snapshot. Left out: never down.
     */
    down?(): boolean;
    /**
     * 06 REQ-S154 (round 14, R14P-A2): the refusal of this changeset (`verdict` said `refuse`) was handed to its author's
     * connection (its `send` did not answer false): the session sends it no more (07 REQ-C16). Left out: nothing to note.
     * REQ-S154 point 1 (round 17, R17P-A2): `refusal` is the number the verdict gave that refusal (`out`), if it gave one:
     * a `told` answers that refusal only, not another of the same changeset
     */
    told?(client: string, seq: number, refusal?: number): void;
    /**
     * 06 REQ-S177 (round 16, R16P-A1): a writer of identity `who` was disconnected without a verdict that said `wait`: its
     * probe was refused, or (`stop`) the stop of a failed append disconnected it with every member (each writer's identity
     * once, right after `failed`). It is waiting for the document's turn (REQ-S168). Left out: nothing to note.
     */
    away?(who: string, stop?: boolean): void;
    /**
     * 06 REQ-S180 (round 17, R17P-A1, A's QA4): a room of this document waits for its storage (`true`: a load, a create, an
     * append or a snapshot was called; `false`: it settled). Meanwhile nobody the room would serve gets an answer, so the
     * time a writer waiting for the turn has to come back (APPEND_WAITER_MS) does not run. Left out: nothing to note.
     */
    busy?(on: boolean): void;
}

/**
 * 06 REQ-S180 (round 17): a call of the storage through `settle` (05 REQ-P51), with the guard told that the room waits
 * for it until it settles. A load that took longer than APPEND_WAITER_MS after a stop forgot every writer the stop had
 * registered (REQ-S177, REQ-S179) before any of them could be served, and so did an honest writer's slow append in front
 * of them: the next hostile try went first, every time
 */
function waitFor(guard: AppendGuard | undefined, call: () => unknown): Promise<{ value: unknown } | { error: unknown }> {
    guard?.busy?.(true);
    return settle(call).then((r) => {
        guard?.busy?.(false);
        return r;
    });
}

/**
 * REQ-S57: a refusal whose reason is an object with an own property `reload === true`: load the document again.
 * REQ-S124 (round 10, R10P-B4): read once with 05 REQ-P50's guard: a reason whose `reload` cannot be read (a getter
 * that throws, a revoked Proxy, a Proxy whose trap throws) has no mark. It threw in the `catch` of the append and in the
 * snapshot's handler: the room stopped with INTERNAL for a snapshot it could not store, and the ledger missed a failure.
 */
export function asksForReload(reason: unknown): boolean {
    return typeof reason === 'object' && reason !== null && memberOf(reason, 'reload', true) === true;
}

/**
 * Call an observer of the deployment (REQ-S30: `onEvent`, the hub's `onError`): what it throws is ignored, and so is
 * the rejection of what it returns, if that is a thenable (`handleRejection`). An `async` observer that fails would
 * otherwise be an unhandled rejection, which ends a Node process (R5P-B3). 05 REQ-P57 (round 12, R12P-B1): it is the
 * protocol package's `quietly`, one rule for the session and the server.
 */
export function observe(call: () => unknown): void {
    quietly(call);
}

/**
 * 06 REQ-S30, REQ-S74 (R8P-B3): a handler for the rejection of `x`, which `report` is told of (an observer: called as
 * `observe` calls one), at most once: nobody else awaits `x`, and a rejection nobody handles ends a Node process by
 * default. 05 REQ-P57 (round 12, R12P-B1, R13SA-5): the protocol package's `whenRejected`, the one rule for every
 * thenable from outside (R12SA-5's handling of a promise of any realm, without reading its own `then`, R12SB-2's
 * functions to fulfil and to reject, R11SA-2's handler for what `then` returns, the nesting of `settle`). What reading
 * or calling its `then` throws is told as a rejection, as `await` has it. 10 LIM-113: what it cannot handle.
 */
export function handleRejection(x: unknown, report: (e: unknown) => void): void {
    whenRejected(x, report);
}

export type RoomEvent =
    | { type: 'commit'; unit: string; rev: number; client: string; ops: number }
    | { type: 'reject'; unit: string; client: string; seq: number; code: RejectCode; msg: string }
    | { type: 'snapshot'; unit: string; rev: number }
    | { type: 'failed'; unit: string; msg: string }
    | { type: 'error'; unit: string; msg: string };

interface Member {
    conn: Connection;
    client: string;
    identity: Identity;
    presence: JsonObject | null;
    /** the number the hello gave this connection (REQ-P24) */
    number: number;
}

type Hello = Extract<ClientMessage, { type: 'hello' }>;
type Submit = Extract<ClientMessage, { type: 'submit' }>;

/**
 * REQ-S65: the levels a snapshot may have for a session to read the welcome that carries it (05 REQ-P8 point 4: the
 * snapshot sits one level inside the frame). Operations cannot nest a state this deep (02 `MAX_JSON_DEPTH`), but
 * extraction keeps custom data of any depth, and so may a storage written by other means.
 */
const MAX_SNAPSHOT_DEPTH = LIMITS.MAX_FRAME_DEPTH - 1;
const TOO_DEEP = `nested deeper than ${MAX_SNAPSHOT_DEPTH} levels: no session could read a welcome that carries it`;

/**
 * REQ-S65: a key at any depth of stored JSON that no object of the model may have (`isAllowedKey`, 02 REQ-M41), or
 * undefined. Walks with a stack of its own: nothing before it bounds the depth of what the storage parsed.
 */
function forbiddenKey(x: unknown): string | undefined {
    const stack: unknown[] = [x];
    while (stack.length) {
        const v = stack.pop();
        if (v === null || typeof v !== 'object') continue;
        if (Array.isArray(v)) {
            for (const item of v) stack.push(item);
            continue;
        }
        for (const k of Object.keys(v)) {
            if (!isAllowedKey(k)) return k;
            stack.push((v as Record<string, unknown>)[k]);
        }
    }
    return undefined;
}

/**
 * 06 REQ-S76: the families a room is given go into every welcome (`caps`), which the client's parser reads only with at
 * most MAX_FAMILIES names of 1 to MAX_ID_LENGTH characters (05 REQ-P30), checked by the parser's own predicate (05
 * REQ-P39, REQ-S86: an array with a hole passed `every`, and every welcome carried `null`). The copy that was checked
 * (none given: `[]`), or what is wrong.
 */
export function familiesFrom(x: unknown): { families: string[] } | { fault: string } {
    if (x === undefined) return { families: [] };
    const families = familiesOf(x);
    if (families) return { families };
    return { fault: `must be an array of at most ${LIMITS.MAX_FAMILIES} names of 1 to ${LIMITS.MAX_ID_LENGTH} characters, got ${shownValue(x)}` };
}

/** A stored snapshot as the room keeps it: each field read once from what the storage handed over (REQ-S94). */
interface SnapshotCopy {
    rev: number;
    h: string;
    /** the history hash at revision 0; not in any frame, not checked (an entry that does not chain from it is not used) */
    g: string;
    forgot: number;
    seqs: [string, [number, number, string]][];
    data: JsonObject;
}

/**
 * 06 REQ-S73 (R6P-A4): what in a stored snapshot reaches a frame and no session's parser would take (05 REQ-P30): the
 * revision, the history hash and the forgetting mark go into every welcome, the last changeset of each client into
 * the welcome and the duplicate ack of that client. The fields in that order. REQ-S94 (R8P-B5): every field is read
 * once, into a copy, and only the copy is checked and used: a field read again after it was checked (`forgot` three
 * times, `rev` six) could answer otherwise the second time (a getter, a Proxy, a lazy row of an ORM), and a welcome
 * carried a `forgot` of -1 that every session's parser refuses. The copy, or what is wrong.
 */
function snapshotCopy(s: StoredSnapshot): SnapshotCopy | string {
    const { rev, h, g, forgot, data } = s;
    const seqs: unknown = s.seqs;
    if (!isCount(rev)) return `rev is ${shownValue(rev)}`;
    if (!isHash(h)) return `h is ${shownValue(h)}`;
    if (forgot !== undefined && !isCount(forgot)) return `forgot is ${shownValue(forgot)}`;
    if (seqs === null || typeof seqs !== 'object' || Array.isArray(seqs)) return `seqs is ${shownValue(seqs)}`;
    const list: [string, [number, number, string]][] = [];
    for (const [client, last] of Object.entries(seqs)) {
        const bad = clientIdFault(client);
        if (bad !== null) return `seqs has the client id ${bad}`;
        const v: unknown[] | null = Array.isArray(last) && last.length === 3 ? [last[0], last[1], last[2]] : null;
        if (!v || !isCount(v[0]) || !isCount(v[1]) || !isHash(v[2])) return `seqs[${shownValue(client)}] is ${shownValue(last)}`;
        list.push([client, v as [number, number, string]]);
    }
    return { rev, h, g, forgot: forgot ?? 0, seqs: list, data };
}

/**
 * REQ-S94 (R8P-B5): an entry the storage handed over, read once field by field into a copy with only the fields a frame
 * carries (REQ-S73); the copy is what is checked and kept (the entry's `user` was read again after the check, and a
 * catch-up carried what the second read gave). What is not an object is given back as it is, for `entryFault` to name.
 */
function entryCopy(e: unknown): unknown {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) return e;
    const x = e as Record<string, unknown>;
    return { rev: x.rev, client: x.client, seq: x.seq, user: x.user, ops: x.ops, h: x.h };
}

/**
 * 06 REQ-S73: what in a stored entry (a copy, `entryCopy`) no session would read in a frame (`entryFault`), and (R8P-B2)
 * a client id that is no key `seqs` may hold: the entry's client becomes one (one rule for one value, as REQ-S74 for
 * the ids the room gives). `__proto__` was set as the prototype of the next snapshot's `seqs`, not a member of it; an
 * id with a backslash made every later snapshot one the storage refuses (REQ-S67).
 */
function storedEntryFault(e: unknown): string | null {
    const fault = entryFault(e);
    if (fault) return fault;
    const client = (e as Entry).client;
    return isAllowedKey(client) ? null : `client is ${shownValue(client)}, which no snapshot may hold as a key of seqs`;
}

/**
 * 06 REQ-S81 (R7P-B2, R8P-B1): a stored snapshot read into a state, if it reads back as it is stored. The room reads it
 * with `bookFromJson`, which takes a member it does not understand for a default (a count that is a string, props that are
 * an array) and keys rows and cells by `Number` of their keys (a row keyed `a` becomes `NaN`); a session loads what the room
 * sends and copies it (`ModelEditor.load`, `cloneBook`), which reads each cell's three groups only (a cell `0` becomes
 * `{}`) and throws on a member that is `null` (a cell, a merge). Read, copied and written again, the snapshot must be
 * what was stored: otherwise the room's state is not the sessions' (they reload for ever, `diverged`), or no session can
 * load it (LOAD_FAILED), or the room cannot write it into a welcome (it fails at the first join). A snapshot this code
 * wrote is `bookToJson` of a state, and reads back as itself. The state read, or what is wrong.
 */
function readBack(stored: JsonObject): { model: Book } | { fault: string } {
    let model: Book;
    let text: string;
    try {
        // QB1 (round 8): a member `bookFromJson` cannot read (a sheet, a row, a merge that is null) threw a TypeError
        // out of the constructor; it is refused here, with REQ-S81's words, like one the copy cannot read
        model = bookFromJson(stored);
        text = JSON.stringify(bookToJson(cloneBook(model)));
    } catch (e) {
        // 05 REQ-P62 (round 14): a getter of the stored value may throw anything
        handled(e);
        // reported: the room is not opened, with this as the reason (REQ-S81)
        return { fault: `a member cannot be read: ${reasonOf(e)}` };
    }
    // R8P-B1: what a session gets is this text, so the stored value is compared with what the text gives back, value by
    // value, a number by `Object.is`. Compared as text (it was), a value the text cannot carry was not seen: `1e999` in a
    // stored text is `Infinity` in the room and `null` in every session (JSON.stringify writes both as null); -0 is 0
    // in a session (QB2). Keys in another order are the same value. 05 REQ-P58 (round 13, R13P-B1): read back by its rules:
    // an escaped key (custom data may hold `\n`) the engine misread (LIM-46) made a stored document no room would open
    const back = parseWritten(text);
    if ('fault' in back) return { fault: `its text ${back.fault}` };
    const d = valueDiffers(stored, back.value as Json);
    if (d === null) return { model };
    const path = `data${d.at.reverse().map((k) => (typeof k === 'number' ? `[${k}]` : `.${k}`)).join('')}`;
    return { fault: `${path} ${d.what}` };
}

/**
 * 06 REQ-S81 (R8P-B1): where `stored` and `back` (what the text of the state read from it gives) are not the same value,
 * or `null`. Numbers are compared with `Object.is` (Infinity is not null, -0 is not 0, NaN is NaN but never comes
 * back), arrays element by element (a hole is not null), objects by their own enumerable members in any order. The
 * path is collected on the way back, innermost first, so that a document that reads back costs no path at all.
 */
function valueDiffers(stored: unknown, back: Json): { at: (string | number)[]; what: string } | null {
    if (stored === null || back === null || typeof stored !== 'object' || typeof back !== 'object') {
        return Object.is(stored, back) ? null : { at: [], what: `is ${shownStored(stored)} and is read back as ${shownStored(back)}` };
    }
    if (Array.isArray(stored) !== Array.isArray(back)) return { at: [], what: `is ${shownStored(stored)} and is read back as ${shownStored(back)}` };
    if (Array.isArray(stored)) {
        const b = back as Json[];
        if (stored.length !== b.length) return { at: [], what: `has ${stored.length} elements and is read back with ${b.length}` };
        for (let i = 0; i < b.length; i++) {
            const d = valueDiffers(stored[i], b[i]!);
            if (d !== null) {
                d.at.push(i);
                return d;
            }
        }
        return null;
    }
    const keys = Object.keys(stored);
    const b = back as JsonObject;
    const backKeys = Object.keys(b).length;
    if (keys.length !== backKeys) return { at: [], what: `has ${keys.length} members and is read back with ${backKeys}` };
    for (const k of keys) {
        if (!Object.prototype.hasOwnProperty.call(b, k)) return { at: [k], what: 'is not read back' };
        const d = valueDiffers((stored as Record<string, unknown>)[k], b[k]!);
        if (d !== null) {
            d.at.push(k);
            return d;
        }
    }
    return null;
}

/** a stored value in a reason: `shownValue`, which writes a number as it is (Infinity, -0) */
function shownStored(x: unknown): string {
    return typeof x === 'number' && Object.is(x, -0) ? '-0' : shownValue(x);
}

/**
 * The longest run of stored entries that ends exactly at the snapshot and whose hashes provably chain into it,
 * at most `max` long, with the revision and hash it starts from. An entry today's rules refuse ends the run too
 * (REQ-S65): it is never sent to a client, which would refuse it.
 *
 * Round 18 (the OT side's hand-over, 10 LIM-131): and at most `maxChars` characters of JSON (MAX_LOG_CHARS), as the room
 * keeps (REQ-S43), the entry next to the snapshot always. The room dropped the rest right after the replay (`trimLog`),
 * having checked and hashed every one of up to MAX_BEHIND entries first: at the 1.43 s to 2.84 s of CPU an entry near a
 * frame that OT round 12's reviewer A measured, hours. An entry stops the run before its hash once it would take the run
 * past `maxChars`; every entry the room would then keep is in it (the replayed entries only add characters), so the
 * floor and the log after `trimLog` are the same as before
 */
function leadingUpTo(tail: readonly unknown[], snapshot: SnapshotCopy, max: number, maxChars: number): { floor: number; floorHash: string; log: Entry[]; sizes: number[] } | null {
    const log: Entry[] = [];
    const sizes: number[] = [];
    let chars = 0;
    let rev = snapshot.rev;
    let h = snapshot.h;
    // REQ-S94: each entry read once, when it is first needed
    const copies: unknown[] = [];
    const copy = (i: number) => (i in copies ? copies[i] : (copies[i] = entryCopy(tail[i])));
    for (let i = tail.length - 1; i >= 0 && log.length < max; i--) {
        // REQ-S73: an entry with a field no frame may carry ends the run, before anything reads its fields
        const c = copy(i);
        if (storedEntryFault(c)) break;
        const e = c as Entry;
        if (e.rev !== rev || e.h !== h) break;
        // as a submit is checked at step 3; first, so that the depth is bounded before the hash walks the operations
        if (validateOps(e.ops)) break;
        // REQ-S43: no more than the room keeps (its JSON length, as `remember` counts it; bounded in depth now)
        const size = JSON.stringify(e).length;
        if (log.length > 0 && chars + size > maxChars) break;
        const prev = i > 0 ? (copy(i - 1) as Partial<Entry> | null) : null;
        const before = prev !== null && typeof prev === 'object' && prev.rev === rev - 1 ? prev.h : rev === 1 ? snapshot.g : undefined;
        if (typeof before !== 'string' || chainHash(before, e.client, e.seq, e.ops) !== e.h) break;
        log.unshift(e);
        sizes.unshift(size);
        chars += size;
        rev -= 1;
        h = before;
    }
    return log.length ? { floor: rev, floorHash: h, log, sizes } : null;
}

export class Room {
    private readonly limits: Limits;
    private readonly caps: Caps;
    private readonly members = new Map<Connection, Member>();
    /** last committed changeset of each client: seq, the revision it got, and the history hash there */
    private readonly seqs = new Map<string, [number, number, string]>();
    /** entries after `floor`, oldest first, with the JSON length of each */
    private log: Entry[] = [];
    private sizes: number[] = [];
    /** JSON length of the entries in `log`, and of those committed after the last snapshot (REQ-S42, REQ-S43) */
    private logChars = 0;
    private unsnapshotted = 0;
    /** last changesets committed below this revision may have been forgotten (pruned from `seqs`) */
    private forgot: number;
    private digestAt: { rev: number; digest: string } | null = null;
    /** when the last digest was computed (REQ-S45) */
    private digestTime: number | null = null;
    private readonly now: () => number;
    private readonly clientId: (key: string) => string;
    private floor: number;
    /** history hash at `floor` */
    private floorHash: string;
    private rev: number;
    private h: string;
    private model: Book;
    private queue: Promise<void> = Promise.resolve();
    /**
     * 06 REQ-S179 (round 17, R17P-A1): the identities of the writers whose `join` waits in the queue, with how many joins
     * each. A `hello` that arrives while the room waits for the storage (an append, a probe snapshot) waits behind it; when
     * that append fails and the room stops, the writer is disconnected by the stop as much as a member is, and is waiting
     * for the document's turn (REQ-S177). Only members were: a writer whose session had given its member connection up
     * (07: no answer for ACK_TIMEOUT_MS) was never registered, and two attacking identities whose refusals took 120 s held
     * it back 2 195 s where REQ-S168 says 930 s
     */
    private readonly joining = new Map<string, number>();
    /**
     * 06 REQ-S181 (round 20, R20P-A1, the user's decision: per-identity fair queueing): the identities (`identity.user`) with a
     * changeset in the queue, each with the further changesets it sent meanwhile, held outside the queue in the order they
     * came (each a function that puts it in). The connection of a held one sends nothing more meanwhile: the hub handles its
     * next frame only once this one is done (REQ-S15), and keeps it within REQ-S40's bounds. When the changeset in the queue
     * is done, whatever became of it, the next held one goes in at the end, behind every task queued meanwhile. One identity
     * with c connections kept c appends in the queue, and once c × L_j > ACK_TIMEOUT_MS every `hello` behind them was given up
     * (07 REQ-C32) before its turn: in reviewer A's worlds nobody else was welcomed, readers included, for an hour
     */
    private readonly turns = new Map<string, (() => void)[]>();
    /**
     * 06 REQ-S205 (round 25, R25P-A1): per member connection, its changeset that came to the room and whose task has not run
     * yet (held outside the queue for its identity, or in the queue): when it came (`arrivals`), and the joins waiting for
     * it. A `hello` that replaces the connection and came after the changeset is served once the changeset's task is done,
     * as it would be behind it in the queue. Before, it replaced the connection at once, ahead of the held changeset, which
     * was then ignored in its turn (REQ-P2), and the session's resend went to the back of its identity's line: every give-up
     * of the session (07 REQ-C12, REQ-C102) threw the place away, and after four the changeset was reported `undeliverable`
     * (reviewer A's u2b: 35 anonymous writers, appends of 30 s: 2 109 of 12 476 edits lost in an hour; 35 users: none).
     * The hub hands a connection's next frame over only once the room is done with this one (REQ-S15): one per connection
     */
    private readonly unrun = new Map<Connection, { at: number; after: (() => void)[] }>();
    /** REQ-S205: the changesets and hellos that came to the room, counted in the order they came */
    private arrivals = 0;
    /**
     * 06 REQ-S187 (round 22, R22P-A1): per connection, its last presence while it waits in the queue and no other frame of
     * the connection has come since: a presence that comes then takes its place (its state), not a place of its own
     */
    private readonly lastPresence = new Map<Connection, { state: JsonObject | null; done: Promise<void> }>();
    private failed = false;
    private lastSnapshotRev: number;
    /** history hash at revision 0 */
    private readonly genesis: string;

    /**
     * `created`: the snapshot is the initial state of `Room.create`, not yet stored. Every check below runs on it all
     * the same, before it is stored, so that nothing is stored that `Room.open` would refuse (REQ-S75, R5T-B3).
     */
    private constructor(readonly unit: string, private readonly storage: Storage, stored: StoredSnapshot, entries: readonly unknown[], private readonly opts: RoomOptions, tail: readonly unknown[] = [], created = false) {
        // 05 REQ-P45: before the state is read (the hub's rooms included: a book `create` made is read back here)
        seedIndexKeysOnce();
        // REQ-S55 (R7SB-3): a limit given as undefined is the default
        this.limits = limitsWith<Limits>(LIMITS, opts.limits);
        const families = familiesFrom(opts.families);
        if ('fault' in families) throw new RangeError(`RoomOptions.families ${families.fault}`);
        this.caps = { families: families.families, exclusive: opts.allowExclusive === true };
        this.clientId = opts.clientId ?? clientIdOf;
        // 06 REQ-S142 (round 12, QA3): the room's clock read through a guard, as the hub's: what it throws is told (an `error`
        // event, the first time and then once in 1 024) and the last time it gave stands in. A throw while a digest was
        // made (a pong, a snapshot) stopped the room with INTERNAL. REQ-S153 (round 13, R13P-A5): a reading that is no
        // finite number is such a fault too (`clockReading`)
        const clock = opts.now ?? (() => performance.now());
        let last = 0;
        let faults = 0;
        this.now = () => {
            const r = clockReading(unawaited(() => clock()));
            if (typeof r === 'number') return (last = r);
            if (faults++ % 1024 === 0) this.event({ type: 'error', unit: this.unit, msg: `the clock ${r.fault}; the last time it gave (${last}) stands in (${faults} time(s) so far)` });
            return last;
        };
        // REQ-S73 (R6P-A4): what goes into a welcome is what the client's parser takes; REQ-S94 (R8P-B5): each field read
        // once, and only the copy checked and used
        const snapshot = snapshotCopy(stored);
        const what = created ? 'the initial state' : `the stored snapshot at revision ${String(typeof snapshot === 'string' ? stored.rev : snapshot.rev)}`;
        if (typeof snapshot === 'string') throw new Error(`document ${unit}: ${what} has a field no session could read in a welcome (REQ-S73): ${snapshot}`);
        this.forgot = snapshot.forgot;
        // REQ-S65: what today's rules refuse is not served (a session would refuse it and come back for ever)
        const key = forbiddenKey(snapshot.data);
        if (key !== undefined) throw new Error(`document ${unit}: ${what} is not valid under transform version ${OT_VERSION}: it holds the key ${JSON.stringify(key.length > 64 ? `${key.slice(0, 64)}…` : key)}, which the model does not allow`);
        if (nestsDeeperThan(snapshot.data, MAX_SNAPSHOT_DEPTH)) throw new Error(`document ${unit}: ${what} is ${TOO_DEEP}`);
        // REQ-S81 (R7P-B2, R8P-B1): the state is the snapshot as stored, in the room and in every session that loads it
        const read = readBack(snapshot.data);
        if ('fault' in read) throw new Error(`document ${unit}: ${what} is not valid under transform version ${OT_VERSION}: the model does not read it back as it is stored (REQ-S81): ${read.fault}`);
        this.model = read.model;
        this.floor = snapshot.rev;
        this.floorHash = snapshot.h;
        this.rev = snapshot.rev;
        this.h = snapshot.h;
        this.lastSnapshotRev = snapshot.rev;
        this.genesis = snapshot.g;
        for (const [client, v] of snapshot.seqs) this.seqs.set(client, v);
        // Entries the snapshot already contains are not replayed; they only let a client that is a little
        // behind continue, and are used only if they provably lead up to the snapshot.
        // Round 18 (LIM-131): no more of them than REQ-S43 keeps, `sizes` measured on the way
        const lead = leadingUpTo(tail, snapshot, this.limits.MAX_BEHIND, this.limits.MAX_LOG_CHARS);
        if (lead) {
            this.floor = lead.floor;
            this.floorHash = lead.floorHash;
            this.log = lead.log;
            this.sizes = lead.sizes;
            for (const n of this.sizes) this.logChars += n;
        }
        // REQ-S3: the state is the snapshot plus the log, replayed under the same checks that admitted it
        for (const raw of entries) {
            // REQ-S73 (R6P-A4): every field of an entry goes into `op` frames and catch-ups, and its client into `seqs`
            // (R8P-B2); REQ-S94 (R8P-B5): read once, and only the copy checked and kept
            const copy = entryCopy(raw);
            const fault = storedEntryFault(copy);
            if (fault) throw new Error(`document ${unit}: stored revision ${this.rev + 1} has a field no session could read in a frame (REQ-S73): ${fault}`);
            const e = copy as Entry;
            if (e.rev !== this.rev + 1) throw new Error(`document ${unit}: log gap at revision ${e.rev}`);
            // REQ-S65: the call of step 3 of a submit, before the hash (which walks the operations) and the apply
            const malformed = validateOps(e.ops);
            if (malformed) throw new Error(`document ${unit}: stored revision ${e.rev} is not valid under transform version ${OT_VERSION}: ${malformed}`);
            if (chainHash(this.h, e.client, e.seq, e.ops) !== e.h) throw new Error(`document ${unit}: history hash mismatch at revision ${e.rev}`);
            const r = tryApplyOps(this.model, e.ops);
            if (!r.ok) throw new Error(`document ${unit}: stored revision ${e.rev} does not apply: ${r.why}`);
            this.model = r.book;
            this.rev = e.rev;
            this.h = e.h;
            this.remember(e);
            this.unsnapshotted += this.sizes.at(-1)!;
            this.seqs.set(e.client, [e.seq, e.rev, e.h]);
        }
        this.trimLog();
    }

    /** Keep a committed entry in memory, for transforms and catch-ups. `size` is its JSON length. */
    private remember(e: Entry, size = JSON.stringify(e).length): void {
        this.log.push(e);
        this.sizes.push(size);
        this.logChars += size;
    }

    /** Let go of the entries up to revision `keepFrom` (exclusive of the ones after it): the floor rises. */
    private dropLog(keepFrom: number): void {
        if (keepFrom <= this.floor) return;
        const n = keepFrom - this.floor;
        this.floorHash = this.log[n - 1]!.h;
        for (let i = 0; i < n; i++) this.logChars -= this.sizes[i]!;
        this.log = this.log.slice(n);
        this.sizes = this.sizes.slice(n);
        this.floor = keepFrom;
    }

    /**
     * REQ-S43: the entries in memory are bounded in characters as well as in number. The oldest go first; a
     * client based before the floor gets a snapshot (its submit TOO_OLD), as one more than MAX_BEHIND behind.
     * The newest entry always stays.
     */
    private trimLog(): void {
        let drop = 0;
        let chars = this.logChars;
        while (drop < this.log.length - 1 && chars > this.limits.MAX_LOG_CHARS) chars -= this.sizes[drop++]!;
        if (drop) this.dropLog(this.floor + drop);
    }

    /** Open a stored document. */
    static async open(unit: string, storage: Storage, opts: RoomOptions = {}): Promise<Room | null> {
        // REQ-S124: the storage is called through `settle` (05 REQ-P51); a failure is the open's, as before
        const got = await waitFor(opts.appendGuard, () => storage.load(unit));
        if ('error' in got) throw got.error;
        const loaded = got.value as Awaited<ReturnType<Storage['load']>>;
        if (!loaded) return null;
        return new Room(unit, storage, loaded.snapshot, loaded.entries, opts, loaded.tail);
    }

    /** Create a document from its initial state; the snapshot of revision 0 is stored before anyone can join. */
    static async create(unit: string, storage: Storage, initial: Book, opts: RoomOptions = {}): Promise<Room> {
        initial = normalizeBook(initial);
        // INV-M5. No operation leads to such a state, so nothing in the model expects it; and no client could
        // load a document whose sheets are all hidden (04 LIM-AD11).
        if (initial.order.length === 0) throw new Error('a document needs at least one sheet');
        const state = initial;
        if (state.order.every((id) => isHiddenValue(state.sheets.get(id)!.props.hidden))) throw new Error('a document needs at least one visible sheet');
        const data = bookToJson(initial);
        // a new history starts from a hash nobody else has, so a document recreated under an old id is not mistaken for it
        // REQ-P52 (R10P-B3): a `Math.random` that throws or gives what is no number adds nothing here; REQ-P55 (round 11,
        // R11P-B5): an `async` one leaves no rejection nobody handles
        const noise = unawaited(() => Math.random());
        const genesis = hashStr(`${unit}\n${Date.now()}\n${'value' in noise && typeof noise.value === 'number' ? noise.value : 0}\n${digestBook(initial)}`);
        const snapshot: StoredSnapshot = { rev: 0, h: genesis, g: genesis, data, seqs: {}, forgot: 0 };
        // REQ-S75 (R5T-B3): the checks of Room.open, every one of them, before anything is stored
        const room = new Room(unit, storage, snapshot, [], opts, [], true);
        const made = await waitFor(opts.appendGuard, () => storage.create(unit, snapshot));
        if ('error' in made) throw made.error;
        return room;
    }

    get head(): number {
        return this.rev;
    }

    get hash(): string {
        return this.h;
    }

    get size(): number {
        return this.members.size;
    }

    get dead(): boolean {
        return this.failed;
    }

    /** Copy of the current state (tests, tooling). */
    state(): Book {
        return cloneBook(this.model);
    }

    /** Digest of the current state; computed once per revision. */
    digest(): string {
        if (this.digestAt?.rev !== this.rev) {
            this.digestAt = { rev: this.rev, digest: digestBook(this.model) };
            this.digestTime = this.now();
        }
        return this.digestAt.digest;
    }

    /**
     * REQ-S45: the digest for a pong. One the room has is always given; one it would have to compute only if it
     * computed none within DIGEST_INTERVAL_MS, since computing it walks the whole state (R3P-12). Null: none now.
     */
    private pongDigest(): string | null {
        if (this.digestAt?.rev === this.rev) return this.digestAt.digest;
        const now = this.now();
        // 06 REQ-S153 point 2 (round 14): a time stamped later than now is taken as now. Held where it was, no digest was
        // computed until the clock reached a reading that had jumped ahead (a day), after the clock had recovered
        if (this.digestTime !== null && this.digestTime > now) this.digestTime = now;
        if (this.digestTime !== null && now - this.digestTime < this.limits.DIGEST_INTERVAL_MS) return null;
        return this.digest();
    }

    /** Entries still held in memory (tests, tooling). */
    entries(): readonly Entry[] {
        return this.log;
    }

    private event(e: RoomEvent): void {
        // an observer must not break the room, by throwing or by rejecting (R5P-B3)
        observe(() => this.opts.onEvent?.(e));
    }

    private enqueue(job: () => Promise<void> | void): Promise<void> {
        const next = this.queue.then(job).catch((e: unknown) => {
            handled(e);
            this.fail(`unexpected error: ${reasonOf(e)}`);
        });
        this.queue = next;
        return next;
    }

    /**
     * Resolves when everything received so far has been processed. REQ-S181: the changesets held meanwhile too, which go
     * into the queue as the ones ahead of them are done (while none is held, the queue as it is now, as before)
     */
    idle(): Promise<void> {
        if (this.turns.size === 0) return this.queue;
        return this.queue.then(() => this.idle());
    }

    /**
     * Stop for good (storage failed, or an internal error): nothing more is committed or sent from this
     * object. Everybody is disconnected and the next join loads the document from storage again.
     * UNAVAILABLE tells the clients that what they sent was not at fault (REQ-S4).
     */
    private fail(msg: string, code: 'INTERNAL' | 'UNAVAILABLE' = 'INTERNAL', appended = false): void {
        if (this.failed) return;
        this.failed = true;
        this.event({ type: 'failed', unit: this.unit, msg });
        // REQ-S177 (round 16, R16P-A1): every writer the stop of a failed append (`appended`) disconnects is waiting for the
        // document's turn: one whose changeset was on its way when the room stopped was never judged, so never sent away,
        // and a writer that stopped the room faster than the others' round trips took every try. Through `attempt`: the
        // members are disconnected whatever the guard does
        const away = appended ? this.opts.appendGuard?.away : undefined;
        if (away) {
            const writers = new Set<string>();
            for (const m of this.members.values()) if (m.identity.role === 'writer') writers.add(m.identity.user);
            // REQ-S179 (round 17, R17P-A1): and every writer whose `join` waits in the queue: the stop turns it away too
            for (const who of this.joining.keys()) writers.add(who);
            for (const who of writers) attempt(() => away.call(this.opts.appendGuard, who, true));
        }
        this.disconnectAll(code, 'the server could not continue; reconnect');
    }

    private disconnectAll(code: 'INTERNAL' | 'UNAVAILABLE', msg: string): void {
        // a connection that throws is gone already. 05 REQ-P62 (round 14, R14P-A3): through `attempt`, which handles what is
        // thrown (a `Connection` of the embedder's may throw a rejected promise)
        for (const m of this.members.values()) {
            attempt(() => {
                m.conn.send({ type: 'error', code, msg, fatal: false });
                m.conn.close();
            });
        }
        this.members.clear();
    }

    /**
     * Stop serving (shutdown): store what is new, then disconnect everybody. Nothing is accepted afterwards,
     * so no changeset can be committed by a room the hub has already forgotten (REQ-S29).
     */
    close(): Promise<void> {
        return this.enqueue(async () => {
            if (this.failed) return;
            if (this.rev > this.lastSnapshotRev) await this.snapshot();
            this.failed = true;
            this.disconnectAll('UNAVAILABLE', 'the server is shutting down; reconnect');
        });
    }

    /**
     * A connection said hello (again). All messages of a connection are handled in arrival order. `client`: the id
     * the hub derived from the key and checked (REQ-S74); without it the room derives it with `clientId`.
     */
    join(conn: Connection, hello: Hello, identity: Identity, client?: string): Promise<void> {
        // REQ-S187: a hello is another frame of the connection: a presence after it takes no place of one before it
        this.lastPresence.delete(conn);
        // REQ-S82 (R7P-B3): read once, and only the copy that was checked is used. REQ-S179 (round 17): read when the join
        // is queued, not when it is served: a stop meanwhile registers the writer by it
        const checked = identityOf(identity);
        const who = 'identity' in checked && checked.identity.role === 'writer' ? checked.identity.user : undefined;
        if (who !== undefined) this.joining.set(who, (this.joining.get(who) ?? 0) + 1);
        // REQ-S205 (round 25): what came before it, and the wait for a changeset of the connection it replaces
        const at = ++this.arrivals;
        let waits: Promise<void> | null = null;
        const job = (): void => {
            if (who !== undefined) {
                const n = this.joining.get(who)! - 1;
                if (n > 0) this.joining.set(who, n);
                else this.joining.delete(who);
            }
            if (this.failed) {
                conn.send({ type: 'error', code: 'UNAVAILABLE', msg: 'the server could not continue; reconnect', fatal: false });
                conn.close();
                return;
            }
            if (hello.v !== PROTOCOL_VERSION || hello.ot !== OT_VERSION) {
                conn.send({ type: 'error', code: 'VERSION', msg: `server speaks protocol ${PROTOCOL_VERSION}, transform ${OT_VERSION}`, fatal: true });
                conn.close();
                return;
            }
            const missing = this.caps.families.filter((f) => !(hello.families ?? []).includes(f));
            if (missing.length) {
                conn.send({ type: 'error', code: 'VERSION', msg: `client lacks features this document uses: ${missing.join(', ')}`, fatal: true });
                conn.close();
                return;
            }
            // REQ-S74 (R6P-B6): the identity and the id go into this connection's frames: checked as the client's
            // parser checks those, and taken as they were checked. The connection is told only in fixed words.
            const refused = (msg: string, why: string): void => {
                this.event({ type: 'error', unit: this.unit, msg: why });
                conn.send({ type: 'error', code: 'INTERNAL', msg, fatal: false });
                conn.close();
            };
            // REQ-S82 (R7P-B3): read once (when the join was queued); the copy that was checked is what the frames carry
            if ('fault' in checked) return refused('authentication is unavailable', `the identity of a join is one no session could read: ${checked.fault}`);
            identity = checked.identity;
            let id: unknown = client;
            if (id === undefined) {
                // REQ-P22: the id is derived from the key, never taken from the client. 05 REQ-P62 (round 14, R14P-A3): through
                // `attempt`, so a rejected promise it throws is handled (a plain `catch` left it to end the process)
                const derived = attempt(() => this.clientId(hello.key));
                if ('error' in derived) return refused('the client id is unavailable', `clientId failed: ${reasonOf(derived.error)}`);
                id = derived.value;
                // REQ-S74 (R8P-B3): a promise is no id, and its rejection is told, not left unhandled
                handleRejection(id, (e) => this.event({ type: 'error', unit: this.unit, msg: `clientId returned a promise that was rejected: ${reasonOf(e)}` }));
            }
            const badId = clientIdFault(id);
            if (badId !== null) return refused('the client id is unavailable', `clientId returned what is no client id: ${badId}`);
            client = id as string;
            const number = hello.conn ?? 0;
            const before = this.members.get(conn);
            if (before && before.client !== client) {
                // the connection gave up an id (it turned out to be taken): that id leaves
                this.members.delete(conn);
                this.broadcast({ type: 'presence', client: before.client, user: before.identity.user, leave: true }, conn);
            }
            // REQ-P24: one live connection per client id, the one with the larger number. A hello numbered the
            // same or lower than the connection holding the id is refused, and the holder stays: it is a
            // connection its session has already given up whose hello arrived late (R3P-4), or another holder
            // of the key that has not connected more often. Either way exactly one of the two goes on under a
            // new key (R2P-3).
            for (const [c, m] of this.members) {
                if (m.client === client && c !== conn && m.number >= number) {
                    conn.send({ type: 'error', code: 'REPLACED', msg: 'a newer connection holds this client id', fatal: false });
                    conn.close();
                    return;
                }
            }
            // REQ-S205 (round 25, R25P-A1): the connection it replaces has a changeset that came before this hello and whose
            // task has not run (held for its identity, REQ-S181): the hello waits for that task, as it waits behind a
            // changeset in the queue, so the changeset is handled as its connection's (REQ-P2: before the replacement, not
            // after). Then it goes into the queue at the end and is served from the top again (the stop, the holder, the
            // number); until then its writer still waits to join (REQ-S179)
            for (const [c, m] of this.members) {
                const ahead = m.client === client && c !== conn ? this.unrun.get(c) : undefined;
                if (ahead && ahead.at < at) {
                    if (who !== undefined) this.joining.set(who, (this.joining.get(who) ?? 0) + 1);
                    waits = new Promise<void>((resolve) => ahead.after.push(() => resolve(this.enqueue(job))));
                    return;
                }
            }
            // a hello numbered higher replaces the older connection. Normally that one is a connection its
            // session has already given up; if a session is still using it, the notice tells it that its key is
            // not its own (R2P-3).
            for (const [c, m] of this.members) {
                if (m.client === client && c !== conn) {
                    this.members.delete(c);
                    c.send({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false });
                    c.close();
                }
            }
            const known = before && before.client === client;
            const member: Member = { conn, client, identity, presence: known ? before.presence : null, number };
            this.members.set(conn, member);
            const peers: PeerInfo[] = [...this.members.values()].filter((m) => m.conn !== conn).map((m) => ({ client: m.client, user: m.identity.user, state: m.presence }));
            const stored = this.seqs.get(client)?.[0] ?? 0;
            // REQ-S130 (round 11, R11P-A2): the welcome tells the session its changeset `stored` is in the log (07
            // REQ-C16: its own entry in the catch-up, or this seq), and it sends that changeset no more, so step 1 never
            // sees it: the ledger forgets its record here too
            if (stored > 0) this.opts.appendGuard?.known?.(client, stored);
            const base = { type: 'welcome' as const, rev: this.rev, h: this.h, client, seq: stored, forgot: this.forgot, role: identity.role, user: identity.user, peers, caps: this.caps };
            const tail = hello.have ? this.tailFor(hello.have) : null;
            if (tail) conn.send({ ...base, ops: tail });
            else conn.send({ ...base, snapshot: bookToJson(this.model) });
            if (!known) this.broadcast({ type: 'presence', client: member.client, user: identity.user, state: null }, conn);
        };
        // REQ-S181 (round 20): queued as it comes, behind what is in the queue now: at most one changeset of each identity
        // (the others are held outside the queue, and go in behind it). REQ-S205: settled once it was served, after any
        // wait (the hub hands the connection's next frame, and its leave, over only then: REQ-S15)
        const served = (ran: Promise<void>): Promise<void> =>
            ran.then(() => {
                const next = waits;
                waits = null;
                return next ? served(next) : undefined;
            });
        return served(this.enqueue(job));
    }

    /** The entries after what a client has, if its history is ours and the gap is worth sending. */
    private tailFor(have: { rev: number; h: string }): Entry[] | null {
        if (have.rev > this.rev || have.rev < this.floor || this.rev - have.rev > this.limits.MAX_BEHIND) return null;
        const at = have.rev === this.floor ? this.floorHash : this.log[have.rev - this.floor - 1]!.h;
        if (at !== have.h) return null;
        let chars = 0;
        for (let i = have.rev - this.floor; i < this.sizes.length; i++) {
            chars += this.sizes[i]!;
            if (chars > this.limits.MAX_CATCHUP_CHARS) return null;
        }
        return this.log.slice(have.rev - this.floor);
    }

    leave(conn: Connection): Promise<void> {
        this.lastPresence.delete(conn);
        return this.enqueue(() => {
            const m = this.members.get(conn);
            if (!m) return;
            this.members.delete(conn);
            this.broadcast({ type: 'presence', client: m.client, user: m.identity.user, leave: true });
        });
    }

    receive(conn: Connection, msg: Exclude<ClientMessage, { type: 'hello' }>): Promise<void> {
        // REQ-S187 (round 22, R22P-A1): a presence right after a presence of the same connection that still waits in the
        // queue (no other frame of the connection between the two) gives that one its state and takes no place of its own:
        // the same promise is returned (the hub reads it so: 06 REQ-S40, the one it replaced counts no more). Its state takes
        // effect where the one before it would have (only the states between are not sent, 05 REQ-P20); any other frame
        // ends that, and so does the start of its task
        if (msg.type === 'presence') {
            const last = this.lastPresence.get(conn);
            if (last) {
                last.state = msg.state;
                return last.done;
            }
            const p = { state: msg.state, done: undefined as unknown as Promise<void> };
            this.lastPresence.set(conn, p);
            p.done = this.enqueue(() => {
                if (this.lastPresence.get(conn) === p) this.lastPresence.delete(conn);
                return this.handle(conn, { type: 'presence', state: p.state });
            });
            return p.done;
        }
        this.lastPresence.delete(conn);
        // REQ-S181: a changeset of an identity that has one in the queue waits outside the queue until that one is done. Read
        // when it comes: one that is no member's then is ignored in its turn, as before (it holds the queue for no storage call)
        const who = msg.type === 'submit' ? this.members.get(conn)?.identity.user : undefined;
        if (who === undefined) return this.enqueue(() => this.handle(conn, msg));
        // REQ-S205: a hello that comes after it and replaces this connection waits for its task
        const unrun = { at: ++this.arrivals, after: [] as (() => void)[] };
        this.unrun.set(conn, unrun);
        const held = this.turns.get(who);
        if (held) return new Promise<void>((resolve) => held.push(() => resolve(this.inTurn(who, conn, msg, unrun))));
        this.turns.set(who, []);
        return this.inTurn(who, conn, msg, unrun);
    }

    /**
     * REQ-S181: the changeset of `who` in the queue. Once its task is done (stored, rejected, refused, sent away, the room
     * stopped, its connection gone, an unexpected error), the next one `who` holds goes in at the end of the queue. REQ-S205:
     * the joins that waited for this one go in first
     */
    private inTurn(who: string, conn: Connection, msg: Exclude<ClientMessage, { type: 'hello' }>, unrun: { after: (() => void)[] }): Promise<void> {
        return this.enqueue(async () => {
            try {
                await this.handle(conn, msg);
            } finally {
                if (this.unrun.get(conn) === unrun) this.unrun.delete(conn);
                for (const go of unrun.after) go();
                const next = this.turns.get(who)?.shift();
                if (next) next();
                else this.turns.delete(who);
            }
        });
    }

    /** a frame of a member (not a hello), in its turn in the queue */
    private async handle(conn: Connection, msg: Exclude<ClientMessage, { type: 'hello' }>): Promise<void> {
        const m = this.members.get(conn);
        // a connection that was replaced, or left, has no say any more (REQ-P2)
        if (!m || this.failed) return;
        switch (msg.type) {
            case 'submit':
                await this.submit(m, msg);
                return;
            case 'presence':
                m.presence = msg.state;
                this.broadcast({ type: 'presence', client: m.client, user: m.identity.user, state: msg.state }, conn);
                return;
            case 'ping': {
                // REQ-P19: a client with nothing unconfirmed names its revision; if that is ours, it gets the digest (paced, REQ-S45)
                const had = this.digestAt?.rev === this.rev;
                const digest = msg.rev !== undefined && msg.rev === this.rev ? this.pongDigest() : null;
                if (digest !== null) conn.send({ type: 'pong', t: msg.t, rev: this.rev, digest });
                else conn.send({ type: 'pong', t: msg.t });
                // REQ-S45: one computed just now goes to everybody else as a check, so that every member quiet at
                // this revision is compared once per interval, whenever its own heartbeat comes (R4P-A2)
                if (digest !== null && !had) this.broadcast({ type: 'check', rev: this.rev, digest }, conn);
            }
        }
    }

    private broadcast(msg: ServerMessage, except?: Connection): void {
        for (const m of this.members.values()) if (m.conn !== except) m.conn.send(msg);
    }

    private reject(m: Member, seq: number, code: RejectCode, msg: string): void {
        this.rejected(m, seq, code, msg);
    }

    /**
     * `reject`; what `Connection.send` answered: false when the reject was not handed to a transport (REQ-S154), a thenable
     * when that is known once it settles (R15P-A2, the hub's answer for a transport whose `send` returns a promise)
     */
    private rejected(m: Member, seq: number, code: RejectCode, msg: string): unknown {
        this.event({ type: 'reject', unit: this.unit, client: m.client, seq, code, msg });
        return m.conn.send({ type: 'reject', seq, code, msg });
    }

    /**
     * REQ-S154 (round 14, R14P-A2; round 15, R15P-A2): the ledger is told that the refusal reached the author's connection
     * once `Connection.send` answered something other than false, and, if the answer may be a thenable, once it is
     * fulfilled with something other than false (by 05 REQ-P57's rule, `settle`): a rejection is a send that failed
     * (REQ-S155). Round 17 (R17P-A2): with the number the verdict gave that refusal, read when it was given
     */
    private told(m: Member, seq: number, refusal: number | undefined, answer: unknown): void {
        const guard = this.opts.appendGuard;
        if (answer === false || !guard?.told) return;
        const client = m.client;
        if (answer === null || (typeof answer !== 'object' && typeof answer !== 'function')) return guard.told(client, seq, refusal);
        void settle(() => answer).then((r) => {
            // after the step that sent it: nothing it throws may go unhandled
            if ('value' in r && r.value !== false) quietly(() => guard.told?.(client, seq, refusal));
        });
    }

    /** The submit pipeline (spec 06 §3.10, REQ-S6). Either the changeset is committed whole, or nothing changes. */
    private async submit(m: Member, msg: Submit): Promise<void> {
        const { seq } = msg;
        // 1. REQ-P4: a changeset is committed at most once. The same seq again gets the same answer;
        //    an older one is a stray copy and is dropped.
        const last = this.seqs.get(m.client);
        // REQ-S130 (round 11, R11P-A2): a changeset the log holds whose append failed (06 REQ-S21) has its record in the
        // ledger forgotten: it no longer answers REQ-S125 for the client's next changeset
        if (last && seq <= last[0]) this.opts.appendGuard?.known?.(m.client, seq);
        if (last && seq === last[0]) {
            m.conn.send({ type: 'ack', seq, rev: last[1], h: last[2] });
            return;
        }
        if (last && seq < last[0]) return;
        // 1c. REQ-S44: after a failed append the changeset, and while the storage looks down the whole document,
        //     waits before anything is tried again; only the author is sent away meanwhile. One the storage kept
        //     refusing while it stored others is refused for good (R3P-9). A probe is asked for here and made just
        //     before the append (step 6b), so that nothing refused before it ever costs a snapshot (R5P-B1).
        //     REQ-S169 (round 15): not a reader's, which can never be appended (step 2 refuses it): sent away by the
        //     ledger, a reader would be waiting for the document's turn (REQ-S168) and, never tried, first in it
        // REQ-S154 point 1 (round 17, R17P-A2): a refusal comes with its number, which `told` hands back
        const out: Refusal = {};
        const verdict = m.identity.role === 'writer' ? (this.opts.appendGuard?.verdict(m.client, seq, m.identity.user, out) ?? 'go') : 'go';
        if (verdict === 'refuse') {
            // REQ-S154 (round 14, R14P-A2): its record may make room for another once the refusal has reached the author
            const refusal = typeof out.refusal === 'number' ? out.refusal : undefined;
            this.told(m, seq, refusal, this.rejected(m, seq, 'UNSTORABLE', 'the storage keeps refusing this changeset'));
            return;
        }
        if (verdict === 'wait') return this.sendAway(m, 'this changeset could not be stored; try again later');
        // 2. permission
        if (m.identity.role !== 'writer') return this.reject(m, seq, 'FORBIDDEN', 'this connection is read-only');
        // 2b. REQ-S83 (R7P-B5): no revision past the last one a frame can carry (05 REQ-P41): the next is refused, and
        //     the document stays open for reading
        if (!isCount(this.rev + 1)) return this.reject(m, seq, 'TOO_LARGE', 'the document has as many revisions as a frame can count');
        // 3. shape and size
        if (msg.ops.length > this.limits.MAX_OPS_PER_CHANGESET) return this.reject(m, seq, 'TOO_LARGE', 'too many operations');
        const malformed = validateOps(msg.ops);
        if (malformed) return this.reject(m, seq, 'INVALID', malformed);
        if (msg.ops.some((o) => (o.t === 'exclusive' && !this.caps.exclusive) || (o.t === 'opaque' && !this.caps.families.includes(o.family)))) {
            return this.reject(m, seq, 'UNSUPPORTED', 'this kind of change is not available in a shared document');
        }
        let cells = 0;
        for (const op of msg.ops) cells += cellCount(op);
        if (cells > this.limits.MAX_CELLS_PER_CHANGESET) return this.reject(m, seq, 'TOO_LARGE', 'too many cells');
        // 4. base
        if (msg.base > this.rev) return this.reject(m, seq, 'INVALID', 'base is ahead of the server');
        // A wider log after restart cannot restore the seqs pruned from the snapshot (REQ-S12).
        if (msg.base < this.forgot || msg.base < this.floor || this.rev - msg.base > this.limits.MAX_BEHIND) return this.reject(m, seq, 'TOO_OLD', 'base is too far behind');
        // 5. REQ-S1: transform against everything committed after base, the author's own entries included
        let ops: Op[] = msg.ops;
        if (msg.base < this.rev) {
            // REQ-P25: metered while it runs, every pair charged before its work (REQ-P34); the meter alone decides,
            // there is no estimate before it (R6 meter fix: none is a lower bound of what the meter charges, REQ-P35)
            const concurrent: Op[] = [];
            for (let i = msg.base - this.floor; i < this.log.length; i++) for (const op of this.log[i]!.ops) concurrent.push(op);
            const r = transformSeq(concurrent, ops, this.limits.MAX_TRANSFORM_WORK);
            if (r.exceeded) return this.reject(m, seq, 'TOO_OLD', 'too much work to transform over what has changed since base');
            if (r.conflict) return this.reject(m, seq, 'CONFLICT', `${r.conflict.rule}: ${r.conflict.reason}`);
            ops = r.B1;
        }
        // REQ-P26: what the others will apply and transform against is bounded too (a transform may split operations)
        if (ops.length > this.limits.MAX_OPS_PER_ENTRY) return this.reject(m, seq, 'TOO_LARGE', 'too many operations after the transform');
        // REQ-P27: and so is its size. A transform may make an operation larger too (T-M2 puts the merges of the
        //     other side that it displaces into it), and no entry is stored or sent that is larger than a frame (R4P-A5)
        const entry: Entry = { rev: this.rev + 1, client: m.client, seq, user: m.identity.user, ops, h: chainHash(this.h, m.client, seq, ops) };
        // REQ-S151: the entry's text, written once: its size here, and the text of the `op` frame of step 9
        const text = JSON.stringify(entry);
        const size = text.length;
        // (a hub's room checks against the frames the hub admits, R5P-A3; one that was not transformed is just too large)
        if (size > this.limits.MAX_FRAME_CHARS) return this.reject(m, seq, 'TOO_LARGE', ops === msg.ops ? 'too large as an entry' : 'too large after the transform');
        // 6. valid where it lands, applied to a copy
        const applied = tryApplyOps(this.model, ops, limitCheck);
        if (!applied.ok) return this.reject(m, seq, 'APPLY_FAILED', `operation ${applied.index} (${ops[applied.index]!.t}): ${applied.why}`);
        // 6b. REQ-S44: the probe step 1c asked for, now that nothing but the storage can refuse the changeset
        if (verdict === 'probe' && !(await this.probe(m))) return;
        // 7. REQ-S2: durable before anyone hears of it. A changeset that transformed to nothing is committed too.
        // REQ-S124 (round 10): through `settle` (05 REQ-P51): a synchronous throw is a failure as a rejection is, and a
        // promise a thenable's `then` returns is handled
        const stored = await waitFor(this.opts.appendGuard, () => this.storage.append(this.unit, entry));
        if ('error' in stored) {
            // what the storage holds is now unknown: stop, and let the next join find out from the storage itself
            const e = stored.error;
            this.opts.appendGuard?.failed(m.client, seq, asksForReload(e), m.identity.user);
            this.fail(`append failed: ${reasonOf(e)}`, 'UNAVAILABLE', true);
            return;
        }
        this.opts.appendGuard?.stored(m.client, seq, m.identity.user);
        // 8. commit
        this.model = applied.book;
        this.rev = entry.rev;
        this.h = entry.h;
        this.remember(entry, size);
        this.unsnapshotted += this.sizes.at(-1)!;
        this.trimLog();
        this.seqs.set(m.client, [seq, entry.rev, entry.h]);
        this.event({ type: 'commit', unit: this.unit, rev: entry.rev, client: m.client, ops: ops.length });
        // 9. REQ-P1: every connection hears of revisions in order; the author gets an ack instead of the operations.
        //    REQ-S151 (round 13, R13P-A1): one frame for all of them, its text the entry's of step 5e with the type in
        //    front (what JSON.stringify writes for `{ type: 'op', ...entry }`), not written again for each member
        const frame: ServerMessage = { type: 'op', ...entry };
        texts.set(frame, `{"type":"op",${text.slice(1)}`);
        for (const other of this.members.values()) {
            if (other.conn === m.conn) other.conn.send({ type: 'ack', seq, rev: entry.rev, h: entry.h });
            else other.conn.send(frame);
        }
        // 10. now and then: a snapshot, and a digest for clients to compare themselves with (REQ-G1). Also when
        //     what was committed since the last one is large: a load replays it all in memory (REQ-S42).
        if (this.rev - this.lastSnapshotRev >= this.limits.SNAPSHOT_EVERY || this.unsnapshotted > this.limits.SNAPSHOT_CHARS) await this.snapshot();
    }

    /**
     * REQ-S44: the storage of this document looks down (R5P-A2), or this changeset failed MAX_APPEND_FAILURES times
     * with nothing stored in between (R4P-A3). Before it is tried, find out whether the storage stores anything at
     * all: store a snapshot of the current state (`snapshot` tells the ledger how that went). Refused too, the storage
     * looks down: only the author is sent away, the room goes on, and the document's wait doubles. Stored, the
     * changeset is tried; a failure now counts against it. Resolves to whether the submit goes on.
     */
    private async probe(m: Member): Promise<boolean> {
        const ok = await this.snapshot('probe snapshot', true);
        if (this.failed || this.members.get(m.conn) !== m) return false;
        if (!ok) {
            // REQ-S177 (round 16, A's QA1): sent away without a verdict that said `wait`: waiting for the turn all the same
            this.opts.appendGuard?.away?.(m.identity.user);
            this.sendAway(m, 'the storage is unavailable; try again later');
        }
        return ok;
    }

    /** Send a member away for now (UNAVAILABLE): it reconnects later. The others stay. */
    private sendAway(m: Member, msg: string): void {
        this.members.delete(m.conn);
        m.conn.send({ type: 'error', code: 'UNAVAILABLE', msg, fatal: false });
        m.conn.close();
        this.broadcast({ type: 'presence', client: m.client, user: m.identity.user, leave: true });
    }

    /**
     * Store a snapshot, announce its digest, and let go of log entries older than MAX_BEHIND. Runs on the queue.
     * Resolves to whether the storage took it; a refusal is reported as an error event that names `what`, and one
     * that asks for the document to be loaded again stops the room (REQ-S57). Either way the ledger hears of it.
     */
    private snapshot(what = 'snapshot', probe = false): Promise<boolean> {
        if (this.failed) return Promise.resolve(false);
        const rev = this.rev;
        const seqs: StoredSnapshot['seqs'] = {};
        const live = new Set([...this.members.values()].map((m) => m.client));
        for (const [client, v] of this.seqs) {
            // A client that is gone and whose last changeset is out of reach can no longer resend it. It may
            // still come back and ask what became of it: `forgot` tells it that the server no longer knows.
            if (!live.has(client) && v[1] < rev - this.limits.MAX_BEHIND) {
                this.seqs.delete(client);
                this.forgot = Math.max(this.forgot, rev - this.limits.MAX_BEHIND);
            } else seqs[client] = v;
        }
        this.broadcast({ type: 'check', rev, digest: this.digest() });
        this.unsnapshotted = 0;
        // REQ-S124 (round 10, R10P-B5): through `settle` (05 REQ-P51): a `saveSnapshot` that throws instead of returning a
        // rejected promise threw here, outside any handler, and the room stopped with INTERNAL after the changeset had been
        // acknowledged (REQ-S10 says a snapshot that cannot be stored stops nothing)
        return waitFor(this.opts.appendGuard, () => this.storage.saveSnapshot(this.unit, { rev, h: this.h, g: this.genesis, data: bookToJson(this.model), seqs, forgot: this.forgot })).then((r) => {
            if ('value' in r) {
                this.lastSnapshotRev = rev;
                this.dropLog(Math.max(this.floor, rev - this.limits.MAX_BEHIND));
                this.opts.appendGuard?.snapshot('stored', probe);
                this.event({ type: 'snapshot', unit: this.unit, rev });
                return true;
            }
            const e = r.error;
            // the log is intact, so nothing is lost; try again after the next interval
            this.lastSnapshotRev = rev;
            const reload = asksForReload(e);
            this.opts.appendGuard?.snapshot(reload ? 'reload' : 'refused', probe);
            this.event({ type: 'error', unit: this.unit, msg: `${what} failed: ${reasonOf(e)}` });
            // REQ-S57: the storage takes nothing more for this document until it is loaded again
            if (reload) this.fail(`${what} failed: ${reasonOf(e)}`, 'UNAVAILABLE');
            return false;
        });
    }

    /**
     * Snapshot if there is anything new; for unloading an idle document. Not while the document is down (06 REQ-S101,
     * R9P-A3, A4): the log holds everything the room has (REQ-S2), the storage refuses writes, and a refusal with the
     * mark stopped a room a writer had joined again meanwhile; asked on the queue, after what was before it.
     */
    flush(): Promise<void> {
        return this.enqueue(async () => {
            if (!this.failed && this.rev > this.lastSnapshotRev && !this.opts.appendGuard?.down?.()) await this.snapshot();
        });
    }
}
