/**
 * Family root-identity (R7SA-1, R8SA-1, R8SA-2, R9SA-1, R9SA-2, R9SA-3, R9S-QA5, R10SA-1): the storage root is the
 * directory the storage was made on, looked at between the steps of a call, and every change by path rests on the files
 * it read or wrote.
 *
 * - REQ-S90, REQ-S116, REQ-S62: the looks at the root sit where REQ-S90 lists them: right before every change by path
 *   (making the document's directory, a log, a temporary file; a link, a rename; the removal of what a crash left), with
 *   nothing but looks between (QA5: no fsync either); right after a rename or a link into place; after a load looks for
 *   its snapshot and for its log, after it scans the log, and before a load or a create remembers anything; before the
 *   first step of every call by path (R8SA-2: a write of a remembered document too). REQ-S97, REQ-S116: a change made on
 *   the strength of a file comes right after a look at its name (only looks between): the cut of a torn line and the log
 *   set aside after a look at the log's name, the snapshot a create links after looks at its temporary file and its log.
 * - REQ-S66, REQ-S63, REQ-S90, REQ-S97, REQ-S116, REQ-S52, REQ-S57, LIM-27: the root replaced at any point of a call (a
 *   copy whose documents differ, a copy made of hard links, an empty directory, nothing, a copy put back again later; a
 *   symbolic link on the way pointed elsewhere; a look at the root failing with EIO): a call that resolves resolves as it
 *   does without it, and did its work in the directory the storage was made on; a call that fails left that directory as
 *   it was when it was replaced, but for its own temporary files and a torn line cut; a write of a remembered document
 *   that fails on the root is a refusal with the mark; the next call of the storage, the root still replaced, fails with
 *   REQ-S63's or REQ-S66's message; once a look at the root after the swap has failed, the directory put there is not
 *   changed; a look that fails is the call's failure, not "not there"; a symbolic link pointed elsewhere changes nothing.
 * - REQ-S97, REQ-S26, REQ-S113: nothing is made over what is at a name: a log at a missing log's name, a snapshot at the
 *   name a create links to, a non-empty log beside no snapshot; a snapshot replaced behind the shortening is a refusal.
 *
 * Generated: documents with their log missing, ending before the snapshot, torn, or as written; files a crash left at
 * the temporary names; the storage remembering the document or not; calls load, append, saveSnapshot (with and without a
 * shortening), create; the swap at any point of the call (before the system call or after it), of seven kinds.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { join } from 'node:path';
import { FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { entryOf } from './storage-shapes';
import type { Seen } from './fsworld';
import { resetWorld, W } from './fsworld';
import { outcomeOf } from './spec-storage';
import type { Setup } from './storage-world';
import { build, setups, snapOf, treeOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270110);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
const NOT_THERE = /^the storage root \S+ is not there any more/;
const ANOTHER = /^the storage root \S+ is another directory than the one this storage was made on/;
const NOT_THE_FILE = /is not the file at \S+ any more/;

type Swap = 'copy' | 'links' | 'empty' | 'gone' | 'back' | 'relink' | 'root-eio';

/** A copy of `from` at `to`: of the files (their documents' snapshots then changed, so that what is read from it shows), or of hard links to them. */
function copyRoot(from: string, to: string, links: boolean): void {
    const R = W.real;
    const walk = (a: string, b: string): void => {
        R.mkdirSync(b);
        for (const name of R.readdirSync(a)) {
            const p = join(a, name);
            const q = join(b, name);
            const st = R.lstatSync(p);
            if (st.isDirectory()) walk(p, q);
            else if (st.isSymbolicLink()) R.symlinkSync(R.readlinkSync(p), q);
            else if (links) R.linkSync(p, q);
            else R.copyFileSync(p, q);
        }
    };
    walk(from, to);
    if (links) return;
    for (const name of R.readdirSync(to)) {
        const snap = join(to, name, 'snapshot.json');
        if (!R.existsSync(snap) || !R.lstatSync(snap).isFile()) continue;
        try {
            const rev = (JSON.parse(R.readFileSync(snap, 'utf8')) as { rev: number }).rev;
            R.writeFileSync(snap, snapOf(rev, 'copy'));
        } catch {
            // not a snapshot: left as it is
        }
    }
}

