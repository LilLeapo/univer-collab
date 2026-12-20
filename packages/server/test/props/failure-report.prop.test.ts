/**
 * Family failure-report (R12SA-3, R13SA-4, R13S-QB1, R14SA-1, R14S-QA1, R16SB-1, R16SA-3, R16SA-5, R16SA-2, R17SA-1,
 * R17SB-1, R18SA-1): how a call of `FileStorage` reports a failure, and what it leaves.
 *
 * - REQ-S174, REQ-S39: a call ends with its first failure; a clean-up step after it (the close of a descriptor, the look
 *   at a name after an open that failed) that fails too changes nothing about how the call ends; no descriptor is left
 *   open, none is closed twice; every notice is true of the disk when it is told.
 * - REQ-S174, REQ-S27 step 3, REQ-S37, REQ-S184: a load that makes a new log or sets a log aside, with one fault at any
 *   point (and the look after it failing, a notice that throws, a hard link put at the name meanwhile): no notice is
 *   lost over it and two later loads, none is false, what it says of where the log is is true, a rename that reported
 *   an error and was made is told as such; one not made with nothing at the name fails the load with the log where it
 *   was; one whose look fails says it cannot be told; a second name of the log at the name is passed over; a notice
 *   that throws undoes what was done, and the next load tells again.
 * - REQ-S140, REQ-S149, REQ-S139: a snapshot stored is told as stored: a fault in the shortening after it, or at the
 *   close of the log after it, does not fail the call, is told to the operator when the log is not shortened, and the
 *   record describes the disk (the next append is taken, a new storage loads what was acknowledged), also when the
 *   rename of the copy fails and the look after it too; what is told of the shortening is true of the log.
 * - REQ-S52, REQ-S57: a log changed behind the storage that the shortening finds (a line that is no entry, the root
 *   replaced right after the rename) is a refusal of the document, with its mark, whatever the close of the copy does;
 *   so is one that an append or a save finds when it opens the log, whatever the close of the log does.
 *
 * Generated: documents with their log missing, ending before the snapshot, torn, or as written; 1 to 4 entries; the
 * storage remembering the document or not; calls load, append, saveSnapshot (with and without a shortening), create;
 * things at the temporary names and at the names a log is set aside to; the fault at any point of the call, with eight
 * system codes, before the system call or after it.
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
import { ended, faults, freshLoad, MISSING, MOVED, runOnce, setups, snapOf, treeOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270104);

afterEach(() => resetWorld());

type Mode = 'fault' | 'fault+look' | 'notice-throws' | 'fault+notice-throws' | 'link-at-rename' | 'rename' | 'rename+look' | 'after-new-log';

const failed = (o: object): boolean => !('value' in o && (o as { value?: unknown }).value !== undefined);
const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };

describe('failure-report: a call ends with its first failure, tells only what is true, and a stored snapshot is told as stored', () => {
    it('REQ-S174 / REQ-S39: a failing clean-up step changes nothing about how a failed call ends; no descriptor left open or closed twice; no notice false', async () => {
        const IDS = 'REQ-S174 / REQ-S39';
        const tally = { failed: 0, compared: 0, looks: 0 };
        await checkAsync(
            SEED,
            500,
            fc.asyncProperty(setups({ plants: ['tmp-file-snap', 'tmp-file-log', 'tmp-dir-log', 'aside-dir'] }), faults(), async (s, f) =>
                withDir('fail', async (top) => {
                    const free = await runOnce(join(top, 'a'), s, null);
                    const k = f.k % free.points.length;
                    const one = await runOnce(join(top, 'b'), s, { ...f, k });
                    const where = (): string => `${show(s)}; the fault ${f.code} at ${one.fired}`;
                    holds(one.open.length === 0 && one.twice.length === 0, IDS, () => `${where()}: descriptors left open ${show(one.open)}, closed twice ${show(one.twice)}`);
                    holds(one.lies.length === 0, IDS, () => `${where()}: notices not true of the disk ${show(one.lies)}`);
                    // the fault made the call fail (without it, it is taken): what follows the fault is the handling of a failure
                    if (failed(free.outcome) || !failed(one.outcome)) return;
                    tally.failed++;
                    const two = await runOnce(join(top, 'c'), s, { ...f, k, closes: true });
                    tally.compared++;
                    holds(ended(two) === ended(one), IDS, () => `${where()}: the call ended "${ended(one)}"; with every close after the fault failing too it ended "${ended(two)}"`);
                    holds(two.open.length === 0 && two.twice.length === 0, IDS, () => `${where()} and every close after it failing: descriptors left open ${show(two.open)}, closed twice ${show(two.twice)}`);
                    // the look at the name after an open that failed (REQ-S174 point 1)
                    if (one.fired?.startsWith('at open ')) {
                        const three = await runOnce(join(top, 'd'), s, { ...f, k, look: true });
                        if (three.points[k + 1] === `at lstat ${one.fired.slice('at open '.length)}`) {
                            tally.looks++;
                            holds(ended(three) === ended(one), IDS, () => `${where()}: the call ended "${ended(one)}"; with the look at the name after the open failing too it ended "${ended(three)}"`);
                        }
                    }
                }),
            ),
        );
        coverage(tally.compared > 100 && tally.looks > 5, 'generator', () => `too few failed calls compared: ${show(tally)}`);
    });

    it('REQ-S174 / REQ-S27 / REQ-S37 / REQ-S184: a load that makes a new log or sets one aside, under one fault: no notice lost or false, and where the log is said to be is true', async () => {
        const IDS = 'REQ-S174 / REQ-S27 / REQ-S37 / REQ-S184';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED + 1,
            500,
            fc.asyncProperty(
                // the load under test is the one that finds the document so (no load before it)
                setups({ kinds: ['missing', 'aside'], calls: ['load'], plants: ['aside-dir', 'aside-hardlink', 'aside-dirs-all'] }).map((s) => ({ ...s, remembered: false })),
                faults({ codes: ['EIO', 'EACCES', 'EPERM', 'ENOSPC'] }),
                fc.constantFrom<Mode>('fault', 'fault', 'fault+look', 'notice-throws', 'fault+notice-throws', 'link-at-rename', 'rename', 'rename+look', 'after-new-log'),
                async (s, f, mode) =>
                    withDir('notice', async (top) => {
                        const free = await runOnce(join(top, 'a'), s, null);
                        let k = f.k % free.points.length;
                        // a hard link put at the name the log is renamed to, and the rename failing: at a set-aside rename
                        if (mode === 'link-at-rename') {
                            const at = free.points.findIndex((p) => /^at rename .*before-/.test(p));
                            if (at >= 0) k = at;
                        }
                        // the set-aside rename itself failing, not made (at) or made (after), and the look after it failing too or not
                        if (mode === 'rename' || mode === 'rename+look') {
                            const when = f.k % 2 === 0 ? 'at' : 'after';
                            const at = free.points.findIndex((p) => p.startsWith(`${when} rename `) && /before-\d+(\.\d+)?$/.test(p));
                            if (at >= 0) k = at;
                        }
                        // the steps right after the new log is made (R17SA-1: none between it and the notice that can fail)
                        if (mode === 'after-new-log') {
                            const made = free.points.findLastIndex((p) => /^after open .*\/doc\/log\.jsonl$/.test(p));
                            if (made >= 0) k = Math.min(free.points.length - 1, made + 1 + (f.k % 3));
                        }
                        const linking = mode === 'link-at-rename' && /^at rename .*before-/.test(free.points[k]!);
                        const atRename = /^(at|after) rename .*before-\d+(\.\d+)?$/.test(free.points[k]!) && (mode === 'rename' || mode === 'rename+look');
                        const fault = mode === 'notice-throws' ? null : { ...f, k, linkAtRename: linking, look: mode === 'fault+look' || mode === 'rename+look' };
                        const noticeThrows = mode === 'notice-throws' || mode === 'fault+notice-throws';
                        const sub = join(top, 'b');
                        const one = await runOnce(sub, s, fault, { noticeThrows });
                        const log = join(one.dir, 'log.jsonl');
                        const logNow = W.real.existsSync(log) ? W.real.readFileSync(log, 'utf8') : null;
                        const where = (): string => `${show(s)}; ${fault ? `the fault ${fault.code} at ${one.fired}${fault.look ? ' and the next look' : ''}${linking ? ' (a second name of the log made at the target first)' : ''}` : 'no fault'}${noticeThrows ? ', the notice throwing' : ''}: the load ${ended(one)}`;
                        const kind = s.kind === 'missing' ? MISSING : MOVED;
                        const head = 'head' in one.outcome ? String(one.outcome.head) : '';
                        // what the load says of where the log is (REQ-S37, REQ-S184)
                        if (/: it is where it was/.test(head)) holds(logNow === one.old, IDS, () => `${where()}; the log is at its name with ${show(logNow, 200)}, not as it was`);
                        const toldMoved = one.notices.find((m) => MOVED.test(m));
                        if (toldMoved && one.fired !== null && /^after rename .*before-/.test(one.fired)) holds(toldMoved.includes('although the rename reported an error'), IDS, () => `${where()}; the rename reported an error and was made, the notice does not say so: ${toldMoved}`);
                        const target = one.fired?.slice(one.fired.indexOf(' rename ') + ' rename '.length);
                        const asideNow = target !== undefined && W.real.existsSync(join(sub, target)) ? W.real.readFileSync(join(sub, target), 'utf8') : null;
                        // REQ-S37: a set-aside rename that failed, with nothing at the name: the load fails, the log is where it was, nothing is told
                        if (atRename && mode === 'rename' && one.fired!.startsWith('at ')) {
                            tally.set('rename at', (tally.get('rename at') ?? 0) + 1);
                            holds(failed(one.outcome) && /could not be moved to .*: it is where it was/.test(head) && logNow === one.old && !one.notices.some((m) => MOVED.test(m)), IDS, () => `${where()}; the rename to an empty name failed and was not made: the spec says the load fails, the log where it was and nothing told; the log is ${show(logNow, 120)}, told ${show(one.notices)}`);
                        }
                        // REQ-S184: a set-aside rename that failed, and the look that tells whether it was made failing too: the load fails and says so, naming both names, one of which holds the log
                        if (atRename && mode === 'rename+look') {
                            tally.set('rename+look', (tally.get('rename+look') ?? 0) + 1);
                            holds(failed(one.outcome) && /whether it was made cannot be told/.test(head) && (logNow === one.old || asideNow === one.old), IDS, () => `${where()}; the rename reported an error and the look after it failed: the spec says the load fails, saying it cannot be told; the log at its name ${show(logNow, 120)}, at the target ${show(asideNow, 120)}`);
                        }
                        // REQ-S37 (R17SA-2): a second name of the log at the target, and the rename failing, is passed over: the log goes to the next name
                        if (linking) {
                            tally.set('linked', (tally.get('linked') ?? 0) + 1);
                            const movedTo = one.notices.map((m) => MOVED.exec(m)?.[1]).find((m) => m !== undefined);
                            holds(!failed(one.outcome) && movedTo !== undefined && movedTo !== join(sub, target!), IDS, () => `${where()}; a second name of the log at ${target} is passed over and the log set aside at the next name; told ${show(one.notices)}`);
                        }
                        const later = [await freshLoad(one), await freshLoad(one)];
                        // REQ-S27 step 3, REQ-S37 (R16SA-2): a notice that throws undoes what was done, and the next load tells again
                        if (mode === 'notice-throws' && head === 'the notice threw') {
                            tally.set('undone', (tally.get('undone') ?? 0) + 1);
                            holds(logNow === one.old && later[0]!.notices.some((m) => kind.test(m)), IDS, () => `${where()}; the notice threw: the log at its name is ${show(logNow, 120)} (before: ${show(one.old, 120)}), and the next load told ${show(later[0]!.notices)}`);
                        }
                        const lies = [...one.lies, ...later.flatMap((l) => l.lies)];
                        holds(lies.length === 0, IDS, () => `${where()}; notices not true of the disk: ${show(lies)}`);
                        if (s.plants.includes('aside-dirs-all') && s.kind === 'aside') return;
                        // a single event loses no notice (REQ-S174 point 3); two in a row may (LIM-151), and so may a new log's
                        // exclusive creation made and reported failed (LIM-171 (4))
                        if (mode === 'fault+look' || mode === 'fault+notice-throws' || mode === 'rename+look') return;
                        if (one.fired !== null && /^after open .*\/log\.jsonl$/.test(one.fired)) return;
                        const told = [...one.notices, ...later.flatMap((l) => l.notices)].filter((m) => kind.test(m));
                        tally.set(`${s.kind} ${failed(one.outcome) ? 'failed' : 'resolved'} ${told.length}`, (tally.get(`${s.kind} ${failed(one.outcome) ? 'failed' : 'resolved'} ${told.length}`) ?? 0) + 1);
                        holds(told.length >= 1, IDS, () => `${where()}; over it and two later loads (${later.map((l) => ended({ outcome: l.outcome, top: sub })).join(', ')}) the operator was never told ${kind.source}`);
                        holds(!failed(later[1]!.outcome), IDS, () => `${where()}; the second later load ${ended({ outcome: later[1]!.outcome, top: sub })}`);
                    }),
            ),
        );
        coverage([...tally.keys()].some((k) => k.startsWith('missing failed')) && [...tally.keys()].some((k) => k.startsWith('aside failed')) && ['rename at', 'rename+look', 'linked', 'undone'].every((k) => (tally.get(k) ?? 0) >= 5), 'generator', () => show([...tally]));
    });

    it('REQ-S140 / REQ-S149 / REQ-S139: a fault in the shortening, or at the close after a snapshot is stored, does not fail the call, is told when the log is not shortened, and the record describes the disk', async () => {
        const IDS = 'REQ-S140 / REQ-S149 / REQ-S139';
        const tally = { inShortening: 0, notShortened: 0, renameLook: 0 };
        await checkAsync(
            SEED + 2,
            400,
            fc.asyncProperty(setups({ kinds: ['plain'], calls: ['save-compact'] }), faults({ codes: ['EIO', 'ENOSPC', 'EACCES', 'EBUSY'] }), fc.constantFrom<'any' | 'rename+look'>('any', 'any', 'rename+look'), async (s, f, mode) =>
                withDir('short', async (top) => {
                    const free = await runOnce(join(top, 'a'), s, null);
                    const shortLog = W.real.readFileSync(join(free.dir, 'log.jsonl'), 'utf8');
                    const placed = free.points.findIndex((p) => /^after rename .*\/snapshot\.json$/.test(p));
                    const start = free.points.findIndex((p, i) => i > placed && p.endsWith('log.jsonl.tmp'));
                    const lastClose = free.points.lastIndexOf(free.points.filter((p) => p.startsWith('at close ') && p.endsWith('/log.jsonl')).at(-1)!);
                    holds(start > 0 && lastClose > start, 'generator', () => `no shortening in the run without a fault: ${show(free.points)}`);
                    // the points of the shortening, and of the close of the log after the snapshot was stored
                    let k = start + (f.k % (free.points.length - start));
                    // the rename of the shortened copy failing, made (after) or not (at), and the look at the log's name after it failing too
                    const renaming = mode === 'rename+look' ? free.points.findIndex((p) => p === `${f.k % 2 === 0 ? 'at' : 'after'} rename /data/doc/log.jsonl`) : -1;
                    if (renaming >= 0) k = renaming;
                    const one = await runOnce(join(top, 'b'), s, { ...f, k, look: renaming >= 0 });
                    if (renaming >= 0) tally.renameLook++;
                    tally.inShortening++;
                    const where = (): string => `${show(s)}; the fault ${f.code} at ${one.fired}: the save ${ended(one)}`;
                    holds(!failed(one.outcome), IDS, () => `${where()}: the snapshot was stored before the fault, and the call does not say so`);
                    const logNow = W.real.readFileSync(join(one.dir, 'log.jsonl'), 'utf8');
                    const closeFault = k === lastClose || k === lastClose + 1;
                    // what the operator is told of the shortening is true of the log (REQ-S139, REQ-S174)
                    // the log not shortened: as the save found it, a torn tail cut by the load before it (REQ-S27)
                    const asFound = one.old === null ? null : one.old.slice(0, one.old.lastIndexOf('\n') + 1);
                    for (const m of one.notices) {
                        if (/could not be shortened after the snapshot/.test(m)) holds(logNow === asFound, IDS, () => `${where()}: told "${m}", and the log is ${show(logNow, 200)}, not ${show(asFound, 200)}`);
                        if (/ was shortened after the snapshot/.test(m)) holds(logNow === shortLog, IDS, () => `${where()}: told "${m}", and the log is not the shortened one: ${show(logNow, 200)}`);
                    }
                    if (logNow !== shortLog || closeFault) {
                        tally.notShortened++;
                        holds(one.notices.length >= 1, IDS, () => `${where()}: the log is ${logNow === shortLog ? 'shortened' : 'not shortened'}${closeFault ? ' and its close failed' : ''}, and the operator was not told`);
                    }
                    // the record describes the disk: the next append is taken, and a new storage loads what was acknowledged
                    const last = s.n;
                    W.on = true;
                    const next = await outcomeOf(() => one.storage.append('doc', entryOf(last + 1, body)));
                    W.on = false;
                    holds(!failed(next), IDS, () => `${where()}; the next append ${ended({ outcome: next, top })}`);
                    const fresh = new FileStorage(one.root, { fsync: false });
                    const loaded = await outcomeOf(() => fresh.load('doc'));
                    const v = 'value' in loaded ? (JSON.parse(loaded.value) as { snapshot: { rev: number; h: string }; entries: { rev: number }[] }) : null;
                    holds(v !== null && v.snapshot.h === 'hnew' && (v.entries.at(-1)?.rev ?? v.snapshot.rev) === last + 1, IDS, () => `${where()}; a new storage loads ${show(loaded, 300)}; acknowledged: the new snapshot at ${last} and entries up to ${last + 1}`);
                }),
            ),
        );
        coverage(tally.notShortened > 20 && tally.renameLook > 20, 'generator', () => show(tally));
    });

    it('REQ-S52 / REQ-S57 / REQ-S140: a change behind the storage that the shortening finds is a refusal with its mark', async () => {
        const IDS = 'REQ-S52 / REQ-S57 / REQ-S140';
        await checkAsync(
            SEED + 3,
            80,
            fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.constantFrom<'line' | 'root' | 'none'>('line', 'root', 'none'), fc.boolean(), async (n, change, closes) =>
                withDir('behind', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const s0 = new FileStorage(root, { fsync: false });
                    await s0.create('doc', JSON.parse(snapOf(0)));
                    for (let r = 1; r <= n; r++) await s0.append('doc', entryOf(r, body));
                    const log = join(root, 'doc', 'log.jsonl');
                    R.utimesSync(log, 1_600_000_000, 1_600_000_000);
                    const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
                    await s.load('doc');
                    if (change === 'line') {
                        // the first line, its length and the time of last change kept, no longer an entry (REQ-S53)
                        const fd = R.openSync(log, 'r+');
                        R.writeSync(fd, Buffer.from('xxxxxxxx'), 0, 8, 0);
                        R.closeSync(fd);
                        R.utimesSync(log, 1_600_000_000, 1_600_000_000);
                    }
                    let swapped = false;
                    W.on = true;
                    W.hook = (x) => {
                        // every close of the shortened copy reports an error, after the descriptor is let go of (REQ-S174)
                        if (closes && x.call === 'close' && x.when === 'after' && x.path === `${log}.tmp`) return 'EIO';
                        if (change === 'root' && !swapped && x.call === 'rename' && x.when === 'after' && x.path === log) {
                            // the root replaced by a copy right after the shortened log was renamed into place (REQ-S90)
                            swapped = true;
                            R.renameSync(root, `${root}.old`);
                            R.cpSync(`${root}.old`, root, { recursive: true });
                        }
                        return null;
                    };
                    const o = await outcomeOf(() => s.saveSnapshot('doc', JSON.parse(snapOf(n, 'new'))));
                    W.on = false;
                    W.hook = null;
                    const with_ = closes ? ', every close of the copy failing' : '';
                    // a close of the copy that fails before its rename fails the shortening (not the call): the root is not replaced then
                    if (change === 'none' || (change === 'root' && closes)) holds(!failed(o), IDS, () => `the save without a change${with_}: ${show(o, 300)}`);
                    else holds('head' in o && o.reload === true, IDS, () => `the save after ${change === 'line' ? 'the first line was rewritten behind the storage' : 'the root was replaced after the rename'}${with_}: ${show(o, 400)}; the spec: a refusal with the mark`);
                }),
            ),
        );
    });

    it('REQ-S52 / REQ-S57 / REQ-S174: a write that finds its log changed behind the storage ends with the refusal and its mark, whatever the close after it does', async () => {
        const IDS = 'REQ-S52 / REQ-S57 / REQ-S174';
        await checkAsync(
            SEED + 4,
            80,
            fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.constantFrom<'grow' | 'cut' | 'replace'>('grow', 'cut', 'replace'), fc.constantFrom<'append' | 'save'>('append', 'save'), fc.constantFrom<'at' | 'after'>('at', 'after'), async (n, change, op, when) =>
                withDir('changed', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const log = join(root, 'doc', 'log.jsonl');
                    const s = new FileStorage(root, { fsync: false });
                    try {
                        await s.create('doc', JSON.parse(snapOf(0)));
                        for (let r = 1; r <= n; r++) await s.append('doc', entryOf(r, body));
                        if (change === 'grow') R.appendFileSync(log, `${specLine(entryOf(n + 1, body))}\n`);
                        if (change === 'cut') R.truncateSync(log, R.statSync(log).size - 1);
                        if (change === 'replace') {
                            R.writeFileSync(`${log}.copy`, R.readFileSync(log));
                            R.renameSync(`${log}.copy`, log);
                        }
                        // every close of the log reports an error, before the descriptor is let go of or after
                        W.on = true;
                        W.hook = (x) => (x.call === 'close' && x.when === when && x.path === log ? 'EIO' : null);
                        const o = await outcomeOf(() => (op === 'append' ? s.append('doc', entryOf(n + 1, body)) : s.saveSnapshot('doc', JSON.parse(snapOf(n, 'n')))));
                        W.on = false;
                        W.hook = null;
                        holds('head' in o && o.reload === true, IDS, () => `${op} after the log was ${change === 'cut' ? 'cut' : change === 'grow' ? 'grown' : 'replaced'} behind the storage, every close of it failing ${when} the system call: ${show(o, 300)}; the spec: the refusal, with the mark`);
                    } finally {
                        W.on = false;
                        W.hook = null;
                        s.close();
                    }
                }),
            ),
        );
    });
});

export { treeOf };
