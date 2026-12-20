/**
 * Family operator-notice (R5SA-7, R6SA-4, R12SA-2, R13SA-3, R13SB-5, R13S-QA2, R14SA-5, R15SA-1, R16SA-1, R16S-QA1,
 * R17S-QA2, R18S-QA1): what the operator is told through `onNotice`, and when.
 *
 * - REQ-S139, REQ-S119, REQ-S140, REQ-S113: each cause once from one load (or create) of the document by the caller to
 *   the next, whatever the storage forgets and reads again meanwhile; a cause is something at a temporary name that cannot
 *   be taken away (a directory; a file whose removal fails for a lasting reason; one put there again after it was taken
 *   away), a temporary snapshot that cannot be made with nothing in the way for a lasting reason (EACCES, EPERM, EROFS,
 *   ENOSPC, EDQUOT, at its open, write, fsync or close, by code), a shortening that failed (by code); a failure for a
 *   passing reason, or with nothing at the name, is not told; a cause of a temporary snapshot is forgotten once one is
 *   made, no other; at most 16 causes.
 * - REQ-S27 step 3, REQ-S37, REQ-S174: a log missing, or ending before its snapshot, is told after it is mended (a new
 *   log made, the log set aside as it was found, a torn line and all); a notice that throws undoes it, and the next load
 *   tells again.
 * - REQ-S55: `onNotice` that is not a function is refused when the storage is made.
 * - §6, REQ-S137: an `onNotice` that calls the storage for the document during the load that tells it fails that load
 *   with a message that says so.
 *
 * Generated: sequences of up to 12 saves, loads and forgettings on one document under faults (eight codes) at the steps
 * of its temporary snapshot, at the removal of what is at its name (a file planted there, or nothing), a file put there
 * between the removal and the exclusive open, a directory planted there, the shortening's copy failing, the document
 * directory replaced by a file while the name is looked at.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { join } from 'node:path';
import { FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { entryOf, specLine } from './storage-shapes';
import type { World } from './fsworld';
import { resetWorld, W } from './fsworld';
import { outcomeOf } from './spec-storage';
import { snapOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270105);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
const LASTING = ['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'];
const CODES = [...LASTING, 'EIO', 'EBUSY', 'EMFILE'];

type Op =
    | { t: 'tempFault'; step: 'open' | 'write' | 'fsync' | 'close' | 'rename'; code: string }
    | { t: 'saveOk' }
    | { t: 'shortenFault'; code: string }
    | { t: 'dirAtTemp' }
    | { t: 'clearTemp' }
    | { t: 'unlinkFault'; plant: boolean; code: string }
    | { t: 'afterAll' }
    | { t: 'load' }
    | { t: 'forget' }
    | { t: 'dirSwapped' };

const code = fc.constantFrom(...CODES);
const ops: fc.Arbitrary<Op> = fc.oneof(
    { weight: 6, arbitrary: fc.record({ t: fc.constant('tempFault' as const), step: fc.constantFrom<'open' | 'write' | 'fsync' | 'close' | 'rename'>('open', 'write', 'fsync', 'close', 'rename'), code }) },
    { weight: 3, arbitrary: fc.constant<Op>({ t: 'saveOk' }) },
    { weight: 3, arbitrary: fc.record({ t: fc.constant('shortenFault' as const), code }) },
    { weight: 1, arbitrary: fc.constant<Op>({ t: 'dirAtTemp' }) },
    { weight: 1, arbitrary: fc.constant<Op>({ t: 'clearTemp' }) },
    { weight: 2, arbitrary: fc.record({ t: fc.constant('unlinkFault' as const), plant: fc.boolean(), code }) },
    { weight: 1, arbitrary: fc.constant<Op>({ t: 'afterAll' }) },
    { weight: 2, arbitrary: fc.constant<Op>({ t: 'load' }) },
    { weight: 2, arbitrary: fc.constant<Op>({ t: 'forget' }) },
    { weight: 1, arbitrary: fc.constant<Op>({ t: 'dirSwapped' }) },
);

describe('operator-notice: each cause told once per load, only lasting ones as lasting, mended files told after they are mended', () => {
    it('REQ-S139 / REQ-S119 / REQ-S140 / REQ-S113: what each save, load and forgetting tells the operator, and how it ends', async () => {
        const IDS = 'REQ-S139 / REQ-S119 / REQ-S140 / REQ-S113';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(fc.array(ops, { minLength: 1, maxLength: 12 }), async (list) =>
                withDir('notice', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const dir = join(root, 'doc');
                    const tmp = join(dir, 'snapshot.json.tmp');
                    const notices: string[] = [];
                    W.on = true;
                    const s = new FileStorage(root, { fsync: true, compactAboveBytes: 0, keepTail: 1, maxRemembered: 1, onNotice: (_u, m) => void notices.push(m) });
                    W.on = false;
                    // the model: the causes told since the caller's last load, what is at the temporary name, the last revision
                    const told = new Set<string>();
                    let dirAt = false;
                    let fileAt = false;
                    let last = 0;
                    let others = 0;
                    let remembered = true;
                    const trail: string[] = [];
                    const call = async (f: () => Promise<unknown>, hook: World['hook'] = null) => {
                        notices.length = 0;
                        W.on = true;
                        W.hook = hook;
                        try {
                            return await outcomeOf(f);
                        } finally {
                            W.on = false;
                            W.hook = null;
                        }
                    };
                    const once = (cause: string, head: string, want: string[]): void => {
                        if (told.has(cause) || told.size >= 16) return;
                        told.add(cause);
                        want.push(head);
                    };
                    const dirObstacle = `a directory is at ${tmp}, the name of a temporary file: it is not taken away, and nothing is changed (REQ-S119, LIM-101)`;
                    try {
                        W.on = true;
                        await s.create('doc', JSON.parse(snapOf(0)));
                        for (; last < 2; ) await s.append('doc', entryOf(++last, body));
                        W.on = false;
                        for (const op of list) {
                            const want: string[] = [];
                            let end: string;
                            let o: Awaited<ReturnType<typeof call>>;
                            const save = (rev: number, hook: World['hook'] = null) => call(() => s.saveSnapshot('doc', JSON.parse(snapOf(rev, 'n'))), hook);
                            // a forgotten document is read first by a write (REQ-S39): a file at the temporary name goes then (REQ-S27 step 7)
                            const reread = !remembered && op.t !== 'load' && op.t !== 'forget' && op.t !== 'clearTemp' && op.t !== 'dirAtTemp';
                            if (reread) fileAt = false;
                            if (op.t === 'load') {
                                o = await call(() => s.load('doc'));
                                told.clear();
                                // what a load finds at a temporary name and cannot take away (REQ-S27 step 7)
                                if (dirAt) once(dirObstacle, `${dirObstacle} (found when the document was loaded`, want);
                                fileAt = false;
                                end = 'resolved';
                            } else if (op.t === 'forget') {
                                // another document made, this one forgotten (maxRemembered 1): the next write reads it again, its causes kept (R13SB-5)
                                o = await call(() => s.create(`other${others++}`, JSON.parse(snapOf(0))));
                                end = 'resolved';
                                remembered = false;
                            } else if (op.t === 'clearTemp') {
                                if (dirAt) R.rmdirSync(tmp);
                                if (fileAt) R.unlinkSync(tmp);
                                dirAt = fileAt = false;
                                trail.push('the temporary name cleared');
                                continue;
                            } else if (op.t === 'dirAtTemp') {
                                if (fileAt) R.unlinkSync(tmp);
                                fileAt = false;
                                if (!dirAt) R.mkdirSync(tmp);
                                dirAt = true;
                                trail.push('a directory planted at the temporary name');
                                continue;
                            } else if (dirAt) {
                                // every snapshot fails on the directory at the name, told once; a forgotten document's read (the first write's) tells it first
                                const found = `${dirObstacle} (found when the document was loaded`;
                                let first = reread;
                                if (op.t === 'shortenFault') {
                                    const a = await call(() => s.append('doc', entryOf(last + 1, body)));
                                    if ('value' in a) last++;
                                    const told0: string[] = [];
                                    if (first) once(dirObstacle, found, told0);
                                    first = false;
                                    holds(notices.length === told0.length && told0.every((h, i) => notices[i]!.startsWith(h)), IDS, () => `the append before a save, a directory at the temporary name${reread ? ', the document forgotten' : ''}: told ${show(notices)}; the spec: ${show(told0)}\n  ${trail.join('\n  ')}`);
                                }
                                o = await save(last);
                                once(dirObstacle, first ? found : dirObstacle, want);
                                end = dirObstacle;
                            } else if (op.t === 'tempFault') {
                                const target = op.step === 'rename' ? join(dir, 'snapshot.json') : tmp;
                                const call0 = op.step === 'rename' ? 'rename' : op.step;
                                const when = op.step === 'close' ? 'after' : 'at';
                                let done = false;
                                o = await save(last, (x) => (!done && x.call === call0 && x.path === target && x.when === when ? ((done = true), op.code) : null));
                                end = `${op.code}: injected`;
                                // a temporary snapshot not made whole for a lasting reason, by code (REQ-S139, LIM-101); the rename is no step of making it
                                if (op.step !== 'rename' && LASTING.includes(op.code)) once(`no temporary file: ${op.code}`, `the temporary file ${tmp} could not be made (${op.code}: injected`, want);
                                fileAt = false;
                            } else if (op.t === 'saveOk') {
                                o = await save(last);
                                end = 'resolved';
                                for (const c of [...told]) if (c.startsWith('no temporary file: ')) told.delete(c);
                                fileAt = false;
                            } else if (op.t === 'shortenFault') {
                                const a = await call(() => s.append('doc', entryOf(last + 1, body)));
                                holds('value' in a, 'generator', () => `the append before the shortening: ${show(a)}`);
                                last++;
                                let done = false;
                                o = await save(last, (x) => (!done && x.call === 'open' && x.path === join(dir, 'log.jsonl.tmp') && x.when === 'at' ? ((done = true), op.code) : null));
                                end = 'resolved';
                                for (const c of [...told]) if (c.startsWith('no temporary file: ')) told.delete(c);
                                once(`not shortened: ${op.code}`, `the log of doc could not be shortened after the snapshot at revision ${last} was stored`, want);
                                fileAt = false;
                            } else if (op.t === 'unlinkFault') {
                                if (op.plant && !fileAt) R.writeFileSync(tmp, 'left');
                                const there = !reread && (op.plant || fileAt);
                                let done = false;
                                let armed = false;
                                o = await save(last, (x) => {
                                    // the removal of the snapshot's own temporary file (not the one a read of a forgotten document makes)
                                    if (x.call === 'open' && x.path === join(dir, 'log.jsonl') && x.when === 'at' && ((x.flags ?? 0) & 3) === 0) armed = true;
                                    return armed && !done && x.call === 'unlink' && x.path === tmp && x.when === 'at' ? ((done = true), op.code) : null;
                                });
                                if (!there) {
                                    // nothing at the name: the failure is not about it, and the name is free (R16SA-1)
                                    end = 'resolved';
                                    for (const c of [...told]) if (c.startsWith('no temporary file: ')) told.delete(c);
                                } else if (LASTING.includes(op.code)) {
                                    const m = `a file is at ${tmp}, the name of a temporary file, and cannot be taken away (${op.code}: injected at unlink '${tmp}'): nothing is changed, and so it is until the operator takes it away (REQ-S119, LIM-101)`;
                                    end = m;
                                    once(m, m, want);
                                    fileAt = true;
                                } else {
                                    end = `${op.code}: injected at unlink`;
                                    fileAt = true;
                                }
                            } else if (op.t === 'afterAll') {
                                let done = false;
                                o = await save(last, (x) => {
                                    if (!done && x.call === 'open' && x.path === tmp && x.when === 'at') {
                                        done = true;
                                        R.writeFileSync(tmp, 'put back');
                                    }
                                    return null;
                                });
                                const m = `a file is at ${tmp} after all (the storage root replaced while it was looked for, and put back?); nothing is changed (REQ-S97, REQ-S113, LIM-27)`;
                                end = m;
                                once(m, m, want);
                                fileAt = true;
                            } else {
                                // the document directory replaced by a file when the name is looked at after a removal that failed
                                // (REQ-S50: "no such directory" is nothing there): nothing is told
                                let done = false;
                                let armed = false;
                                o = await save(last, (x) => {
                                    if (x.call === 'open' && x.path === join(dir, 'log.jsonl') && x.when === 'at' && ((x.flags ?? 0) & 3) === 0) armed = true;
                                    if (armed && !done && x.call === 'unlink' && x.path === tmp && x.when === 'at') {
                                        done = true;
                                        R.renameSync(dir, `${dir}.away`);
                                        R.writeFileSync(dir, 'not a directory');
                                        return 'EACCES';
                                    }
                                    return null;
                                });
                                if (done) {
                                    R.unlinkSync(dir);
                                    R.renameSync(`${dir}.away`, dir);
                                }
                                end = 'ENOTDIR';
                                // the removal was refused and the directory put back as it was: what was at the name is there still
                            }
                            if (op.t !== 'forget') remembered = true;
                            const got = 'value' in o ? 'resolved' : String(o.head);
                            trail.push(`${show(op)} -> ${got.slice(0, 140)}; told ${show(notices.map((m) => m.slice(0, 100)))}`);
                            const story = (): string => trail.join('\n  ');
                            tally.set(`${op.t} ${want.length}`, (tally.get(`${op.t} ${want.length}`) ?? 0) + 1);
                            holds(got.startsWith(end), IDS, () => `${show(op)} ended "${got.slice(0, 300)}"; the spec: "${end.slice(0, 300)}"\n  ${story()}`);
                            holds(notices.length === want.length && want.every((h, i) => notices[i]!.startsWith(h)), IDS, () => `${show(op)} told ${show(notices)}; the spec: ${show(want)}\n  ${story()}`);
                        }
                    } finally {
                        W.on = false;
                        W.hook = null;
                        s.close();
                    }
                }),
            ),
        );
        coverage(['tempFault 1', 'tempFault 0', 'shortenFault 1', 'shortenFault 0', 'unlinkFault 1', 'afterAll 1', 'load 1', 'forget 0'].every((k) => (tally.get(k) ?? 0) > 0), 'generator', () => show([...tally]));
    });

    it('REQ-S139: at most 16 causes are told of a document between two loads', async () => {
        const MORE = ['EIO', 'ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EDQUOT', 'EMFILE', 'ENFILE', 'EBUSY', 'EAGAIN', 'ENOMEM', 'EINTR', 'ETIMEDOUT', 'ESTALE', 'EFBIG', 'ENOLCK', 'EXDEV', 'ENXIO', 'ELOOP', 'ENOTSUP'];
        await checkAsync(
            SEED + 1,
            10,
            fc.asyncProperty(fc.shuffledSubarray(MORE, { minLength: 17, maxLength: 20 }), async (codes) =>
                withDir('causes', async (top) => {
                    const root = join(top, 'data');
                    const dir = join(root, 'doc');
                    const notices: string[] = [];
                    const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void notices.push(m) });
                    try {
                        await s.create('doc', JSON.parse(snapOf(0)));
                        let last = 0;
                        for (const c of codes) {
                            await s.append('doc', entryOf(++last, body));
                            let done = false;
                            W.on = true;
                            W.hook = (x) => (!done && x.call === 'open' && x.path === join(dir, 'log.jsonl.tmp') && x.when === 'at' ? ((done = true), c) : null);
                            await outcomeOf(() => s.saveSnapshot('doc', JSON.parse(snapOf(last, 'n'))));
                            W.on = false;
                            W.hook = null;
                        }
                        holds(notices.length === 16, 'REQ-S139', () => `${codes.length} different causes told ${notices.length} times: ${show(notices.map((m) => m.slice(0, 80)))}`);
                    } finally {
                        W.on = false;
                        W.hook = null;
                        s.close();
                    }
                }),
            ),
        );
    });

    it('REQ-S27 / REQ-S37 / REQ-S174: a missing log, or one that ends before its snapshot, is told after it is mended; a notice that throws undoes it and the next load tells again', async () => {
        const IDS = 'REQ-S27 / REQ-S37 / REQ-S174';
        await checkAsync(
            SEED + 2,
            150,
            fc.asyncProperty(fc.constantFrom<'missing' | 'aside'>('missing', 'aside'), fc.integer({ min: 1, max: 4 }), fc.nat(15), fc.nat(2), async (kind, n, torn, throws) =>
                withDir('mend', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const dir = join(root, 'doc');
                    const log = join(dir, 'log.jsonl');
                    R.mkdirSync(dir, { recursive: true });
                    const lines = Array.from({ length: n }, (_, i) => `${specLine(entryOf(i + 1, body))}\n`).join('') + specLine(entryOf(n + 1, body)).slice(0, torn);
                    R.writeFileSync(join(dir, 'snapshot.json'), snapOf(kind === 'aside' ? n + 2 : 0));
                    if (kind === 'aside') R.writeFileSync(log, lines);
                    const aside = join(dir, `log.jsonl.before-${n + 2}`);
                    const before = () => ({ snap: R.readFileSync(join(dir, 'snapshot.json'), 'utf8'), log: R.existsSync(log) ? R.readFileSync(log, 'utf8') : null, aside: R.existsSync(aside) ? R.readFileSync(aside, 'utf8') : null, names: R.readdirSync(dir).sort() });
                    const was = before();
                    for (let k = 0; k <= throws; k++) {
                        const notices: string[] = [];
                        const left = throws - k;
                        // the state when the notice is told: what it says is done already
                        let seen: ReturnType<typeof before> | null = null;
                        const s = new FileStorage(root, {
                            fsync: false,
                            onNotice: (_u, m) => {
                                notices.push(m);
                                seen = before();
                                if (left > 0) throw new Error('the notice threw');
                            },
                        });
                        const o = await outcomeOf(() => s.load('doc'));
                        s.close();
                        const told = notices.filter((m) => (kind === 'missing' ? /^no log next to the snapshot/ : /does not reach the snapshot/).test(m));
                        holds(told.length === 1, IDS, () => `load ${k} (${kind}, the notice throwing: ${left > 0}): told ${show(notices)}`);
                        const at = seen as ReturnType<typeof before> | null;
                        if (kind === 'missing') holds(at !== null && at.log === '', IDS, () => `load ${k}: when the missing log was told, the log was ${show(at?.log)}`);
                        else holds(at !== null && at.log === '' && at.aside === lines, IDS, () => `load ${k}: when the set-aside was told, the log was ${show(at?.log)} and the log set aside ${show(at?.aside)}; the log as found: ${show(lines)}`);
                        if (left > 0) {
                            holds('head' in o && o.head === 'the notice threw', IDS, () => `load ${k}: the notice threw, the load ${show(o)}`);
                            const now = before();
                            holds(JSON.stringify(now) === JSON.stringify(was), IDS, () => `load ${k}: the notice threw, and the files are not as before: ${show(now)}; before: ${show(was)}`);
                        } else holds('value' in o, IDS, () => `load ${k}: ${show(o)}`);
                    }
                }),
            ),
        );
    });

    it('REQ-S55: onNotice that is not a function is refused when the storage is made', async () => {
        await checkAsync(
            SEED + 3,
            40,
            fc.asyncProperty(fc.constantFrom<unknown>(1, 'log', true, {}, [], null, Symbol('n'), 0n, { call: () => 1 }), async (bad) =>
                withDir('opt', (top) => {
                    let threw: unknown = null;
                    try {
                        new FileStorage(join(top, 'data'), { onNotice: bad as never });
                    } catch (e) {
                        threw = e;
                    }
                    holds(threw instanceof TypeError && /onNotice must be a function/.test((threw as Error).message), 'REQ-S55', () => `onNotice ${String(typeof bad)}: ${threw === null ? 'taken' : String(threw)}`);
                }),
            ),
        );
    });

    it('§6 / REQ-S137: an onNotice that calls the storage for the document during the load that tells it fails that load with a message that says so', async () => {
        await checkAsync(
            SEED + 4,
            30,
            fc.asyncProperty(fc.constantFrom<'load' | 'append'>('load', 'append'), async (inner) =>
                withDir('reenter', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    R.mkdirSync(join(root, 'doc'), { recursive: true });
                    R.writeFileSync(join(root, 'doc', 'snapshot.json'), snapOf(0));
                    let s: FileStorage | null = null;
                    let innerDone: unknown = null;
                    s = new FileStorage(root, {
                        fsync: false,
                        onNotice: () => {
                            if (innerDone === null) innerDone = inner === 'load' ? s!.load('doc') : s!.append('doc', entryOf(1, body));
                        },
                    });
                    const o = await outcomeOf(() => s!.load('doc'));
                    await outcomeOf(() => innerDone as Promise<unknown>);
                    s.close();
                    holds('head' in o && o.head.startsWith('the log of doc was read or written by another call of this storage while this load told the operator'), '§6 / REQ-S137', () => `the outer load, its onNotice calling ${inner}: ${show(o, 400)}`);
                }),
            ),
        );
    });
});
