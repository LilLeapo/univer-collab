/**
 * Durable state of a document (spec 06 §4–§6): an append-only log of committed changesets plus a snapshot.
 * REQ-S3: the log is the source of truth; a snapshot is a shortcut that must equal the replayed log.
 */
import type { JsonObject } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { BigIntStats, Stats } from 'node:fs';
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { attempt, hasKeyWithBackslash, isId, shownValue } from '@univer-collab/protocol';
import { dirname, join } from 'node:path';
import { handleRejection, observe } from './room';

export interface StoredSnapshot {
    rev: number;
    /** history hash at `rev` */
    h: string;
    /** history hash at revision 0: where the document started */
    g: string;
    /** `bookToJson` of the model at `rev` */
    data: JsonObject;
    /** last committed changeset of each client at `rev`: client -> [seq, rev, h] */
    seqs: Record<string, [number, number, string]>;
    /** last changesets committed below this revision may be missing from `seqs` (absent: 0) */
    forgot?: number;
}

/** entries a storage keeps (at most) behind a snapshot, for clients that reconnect a little behind */
export const TAIL_KEPT = 6000;
/** bytes of log a file storage keeps (at most) behind a snapshot, and hands out as `tail` */
export const TAIL_BYTES_KEPT = 32 * 1024 * 1024;

export interface Storage {
    /**
     * The stored snapshot and every entry after it, in order. Null when the document does not exist.
     * `tail`: the entries up to the snapshot that the storage still has (the most recent ones, in order,
     * ending at the snapshot revision). They let clients that are a little behind continue after a restart;
     * a storage that does not keep them leaves it out.
     */
    load(unit: string): Promise<{ snapshot: StoredSnapshot; entries: Entry[]; tail?: Entry[] } | null>;
    /**
     * Create a document from its initial state. Fails when it exists. Durable when it resolves. A snapshot whose
     * revision is not a whole number from 0 up is refused (REQ-S54).
     */
    create(unit: string, snapshot: StoredSnapshot): Promise<void>;
    /**
     * Append one entry; entries arrive in revision order. The entry must be durable when the promise
     * resolves; if it rejects, a later `load` may or may not include it, but never a part of it (REQ-S21).
     * An entry whose revision is not a whole number from 0 up is refused (REQ-S54).
     */
    append(unit: string, entry: Entry): Promise<void>;
    /**
     * Replace the snapshot. A failure must leave the previous snapshot and the log usable. A snapshot of a
     * revision the log has not reached is refused (REQ-S36): it could only come from somebody who holds a
     * history this storage does not have. So is one older than the snapshot stored, and one whose revision is
     * not a whole number from 0 up (REQ-S54).
     */
    saveSnapshot(unit: string, snapshot: StoredSnapshot): Promise<void>;
}

const isRev = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
/** how a revision that is none is named in a message */
const shown = (x: unknown): string => (typeof x === 'number' ? String(x) : typeof x);

/** REQ-S54: a snapshot whose revision is not a whole number from 0 up is refused before anything else is looked at. */
function checkSnapshot(unit: string, snapshot: StoredSnapshot): void {
    const rev = (snapshot as Partial<StoredSnapshot> | null | undefined)?.rev;
    if (!isRev(rev)) throw new Error(`snapshot of ${unit} has no valid revision: ${shown(rev)}`);
}

/** REQ-S54: the same for an entry. */
function checkEntry(unit: string, entry: Entry): void {
    const rev = (entry as Partial<Entry> | null | undefined)?.rev;
    if (!isRev(rev)) throw new Error(`entry for ${unit} has no valid revision: ${shown(rev)}`);
}

/**
 * REQ-S24: the name of a document's directory: the id with every capital letter, underscore and dot written as an
 * underscore and one more character. No two ids share a name, also where the file system ignores the case of letters
 * (R4S-2), and no id names `.`, `..` or anything outside the root. An id that has none (not a string of the grammar,
 * or one whose name would be longer than a directory's can be) is refused before anything else is looked at.
 */
function dirName(unit: string): string {
    if (typeof unit !== 'string' || !/^[\w.-]{1,128}$/.test(unit)) throw new Error('invalid document id');
    const name = unit.replace(/[A-Z_.]/g, (c) => (c === '_' ? '__' : c === '.' ? '_-' : `_${c.toLowerCase()}`));
    // the longest name a directory can have: only 128 characters none of which stands for itself are longer
    if (name.length > 255) throw new Error('invalid document id');
    return name;
}

/**
 * REQ-S64 (R4T-F2): a text the storage parses is only taken when it gives itself back. On some Node versions
 * (seen on v24.13.0) `JSON.parse`, once an object exists (parsed, or written as a literal) with a key that holds a
 * backslash, may give a later escaped key in the same place of another object as that earlier key; values are not
 * affected. A text without a backslash has no escaped key, so only one with a backslash is checked: what was
 * parsed, written out again the way the storage wrote it (`write`), must be the text. So the storage's own texts
 * always pass.
 */
/**
 * R15SB-3 (REQ-S24, 06 §5, LIM-100): the document ids `MemoryStorage` takes are the protocol's (05 `isId`: a string of
 * 1 to MAX_ID_LENGTH characters, every id a hub hands a storage), not only those `FileStorage` has a directory name
 * for: the tests over it reach every id a session may send (the largest hello, R8P-B7). Anything else throws `invalid
 * document id` before anything else is looked at, as in `FileStorage`.
 */
function memoryId(unit: unknown): void {
    if (!isId(unit)) throw new Error('invalid document id');
}

const readsBack = (text: string, parsed: unknown, write: (value: unknown) => string = JSON.stringify): boolean => !text.includes('\\') || write(parsed) === text;

/** The error of a text that does not give itself back (REQ-S64): not damaged (the bytes are right), but not read either. */
const unreadable = (what: string): Error =>
    new Error(`${what} cannot be read back: JSON.parse of it, written out again, is not what it says (R4T-F2, LIM-49); nothing is handed out`);

/**
 * REQ-S67 (LIM-50): whether a JSON text has an object key that, decoded, holds a backslash (05 REQ-P29). No
 * document of this version has one (02 REQ-M41); one written under OT_VERSION 3, or by other means, may. Such a text
 * is not parsed: on Node 24 (V8 13.6) the object it builds makes JSON.parse misread a later escaped key in that place,
 * in the whole process (LIM-46). JSON writes a backslash in a string as `\\` or `\u005c` (`\u005C`): a text with
 * neither has no such key, and is not scanned. Other escapes (a quote, a line break) are common in documents; the
 * scan costs about as much as the parse, the test for those two spellings a sixth of it (REQ-S67).
 */
const WRITES_BACKSLASH = /\\\\|\\u005[cC]/;
const keyWithBackslash = (text: string): boolean => text.includes('\\') && WRITES_BACKSLASH.test(text) && hasKeyWithBackslash(text);

/** The error of a stored text with such a key (REQ-S67): neither damaged nor misread, and not parsed at all. */
const keyed = (what: string): Error =>
    new Error(`${what} has a key with a backslash, which no document of this version holds (02 REQ-M41): it is not parsed (REQ-S67, LIM-50); nothing is handed out`);

/**
 * The text of a stored snapshot, as both storages read it (REQ-S27 step 2, REQ-S115; R11SA-5, R11SB-3): one with a key
 * with a backslash is not parsed (REQ-S67); one that is no JSON, or no object whose `rev` is a whole number from 0
 * up, is a corrupt snapshot; one that does not give itself back is not handed out (REQ-S64).
 */
function snapshotOf(text: string, unit: string): StoredSnapshot {
    if (keyWithBackslash(text)) throw keyed(`the snapshot of ${unit}`);
    let snapshot: unknown;
    try {
        snapshot = JSON.parse(text);
    } catch {
        throw new Error(`corrupt snapshot for ${unit}`);
    }
    if (typeof snapshot !== 'object' || snapshot === null || !isRev((snapshot as { rev?: unknown }).rev)) throw new Error(`corrupt snapshot for ${unit}`);
    if (!readsBack(text, snapshot)) throw unreadable(`the snapshot of ${unit}`);
    return snapshot as StoredSnapshot;
}

/** What the storage would not read back (REQ-S67) it does not write either: its own texts always load. */
const unwritable = (what: string): Error => new Error(`${what} has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written`);

/**
 * For tests: everything in this process. Each entry is kept as the line `FileStorage.append` writes for it (REQ-S53:
 * the revision first), so both storages hand out the same entries, keys in the same order (R7SB-7). Its texts come
 * from objects this process had, or from `restore`. It refuses a key with a backslash as `FileStorage` does (REQ-S67,
 * §5; the storage record's departure 1): not written, and a text put back by `restore` that has one is not parsed; a test that needs a storage
 * handing out such a key builds a `Storage` of its own, from objects never parsed. R10SA-4 (REQ-S115): a line put
 * back by `restore` is read by the rules `FileStorage` reads a line of its log by (`entryOf`): one the storage never
 * writes (its revision not first, a second `"rev"`, no JSON) is a corrupt log here too. What a history put back as a
 * whole holds (a gap, a log that does not reach the snapshot) is left to the room (06 §5, LIM-100). R15SB-3 (REQ-S24,
 * §5, LIM-100): it takes the protocol's document ids (`memoryId`), more than `FileStorage` takes, and throws `invalid
 * document id` first for anything else.
 */
export class MemoryStorage implements Storage {
    /**
     * `at`: the revision of the snapshot stored; `last`: of the last entry, or of the snapshot when no entry follows it;
     * `unread`: put back by `restore` and not judged since (R12SB-3)
     */
    private readonly docs = new Map<string, { snapshot: string; at: number; entries: string[]; last: number; unread?: boolean }>();
    /** how many entries are kept once a snapshot covers them */
    keepTail = TAIL_KEPT;
    /** test hooks */
    failNextAppend = false;
    failNextSnapshot = false;
    appends = 0;

    async load(unit: string) {
        // R15SB-3 (REQ-S24, §5, LIM-100): what is no id of the protocol is refused, before anything else is looked at
        memoryId(unit);
        const d = this.docs.get(unit);
        if (!d) return null;
        const { snapshot, all } = MemoryStorage.judged(unit, d);
        d.unread = false;
        return { snapshot, entries: all.filter((e) => e.rev > snapshot.rev), tail: all.filter((e) => e.rev <= snapshot.rev) };
    }

    /** A document read as FileStorage reads its files: what is no snapshot, or no entry, is thrown (REQ-S115). */
    private static judged(unit: string, d: { snapshot: string; entries: string[] }): { snapshot: StoredSnapshot; all: Entry[] } {
        // R11SA-5, R11SB-3 (REQ-S115): as FileStorage reads its snapshot file
        const snapshot = snapshotOf(d.snapshot, unit);
        const all = d.entries.map((text, i) => {
            // R10SA-4 (REQ-S115): as FileStorage reads a line of its log; R13SB-3 (LIM-100): and says so in its words,
            // but for the unit of the position (an entry, not a byte)
            const e = entryOf(text);
            if (!e) throw new Error(`corrupt log for ${unit} at entry ${i}`);
            if (e === KEYED) throw keyed(`the line of the log of ${unit} at entry ${i}`);
            if (e === UNREADABLE) throw unreadable(`the line of the log of ${unit} at entry ${i}`);
            return e;
        });
        return { snapshot, all };
    }

    /**
     * R12SB-3 (REQ-S115): a document put back by `restore` is judged before the first write to it, as FileStorage
     * reads a document it does not remember before it writes to it: a write to one that is no document fails, and
     * changes nothing (an append is not put after a damaged log, a damaged snapshot is not replaced by a good one).
     */
    private readBeforeWrite(unit: string, d: { snapshot: string; entries: string[]; unread?: boolean }): void {
        if (d.unread !== true) return;
        MemoryStorage.judged(unit, d);
        d.unread = false;
    }

    async create(unit: string, snapshot: StoredSnapshot) {
        memoryId(unit);
        checkSnapshot(unit, snapshot);
        const text = JSON.stringify(snapshot);
        if (keyWithBackslash(text)) throw unwritable(`the snapshot of ${unit}`);
        if (this.docs.has(unit)) throw new Error(`document ${unit} exists`);
        this.docs.set(unit, { snapshot: text, at: snapshot.rev, entries: [], last: snapshot.rev });
    }

    async append(unit: string, entry: Entry) {
        memoryId(unit);
        checkEntry(unit, entry);
        // R13SB-3 (LIM-100): the arguments first, as FileStorage checks them, before the document is looked for
        const text = lineText(entry);
        if (keyWithBackslash(text)) throw unwritable(`the entry of ${unit} at revision ${entry.rev}`);
        if (this.failNextAppend) {
            this.failNextAppend = false;
            throw new Error('storage unavailable');
        }
        const d = this.docs.get(unit);
        if (!d) throw new Error(`document ${unit} not found`);
        this.readBeforeWrite(unit, d);
        if (entry.rev !== d.last + 1) throw new Error(`log gap for ${unit}: have ${d.last}, got ${entry.rev}`);
        d.entries.push(text);
        d.last = entry.rev;
        this.appends++;
    }

