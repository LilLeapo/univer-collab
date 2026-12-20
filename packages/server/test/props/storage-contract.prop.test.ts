/**
 * Family storage-contract (R1P-28, R6S-3.1, R19SA-1): what a storage promises of the documents it holds.
 *
 * - R1P-28 (REQ-S21, REQ-S25 step 5, REQ-S27 step 5): a load gives the log as acknowledged: an append that failed is not
 *   in it, a line torn by a crash is dropped (and cut, so that the next append does not follow it), and the append
 *   tried again after a failed one is taken.
 * - R6S-3.1 (REQ-S67, 06 §5): `MemoryStorage` neither writes nor parses what `FileStorage` would not read back.
 * - R19SA-1 (REQ-S182, REQ-S137, REQ-S25 step 5, REQ-S149, REQ-S26): a load never cuts or appends to a log that is the
 *   snapshot of a document this storage remembers, in whatever state its record is (loaded, refused, given up after a
 *   failed write), nor the log of one it remembers with its log; a document forgotten does not stand in the way.
 *
 * Generated: histories on one document (appends, failed appends whose write or fsync fails, lines torn by a crash put
 * back, the storage made again); for R19SA-1 sequences of events on two documents B and C (C's snapshot a hard link
 * to B's): appends, failed appends, snapshots, snapshots whose rename reports an error (made or not, the look at the
 * name after it failing or not), shortenings whose rename fails and whose look fails, or whose look after the rename
 * fails, refusals (a line appended behind the storage), the snapshot replaced behind it, the documents forgotten (a load
 * that fails); then a document A whose log is a hard link to B's snapshot, C's snapshot or B's log, loaded.
 */
import type { Seen, World } from './fsworld';
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { join } from 'node:path';
import { FileStorage, MemoryStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { entryOf, specLine } from './storage-shapes';
import { cameUp, fileHistories, runHistory } from './file-history';
import { resetWorld, W } from './fsworld';
import { agrees, MemoryModel, outcomeOf } from './spec-storage';
import { callOf, histories, modelOutcome, onMemory } from './storage-ops';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270102);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
const snapText = (rev: number, tag: string): string => JSON.stringify({ rev, h: tag, g: 'g', data: { t: tag }, seqs: {} });

type Ev =
    | 'appendOk'
    | 'appendFailWrite'
    | 'appendFailWriteAfter'
    | 'appendFailFsync'
    | 'saveOk'
    | 'renameFailNotMade'
    | 'renameFailMade'
    | 'renameFailNotMadeLookFails'
    | 'renameFailMadeLookFails'
    | 'compactRenameFailLookFails'
    | 'compactLookAfterFails'
    | 'refuse'
    | 'replaceSnap'
    | 'forgetB'
    | 'loadB'
    | 'linkC'
    | 'saveC'
    | 'forgetC';

const events = fc.constantFrom<Ev>(
    'appendOk', 'appendOk', 'appendFailWrite', 'appendFailWriteAfter', 'appendFailFsync', 'saveOk', 'renameFailNotMade', 'renameFailMade', 'renameFailNotMadeLookFails', 'renameFailMadeLookFails',
    'compactRenameFailLookFails', 'compactLookAfterFails', 'refuse', 'replaceSnap', 'forgetB', 'loadB', 'linkC', 'linkC', 'saveC', 'forgetC',
);

type Rec = 'none' | 'log' | 'refused' | 'stale';
interface Doc {
    rec: Rec;
    snapKey?: string;
    snapMaybe?: string;
    logKey?: string;
    last: number;
    snap: number;
}

