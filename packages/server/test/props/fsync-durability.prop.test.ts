/**
 * Family fsync-durability (R5SA-1, R6SA-1, R6SA-2): what a call of `FileStorage` acknowledges is durable when it is
 * acknowledged, the fs world keeping the books of what is not (a file written or cut since its fsync, a name made,
 * renamed or removed in a directory since that directory's fsync).
 *
 * - REQ-S21, REQ-S51, REQ-S61: when `create`, `append` or a `load` that hands out a document resolves, the document's
 *   name in the root, the names `snapshot.json` and `log.jsonl` in its directory, and the bytes of both files are
 *   durable; when `saveSnapshot` resolves, all of that but the name of a shortened log (REQ-S51 point 2: its rename is
 *   made durable before the next write). Also after a directory fsync (or any fsync) failed in an earlier call, and
 *   after a process that died before it synced what it wrote (files written by hand: a line appended, a line torn, a
 *   snapshot newer than the log, none of it synced).
 * - REQ-S62, LIM-48: the storage, when made, syncs every directory above its root (by the root's real path), from the
 *   root's parent up to the top of the file system the root is on, in that order, and no other; a level it may not
 *   open or sync (EACCES, EPERM) ends the walk; any other failure fails the constructor.
 *
 * Generated: histories over two documents of create, append, saveSnapshot (with and without a shortening), load,
 * restarts, crashes before a sync; one fsync of a call failing (before the system call or after it), at its k-th fsync;
 * storages remembering one or two documents. Roots one to four levels below the test's directory, some levels there
 * before, a symbolic link on the way or not, the top of the file system at any level above the root; one level's open
 * or fsync failing with EACCES, EPERM or EIO.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { dirname, join } from 'node:path';
import { FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { entryOf, specLine } from './storage-shapes';
import { resetWorld, W } from './fsworld';
import { outcomeOf } from './spec-storage';
import { snapOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270108);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };

type Doc = 'a' | 'b';
interface Fault {
    /** the k-th fsync of the call (files and directories), counted from 0 */
    k: number;
    when: 'at' | 'after';
    code: string;
}
type Crash = 'none' | 'whole' | 'torn' | 'ahead';
type Op =
    | { t: 'create'; u: Doc; fault: Fault | null }
    | { t: 'append'; u: Doc; fault: Fault | null }
    | { t: 'save'; u: Doc; back: number; fault: Fault | null }
    | { t: 'load'; u: Doc; fault: Fault | null }
    | { t: 'reopen' }
    | { t: 'crash'; u: Doc; what: Crash };

const doc = fc.constantFrom<Doc>('a', 'a', 'b');
const fault = fc.option(fc.record({ k: fc.oneof(fc.nat(2), fc.nat(7)), when: fc.constantFrom<'at' | 'after'>('at', 'after'), code: fc.constantFrom('EIO', 'ENOSPC', 'EDQUOT') }), { nil: null, freq: 2 });
const opArb: fc.Arbitrary<Op> = fc.oneof(
    { weight: 1, arbitrary: fc.record({ t: fc.constant('create' as const), u: doc, fault }) },
    { weight: 6, arbitrary: fc.record({ t: fc.constant('append' as const), u: doc, fault }) },
    { weight: 4, arbitrary: fc.record({ t: fc.constant('save' as const), u: doc, back: fc.nat(2), fault }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('load' as const), u: doc, fault }) },
    { weight: 1, arbitrary: fc.constant<Op>({ t: 'reopen' }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('crash' as const), u: doc, what: fc.constantFrom<Crash>('none', 'whole', 'torn', 'ahead') }) },
);
const histories = fc.record({
    ops: fc.array(opArb, { minLength: 1, maxLength: 14 }).map((ops) => [{ t: 'create', u: 'a', fault: null } as Op, ...ops]),
    compactAboveBytes: fc.constantFrom(0, Number.POSITIVE_INFINITY),
    maxRemembered: fc.constantFrom(1, 2),
});

/** The document on the disk, read as it is (nothing changed): the revision of its snapshot, of its log's last complete line (or the snapshot's), and the last it holds. */
function onDisk(dir: string): { snap: number; end: number; last: number } | null {
    const R = W.real;
    let snap: number;
    try {
        snap = (JSON.parse(R.readFileSync(join(dir, 'snapshot.json'), 'utf8')) as { rev: number }).rev;
    } catch {
        return null;
    }
    let end = snap;
    const log = join(dir, 'log.jsonl');
    if (R.existsSync(log)) {
        const text = R.readFileSync(log, 'utf8');
        const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter((l) => l !== '');
        if (lines.length) end = (JSON.parse(lines.at(-1)!) as { rev: number }).rev;
    }
    return { snap, end, last: Math.max(snap, end) };
}

