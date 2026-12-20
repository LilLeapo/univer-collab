/**
 * `FileStorage` written from the spec (06 §6), as the reference of the properties: what a call on one document gives,
 * what the document's files hold after it, and what the storage remembers of it (REQ-S39: where its log ends, where it
 * begins, its snapshot's revision; a document not remembered is read from the disk first, REQ-S27, with what such a read
 * repairs and tells). For a storage with no fault and nobody else at the log it remembers: load (REQ-S19, REQ-S27 steps
 * 2–5, REQ-S37, REQ-S53, REQ-S64, REQ-S67), create (REQ-S20, REQ-S26 step 2, REQ-S54), append (REQ-S21, REQ-S34,
 * REQ-S53), saveSnapshot (REQ-S22, REQ-S36, REQ-S54) and the shortening of the log after it (REQ-S35), the tail (REQ-S23).
 * Not collected (not `*.prop.test.ts`).
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../../src/index';
import type { Outcome } from './spec-storage';
import { specLine } from './storage-shapes';
import { isFileId, isRev, keyedText, readHead, readLineText, readSnapshotText, revAtStart, shownRev } from './spec-storage';

/** A document's files: the snapshot's text, the log's text, the logs set aside (by name). null: no such file. */
export interface Disk {
    snapshot: string | null;
    log: string | null;
    asides: Record<string, string>;
}

/** What the storage remembers of a document (REQ-S39): null when it reads the disk first. */
export interface Known {
    last: number;
    floor: number;
    snap: number;
}

export interface DocState {
    disk: Disk;
    known: Known | null;
}

export interface Options {
    keepTail: number;
    keepTailBytes: number;
    compactAboveBytes: number;
}

export interface Expect {
    outcome: Outcome;
    after: DocState;
    /** the heads of the notices the call gives, in order */
    notices: string[];
}

class Refusal extends Error {
    constructor(readonly head: string) {
        super(head);
    }
}

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** The complete lines of a log text, each with where it starts and its size in bytes (line break included), and what follows the last line break. */
export function linesOf(log: string): { lines: { text: string; start: number; size: number }[]; torn: string } {
    const lines: { text: string; start: number; size: number }[] = [];
    let start = 0;
    let at = 0;
    for (;;) {
        const nl = log.indexOf('\n', at);
        if (nl < 0) break;
        const text = log.slice(at, nl);
        const size = bytes(text) + 1;
        lines.push({ text, start, size });
        start += size;
        at = nl + 1;
    }
    return { lines, torn: log.slice(at) };
}

/** REQ-S37: the name a log that ends before its snapshot at `rev` is set aside to (no directory is ever at it here). */
export const asideOf = (rev: number): string => `log.jsonl.before-${rev}`;

/** What a read of the document gives (REQ-S27): the value, the files and the record after it, the notices; or the refusal. */
function read(unit: string, d: Disk, o: Options, dir: string): { value: { snapshot: StoredSnapshot; entries: Entry[]; tail: Entry[] } | null; disk: Disk; known: Known | null; notices: string[] } {
    if (d.snapshot === null) return { value: null, disk: d, known: null, notices: [] };
    const s = readSnapshotText(d.snapshot);
    if ('err' in s) throw new Refusal(readHead('snapshot', unit, s.err));
    const snap = s.ok;
    const fresh: Known = { last: snap.rev, floor: snap.rev, snap: snap.rev };
    if (d.log === null) {
        return { value: { snapshot: snap, entries: [], tail: [] }, disk: { ...d, log: '' }, known: fresh, notices: [`no log next to the snapshot at revision ${snap.rev}; a new one starts at the snapshot`] };
    }
    const { lines, torn } = linesOf(d.log);
    const entries: Entry[] = [];
    const before: { e: Entry; size: number }[] = [];
    let first: number | undefined;
    let last: number | undefined;
    for (const l of lines) {
        const r = readLineText(l.text);
        if ('err' in r) throw new Refusal(readHead('line', unit, r.err, `byte ${l.start}`));
        const e = r.ok;
        if (last !== undefined && e.rev !== last + 1) throw new Refusal(`log gap for ${unit}: expected ${last + 1}, found ${e.rev}`);
        first ??= e.rev;
        last = e.rev;
        if (e.rev > snap.rev) {
            if (entries.length === 0 && e.rev !== snap.rev + 1) throw new Refusal(`log for ${unit} does not continue the snapshot`);
            entries.push(e);
        } else before.push({ e, size: l.size });
    }
    if (last !== undefined && last < snap.rev) {
        // REQ-S37: set aside as it was found (a torn line and all), and a new log at the snapshot
        const name = asideOf(snap.rev);
        return {
            value: { snapshot: snap, entries: [], tail: [] },
            disk: { snapshot: d.snapshot, log: '', asides: { ...d.asides, [name]: d.log } },
            known: fresh,
            notices: [`the log ends at revision ${last} and does not reach the snapshot at ${snap.rev}; it is moved to ${dir}/${name} and a new log starts at the snapshot`],
        };
    }
    // REQ-S23, REQ-S35: the tail is the most recent entries up to the snapshot, at most keepTail of them, within keepTailBytes
    const tail: Entry[] = [];
    let sum = 0;
    for (let i = before.length - 1; i >= 0; i--) {
        if (tail.length + 1 > o.keepTail || sum + before[i]!.size > o.keepTailBytes) break;
        sum += before[i]!.size;
        tail.unshift(before[i]!.e);
    }
    const end = entries.length ? entries[entries.length - 1]!.rev : snap.rev;
    return {
        value: { snapshot: snap, entries, tail },
        // a torn line (no line break after it) is cut (REQ-S27 step 5)
        disk: { ...d, log: d.log.slice(0, d.log.length - torn.length) },
        known: { last: end, floor: first === undefined ? end : first - 1, snap: snap.rev },
        notices: [],
    };
}

