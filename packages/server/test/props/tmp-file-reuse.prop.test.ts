/**
 * Family tmp-file-reuse (R3P-own2, R10SA-2, R10SA-3, R11SA-3, R12SA-1, R12S-QA4, R15SA-3, R17SA-2): the names the
 * storage uses for itself (the temporary names, the names a log is set aside to, the log's name when a document is
 * made), and whatever is found at them.
 *
 * - REQ-S113, REQ-S119, REQ-S26, REQ-S35, REQ-S138: what is at a temporary name (a file a crash left, a second name of
 *   the snapshot, of another document's snapshot or of a file outside the root, a symbolic link that leads nowhere, to
 *   itself, to a file or a directory outside) loses the name without being followed, and the call goes on with a new
 *   file; a directory there is not taken away and the call fails, saying so (the shortening of the log, after its
 *   snapshot was stored: told); something put at the name between the removal and the exclusive create is left as it
 *   is and the call (or the shortening) fails; a symbolic link at the log's name is not followed by `create`. Files
 *   outside the storage's own are never changed; a shortened log is the tail the snapshot leaves, and nothing else;
 *   nothing is left at a temporary name.
 * - REQ-S140: a shortening that cannot make its copy reads nothing of the log, and is not tried again before the log
 *   has grown by `compactAboveBytes` more or the document is loaded again; one that was made clears that bound; a
 *   copy that turns out not to be needed is taken away.
 * - REQ-S37, REQ-S157: a log that ends before its snapshot is set aside at the first of its 16 names with neither a
 *   directory nor another name of the log itself at it, whatever else is at the names; when there is none, the load
 *   fails before anything is changed or told.
 *
 * Generated: things of ten kinds at each temporary name, things put there meanwhile, calls saveSnapshot (with and
 * without a shortening) and create; histories of appends, snapshots, a directory put at the copy's name and taken
 * away, loads and restarts, with two bounds; things of seven kinds at each of the 16 names a log is set aside to, all
 * of them taken often.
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
import { outcomeOf } from './spec-storage';
import { snapOf, treeOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270109);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };

type Thing = 'none' | 'file' | 'hardlink-snap' | 'hardlink-outside' | 'symlink-dangling' | 'symlink-self' | 'symlink-outside-file' | 'symlink-outside-dir' | 'dir-empty' | 'dir-full';
const THINGS: Thing[] = ['none', 'file', 'hardlink-snap', 'hardlink-outside', 'symlink-dangling', 'symlink-self', 'symlink-outside-file', 'symlink-outside-dir', 'dir-empty', 'dir-full'];
const isDir = (t: Thing): boolean => t === 'dir-empty' || t === 'dir-full';

/** Put `t` at `path`; `snap` is the snapshot a second name is made of, `top` holds the files outside the root. */
function plant(t: Thing, path: string, snap: string, top: string): void {
    const R = W.real;
    if (t === 'file') R.writeFileSync(path, 'left by a crash\n');
    if (t === 'hardlink-snap') R.linkSync(snap, path);
    if (t === 'hardlink-outside') R.linkSync(join(top, 'outside.txt'), path);
    if (t === 'symlink-dangling') R.symlinkSync(join(top, 'nowhere'), path);
    if (t === 'symlink-self') R.symlinkSync(path, path);
    if (t === 'symlink-outside-file') R.symlinkSync(join(top, 'outside.txt'), path);
    if (t === 'symlink-outside-dir') R.symlinkSync(join(top, 'outside-dir'), path);
    if (t === 'dir-empty') R.mkdirSync(path);
    if (t === 'dir-full') {
        R.mkdirSync(path);
        R.writeFileSync(join(path, 'kept'), 'kept');
    }
}

/** The directory planted at `path` is there, and holds what it held. */
function dirKept(path: string, t: Thing): boolean {
    const R = W.real;
    return R.lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true && (t !== 'dir-full' || R.readFileSync(join(path, 'kept'), 'utf8') === 'kept');
}

