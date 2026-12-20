/**
 * Family second-writer (R5SA-8, R12S-QA3, R13SA-1, R13S-QA3, R18SB-1): one file is the log of at most one document in
 * use, and never a log and a snapshot at once; what a second writer appends is never lost.
 *
 * - REQ-S137, REQ-S182, REQ-S52, REQ-S39: over histories of creates, loads, appends, snapshots (with and without the
 *   shortening of REQ-S35), documents forgotten (REQ-S39's bound, `close()`), and what an operator does behind the
 *   storage (a log made a hard link of another document's log, or of a snapshot, its own or another's; a directory copied
 *   with hard links, `cp -al`; a log moved to another document and a copy of it left in its place; a snapshot replaced by
 *   a copy of itself; a link taken away), every load, create, and read a write implies decides as the spec says: a log
 *   that is the document's own snapshot fails with REQ-S182's message; one that is the snapshot of another document the
 *   storage remembers (the one it read, made or stored last), whose `snapshot.json` still is that file, fails with
 *   REQ-S182's message naming it; one that is the log of another document remembered (REQ-S137's index: set when a
 *   document is remembered, or its log shortened into a new file; taken out when it is forgotten), whose `log.jsonl` still
 *   is that file, fails with REQ-S137's message (a create's own, for the empty log it found in place); anything else is
 *   none of these (a document forgotten protects nothing, LIM-114). Such a failure has no mark, changes nothing on the
 *   disk and tells the operator nothing.
 * - REQ-S35, REQ-S52, REQ-S57, LIM-10: a second writer appends to the log (a line, two, a torn one) at any point of a
 *   `saveSnapshot` up to the shortening's look at the log after the copy: nothing it wrote is lost; the call fails with
 *   the mark when a shortening was under way; nothing is left at the copy's name; the next write is refused with the
 *   mark; a new storage loads what it appended.
 *
 * Generated: histories over three documents, from seven scenarios (with noise around them) and at random, with the
 * storage remembering one to three documents and shortening every log or none; the second writer's bytes, the size of
 * the log, the tail kept, the size of the chunks copied, the document remembered or read first, and the point of the
 * call it writes at.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { join } from 'node:path';
import { FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { entryOf, specLine } from './storage-shapes';
import { resetWorld, W } from './fsworld';
import { outcomeOf, readSnapshotText } from './spec-storage';
import { snapOf, treeOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270112);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
const failedOf = (o: object): boolean => !('value' in o && (o as { value?: unknown }).value !== undefined);
const headOf = (o: object): string => String((o as { head?: unknown }).head ?? '');

type Doc = 'a' | 'b' | 'c';
type Op =
    | { k: 'create' | 'load' | 'save' | 'rm-log' | 'new-snap'; u: Doc }
    | { k: 'append'; u: Doc; n: number }
    | { k: 'close' }
    | { k: 'ln-log' | 'ln-snap' | 'cp-al' | 'mv-log'; u: Doc; v: Doc };

const DOCS: Doc[] = ['a', 'b', 'c'];
const doc = fc.constantFrom<Doc>(...DOCS);
const pairOf = fc.tuple(doc, doc).filter(([u, v]) => u !== v);
const anyOp: fc.Arbitrary<Op> = fc.oneof(
    { weight: 2, arbitrary: doc.map((u): Op => ({ k: 'create', u })) },
    { weight: 3, arbitrary: doc.map((u): Op => ({ k: 'load', u })) },
    { weight: 3, arbitrary: fc.tuple(doc, fc.integer({ min: 1, max: 3 })).map(([u, n]): Op => ({ k: 'append', u, n })) },
    { weight: 2, arbitrary: doc.map((u): Op => ({ k: 'save', u })) },
    { weight: 1, arbitrary: fc.constant<Op>({ k: 'close' }) },
    { weight: 2, arbitrary: pairOf.map(([u, v]): Op => ({ k: 'ln-log', u, v })) },
    { weight: 2, arbitrary: fc.tuple(doc, doc).map(([u, v]): Op => ({ k: 'ln-snap', u, v })) },
    { weight: 1, arbitrary: pairOf.map(([u, v]): Op => ({ k: 'cp-al', u, v })) },
    { weight: 1, arbitrary: pairOf.map(([u, v]): Op => ({ k: 'mv-log', u, v })) },
    { weight: 1, arbitrary: doc.map((u): Op => ({ k: 'new-snap', u })) },
    { weight: 1, arbitrary: doc.map((u): Op => ({ k: 'rm-log', u })) },
);

type Scenario = 'twin' | 'twin-shortened' | 'twin-create' | 'moved' | 'forgotten' | 'own' | 'other-snap';
const perms: [Doc, Doc, Doc][] = [
    ['a', 'b', 'c'],
    ['a', 'c', 'b'],
    ['b', 'a', 'c'],
    ['b', 'c', 'a'],
    ['c', 'a', 'b'],
    ['c', 'b', 'a'],
];

/** One of seven scenarios (u the document read, v the other, w a third), with random operations around it. */
const scenario: fc.Arbitrary<Op[]> = fc
    .record({
        t: fc.constantFrom<Scenario>('twin', 'twin-shortened', 'twin-create', 'moved', 'forgotten', 'own', 'other-snap'),
        p: fc.constantFrom(...perms),
        n: fc.integer({ min: 1, max: 3 }),
        cp: fc.boolean(),
        save: fc.boolean(),
        by: fc.constantFrom<'load' | 'append' | 'save'>('load', 'load', 'append', 'save'),
        side: fc.constantFrom<'none' | 'new-snap' | 'close' | 'evict' | 'load'>('none', 'new-snap', 'close', 'evict', 'load'),
        noise: fc.array(anyOp, { maxLength: 2 }),
        tail: fc.array(anyOp, { maxLength: 4 }),
    })
    .map(({ t, p: [u, v, w], n, cp, save, by, side, noise, tail }): Op[] => {
        const link: Op = cp ? { k: 'cp-al', u, v } : { k: 'ln-log', u, v };
        const read: Op = by === 'load' ? { k: 'load', u } : by === 'append' ? { k: 'append', u, n: 1 } : { k: 'save', u };
        const sides: Op[] = side === 'none' ? [] : side === 'new-snap' ? [{ k: 'new-snap', u: v }] : side === 'close' ? [{ k: 'close' }] : side === 'evict' ? [{ k: 'create', u: w }, { k: 'load', u: w }] : [{ k: 'load', u: v }];
        let ops: Op[];
        if (t === 'twin') ops = [{ k: 'create', u: v }, { k: 'append', u: v, n }, { k: 'create', u }, link, ...noise, read];
        else if (t === 'twin-shortened') ops = [{ k: 'create', u: v }, { k: 'append', u: v, n: n + 1 }, { k: 'save', u: v }, { k: 'create', u }, link, ...noise, read];
        else if (t === 'twin-create') ops = [{ k: 'create', u: v }, ...noise, { k: 'ln-log', u, v }, { k: 'create', u }];
        else if (t === 'moved') ops = [{ k: 'create', u: v }, { k: 'append', u: v, n }, { k: 'create', u }, ...(save ? [{ k: 'load', u: v } as Op] : []), { k: 'mv-log', u, v }, ...noise, read];
        else if (t === 'forgotten') ops = [{ k: 'create', u: v }, { k: 'append', u: v, n }, { k: 'create', u }, ...(side === 'close' ? [{ k: 'close' } as Op] : [{ k: 'create', u: w } as Op, { k: 'load', u: w } as Op]), cp ? link : { k: 'ln-snap', u, v }, read];
        else if (t === 'own') ops = [{ k: 'create', u }, { k: 'append', u, n }, ...(save ? [{ k: 'save', u } as Op] : []), { k: 'ln-snap', u, v: u }, ...noise, read, { k: 'rm-log', u }, { k: 'load', u }];
        else ops = [{ k: 'create', u: v }, { k: 'append', u: v, n }, ...(save ? [{ k: 'save', u: v } as Op] : []), { k: 'create', u }, { k: 'ln-snap', u, v }, ...sides, read];
        return [...ops, ...tail];
    });

