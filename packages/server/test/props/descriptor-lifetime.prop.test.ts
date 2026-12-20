/**
 * Family descriptor-lifetime (R10S-QB3, R15SA-4, R15S-own1): every descriptor a call opens is closed once, before the
 * call ends, whatever fails (06 REQ-S39 point 1: a second close could close a descriptor somebody else opened since, a
 * number the system handed out again); a refusal of the document found when the log is opened is the call's outcome,
 * with its mark, whatever the close after it does (REQ-S52, REQ-S57, REQ-S174).
 *
 * Generated: documents with their log missing, ending before the snapshot (set aside by the load), torn, or as written;
 * the storage remembering the document or not; calls load, append, saveSnapshot (with and without a shortening),
 * create; one fault at any point of the call (eight codes, before or after the system call), with every close after it
 * failing too or not; logs grown, cut, replaced or removed behind a storage that remembers them, with every close failing.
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
import { faults, runOnce, setups, snapOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270106);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };

describe('descriptor-lifetime: every descriptor closed once before the call ends; a refusal keeps its mark through the close', () => {
    it('REQ-S39 / REQ-S174: under one fault at any point (and every close after it failing), no descriptor is left open and none is closed twice', async () => {
        const IDS = 'REQ-S39 / REQ-S174';
        let runs = 0;
        await checkAsync(
            SEED,
            500,
            fc.asyncProperty(setups({ kinds: ['missing', 'aside', 'plain', 'aside'] }), faults({ closes: true }), async (s, f) =>
                withDir('fds', async (top) => {
                    const free = await runOnce(join(top, 'a'), s, null);
                    holds(free.open.length === 0 && free.twice.length === 0, IDS, () => `${show(s)} without a fault: descriptors left open ${show(free.open)}, closed twice ${show(free.twice)}`);
                    // the log closed before anything is changed or told (R15SA-4): what is told is true when it is told
                    holds(free.lies.length === 0, IDS, () => `${show(s)} without a fault: notices not true when told ${show(free.lies)}`);
                    const k = f.k % free.points.length;
                    const one = await runOnce(join(top, 'b'), s, { ...f, k });
                    runs++;
                    holds(one.open.length === 0 && one.twice.length === 0, IDS, () => `${show(s)}; the fault ${f.code} at ${one.fired}${f.closes ? ' and every close after it' : ''}: descriptors left open ${show(one.open)}, closed twice ${show(one.twice)}; the call ${show(one.outcome, 200)}`);
                    holds(one.lies.length === 0, IDS, () => `${show(s)}; the fault ${f.code} at ${one.fired}${f.closes ? ' and every close after it' : ''}: notices not true when told ${show(one.lies)}`);
                }),
            ),
        );
        coverage(runs > 400, 'generator', () => `${runs} runs`);
    });

    it('REQ-S52 / REQ-S57 / REQ-S174: a log changed behind the storage is refused with the mark by the call that finds it, whatever the close after it does', async () => {
        const IDS = 'REQ-S52 / REQ-S57 / REQ-S174';
        await checkAsync(
            SEED + 1,
            100,
            fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.constantFrom<'grow' | 'cut' | 'replace'>('grow', 'cut', 'replace'), fc.constantFrom<'append' | 'save'>('append', 'save'), fc.constantFrom<'at' | 'after'>('at', 'after'), async (n, change, op, when) =>
                withDir('refuse', async (top) => {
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
                        // every close fails (before the descriptor is let go of, or after)
                        W.on = true;
                        W.hook = (x) => (x.call === 'close' && x.when === when ? 'EIO' : null);
                        const o = await outcomeOf(() => (op === 'append' ? s.append('doc', entryOf(n + 1, body)) : s.saveSnapshot('doc', JSON.parse(snapOf(n, 'n')))));
                        W.on = false;
                        W.hook = null;
                        holds('head' in o && o.reload === true && /the log of doc (was changed by somebody else|was replaced or removed)/.test(o.head), IDS, () => `${op} after the log was ${change === 'cut' ? 'cut' : change === 'grow' ? 'grown' : 'replaced'} behind the storage, every close failing ${when} it: ${show(o, 300)}; the spec: the refusal, with the mark`);
                        const again = await outcomeOf(() => s.append('doc', entryOf(n + 1, body)));
                        holds('head' in again && again.reload === true, IDS, () => `the next append after the refusal: ${show(again, 300)}; the spec: refused with the mark until a load`);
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
