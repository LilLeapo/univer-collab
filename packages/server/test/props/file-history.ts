/**
 * Histories of calls on one document of a `FileStorage`, with files put back by hand between them (a snapshot, a log, or
 * both, of generated kinds: 06 REQ-S115), and the storage made again or not; each call checked against `spec-file.ts`:
 * what it gives (value, or message head and mark), the notices it gives, and the document's directory after it (the
 * snapshot, the log, the logs set aside, and nothing else: REQ-S26). Used by the property files of several families,
 * each with its own weights. Not collected (not `*.prop.test.ts`).
 */
import type { StoredSnapshot } from '../../src/index';
import type { Backslash, LineText, SnapText } from './storage-shapes';
import type { DocState, Expect, FileCall, Options } from './spec-file';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { FileStorage } from '../../src/index';
import { holds, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import type { World } from './fsworld';
import { W } from './fsworld';
import { backslashes, badRevs, entryBody, entryOf, fileIds, lineText, lineTexts, nonIds, snapshotBody, snapshotOf, snapText, snapTexts, specLine, withBackslashKey } from './storage-shapes';
import { expectFile, linesOf } from './spec-file';
import { agrees, dirNameOf, outcomeOf, readSnapshotText, revAtStart } from './spec-storage';

export type AppendPick = 'next' | 'same' | 'skip' | 'back' | { bad: unknown };
export type SavePick = 'last' | 'last-1' | 'snap' | 'snap-1' | 'floor' | 'floor-1' | 'beyond' | 'mid' | { bad: unknown };

export interface PutLog {
    /** where the log starts, from the revision of the snapshot put back */
    from: number;
    count: number;
    /** a revision skipped before this line */
    gapAt: number;
    /** a line of another kind at this place */
    bad: { at: number; kind: LineText } | null;
    /** bytes of a line torn by a crash after the last line break */
    torn: number;
    body: Record<string, unknown>;
}

export type Op =
    | { t: 'create'; u: number; rev: number | { bad: unknown }; body: Omit<StoredSnapshot, 'rev'>; bs: Backslash }
    | { t: 'append'; u: number; rev: AppendPick; body: Record<string, unknown>; bs: Backslash; revAt: number }
    /** an append at the next revision whose write fails (nothing written, or all of it and an error all the same), or whose fsync fails */
    | { t: 'appendFault'; fault: 'write-at' | 'write-after' | 'fsync-at'; body: Record<string, unknown>; revAt: number }
    | { t: 'save'; u: number; rev: SavePick; body: Omit<StoredSnapshot, 'rev'>; bs: Backslash }
    | { t: 'load'; u: number }
    | { t: 'reopen' }
    | { t: 'put'; snap: { kind: SnapText; off: number; body: Omit<StoredSnapshot, 'rev'> } | 'keep' | 'none'; log: PutLog | 'keep' | 'none' | 'empty'; reopen: boolean };

export interface HistoryOptions {
    /** keys with a backslash in what is written (default: some) */
    backslash?: boolean;
    /** how often (against 9) */
    backslashWeight?: number;
    /** revisions that are none, and a unit that is no id (default: some) */
    hostile?: boolean;
    /** files put back by hand (default: yes) */
    putBacks?: boolean;
    /** kinds of snapshot text put back (default: all of `snapTexts`) */
    snapKinds?: fc.Arbitrary<SnapText>;
    /** kinds of line put back (default: all of `lineTexts`) */
    lineKinds?: fc.Arbitrary<LineText>;
    /** weights of the calls: create, append, save, load, reopen, put */
    weights?: [number, number, number, number, number, number];
    /** at most this many calls after the first create */
    max?: number;
    /** appends whose write or fsync fails (only where `node:fs` is the fs world's), against the weight of the appends */
    faults?: number;
}

const putLog = (kinds: fc.Arbitrary<LineText>): fc.Arbitrary<PutLog> =>
    fc.record({
        from: fc.integer({ min: -4, max: 2 }),
        count: fc.nat(6),
        gapAt: fc.oneof({ weight: 5, arbitrary: fc.constant(-1) }, { weight: 1, arbitrary: fc.nat(5) }),
        bad: fc.oneof({ weight: 2, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.record({ at: fc.nat(5), kind: kinds }) }),
        torn: fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 20 }) }),
        body: entryBody,
    });