const randomHistory: fc.Arbitrary<Op[]> = fc.array(anyOp, { minLength: 3, maxLength: 12 }).map((ops): Op[] => [{ k: 'create', u: 'a' }, { k: 'append', u: 'a', n: 2 }, { k: 'create', u: 'b' }, ...ops]);

type Rec = { kind: 'log'; log: string; snap: string; shortened: boolean } | { kind: 'refused'; snap: string };

/**
 * What the storage remembers, as the spec has it: each document's record (REQ-S39: at most `max`, the one used longest
 * ago forgotten first; REQ-S52: a refused one keeps its snapshot, REQ-S182), and REQ-S137's index of logs, a file to one
 * document: set when a document is remembered or its log shortened into a new file, taken out when it is forgotten.
 */
class Books {
    recs = new Map<Doc, Rec>();
    logs = new Map<string, Doc>();
    former = new Map<Doc, Rec>();
    constructor(readonly max: number) {}
    drop(u: Doc): void {
        const r = this.recs.get(u);
        if (r === undefined) return;
        if (r.kind === 'log' && this.logs.get(r.log) === u) this.logs.delete(r.log);
        this.recs.delete(u);
        this.former.set(u, r);
    }
    remember(u: Doc, r: Rec): void {
        this.drop(u);
        this.former.delete(u);
        this.recs.set(u, r);
        if (r.kind === 'log') this.logs.set(r.log, u);
        for (const o of [...this.recs.keys()]) {
            if (this.recs.size <= this.max) break;
            this.drop(o);
        }
    }
    touch(u: Doc): void {
        const r = this.recs.get(u);
        if (r === undefined) return;
        this.recs.delete(u);
        this.recs.set(u, r);
    }
    relog(u: Doc, log: string): void {
        const r = this.recs.get(u);
        if (r?.kind !== 'log' || r.log === log) return;
        if (this.logs.get(r.log) === u) this.logs.delete(r.log);
        r.log = log;
        r.shortened = true;
        this.logs.set(log, u);
    }
    clear(): void {
        for (const u of [...this.recs.keys()]) this.drop(u);
    }
}