/** What of document `u` is not durable now, by the books: names, and the bytes of its two files. */
function notDurable(root: string, u: Doc, logName: boolean): string[] {
    const R = W.real;
    const real = R.realpathSync(root);
    const dir = join(real, u);
    const out: string[] = [];
    if (W.dirtyNames.has(`${real}/${u}`)) out.push(`the name ${u} in the root`);
    for (const f of ['snapshot.json', 'log.jsonl']) {
        if ((f === 'snapshot.json' || logName) && W.dirtyNames.has(`${dir}/${f}`)) out.push(`the name ${f}`);
        const st = R.statSync(join(dir, f), { bigint: true, throwIfNoEntry: false });
        if (st && W.dirtyFiles.has(`${st.dev}:${st.ino}`)) out.push(`the bytes of ${f}`);
    }
    return out;
}

describe('fsync-durability: what is acknowledged is durable when it is acknowledged; the root and the levels above it are synced when the storage is made', () => {
    it('REQ-S21 / REQ-S51 / REQ-S61: a call that resolves leaves the document it acknowledges durable, after failed fsyncs and processes that died before they synced', async () => {
        const IDS = 'REQ-S21 / REQ-S51 / REQ-S61';
        const tally = { checked: 0, afterFault: 0, afterCrash: 0, dirFaults: 0 };
        await checkAsync(
            SEED,
            200,
            fc.asyncProperty(histories, async (h) =>
                withDir('durable', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    // the top of the file system: the test's directory (the storage syncs nothing above it)
                    W.mount = top;
                    const make = (): FileStorage => {
                        W.on = true;
                        try {
                            return new FileStorage(root, { fsync: true, compactAboveBytes: h.compactAboveBytes, keepTail: 1, maxRemembered: h.maxRemembered, onNotice: () => {} });
                        } finally {
                            W.on = false;
                        }
                    };
                    let s = make();
                    const trail: string[] = [];
                    let faulted = false;
                    let crashed = false;
                    try {
                        for (const op of h.ops) {
                            if (op.t === 'reopen') {
                                s = make();
                                trail.push('a new storage');
                                continue;
                            }
                            const dir = join(root, op.u);
                            const st = onDisk(dir);
                            if (op.t === 'crash') {
                                if (st === null) continue;
                                // a process that wrote these and died before it synced them; a new one starts
                                const log = join(dir, 'log.jsonl');
                                // that process read the log first (a torn line it found cut)
                                if ((op.what === 'whole' || op.what === 'torn') && R.existsSync(log)) {
                                    const text = R.readFileSync(log, 'utf8');
                                    R.truncateSync(log, Buffer.byteLength(text.slice(0, text.lastIndexOf('\n') + 1)));
                                }
                                if (op.what === 'whole' && R.existsSync(log)) R.appendFileSync(log, `${specLine(entryOf(st.end + 1, body))}\n`);
                                if (op.what === 'torn' && R.existsSync(log)) R.appendFileSync(log, specLine(entryOf(st.end + 1, body)).slice(0, 7));
                                if (op.what === 'ahead') R.writeFileSync(join(dir, 'snapshot.json'), snapOf(st.last + 2, 'ahead'));
                                const real = R.realpathSync(root);
                                W.dirtyNames.add(`${real}/${op.u}`);
                                W.dirtyDirs.add(real);
                                W.dirtyDirs.add(join(real, op.u));
                                for (const f of ['snapshot.json', 'log.jsonl']) {
                                    W.dirtyNames.add(`${join(real, op.u)}/${f}`);
                                    const id = R.statSync(join(dir, f), { bigint: true, throwIfNoEntry: false });
                                    if (id) W.dirtyFiles.add(`${id.dev}:${id.ino}`);
                                }
                                crashed = true;
                                s = make();
                                trail.push(`${op.u}: written by a process that died before it synced (${op.what}); a new storage`);
                                continue;
                            }
                            let n = -1;
                            let fired = '';
                            W.hook = (x) => {
                                if (!op.fault || x.call !== 'fsync') return null;
                                if (x.when === 'at') n++;
                                if (n !== op.fault.k || x.when !== op.fault.when) return null;
                                fired = `${op.fault.code} ${x.when} the fsync of ${x.path.slice(top.length)}${x.dir ? ' (a directory)' : ''}`;
                                if (x.dir) tally.dirFaults++;
                                return op.fault.code;
                            };
                            const storage = s;
                            const last = st?.last ?? 0;
                            W.on = true;
                            const o = await outcomeOf(() =>
                                op.t === 'create'
                                    ? storage.create(op.u, JSON.parse(snapOf(0)))
                                    : op.t === 'append'
                                      ? storage.append(op.u, entryOf(last + 1, body))
                                      : op.t === 'save'
                                        ? storage.saveSnapshot(op.u, JSON.parse(snapOf(Math.max(st?.snap ?? 0, last - op.back), 'new')))
                                        : storage.load(op.u),
                            );
                            W.on = false;
                            W.hook = null;
                            const resolved = 'value' in o && o.value !== 'null';
                            trail.push(`${op.t} ${op.u}${op.t === 'append' ? ` ${last + 1}` : ''}${fired ? `, ${fired}` : ''}: ${resolved ? 'resolved' : show(o, 160)}`);
                            if (fired) faulted = true;
                            if (!resolved) continue;
                            tally.checked++;
                            if (faulted) tally.afterFault++;
                            if (crashed) tally.afterCrash++;
                            const missing = notDurable(root, op.u, op.t !== 'save');
                            holds(missing.length === 0, IDS, () => `${op.t} of ${op.u} resolved, and ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not durable (options ${show({ compactAboveBytes: h.compactAboveBytes, maxRemembered: h.maxRemembered })})\n  ${trail.join('\n  ')}`);
                        }
                    } finally {
                        W.on = false;
                        W.hook = null;
                    }
                }),
            ),
        );
        coverage(tally.afterFault > 100 && tally.afterCrash > 100 && tally.dirFaults > 30, 'generator', () => show(tally));
    });

    it('REQ-S62 / LIM-48: the storage, when made, syncs each directory above its root up to the top of its file system, in order and no other; EACCES or EPERM ends the walk, any other failure fails it', async () => {
        const IDS = 'REQ-S62 / LIM-48';
        const tally = { synced: 0, ended: 0, threw: 0, linked: 0 };
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(
                fc.record({
                    depth: fc.integer({ min: 1, max: 4 }),
                    existing: fc.nat(4),
                    link: fc.boolean(),
                    mountAt: fc.nat(6),
                    fsync: fc.oneof({ weight: 6, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
                    fault: fc.option(fc.record({ level: fc.nat(5), call: fc.constantFrom<'open' | 'fsync'>('open', 'fsync'), code: fc.constantFrom('EACCES', 'EPERM', 'EIO') }), { nil: null, freq: 2 }),
                }),
                async (c) =>
                    withDir('levels', async (top) => {
                        const R = W.real;
                        // the root as given: through a symbolic link (to a directory two levels down elsewhere) or not
                        let base = top;
                        let realBase = top;
                        if (c.link) {
                            realBase = join(top, 'r', 'q');
                            R.mkdirSync(realBase, { recursive: true });
                            base = join(top, 's');
                            R.symlinkSync(realBase, base);
                        }
                        const levels = Array.from({ length: c.depth }, (_, i) => `l${i + 1}`);
                        for (let i = 0; i < Math.min(c.existing, c.depth); i++) R.mkdirSync(join(realBase, ...levels.slice(0, i + 1)));
                        const given = join(base, ...levels, 'data');
                        const realRoot = join(realBase, ...levels, 'data');
                        // the directories above the real root, up to the test's directory
                        const above: string[] = [];
                        for (let a = dirname(realRoot); a !== top; a = dirname(a)) above.push(a);
                        // the top of the file system: the test's directory or one of those (it and every level above it another device)
                        const tops = [top, ...[...above].reverse()];
                        const mount = tops[c.mountAt % tops.length]!;
                        const expected = mount === top ? above : above.slice(0, above.indexOf(mount));
                        const target = c.fault && expected.length ? expected[c.fault.level % expected.length]! : null;
                        W.mount = mount;
                        W.trace = true;
                        W.synced = [];
                        W.hook = (x) => (target !== null && x.when === 'at' && x.call === c.fault!.call && x.path === target ? c.fault!.code : null);
                        W.on = true;
                        let made: unknown = null;
                        try {
                            made = new FileStorage(given, { fsync: c.fsync });
                        } catch (e) {
                            made = e;
                        } finally {
                            W.on = false;
                            W.hook = null;
                        }
                        const rel = (p: string): string => p.slice(top.length) || '/';
                        const where = (): string => `${show({ ...c, given: rel(given), real: rel(realRoot), top: rel(mount) })}${target ? `; the ${c.fault!.call} of ${rel(target)} failing with ${c.fault!.code}` : ''}`;
                        if (c.link) tally.linked++;
                        if (!c.fsync) {
                            holds(made instanceof FileStorage && W.synced.length === 0, IDS, () => `${where()}: with fsync false, synced ${show(W.synced.map(rel))}, made: ${show(made instanceof FileStorage)}`);
                            return;
                        }
                        if (target !== null && c.fault!.code === 'EIO') {
                            tally.threw++;
                            holds(!(made instanceof FileStorage), IDS, () => `${where()}: the constructor did not fail (synced ${show(W.synced.map(rel))})`);
                            return;
                        }
                        const want = target === null ? expected : expected.slice(0, expected.indexOf(target));
                        if (target !== null) tally.ended++;
                        else tally.synced++;
                        holds(made instanceof FileStorage, IDS, () => `${where()}: the constructor failed: ${show(made instanceof Error ? made.message : made, 300)}`);
                        holds(show(W.synced.map(rel)) === show(want.map(rel)), IDS, () => `${where()}: synced ${show(W.synced.map(rel))}; the spec: ${show(want.map(rel))}`);
                    }),
            ),
        );
        coverage(tally.synced > 50 && tally.ended > 20 && tally.threw > 10 && tally.linked > 50, 'generator', () => show(tally));
    });
});
