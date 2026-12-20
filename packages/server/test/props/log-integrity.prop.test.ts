/**
 * The invariant of eight families of one or two bugs each (log-compaction R2P-9, descriptor-cache R2P-11, short-write
 * R2Q-06#3, failed-append R2Q-06#4, crash-point R2Q-06#5, log-identity-check R3P-6 and R5SA-3, write-loop R4S-Q2,
 * log-line-format R5SA-4): the log holds every acknowledged entry once, in order, as `append` wrote it, and nothing
 * else; it is written only by the storage that last wrote it, through the file it last wrote.
 *
 * - REQ-S25, REQ-S35, REQ-S53, REQ-S27, REQ-S26 step 2: histories of one document (as in snapshot-validation) under a
 *   file system whose writes take at most 1 or 7 bytes at a time, with appends whose write fails (nothing written, or all
 *   of it and an error all the same) or whose fsync fails, the log shortened by small bounds, lines of 12 kinds put
 *   back, logs left without their snapshot: every call gives, tells and leaves what the spec says.
 * - REQ-S25 step 4: a write that takes nothing and reports no error ends the call with an error, after a bounded number
 *   of tries; nothing is acknowledged, and the next append is taken.
 * - REQ-S36, REQ-S52, REQ-S53: a log changed behind the storage (replaced by a copy, grown, cut short, removed, its first
 *   line rewritten in place), with its time of last change put back where that can be done, is refused with the mark of
 *   REQ-S57 by the next write that can tell, and by every write after it until a load; its bytes are not touched.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { join } from 'node:path';
import { FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { entryBody, entryOf, specLine } from './storage-shapes';
import { cameUp, fileHistories, runHistory } from './file-history';
import { resetWorld, W } from './fsworld';
import { outcomeOf } from './spec-storage';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270103);

afterEach(() => resetWorld());

const snap = (rev: number, tag = 's'): string => JSON.stringify({ rev, h: tag, g: 'g', data: { t: tag }, seqs: {} });
/** a time of last change that `utimes` puts back exactly (whole seconds) */
const T = 1_600_000_000;