interface Ran {
    outcome: { value?: string; head?: string; reload?: boolean };
    /** the 'at' calls of the call, in order, and where the swap fell among them (-1: not reached) */
    trace: Seen[];
    swapAt: number;
    /** the directory the storage was made on, where it is after the call; the one put at the root's path (null: none) */
    original: string;
    other: string | null;
    /** the original as it was when it was swapped out; the other as it was when it was put there */
    originalAtSwap: Record<string, string> | null;
    otherAtSwap: Record<string, string> | null;
    /** the original before the call */
    originalBefore: Record<string, string>;
    root: string;
    storage: FileStorage;
    unit: string;
    points: number;
    /** each point, as `when call path` */
    labels: string[];
}

/** The setup's call, the root swapped at the k-th point of it (k2: where a copy put there is swapped back out). */
async function run(top: string, s: Setup, swap: Swap | null, k: number, k2: number): Promise<Ran> {
    const R = W.real;
    R.mkdirSync(top, { recursive: true });
    const { root } = await build(top, s);
    // a create without anything planted makes its document's directory itself
    const made = join(root, s.call === 'create-other' ? 'other' : 'doc');
    if ((s.call === 'create' || s.call === 'create-other') && R.existsSync(made) && R.readdirSync(made).length === 0) R.rmdirSync(made);
    let given = root;
    if (swap === 'relink') {
        given = join(top, 'link');
        R.symlinkSync(root, given);
    }
    const storage = new FileStorage(given, { fsync: true, compactAboveBytes: s.call === 'save-compact' ? 0 : Number.POSITIVE_INFINITY, keepTail: 1, onNotice: () => {} });
    const unit = s.call === 'create-other' ? 'other' : 'doc';
    if (s.remembered && s.kind !== 'none') await outcomeOf(() => storage.load('doc'));
    const originalBefore = treeOf(root);
    let n = 0;
    let swapAt = -1;
    let original = root;
    let other: string | null = null;
    let originalAtSwap: Record<string, string> | null = null;
    let otherAtSwap: Record<string, string> | null = null;
    let backDone = false;
    const trace: Seen[] = [];
    const labels: string[] = [];
    let rootStats = 0;
    const doSwap = (x: Seen): void => {
        // the call the swap comes before (at) is made in the new state; one it comes after is not
        swapAt = x.when === 'at' ? trace.length - 1 : trace.length;
        originalAtSwap = treeOf(root);
        if (swap === 'relink') {
            copyRoot(root, join(top, 'data2'), false);
            R.unlinkSync(given);
            R.symlinkSync(join(top, 'data2'), given);
            other = join(top, 'data2');
            otherAtSwap = treeOf(other);
            return;
        }
        original = `${root}.orig`;
        R.renameSync(root, original);
        if (swap === 'copy' || swap === 'back') copyRoot(original, root, false);
        if (swap === 'links') copyRoot(original, root, true);
        if (swap === 'empty') R.mkdirSync(root);
        if (swap !== 'gone') {
            other = root;
            otherAtSwap = treeOf(root);
        }
    };
    const swapBack = (): void => {
        if (swap !== 'back' || swapAt < 0 || backDone) return;
        backDone = true;
        R.renameSync(root, `${root}.copy`);
        R.renameSync(original, root);
        original = root;
        other = `${root}.copy`;
    };
    W.on = true;
    W.hook = (x) => {
        if (x.when === 'at') trace.push(x);
        labels.push(`${x.when} ${x.call} ${x.path}`);
        if (swap === 'root-eio') {
            if (x.call === 'stat' && x.when === 'at' && x.path === root && rootStats++ === k % 6) {
                swapAt = trace.length - 1;
                return 'EIO';
            }
            return null;
        }
        if (swap !== null && n === k && swapAt < 0) doSwap(x);
        else if (swap === 'back' && swapAt >= 0 && n === k + k2) swapBack();
        n++;
        return null;
    };
    const last = s.kind === 'aside' ? s.n + 2 : s.n;
    const c = s.call;
    const outcome = await outcomeOf(() =>
        c === 'load' ? storage.load('doc') : c === 'append' ? storage.append('doc', entryOf(last + 1, body)) : c === 'save' || c === 'save-compact' ? storage.saveSnapshot('doc', JSON.parse(snapOf(last, 'new'))) : storage.create(c === 'create' ? 'doc' : 'other', JSON.parse(snapOf(0, 'c'))),
    );
    W.on = false;
    W.hook = null;
    swapBack();
    return { outcome, trace, swapAt, original, other, originalAtSwap, otherAtSwap, originalBefore, root, storage, unit, points: n, labels };
}

