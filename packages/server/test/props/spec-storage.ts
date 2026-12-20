/**
 * The storages' rules written from the spec (06 §4, §5, §6), as references for the properties of
 * `packages/server/test/props/`: how a text is read (a snapshot file, REQ-S27 step 2, REQ-S115; a line of a log,
 * REQ-S53, REQ-S27 step 4), whether it has a key with a backslash (REQ-S67), whether it gives itself back (REQ-S64), and
 * `MemoryModel`, the table of 06 §5. Not collected as a test (not `*.prop.test.ts`).
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../../src/index';
import { specLine } from './storage-shapes';

/** 06 REQ-S54: a revision is a whole number from 0 up. */
export const isRev = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
/** how a revision that is none is named in the storages' messages */
export const shownRev = (x: unknown): string => (typeof x === 'number' ? String(x) : typeof x);
/** 05 `isId`: 1 to 128 characters */
export const isProtocolId = (x: unknown): x is string => typeof x === 'string' && x.length >= 1 && x.length <= 128;
/** 06 REQ-S24: the ids `FileStorage` has a directory for */
export const isFileId = (x: unknown): x is string => typeof x === 'string' && /^[\w.-]{1,128}$/.test(x) && x.replace(/[A-Z_.]/g, '__').length <= 255;

/**
 * 06 REQ-S67: whether a JSON text has an object key that, decoded, holds a backslash: a string followed by `:` whose
 * escapes write one (`\\`, `\`, `\`). Read off the text as JSON writes it, without parsing it.
 */
export function keyedText(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        if (text[i] !== '"') continue;
        let backslash = false;
        let j = i + 1;
        for (; j < text.length && text[j] !== '"'; j++) {
            if (text[j] !== '\\') continue;
            const next = text[j + 1];
            if (next === '\\') backslash = true;
            if (next === 'u' && /^005[cC]$/.test(text.slice(j + 2, j + 6))) backslash = true;
            j++;
        }
        let k = j + 1;
        while (k < text.length && /\s/.test(text[k]!)) k++;
        if (backslash && text[k] === ':') return true;
        i = j;
    }
    return false;
}

export type Read<T> = { ok: T } | { err: 'corrupt' | 'keyed' | 'unreadable' };

/** 06 REQ-S27 step 2, REQ-S115: a snapshot text as both storages read it. */
export function readSnapshotText(text: string): Read<StoredSnapshot> {
    if (keyedText(text)) return { err: 'keyed' };
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch {
        return { err: 'corrupt' };
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v) || !isRev((v as { rev?: unknown }).rev)) {
        // an array is an object to the rule ("no object whose rev is …"): it has no rev
        return { err: 'corrupt' };
    }
    if (text.includes('\\') && JSON.stringify(v) !== text) return { err: 'unreadable' };
    return { ok: v as StoredSnapshot };
}

const LINE_START = /^\{"rev":(\d+)[,}]/;

/** 06 REQ-S53: the revision a line begins with, or NaN. */
export const revAtStart = (text: string): number => {
    const m = LINE_START.exec(text.slice(0, 32));
    return m ? Number(m[1]) : Number.NaN;
};

/** 06 REQ-S53, REQ-S27 step 4 (the first three items), REQ-S115: a line of a log as both storages read it. */
export function readLineText(text: string): Read<Entry> {
    const rev = revAtStart(text);
    if (Number.isNaN(rev)) return { err: 'corrupt' };
    if (keyedText(text)) return { err: 'keyed' };
    let v: unknown;
    try {
        v = JSON.parse(text);
    } catch {
        return { err: 'corrupt' };
    }
    if (typeof v !== 'object' || v === null || (v as { rev?: unknown }).rev !== rev || !isRev(rev)) return { err: 'corrupt' };
    if (text.includes('\\') && specLine(v as Entry) !== text) return { err: 'unreadable' };
    return { ok: v as Entry };
}

/** The head of the message a storage throws for a text read so (the rest of each message is its explanation). */
export function readHead(what: 'snapshot' | 'line', unit: string, err: 'corrupt' | 'keyed' | 'unreadable', at = ''): string {
    if (what === 'snapshot') return err === 'corrupt' ? `corrupt snapshot for ${unit}` : err === 'keyed' ? `the snapshot of ${unit} has a key with a backslash` : `the snapshot of ${unit} cannot be read back`;
    return err === 'corrupt' ? `corrupt log for ${unit} at ${at}` : err === 'keyed' ? `the line of the log of ${unit} at ${at} has a key with a backslash` : `the line of the log of ${unit} at ${at} cannot be read back`;
}

/** What a call gives: a value (compared by its JSON text, keys in order), or a rejection's message head and mark. */
export type Outcome = { value: string } | { head: string; reload?: boolean };

export class ModelError extends Error {
    constructor(readonly head: string) {
        super(head);
    }
}

interface Doc {
    snapshot: string;
    at: number;
    entries: string[];
    last: number;
    unread: boolean;
}

/**
 * The table of 06 §5 (`MemoryStorage`), written out: ids (REQ-S24, LIM-100), arguments (REQ-S54, REQ-S67), the texts put
 * back by `restore` read as files are (REQ-S115), judged before the first write (R12SB-3), the checks in `FileStorage`'s
 * order and words (R13SB-3). `keepTail` as the hook of the same name.
 */
export class MemoryModel {
    readonly docs = new Map<unknown, Doc>();
    constructor(readonly keepTail = 6000) {}