    async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
        memoryId(unit);
        checkSnapshot(unit, snapshot);
        // R13SB-3 (LIM-100): the arguments first, as FileStorage checks them, before the document is looked for
        const text = JSON.stringify(snapshot);
        if (keyWithBackslash(text)) throw unwritable(`the snapshot of ${unit}`);
        if (this.failNextSnapshot) {
            this.failNextSnapshot = false;
            throw new Error('storage unavailable');
        }
        const d = this.docs.get(unit);
        if (!d) throw new Error(`document ${unit} not found`);
        this.readBeforeWrite(unit, d);
        if (snapshot.rev > d.last) throw new Error(`snapshot of ${unit} at ${snapshot.rev} is beyond the log, which ends at ${d.last}`);
        if (snapshot.rev < d.at) throw new Error(`snapshot of ${unit} at ${snapshot.rev} is older than the stored one at ${d.at}`);
        // Only the revision is read, from the beginning of the line `append` keeps (REQ-S53), without parsing the
        // line. A text put back by `restore` that does not begin so is no entry, as in FileStorage's log (R10SA-4,
        // REQ-S115): its revision is not guessed, and nothing is changed.
        const revs = d.entries.map((e, i) => {
            const rev = revAtStart(e);
            if (Number.isNaN(rev)) throw new Error(`corrupt log for ${unit} at entry ${i}`);
            return rev;
        });
        const kept = d.entries.filter((_e, i) => revs[i]! > snapshot.rev - this.keepTail);
        d.snapshot = text;
        d.at = snapshot.rev;
        d.entries = kept;
    }

    /** test hooks: a copy of a document as it is now, and putting such a copy back (a restore from a backup) */
    backup(unit: string): unknown {
        const d = this.docs.get(unit)!;
        return { snapshot: d.snapshot, at: d.at, entries: [...d.entries], last: d.last };
    }

    restore(unit: string, copy: unknown): void {
        const c = copy as { snapshot: string; at?: number; entries: string[]; last: number };
        // a copy without the revision of its snapshot: it is read from the snapshot, which is not parsed when it has a key with a backslash (REQ-S67, R9SA-4)
        if (c.at === undefined && keyWithBackslash(c.snapshot)) throw keyed(`the snapshot of ${unit} put back`);
        let at = c.at;
        if (at === undefined) {
            try {
                at = snapshotOf(c.snapshot, unit).rev;
            } catch {
                // R11SA-5 (REQ-S115): a text that is no snapshot is put back all the same, and refused when it is loaded
                at = Number.NaN;
            }
        }
        this.docs.set(unit, { snapshot: c.snapshot, at, entries: [...c.entries], last: c.last, unread: true });
    }
}

/**
 * One directory per document: `snapshot.json` and `log.jsonl` (one entry per line).
 * Appends are written and fsynced before they resolve. A line that was cut short by a crash is dropped when the
 * document is loaded, since its changeset was never acknowledged. For one server process per document (LIM-10).
 */
export interface FileStorageOptions {
    /** false: do not wait for the disk (tests) */
    fsync?: boolean;
    /**
     * When a snapshot is stored and the log is larger than this many bytes, the log is rewritten without the
     * entries the snapshot makes unnecessary (all but the tail kept behind it, see `keepTail` and
     * `keepTailBytes`). Default 64 MiB. `Infinity` keeps the whole history; the log then grows without bound
     * (LIM-16).
     */
    compactAboveBytes?: number;
    /**
     * Entries kept behind a snapshot when the log is rewritten, and returned as `tail`. Default `TAIL_KEPT`.
     * `Infinity`: as many as `keepTailBytes` allows.
     */
    keepTail?: number;
    /**
     * Bytes of log kept behind a snapshot when the log is rewritten, and returned as `tail`: of the last
     * `keepTail` entries only as many of the most recent ones as fit (REQ-S35). Default `TAIL_BYTES_KEPT`.
     * Keep it well below `compactAboveBytes`, or every snapshot rewrites the log.
     */
    keepTailBytes?: number;
    /** The log is read and copied in pieces of this many bytes, never as a whole (REQ-S38). Default 1 MiB. */
    chunkBytes?: number;
    /**
     * Something about a document the operator should know, although the document could be opened (REQ-S27,
     * REQ-S37). R16SA-2 (REQ-S174): called once what it tells is done (the log set aside, a new one made), so that it
     * tells only what is true; when it throws, the load fails, what was done is undone as far as that goes (nothing
     * is cut either, R6SA-4), and the next load tells again. Also called from the load that an append or a snapshot
     * of a document not remembered implies. R10SB-1 (REQ-S111): what it returns is not
     * awaited; a thenable it returns gets a handler for its rejection, which drops it (an `async` notice whose
     * logging fails must not end the process with an unhandled rejection).
     *
     * R12SA-2, R12SA-3, R12SA-6 (REQ-S139): also told when something at the name of a temporary file cannot be taken
     * away (a directory; a file the system will not let go of; R13SA-3, QA2 of round 13: one put there again after
     * it was taken away), or after a snapshot was stored, when the log could not be shortened, or was shortened with
     * an error on the way (R13SA-4, REQ-S140); there, what it throws changes nothing. R13SA-3, R13SB-5: each cause
     * once per document from one `load` (or `create`) of it to the next, whatever the storage forgets meanwhile.
     */
    onNotice?: (unit: string, message: string) => unknown;
    /**
     * Documents of which the storage remembers where their log ends, so that a write need not read the log
     * first (REQ-S39). Beyond it the one that was written longest ago is forgotten, and read from the disk again
     * when it is next written. Default 65 536.
     */
    maxRemembered?: number;
}

/**
 * What a storage remembers of a document's log between two calls. It holds no descriptor: the log is opened for
 * each call and closed before the call returns (REQ-S39).
 */
interface KnownLog {
    /** revision of the last entry, or of the snapshot when no entry follows it */
    last: number;
    /** revision before the first entry in the file (`last` when the file is empty): no snapshot may be older */
    floor: number;
    /** bytes in the file after the last thing this storage did to it */
    size: number;
    /** which file it was, and when it was last written: what `log.jsonl` must still be when it is opened again (REQ-S36) */
    dev: bigint;
    ino: bigint;
    mtimeNs: bigint;
    /** revision of the snapshot this storage last stored or read: no older one is stored (REQ-S54) */
    snap: number;
    /** R18SB-1 (REQ-S182): which file that snapshot is (`fileKey`): the one this storage read, made or stored last */
    snapKey: string;
    /**
     * The tidy fix (R19SA-1, REQ-S182): a file this storage wrote as the snapshot whose rename reported an error, and the
     * look at the name after it failed: it may be the snapshot too, and is listed with `snapKey` until the next is stored
     */
    snapMaybe?: string;
    /** a rename in the directory of the document may not be durable: the directory is synced before anything more is written (REQ-S51) */
    unsynced: boolean;
    /**
     * R12SA-1 (REQ-S140): after a shortening of the log that failed, it is not tried again before the log is longer
     * than this (by `compactAboveBytes` more), or the document is loaded again
     */
    shortenAbove?: number;
}

/**
 * A document whose log was found changed behind this storage (REQ-S52): why, until it is loaded again. The tidy fix
 * (R19SA-1, R19SB-5, REQ-S182): with the snapshot the record before it had, still listed (`snaps`)
 */
interface Refused {
    refused: string;
    snapKey?: string;
    snapMaybe?: string;
}

/**
 * The tidy fix (R19SA-1, R19SB-5, REQ-S182): a document whose log is no longer known after a failure (an append whose
 * write or fsync failed, REQ-S25 step 5; a shortening of which it is not known what is at the log's name, REQ-S149): it
 * is read from the disk again before it is used, as one forgotten; its snapshot stays listed until then
 */
interface Stale {
    stale: true;
    snapKey: string;
    snapMaybe?: string;
}

type Known = KnownLog | Refused | Stale;

/** a record that knows the log (neither refused nor stale) */
const isLog = (known: Known): known is KnownLog => !('refused' in known) && !('stale' in known);

/** The tidy fix (R19SA-1, REQ-S182): the files a record lists as its document's snapshot (at most two) */
const snapKeysOf = (known: Known): string[] => [known.snapKey, known.snapMaybe].filter((k): k is string => k !== undefined);

/** Errors that mean there is no such file (REQ-S50): a name that is not there, or a part of the path that is not a directory. */
function absent(e: unknown): boolean {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
}

/** What is at `path`, or null when nothing is (REQ-S50). Any other failure to look is thrown: it does not mean "nothing". */
function lookUp(path: string): Stats | null {
    try {
        return statSync(path);
    } catch (e) {
        if (absent(e)) return null;
        throw e;
    }
}

/**
 * R13SA-2 (REQ-S148): what is at `path` itself, a symbolic link there not followed, or null when nothing is (REQ-S50).
 * Any other failure to look is thrown.
 */
function lookAt(path: string): Stats | null {
    try {
        return lstatSync(path);
    } catch (e) {
        if (absent(e)) return null;
        throw e;
    }
}

/** R13SA-2 (REQ-S148): a symbolic link at a document's directory or at one of its files, which the storage does not follow */
const LINKED = (path: string, what: string, outcome: string): string =>
    `a symbolic link is at ${path}, ${what}: it is not followed, and ${outcome} (REQ-S148, LIM-114)`;

/**
 * R14SA-2 (REQ-S113): what kind of thing is at a name where a regular file of a document belongs, and is not that,
 * said in words.
 */
function kindOf(st: Stats | BigIntStats): string {
    if (st.isFIFO()) return 'a FIFO (named pipe)';
    if (st.isSocket()) return 'a socket';
    if (st.isDirectory()) return 'a directory';
    if (st.isSymbolicLink()) return 'a symbolic link';
    return st.isCharacterDevice() || st.isBlockDevice() ? 'a device' : 'something that is no file';
}

/** R14SA-2 (REQ-S113): something that is no regular file at a name where a file of a document belongs */
const NOT_A_FILE = (kind: string, path: string, what: string, outcome: string): string =>
    `${kind} is at ${path}, ${what}: it is no regular file, and is neither read nor written; ${outcome} (REQ-S113, LIM-114)`;

/**
 * R14SA-2 (REQ-S113): after an open of `path` failed with something else than "no such file" (REQ-S50), what is there
 * when it is no regular file (a socket: `EOPNOTSUPP`; a directory opened to be written: `EISDIR`; a FIFO opened to be
 * written while nobody reads it: `ENXIO`); undefined when a regular file is there, whose failure says nothing about it
 * (descriptors used up, R6SA-3), or nothing any more. R17SB-1 (REQ-S174 point 1): the look is a step after a failure, the
 * open's: when it fails too, what it throws is dropped and nothing is said of the name (undefined), so that the call
 * ends with the open's failure, the first.
 */
function noFileAt(path: string): string | undefined {
    const looked: { st?: Stats } = {};
    cleanUp(() => void (looked.st = lstatSync(path, { throwIfNoEntry: false })));
    const st = looked.st;
    return st === undefined || st.isFile() ? undefined : kindOf(st);
}

/**
 * R13SA-2 (REQ-S148): open a file of a document that a load found there, never through a symbolic link at its name
 * (one put there since the look: the system's ELOOP). R14SA-2 (REQ-S113): never waiting for the other end of a FIFO
 * (`O_NONBLOCK`, which changes nothing for a regular file), and only a regular file: what is opened is looked at
 * (`fstat`) before anything is read; anything else fails the load, and nothing of it is read.
 */
function openHere(path: string, flags: number, what: string): number {
    let fd: number;
    try {
        fd = openSync(path, flags | NOFOLLOW | NONBLOCK);
    } catch (e) {
        if ((e as NodeJS.ErrnoException | null)?.code === 'ELOOP') throw new Error(LINKED(path, what, 'the document is not loaded'), { cause: e });
        const kind = absent(e) ? undefined : noFileAt(path);
        // QA3 of round 15 (REQ-S157 point 3, REQ-S148): a symbolic link found there after an open that failed otherwise
        // (descriptors used up, say) is told of as one: it is not followed
        if (kind === 'a symbolic link') throw new Error(LINKED(path, what, 'the document is not loaded'), { cause: e });
        if (kind !== undefined) throw new Error(NOT_A_FILE(kind, path, what, 'the document is not loaded'), { cause: e });
        throw e;
    }
    let file = false;
    try {
        const st = fstatSync(fd);
        file = st.isFile();
        if (!file) throw new Error(NOT_A_FILE(kindOf(st), path, what, 'the document is not loaded'));
        return fd;
    } finally {
        // R16 (REQ-S174): closed after a failure (the look that failed, or what is no regular file), which the load fails with
        if (!file) cleanUp(() => closeSync(fd));
    }
}

/**
 * R16SA-3, R16SA-5, R16SB-1, R16SB-2 (REQ-S174): a clean-up step after a step of the call failed (the close of a
 * descriptor it opened, the removal of a file it made, a change of it undone): taken all the same, and what it throws is
 * dropped. The call ends with the first failure, never with a clean-up's; a refusal of the document (REQ-S52) is one,
 * and keeps its mark (REQ-S57). The system lets go of a descriptor whose close reports an error all the same (REQ-S39
 * point 1); what a removal leaves is taken away by the next load (REQ-S27 step 7), or before the next temporary file of
 * that name is made (REQ-S113).
 */
function cleanUp(step: () => void): void {
    try {
        step();
    } catch {
        // REQ-S174: the failure being handled is the call's, and what this step leaves is the next call's
    }
}

/** REQ-S39 point 1, REQ-S174: close `fd`, once. After a failure of the call (`failed`) what the close throws is dropped; else it fails the call. */
function closeAfter(fd: number, failed: boolean): void {
    if (failed) cleanUp(() => closeSync(fd));
    else closeSync(fd);
}

/** Which file (or directory) it is: its device and inode numbers, as bigints (REQ-S66, REQ-S97). */
interface FileId {
    dev: bigint;
    ino: bigint;
}

