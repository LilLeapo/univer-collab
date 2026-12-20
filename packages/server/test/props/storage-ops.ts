/**
 * Histories of storage calls for the properties that compare the storages with each other and with the table of 06 §5
 * (`MemoryModel`): creates, appends, snapshots, loads, and copies put back by hand (`restore` for `MemoryStorage`, the
 * files written for `FileStorage`, as an operator puts back a backup; 06 REQ-S115). Revisions are picked against the
 * history so far (the next one, the same, one skipped, one back, or one that is no revision, REQ-S54).
 */
import type { Entry } from '@univer-collab/protocol';
import type { MemoryStorage, StoredSnapshot } from '../../src/index';
import type { Backslash, LineText, SnapText } from './storage-shapes';
import type { MemoryModel, Outcome } from './spec-storage';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { FileStorage } from '../../src/index';
import { backslashes, badRevs, entryBody, entryOf, fileIds, lineText, lineTexts, nonIds, snapshotBody, snapshotOf, snapText, snapTexts, withBackslashKey } from './storage-shapes';
import { dirNameOf, ModelError, outcomeOf, revAtStart } from './spec-storage';

export type RevPick = 'next' | 'same' | 'skip' | 'back' | { bad: unknown };
const revPicks: fc.Arbitrary<RevPick> = fc.oneof({ weight: 6, arbitrary: fc.constant<RevPick>('next') }, { weight: 3, arbitrary: fc.constantFrom<RevPick>('same', 'skip', 'back') }, { weight: 1, arbitrary: badRevs.map((bad): RevPick => ({ bad })) });

export type Op =
    | { t: 'create'; u: number; rev: RevPick; body: Omit<StoredSnapshot, 'rev'>; bs: Backslash }
    | { t: 'append'; u: number; rev: RevPick; body: Record<string, unknown>; bs: Backslash; revAt: number }
    | { t: 'save'; u: number; rev: RevPick; body: Omit<StoredSnapshot, 'rev'>; bs: Backslash }
    | { t: 'load'; u: number }
    | { t: 'restore'; u: number; s: number; snap: SnapText; tail: LineText[]; after: LineText[]; withAt: boolean; body: Omit<StoredSnapshot, 'rev'>; line: Record<string, unknown> };

/** unit 0 and 1 are ids of the grammar of REQ-S24, unit 2 is no id of the protocol */
const unit = fc.oneof({ weight: 5, arbitrary: fc.constantFrom(0, 1) }, { weight: 1, arbitrary: fc.constant(2) });

export interface OpsOptions {
    /** put copies back (restore / files) */
    restores?: boolean;
    /** keys with a backslash in what is written */
    backslash?: boolean;
    /** revisions that are none, and units that are no id */
    hostile?: boolean;
}

export function opArb(o: OpsOptions = {}): fc.Arbitrary<Op> {
    const u = o.hostile === false ? fc.constantFrom(0, 1) : unit;
    const bs = o.backslash === false ? fc.constant<Backslash>('none') : backslashes;
    const rev = o.hostile === false ? fc.constantFrom<RevPick>('next', 'next', 'next', 'same', 'skip', 'back') : revPicks;
    const arbs: fc.Arbitrary<Op>[] = [
        fc.record({ t: fc.constant('create' as const), u, rev, body: snapshotBody, bs }),
        fc.record({ t: fc.constant('append' as const), u, rev, body: entryBody, bs, revAt: fc.nat(3) }),
        fc.record({ t: fc.constant('append' as const), u, rev, body: entryBody, bs, revAt: fc.nat(3) }),
        fc.record({ t: fc.constant('save' as const), u, rev, body: snapshotBody, bs }),
        fc.record({ t: fc.constant('load' as const), u }),
    ];
    if (o.restores !== false) {
        arbs.push(fc.record({ t: fc.constant('restore' as const), u: fc.constantFrom(0, 1), s: fc.nat(3), snap: snapTexts, tail: fc.array(lineTexts, { maxLength: 2 }), after: fc.array(lineTexts, { maxLength: 3 }), withAt: fc.boolean(), body: snapshotBody, line: entryBody }));
    }
    return fc.oneof(...arbs);
}

export const histories = (o: OpsOptions = {}, max = 9): fc.Arbitrary<{ ids: [string, string]; bad: unknown; ops: Op[] }> =>
    fc.record({
        ids: fc.uniqueArray(fileIds, { minLength: 2, maxLength: 2 }).map((a) => [a[0]!, a[1]!] as [string, string]),
        bad: nonIds,
        // a history begins with a create, mostly
        ops: fc.tuple(fc.record({ t: fc.constant('create' as const), u: fc.constant(0), rev: fc.constant<RevPick>('next'), body: snapshotBody, bs: fc.constant<Backslash>('none') }), fc.array(opArb(o), { minLength: 1, maxLength: max })).map(([c, rest]) => [c as Op, ...rest]),
    });