type Want = { kind: 'none'; hits: string[] } | { kind: 'own' } | { kind: 'snap'; others: Doc[] } | { kind: 'twin'; other: Doc; shortened: boolean } | { kind: 'twin-create'; other: Doc } | { kind: 'exists' } | { kind: 'nonempty' };

const OWN = (u: string, log: string, snap: string): string => `the log of ${u} (${log}) is its snapshot (${snap}) too: one file with two names (a hard link made by hand?), which a load would cut as a line torn by a crash and append to: nothing is changed, and the document is not loaded until its log is a file of its own (REQ-S182, LIM-114)`;
const OTHER_SNAP = (u: string, log: string, o: string, snap: string): string => `the log of ${u} (${log}) is the snapshot of document ${o} (${snap}) too: one file with two names (a hard link made by hand?), which a load would cut as a line torn by a crash and append to: nothing is changed, and the document is not loaded while that document is in use here (REQ-S182, LIM-114)`;
const TWIN = (u: string, o: string): string => `the log of ${u} is the log of document ${o} too (one file with two names: a document directory copied with hard links, cp -al?): it is not loaded while that document is in use here; a copy made without links has a log of its own (REQ-S137, LIM-114)`;
const TWIN_CREATE = (u: string, o: string): string => `the log of ${u} is the log of document ${o} too (one file with two names: a hard link put in the document directory?): nothing is made while that document is in use here (REQ-S137, LIM-114)`;
/** which of these a message is */
const sharingOf = (m: string): string | null => (/^the log of \S+ \(.*\) is its snapshot \(/.test(m) ? 'own' : /^the log of \S+ \(.*\) is the snapshot of document /.test(m) ? 'snap' : /^the log of \S+ is the log of document \S+ too/.test(m) ? 'twin' : null);
/** failures of a write after the read it implied (or of a document remembered): the document is remembered */
const AFTER_READ = /^log gap for \S+: have |^snapshot of \S+ at \d+ is (beyond|before|older)/;

/** Run a history; every read and create judged against the books (REQ-S137, REQ-S182). */
async function history(top: string, ops: Op[], max: number, compactAbove: number, tally: Map<string, number>): Promise<void> {
    const IDS = 'REQ-S137 / REQ-S182 / REQ-S52 / REQ-S39';
    const R = W.real;
    const root = join(R.realpathSync(top), 'data');
    R.mkdirSync(root);
    const dirOf = (u: Doc): string => join(root, u);
    const snapP = (u: Doc): string => join(root, u, 'snapshot.json');
    const logP = (u: Doc): string => join(root, u, 'log.jsonl');
    const idOf = (p: string, follow: boolean): string | null => {
        const st = follow ? R.statSync(p, { bigint: true, throwIfNoEntry: false }) : R.lstatSync(p, { bigint: true, throwIfNoEntry: false });
        return st === undefined ? null : `${st.dev}:${st.ino}`;
    };
    const count = (k: string): void => void tally.set(k, (tally.get(k) ?? 0) + 1);
    // the revision a document's next entry has, by what is on the disk (REQ-S27: what a load of it finds)
    const lastRev = (u: Doc): number => {
        let s = 0;
        try {
            s = Number((JSON.parse(R.readFileSync(snapP(u), 'utf8')) as { rev?: unknown }).rev) || 0;
        } catch {
            // none, or not a snapshot: the call fails anyway
        }
        let last = s;
        try {
            for (const line of R.readFileSync(logP(u), 'utf8').split('\n').slice(0, -1)) {
                const r = (JSON.parse(line) as { rev?: unknown }).rev;
                if (typeof r === 'number' && r === last + 1) last = r;
            }
        } catch {
            // no log, or a line that is no entry
        }
        return last;
    };
    const notices: string[] = [];
    const s = new FileStorage(root, { fsync: false, compactAboveBytes: compactAbove, keepTail: 1, maxRemembered: max, onNotice: (_u, m) => notices.push(m) });
    const books = new Books(max);

    // REQ-S182, then REQ-S137 (06 REQ-S27 step 3: the own snapshot, another's, another's log), for a read of `u` now
    const judgeRead = (u: Doc): Want => {
        let text: string;
        try {
            text = R.readFileSync(snapP(u), 'utf8');
        } catch {
            return { kind: 'none', hits: [] };
        }
        if ('err' in readSnapshotText(text)) return { kind: 'none', hits: [] };
        const st = R.lstatSync(logP(u), { bigint: true, throwIfNoEntry: false });
        if (st === undefined || !st.isFile()) return { kind: 'none', hits: [] };
        const L = `${st.dev}:${st.ino}`;
        if (L === idOf(snapP(u), true)) return { kind: 'own' };
        const others = [...books.recs].filter(([o, r]) => o !== u && r.snap === L && idOf(snapP(o), true) === L).map(([o]) => o);
        if (others.length) return { kind: 'snap', others };
        const t = books.logs.get(L);
        const tr = t === undefined ? undefined : books.recs.get(t);
        if (t !== undefined && t !== u && idOf(logP(t), false) === L) return { kind: 'twin', other: t, shortened: tr?.kind === 'log' && tr.shortened };
        const hits: string[] = [];
        if (t !== undefined && t !== u) hits.push('log listed, its name another file');
        if ([...books.recs].some(([o, r]) => o !== u && r.snap === L)) hits.push('snapshot listed, its name another file');
        for (const [o, r] of books.former) {
            if (o === u || books.recs.has(o)) continue;
            if (r.kind === 'log' && r.log === L && idOf(logP(o), false) === L) hits.push('log of a document forgotten');
            if (r.snap === L && idOf(snapP(o), true) === L) hits.push('snapshot of a document forgotten');
        }
        return { kind: 'none', hits };
    };
    const judgeCreate = (u: Doc): Want => {
        if (R.lstatSync(snapP(u), { throwIfNoEntry: false }) !== undefined) return { kind: 'exists' };
        const st = R.lstatSync(logP(u), { bigint: true, throwIfNoEntry: false });
        if (st === undefined) return { kind: 'none', hits: [] };
        if (st.size > 0n) return { kind: 'nonempty' };
        const L = `${st.dev}:${st.ino}`;
        const t = books.logs.get(L);
        if (t !== undefined && t !== u && idOf(logP(t), false) === L) return { kind: 'twin-create', other: t };
        return { kind: 'none', hits: t !== undefined && t !== u ? ['log listed, its name another file'] : [] };
    };

    // what an operator does behind the storage (false: nothing to do it with)
    const behind = (op: Op): boolean => {
        const place = (u: Doc): void => {
            R.mkdirSync(dirOf(u), { recursive: true });
            R.rmSync(logP(u), { force: true });
        };
        if (op.k === 'ln-log' || op.k === 'mv-log') {
            if (!R.existsSync(logP(op.v))) return false;
            place(op.u);
            if (op.k === 'ln-log') R.linkSync(logP(op.v), logP(op.u));
            else {
                // moved away, and a copy of it (another file) left at its name
                R.renameSync(logP(op.v), logP(op.u));
                R.copyFileSync(logP(op.u), logP(op.v));
            }
            return true;
        }
        if (op.k === 'ln-snap') {
            if (!R.existsSync(snapP(op.v))) return false;
            place(op.u);
            R.linkSync(snapP(op.v), logP(op.u));
            return true;
        }
        if (op.k === 'cp-al') {
            if (!R.existsSync(dirOf(op.v))) return false;
            R.rmSync(dirOf(op.u), { recursive: true, force: true });
            R.mkdirSync(dirOf(op.u));
            for (const name of R.readdirSync(dirOf(op.v))) R.linkSync(join(dirOf(op.v), name), join(dirOf(op.u), name));
            return true;
        }
        if (op.k === 'new-snap') {
            if (!R.existsSync(snapP(op.u))) return false;
            const copy = join(top, 'copy');
            R.copyFileSync(snapP(op.u), copy);
            R.renameSync(copy, snapP(op.u));
            return true;
        }
        if (op.k === 'rm-log') {
            if (!R.existsSync(logP(op.u))) return false;
            R.rmSync(logP(op.u));
            return true;
        }
        return false;
    };

    const steps = ops.flatMap((op): Op[] => (op.k === 'append' ? Array.from({ length: op.n }, (): Op => ({ k: 'append', u: op.u, n: 1 })) : [op]));
    for (const [i, op] of steps.entries()) {
        if (op.k === 'close') {
            s.close();
            books.clear();
            continue;
        }
        if (op.k !== 'create' && op.k !== 'load' && op.k !== 'append' && op.k !== 'save') {
            behind(op);
            continue;
        }
        const u = op.u;
        const rec = books.recs.get(u);
        // a write of a document remembered reads nothing; a refused one is refused before anything (REQ-S52)
        const want: Want = op.k === 'create' ? judgeCreate(u) : op.k === 'load' || rec === undefined ? judgeRead(u) : { kind: 'none', hits: [] };
        const before = treeOf(root);
        const snapBefore = idOf(snapP(u), true);
        notices.length = 0;
        const outcome = await outcomeOf(() =>
            op.k === 'load' ? s.load(u) : op.k === 'create' ? s.create(u, JSON.parse(snapOf(0, u))) : op.k === 'append' ? s.append(u, entryOf(lastRev(u) + 1, body)) : s.saveSnapshot(u, JSON.parse(snapOf(lastRev(u), `${u}${i}`))),
        );
        const failed = failedOf(outcome);
        const head = failed ? headOf(outcome) : '';
        const said = sharingOf(head);
        const where = (): string => `${show(steps.slice(0, i + 1))}, remembering at most ${max}, shortening ${compactAbove === 0 ? 'every log' : 'none'}: ${op.k} ${u} ${show(outcome, 400)}; the spec: ${show(want)} (remembered ${show([...books.recs])})`;
        count(`${op.k} ${want.kind}`);
        if (want.kind === 'none') for (const h of want.hits) count(h);
        if (want.kind === 'twin' && want.shortened) count('twin after a shortening');
        if (want.kind === 'own' || want.kind === 'snap' || want.kind === 'twin' || want.kind === 'twin-create') {
            const ok =
                want.kind === 'own'
                    ? head === OWN(u, logP(u), snapP(u))
                    : want.kind === 'snap'
                      ? want.others.some((o) => head === OTHER_SNAP(u, logP(u), o, snapP(o)))
                      : want.kind === 'twin'
                        ? head === TWIN(u, want.other)
                        : head === TWIN_CREATE(u, want.other);
            holds(failed && ok && (outcome as { reload?: boolean }).reload !== true, IDS, () => `${where()}; the spec: this failure, without the mark`);
            holds(show(treeOf(root)) === show(before), IDS, () => `${where()}; the disk changed: ${show(treeOf(root), 800)}; it was ${show(before, 800)}`);
            holds(notices.length === 0, IDS, () => `${where()}; told ${show(notices)}`);
        } else {
            holds(said === null, IDS, () => `${where()}; the spec: no such failure`);
            if (want.kind === 'exists') holds(head === `document ${u} exists`, IDS, () => `${where()}; the spec: document ${u} exists`);
        }
        // what the storage remembers now (REQ-S39, REQ-S52, REQ-S137, REQ-S182)
        const ids = (): Rec => ({ kind: 'log', log: idOf(logP(u), false) ?? '?', snap: idOf(snapP(u), true) ?? '?', shortened: false });
        if (op.k === 'load') {
            if (!failed && (outcome as { value?: string }).value !== 'null') books.remember(u, ids());
            else books.drop(u);
        } else if (op.k === 'create') {
            if (!failed) books.remember(u, ids());
            else if (want.kind !== 'exists') books.drop(u);
        } else if (!failed) {
            if (rec?.kind === 'log') {
                books.touch(u);
                books.relog(u, idOf(logP(u), false) ?? '?');
                rec.snap = idOf(snapP(u), true) ?? '?';
            } else books.remember(u, ids());
        } else if ((outcome as { reload?: boolean }).reload === true) {
            if (rec?.kind === 'refused') books.touch(u);
            else {
                const now = idOf(snapP(u), true);
                books.remember(u, { kind: 'refused', snap: op.k === 'save' && now !== null && now !== snapBefore ? now : (rec?.snap ?? now ?? '?') });
            }
        } else if (AFTER_READ.test(head)) {
            if (rec !== undefined) books.touch(u);
            else books.remember(u, ids());
        } else books.drop(u);
    }
    s.close();
}

/** A document of `n` entries; its snapshot stored at `n` with every log shortened, a second writer's `bytes` appended at the `fire`-th system call of it. */
async function saving(top: string, n: number, keep: number, chunk: number, remembered: boolean, fire: number | null, bytes: string) {
    const R = W.real;
    R.mkdirSync(top, { recursive: true });
    const root = join(R.realpathSync(top), 'data');
    R.mkdirSync(root);
    const notices: string[] = [];
    const make = (): FileStorage => new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: keep, chunkBytes: chunk, onNotice: (_u, m) => notices.push(m) });
    let s = make();
    await s.create('doc', JSON.parse(snapOf(0, 'd')));
    for (let r = 1; r <= n; r++) await s.append('doc', entryOf(r, body));
    // a storage that has not read the document: the snapshot reads it first
    if (!remembered) s = make();
    const logFile = join(root, 'doc', 'log.jsonl');
    const before = R.readFileSync(logFile, 'utf8');
    const labels: string[] = [];
    let fired = '';
    W.on = true;
    W.hook = (x) => {
        if (x.when !== 'at') return null;
        if (labels.length === fire) {
            R.appendFileSync(logFile, bytes);
            fired = `${x.call} ${x.path.slice(root.length)}`;
        }
        labels.push(`${x.call} ${x.path}`);
        return null;
    };
    const outcome = await outcomeOf(() => s.saveSnapshot('doc', JSON.parse(snapOf(n, 'n'))));
    W.on = false;
    W.hook = null;
    const after = R.readFileSync(logFile, 'utf8');
    const copyLeft = R.existsSync(`${logFile}.tmp`);
    const next = await outcomeOf(() => s.append('doc', entryOf(n + 1, body)));
    s.close();
    const fresh = new FileStorage(root, { fsync: false, onNotice: () => {} });
    const loaded = await outcomeOf(() => fresh.load('doc'));
    fresh.close();
    return { root, logFile, labels, fired, outcome, before, after, copyLeft, next, loaded };
}