/** R13SA-1 (REQ-S137): a file's device and inode numbers as one key */
const fileKey = (id: FileId): string => `${id.dev}:${id.ino}`;

/**
 * R13SA-3, QA2 of round 13 (REQ-S139): the errors that say what is at the name of a temporary file and keeps it from
 * being made (`obstacle`; `fresh`: something there after all); the operator is told of each by what it says.
 */
const OBSTACLES = new WeakSet<object>();

/**
 * R13SA-3 (REQ-S139): the cause an error is told by, once from one load of a document to the next: what is at the name
 * of a temporary file by what the error says; any other by its `kind` and the system's code, or else its message
 * without the numbers in it (a revision, a byte count).
 */
function causeOf(kind: string, e: unknown): string {
    if (typeof e === 'object' && e !== null && OBSTACLES.has(e)) return (e as Error).message;
    const code = (e as NodeJS.ErrnoException | null)?.code;
    return `${kind}: ${typeof code === 'string' ? code : (e instanceof Error ? e.message : String(e)).replace(/\d+/g, '#')}`;
}

/** R13SA-3 (REQ-S139): at most this many different causes are told of a document from one load of it to the next */
const MAX_CAUSES = 16;

/** R14SA-5, QA1 of round 16 (REQ-S139): the kind of cause of a temporary snapshot that cannot be made with nothing in the way */
const NO_TEMP = 'no temporary file';

/**
 * R15SA-1, R15SB-1 (REQ-S139, LIM-101): the system's codes for a temporary file that cannot be made whole (opened,
 * written, synced, closed) in a document's directory until the operator acts: a directory this process may not write
 * (`EACCES`, `EPERM`), a file system mounted read-only (`EROFS`), one that is full (`ENOSPC`) or over a quota
 * (`EDQUOT`). Any other (`EMFILE`, `ENFILE`, `EIO`, `ENOMEM`, none at all) may be gone at the next snapshot, and is the
 * call's failure only: the room's `error` event says it every time.
 */
const LASTING = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT']);

/** R15SA-3 (REQ-S37, REQ-S157 point 5): the names a log is set aside to, `<log>.before-<rev>` and `.1` to `.15` after it */
const ASIDE_NAMES = 16;

/** R15SA-3 (REQ-S37): the `i`th of those names, from 0 (`<log>.before-<rev>` itself) */
const asideName = (base: string, i: number): string => (i === 0 ? base : `${base}.${i}`);

/** Which directory (or file) is at `path` now, or null when nothing is (REQ-S50): its device and inode numbers. */
function identityOf(path: string): FileId | null {
    try {
        const { dev, ino } = statSync(path, { bigint: true });
        return { dev, ino };
    } catch (e) {
        if (absent(e)) return null;
        throw e;
    }
}

/**
 * R17SA-1, R17SA-2 (REQ-S37): whether the thing at `path` itself (a symbolic link there not followed) is the file `id`, by
 * its device and inode numbers; false when nothing is there. A look that fails is thrown.
 */
function isAt(path: string, id: FileId): boolean {
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return st !== undefined && st.dev === id.dev && st.ino === id.ino;
}

/**
 * R12SA-6 (REQ-S119, LIM-101): what is at the name of a temporary file that `unlink` could not take away (`e`), said with
 * what it is and why: a directory is never taken away by the storage; anything else the system would not let go of
 * for a reason that lasts until the operator acts (LASTING: an immutable file, a document directory this process may
 * not write, a file system mounted read-only) is named with the system's reason. Either way the call fails, nothing is
 * changed, and every snapshot (or shortening of the log) of the document fails so until the operator takes it away.
 *
 * R16SA-1 (REQ-S119, REQ-S139): null when nothing is at the name: the failure was not about something there (Linux
 * answers `EROFS` on a file system mounted read-only whether or not the name is there; an `EIO` may pass), the name is
 * free, and the exclusive create after it fails with the true cause if there is one. With something there and any
 * other code (`EIO`, `EBUSY`), the system's error itself: the call's failure only, not told (REQ-S139: it may be gone at
 * the next call). A look at the name that fails tells nothing: the code decides.
 */
function obstacle(tmp: string, e: unknown): Error | null {
    let what = 'something';
    try {
        // QA1 of round 18 (REQ-S50): "no such directory" (ENOTDIR, which Node 24's throwIfNoEntry lets through) is nothing there too
        const st = lookAt(tmp);
        if (st === null) return null;
        what = st.isDirectory() ? 'a directory' : st.isSymbolicLink() ? 'a symbolic link' : st.isFile() ? 'a file' : 'something that is no file';
    } catch {
        // what it is cannot be told: the system's reason says the rest
    }
    const reason = e instanceof Error ? e.message : String(e);
    let why: Error;
    if (what === 'a directory') why = new Error(`a directory is at ${tmp}, the name of a temporary file: it is not taken away, and nothing is changed (REQ-S119, LIM-101)`, { cause: e });
    else if (LASTING.has(String((e as NodeJS.ErrnoException | null)?.code))) why = new Error(`${what} is at ${tmp}, the name of a temporary file, and cannot be taken away (${reason}): nothing is changed, and so it is until the operator takes it away (REQ-S119, LIM-101)`, { cause: e });
    else return e instanceof Error ? e : new Error(reason);
    OBSTACLES.add(why);
    return why;
}

/**
 * What a crash left at the name of a temporary file, taken away by a load (REQ-S26, REQ-S27): null when the name is
 * free now, or when what keeps it from being taken away may pass (R16SA-1: nothing told, the next temporary file of that
 * name takes it away first, REQ-S113); else what is there that cannot be taken away (`obstacle`, R12SA-2).
 */
function clear(file: string): string | null {
    try {
        unlinkSync(file);
    } catch (e) {
        if (!absent(e)) {
            const why = obstacle(file, e);
            if (why !== null && OBSTACLES.has(why)) return why.message;
        }
    }
    return null;
}

/**
 * Remove a temporary file as far as that goes (REQ-S26); what is left is removed by the next load. With `written`,
 * only when the file at that name is that one: not a file of a directory put at the root's path since it was made
 * (REQ-S66, QA5). Without, whatever is at the name goes: only a load calls it so, for what a crash left (REQ-S27).
 */
function discard(file: string, written?: FileId): void {
    try {
        if (written) {
            const now = statSync(file, { bigint: true });
            if (now.dev !== written.dev || now.ino !== written.ino) return;
        }
        unlinkSync(file);
    } catch {
        // not there, or the disk is in trouble: the error that matters is the one being handled
    }
}

/** The line of the log that holds an entry (REQ-S53): its revision first, whatever the order of the keys of the object. */
function lineOf(entry: Entry): string {
    const { rev, ...rest } = entry;
    const more = JSON.stringify(rest);
    return `{"rev":${rev}${more === '{}' ? '}' : `,${more.slice(1)}`}\n`;
}

/** The line of `lineOf` without its line break: how `MemoryStorage` keeps an entry. */
const lineText = (entry: unknown): string => lineOf(entry as Entry).slice(0, -1);

/** How a line of the log begins (REQ-S53): `{"rev":` and the revision, followed by `,` or `}`. */
const LINE_START = /^\{"rev":(\d+)[,}]/;

/** The revision at the beginning of a line of the log (REQ-S53), or NaN when the line does not begin as an entry does. */
function revOf(line: Buffer): number {
    const m = LINE_START.exec(line.toString('latin1', 0, Math.min(line.length, 32)));
    return m ? Number(m[1]) : Number.NaN;
}

/** The same for a text (a line `MemoryStorage` keeps, a line of the log as text). */
function revAtStart(text: string): number {
    const m = LINE_START.exec(text.slice(0, 32));
    return m ? Number(m[1]) : Number.NaN;
}

/** What `entryOf` gives for a line that is an entry but does not give itself back (REQ-S64). */
const UNREADABLE = Symbol('unreadable');
/** What `entryOf` gives for a line that begins as an entry and has a key with a backslash: not parsed (REQ-S67). */
const KEYED = Symbol('keyed');

/**
 * The entry a line of the log holds, or null when it holds none (REQ-S53). Of an entry the storage only looks at
 * the revision: the one at the beginning of the line, which must also be the one JSON gives (a second "rev"
 * further on would make the two differ, R5SA-4). `UNREADABLE`: an entry that JSON.parse did not give back as the
 * line says (REQ-S64). `KEYED`: a line with a key that holds a backslash, which is not parsed (REQ-S67).
 */
function entryOf(text: string): Entry | null | typeof UNREADABLE | typeof KEYED {
    const rev = revAtStart(text);
    if (Number.isNaN(rev)) return null;
    let e: unknown;
    // looked for before JSON.parse ever sees the line (REQ-S67)
    if (keyWithBackslash(text)) return KEYED;
    try {
        e = JSON.parse(text);
    } catch {
        return null;
    }
    if (!(typeof e === 'object' && e !== null && (e as { rev?: unknown }).rev === rev && isRev(rev))) return null;
    // Written out again as `append` writes it: the revision first. `JSON.stringify` of what was parsed would put
    // a key that is an index (`"0"`) first, and an entry with one could be appended and then never loaded.
    return readsBack(text, e, (x) => lineOf(x as Entry).slice(0, -1)) ? (e as Entry) : UNREADABLE;
}

const changed = (unit: string, now: { size: bigint; mtimeNs: bigint }, known: KnownLog): string =>
    `the log of ${unit} was changed by somebody else: it has ${now.size} bytes and was last written at ${now.mtimeNs}, not the ${known.size} bytes left in it at ${known.mtimeNs}`;

/** An option that must be a number of a certain kind: refused when the storage is made, not when it is first needed (R4S-4). */
// The tidy fix (as R20P-A2 in the hub, 05 REQ-P50): the value is named by `shownValue`, which calls nothing of it (`String`
// ran a hostile value's `toString` or `Symbol.toPrimitive`, and threw that error, or a TypeError, instead of the RangeError)
function numberOption(name: string, value: unknown, fallback: number, ok: (n: number) => boolean, what: string): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !ok(value)) throw new RangeError(`FileStorage: ${name} must be ${what}, got ${shownValue(value)}`);
    return value;
}
/** A count or a number of bytes (R6SB-4): a safe integer from 0 up, as the Hub's and the transport's options, or Infinity for "no bound". */
const count = (n: number): boolean => n >= 0 && (Number.isSafeInteger(n) || n === Number.POSITIVE_INFINITY);
const COUNT = 'a whole number from 0 to 2^53 - 1, or Infinity';

/** QA4 (REQ-S138): open no symbolic link at the last part of a path (0 where the system has no such flag) */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
/**
 * R14SA-2 (REQ-S113): an open that never waits. `open(2)` of a FIFO waits for the other end, and the storage is
 * synchronous inside (§6): the whole process would stop. Nothing changes for a regular file or a directory.
 */
const NONBLOCK = constants.O_NONBLOCK ?? 0;
/** R14SA-2, QA3 of round 14 (REQ-S113): a directory opened to be synced is one, or the open fails (`ENOTDIR`) */
const DIRECTORY = constants.O_DIRECTORY ?? 0;

/** A directory this process may not read (and so cannot sync): it ends the walk of `syncLevels` (LIM-48). */
function notOurs(e: unknown): boolean {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    return code === 'EACCES' || code === 'EPERM';
}

/**
 * REQ-S57: a rejection that says the storage takes nothing more for this document until it is loaded again (the
 * refusal of REQ-S52, and the rejection that made it). An own property `reload` that is `true`.
 */
const asksReload = (e: Error): Error => Object.assign(e, { reload: true as const });

export class FileStorage implements Storage {
    /** every document that was loaded, created or written here, or refused (REQ-S52); the least recently used first */
    private readonly known = new Map<string, Known>();
    /**
     * R13SA-1 (REQ-S137): by file (`fileKey`), the document of `known` whose log it is: one look-up finds the document
     * a log belongs to, however many are remembered. Kept in step with `known` (`remember`, `drop`).
     */
    private readonly logs = new Map<string, string>();
    /**
     * R18SB-1 (REQ-S182): by file (`fileKey`), the documents of `known` whose snapshot it is (`snapKey`, `snapMaybe`): a log
     * that is one of them is not loaded, nor written. Kept in step with `known` as `logs` is (`remember`, `drop`,
     * `saveSnapshot`). The tidy fix (R19SA-1, R19SB-5): a set (two documents may have one snapshot file), and refused and
     * stale records keep theirs; at most two files per record, so at most 2 × `maxRemembered` listings.
     */
    private readonly snaps = new Map<string, Set<string>>();
    /**
     * R13SA-3, R13SB-5 (REQ-S139): by document, the causes the operator was told of since the caller last loaded or
     * created it (`causeOf`), the least recently told first; kept apart from `known`, which a document may leave and
     * come back to meanwhile, and bounded as `known` is (`maxRemembered`).
     */
    private readonly told = new Map<string, Set<string>>();
    /**
     * The root: the directory made (or found) when the storage was made, by its absolute real path, and which one it
     * was (REQ-S66, R7SA-1). Every path the storage uses starts here: a later change of the working directory, or of
     * a symbolic link on the way, changes nothing. A directory found at this path later that is not this one is not
     * the root.
     */
    private readonly root: string;
    private readonly rootDev: bigint;
    private readonly rootIno: bigint;
    private readonly keepTail: number;
    private readonly keepTailBytes: number;
    private readonly compactAboveBytes: number;
    private readonly chunkBytes: number;
    private readonly maxRemembered: number;
    /**
     * R14SB-3 (REQ-S158): the options `fsync` and `onNotice`, read once, when the storage is made, as every other
     * option, and as the Hub's are (REQ-S128): what is done to the option object afterwards (`fsync` set to `false`,
     * one option literal shared and changed, a getter that answers otherwise later) changes nothing here. QB5 of round
     * 14: `fsync` is off only when it is `false`; the option is not checked further (anything else is "on").
     */
    private readonly fsync: boolean;
    private readonly onNotice: FileStorageOptions['onNotice'];