describe('log-integrity: the log holds every acknowledged entry once, as append wrote it, written through the file last written', () => {
    it('REQ-S25 / REQ-S35 / REQ-S53 / REQ-S27 / REQ-S26: under short writes and failed appends, every call gives, tells and leaves what the spec says', async () => {
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(fileHistories({ weights: [1, 6, 4, 3, 1, 3], faults: 2, backslashWeight: 1, max: 14, snapKinds: fc.constantFrom('good', 'good', 'good', 'not-json'), lineKinds: fc.constantFrom('good', 'second-rev', 'second-rev', 'rev-twice', 'rev-not-first', 'spaced', 'array', 'not-json', 'index-key') }), fc.constantFrom(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, 1, 7), async (h, writeAtMost) =>
                withDir('logint', (root) => runHistory('REQ-S25 / REQ-S35 / REQ-S53 / REQ-S27 / REQ-S26', root, h, { tally, world: { writeAtMost } })),
            ),
        );
        cameUp(tally, ['append: EIO: injected', 'save: value, log shortened', 'load: value with tail', 'load: value + notice', 'create: document <unit> has a log but no snapshot', 'load: corrupt log', 'append: corrupt log']);
    });

    it('REQ-S25: a write that takes nothing ends the call with an error after a bounded number of tries; nothing is acknowledged, and the next append is taken', async () => {
        await checkAsync(
            SEED + 1,
            60,
            fc.asyncProperty(fc.nat(4), fc.constantFrom<'append' | 'save' | 'create'>('append', 'save', 'create'), entryBody, async (n, what, body) =>
                withDir('zero', async (root) => {
                    const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 0 });
                    try {
                        await s.create('doc', JSON.parse(snap(0)));
                        for (let r = 1; r <= n; r++) await s.append('doc', entryOf(r, body));
                        const logFile = join(root, 'doc', 'log.jsonl');
                        const before = W.real.readFileSync(logFile, 'utf8');
                        W.on = true;
                        W.zeroWrites = true;
                        W.zeroLimit = 1000;
                        const o = await outcomeOf(() => (what === 'append' ? s.append('doc', entryOf(n + 1, body)) : what === 'save' ? s.saveSnapshot('doc', JSON.parse(snap(n, 'z'))) : s.create('other', JSON.parse(snap(0)))));
                        W.on = false;
                        W.zeroWrites = false;
                        holds(!W.looped, 'REQ-S25', () => `${what} under writes that take nothing was still writing after ${W.zeroLimit} of them (the world stopped it): ${show(o, 300)}`);
                        holds('head' in o && o.head.startsWith('a write of '), 'REQ-S25', () => `${what} under writes that take nothing: ${show(o, 300)}; the spec: rejected, "a write of <n> bytes took none of them"`);
                        if (what === 'append') holds(W.real.readFileSync(logFile, 'utf8') === before, 'REQ-S25', () => `the log after the append that wrote nothing is not as before`);
                        const next = await outcomeOf(() => s.append('doc', entryOf(n + 1, body)));
                        holds('value' in next, 'REQ-S25', () => `the append after the one that wrote nothing: ${show(next, 300)}`);
                        const loaded = await outcomeOf(() => new FileStorage(root, { fsync: false }).load('doc'));
                        const got = 'value' in loaded ? (JSON.parse(loaded.value) as { entries: { rev: number }[]; snapshot: { rev: number } }) : null;
                        const end = got ? (got.entries.at(-1)?.rev ?? got.snapshot.rev) : Number.NaN;
                        holds(end === n + 1, 'REQ-S25', () => `a new storage loads up to ${end} (${show(loaded, 300)}); acknowledged up to ${n + 1}`);
                    } finally {
                        W.on = false;
                        W.zeroWrites = false;
                        s.close();
                    }
                }),
            ),
        );
    });

    it('REQ-S36 / REQ-S52 / REQ-S53: a log changed behind the storage is refused with the mark by the next write that can tell, and by every write until a load; its bytes are not touched', async () => {
        const IDS = 'REQ-S36 / REQ-S52 / REQ-S53';
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(
                fc.integer({ min: 1, max: 5 }),
                fc.constantFrom<'replace' | 'grow' | 'shrink' | 'remove' | 'rewrite-first'>('replace', 'grow', 'shrink', 'remove', 'rewrite-first'),
                fc.constantFrom<'append' | 'save'>('append', 'save'),
                fc.constantFrom<'append' | 'save'>('append', 'save'),
                entryBody,
                async (n, change, first, second, body) =>
                    withDir('behind', async (root) => {
                        const dir = join(root, 'doc');
                        const logFile = join(dir, 'log.jsonl');
                        const R = W.real;
                        R.mkdirSync(dir);
                        R.writeFileSync(join(dir, 'snapshot.json'), snap(0));
                        const lines = Array.from({ length: n }, (_, i) => `${specLine(entryOf(i + 1, body))}\n`).join('');
                        R.writeFileSync(logFile, lines);
                        R.utimesSync(logFile, T, T);
                        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 0 });
                        try {
                            const loaded = await outcomeOf(() => s.load('doc'));
                            holds('value' in loaded, 'generator', () => `the load before the change: ${show(loaded)}`);
                            holds(R.statSync(logFile, { bigint: true }).mtimeNs === BigInt(T) * 1_000_000_000n, 'generator', () => 'the time of last change was not put back exactly');
                            // the change, with the time of last change put back where the file is still there
                            if (change === 'replace') {
                                R.writeFileSync(join(dir, 'copy'), lines);
                                R.utimesSync(join(dir, 'copy'), T, T);
                                R.renameSync(join(dir, 'copy'), logFile);
                            } else if (change === 'grow') {
                                R.appendFileSync(logFile, `${specLine(entryOf(n + 1, body))}\n`);
                                R.utimesSync(logFile, T, T);
                            } else if (change === 'shrink') {
                                R.truncateSync(logFile, Buffer.byteLength(lines) - 1);
                                R.utimesSync(logFile, T, T);
                            } else if (change === 'remove') R.unlinkSync(logFile);
                            else {
                                // the first line, its length kept, no longer beginning as a storage writes one (REQ-S53)
                                const fd = R.openSync(logFile, 'r+');
                                R.writeSync(fd, Buffer.from('x'.repeat(8)), 0, 8, 0);
                                R.closeSync(fd);
                                R.utimesSync(logFile, T, T);
                            }
                            const left = R.existsSync(logFile) ? R.readFileSync(logFile, 'utf8') : null;
                            // the same size and time of last change, rewritten in place: only the shortening reads the line (REQ-S53, LIM-27)
                            const op1 = change === 'rewrite-first' ? 'save' : first;
                            const call = (op: 'append' | 'save', k: number) => outcomeOf(() => (op === 'append' ? s.append('doc', entryOf(n + 1, body)) : s.saveSnapshot('doc', JSON.parse(snap(n, `s${k}`)))));
                            const o1 = await call(op1, 1);
                            const head1 = change === 'replace' || change === 'remove' ? 'the log of doc was replaced or removed since this storage last wrote it' : change === 'rewrite-first' ? 'corrupt log for doc at byte 0' : 'the log of doc was changed by somebody else';
                            holds('head' in o1 && o1.reload === true && o1.head.startsWith(head1), IDS, () => `${op1} after the log was changed behind the storage (${change}): ${show(o1, 400)}; the spec: refused with the mark, "${head1}"`);
                            const o2 = await call(second, 2);
                            holds('head' in o2 && o2.reload === true && o2.head.startsWith(head1) && o2.head.includes('(no write is taken before the document is loaded again)'), IDS, () => `${second} after the refusal (${change}): ${show(o2, 400)}; the spec: refused again with the mark until a load`);
                            const now = R.existsSync(logFile) ? R.readFileSync(logFile, 'utf8') : null;
                            holds(now === left, IDS, () => `the log changed behind the storage was touched by it: ${show(left, 200)} -> ${show(now, 200)}`);
                        } finally {
                            s.close();
                        }
                    }),
            ),
        );
    });
});