describe('second-writer: one file, one document in use; nothing a second writer appends is lost', () => {
    it('REQ-S137 / REQ-S182 / REQ-S52 / REQ-S39: a log that is another remembered document\'s log or snapshot, or its own snapshot, is not loaded; nothing else is refused for it', async () => {
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(fc.oneof({ weight: 3, arbitrary: scenario }, { weight: 1, arbitrary: randomHistory }), fc.integer({ min: 1, max: 3 }), fc.constantFrom(0, 0, Number.POSITIVE_INFINITY), async (ops, max, compactAbove) =>
                withDir('second-writer', (top) => history(top, ops, max, compactAbove, tally)),
            ),
        );
        const t = (k: string): number => tally.get(k) ?? 0;
        coverage(
            t('load own') > 5 && t('load snap') + t('append snap') + t('save snap') > 5 && t('load twin') > 5 && t('create twin-create') > 3 && t('twin after a shortening') > 2 && ['log listed, its name another file', 'snapshot listed, its name another file', 'log of a document forgotten', 'snapshot of a document forgotten'].every((k) => t(k) > 2),
            'generator',
            () => show([...tally].sort()),
        );
    });

    it('REQ-S35 / REQ-S52 / REQ-S57 / LIM-10: what a second writer appends while a snapshot is stored and the log shortened is never lost', async () => {
        const IDS = 'REQ-S35 / REQ-S52 / REQ-S57 / LIM-10';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED + 1,
            200,
            fc.asyncProperty(
                fc.integer({ min: 2, max: 6 }),
                fc.integer({ min: 1, max: 3 }),
                fc.constantFrom(8, 40, 1 << 16),
                fc.constantFrom<'line' | 'lines' | 'torn'>('line', 'lines', 'torn'),
                fc.boolean(),
                fc.nat(10_000),
                async (n, keep, chunk, what, remembered, k0) =>
                    withDir('second-writer', async (top) => {
                        const line = (r: number): string => `${specLine(entryOf(r, body))}\n`;
                        const bytes = what === 'line' ? line(n + 1) : what === 'lines' ? line(n + 1) + line(n + 2) : line(n + 1).slice(0, 9);
                        const free = await saving(join(top, 'a'), n, keep, chunk, remembered, null, '');
                        // up to the look at the log after the copy (an append after it is the window of LIM-10); from the save's open of
                        // the log on, when the document is read first (what is appended before that read is read, a torn line cut, REQ-S27)
                        const closed = free.labels.indexOf(`close ${free.logFile}.tmp`);
                        const end = closed < 0 ? -1 : free.labels.findIndex((l, i) => i > closed && l === `fstat ${free.logFile}`);
                        const shortening = end >= 0;
                        const upTo = shortening ? end + 1 : free.labels.length;
                        const start = remembered ? 0 : free.labels.slice(0, upTo).lastIndexOf(`open ${free.logFile}`);
                        const k = start + (k0 % (upTo - start));
                        const r = await saving(join(top, 'b'), n, keep, chunk, remembered, k, bytes);
                        const where = (): string => `${n} entries, keeping ${keep}, chunks of ${chunk}, ${remembered ? 'remembered' : 'read first'}; ${show(bytes)} appended at ${r.fired} (call ${k} of ${free.labels.length}${shortening ? `, the look after the copy at ${end}` : ', no shortening'}): the save ${show(r.outcome, 300)}`;
                        tally.set(shortening ? 'shortening' : 'none', (tally.get(shortening ? 'shortening' : 'none') ?? 0) + 1);
                        holds(r.fired !== '', 'generator', () => `${where()}; not reached`);
                        holds(r.after === r.before + bytes, IDS, () => `${where()}; the log holds ${show(r.after)}; the spec: ${show(r.before + bytes)}`);
                        holds(!r.copyLeft, IDS, () => `${where()}; the copy is left at ${r.logFile}.tmp`);
                        if (shortening) {
                            holds(failedOf(r.outcome) && (r.outcome as { reload?: boolean }).reload === true, IDS, () => `${where()}; the spec: a refusal of the document, with the mark`);
                            holds(failedOf(r.next) && (r.next as { reload?: boolean }).reload === true, IDS, () => `${where()}; the next append ${show(r.next, 300)}; the spec: refused, with the mark`);
                        }
                        const extra = what === 'line' ? 1 : what === 'lines' ? 2 : 0;
                        const got = (() => {
                            if (!('value' in r.loaded) || r.loaded.value === undefined) return Number.NaN;
                            const v = JSON.parse(r.loaded.value) as { snapshot: { rev: number }; entries: { rev: number }[] };
                            return v.entries.length ? v.entries[v.entries.length - 1]!.rev : v.snapshot.rev;
                        })();
                        // (an append the storage took after a save that resolved comes after the second writer's)
                        holds(got === n + extra || (!failedOf(r.next) && got === n + extra + 1), IDS, () => `${where()}; a new storage loads ${show(r.loaded, 400)}; the spec: up to revision ${n + extra}`);
                    }),
            ),
        );
        coverage((tally.get('shortening') ?? 0) > 50, 'generator', () => show([...tally]));
    });
});