const failedOf = (o: object): boolean => !('value' in o && (o as { value?: unknown }).value !== undefined);
const headOf = (o: object): string => String((o as { head?: unknown }).head ?? '');

/** A tree without the temporary names, and with the log as found or cut at its last line break: for comparing what a failed call left. */
function sameButOwn(now: Record<string, string>, then: Record<string, string>): boolean {
    const keys = (t: Record<string, string>): string[] => Object.keys(t).filter((p) => !/\.tmp\/?$/.test(p) && !/\.tmp\//.test(p));
    const a = keys(now);
    const b = keys(then);
    // a document directory a create made and left empty (R9SA-3)
    const extra = a.filter((p) => !(p in then));
    if (!extra.every((p) => now[p] === 'dir' && !a.some((q) => q !== p && q.startsWith(p)))) return false;
    return b.every((p) => {
        if (!(p in now)) return false;
        if (now[p] === then[p]) return true;
        return p.endsWith('log.jsonl') && now[p] === then[p]!.slice(0, then[p]!.lastIndexOf('\n') + 1);
    });
}

describe('root-identity: the root is the directory the storage was made on, looked at between the steps of a call', () => {
    it('REQ-S90 / REQ-S116 / REQ-S62: the looks at the root sit where REQ-S90 lists them, with nothing but looks between them and the changes they guard', async () => {
        const IDS = 'REQ-S90 / REQ-S116 / REQ-S62';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(setups({ plants: ['tmp-file-snap', 'tmp-file-log'] }), async (s) =>
                withDir('looks', async (top) => {
                    const r = await run(join(top, 'a'), s, null, -1, 0);
                    const root = r.root;
                    const t = r.trace;
                    const isCheck = (x: Seen): boolean => x.call === 'stat' && x.path === root;
                    const isLook = (x: Seen): boolean => (x.call === 'stat' || x.call === 'lstat' || x.call === 'fstat') && !isCheck(x);
                    const back = (i: number): boolean => {
                        for (let j = i - 1; j >= 0; j--) {
                            if (isCheck(t[j]!)) return true;
                            if (!isLook(t[j]!)) return false;
                        }
                        return false;
                    };
                    const fwd = (i: number): boolean => {
                        for (let j = i + 1; j < t.length; j++) {
                            if (isCheck(t[j]!)) return true;
                            if (!isLook(t[j]!)) return false;
                        }
                        return false;
                    };
                    const rel = (x: Seen): string => `${x.call} ${x.path.slice(top.length)}`;
                    const around = (i: number): string => t.slice(Math.max(0, i - 6), i + 4).map((x, j) => `${Math.max(0, i - 6) + j === i ? '>' : ' '} ${rel(x)}`).join('\n    ');
                    const where = (i: number, what: string): string => `${show(s)}: ${what} (${show(r.outcome, 160)})\n    ${around(i)}`;
                    const reads = s.call === 'load' || (!s.remembered && s.call !== 'create' && s.call !== 'create-other');
                    let firstSnap = -1;
                    let firstLog = -1;
                    t.forEach((x, i) => {
                        const tmp = x.path.endsWith('.tmp');
                        const discard = i > 0 && t[i - 1]!.call === 'stat' && t[i - 1]!.path === x.path;
                        const secondClear = i > 0 && t[i - 1]!.call === 'unlink' && t[i - 1]!.path.endsWith('.tmp');
                        const guarded = x.call === 'mkdir' || x.call === 'link' || x.call === 'rename' || (x.call === 'open' && x.creates === true && x.path.endsWith('/log.jsonl')) || (x.call === 'unlink' && tmp && !discard && !secondClear);
                        if (guarded) {
                            tally.set(x.call, (tally.get(x.call) ?? 0) + 1);
                            holds(back(i), IDS, () => where(i, `${rel(x)} is not preceded by a look at the root with only looks between`));
                        }
                        if (x.call === 'link' || (x.call === 'rename' && /\/(snapshot\.json|log\.jsonl)$|\.before-\d+(\.\d+)?$/.test(x.path))) holds(fwd(i), IDS, () => where(i, `${rel(x)} is not followed by a look at the root before anything else`));
                        if (reads && x.call === 'stat' && x.path.endsWith('/doc/snapshot.json') && firstSnap < 0) firstSnap = i;
                        if (reads && x.call === 'stat' && x.path.endsWith('/doc/log.jsonl') && firstLog < 0) firstLog = i;
                    });
                    // R8SA-2: the first step a call takes by path comes after a look at the root (a write of a document remembered
                    // too: a root replaced by a copy made of hard links has the same log, which REQ-S36's checks cannot tell apart)
                    const firstByPath = t.findIndex((x) => ['open', 'mkdir', 'rename', 'link', 'unlink'].includes(x.call));
                    if (firstByPath >= 0) holds(back(firstByPath), IDS, () => where(firstByPath, `the first step by path, ${rel(t[firstByPath]!)}, is not preceded by a look at the root with only looks between`));
                    // R9SA-1, R10SA-1 (REQ-S97, REQ-S116): a change made on the strength of a file comes after a look at its name, with
                    // only looks between: a torn line cut, the log set aside (the log's name), the snapshot linked by a create (the
                    // temporary file's name and the log's)
                    const window = (i: number): Seen[] => {
                        const w: Seen[] = [];
                        for (let j = i - 1; j >= 0 && (isLook(t[j]!) || isCheck(t[j]!)); j--) w.push(t[j]!);
                        return w;
                    };
                    const logOf = join(root, r.unit, 'log.jsonl');
                    t.forEach((x, i) => {
                        const names: string[] = [];
                        if (reads && x.call === 'ftruncate' && x.path === logOf) names.push(logOf);
                        if (x.call === 'rename' && x.from === logOf) names.push(logOf);
                        if (x.call === 'link' && x.path.endsWith('/snapshot.json')) names.push(`${x.path}.tmp`, logOf);
                        for (const name of names) {
                            tally.set(`named ${x.call}`, (tally.get(`named ${x.call}`) ?? 0) + 1);
                            holds(window(i).some((y) => (y.call === 'stat' || y.call === 'lstat') && y.path === name), IDS, () => where(i, `${rel(x)} is not preceded by a look at ${name.slice(top.length)} with only looks between`));
                        }
                    });
                    if (firstSnap >= 0) holds(fwd(firstSnap), IDS, () => where(firstSnap, 'the look for the snapshot is not followed by a look at the root'));
                    if (firstLog >= 0) holds(fwd(firstLog), IDS, () => where(firstLog, 'the look for the log is not followed by a look at the root'));
                    if (s.call === 'load') {
                        const lastRead = t.findLastIndex((x) => x.call === 'read' && x.path.endsWith('/doc/log.jsonl'));
                        if (lastRead >= 0) holds(fwd(lastRead), IDS, () => where(lastRead, 'the scan of the log is not followed by a look at the root'));
                    }
                    // before a load or a create remembers anything
                    if ((s.call === 'load' || s.call === 'create' || s.call === 'create-other') && 'value' in r.outcome && r.outcome.value !== 'null') {
                        // (what follows by descriptor, a close, an fsync, is not done by path)
                        const lastByPath = t.findLastIndex((x) => ['open', 'mkdir', 'rename', 'link', 'unlink'].includes(x.call));
                        holds(t.slice(lastByPath + 1).some(isCheck), IDS, () => where(lastByPath, 'nothing looks at the root after the last step by path, before the document is remembered'));
                    }
                    // what a crash left at the temporary names is taken away, and nothing is left at them by a call that resolves (REQ-S26)
                    if ('value' in r.outcome && r.outcome.value !== 'null') {
                        // the names it uses: both for a load (and a write's implied one) and a shortening, the snapshot's for a snapshot or a create
                        const both = s.call === 'load' || s.call === 'save-compact' || (!s.remembered && s.call !== 'create' && s.call !== 'create-other');
                        const owned = both ? ['snapshot.json.tmp', 'log.jsonl.tmp'] : s.call === 'append' ? [] : ['snapshot.json.tmp'];
                        const left = Object.keys(treeOf(join(root, r.unit))).filter((p) => owned.includes(p));
                        holds(left.length === 0, IDS, () => `${show(s)}: the call resolved, and ${show(left)} is left`);
                    }
                    if (s.plants.length && (s.call === 'save' || s.call === 'create' || s.call === 'create-other')) holds(!failedOf(r.outcome) || s.kind === 'missing' || s.kind === 'aside', IDS, () => `${show(s)}: with what a crash left at the temporary names the call ${show(r.outcome, 300)}`);
                }),
            ),
        );
        coverage(['mkdir', 'rename', 'unlink', 'open'].every((k) => (tally.get(k) ?? 0) > 20) && ['named ftruncate', 'named rename', 'named link'].every((k) => (tally.get(k) ?? 0) > 5), 'generator', () => show([...tally]));
    });

    it('REQ-S66 / REQ-S63 / REQ-S90 / REQ-S97 / REQ-S116 / REQ-S52 / REQ-S57 / LIM-27: the root replaced at any point of a call', async () => {
        const IDS = 'REQ-S66 / REQ-S63 / REQ-S90 / REQ-S97 / REQ-S116 / REQ-S52 / REQ-S57 / LIM-27';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED + 1,
            600,
            fc.asyncProperty(
                setups({ kinds: ['missing', 'aside', 'plain', 'none'], plants: ['tmp-file-snap', 'tmp-file-log'] }),
                fc.constantFrom<Swap>('copy', 'copy', 'links', 'empty', 'gone', 'back', 'back', 'relink', 'root-eio'),
                fc.nat(400),
                fc.integer({ min: 1, max: 8 }),
                fc.boolean(),
                async (s0, swap, k0, k2, aim) =>
                    withDir('swap', async (top) => {
                        // a create that makes its directory itself, often (nothing planted in it)
                        const s = s0.call.startsWith('create') && k2 % 2 === 0 ? { ...s0, plants: [] } : s0;
                        const free = await run(join(top, 'a'), s, null, -1, 0);
                        // anywhere, or right before a look at the root (which must catch it)
                        const checks = free.labels.flatMap((l, i) => (l === `at stat ${free.root}` ? [i] : []));
                        const k = aim && checks.length ? checks[k0 % checks.length]! : k0 % Math.max(1, free.points);
                        const r = await run(join(top, 'b'), s, swap, k, k2);
                        const reached = r.swapAt >= 0;
                        const where = (): string => `${show(s)}; ${swap} at point ${k} of ${free.points}${swap === 'back' ? `, back ${k2} later` : ''} (${reached ? `before ${r.trace[r.swapAt] ? `${r.trace[r.swapAt]!.call} ${r.trace[r.swapAt]!.path.slice(top.length)}` : 'the end'}` : 'not reached'}): the call ${show(r.outcome, 300)}; without the swap ${show(free.outcome, 200)}`;
                        // (a temporary name the call made and could not take away is taken by the next load: LIM-27 (b), REQ-S26)
                        const norm = (t: Record<string, string>): string => show(Object.fromEntries(Object.entries(t).filter(([p]) => !p.startsWith('.') && !p.endsWith('.tmp'))));
                        const resolved = !failedOf(r.outcome);
                        const asFree = show(r.outcome).split(join(top, 'b')).join('<top>') === show(free.outcome).split(join(top, 'a')).join('<top>');
                        tally.set(`${swap} ${resolved ? 'resolved' : 'failed'}`, (tally.get(`${swap} ${resolved ? 'resolved' : 'failed'}`) ?? 0) + 1);
                        if (!reached) return;
                        const head = headOf(r.outcome);
                        // a look at the root that fails is the call's failure, never "not there" (REQ-S50, REQ-S66)
                        if (swap === 'root-eio') {
                            holds(!NOT_THERE.test(head) && !ANOTHER.test(head), IDS, () => `${where()}; the root is there, and a look at it failed`);
                            return;
                        }
                        // a symbolic link on the way pointed elsewhere changes nothing: the root is the real path taken when the storage was made
                        if (swap === 'relink') {
                            holds(show(r.outcome) === show(free.outcome), IDS, () => `${where()}; the spec: as without it`);
                            holds(norm(treeOf(r.original)) === norm(treeOf(free.original)), IDS, () => `${where()}; the root holds ${norm(treeOf(r.original))}; without it ${norm(treeOf(free.original))}`);
                            holds(norm(treeOf(r.other!)) === norm(r.otherAtSwap!), IDS, () => `${where()}; the directory the link leads to now was changed`);
                            return;
                        }
                        // a call that resolves resolves as without the swap, its work done in the directory the storage was made on
                        if (resolved || asFree) {
                            // (or fails as it does without the swap, for a reason of its own)
                            holds(asFree, IDS, () => `${where()}; the spec: what it hands out is the original's`);
                            holds(norm(treeOf(r.original)) === norm(treeOf(free.original)), IDS, () => `${where()}; the original holds ${norm(treeOf(r.original))}; without the swap ${norm(treeOf(free.original))}`);
                        } else {
                            // a call that fails left the original as it was when it was swapped out (or as before the call: what it did undone), but for its own temporary files and a torn line cut
                            holds(sameButOwn(treeOf(r.original), r.originalAtSwap!) || sameButOwn(treeOf(r.original), r.originalBefore), IDS, () => `${where()}; the original holds ${show(treeOf(r.original))}; when it was swapped out ${show(r.originalAtSwap)}`);
                            // a write of a remembered document that fails on the root is a refusal with the mark
                            if (s.remembered && s.kind !== 'none' && (s.call === 'append' || s.call === 'save' || s.call === 'save-compact') && (NOT_THERE.test(head) || ANOTHER.test(head) || NOT_THE_FILE.test(head))) {
                                holds(r.outcome.reload === true, IDS, () => `${where()}; the spec: a refusal of the document, with the mark`);
                            }
                        }
                        // once a look at the root after the swap has failed, the directory put there is not changed (its own temporary files may go, LIM-27 (b))
                        if (r.other !== null && swap !== 'back') {
                            const after = r.trace.slice(r.swapAt);
                            const firstStep = after.findIndex((x) => !((x.call === 'stat' || x.call === 'lstat' || x.call === 'fstat') && x.path !== r.root));
                            const windowEmpty = firstStep < 0 || (after[firstStep]!.call === 'stat' && after[firstStep]!.path === r.root);
                            if (windowEmpty) {
                                const now = treeOf(r.other);
                                const then = r.otherAtSwap!;
                                const changed = [...new Set([...Object.keys(now), ...Object.keys(then)])].filter((p) => now[p] !== then[p] && !(p.endsWith('.tmp') && !(p in now)));
                                holds(changed.length === 0, IDS, () => `${where()}; the root was looked at first, and the directory put there changed at ${show(changed)}`);
                            }
                        }
                        // the next call, the root still replaced, fails with REQ-S63's or REQ-S66's message (a remembered document's write: with the mark)
                        if (swap !== 'back' && s.kind !== 'none') {
                            const next = await outcomeOf(() => r.storage.load('doc'));
                            holds(failedOf(next) && (NOT_THERE.test(headOf(next)) || ANOTHER.test(headOf(next))), IDS, () => `${where()}; the next load ${show(next, 300)}`);
                        }
                    }),
            ),
        );
        const t = (k: string): number => tally.get(k) ?? 0;
        coverage(['copy failed', 'back resolved', 'back failed', 'links failed', 'relink resolved', 'root-eio failed'].every((k) => t(k) > 5) && t('copy resolved') + t('links resolved') + t('empty resolved') > 5, 'generator', () => show([...tally]));
    });

    it('REQ-S97 / REQ-S26 / REQ-S113 / REQ-S116: nothing is made over what is at a name, and a snapshot replaced behind the shortening is a refusal', async () => {
        const IDS = 'REQ-S97 / REQ-S26 / REQ-S113 / REQ-S116';
        await checkAsync(
            SEED + 2,
            80,
            // (two entries at least: a shortening that leaves something out)
            fc.asyncProperty(fc.constantFrom<'log-appears' | 'snapshot-appears' | 'log-without-snapshot' | 'snapshot-replaced'>('log-appears', 'snapshot-appears', 'log-without-snapshot', 'snapshot-replaced'), fc.integer({ min: 2, max: 4 }), async (what, n) =>
                withDir('over', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const s0 = new FileStorage(root, { fsync: false });
                    await s0.create('doc', JSON.parse(snapOf(0)));
                    for (let r = 1; r <= n; r++) await s0.append('doc', entryOf(r, body));
                    const dir = join(root, 'doc');
                    const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: () => {} });
                    const theirs = 'theirs\n';
                    let planted = '';
                    let o: Awaited<ReturnType<typeof outcomeOf>>;
                    if (what === 'log-appears') {
                        // a log put at the name of a missing log between the look and the exclusive create (LIM-27 (a))
                        R.unlinkSync(join(dir, 'log.jsonl'));
                        planted = join(dir, 'log.jsonl');
                        W.on = true;
                        W.hook = (x) => (x.call === 'open' && x.when === 'at' && x.creates === true && x.path === planted && !R.existsSync(planted) ? void R.writeFileSync(planted, theirs) : null);
                        o = await outcomeOf(() => s.load('doc'));
                    } else if (what === 'snapshot-appears') {
                        // a snapshot put at the name a create links to, after it looked
                        planted = join(root, 'c', 'snapshot.json');
                        W.on = true;
                        W.hook = (x) => ((x.call === 'link' || x.call === 'rename') && x.when === 'at' && x.path === planted && !R.existsSync(planted) ? void R.writeFileSync(planted, theirs) : null);
                        o = await outcomeOf(() => s.create('c', JSON.parse(snapOf(0, 'c'))));
                    } else if (what === 'log-without-snapshot') {
                        planted = join(root, 'c', 'log.jsonl');
                        R.mkdirSync(join(root, 'c'));
                        R.writeFileSync(planted, theirs);
                        W.on = true;
                        o = await outcomeOf(() => s.create('c', JSON.parse(snapOf(0, 'c'))));
                    } else {
                        // the snapshot replaced by another file between its rename and the shortening's rename
                        await s.load('doc');
                        planted = join(dir, 'snapshot.json');
                        let done = false;
                        W.on = true;
                        W.hook = (x) => {
                            if (!done && x.call === 'unlink' && x.when === 'at' && x.path === join(dir, 'log.jsonl.tmp')) {
                                done = true;
                                R.writeFileSync(`${planted}.theirs`, theirs);
                                R.renameSync(`${planted}.theirs`, planted);
                            }
                            return null;
                        };
                        const logBefore = R.readFileSync(join(dir, 'log.jsonl'), 'utf8');
                        o = await outcomeOf(() => s.saveSnapshot('doc', JSON.parse(snapOf(n, 'new'))));
                        W.on = false;
                        W.hook = null;
                        holds('head' in o && o.reload === true && R.readFileSync(join(dir, 'log.jsonl'), 'utf8') === logBefore, IDS, () => `the snapshot replaced behind the shortening: the save ${show(o, 300)}; the spec: a refusal with the mark, the log not shortened`);
                        return;
                    }
                    W.on = false;
                    W.hook = null;
                    holds(failedOf(o) && R.readFileSync(planted, 'utf8') === theirs, IDS, () => `${what}: the call ${show(o, 300)}, what was put at ${planted.slice(top.length)} is ${show(R.existsSync(planted) ? R.readFileSync(planted, 'utf8') : null)}; the spec: the call fails, and it is left as it is`);
                }),
            ),
        );
    });
});