/** REQ-S35: the log after a snapshot at `rev`: the lines up to it left out but the most recent that fit keepTail and keepTailBytes; null when none is left out. */
export function shortened(log: string, rev: number, o: Options): { log: string; floor: number } | null {
    const { lines } = linesOf(log);
    let seen = 0;
    let covered = 0;
    let lastSeen = rev;
    for (const l of lines) {
        const r = revAtStart(l.text);
        if (r > rev) break;
        seen++;
        covered = l.start + l.size;
        lastSeen = r;
    }
    let cut = covered;
    let floor = lastSeen;
    const skipped = seen - Math.min(seen, o.keepTail);
    for (let i = skipped; i < seen; i++) {
        if (covered - lines[i]!.start <= o.keepTailBytes) {
            cut = lines[i]!.start;
            floor = revAtStart(lines[i]!.text) - 1;
            break;
        }
    }
    if (cut === 0) return null;
    return { log: Buffer.from(log, 'utf8').subarray(cut).toString('utf8'), floor };
}

export type FileCall = { kind: 'load'; unit: unknown } | { kind: 'create'; unit: unknown; snapshot: StoredSnapshot } | { kind: 'append'; unit: unknown; entry: Entry } | { kind: 'save'; unit: unknown; snapshot: StoredSnapshot };

/** What `call` gives and leaves, from the document's files and record before it; `dir` is the document's directory (as notices name it). */
export function expectFile(call: FileCall, st: DocState, o: Options, dir: string): Expect {
    const unit = call.unit;
    const fail = (head: string, after: DocState = st, notices: string[] = []): Expect => ({ outcome: { head }, after, notices });
    if (!isFileId(unit)) return fail('invalid document id');
    const d = st.disk;
    if (call.kind === 'load') {
        try {
            const r = read(unit, d, o, dir);
            return { outcome: { value: JSON.stringify(r.value) }, after: { disk: r.disk, known: r.known }, notices: r.notices };
        } catch (e) {
            // REQ-S39: whatever was remembered belongs to an earlier life of the document (the read forgets it first)
            if (e instanceof Refusal) return fail(e.head, { disk: d, known: null });
            throw e;
        }
    }
    if (call.kind === 'create') {
        const rev = (call.snapshot as Partial<StoredSnapshot> | null)?.rev;
        if (!isRev(rev)) return fail(`snapshot of ${unit} has no valid revision: ${shownRev(rev)}`);
        const text = JSON.stringify(call.snapshot);
        if (keyedText(text)) return fail(`the snapshot of ${unit} has a key with a backslash`);
        if (d.snapshot !== null) return fail(`document ${unit} exists`);
        // from here on what was remembered is forgotten (an earlier life of a document of that name)
        if (d.log !== null && d.log.length > 0) return fail(`document ${unit} has a log but no snapshot; refusing to overwrite it`, { disk: d, known: null });
        return { outcome: { value: 'undefined' }, after: { disk: { snapshot: text, log: '', asides: d.asides }, known: { last: rev, floor: rev, snap: rev } }, notices: [] };
    }
    const rev = call.kind === 'append' ? (call.entry as Partial<Entry> | null)?.rev : (call.snapshot as Partial<StoredSnapshot> | null)?.rev;
    if (!isRev(rev)) return fail(call.kind === 'append' ? `entry for ${unit} has no valid revision: ${shownRev(rev)}` : `snapshot of ${unit} has no valid revision: ${shownRev(rev)}`);
    const text = call.kind === 'append' ? specLine(call.entry) : JSON.stringify(call.snapshot);
    if (keyedText(text)) return fail(call.kind === 'append' ? `the entry of ${unit} at revision ${rev} has a key with a backslash` : `the snapshot of ${unit} has a key with a backslash`);
    let disk = d;
    let known = st.known;
    let notices: string[] = [];
    if (known === null) {
        try {
            const r = read(unit, d, o, dir);
            if (r.value === null) return fail(`document ${unit} not found`, { disk: d, known: null });
            disk = r.disk;
            known = r.known!;
            notices = r.notices;
        } catch (e) {
            if (e instanceof Refusal) return fail(e.head, { disk: d, known: null });
            throw e;
        }
    }
    const k = known;
    const kept: DocState = { disk, known: k };
    if (call.kind === 'append') {
        if (rev !== k.last + 1) return fail(`log gap for ${unit}: have ${k.last}, got ${rev}`, kept, notices);
        return { outcome: { value: 'undefined' }, after: { disk: { ...disk, log: `${disk.log}${text}\n` }, known: { ...k, last: rev } }, notices };
    }
    if (rev > k.last) return fail(`snapshot of ${unit} at ${rev} is beyond the log, which ends at ${k.last}`, kept, notices);
    if (rev < k.floor) return fail(`snapshot of ${unit} at ${rev} is before the log, which starts after ${k.floor}`, kept, notices);
    if (rev < k.snap) return fail(`snapshot of ${unit} at ${rev} is older than the stored one at ${k.snap}`, kept, notices);
    const short = bytes(disk.log!) > o.compactAboveBytes ? shortened(disk.log!, rev, o) : null;
    return {
        outcome: { value: 'undefined' },
        after: { disk: { ...disk, snapshot: text, log: short ? short.log : disk.log }, known: { ...k, snap: rev, floor: short ? short.floor : k.floor } },
        notices,
    };
}