describe('storage-contract: what a storage promises of the documents it holds', () => {
    it('REQ-S21 / REQ-S27 / REQ-S25: a load gives the log as acknowledged, a line torn by a crash dropped and cut (histories with torn lines put back)', async () => {
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(fileHistories({ backslash: false, hostile: false, weights: [0, 6, 2, 3, 1, 3], snapKinds: fc.constant('good'), lineKinds: fc.constant('good'), max: 12 }), async (h) =>
                withDir('contract', (root) => runHistory('REQ-S21 / REQ-S27 / REQ-S25', root, h, { tally })),
            ),
        );
        cameUp(tally, ['load: value', 'append: value']);
    });

    it('REQ-S67 / 06 §5: MemoryStorage neither writes nor parses a key with a backslash (the table of 06 §5)', async () => {
        await checkAsync(
            SEED + 1,
            400,
            fc.asyncProperty(histories({ restores: true, backslash: true, hostile: false }), async ({ ids, bad, ops }) => {
                const model = new MemoryModel();
                const m = new MemoryStorage();
                for (const [i, op] of ops.entries()) {
                    const c = callOf(op, ids, bad, model);
                    const want = modelOutcome(model, c);
                    const got = await onMemory(m, c);
                    holds(agrees(got, want), 'REQ-S67 / 06 §5', () => `call ${i} ${c.kind}(${show(c.unit, 80)}, ${show(c.snapshot ?? c.entry ?? c.copy ?? '', 400)}): MemoryStorage ${JSON.stringify(got).slice(0, 400)}; the table: ${JSON.stringify(want).slice(0, 400)}`);
                }
            }),
        );
    });

    it('REQ-S182 / REQ-S137 / REQ-S25 / REQ-S149: a log that is the snapshot of a document remembered (in any state), or the log of one remembered with its log, is not loaded; a document forgotten does not stand in the way; a failed append is not in the log and the next one is taken', async () => {
        const IDS = 'REQ-S182 / REQ-S137 / REQ-S25 / REQ-S149';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED + 2,
            300,
            fc.asyncProperty(fc.array(events, { minLength: 1, maxLength: 9 }), fc.constantFrom<'Bsnap' | 'Csnap' | 'Blog'>('Bsnap', 'Bsnap', 'Csnap', 'Blog'), async (evs, target) =>
                withDir('snaps', async (root) => {
                    const R = W.real;
                    const dirOf = (u: string): string => join(root, u);
                    const keyAt = (p: string): string | undefined => {
                        const st = R.lstatSync(p, { bigint: true, throwIfNoEntry: false });
                        return st ? `${st.dev}:${st.ino}` : undefined;
                    };
                    // made with the world on: its fsyncs of the levels above the root are booked, not made
                    W.on = true;
                    const s = new FileStorage(root, { fsync: true, compactAboveBytes: 0, keepTail: 0, keepTailBytes: 0 });
                    W.on = false;
                    const docs: Record<'b' | 'c', Doc> = { b: { rec: 'none', last: 0, snap: 0 }, c: { rec: 'none', last: 0, snap: 0 } };
                    let cMade = false;
                    const trail: string[] = [];
                    const story = (): string => trail.join('\n  ');
                    const run = async <T>(f: () => Promise<T>, hook: World['hook'] = null) => {
                        W.on = true;
                        W.hook = hook;
                        try {
                            return await outcomeOf(f);
                        } finally {
                            W.on = false;
                            W.hook = null;
                        }
                    };
                    const must = (o: { value?: string; head?: string }, what: string, ok: boolean): void => {
                        trail.push(`${what} -> ${'value' in o ? 'ok' : `rejected: ${String(o.head).slice(0, 160)}`}`);
                        holds(ok === 'value' in o, IDS, () => `${what} ${ok ? 'failed' : 'was taken'}: ${show(o, 400)}\n  ${story()}`);
                    };
                    /** what the storage reads of a document it does not remember, or remembers no log of */
                    const reread = (u: 'b' | 'c'): void => {
                        const d = docs[u];
                        if (d.rec === 'log' || d.rec === 'refused') return;
                        d.rec = 'log';
                        d.snapKey = keyAt(join(dirOf(u), 'snapshot.json'));
                        d.logKey = keyAt(join(dirOf(u), 'log.jsonl'));
                        delete d.snapMaybe;
                    };
                    const settled = (u: 'b' | 'c'): void => void (docs[u].logKey = keyAt(join(dirOf(u), 'log.jsonl')));
                    const append = async (u: 'b' | 'c', hook: World['hook'] = null) => run(() => s.append(u, entryOf(docs[u].last + 1, body)), hook);
                    const fails = (code: string, call: Seen['call'], when: Seen['when'], path: string): World['hook'] => {
                        let done = false;
                        return (x) => (!done && x.call === call && x.when === when && x.path === path ? ((done = true), code) : null);
                    };
                    try {
                        must(await run(() => s.create('b', JSON.parse(snapText(0, 'b0')))), 'create b', true);
                        docs.b = { rec: 'log', snapKey: keyAt(join(dirOf('b'), 'snapshot.json')), last: 0, snap: 0 };
                        settled('b');
                        const bLog = join(dirOf('b'), 'log.jsonl');
                        const bSnap = join(dirOf('b'), 'snapshot.json');
                        for (const ev of evs) {
                            const b = docs.b;
                            if (ev === 'appendOk') {
                                if (b.rec === 'refused') continue;
                                reread('b');
                                must(await append('b'), `append b ${b.last + 1}`, true);
                                b.last++;
                                settled('b');
                            } else if (ev === 'appendFailWrite' || ev === 'appendFailWriteAfter' || ev === 'appendFailFsync') {
                                if (b.rec === 'refused') continue;
                                reread('b');
                                // the fsync after the append's write (the read an append of a document not remembered implies syncs the log too)
                                let wrote = false;
                                const fsyncAfterWrite: World['hook'] = (x) => (x.call === 'write' && x.path === bLog ? void (wrote = true) : wrote && x.call === 'fsync' && x.when === 'at' && x.path === bLog ? ((wrote = false), 'EIO') : null);
                                const hook = ev === 'appendFailFsync' ? fsyncAfterWrite : fails('EIO', 'write', ev === 'appendFailWrite' ? 'at' : 'after', bLog);
                                must(await append('b', hook), `append b ${b.last + 1} (${ev})`, false);
                                // REQ-S25 step 5, REQ-S182 (2): given up, its snapshot kept
                                b.rec = 'stale';
                                delete b.logKey;
                            } else if (ev === 'saveOk' || ev === 'compactRenameFailLookFails' || ev === 'compactLookAfterFails') {
                                if (b.rec === 'refused') continue;
                                if (ev !== 'saveOk') {
                                    // something to leave out, so that the log is shortened
                                    reread('b');
                                    must(await append('b'), `append b ${b.last + 1}`, true);
                                    b.last++;
                                    settled('b');
                                }
                                reread('b');
                                let renamed = false;
                                let looked = false;
                                const hook: World['hook'] =
                                    ev === 'compactRenameFailLookFails'
                                        ? (x) => (x.call === 'rename' && x.path === bLog && x.when === 'at' && !renamed ? ((renamed = true), 'EIO') : renamed && !looked && x.call === 'stat' && x.path === bLog && x.when === 'at' ? ((looked = true), 'EIO') : null)
                                        : ev === 'compactLookAfterFails'
                                          ? (x) => (x.call === 'rename' && x.path === bLog && x.when === 'after' ? void (renamed = true) : renamed && !looked && x.call === 'stat' && x.path === bLog && x.when === 'at' ? ((looked = true), 'EIO') : null)
                                          : null;
                                must(await run(() => s.saveSnapshot('b', JSON.parse(snapText(b.last, `b${b.last}`))), hook), `save b ${b.last} (${ev})`, true);
                                if (ev !== 'saveOk') holds(looked, 'generator', () => `the fault of ${ev} was not reached\n  ${story()}`);
                                b.snap = b.last;
                                b.snapKey = keyAt(bSnap);
                                delete b.snapMaybe;
                                if (ev === 'saveOk') settled('b');
                                else {
                                    b.rec = 'stale';
                                    delete b.logKey;
                                }
                            } else if (ev.startsWith('renameFail')) {
                                if (b.rec === 'refused') continue;
                                reread('b');
                                const made = ev === 'renameFailMade' || ev === 'renameFailMadeLookFails';
                                const lookFails = ev.endsWith('LookFails');
                                let written: string | undefined;
                                let failed = false;
                                let looked = false;
                                const hook: World['hook'] = (x) => {
                                    if (x.call === 'rename' && x.path === bSnap && x.when === 'at' && x.from) {
                                        const st = R.lstatSync(x.from, { bigint: true });
                                        written = `${st.dev}:${st.ino}`;
                                    }
                                    if (!failed && x.call === 'rename' && x.path === bSnap && x.when === (made ? 'after' : 'at')) {
                                        failed = true;
                                        return 'EIO';
                                    }
                                    if (failed && lookFails && !looked && x.call === 'stat' && x.path === bSnap && x.when === 'at') {
                                        looked = true;
                                        return 'EIO';
                                    }
                                    return null;
                                };
                                must(await run(() => s.saveSnapshot('b', JSON.parse(snapText(b.last, `b${b.last}r`))), hook), `save b ${b.last} (${ev})`, false);
                                holds(written !== undefined, 'generator', () => `the rename of ${ev} was not reached\n  ${story()}`);
                                // REQ-S182 (3): the name looked at once
                                if (lookFails) b.snapMaybe = written;
                                else if (made) {
                                    b.snapKey = written;
                                    delete b.snapMaybe;
                                }
                            } else if (ev === 'refuse') {
                                if (b.rec !== 'log') continue;
                                R.appendFileSync(bLog, `${specLine(entryOf(b.last + 1, body))}\n`);
                                const o = await append('b');
                                must(o, 'append b after a line appended behind the storage', false);
                                holds('reload' in o && o.reload === true, IDS, () => `the append after a line appended behind the storage was not refused with the mark: ${show(o)}\n  ${story()}`);
                                b.last++;
                                b.rec = 'refused';
                                delete b.logKey;
                            } else if (ev === 'loadB') {
                                must(await run(() => s.load('b')), 'load b', true);
                                b.rec = 'log';
                                b.snapKey = keyAt(bSnap);
                                delete b.snapMaybe;
                                settled('b');
                            } else if (ev === 'replaceSnap') {
                                R.writeFileSync(join(dirOf('b'), 'hand.json'), R.readFileSync(bSnap));
                                R.renameSync(join(dirOf('b'), 'hand.json'), bSnap);
                                trail.push('b snapshot replaced behind the storage');
                            } else if (ev === 'forgetB' || ev === 'forgetC') {
                                const u = ev === 'forgetB' ? 'b' : 'c';
                                if (u === 'c' && !cMade) continue;
                                const log = join(dirOf(u), 'log.jsonl');
                                const size = R.statSync(log).size;
                                R.appendFileSync(log, 'not a line\n');
                                must(await run(() => s.load(u)), `load ${u} with a damaged log`, false);
                                R.truncateSync(log, size);
                                docs[u].rec = 'none';
                                delete docs[u].snapKey;
                                delete docs[u].snapMaybe;
                                delete docs[u].logKey;
                            } else if (ev === 'linkC') {
                                if (cMade) continue;
                                R.mkdirSync(dirOf('c'));
                                R.linkSync(bSnap, join(dirOf('c'), 'snapshot.json'));
                                R.writeFileSync(join(dirOf('c'), 'log.jsonl'), '');
                                cMade = true;
                                const snap = (JSON.parse(R.readFileSync(bSnap, 'utf8')) as { rev: number }).rev;
                                must(await run(() => s.load('c')), 'load c (its snapshot a hard link to b’s)', true);
                                docs.c = { rec: 'log', snapKey: keyAt(join(dirOf('c'), 'snapshot.json')), last: snap, snap };
                                settled('c');
                            } else if (ev === 'saveC') {
                                if (!cMade) continue;
                                reread('c');
                                must(await run(() => s.saveSnapshot('c', JSON.parse(snapText(docs.c.last, 'c')))), `save c ${docs.c.last}`, true);
                                docs.c.snapKey = keyAt(join(dirOf('c'), 'snapshot.json'));
                                delete docs.c.snapMaybe;
                                settled('c');
                            }
                        }
                        // R1P-28 (REQ-S21, REQ-S25 step 5): what a new storage loads of b is what was acknowledged
                        {
                            const fresh = new FileStorage(root, { fsync: false });
                            const o = await outcomeOf(() => fresh.load('b'));
                            fresh.close();
                            const got = 'value' in o ? (JSON.parse(o.value) as { snapshot: { rev: number }; entries: { rev: number }[] }) : null;
                            const end = got ? (got.entries.length ? got.entries[got.entries.length - 1]!.rev : got.snapshot.rev) : Number.NaN;
                            holds(end === docs.b.last, IDS, () => `a new storage loads b up to ${end} (${show(o, 300)}); acknowledged: up to ${docs.b.last}\n  ${story()}`);
                        }
                        // the probe: A, whose log is a hard link to the target
                        const targetPath = target === 'Bsnap' ? bSnap : target === 'Blog' ? bLog : join(dirOf('c'), 'snapshot.json');
                        if (target === 'Csnap' && !cMade) return;
                        const F = keyAt(targetPath)!;
                        R.mkdirSync(dirOf('a'));
                        R.writeFileSync(join(dirOf('a'), 'snapshot.json'), snapText(0, 'a'));
                        R.linkSync(targetPath, join(dirOf('a'), 'log.jsonl'));
                        const snapOf = (u: 'b' | 'c'): boolean => (u === 'b' || cMade) && docs[u].rec !== 'none' && (docs[u].snapKey === F || docs[u].snapMaybe === F) && keyAt(join(dirOf(u), 'snapshot.json')) === F;
                        const logOf = (u: 'b' | 'c'): boolean => (u === 'b' || cMade) && docs[u].rec === 'log' && docs[u].logKey === F && keyAt(join(dirOf(u), 'log.jsonl')) === F;
                        const asSnap = (['b', 'c'] as const).filter(snapOf);
                        const asLog = (['b', 'c'] as const).filter(logOf);
                        const o = await run(() => s.load('a'));
                        const head = 'head' in o ? o.head : '';
                        const said = /is the snapshot of document (\w+) /.exec(head)?.[1] ?? /is the log of document (\w+) too/.exec(head)?.[1];
                        const kind = /is the snapshot of document/.test(head) ? 'snapshot' : /is the log of document/.test(head) ? 'log' : 'none';
                        const want = asSnap.length ? 'snapshot' : asLog.length ? 'log' : 'none';
                        tally.set(`${target} ${want} ${[docs.b.rec, cMade ? docs.c.rec : '-'].join('/')}`, (tally.get(`${target} ${want} ${[docs.b.rec, cMade ? docs.c.rec : '-'].join('/')}`) ?? 0) + 1);
                        holds(
                            kind === want && (want === 'none' || (want === 'snapshot' ? (asSnap as readonly string[]).includes(said!) : (asLog as readonly string[]).includes(said!))),
                            IDS,
                            () => `the load of a, whose log is ${target} (records: b ${show(docs.b)}, c ${cMade ? show(docs.c) : 'none'}; the target ${F}): ${show(o, 500)}; the spec: ${want === 'none' ? 'not refused as a snapshot or log of another document' : `refused as the ${want} of ${(want === 'snapshot' ? asSnap : asLog).join(' or ')}`}\n  ${story()}`,
                        );
                    } finally {
                        W.on = false;
                        W.hook = null;
                        s.close();
                    }
                }),
            ),
        );
        cameUp(tally, ['Bsnap snapshot log', 'Bsnap snapshot refused', 'Bsnap snapshot stale', 'Bsnap none none', 'Blog log', 'Blog none stale', 'Csnap snapshot']);
    });
});