export function opArb(o: HistoryOptions = {}): fc.Arbitrary<Op> {
    const u = o.hostile === false ? fc.constant(0) : fc.oneof({ weight: 12, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.constant(1) });
    // a key with a backslash in one write of ten (or as often as `backslashWeight` says, against 9 without)
    const bs = o.backslash === false ? fc.constant<Backslash>('none') : fc.oneof({ weight: 9, arbitrary: fc.constant<Backslash>('none') }, { weight: o.backslashWeight ?? 1, arbitrary: backslashes });
    const bad = o.hostile === false ? [] : [{ weight: 1, arbitrary: badRevs.map((b) => ({ bad: b })) }];
    const appendRev: fc.Arbitrary<AppendPick> = fc.oneof(...([{ weight: 8, arbitrary: fc.constant('next') }, { weight: 3, arbitrary: fc.constantFrom<AppendPick>('same', 'skip', 'back') }, ...bad] as fc.WeightedArbitrary<AppendPick>[]));
    const saveRev: fc.Arbitrary<SavePick> = fc.oneof(...([{ weight: 6, arbitrary: fc.constantFrom<SavePick>('last', 'last', 'last-1', 'mid') }, { weight: 4, arbitrary: fc.constantFrom<SavePick>('snap', 'snap-1', 'floor', 'floor-1', 'beyond') }, ...bad] as fc.WeightedArbitrary<SavePick>[]));
    const createRev: fc.Arbitrary<number | { bad: unknown }> = fc.oneof(...([{ weight: 8, arbitrary: fc.nat(3) }, ...bad] as fc.WeightedArbitrary<number | { bad: unknown }>[]));
    const w = o.weights ?? [1, 6, 4, 2, 1, 2];
    // half of the snapshots put back are the storage's own text
    const snapKinds = o.snapKinds ?? fc.oneof(fc.constant<SnapText>('good'), snapTexts);
    const lineKinds = o.lineKinds ?? lineTexts;
    const arbs: fc.WeightedArbitrary<Op>[] = [
        { weight: w[0], arbitrary: fc.record({ t: fc.constant('create' as const), u, rev: createRev, body: snapshotBody, bs }) },
        { weight: w[1], arbitrary: fc.record({ t: fc.constant('append' as const), u, rev: appendRev, body: entryBody, bs, revAt: fc.nat(3) }) },
        { weight: w[2], arbitrary: fc.record({ t: fc.constant('save' as const), u, rev: saveRev, body: snapshotBody, bs }) },
        { weight: w[3], arbitrary: fc.record({ t: fc.constant('load' as const), u }) },
        { weight: w[4], arbitrary: fc.constant<Op>({ t: 'reopen' }) },
        { weight: o.faults ?? 0, arbitrary: fc.record({ t: fc.constant('appendFault' as const), fault: fc.constantFrom<'write-at' | 'write-after' | 'fsync-at'>('write-at', 'write-after', 'fsync-at'), body: entryBody, revAt: fc.nat(3) }) },
    ];
    if (o.putBacks !== false && w[5] > 0) {
        arbs.push({
            weight: w[5],
            arbitrary: fc.record({
                t: fc.constant('put' as const),
                snap: fc.oneof({ weight: 4, arbitrary: fc.record({ kind: snapKinds, off: fc.integer({ min: -3, max: 2 }), body: snapshotBody }) }, { weight: 2, arbitrary: fc.constant<'keep'>('keep') }, { weight: 1, arbitrary: fc.constant<'none'>('none') }),
                log: fc.oneof({ weight: 4, arbitrary: putLog(lineKinds) }, { weight: 2, arbitrary: fc.constant<'keep'>('keep') }, { weight: 1, arbitrary: fc.constantFrom<'none' | 'empty'>('none', 'empty') }),
                reopen: fc.boolean(),
            }),
        });
    }
    return fc.oneof(...arbs.filter((a) => a.weight > 0));
}

/** The storage's options: small bounds, so that the log is shortened and the tail cut (REQ-S35, REQ-S23). */
export const optionsArb: fc.Arbitrary<Options> = fc.record({
    keepTail: fc.constantFrom(0, 1, 2, 3, Number.POSITIVE_INFINITY),
    keepTailBytes: fc.constantFrom(0, 60, 150, 400, Number.POSITIVE_INFINITY),
    compactAboveBytes: fc.constantFrom(0, 100, 300, Number.POSITIVE_INFINITY),
});