    constructor(root: string, opts: FileStorageOptions = {}) {
        // QB4 of round 13 (REQ-S55): options that are no object are refused, as the transport's are
        if (typeof opts !== 'object' || opts === null) throw new TypeError(`FileStorage: the options must be an object, got ${opts === null ? 'null' : typeof opts}`);
        this.keepTail = numberOption('keepTail', opts.keepTail, TAIL_KEPT, count, COUNT);
        this.keepTailBytes = numberOption('keepTailBytes', opts.keepTailBytes, TAIL_BYTES_KEPT, count, COUNT);
        this.compactAboveBytes = numberOption('compactAboveBytes', opts.compactAboveBytes, 64 * 1024 * 1024, count, COUNT);
        this.chunkBytes = numberOption('chunkBytes', opts.chunkBytes, 1024 * 1024, (n) => Number.isInteger(n) && n >= 1 && n <= 2 ** 30, 'a whole number from 1 to 2^30');
        this.maxRemembered = numberOption('maxRemembered', opts.maxRemembered, 65_536, (n) => count(n) && n >= 1, 'a whole number from 1 to 2^53 - 1, or Infinity');
        const onNotice: unknown = opts.onNotice;
        if (onNotice !== undefined && typeof onNotice !== 'function') throw new TypeError(`FileStorage: onNotice must be a function, got ${typeof onNotice}`);
        this.onNotice = onNotice as FileStorageOptions['onNotice'];
        this.fsync = opts.fsync !== false;
        mkdirSync(root, { recursive: true });
        this.root = realpathSync(root);
        const made = identityOf(this.root);
        if (!made) throw new Error(`the storage root ${this.root} went away while the storage was being made`);
        this.rootDev = made.dev;
        this.rootIno = made.ino;
        this.syncLevels();
    }

    /**
     * Make the root's name in its parent durable, and the name of every directory above it up to the top of the
     * file system it is on (REQ-S62, R6SA-2). Any of them may be new: made by the `mkdir` above, or by an earlier
     * process that made them and died before they were synced, which nothing on the disk tells apart from old
     * ones; so all are synced, once, when the storage is made. A level above the top of the file system existed
     * before it was mounted. A directory this process may not read cannot be synced: the walk ends there (LIM-48).
     * Any other failure is thrown: nothing is built on a root that may not survive a crash.
     */
    private syncLevels(): void {
        if (!this.fsync) return;
        // the directories the root is really in (its real path): a symbolic link on the way names another parent
        let dir = this.root;
        const dev = statSync(dir).dev;
        for (;;) {
            const up = dirname(dir);
            if (up === dir || statSync(up).dev !== dev) return;
            try {
                this.syncDir(up);
            } catch (e) {
                if (notOurs(e)) return;
                throw e;
            }
            dir = up;
        }
    }

    /**
     * QA4 (REQ-S63): a root that is gone (moved away, removed) is an error, never made again behind the operator's
     * back. R7SA-1 (REQ-S66): so is another directory at its path (the root moved away and a new one made there, a
     * volume no longer mounted on it, a copy put back while the server runs, R8SA-2: one made of hard links to the
     * same files): one whose names were never synced (REQ-S62), and where the documents this storage acknowledged
     * are not. What is wrong with it, or null when it is the root; a failure to look is thrown (REQ-S50).
     */
    private rootProblem(): string | null {
        const now = identityOf(this.root);
        if (!now) return `the storage root ${this.root} is not there any more (moved or removed?); it is not made again`;
        if (now.dev !== this.rootDev || now.ino !== this.rootIno) {
            return `the storage root ${this.root} is another directory than the one this storage was made on (moved away and made again, a copy put in its place, or a volume no longer mounted there?); it is not used`;
        }
        return null;
    }

    /**
     * Look at the root (REQ-S63, REQ-S66). Node has no call that works relative to a directory it holds open, so
     * everything here is done by path, and the root is looked at again around every step of a call that reads or
     * changes a document (REQ-S90, R8SA-1): after looking for its files (what was found, or not found, was found in
     * the root), after reading them, before each change by path, and before anything is remembered. A load or a
     * create that finds it replaced fails without the mark of REQ-S57; a write to a document the storage remembers
     * (`unit`) is refused, with the mark, until the document is loaded again (REQ-S52). What is left is the instant
     * between a look and the call by path after it (LIM-27).
     */
    private rootIsThere(unit?: string): void {
        const why = this.rootProblem();
        if (why === null) return;
        throw unit === undefined ? new Error(why) : this.refuse(unit, new Error(why));
    }

    /**
     * REQ-S97 (R9SA-1): what this call is about to do rests on a file it read or made, `id`; the file at `file` in
     * the root must be that one. The root is looked at first (REQ-S90), then the path: a file read in another
     * directory that was at the root's path for a while, and put back since (`mv data data.old; mv copy data` and
     * back), is not the one at the path now, and nothing is changed, handed out or remembered on the strength of it.
     * A load or a create fails without the mark of REQ-S57; a write to a document the storage remembers (`unit`) is
     * refused, with the mark, until it is loaded again (REQ-S52).
     */
    private stillThere(file: string, id: FileId, what: string, unit?: string): void {
        this.rootIsThere(unit);
        const now = identityOf(file);
        if (now && now.dev === id.dev && now.ino === id.ino) return;
        const why = new Error(`${what} is not the file at ${file} any more (the storage root replaced and put back meanwhile?); nothing is done on the strength of it (REQ-S97, LIM-27)`);
        throw unit === undefined ? why : this.refuse(unit, why);
    }

