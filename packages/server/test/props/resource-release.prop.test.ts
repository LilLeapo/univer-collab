/**
 * The invariant of descriptor-leak (R3P-own1) and tmp-file-cleanup (R5SA-2): what a call takes, it gives back.
 *
 * - REQ-S39: no descriptor is held between calls, whatever the call meets (a fault at any point, a refusal); the storage
 *   remembers at most `maxRemembered` documents, forgetting the one used longest ago (a document forgotten is read from
 *   the disk again before its next write, one remembered is not).
 * - REQ-S26, REQ-S27 step 7: a temporary file a call made is not left behind when the call fails (it would hold the space
 *   it took); what a crash left at a temporary name is taken away by the next load.
 *
 * Generated: documents with their log missing, ending before the snapshot, torn, or as written; calls load, append,
 * saveSnapshot (with and without a shortening), create; one fault at any point of the call with eight codes; files and
 * links left at both temporary names; sequences of up to 30 appends over up to 6 documents under a bound of 1 to 4.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { join } from 'node:path';
import { FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { entryOf } from './storage-shapes';
import { resetWorld, W } from './fsworld';
import { outcomeOf } from './spec-storage';
import { faults, runOnce, setups, snapOf, treeOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270107);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
const tmpNames = (tree: Record<string, string>): string[] => Object.keys(tree).filter((k) => /\.tmp\/?$/.test(k));

describe('resource-release: what a call takes it gives back', () => {
    it('REQ-S39 / REQ-S26: under one fault at any point, no descriptor is left open, and no temporary file the call made is left behind', async () => {
        const IDS = 'REQ-S39 / REQ-S26';
        const tally = { failed: 0, made: 0 };
        await checkAsync(
            SEED,
            500,
            fc.asyncProperty(setups(), faults(), async (s, f) =>
                withDir('release', async (top) => {
                    const free = await runOnce(join(top, 'a'), s, null);
                    const k = f.k % free.points.length;
                    const one = await runOnce(join(top, 'b'), s, { ...f, k });
                    const where = (): string => `${show(s)}; the fault ${f.code} at ${one.fired}: the call ${show(one.outcome, 200)}`;
                    holds(one.open.length === 0, IDS, () => `${where()}: descriptors left open ${show(one.open)}`);
                    // (a call that resolves too: a shortening that failed after its snapshot was stored, REQ-S140)
                    if ('head' in one.outcome) tally.failed++;
                    // a fault at the removal of the temporary file itself (or at the look before it) leaves it to the next load (REQ-S27 step 7, LIM-151)
                    // (a new file's exclusive open that made it and reported an error: which file it is is not known, and it is not taken away)
                    // a look at the root that fails (REQ-S90): nothing more is done by path, and what the call made stays for the next load
                    if (one.fired !== null && (/(unlink|stat) .*\.tmp$/.test(one.fired) || /^after open .*\.tmp$/.test(one.fired) || /^(at|after) stat \/data$/.test(one.fired))) {
                        const fresh = new FileStorage(one.root, { fsync: false });
                        const next = await outcomeOf(() => fresh.load(s.call === 'create-other' ? 'other' : 'doc'));
                        const after = tmpNames(treeOf(join(one.root, s.call === 'create-other' ? 'other' : 'doc')));
                        // (a load that finds no document stops before that step: the next create takes the name first, REQ-S113)
                        holds(!('value' in next) || next.value === 'null' || after.length === 0, IDS, () => `${where()}: the next load ${show(next, 200)} left ${show(after)}`);
                        return;
                    }
                    const left = tmpNames(treeOf(one.root));
                    if (one.points.some((p) => /^at open .*\.tmp$/.test(p))) tally.made++;
                    holds(left.length === 0, IDS, () => `${where()}: left behind ${show(left)}`);
                }),
            ),
        );
        coverage(tally.made > 50, 'generator', () => show(tally));
    });

    it('REQ-S39 / REQ-S52: a write that finds its log changed behind the storage is refused, and leaves no descriptor open', async () => {
        const IDS = 'REQ-S39 / REQ-S52';
        await checkAsync(
            SEED + 3,
            60,
            fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.constantFrom<'grow' | 'cut' | 'replace'>('grow', 'cut', 'replace'), fc.constantFrom<'append' | 'save'>('append', 'save'), async (n, change, op) =>
                withDir('refused', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const log = join(root, 'doc', 'log.jsonl');
                    const s = new FileStorage(root, { fsync: false });
                    await s.create('doc', JSON.parse(snapOf(0)));
                    for (let r = 1; r <= n; r++) await s.append('doc', entryOf(r, body));
                    if (change === 'grow') R.appendFileSync(log, 'more\n');
                    if (change === 'cut') R.truncateSync(log, R.statSync(log).size - 1);
                    if (change === 'replace') {
                        R.writeFileSync(`${log}.copy`, R.readFileSync(log));
                        R.renameSync(`${log}.copy`, log);
                    }
                    const opened = new Set(W.paths.keys());
                    W.on = true;
                    const o = await outcomeOf(() => (op === 'append' ? s.append('doc', entryOf(n + 1, body)) : s.saveSnapshot('doc', JSON.parse(snapOf(n, 'n')))));
                    W.on = false;
                    const open = [...W.paths.entries()].filter(([fd, p]) => !opened.has(fd) && p.startsWith(top)).map(([, p]) => p.slice(top.length));
                    holds('head' in o && o.reload === true && open.length === 0, IDS, () => `${op} after the log was ${change === 'cut' ? 'cut' : change === 'grow' ? 'grown' : 'replaced'} behind the storage: ${show(o, 200)}; descriptors left open ${show(open)}`);
                }),
            ),
        );
    });

    it('REQ-S27 / REQ-S26: what a crash left at the temporary names (a file, a link) is taken away by the next load', async () => {
        await checkAsync(
            SEED + 1,
            100,
            fc.asyncProperty(setups({ kinds: ['plain', 'aside', 'missing'], calls: ['load'], plants: ['tmp-file-snap', 'tmp-file-log', 'tmp-link-snap', 'tmp-link-log'] }).filter((s) => s.plants.length > 0), async (s) =>
                withDir('leftover', async (top) => {
                    const one = await runOnce(join(top, 'a'), s, null);
                    holds('value' in one.outcome, 'generator', () => `the load: ${show(one.outcome)}`);
                    const left = tmpNames(treeOf(one.root));
                    holds(left.length === 0, 'REQ-S27 / REQ-S26', () => `${show(s)}: after the load, still there: ${show(left)}`);
                }),
            ),
        );
    });

    it('REQ-S39: at most maxRemembered documents are remembered, the one used longest ago forgotten first: a write reads the disk exactly when its document was forgotten', async () => {
        const IDS = 'REQ-S39';
        await checkAsync(
            SEED + 2,
            150,
            fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 2, max: 6 }), fc.array(fc.nat(5), { minLength: 1, maxLength: 30 }), async (max, docs, picks) =>
                withDir('lru', async (top) => {
                    const root = join(top, 'data');
                    const s = new FileStorage(root, { fsync: false, maxRemembered: max });
                    try {
                        // the model: the documents remembered, the one used longest ago first
                        let lru: string[] = [];
                        const last = new Map<string, number>();
                        const use = (u: string): void => {
                            lru = [...lru.filter((x) => x !== u), u];
                            while (lru.length > max) lru.shift();
                        };
                        for (let d = 0; d < docs; d++) {
                            await s.create(`d${d}`, JSON.parse(snapOf(0)));
                            last.set(`d${d}`, 0);
                            use(`d${d}`);
                        }
                        for (const [i, p] of picks.entries()) {
                            const u = `d${p % docs}`;
                            const known = lru.includes(u);
                            let read = false;
                            W.on = true;
                            W.hook = (x) => {
                                if (x.call === 'readFile' && x.path.endsWith(`${u}/snapshot.json`)) read = true;
                                return null;
                            };
                            const o = await outcomeOf(() => s.append(u, entryOf(last.get(u)! + 1, body)));
                            W.on = false;
                            W.hook = null;
                            holds('value' in o, 'generator', () => `append ${i} to ${u}: ${show(o)}`);
                            last.set(u, last.get(u)! + 1);
                            holds(read === !known, IDS, () => `append ${i} to ${u} (bound ${max}; remembered, the one used longest ago first: ${show(lru)}): ${read ? 'read the disk first' : 'did not read the disk'}; the spec: ${known ? 'remembered, not read' : 'forgotten, read first'}`);
                            use(u);
                        }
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