export const fileHistories = (o: HistoryOptions = {}): fc.Arbitrary<{ id: string; bad: unknown; options: Options; ops: Op[] }> =>
    fc.record({
        id: fileIds,
        bad: nonIds,
        options: optionsArb,
        ops: fc.tuple(fc.record({ t: fc.constant('create' as const), u: fc.constant(0), rev: fc.nat(2), body: snapshotBody, bs: fc.constant<Backslash>('none') }), fc.array(opArb(o), { maxLength: o.max ?? 12 })).map(([c, rest]) => [c as Op, ...rest]),
    });

/** Where the history stands, as the record says, or as the disk says when nothing is remembered: for picking revisions. */
function standing(st: DocState): { last: number; floor: number; snap: number } {
    if (st.known) return st.known;
    const s = st.disk.snapshot === null ? null : readSnapshotText(st.disk.snapshot);
    const snap = s && 'ok' in s ? s.ok.rev : 0;
    const { lines } = linesOf(st.disk.log ?? '');
    const revs = lines.map((l) => revAtStart(l.text)).filter((r) => !Number.isNaN(r));
    return { last: Math.max(snap, revs.length ? revs[revs.length - 1]! : snap), floor: revs.length ? revs[0]! - 1 : snap, snap };
}

/** The call an op makes, at the state the model is in; null for the ops that are no call (put back, made again). */
export function callOf(op: Op, id: string, bad: unknown, st: DocState): FileCall | null {
    if (op.t === 'reopen' || op.t === 'put') return null;
    const unit = 'u' in op && op.u === 0 ? id : bad;
    const at = standing(st);
    if (op.t === 'load') return { kind: 'load', unit };
    if (op.t === 'create') {
        const rev = typeof op.rev === 'number' ? op.rev : op.rev.bad;
        return { kind: 'create', unit, snapshot: withBackslashKey(snapshotOf(rev as number, op.body) as unknown as Record<string, unknown>, op.bs) as unknown as StoredSnapshot };
    }
    if (op.t === 'appendFault') return { kind: 'append', unit: id, entry: entryOf(at.last + 1, op.body, op.revAt) };
    if (op.t === 'append') {
        const rev = typeof op.rev === 'object' ? op.rev.bad : op.rev === 'next' ? at.last + 1 : op.rev === 'same' ? at.last : op.rev === 'skip' ? at.last + 2 : Math.max(0, at.last - 1);
        return { kind: 'append', unit, entry: entryOf(rev as number, withBackslashKey(op.body, op.bs), op.revAt) };
    }
    const pick = op.rev;
    const rev = typeof pick === 'object' ? pick.bad : pick === 'last' ? at.last : pick === 'last-1' ? Math.max(0, at.last - 1) : pick === 'snap' ? at.snap : pick === 'snap-1' ? Math.max(0, at.snap - 1) : pick === 'floor' ? at.floor : pick === 'floor-1' ? Math.max(0, at.floor - 1) : pick === 'beyond' ? at.last + 1 : Math.floor((at.snap + at.last) / 2);
    return { kind: 'save', unit, snapshot: withBackslashKey(snapshotOf(rev as number, op.body) as unknown as Record<string, unknown>, op.bs) as unknown as StoredSnapshot };
}

/** The files a put-back op writes, at the state the model is in. */
export function putOf(op: Extract<Op, { t: 'put' }>, st: DocState): { snapshot: string | null | 'keep'; log: string | null | 'keep' } {
    const at = standing(st);
    let snapRev = at.snap;
    let snapshot: string | null | 'keep' = 'keep';
    if (op.snap === 'none') snapshot = null;
    else if (op.snap !== 'keep') {
        snapRev = Math.max(0, at.last + op.snap.off);
        snapshot = snapText(op.snap.kind, snapRev, op.snap.body);
    }
    let log: string | null | 'keep' = 'keep';
    if (op.log === 'none') log = null;
    else if (op.log === 'empty') log = '';
    else if (op.log !== 'keep') {
        const l = op.log;
        const lines: string[] = [];
        let rev = Math.max(0, snapRev + l.from);
        for (let i = 0; i < l.count; i++) {
            if (i === l.gapAt) rev++;
            lines.push(lineText(l.bad?.at === i ? l.bad.kind : 'good', rev, l.body));
            rev++;
        }
        const torn = l.torn > 0 ? lineText('good', rev, l.body).slice(0, l.torn) : '';
        log = lines.map((x) => `${x}\n`).join('') + torn;
    }
    return { snapshot, log };
}