/** The files outside the root, and what they hold. */
function outside(top: string): string {
    const R = W.real;
    return show({ file: R.readFileSync(join(top, 'outside.txt'), 'utf8'), empty: R.readFileSync(join(top, 'empty.txt'), 'utf8'), dir: treeOf(join(top, 'outside-dir')), nowhere: R.existsSync(join(top, 'nowhere')) });
}

describe('tmp-file-reuse: the names the storage uses for itself, and what is found at them', () => {
    it('REQ-S113 / REQ-S119 / REQ-S26 / REQ-S35 / REQ-S138: what is at a temporary name loses it unfollowed (a directory fails the call), nothing outside is changed, and a shortened log is the tail and nothing else', async () => {
        const IDS = 'REQ-S113 / REQ-S119 / REQ-S26 / REQ-S35 / REQ-S138';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            500,
            fc.asyncProperty(
                fc.record({
                    call: fc.constantFrom<'save' | 'save-compact' | 'create'>('save', 'save-compact', 'save-compact', 'create'),
                    n: fc.integer({ min: 2, max: 4 }),
                    snapTmp: fc.constantFrom(...THINGS),
                    logTmp: fc.constantFrom(...THINGS),
                    logAtCreate: fc.constantFrom<'none' | 'symlink-dangling' | 'symlink-outside-empty'>('none', 'none', 'symlink-dangling', 'symlink-outside-empty'),
                    meanwhile: fc.constantFrom<'none' | 'snap' | 'log'>('none', 'none', 'snap', 'log'),
                }),
                async (c) =>
                    withDir('names', async (top) => {
                        const R = W.real;
                        R.writeFileSync(join(top, 'outside.txt'), 'outside\n');
                        R.writeFileSync(join(top, 'empty.txt'), '');
                        R.mkdirSync(join(top, 'outside-dir'));
                        R.writeFileSync(join(top, 'outside-dir', 'f'), 'f');
                        const root = join(top, 'data');
                        const s0 = new FileStorage(root, { fsync: false });
                        await s0.create('doc', JSON.parse(snapOf(0)));
                        for (let r = 1; r <= c.n; r++) await s0.append('doc', entryOf(r, body));
                        const notices: string[] = [];
                        const s = new FileStorage(root, { fsync: false, compactAboveBytes: c.call === 'save-compact' ? 0 : Number.POSITIVE_INFINITY, keepTail: 1, onNotice: (_u, m) => void notices.push(m) });
                        const u = c.call === 'create' ? 'c' : 'doc';
                        const dir = join(root, u);
                        if (u === 'doc') await s.load('doc');
                        else R.mkdirSync(dir);
                        const docSnap = join(root, 'doc', 'snapshot.json');
                        const snapTmp = join(dir, 'snapshot.json.tmp');
                        const logTmp = join(dir, 'log.jsonl.tmp');
                        const logFile = join(dir, 'log.jsonl');
                        plant(c.snapTmp, snapTmp, docSnap, top);
                        if (u === 'doc') plant(c.logTmp, logTmp, docSnap, top);
                        if (u === 'c' && c.logAtCreate !== 'none') R.symlinkSync(join(top, c.logAtCreate === 'symlink-dangling' ? 'nowhere' : 'empty.txt'), logFile);
                        const before = outside(top);
                        const snapBefore = R.readFileSync(docSnap, 'utf8');
                        const logBefore = u === 'doc' ? R.readFileSync(logFile, 'utf8') : '';
                        // something put at the temporary name between its removal and the exclusive create (a second name of a file outside)
                        let put = false;
                        const putAt = c.meanwhile === 'snap' ? snapTmp : c.meanwhile === 'log' && u === 'doc' ? logTmp : null;
                        W.on = true;
                        W.hook = (x) => {
                            if (!put && putAt !== null && x.call === 'open' && x.when === 'at' && x.creates === true && x.path === putAt && !R.existsSync(putAt)) {
                                put = true;
                                R.linkSync(join(top, 'outside.txt'), putAt);
                            }
                            return null;
                        };
                        const o = await outcomeOf(() => (u === 'c' ? s.create('c', JSON.parse(snapOf(0, 'c'))) : s.saveSnapshot('doc', JSON.parse(snapOf(c.n, 'new')))));
                        W.on = false;
                        W.hook = null;
                        const head = 'head' in o ? String(o.head) : '';
                        const where = (): string => `${show(c)}${put ? ' (put there meanwhile)' : ''}: the ${u === 'c' ? 'create' : 'save'} ${show(o, 300)}, told ${show(notices, 400)}`;
                        holds(outside(top) === before, IDS, () => `${where()}; the files outside the root were ${before}, are ${outside(top)}`);
                        if (u === 'c') holds(R.readFileSync(docSnap, 'utf8') === snapBefore, IDS, () => `${where()}; the snapshot of the other document changed`);
                        const k = `${c.call}: ${'value' in o ? 'resolved' : head.replace(/ at \/.*$/s, '').slice(0, 30)}`;
                        tally.set(k, (tally.get(k) ?? 0) + 1);
                        if (u === 'c' && c.logAtCreate !== 'none') {
                            holds(head.startsWith(`a symbolic link is at ${logFile}`), IDS, () => `${where()}; the spec: a symbolic link at the log's name is not followed, and nothing is made`);
                            return;
                        }
                        if (isDir(c.snapTmp)) {
                            holds(head.startsWith(`a directory is at ${snapTmp}, the name of a temporary file: it is not taken away`) && dirKept(snapTmp, c.snapTmp), IDS, () => `${where()}; the spec: the call fails, saying a directory is at the name, which stays`);
                            holds(R.readFileSync(docSnap, 'utf8') === snapBefore, IDS, () => `${where()}; the snapshot changed`);
                            return;
                        }
                        if (put && putAt === snapTmp) {
                            holds(head.includes(`is at ${snapTmp} after all`), IDS, () => `${where()}; the spec: the exclusive create fails and the call says something is at the name after all`);
                            holds(R.readFileSync(docSnap, 'utf8') === snapBefore, IDS, () => `${where()}; the snapshot changed`);
                            return;
                        }
                        holds('value' in o, IDS, () => `${where()}; the spec: what is at the temporary name loses it, and the call is made`);
                        holds(!R.existsSync(snapTmp) && R.lstatSync(snapTmp, { throwIfNoEntry: false }) === undefined, IDS, () => `${where()}; something is left at ${snapTmp}`);
                        holds(R.readFileSync(join(dir, 'snapshot.json'), 'utf8') === snapOf(u === 'c' ? 0 : c.n, u === 'c' ? 'c' : 'new'), IDS, () => `${where()}; the snapshot is not the one stored`);
                        if (c.call === 'save') {
                            holds(R.readFileSync(logFile, 'utf8') === logBefore, IDS, () => `${where()}; the log changed without a shortening`);
                            return;
                        }
                        if (c.call !== 'save-compact') return;
                        const logNow = R.readFileSync(logFile, 'utf8');
                        if (isDir(c.logTmp)) {
                            holds(logNow === logBefore && notices.some((m) => m.includes(`a directory is at ${logTmp}, the name of a temporary file`)) && dirKept(logTmp, c.logTmp), IDS, () => `${where()}; the spec: the log not shortened, told that a directory is at the copy's name, which stays`);
                            return;
                        }
                        if (put && putAt === logTmp) {
                            holds(logNow === logBefore && notices.some((m) => m.includes(`is at ${logTmp} after all`)), IDS, () => `${where()}; the spec: the log not shortened, told that something is at the copy's name after all`);
                            return;
                        }
                        // keepTail 1, a snapshot at the last revision: the log keeps its last line, and nothing else
                        const lastLine = `${specLine(entryOf(c.n, body))}\n`;
                        holds(logNow === lastLine, IDS, () => `${where()}; the shortened log is ${show(logNow, 300)}; the spec: ${show(lastLine)}`);
                        holds(R.lstatSync(logTmp, { throwIfNoEntry: false }) === undefined, IDS, () => `${where()}; something is left at ${logTmp}`);
                    }),
            ),
        );
        coverage(['save: resolved', 'save-compact: resolved', 'create: resolved'].every((k) => (tally.get(k) ?? 0) > 20) && [...tally.keys()].some((k) => k.endsWith(': a file is')), 'generator', () => show([...tally]));
    });

    it('REQ-S140: a shortening that cannot make its copy reads nothing of the log, and is not tried again before the log has grown by compactAboveBytes more or the document is loaded again', async () => {
        const IDS = 'REQ-S140';
        type Op = { t: 'append'; k: number } | { t: 'save'; at: 'last' | 'snap' } | { t: 'dir' } | { t: 'load' } | { t: 'reopen' };
        const opArb: fc.Arbitrary<Op> = fc.oneof(
            { weight: 5, arbitrary: fc.record({ t: fc.constant('append' as const), k: fc.integer({ min: 1, max: 3 }) }) },
            { weight: 5, arbitrary: fc.record({ t: fc.constant('save' as const), at: fc.constantFrom<'last' | 'snap'>('last', 'last', 'snap') }) },
            { weight: 2, arbitrary: fc.constant<Op>({ t: 'dir' }) },
            { weight: 1, arbitrary: fc.constant<Op>({ t: 'load' }) },
            { weight: 1, arbitrary: fc.constant<Op>({ t: 'reopen' }) },
        );
        const tally = { tried: 0, failed: 0, notTried: 0, shortened: 0, nothingToCut: 0 };
        await checkAsync(
            SEED + 1,
            200,
            fc.asyncProperty(
                fc.oneof(
                    fc.array(opArb, { minLength: 3, maxLength: 24 }),
                    // a shortening that fails, one that is made after the directory is taken away, and the snapshots after it
                    fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 6, maxLength: 6 }).map(([a, b, c, d, e, f]): Op[] => [
                        { t: 'append', k: a! },
                        { t: 'append', k: b! },
                        { t: 'dir' },
                        { t: 'save', at: 'last' },
                        { t: 'dir' },
                        { t: 'append', k: c! },
                        { t: 'save', at: 'last' },
                        { t: 'append', k: d! },
                        { t: 'save', at: 'last' },
                        { t: 'append', k: e! },
                        { t: 'save', at: 'last' },
                        { t: 'append', k: f! },
                        { t: 'save', at: 'last' },
                    ]),
                ),
                fc.constantFrom(120, 250),
                async (ops, C) =>
                withDir('bound', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const dir = join(root, 'doc');
                    const logFile = join(dir, 'log.jsonl');
                    const logTmp = join(dir, 'log.jsonl.tmp');
                    const make = (): FileStorage => new FileStorage(root, { fsync: false, compactAboveBytes: C, keepTail: 1, onNotice: () => {} });
                    let s = make();
                    await s.create('doc', JSON.parse(snapOf(0)));
                    let last = 0;
                    let snap = 0;
                    let bound: number | undefined;
                    let dirThere = false;
                    const trail: string[] = [];
                    for (const op of ops) {
                        if (op.t === 'append') {
                            for (let i = 0; i < op.k; i++) await s.append('doc', entryOf(++last, body));
                            trail.push(`append ${op.k}`);
                        } else if (op.t === 'dir') {
                            if (dirThere) R.rmSync(logTmp, { recursive: true });
                            else R.mkdirSync(logTmp);
                            dirThere = !dirThere;
                            trail.push(dirThere ? 'a directory put at the copy\'s name' : 'the directory taken away');
                        } else if (op.t === 'load' || op.t === 'reopen') {
                            if (op.t === 'reopen') s = make();
                            await s.load('doc');
                            bound = undefined;
                            trail.push(op.t === 'load' ? 'load' : 'a new storage, load');
                        } else {
                            const text = R.readFileSync(logFile, 'utf8');
                            const size = Buffer.byteLength(text);
                            const lines = text.split('\n').filter((l) => l !== '').map((l) => `${l}\n`);
                            const rev = op.at === 'last' ? last : snap;
                            // keepTail 1: the log keeps the last line at or below the snapshot, and every line after it
                            const from = lines.findLastIndex((l) => (JSON.parse(l) as { rev: number }).rev <= rev);
                            const tryIt = size > Math.max(C, bound ?? 0);
                            let touched = false;
                            let reads = 0;
                            W.on = true;
                            W.hook = (x) => {
                                if (x.path === logTmp) touched = true;
                                if (x.call === 'read' && x.when === 'at' && x.path === logFile) reads++;
                                return null;
                            };
                            const o = await outcomeOf(() => s.saveSnapshot('doc', JSON.parse(snapOf(rev, `at${rev}`))));
                            W.on = false;
                            W.hook = null;
                            const story = (): string => `C ${C}\n  ${trail.join('\n  ')}\n  save at ${rev}: log of ${size} bytes, bound ${bound ?? 'none'}${dirThere ? ', a directory at the copy\'s name' : ''}: ${show(o, 200)}`;
                            holds('value' in o, IDS, () => `${story()}; the spec: the snapshot is stored`);
                            holds(touched === tryIt, IDS, () => `${story()}; the shortening ${touched ? 'was' : 'was not'} tried; the spec: ${tryIt ? 'tried' : 'not tried'}`);
                            const now = R.readFileSync(logFile, 'utf8');
                            if (tryIt && dirThere) {
                                tally.failed++;
                                holds(reads === 0 && now === text, IDS, () => `${story()}; the copy could not be made: the log read ${reads} times, ${now === text ? 'unchanged' : 'changed'}; the spec: not read, unchanged`);
                                bound = size + C;
                            } else if (tryIt && from > 0) {
                                tally.shortened++;
                                const want = lines.slice(from).join('');
                                holds(now === want, IDS, () => `${story()}; the log is ${show(now, 200)}; the spec: ${show(want, 200)}`);
                                bound = undefined;
                            } else {
                                if (tryIt) tally.nothingToCut++;
                                else tally.notTried++;
                                holds(now === text, IDS, () => `${story()}; the log changed`);
                            }
                            if (tryIt) tally.tried++;
                            const names = R.readdirSync(dir).sort();
                            const want = ['log.jsonl', ...(dirThere ? ['log.jsonl.tmp'] : []), 'snapshot.json'];
                            holds(show(names) === show(want), IDS, () => `${story()}; the document's directory holds ${show(names)}; the spec: ${show(want)}`);
                            snap = rev;
                            trail.push(`save at ${rev}`);
                        }
                    }
                }),
            ),
        );
        coverage(tally.failed > 30 && tally.shortened > 30 && tally.notTried > 30 && tally.nothingToCut > 5, 'generator', () => show(tally));
    });

    it('REQ-S37 / REQ-S157: a log that ends before its snapshot is set aside at the first of its names with neither a directory nor another name of it there; with none, the load fails and nothing is changed or told', async () => {
        const IDS = 'REQ-S37 / REQ-S157';
        type Aside = 'none' | 'dir-empty' | 'dir-full' | 'file' | 'symlink' | 'hardlink-log' | 'hardlink-outside';
        const taken = fc.constantFrom<Aside>('dir-empty', 'dir-full', 'hardlink-log');
        const any = fc.constantFrom<Aside>('none', 'none', 'dir-empty', 'dir-full', 'file', 'symlink', 'hardlink-log', 'hardlink-outside');
        const tally = { all: 0, moved: 0 };
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(
                fc.integer({ min: 1, max: 3 }),
                fc.oneof({ weight: 1, arbitrary: fc.constant(16) }, { weight: 3, arbitrary: fc.nat(15) }),
                fc.array(taken, { minLength: 16, maxLength: 16 }),
                fc.array(any, { minLength: 16, maxLength: 16 }),
                async (n, prefix, first, rest) =>
                    withDir('aside', async (top) => {
                        const R = W.real;
                        R.writeFileSync(join(top, 'outside.txt'), 'outside\n');
                        const root = join(top, 'data');
                        const dir = join(root, 'doc');
                        const logFile = join(dir, 'log.jsonl');
                        const s0 = new FileStorage(root, { fsync: false });
                        await s0.create('doc', JSON.parse(snapOf(0)));
                        for (let r = 1; r <= n; r++) await s0.append('doc', entryOf(r, body));
                        R.writeFileSync(join(dir, 'snapshot.json'), snapOf(n + 2, 'aside'));
                        const old = R.readFileSync(logFile, 'utf8');
                        const logIno = R.statSync(logFile).ino;
                        const base = `${logFile}.before-${n + 2}`;
                        const names = Array.from({ length: 16 }, (_, i) => (i === 0 ? base : `${base}.${i}`));
                        const things = names.map((_, i) => (i < prefix ? first[i]! : rest[i]!));
                        names.forEach((name, i) => {
                            const t = things[i]!;
                            if (t === 'dir-empty') R.mkdirSync(name);
                            if (t === 'dir-full') {
                                R.mkdirSync(name);
                                R.writeFileSync(join(name, 'kept'), 'kept');
                            }
                            if (t === 'file') R.writeFileSync(name, 'a file of the operator\n');
                            if (t === 'symlink') R.symlinkSync(join(top, 'nowhere'), name);
                            if (t === 'hardlink-log') R.linkSync(logFile, name);
                            if (t === 'hardlink-outside') R.linkSync(join(top, 'outside.txt'), name);
                        });
                        const free = things.findIndex((t) => t !== 'dir-empty' && t !== 'dir-full' && t !== 'hardlink-log');
                        const treeBefore = treeOf(dir);
                        const notices: string[] = [];
                        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
                        W.on = true;
                        const o = await outcomeOf(() => s.load('doc'));
                        W.on = false;
                        const where = (): string => `entries 1..${n}, the snapshot at ${n + 2}; at the 16 names ${show(things)}: the load ${show(o, 300)}, told ${show(notices, 300)}`;
                        holds(R.readFileSync(join(top, 'outside.txt'), 'utf8') === 'outside\n', IDS, () => `${where()}; the file outside the root changed`);
                        if (free < 0) {
                            tally.all++;
                            const head = 'head' in o ? String(o.head) : '';
                            holds(head.startsWith(`a directory, or another name of this very log (a hard link), is at ${base} and at each of .1 to .15 after it`) && notices.length === 0, IDS, () => `${where()}; the spec: the load fails, saying so, and nothing is told`);
                            holds(show(treeOf(dir)) === show(treeBefore) && R.statSync(logFile).ino === logIno, IDS, () => `${where()}; the document's directory changed`);
                            return;
                        }
                        tally.moved++;
                        const to = names[free]!;
                        holds('value' in o && notices.length === 1 && notices[0]!.endsWith(`it is moved to ${to} and a new log starts at the snapshot`), IDS, () => `${where()}; the spec: set aside at ${to.slice(dir.length + 1)}, and told so once`);
                        holds(R.lstatSync(to).isFile() && R.readFileSync(to, 'utf8') === old && R.statSync(to).ino === logIno && R.readFileSync(logFile, 'utf8') === '', IDS, () => `${where()}; the log is not at ${to.slice(dir.length + 1)} as it was, or the new log is not empty`);
                        const after = treeOf(dir);
                        names.forEach((name, i) => {
                            if (i === free) return;
                            const key = name.slice(dir.length + 1);
                            const same = Object.keys(treeBefore).filter((p) => p === key || p.startsWith(`${key}/`)).every((p) => after[p] === treeBefore[p]);
                            holds(same, IDS, () => `${where()}; what is at ${key} changed`);
                        });
                    }),
            ),
        );
        coverage(tally.all > 20 && tally.moved > 100, 'generator', () => show(tally));
    });
});