/** The call an op makes, with its arguments decided against the model's state (the reference of the revisions). */
export interface Call {
    kind: 'create' | 'append' | 'save' | 'load' | 'restore';
    unit: unknown;
    snapshot?: StoredSnapshot;
    entry?: Entry;
    copy?: { snapshot: string; at?: number; entries: string[]; last: number };
}

function pick(p: RevPick, next: number, same: number, skip: number, back: number): unknown {
    if (typeof p === 'object') return p.bad;
    return p === 'next' ? next : p === 'same' ? same : p === 'skip' ? skip : back;
}

export function callOf(op: Op, ids: [string, string], bad: unknown, model: MemoryModel): Call {
    const unit = op.u === 2 ? bad : ids[op.u];
    const d = model.docs.get(unit);
    const last = d?.last ?? 0;
    const at = d?.at ?? 0;
    switch (op.t) {
        case 'create': {
            const rev = pick(op.rev, 0, 1, 2, 3) as number;
            return { kind: 'create', unit, snapshot: withBackslashKey(snapshotOf(rev, op.body) as unknown as Record<string, unknown>, op.bs) as unknown as StoredSnapshot };
        }
        case 'append': {
            const rev = pick(op.rev, last + 1, last, last + 2, Math.max(0, last - 1)) as number;
            return { kind: 'append', unit, entry: entryOf(rev, withBackslashKey(op.body, op.bs), op.revAt) };
        }
        case 'save': {
            const rev = pick(op.rev, last, at, last + 1, Math.max(0, at - 1)) as number;
            return { kind: 'save', unit, snapshot: withBackslashKey(snapshotOf(rev, op.body) as unknown as Record<string, unknown>, op.bs) as unknown as StoredSnapshot };
        }
        case 'load':
            return { kind: 'load', unit };
        case 'restore': {
            const s = op.s;
            // the tail ends at the snapshot and begins at 0 at the earliest
            const tail = op.tail.slice(0, s + 1);
            const first = s - tail.length + 1;
            const kinds = [...tail, ...op.after];
            const entries = kinds.map((k, i) => lineText(k, first + i, op.line));
            const lastRev = kinds.length === 0 ? s : first + kinds.length - 1;
            // a copy's last revision is the one its last line begins with, when it begins as a line does
            const lastLine = entries.length ? revAtStart(entries[entries.length - 1]!) : s;
            return { kind: 'restore', unit, copy: { snapshot: snapText(op.snap, s, op.body), ...(op.withAt ? { at: s } : {}), entries, last: Number.isNaN(lastLine) ? lastRev : lastLine } };
        }
    }
}

/** What the model says of a call (and the model goes on from it). */
export function modelOutcome(model: MemoryModel, c: Call): Outcome {
    try {
        let v: unknown;
        if (c.kind === 'create') model.create(c.unit, c.snapshot!);
        else if (c.kind === 'append') model.append(c.unit, c.entry!);
        else if (c.kind === 'save') model.saveSnapshot(c.unit, c.snapshot!);
        else if (c.kind === 'load') v = model.load(c.unit);
        else model.restore(c.unit, c.copy!);
        return { value: v === undefined ? 'undefined' : JSON.stringify(v) };
    } catch (e) {
        if (e instanceof ModelError) return { head: e.head };
        throw e;
    }
}

/** The call on a `MemoryStorage`. */
export function onMemory(m: MemoryStorage, c: Call): Promise<Outcome & { message?: string }> {
    return outcomeOf(() => {
        if (c.kind === 'create') return m.create(c.unit as string, c.snapshot!);
        if (c.kind === 'append') return m.append(c.unit as string, c.entry!);
        if (c.kind === 'save') return m.saveSnapshot(c.unit as string, c.snapshot!);
        if (c.kind === 'load') return m.load(c.unit as string);
        m.restore(c.unit as string, c.copy!);
        return undefined;
    });
}

/**
 * The call on `FileStorage` (the one in `box`, made again on the same root after a copy is put back: an operator puts a
 * backup back under a stopped process). A copy is written as the two files; one `MemoryStorage.restore` refuses
 * (R9SA-4) is not written.
 */
export async function onFile(box: { s: FileStorage; root: string }, c: Call, memoryTookIt: boolean): Promise<Outcome & { message?: string }> {
    if (c.kind === 'restore') {
        if (!memoryTookIt) return { value: 'undefined' };
        const dir = join(box.root, dirNameOf(c.unit as string));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'snapshot.json'), c.copy!.snapshot);
        writeFileSync(join(dir, 'log.jsonl'), c.copy!.entries.map((l) => `${l}\n`).join(''));
        box.s.close();
        box.s = new FileStorage(box.root, { fsync: false });
        return { value: 'undefined' };
    }
    return outcomeOf(() => {
        if (c.kind === 'create') return box.s.create(c.unit as string, c.snapshot!);
        if (c.kind === 'append') return box.s.append(c.unit as string, c.entry!);
        if (c.kind === 'save') return box.s.saveSnapshot(c.unit as string, c.snapshot!);
        return box.s.load(c.unit as string);
    });
}