    /**
     * A new file at `file`, made here and opened with `flags` (REQ-S113): `O_CREAT | O_EXCL`, so never a file that
     * is at the name, nor one a symbolic link there leads to. One that is there after all (the storage root replaced
     * while the name was looked for or taken away, and put back; something put there meanwhile) is left as it is,
     * and the call fails: nothing is written into it, truncated or taken away.
     */
    private fresh(file: string, flags: number, what: string): number {
        try {
            return openSync(file, flags | constants.O_CREAT | constants.O_EXCL);
        } catch (e) {
            if ((e as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw e;
            const why = new Error(`${what} is at ${file} after all (the storage root replaced while it was looked for, and put back?); nothing is changed (REQ-S97, REQ-S113, LIM-27)`);
            // QA2 of round 13 (REQ-S139): told as what is at the name of a temporary file is
            OBSTACLES.add(why);
            throw why;
        }
    }

    /**
     * A new, empty log where there is none (REQ-S27, REQ-S97): made in place, never renamed over whatever is at its
     * path. One that is there after all is left as it is, and the load fails (`fresh`).
     */
    private makeLog(unit: string, logFile: string): number {
        return this.fresh(logFile, constants.O_RDWR, `the log of ${unit}`);
    }

    /**
     * A temporary file, always a new one (REQ-S26, REQ-S113, R10SA-2, R10SA-3): what is at its name (what a crash
     * left; a second name of the snapshot that a create could not take away, R9SA-1; a second name of any other
     * file; R11SA-3: a symbolic link, one that leads nowhere or round in a loop) loses the name first, without
     * being followed, and is never opened. A directory there is not taken away: the call fails and says so. The new
     * file is made exclusively (`fresh`): whatever is at the name after all, because the removal happened in another
     * directory at the root's path, is not written into or truncated, and the call fails.
     */
    private newTemp(tmp: string, unit?: string): number {
        try {
            try {
                unlinkSync(tmp);
            } catch (e) {
                // R16SA-1 (REQ-S119): with nothing at the name the failure is not about it, and the name is free
                if (!absent(e)) {
                    const why = obstacle(tmp, e);
                    if (why !== null) throw why;
                }
            }
            return this.fresh(tmp, constants.O_WRONLY, 'a file');
        } catch (e) {
            // R12SA-2 (REQ-S139): the operator is told, besides the caller, of what is at the name; QA2 of round 13: also
            // of something that is there again after it was taken away (`fresh`). R14SA-5: one that cannot be made with
            // nothing in the way is told by `placeNew`, with what fails its writing (R15SA-1)
            if (unit !== undefined && OBSTACLES.has(e as object)) this.tell(unit, (e as Error).message, (e as Error).message);
            throw e;
        }
    }

    /**
     * R12SA-2, R12SA-3, R12SA-6 (REQ-S139): tell the operator (`onNotice`) of what keeps a document from being
     * snapshotted or its log from being shortened, or of what went wrong on the way when it was shortened; R13SA-3,
     * R13SB-5: each `cause` once from one load or create of the document by the caller to the next (`told`), whatever
     * the storage forgot and read again meanwhile: every snapshot fails so until the operator acts, and a notice per
     * snapshot would only repeat itself. At most MAX_CAUSES of them; past `maxRemembered` documents told of something,
     * the one told longest ago is forgotten (and may be told again). What `onNotice` throws, or a promise it returns
     * rejects with, changes nothing here (REQ-S30).
     */
    private tell(unit: string, cause: string, message: string): void {
        const causes = this.told.get(unit) ?? new Set<string>();
        this.told.delete(unit);
        this.told.set(unit, causes);
        for (const other of this.told.keys()) {
            if (this.told.size <= this.maxRemembered) break;
            this.told.delete(other); // the one told longest ago first
        }
        if (causes.has(cause) || causes.size >= MAX_CAUSES) return;
        causes.add(cause);
        observe(() => this.notice(unit, message));
    }

    /** QA1 of round 16 (REQ-S139): the causes of one kind told of a document are forgotten: they are gone */
    private forgetCauses(unit: string, kind: string): void {
        const causes = this.told.get(unit);
        if (causes !== undefined) for (const c of causes) if (c.startsWith(`${kind}: `)) causes.delete(c);
    }

    /**
     * Tell the operator (REQ-S27, REQ-S37). What `onNotice` throws fails the load (`toldOfDone`, R16SA-2); what it
     * returns is not awaited, and a rejection of it is dropped on purpose (REQ-S111, R10SB-1): a notice is told, its
     * fate is the caller's, and an unhandled rejection would end the process.
     */
    private notice(unit: string, message: string): void {
        // R14SB-3 (REQ-S158): the function read when the storage was made, called as a function, as the Hub's onError
        const onNotice = this.onNotice;
        handleRejection(onNotice?.(unit, message), () => {});
    }

    /** The directory of a document (REQ-S24), by `dirName`. */
    private dir(unit: string): string {
        return join(this.root, dirName(unit));
    }

    private sync(fd: number): void {
        if (this.fsync) fsyncSync(fd);
    }

    /**
     * Make a rename or a new file in `dir` durable. R14SA-2, QA3 of round 14 (REQ-S157): opened by name, as a directory
     * and without waiting: something else put at the name since it was looked at (a FIFO, whose open would wait for a
     * writer and stop the process) fails the open (`ENOTDIR`), and the call.
     */
    private syncDir(dir: string): void {
        if (!this.fsync) return;
        const fd = openSync(dir, constants.O_RDONLY | NONBLOCK | DIRECTORY);
        // R16 (REQ-S174): an fsync that fails is the call's failure, whatever the close after it throws
        let failed = true;
        try {
            fsyncSync(fd);
            failed = false;
        } finally {
            closeAfter(fd, failed);
        }
    }

    private writeBytes(fd: number, buf: Uint8Array, length = buf.length): void {
        let off = 0;
        while (off < length) {
            const n = writeSync(fd, buf, off, length - off);
            // a write that takes nothing and reports no error would be repeated for ever
            if (!(n > 0)) throw new Error(`a write of ${length - off} bytes took none of them`);
            off += n;
        }
    }

    /**
     * Write `text` to a temporary file next to `file` and sync it (REQ-S26); `put` puts it in place, after `look`
     * found that the temporary file at its path is the one written here (REQ-S90, REQ-S97). Returns which file it
     * is. The temporary file is always a new one (`newTemp`, REQ-S113). A failure takes the temporary file away (it
     * would hold on to the space it took): only when the file at the temporary name is the one made here
     * (`discard`), not one of a directory put at the root's path meanwhile (REQ-S66, QA5), nor one that was there
     * after all (nothing was made then); the one made here is otherwise taken away by the next load (REQ-S27).
     */
    private placeNew(file: string, text: string, look: (tmp: string, id: FileId) => void, put: (tmp: string) => void, unit?: string): FileId {
        const tmp = `${file}.tmp`;
        let tmpFd = -1;
        let written: FileId | undefined;
        // R15SA-1, R15SB-1 (REQ-S139): the temporary file is made whole: opened, written, synced and closed
        let made = false;
        try {
            tmpFd = this.newTemp(tmp, unit);
            const fd = tmpFd;
            // which file was made at the temporary name, before it is written: should the write or its fsync fail,
            // only that file is taken away again (REQ-S26, QA5)
            const { dev, ino } = fstatSync(fd, { bigint: true });
            written = { dev, ino };
            this.writeBytes(fd, Buffer.from(text, 'utf8'));
            this.sync(fd);
            tmpFd = -1;
            closeSync(fd);
            made = true;
            look(tmp, written);
            put(tmp);
            return written;
        } catch (e) {
            // R14SA-5, R15SA-1, R15SB-1 (REQ-S139, LIM-101): the operator of a snapshot (`unit`) is told of a temporary file
            // that cannot be made whole with nothing in the way, for a reason that lasts until the operator acts (LASTING),
            // once per code whatever the step; what is in the way was told by `newTemp`, anything else is the call's only
            if (!made && unit !== undefined && !OBSTACLES.has(e as object) && LASTING.has(String((e as NodeJS.ErrnoException | null)?.code))) {
                this.tell(unit, causeOf(NO_TEMP, e), `the temporary file ${tmp} could not be made (${e instanceof Error ? e.message : String(e)}): the snapshot of ${unit} is not stored, and every snapshot of it fails so until the operator lets this process make files in its directory again (its permissions, a file system mounted read-only, one that is full or over its quota) (REQ-S139, LIM-101)`);
            }
            // R16SB-1 (REQ-S174, REQ-S26): the clean-up is done whatever its steps throw, and the call fails with what failed
            // first: the descriptor closed (once), the file made here taken away
            if (tmpFd >= 0) cleanUp(() => closeSync(tmpFd));
            if (written) discard(tmp, written);
            throw e;
        }
    }

    /**
     * Make a rename in the directory of a document durable. Until that has worked, nothing more is written to the
     * document (REQ-S51): the next write tries it first.
     */
    private syncDocDir(dir: string, known: KnownLog): void {
        known.unsynced = true;
        this.syncDir(dir);
        known.unsynced = false;
    }

    /** Take what is known of a document's log into the books, and forget the documents used longest ago when there are too many. */
    private remember(unit: string, known: Known): void {
        this.drop(unit);
        this.known.set(unit, known);
        if (isLog(known)) this.logs.set(fileKey(known), unit);
        // R18SB-1 (REQ-S182): and its snapshot (the tidy fix: a refused record's too)
        for (const key of snapKeysOf(known)) this.listSnap(key, unit);
        for (const other of this.known.keys()) {
            if (this.known.size <= this.maxRemembered) break;
            this.drop(other); // the oldest first: a Map keeps the order in which its keys were set
        }
    }

    /** Forget what is known of a document, and that its log is its log (R13SA-1: `logs` in step), and its snapshot its snapshot (R18SB-1). */
    private drop(unit: string): void {
        const known = this.known.get(unit);
        if (known !== undefined && isLog(known)) this.unlist(unit, known);
        if (known !== undefined) for (const key of snapKeysOf(known)) this.unlistSnap(key, unit);
        this.known.delete(unit);
    }

    /**
     * The tidy fix (R19SA-1, R19SB-5, REQ-S182): what is known of the log of `unit` is given up after a failure (REQ-S25 step
     * 5, REQ-S149): the next use reads the disk first, as for a document forgotten, while its snapshot stays listed (it
     * was forgotten with the record, and a later hard link of it as another document's log was cut by that load)
     */
    private giveUp(unit: string, known: KnownLog): void {
        if (this.known.get(unit) !== known) return;
        this.unlist(unit, known);
        this.known.set(unit, { stale: true, snapKey: known.snapKey, ...(known.snapMaybe !== undefined ? { snapMaybe: known.snapMaybe } : {}) });
    }

    /** R18SB-1 (REQ-S182): the file `key` is a snapshot of `unit` */
    private listSnap(key: string, unit: string): void {
        const units = this.snaps.get(key);
        if (units === undefined) this.snaps.set(key, new Set([unit]));
        else units.add(unit);
    }

    /** R18SB-1 (REQ-S182): the file `key` is no snapshot of `unit` (the file stays listed for the other documents it is one of) */
    private unlistSnap(key: string, unit: string): void {
        const units = this.snaps.get(key);
        if (units?.delete(unit) === true && units.size === 0) this.snaps.delete(key);
    }

    /**
     * The tidy fix (R19SA-1, REQ-S182, REQ-S26): the rename of the snapshot `written` at `snapFile` reported an error, and
     * may have been made all the same (the call fails either way). The name is looked at once: the file written there is
     * the snapshot now (listed in the old one's place); a look that fails cannot tell, and both are listed (`snapMaybe`)
     * until the next snapshot is stored or the document read; anything else there leaves the listing as it was.
     */
    private afterFailedRename(unit: string, known: KnownLog, snapFile: string, written: FileId): void {
        if (this.known.get(unit) !== known) return;
        const there = attempt(() => identityOf(snapFile));
        if ('error' in there) {
            if (known.snapMaybe !== undefined) this.unlistSnap(known.snapMaybe, unit);
            known.snapMaybe = fileKey(written);
            this.listSnap(known.snapMaybe, unit);
        } else if (there.value !== null && there.value.dev === written.dev && there.value.ino === written.ino) this.snapIs(unit, known, fileKey(written));
    }

    /** R18SB-1 (REQ-S182): the snapshot of `unit` is the file `key` now; what was listed for it before is not */
    private snapIs(unit: string, known: KnownLog, key: string): void {
        for (const old of snapKeysOf(known)) this.unlistSnap(old, unit);
        known.snapKey = key;
        delete known.snapMaybe;
        this.listSnap(key, unit);
    }

    /** R13SA-1: the file `id` is no longer listed as the log of `unit` (unless it is listed as another document's since, QA3 of round 13) */
    private unlist(unit: string, id: FileId): void {
        const key = fileKey(id);
        if (this.logs.get(key) === unit) this.logs.delete(key);
    }

    /**
     * What is known of a document's log; when nothing is, the document is read from the disk first. Null: there
     * is no such document. A document that was refused stays refused until it is loaded again (REQ-S52); one
     * whose directory may not be durable is synced first (REQ-S51). Nothing is awaited between this and the use
     * of what it returns: another document being read meanwhile could make the storage forget this one (R4S-1).
     */
    private knownLog(unit: string, dir: string): KnownLog | null {
        const known = this.known.get(unit);
        // the tidy fix (R19SA-1): a stale record is read again, as a document forgotten
        if (!known || 'stale' in known) return this.read(unit)?.known ?? null;
        // most recently used
        this.known.delete(unit);
        this.known.set(unit, known);
        if ('refused' in known) throw asksReload(new Error(`${known.refused} (no write is taken before the document is loaded again)`));
        // R8SA-2 (REQ-S90): a root replaced by a copy made of hard links has the same log file, which the checks of
        // REQ-S36 cannot tell apart; the snapshot would be renamed into the copy. Looked at before anything by path.
        this.rootIsThere(unit);
        if (known.unsynced) this.syncDocDir(dir, known);
        return known;
    }

    /**
     * QA3 of round 12 (REQ-S137): the document this storage remembers whose log is the file `id`; undefined when there is
     * none. R13SA-1: one look-up in `logs`, whatever the number of documents remembered, for every log (R13SA-2: a
     * second path that the link count does not show, a bind mount, is found too). QA3 of round 13: a document listed
     * with that file whose log is another file now (removed or replaced behind the storage, and the inode number used
     * again) does not share it: its next write is refused anyway (REQ-S36).
     */
    private sharing(id: FileId): string | undefined {
        const other = this.logs.get(fileKey(id));
        if (other === undefined) return undefined;
        let now: BigIntStats;
        try {
            now = lstatSync(join(this.dir(other), 'log.jsonl'), { bigint: true });
        } catch (e) {
            if (absent(e)) return undefined;
            throw e;
        }
        return now.dev === id.dev && now.ino === id.ino ? other : undefined;
    }

    /**
     * R18SB-1 (REQ-S182): the document this storage remembers whose snapshot is the file `id` (the one it read, made or
     * stored last); undefined when there is none. One look-up in `snaps`; on a hit that document's snapshot is looked at by
     * its name, as `sharing` looks at a log: one replaced behind the storage (and its file now something else, or its inode
     * number used again) is no snapshot of it any more. The tidy fix (R19SA-1): each document listed with the file, until
     * one has it at its name (more than one only when the operator gave documents one snapshot file).
     */
    private whoseSnapshot(id: FileId): string | undefined {
        const others = this.snaps.get(fileKey(id));
        if (others === undefined) return undefined;
        for (const other of others) {
            const now = identityOf(join(this.dir(other), 'snapshot.json'));
            if (now !== null && now.ino === id.ino && now.dev === id.dev) return other;
        }
        return undefined;
    }

    /**
     * Remember that a document was found changed behind this storage (REQ-S52); returns the error that says how,
     * marked as one after which the document must be loaded again (REQ-S57).
     */
    private refuse(unit: string, why: Error): Error {
        // the tidy fix (R19SB-5, REQ-S182): with the snapshot it had, still listed
        const was = this.known.get(unit);
        this.remember(unit, { refused: why.message, ...(was?.snapKey !== undefined ? { snapKey: was.snapKey } : {}), ...(was?.snapMaybe !== undefined ? { snapMaybe: was.snapMaybe } : {}) });
        return asksReload(why);
    }

    /**
     * Open the log of a document, after making sure that it still is what this storage left (REQ-S36): the
     * same file, with the bytes and the time of its last change that it had after the last thing done to it
     * here. Otherwise somebody replaced, removed or wrote the document behind this storage (a backup put back
     * under a running server, a second process), and nothing more is written on the strength of what is known
     * here: the document is refused until it is loaded again (REQ-S52), which goes by what is on the disk then.
     * A failure that says nothing about the document (descriptors or memory used up, an interrupted call, an
     * `fstat` that fails) fails this call only: nothing was read or written, and what is remembered is as good
     * as before (R6SA-3). R14SA-2 (REQ-S157): the open never waits (`O_NONBLOCK`: a FIFO put at the log's name does not
     * stop the process), and something that is no regular file there, whether its open fails (a socket, a directory
     * opened to be written, a FIFO nobody reads) or not (the file opened is not the log, below), was put there: the
     * log was replaced.
     */
    private open(unit: string, known: KnownLog, flags: number): number {
        const logFile = join(this.dir(unit), 'log.jsonl');
        let fd: number;
        try {
            // R13SA-2 (REQ-S148): a symbolic link put at the log is not followed, even to the very file: it was replaced
            fd = openSync(logFile, flags | NOFOLLOW | NONBLOCK);
        } catch (e) {
            if (absent(e) || (e as NodeJS.ErrnoException | null)?.code === 'ELOOP' || noFileAt(logFile) !== undefined) throw this.refuse(unit, new Error(`the log of ${unit} was replaced or removed since this storage last wrote it`));
            throw e;
        }
        let now: BigIntStats;
        try {
            now = fstatSync(fd, { bigint: true });
        } catch (e) {
            // R16 (REQ-S174): the look that failed is the call's failure, whatever the close after it throws
            cleanUp(() => closeSync(fd));
            throw e;
        }
        let why = '';
        if (now.ino !== known.ino || now.dev !== known.dev) why = `the log of ${unit} was replaced or removed since this storage last wrote it`;
        else if (now.size !== BigInt(known.size) || now.mtimeNs !== known.mtimeNs) why = changed(unit, now, known);
        if (why) {
            // R15SA-4 (REQ-S39 point 1, REQ-S52): the refusal is kept before the close. R16SA-3, R16SB-2 (REQ-S174, REQ-S52,
            // REQ-S57): and the call that found the change ends with it, with its mark, whatever the close throws
            const refused = this.refuse(unit, new Error(why));
            cleanUp(() => closeSync(fd));
            throw refused;
        }
        return fd;
    }

    /**
     * The complete lines of a log from byte `from` on, one at a time, holding no more of the file than one
     * piece and one line (REQ-S38). `each` gets where the line starts, where the next one starts, and its bytes
     * (valid during the call only); returning false stops before that line. Returns where the first line that
     * was not consumed starts: the end of the complete lines, unless `each` stopped earlier.
     */
    private scan(fd: number, from: number, each: (start: number, next: number, line: Buffer) => boolean | void): number {
        const piece = Buffer.allocUnsafe(this.chunkBytes);
        let pos = from;
        let lineStart = from;
        let parts: Buffer[] = []; // the beginning of a line that goes on in the next piece
        for (;;) {
            const n = readSync(fd, piece, 0, piece.length, pos);
            if (n === 0) return lineStart;
            const got = piece.subarray(0, n);
            let at = 0;
            for (;;) {
                const nl = got.indexOf(10, at);
                if (nl < 0) break;
                const rest = got.subarray(at, nl);
                const line = parts.length ? Buffer.concat([...parts, rest]) : rest;
                const next = pos + nl + 1;
                if (each(lineStart, next, line) === false) return lineStart;
                parts = [];
                lineStart = next;
                at = nl + 1;
            }
            if (at < n) parts.push(Buffer.from(got.subarray(at)));
            pos += n;
        }
    }

    /**
     * Read a document from the disk (REQ-S27), and remember where its log ends. Null: there is no such document.
     * What it returns, and what is remembered (which the next write builds on), was made durable here (REQ-S61):
     * the snapshot's bytes, the log's bytes, both their names, and the document directory's name in the root. Any
     * of them may be what an earlier process left in the page cache only, or this one after an fsync that failed.
     */
    private read(unit: string): { snapshot: StoredSnapshot; entries: Entry[]; tail: Entry[]; known: KnownLog } | null {
        const dir = this.dir(unit);
        // whatever was known belongs to an earlier life of this document (R2P-11); if this fails, nothing is known
        this.drop(unit);
        const snapFile = join(dir, 'snapshot.json');
        // R13SA-2 (REQ-S148): the document's files are read in a directory of the root, never through a symbolic link
        // at the directory or at a file: such a link may lead out of the root, or to another document's files
        const linked = lookAt(dir)?.isSymbolicLink() === true;
        // only "there is no such file" means there is no document; any other failure to look is thrown (REQ-S50).
        const found = lookUp(snapFile);
        // Whatever was found, or not, was found in the root: one that is gone (REQ-S63), or another directory at its
        // path (REQ-S66), is an error, not a document that does not exist, nor one to hand out.
        this.rootIsThere();
        if (linked) throw new Error(LINKED(dir, `the directory of ${unit}`, 'the document is not loaded'));
        if (!found) {
            // R13SA-2: a symbolic link that leads nowhere is something, not "no document"
            if (lookAt(snapFile)?.isSymbolicLink() === true) throw new Error(LINKED(snapFile, `the snapshot of ${unit}`, 'the document is not loaded'));
            return null;
        }
        const snapFd = openHere(snapFile, constants.O_RDONLY, `the snapshot of ${unit}`);
        let text: string;
        // REQ-S97: which file was read; whatever is done on the strength of it is done while it is the root's
        let snapId: FileId;
        // R16 (REQ-S174): what fails here is the load's failure, whatever the close after it throws
        let unread = true;
        try {
            text = readFileSync(snapFd, 'utf8');
            // a snapshot put back by hand, or written without fsync, may be in the page cache only (REQ-S61)
            this.sync(snapFd);
            const { dev, ino } = fstatSync(snapFd, { bigint: true });
            snapId = { dev, ino };
            unread = false;
        } finally {
            closeAfter(snapFd, unread);
        }
        // a key with a backslash looked for before JSON.parse ever sees the text (REQ-S67)
        const snapshot = snapshotOf(text, unit);
        const logFile = join(dir, 'log.jsonl');
        const log = lookUp(logFile);
        // REQ-S90: the snapshot was read from the root, and the log was found, or not found, in it (R8SA-1 (a), (b))
        this.rootIsThere();
        if (!log) {
            // R13SA-2: a symbolic link that leads nowhere is no missing log: none is made beside it, nobody is told so
            if (lookAt(logFile)?.isSymbolicLink() === true) throw new Error(LINKED(logFile, `the log of ${unit}`, 'the document is not loaded'));
            // REQ-S97: the snapshot the new log starts at is the root's
            this.stillThere(snapFile, snapId, `the snapshot of ${unit} that was read`);
        }
        // R9SA-1 (REQ-S97): a log that is not there is made in place, never renamed over one that is there after all.
        // R16SA-2 (REQ-S27 step 3): made before the operator is told of it; one that cannot be made fails the load with
        // what keeps it from being made, and nothing is told
        let fd = log ? openHere(logFile, constants.O_RDWR, `the log of ${unit}`) : this.makeLog(unit, logFile);
        // R16 (REQ-S174): what fails from here on is the load's failure, whatever the close of the log throws
        let failed = true;
        try {
            // which file is read: nothing is cut, set aside or handed out unless it is the one at the log's path in the
            // root (QB3 of round 10: looked at inside the try, so that a failure of it closes the log too)
            if (!log) {
                // What was acknowledged after the snapshot, if anything was, is not here: the operator is told (REQ-S27).
                // R16SA-2 (REQ-S27 step 3, REQ-S174): once the new log is made, so that what is told is done; a notice that
                // throws fails the load and takes the new log away again (only that file, REQ-S26, by path in the root),
                // and the next load finds none and tells again. R17SA-1 (REQ-S174 point 3): told right after the create, with
                // no step between that can fail; which file the new log is (fstat) is looked at after the notice, or by the
                // undo (one that cannot be looked at then stays, LIM-151)
                this.toldOfDone(unit, `no log next to the snapshot at revision ${snapshot.rev}; a new one starts at the snapshot (entries acknowledged after the snapshot, if there were any, are not in it)`, () => {
                    this.rootIsThere();
                    discard(logFile, fstatSync(fd, { bigint: true }));
                });
                // the root may have been replaced while the operator was told (REQ-S90)
                this.rootIsThere();
            }
            const opened = fstatSync(fd, { bigint: true });
            // R18SB-1 (REQ-S182): a log that is a snapshot too, the document's own (`ln snapshot.json log.jsonl`) or one of a
            // document in use here, would be cut as a line torn by a crash (a snapshot ends with no newline) and appended to:
            // not loaded, and nothing changed. Its own: the two fstats taken already; another's: one look-up (`snaps`)
            const own = opened.dev === snapId.dev && opened.ino === snapId.ino;
            const other = own ? undefined : this.whoseSnapshot(opened);
            if (own || other !== undefined) throw new Error(`the log of ${unit} (${logFile}) is ${own ? `its snapshot (${snapFile})` : `the snapshot of document ${other} (${join(this.dir(other!), 'snapshot.json')})`} too: one file with two names (a hard link made by hand?), which a load would cut as a line torn by a crash and append to: nothing is changed, and the document is not loaded ${own ? 'until its log is a file of its own' : 'while that document is in use here'} (REQ-S182, LIM-114)`);
            // QA3 (REQ-S137): one file that is the log of two documents (a document directory copied with hard links)
            // would take the appends of both, and hand each the other's: not loaded while the other is in use here.
            // R13SA-1, R13SA-2: looked up for every log, whatever its link count (one look-up, `logs`)
            const twin = this.sharing(opened);
            // A's QA2 of round 17: the document itself, remembered again while this load told the operator (an onNotice
            // that called the storage, which §6 forbids: this load forgot the document when it began)
            if (twin === unit) throw new Error(`the log of ${unit} was read or written by another call of this storage while this load told the operator (an onNotice that calls the storage, which it must not): it is not loaded by this call; load it again (REQ-S137, §6)`);
            if (twin !== undefined) throw new Error(`the log of ${unit} is the log of document ${twin} too (one file with two names: a document directory copied with hard links, cp -al?): it is not loaded while that document is in use here; a copy made without links has a log of its own (REQ-S137, LIM-114)`);
            const keep = this.keepTail;
            const keepBytes = this.keepTailBytes;
            let entries: Entry[] = [];
            // the entries up to the snapshot: a window of the most recent ones, bounded in number and in bytes
            let tail: Entry[] = [];
            let sizes: number[] = [];
            let from = 0;
            let tailBytes = 0;
            let first: number | undefined;
            let last: number | undefined;
            const good = this.scan(fd, 0, (start, next, line) => {
                const e = entryOf(line.toString('utf8'));
                // a line that is not an entry cannot be the work of a crash: the log is damaged (R4S-3)
                if (!e) throw new Error(`corrupt log for ${unit} at byte ${start}`);
                // a line written under an earlier version, or by other means: not parsed (REQ-S67)
                if (e === KEYED) throw keyed(`the line of the log of ${unit} at byte ${start}`);
                // Neither damaged nor torn: the line is right, the parse of it is not (REQ-S64). The load fails
                // before anything is changed; nothing is cut or set aside.
                if (e === UNREADABLE) throw unreadable(`the line of the log of ${unit} at byte ${start}`);
                if (last !== undefined && e.rev !== last + 1) throw new Error(`log gap for ${unit}: expected ${last + 1}, found ${e.rev}`);
                first ??= e.rev;
                last = e.rev;
                if (e.rev > snapshot.rev) {
                    if (entries.length === 0 && e.rev !== snapshot.rev + 1) throw new Error(`log for ${unit} does not continue the snapshot`);
                    entries.push(e);
                    return;
                }
                tail.push(e);
                sizes.push(next - start);
                tailBytes += next - start;
                while (from < tail.length && (tail.length - from > keep || tailBytes > keepBytes)) {
                    tailBytes -= sizes[from]!;
                    tail[from++] = undefined as never; // let it go now, not when the window is tidied
                }
                if (from > 1024 && from > tail.length / 2) {
                    tail = tail.slice(from);
                    sizes = sizes.slice(from);
                    from = 0;
                }
            });
            let size = Number(fstatSync(fd).size);
            // REQ-S90, REQ-S97: what was read is the root's log and the root's snapshot, before anything is changed
            // or the operator is told (R9SA-1: a torn line is cut, a log is set aside, only on the strength of the
            // file it is in)
            this.stillThere(snapFile, snapId, `the snapshot of ${unit} that was read`);
            this.stillThere(logFile, opened, `the log of ${unit} that was read`);
            tail = tail.slice(from);
            if (last !== undefined && last < snapshot.rev) {
                // The log ends before the snapshot (REQ-S37): a backup whose snapshot is newer than its log,
                // put back. What the snapshot holds is the document; the log cannot be continued, since the
                // next entry would follow a revision that is not the one before it. It is put aside and a
                // new one begins at the snapshot. The file is set aside as it was found, torn line and all: it is
                // not read again. R16SA-2 (REQ-S37, REQ-S174): the operator is told once that is done (the log moved,
                // the new one made), so that what is told is true; a notice that throws undoes it as far as that goes,
                // nothing is cut (R6SA-4), and the next load tells again (R5SA-7).
                // R15SA-3 (REQ-S37, REQ-S157 point 5): a directory at its name is neither renamed over (the system cannot)
                // nor taken away: the log goes to the first of the names after it with no directory at it, looked at
                // before anything is changed. R17SA-2: nor is a second name of the log itself (a hard link), which
                // rename(2) leaves as it is, reporting success
                const base = `${logFile}.before-${snapshot.rev}`;
                let i = this.asideFrom(base, 0, opened);
                if (i < 0) throw new Error(`a directory, or another name of this very log (a hard link), is at ${base} and at each of .1 to .${ASIDE_NAMES - 1} after it, the names the log of ${unit}, which ends before its snapshot, is set aside to: none is taken away, the log is not set aside, and the document is not loaded (REQ-S37, REQ-S157)`);
                // R15SA-4 (REQ-S39 point 1): closed once, and before anything is changed or told: a close that reports an
                // error (the system lets go of the descriptor all the same) fails the load with that error
                const closing = fd;
                fd = -1;
                closeSync(closing);
                let aside = asideName(base, i);
                // R17SA-1 (REQ-S37, as REQ-S149 for the shortened copy): a rename that reported an error and was made all the same
                let despite: { why: unknown } | undefined;
                for (;;) {
                    // what is set aside is the file that was read, for the snapshot that was read (REQ-S90, REQ-S97)
                    this.stillThere(snapFile, snapId, `the snapshot of ${unit} that was read`);
                    this.stillThere(logFile, opened, `the log of ${unit} that was read`);
                    try {
                        renameSync(logFile, aside);
                        break;
                    } catch (e) {
                        // R16SA-2 (REQ-S37, REQ-S157 point 5): something at the name that the system will not rename over
                        // (an immutable file: EPERM) is passed over, as a directory is; a rename that fails with nothing
                        // there (a document directory this process may not write: EACCES), or with no name left, fails the
                        // load with what it says: the log is where it was, and nothing is told (REQ-S174: a look that
                        // fails here leaves it at that). R17SA-1: the log that was read at the name, and no more at its own,
                        // is a rename made all the same (a file system that sent it again): the load goes on as after one
                        let next = -1;
                        let made = false;
                        // R18SA-1, R18SB-3 (REQ-S184): whether it was made is told by the looks at both names; when one of them
                        // fails it cannot be told, and the load says so, naming both (it said "where it was" of a log moved)
                        let judged = false;
                        cleanUp(() => {
                            if (isAt(aside, opened) && !isAt(logFile, opened)) made = true;
                            judged = true;
                            if (!made) next = lookAt(aside) === null ? -1 : this.asideFrom(base, i + 1, opened);
                        });
                        if (made) {
                            despite = { why: e };
                            break;
                        }
                        if (!judged) throw new Error(`the log of ${unit} ends at revision ${last}, before its snapshot at ${snapshot.rev}; the rename to ${aside} reported an error (${e instanceof Error ? e.message : String(e)}), and whether it was made cannot be told (a look at the two names failed): the log is at ${logFile} or at ${aside}, nothing else is changed or told, and the document is not loaded (REQ-S184, LIM-151)`, { cause: e });
                        if (next < 0) throw new Error(`the log of ${unit} ends at revision ${last}, before its snapshot at ${snapshot.rev}, and could not be moved to ${aside} (${e instanceof Error ? e.message : String(e)}): it is where it was, nothing is changed or told, and the document is not loaded (REQ-S37, LIM-114)`, { cause: e });
                        i = next;
                        aside = asideName(base, i);
                    }
                }
                try {
                    // the file renamed was that one, in the root: a rename in another directory changed nothing here.
                    // R17SA-1 (REQ-S174 point 3): looked at inside the undo, so that a look that fails puts the log back
                    this.stillThere(aside, opened, `the log of ${unit} that was read`);
                    fd = this.makeLog(unit, logFile);
                    // R17SA-1: told right after the create, with no step between that can fail; which file the new log is
                    // matters to the undo only, which looks at it (fstat)
                    const reported = despite === undefined ? '' : ` (it was moved although the rename reported an error: ${despite.why instanceof Error ? despite.why.message : String(despite.why)})`;
                    this.notice(unit, `the log ends at revision ${last} and does not reach the snapshot at ${snapshot.rev}${reported}; it is moved to ${aside} and a new log starts at the snapshot`);
                } catch (e) {
                    // R16SA-2 (REQ-S37, REQ-S174): not done whole (no new log, or the operator not told): undone as far as
                    // that goes, by path in the root and by which file it is: the new log taken away, the old one put back
                    // at its name, over nothing. The load fails with what failed first. R17SA-1: which file the new log is
                    // is looked at here; one that cannot be looked at is not taken away (LIM-151)
                    const made = fd;
                    cleanUp(() => {
                        this.rootIsThere();
                        const set: { id?: FileId } = {};
                        if (made >= 0) cleanUp(() => void (set.id = fstatSync(made, { bigint: true })));
                        if (set.id !== undefined) discard(logFile, set.id);
                        this.stillThere(aside, opened, `the log of ${unit} that was read`);
                        if (lookAt(logFile) === null) renameSync(aside, logFile);
                    });
                    throw e;
                }
                // the root may have been replaced while the operator was told: step 7 looks at it before anything by path (REQ-S90)
                entries = [];
                tail = [];
                first = undefined;
                size = 0;
            } else {
                if (good < size) {
                    // drop the torn tail so that later appends do not follow garbage
                    ftruncateSync(fd, good);
                    size = good;
                }
                // What is handed out, and what the next append follows, is made durable first (REQ-S61, R6SA-1): a
                // process that died between the write of a line and its fsync, or an append of this one whose fsync
                // and truncation failed, left it in the page cache only. The cut above is made durable with it.
                this.sync(fd);
            }
            const end = entries.length ? entries[entries.length - 1]!.rev : snapshot.rev;
            const now = fstatSync(fd, { bigint: true });
            // What a crash left of a write that never finished (REQ-S26), taken away by path: the root is looked at
            // first, the fsync above may have taken a while (QA5, REQ-S90).
            this.rootIsThere();
            // R12SA-2, R12SA-6 (REQ-S139): what cannot be taken away there stays, and the operator is told below
            const left = [clear(`${snapFile}.tmp`), clear(`${logFile}.tmp`)].filter((m): m is string => m !== null);
            // A rename or a new file here may not be durable yet: this storage's own after a directory fsync that
            // failed, or one of a process that died before it synced. Nothing is remembered, and so nothing is
            // acknowledged, on top of it before it is (REQ-S51).
            this.syncDir(dir);
            this.syncDir(this.root);
            // nothing read from, or changed in, another directory is remembered or handed out (REQ-S90, REQ-S97)
            this.stillThere(snapFile, snapId, `the snapshot of ${unit} that was read`);
            this.stillThere(logFile, now, `the log of ${unit} that was read`);
            const known: KnownLog = { last: end, floor: first === undefined ? end : first - 1, size, dev: now.dev, ino: now.ino, mtimeNs: now.mtimeNs, snap: snapshot.rev, snapKey: fileKey(snapId), unsynced: false };
            // each once per load (REQ-S139): the snapshots it makes fail, or the shortenings, do not tell again (R13SA-3:
            // the two names each on its own, by what is there)
            for (const m of left) this.tell(unit, m, `${m} (found when the document was loaded: until it is taken away, every snapshot of the document, or every shortening of its log, fails)`);
            this.remember(unit, known);
            failed = false;
            return { snapshot, entries, tail, known };
        } finally {
            if (fd >= 0) closeAfter(fd, failed);
        }
    }

    /**
     * R15SA-3, R16SA-2 (REQ-S37, REQ-S157 point 5): the first of the names a log is set aside to (`asideName`), from the
     * `from`th on, with no directory at it, or -1 when there is none. R17SA-2: nor the log itself (`log`): a second name of
     * it there (a hard link) is one that `rename(2)` does not move it to (it does nothing and reports success). A look
     * that fails is thrown.
     */
    private asideFrom(base: string, from: number, log: FileId): number {
        for (let i = from; i < ASIDE_NAMES; i++) {
            const name = asideName(base, i);
            const st = lookAt(name);
            if (st === null || (!st.isDirectory() && !isAt(name, log))) return i;
        }
        return -1;
    }

    /**
     * R16SA-2 (REQ-S27 step 3, REQ-S37, REQ-S174): tell the operator of what this load has done (a new log made), once it
     * is done. A notice that throws undoes it as far as that goes (`undo`, whatever that throws), and fails the load with
     * what the notice threw: the next load finds the document as this one did, and tells again.
     */
    private toldOfDone(unit: string, message: string, undo: () => void): void {
        try {
            this.notice(unit, message);
        } catch (e) {
            cleanUp(undo);
            throw e;
        }
    }

    async load(unit: string) {
        // R13SB-5 (REQ-S139): the caller's load begins the notices of the document again; the read a write implies
        // (of a document the storage forgot, REQ-S39) does not
        this.told.delete(unit);
        const read = this.read(unit);
        return read && { snapshot: read.snapshot, entries: read.entries, tail: read.tail };
    }

    async create(unit: string, snapshot: StoredSnapshot) {
        const dir = this.dir(unit);
        checkSnapshot(unit, snapshot);
        const text = JSON.stringify(snapshot);
        if (keyWithBackslash(text)) throw unwritable(`the snapshot of ${unit}`);
        const snapFile = join(dir, 'snapshot.json');
        // R13SA-2 (REQ-S148): the document is made in a directory of the root, never through a symbolic link there
        // (to a directory out of the root, nowhere, or another document's)
        if (lookAt(dir)?.isSymbolicLink() === true) throw new Error(LINKED(dir, `the directory of ${unit}`, 'nothing is made'));
        // only "there is no such file" means there is none (REQ-S50)
        if (lookUp(snapFile)) throw new Error(`document ${unit} exists`);
        // R13SA-2: a symbolic link that leads nowhere is not "none"
        if (lookAt(snapFile)?.isSymbolicLink() === true) throw new Error(LINKED(snapFile, `the snapshot of ${unit}`, 'nothing is made'));
        const logFile = join(dir, 'log.jsonl');
        // A log without a snapshot is the rest of a document somebody damaged: it is not silently overwritten. That is
        // decided on the log itself, once it is open (below); a look by path here would look at whatever directory is
        // at the root's path then (round 10, F8 and F88 retired). Whatever was known of an earlier life of a document of this name (R2P-11), a refusal included (REQ-S52),
        // is forgotten: should this fail half-way, nothing is known, and the next call reads the disk. R13SB-5 (REQ-S139):
        // a new document is told of what it meets as one loaded is.
        this.drop(unit);
        this.told.delete(unit);
        // Both were not there in the root, and the document goes in it: not in a root that is gone (REQ-S63), which is
        // not made again with the document in it, nor in another directory at its path (REQ-S66).
        this.rootIsThere();
        // One level. A directory left by a creation that was never acknowledged is used as it is (R5SB-7).
        if (!lookUp(dir)) mkdirSync(dir);
        // REQ-S90 (R8SA-1 (c)): the directory was made in the root. R9SA-3: when the root was found replaced, the
        // directory is left where the mkdir put it, which nothing tells (in the root it is used by the next create,
        // R5SB-7; in the directory put at the root's path it is an empty directory); one of that name the other
        // directory had is never taken away.
        this.rootIsThere();
        // R9SA-1 (REQ-S97): the log is opened, or made, in place: never truncated, never renamed over. One that holds
        // something is the rest of a document (REQ-S26 step 2): refused, and nothing is written. QA4 (REQ-S138): a
        // symbolic link there is not followed (the log would be made, and written, wherever it leads, outside the root).
        // R14SA-2 (REQ-S157, REQ-S26 step 2): nor is anything else that is no regular file (a FIFO, whose open would wait,
        // or which would be taken for an empty log left by a crash; a socket; a directory): the open never waits, what is
        // opened is looked at, and nothing is made.
        let logFd: number;
        try {
            logFd = openSync(logFile, constants.O_RDWR | constants.O_CREAT | NOFOLLOW | NONBLOCK);
        } catch (e) {
            const kind = absent(e) ? undefined : noFileAt(logFile);
            if (NOFOLLOW !== 0 && kind === 'a symbolic link') throw new Error(`a symbolic link is at ${logFile}, where the log of ${unit} is made: it is not followed, and nothing is made (REQ-S138, LIM-114)`, { cause: e });
            if (kind !== undefined) throw new Error(NOT_A_FILE(kind, logFile, `where the log of ${unit} is made`, 'nothing is made'), { cause: e });
            throw e;
        }
        let log: BigIntStats;
        // R16 (REQ-S174): a close after a failure leaves the call's failure as it is
        let failed = true;
        try {
            log = fstatSync(logFd, { bigint: true });
            if (!log.isFile()) throw new Error(NOT_A_FILE(kindOf(log), logFile, `where the log of ${unit} is made`, 'nothing is made'));
            if (log.size > 0n) throw new Error(`document ${unit} has a log but no snapshot; refusing to overwrite it`);
            // R13SA-2 (REQ-S137): an empty log that is the log of a document in use here (a second name of it put there)
            const twin = this.sharing(log);
            if (twin !== undefined) throw new Error(`the log of ${unit} is the log of document ${twin} too (one file with two names: a hard link put in the document directory?): nothing is made while that document is in use here (REQ-S137, LIM-114)`);
            this.sync(logFd);
            failed = false;
        } finally {
            closeAfter(logFd, failed);
        }
        // The snapshot is written to a temporary file and linked to its name: never put over a snapshot that is
        // there (a document that appeared since it was looked for, REQ-S97). Needs hard links (LIM-89). The fsync of
        // the log may have taken a while: the root is looked at before the temporary file is made by path (QA5).
        this.rootIsThere();
        // R10SA-1 (REQ-S116): nothing is linked into the directory before the files the link rests on are compared
        // with what is at their paths there: the temporary snapshot written here, and the log opened above (one opened
        // in another directory at the root's path is not this document's log, and no snapshot goes beside the one here)
        const snapId = this.placeNew(snapFile, text, (tmp, id) => {
            this.stillThere(tmp, id, `the temporary snapshot of ${unit} that was written`);
            this.stillThere(logFile, log, `the log of ${unit} that was made`);
        }, (tmp) => {
            try {
                linkSync(tmp, snapFile);
            } catch (e) {
                if ((e as NodeJS.ErrnoException | null)?.code === 'EEXIST') throw new Error(`document ${unit} exists`);
                throw e;
            }
        });
        // the temporary name goes by path; the link may have taken a while (QA5). Only the snapshot written here goes:
        // not a file of a directory put at the root's path since the look (REQ-S66, REQ-S26)
        this.rootIsThere();
        discard(`${snapFile}.tmp`, snapId);
        this.syncDir(dir);
        this.syncDir(this.root);
        // nothing made in another directory is remembered (REQ-S90, REQ-S97)
        this.stillThere(snapFile, snapId, `the snapshot of ${unit} that was written`);
        this.stillThere(logFile, log, `the log of ${unit} that was made`);
        this.remember(unit, { last: snapshot.rev, floor: snapshot.rev, size: 0, dev: log.dev, ino: log.ino, mtimeNs: log.mtimeNs, snap: snapshot.rev, snapKey: fileKey(snapId), unsynced: false });
    }

    async append(unit: string, entry: Entry) {
        // Nothing is awaited in here (R4S-1). INV-8: the log has every revision once. A second writer for the
        // same document (which must not exist, LIM-10) is stopped here instead of leaving a log that cannot be
        // loaded (R2P-1).
        const dir = this.dir(unit);
        checkEntry(unit, entry);
        // the revision first, whatever the order of the keys of the object (REQ-S53)
        const text = lineOf(entry);
        if (keyWithBackslash(text)) throw unwritable(`the entry of ${unit} at revision ${entry.rev}`);
        const known = this.knownLog(unit, dir);
        if (!known) throw new Error(`document ${unit} not found`);
        // for appending only, and never creating it: a log that is gone is not replaced by an empty one
        const fd = this.open(unit, known, constants.O_WRONLY | constants.O_APPEND);
        // R16SB-1 (REQ-S174): a close after a failure leaves the call's failure as it is (the write's, a refusal with its mark)
        let failed = true;
        try {
            if (entry.rev !== known.last + 1) throw new Error(`log gap for ${unit}: have ${known.last}, got ${entry.rev}`);
            const line = Buffer.from(text, 'utf8');
            try {
                this.writeBytes(fd, line);
                this.sync(fd);
                known.mtimeNs = fstatSync(fd, { bigint: true }).mtimeNs;
            } catch (e) {
                // Take back whatever part of the line got out. Whether that worked or not, what the file holds is
                // settled by reading it again (which drops a torn line) before anything more is appended.
                try {
                    ftruncateSync(fd, known.size);
                } catch {
                    // the next read of the log decides
                }
                // the tidy fix (R19SA-1, REQ-S182): given up, its snapshot still listed (it was dropped)
                this.giveUp(unit, known);
                throw e;
            }
            known.last = entry.rev;
            known.size += line.length;
            failed = false;
        } finally {
            closeAfter(fd, failed);
        }
    }

    async saveSnapshot(unit: string, snapshot: StoredSnapshot) {
        const dir = this.dir(unit);
        checkSnapshot(unit, snapshot);
        const text = JSON.stringify(snapshot);
        if (keyWithBackslash(text)) throw unwritable(`the snapshot of ${unit}`);
        const known = this.knownLog(unit, dir);
        if (!known) throw new Error(`document ${unit} not found`);
        const fd = this.open(unit, known, constants.O_RDONLY);
        let stored = false;
        try {
            // The snapshot of a room that holds a history this directory does not have (REQ-S36) is not written.
            if (snapshot.rev > known.last) throw new Error(`snapshot of ${unit} at ${snapshot.rev} is beyond the log, which ends at ${known.last}`);
            if (snapshot.rev < known.floor) throw new Error(`snapshot of ${unit} at ${snapshot.rev} is before the log, which starts after ${known.floor}`);
            // nor is one older than the snapshot stored (REQ-S54)
            if (snapshot.rev < known.snap) throw new Error(`snapshot of ${unit} at ${snapshot.rev} is older than the stored one at ${known.snap}`);
            // R8SA-2 (REQ-S90): the snapshot is renamed by path; the root is looked at right before, and the file
            // renamed must be the one written here (REQ-S97). Its temporary file is made by path too: the root is
            // looked at before (the fsync of a directory owed, REQ-S51, may have taken a while since the last look, QA5).
            const snapFile = join(dir, 'snapshot.json');
            this.rootIsThere(unit);
            // the tidy fix (R19SA-1, REQ-S182, REQ-S26): the file about to be renamed at the snapshot's name: should the rename
            // report an error, the name is looked at once (it may have been made)
            let renaming: FileId | undefined;
            let placed = false;
            let snapId: FileId;
            try {
                snapId = this.placeNew(
                    snapFile,
                    text,
                    (tmp, id) => {
                        this.stillThere(tmp, id, `the temporary snapshot of ${unit} that was written`, unit);
                        renaming = id;
                    },
                    (tmp) => renameSync(tmp, snapFile),
                    unit
                );
                placed = true;
            } finally {
                if (!placed && renaming !== undefined) this.afterFailedRename(unit, known, snapFile, renaming);
            }
            // QA1 of round 16 (REQ-S139): a temporary snapshot was made whole, so what kept one from being made has gone
            // (a file system full, then not): should it come back before the next load, it is told again
            this.forgetCauses(unit, NO_TEMP);
            // R18SB-1 (REQ-S182): the snapshot of the document is the file written here now
            this.snapIs(unit, known, fileKey(snapId));
            known.snap = snapshot.rev;
            // R9SA-1 (REQ-S97): the rename was made in the root, not in another directory at its path
            this.stillThere(snapFile, snapId, `the snapshot of ${unit} that was written`, unit);
            this.syncDocDir(dir, known);
            // Entries at or below the snapshot are skipped on load; they are only kept for clients that are a
            // little behind. Once the log is large, all but the most recent of them are dropped (R2P-9).
            if (known.size > Math.max(this.compactAboveBytes, known.shortenAbove ?? 0)) {
                try {
                    this.compact(unit, fd, known, join(dir, 'log.jsonl'), snapshot.rev, snapId);
                } catch (e) {
                    // R12SA-3 (REQ-S140): the snapshot is in place and durable, and the call says so: the ledger
                    // (REQ-S77, REQ-S78) takes it for what it is, a stored snapshot. Only a refusal of the document
                    // (REQ-S52: the log changed behind the storage, the root replaced) is thrown, with its mark
                    // (REQ-S57): the document must be loaded again.
                    if ((e as { reload?: unknown } | null)?.reload === true) throw e;
                    // R12SA-1 (REQ-S140): not tried again before the log has grown by compactAboveBytes more, or the
                    // document is loaded again: what keeps it from being shortened is paid for once per that much
                    known.shortenAbove = known.size + this.compactAboveBytes;
                    // R13SA-3 (REQ-S139): told once per cause; one at the name of the copy as what a load found there is
                    this.tell(unit, causeOf('not shortened', e), `the log of ${unit} could not be shortened after the snapshot at revision ${snapshot.rev} was stored, and is not tried again before it has grown by ${this.compactAboveBytes} bytes more or the document is loaded again: ${e instanceof Error ? e.message : String(e)} (REQ-S140)`);
                }
            }
            stored = true;
        } finally {
            // QA1 of round 14 (REQ-S140, REQ-S39): the log was only read through `fd`, and the system lets go of a
            // descriptor whose close reports an error (a write of a network file system reported late) all the same. Such
            // a close does not change what the call says: a snapshot stored is told as stored, and the operator is told
            // of the close; a failure of the call stays the failure it is (a refusal keeps its mark, REQ-S57).
            try {
                closeSync(fd);
            } catch (e) {
                if (stored) this.tell(unit, causeOf('not closed', e), `the log of ${unit} could not be closed after the snapshot at revision ${snapshot.rev} was stored: ${e instanceof Error ? e.message : String(e)} (it was only read; the snapshot is stored, REQ-S140)`);
            }
        }
    }

    /**
     * Rewrite the log without the entries that a snapshot at `rev` makes unnecessary: all up to it but the
     * most recent `keepTail`, and of those only as many as fit in `keepTailBytes` (REQ-S35). The old log, read
     * through `fd`, stays whole until the new one replaces it, and neither is ever in memory as a whole
     * (REQ-S38); nor is anything kept per entry, however many `keepTail` allows (R4S-4).
     *
     * R12SA-1 (REQ-S140): the copy is made first, before the log is scanned. What keeps it from being made (something
     * at its name that cannot be taken away, REQ-S119) is found before the two scans, which cost some 0.5 ms of
     * thread CPU per MiB of log: a snapshot that cannot shorten the log costs what the snapshot costs. When the
     * snapshot makes nothing unnecessary after all, the copy is taken away again.
     */
    private compact(unit: string, fd: number, known: KnownLog, logFile: string, rev: number, snapId: FileId): void {
        const tmp = `${logFile}.tmp`;
        // The root is looked at right before the copy is made by path (REQ-S90). Whatever an earlier attempt left
        // there loses the name, and the copy is a new file (REQ-S113, R10SA-3).
        this.rootIsThere(unit);
        let next = this.newTemp(tmp);
        let now!: BigIntStats;
        let old!: BigIntStats;
        // which file the copy is: should anything fail from here on, only that file is taken away again (REQ-S26, QA5)
        let copied: FileId | undefined;
        let cut = 0;
        let floor = rev;
        try {
            copied = fstatSync(next, { bigint: true });
            // first: how many entries the snapshot covers, and where the ones after it start
            let seen = 0;
            let covered = 0;
            let lastSeen = rev;
            this.scan(fd, 0, (start, after, line) => {
                const r = revOf(line);
                // a line that does not begin as a storage writes one was not written by a storage: its revision is not
                // guessed (REQ-S53). The log was changed behind the storage (LIM-27): the document is refused (REQ-S52)
                if (Number.isNaN(r)) throw this.refuse(unit, new Error(`corrupt log for ${unit} at byte ${start}`));
                // entries are in order: stop at the first one after the snapshot
                if (r > rev) return false;
                seen++;
                covered = after;
                lastSeen = r;
            });
            // then: the earliest of the last `keepTail` of them from which on the bytes are within the bound
            cut = covered;
            floor = lastSeen;
            const skipped = seen - Math.min(seen, this.keepTail);
            if (skipped < seen) {
                let i = 0;
                this.scan(fd, 0, (start, _next, line) => {
                    if (i === seen) return false;
                    if (i++ < skipped || covered - start > this.keepTailBytes) return;
                    cut = start;
                    floor = revOf(line) - 1;
                    return false;
                });
            }
            if (cut === 0) {
                // nothing to leave out: the copy made for it goes again, and the log stays as it is (closed first, once:
                // a close that fails is what the call fails with, R16SA-5)
                const copy = next;
                next = -1;
                closeSync(copy);
                discard(tmp, copied);
                return;
            }
            const piece = Buffer.allocUnsafe(this.chunkBytes);
            for (let pos = cut; pos < known.size;) {
                const n = readSync(fd, piece, 0, Math.min(piece.length, known.size - pos), pos);
                // cut short behind the storage: the document is refused (REQ-S52)
                if (n === 0) throw this.refuse(unit, new Error(`the log ${logFile} ends at byte ${pos}, before the ${known.size} bytes left in it`));
                this.writeBytes(next, piece, n);
                pos += n;
            }
            this.sync(next);
            now = fstatSync(next, { bigint: true });
            // QB1 of round 13 (REQ-S140): the copy is closed before it is renamed. A close that fails (a write the
            // system reports late) fails a copy that is not the log yet, not a log that was shortened already.
            const copy = next;
            next = -1;
            closeSync(copy);
            // Copying a large log takes a while. Somebody who appended to it meanwhile (a second writer, LIM-10)
            // would lose that to the rename: give up instead, and take nothing more (REQ-S52).
            old = fstatSync(fd, { bigint: true });
            if (old.size !== BigInt(known.size) || old.mtimeNs !== known.mtimeNs) throw this.refuse(unit, new Error(changed(unit, old, known)));
            // The new log is renamed by path: not into another directory put at the root's path (REQ-S90). R9SA-1
            // (REQ-S97): what is renamed is the copy written here, over the log it was copied from, while the
            // snapshot that covers what is left out is the one written here.
            this.stillThere(tmp, now, `the shortened copy of the log of ${unit}`, unit);
            this.stillThere(logFile, old, `the log of ${unit} that was copied`, unit);
            this.stillThere(join(dirname(logFile), 'snapshot.json'), snapId, `the snapshot of ${unit} that was written`, unit);
        } catch (e) {
            // R16SA-5 (REQ-S174): the copy is closed once, and a close that fails then leaves the call's failure as it is
            // (a refusal keeps its mark, REQ-S57)
            if (next >= 0) {
                const copy = next;
                next = -1;
                cleanUp(() => closeSync(copy));
            }
            // A copy that is not the log is not kept: it would hold on to the space it took (REQ-S26). Only the copy
            // itself goes, not a file of a directory put at the root's path meanwhile (REQ-S66, QA5); the copy is then
            // taken away by the next load in the root (REQ-S27).
            if (copied) discard(tmp, copied);
            throw e;
        }
        // R13SA-4 (REQ-S140): a rename that reports an error may have been made all the same (a network file system
        // that sent it again, say): what is at the log's name says which, and what is remembered follows the disk
        let despite: { why: unknown } | undefined;
        try {
            renameSync(tmp, logFile);
        } catch (e) {
            const failed = e instanceof Error ? e.message : String(e);
            let there: FileId | null;
            try {
                there = identityOf(logFile);
            } catch (look) {
                // which log is there is not known: nothing is remembered of it, and the next write reads the disk first (the
                // tidy fix, R19SA-1: its snapshot stays listed)
                this.giveUp(unit, known);
                discard(tmp, copied);
                this.tell(unit, causeOf('not known whether shortened', look), `the log of ${unit} may or may not have been shortened after the snapshot at revision ${rev} was stored: the rename failed (${failed}), and what is at ${logFile} could not be looked at (${look instanceof Error ? look.message : String(look)}); it is read from the disk again before the document is written (REQ-S140)`);
                return;
            }
            const is = (id: FileId): boolean => there !== null && there.dev === id.dev && there.ino === id.ino;
            if (!is(now)) {
                discard(tmp, copied);
                // the log as it was: not shortened, and the caller says so; anything else was put there behind the storage (REQ-S52)
                if (is(old)) throw e;
                throw this.refuse(unit, new Error(`the log of ${unit} is neither the log that was copied nor its shortened copy, after the rename of the copy failed (${failed}): it was changed behind the storage`));
            }
            despite = { why: e };
        }
        // the log is the new file from here on, whether or not the directory entry is durable yet (REQ-S51); a rename
        // made in another directory at the root's path left the root's log as it was (REQ-S97)
        try {
            this.stillThere(logFile, now, `the shortened copy of the log of ${unit}`, unit);
        } catch (e) {
            // a refusal of the document (the root replaced, another file at the log's name) is one (REQ-S52)
            if ((e as { reload?: unknown } | null)?.reload === true) throw e;
            // R14SA-1 (REQ-S149 point 4): the rename was made, and the look at the root or at the log after it failed (EIO):
            // which log is at the name is not known. Nothing is remembered of it, and the next write reads the disk
            // first; no bound is set, and the operator is told what happened (the tidy fix, R19SA-1: its snapshot stays listed)
            this.giveUp(unit, known);
            this.tell(unit, causeOf('shortened, not looked at', e), `the log of ${unit} was shortened after the snapshot at revision ${rev} was stored, but what is at ${logFile} could not be looked at afterwards (${e instanceof Error ? e.message : String(e)}); it is read from the disk again before the document is written (REQ-S140, REQ-S149)`);
            return;
        }
        known.size -= cut;
        known.floor = floor;
        known.shortenAbove = undefined;
        // R13SA-1: listed as this document's log under its new numbers
        this.unlist(unit, known);
        known.dev = now.dev;
        known.ino = now.ino;
        known.mtimeNs = now.mtimeNs;
        this.logs.set(fileKey(now), unit);
        if (despite) this.tell(unit, causeOf('shortened despite', despite.why), `the log of ${unit} was shortened after the snapshot at revision ${rev} was stored, although the rename reported an error: ${despite.why instanceof Error ? despite.why.message : String(despite.why)} (REQ-S140)`);
        try {
            this.syncDocDir(dirname(logFile), known);
        } catch (e) {
            // R13SA-4, QA1 of round 13 (REQ-S140): the log is the shortened one, and what is remembered says so (an append
            // is not refused as if the log had changed behind the storage); its new name may not be durable yet, and
            // the next write to the document syncs the directory first (REQ-S51). No bar: the shortening was made.
            this.tell(unit, causeOf('shortened, not synced', e), `the log of ${unit} was shortened after the snapshot at revision ${rev} was stored, but its directory could not be synced: ${e instanceof Error ? e.message : String(e)} (the next write to the document syncs it first, REQ-S51, REQ-S140)`);
        }
    }

    /** Forget every document. Nothing is held open between calls, so there is nothing to close (REQ-S39). */
    close(): void {
        this.known.clear();
        this.logs.clear();
        this.snaps.clear();
        this.told.clear();
    }
}