/** The document's directory as the model has it: the files, and the names in it that are none of them. */
function diskOf(dir: string): { disk: DocState['disk']; others: string[] } {
    const read = (f: string): string | null => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
    const names = existsSync(dir) ? readdirSync(dir) : [];
    const asides: Record<string, string> = {};
    for (const n of names) if (n.startsWith('log.jsonl.before-')) asides[n] = readFileSync(join(dir, n), 'utf8');
    return { disk: { snapshot: read('snapshot.json'), log: read('log.jsonl'), asides }, others: names.filter((n) => n !== 'snapshot.json' && n !== 'log.jsonl' && !n.startsWith('log.jsonl.before-')).sort() };
}

/** a message head without the document and the numbers in it: the kind of outcome, for the generator's tally */
export const classOf = (head: string): string => head.replace(/ for \S+| of \S+ | \S+ (exists|not found|has a log)/g, (m, w: string | undefined) => (w ? ` <unit> ${w}` : m.startsWith(' for') ? ' for <unit>' : ' of <unit> ')).replace(/\d+/g, 'N').slice(0, 60);

const sorted = (d: DocState['disk']): string => JSON.stringify({ snapshot: d.snapshot, log: d.log, asides: Object.keys(d.asides).sort().map((k) => [k, d.asides[k]]) });
const shown = (o: { value?: string; head?: string; reload?: boolean }): string => ('value' in o && o.value !== undefined ? `value ${o.value.slice(0, 400)}` : `rejected${o.reload ? ' (reload)' : ''}: ${String(o.head).slice(0, 400)}`);
const describe = (c: FileCall): string => `${c.kind}(${show(c.unit, 60)}${'snapshot' in c ? `, ${show(c.snapshot, 300)}` : 'entry' in c ? `, ${show(c.entry, 300)}` : ''})`;

/**
 * Run a history on a new `FileStorage` at `root` and check every call against the model, under the property's ids.
 * `extra` is called after every call with the storage, for checks of a family's own (white-box ones on the test side).
 */
export interface RunOptions {
    tally?: Map<string, number>;
    /** checks of a family's own after every call */
    extra?: (s: FileStorage, i: number) => void;
    /** the storage's calls under the fs world (on, its fsyncs booked; `writeAtMost` as given): for the files that mock `node:fs` */
    world?: { writeAtMost: number };
}