    private judge(unit: string, d: Doc): { snapshot: StoredSnapshot; all: Entry[] } {
        const s = readSnapshotText(d.snapshot);
        if ('err' in s) throw new ModelError(readHead('snapshot', unit, s.err));
        const all = d.entries.map((t, i) => {
            const e = readLineText(t);
            if ('err' in e) throw new ModelError(readHead('line', unit, e.err, `entry ${i}`));
            return e.ok;
        });
        return { snapshot: s.ok, all };
    }

    load(unit: unknown): { snapshot: StoredSnapshot; entries: Entry[]; tail: Entry[] } | null {
        if (!isProtocolId(unit)) throw new ModelError('invalid document id');
        const d = this.docs.get(unit);
        if (!d) return null;
        const { snapshot, all } = this.judge(unit, d);
        d.unread = false;
        return { snapshot, entries: all.filter((e) => e.rev > snapshot.rev), tail: all.filter((e) => e.rev <= snapshot.rev) };
    }

    create(unit: unknown, snapshot: StoredSnapshot): void {
        if (!isProtocolId(unit)) throw new ModelError('invalid document id');
        const rev = (snapshot as Partial<StoredSnapshot> | null | undefined)?.rev;
        if (!isRev(rev)) throw new ModelError(`snapshot of ${unit} has no valid revision: ${shownRev(rev)}`);
        const text = JSON.stringify(snapshot);
        if (keyedText(text)) throw new ModelError(`the snapshot of ${unit} has a key with a backslash`);
        if (this.docs.has(unit)) throw new ModelError(`document ${unit} exists`);
        this.docs.set(unit, { snapshot: text, at: rev, entries: [], last: rev, unread: false });
    }

    append(unit: unknown, entry: Entry): void {
        if (!isProtocolId(unit)) throw new ModelError('invalid document id');
        const rev = (entry as Partial<Entry> | null | undefined)?.rev;
        if (!isRev(rev)) throw new ModelError(`entry for ${unit} has no valid revision: ${shownRev(rev)}`);
        const text = specLine(entry);
        if (keyedText(text)) throw new ModelError(`the entry of ${unit} at revision ${rev} has a key with a backslash`);
        const d = this.docs.get(unit);
        if (!d) throw new ModelError(`document ${unit} not found`);
        if (d.unread) {
            this.judge(unit, d);
            d.unread = false;
        }
        if (rev !== d.last + 1) throw new ModelError(`log gap for ${unit}: have ${d.last}, got ${rev}`);
        d.entries.push(text);
        d.last = rev;
    }

    saveSnapshot(unit: unknown, snapshot: StoredSnapshot): void {
        if (!isProtocolId(unit)) throw new ModelError('invalid document id');
        const rev = (snapshot as Partial<StoredSnapshot> | null | undefined)?.rev;
        if (!isRev(rev)) throw new ModelError(`snapshot of ${unit} has no valid revision: ${shownRev(rev)}`);
        const text = JSON.stringify(snapshot);
        if (keyedText(text)) throw new ModelError(`the snapshot of ${unit} has a key with a backslash`);
        const d = this.docs.get(unit);
        if (!d) throw new ModelError(`document ${unit} not found`);
        if (d.unread) {
            this.judge(unit, d);
            d.unread = false;
        }
        if (rev > d.last) throw new ModelError(`snapshot of ${unit} at ${rev} is beyond the log, which ends at ${d.last}`);
        if (rev < d.at) throw new ModelError(`snapshot of ${unit} at ${rev} is older than the stored one at ${d.at}`);
        const revs = d.entries.map((t, i) => {
            const r = revAtStart(t);
            if (Number.isNaN(r)) throw new ModelError(`corrupt log for ${unit} at entry ${i}`);
            return r;
        });
        d.entries = d.entries.filter((_t, i) => revs[i]! > rev - this.keepTail);
        d.snapshot = text;
        d.at = rev;
    }

    /** the hook: a copy put back; without `at`, the revision is read from the snapshot, never parsed when keyed (R9SA-4) */
    restore(unit: unknown, copy: { snapshot: string; at?: number; entries: string[]; last: number }): void {
        if (copy.at === undefined && keyedText(copy.snapshot)) throw new ModelError(`the snapshot of ${String(unit)} put back has a key with a backslash`);
        let at = copy.at;
        if (at === undefined) {
            const s = readSnapshotText(copy.snapshot);
            at = 'ok' in s ? s.ok.rev : Number.NaN;
        }
        this.docs.set(unit, { snapshot: copy.snapshot, at, entries: [...copy.entries], last: copy.last, unread: true });
    }
}

/** Runs `f` (sync or async), and says how it ended: its value's JSON text, or the rejection's message and mark. */
export async function outcomeOf(f: () => unknown): Promise<Outcome & { message?: string }> {
    try {
        const v = await f();
        return { value: v === undefined ? 'undefined' : JSON.stringify(v) };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return { head: message, message, ...((e as { reload?: unknown } | null)?.reload === true ? { reload: true } : {}) };
    }
}

/** Whether an outcome agrees with the model's: the same value text, or a message that starts with the model's head. */
export function agrees(got: Outcome, want: Outcome): boolean {
    if ('value' in want) return 'value' in got && got.value === want.value;
    return 'head' in got && got.head.startsWith(want.head) && (got.reload === true) === (want.reload === true);
}

/** 06 REQ-S24: the directory of a document: every capital, `_` and `.` written as `_` and one more character. */
export const dirNameOf = (unit: string): string => unit.replace(/[A-Z_.]/g, (c) => (c === '_' ? '__' : c === '.' ? '_-' : `_${c.toLowerCase()}`));

/** The two storages' messages for one rule differ only in the unit of a position (LIM-100): `at entry <i>` / `at byte <b>`. */
export const samePlace = (m: string): string => m.replace(/at (entry|byte) \d+/g, 'at <pos>');