export async function runHistory(ids: string, root: string, h: { id: string; bad: unknown; options: Options; ops: Op[] }, ro: RunOptions = {}): Promise<void> {
    const { tally, extra, world } = ro;
    const notices: string[] = [];
    const inWorld = <T>(f: () => T, hook: World['hook'] = null): T => {
        if (!world) return f();
        W.on = true;
        W.hook = hook;
        W.writeAtMost = world.writeAtMost;
        try {
            return f();
        } finally {
            W.on = false;
            W.hook = null;
            W.writeAtMost = Number.POSITIVE_INFINITY;
        }
    };
    const make = (): FileStorage => inWorld(() => new FileStorage(root, { fsync: world !== undefined, ...h.options, onNotice: (_u, m) => void notices.push(m) }));
    let s = make();
    const dir = join(root, dirNameOf(h.id));
    let st: DocState = { disk: { snapshot: null, log: null, asides: {} }, known: null };
    const trail: string[] = [];
    try {
        for (const [i, op] of h.ops.entries()) {
            if (op.t === 'reopen') {
                s.close();
                s = make();
                st = { ...st, known: null };
                trail.push(`${i} made again`);
                continue;
            }
            if (op.t === 'put') {
                const p = putOf(op, st);
                mkdirSync(dir, { recursive: true });
                const put = (f: string, t: string | null | 'keep'): void => {
                    if (t === 'keep') return;
                    if (t === null) rmSync(join(dir, f), { force: true });
                    else writeFileSync(join(dir, f), t);
                };
                put('snapshot.json', p.snapshot);
                put('log.jsonl', p.log);
                const disk = { snapshot: p.snapshot === 'keep' ? st.disk.snapshot : p.snapshot, log: p.log === 'keep' ? st.disk.log : p.log, asides: st.disk.asides };
                // a log put back under a storage that remembers the document is the work of a second writer (other properties): made again then
                const again = op.reopen || p.log !== 'keep';
                if (again) {
                    s.close();
                    s = make();
                }
                st = { disk, known: again ? null : st.known };
                trail.push(`${i} put back snapshot ${show(p.snapshot, 200)}, log ${show(p.log, 300)}${again ? ', made again' : ''}`);
                continue;
            }
            const c = callOf(op, h.id, h.bad, st)!;
            let want: Expect = expectFile(c, st, h.options, dir);
            let hook: World['hook'] = null;
            if (op.t === 'appendFault' && 'value' in want.outcome) {
                // REQ-S25 step 5: the append fails with the fault, the line taken back; the document is read again before its next write
                const line = Buffer.byteLength(specLine(c.kind === 'append' ? c.entry : ({} as never))) + 1;
                const log = want.after.disk.log!;
                want = { outcome: { head: 'EIO: injected' }, after: { disk: { ...want.after.disk, log: Buffer.from(log).subarray(0, Buffer.byteLength(log) - line).toString() }, known: null }, notices: want.notices };
                const logFile = join(dir, 'log.jsonl');
                let wrote = false;
                let done = false;
                hook = (x) => {
                    if (done || x.path !== logFile) return null;
                    if (x.call === 'write' && x.when === 'at') wrote = true;
                    const hit = op.fault === 'fsync-at' ? wrote && x.call === 'fsync' && x.when === 'at' : x.call === 'write' && x.when === (op.fault === 'write-at' ? 'at' : 'after');
                    if (!hit) return null;
                    done = true;
                    return 'EIO';
                };
            }
            notices.length = 0;
            const got = await inWorld(() => outcomeOf(() => (c.kind === 'load' ? s.load(c.unit as string) : c.kind === 'create' ? s.create(c.unit as string, c.snapshot) : c.kind === 'append' ? s.append(c.unit as string, c.entry) : s.saveSnapshot(c.unit as string, c.snapshot))), hook);
            trail.push(`${i} ${describe(c)}${op.t === 'appendFault' ? ` (${op.fault})` : ''} -> ${shown(got)}`);
            const story = (): string => `options ${show(h.options)}\n  ${trail.join('\n  ')}`;
            holds(agrees(got, want.outcome), ids, () => `call ${i} ${describe(c)}: FileStorage ${shown(got)}; the spec: ${shown(want.outcome)}\n${story()}`);
            const toldRight = notices.length === want.notices.length && want.notices.every((n, k) => notices[k]!.startsWith(n));
            holds(toldRight, ids, () => `call ${i} ${describe(c)}: notices ${show(notices)}; the spec: ${show(want.notices)}\n${story()}`);
            const now = diskOf(dir);
            holds(sorted(now.disk) === sorted(want.after.disk) && now.others.length === 0, ids, () => `call ${i} ${describe(c)}: the document's directory holds ${sorted(now.disk)} and ${show(now.others)}; the spec: ${sorted(want.after.disk)} and nothing else\n${story()}`);
            if (tally) {
                const value = 'value' in want.outcome ? want.outcome.value : null;
                const what = value === null ? classOf((want.outcome as { head: string }).head) : c.kind === 'load' && value !== 'null' && (JSON.parse(value) as { tail: unknown[] }).tail.length > 0 ? 'value with tail' : c.kind === 'save' && want.after.disk.log !== st.disk.log && st.known !== null ? 'value, log shortened' : 'value';
                const k = `${c.kind}: ${what}${want.notices.length ? ' + notice' : ''}`;
                tally.set(k, (tally.get(k) ?? 0) + 1);
            }
            st = want.after;
            extra?.(s, i);
        }
    } finally {
        s.close();
    }
}

/** The generator's check: every kind of outcome in `kinds` (a prefix of a tally key) came up at least `min` times. */
export function cameUp(tally: Map<string, number>, kinds: string[], min = 1): void {
    if (process.env.PROPS_TALLY) console.log([...tally.entries()].sort().map(([k, n]) => `${n}\t${k}`).join('\n'));
    for (const k of kinds) {
        let n = 0;
        for (const [key, c] of tally) if (key.startsWith(k)) n += c;
        coverage(n >= min, 'generator', () => `the histories came to "${k}" ${n} times (fewer than ${min}): ${show([...tally.entries()])}`);
    }
}
