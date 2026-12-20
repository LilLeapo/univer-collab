/**
 * Family storage-differential (R7SB-7, R10SA-4, R11SA-5, R12SB-3, R13SB-3, R15SB-3): `MemoryStorage`, the test double,
 * behaves as the table of 06 §5 says and as `FileStorage` behaves on the same history (06 §5, REQ-S115, REQ-S53,
 * REQ-S64, REQ-S67, REQ-S54, REQ-S24, REQ-S34, REQ-S36; LIM-100 lists what may differ: the unit of a position, and the
 * ids outside the grammar of REQ-S24, which are not generated here).
 *
 * Histories: a create, then up to 9 calls on two documents (ids of the grammar with capitals, `_`, `.`) and on a value
 * that is no id (numbers, null, objects, '', 129 characters): creates, appends (revision next, same, skipped, back, or
 * none; members in any order, keys that are indexes, escapes, keys with a backslash), snapshots (beyond, older, latest),
 * loads, and copies put back (snapshot texts of 15 kinds, lines of 12 kinds, with and without the revision of the copy).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { MemoryStorage, FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { MemoryModel, agrees, samePlace } from './spec-storage';
import { callOf, histories, modelOutcome, onFile, onMemory } from './storage-ops';
import { withDir } from './tmp';

const SEED = propsSeed(20261230);

/** the two storages say the same of a stale snapshot: one older than the stored one, or than the log's start (LIM-100) */
const sameWords = (m: string): string => samePlace(m).replace(/is (older than the stored one at \d+|before the log, which starts after \d+)/, 'is stale');
const shown = (o: { value?: string; head?: string; reload?: boolean }): string => ('value' in o && o.value !== undefined ? `value ${o.value.slice(0, 300)}` : `rejected${o.reload ? ' (reload)' : ''}: ${String(o.head).slice(0, 300)}`);

describe('storage-differential: MemoryStorage is the table of 06 §5, and says what FileStorage says', () => {
    it('06 §5 / REQ-S115 / REQ-S54 / REQ-S67 / REQ-S24: every call on MemoryStorage ends as the table of 06 §5 says (value, or message head)', async () => {
        await checkAsync(
            SEED,
            500,
            fc.asyncProperty(histories(), async ({ ids, bad, ops }) => {
                const model = new MemoryModel();
                const m = new MemoryStorage();
                for (const [i, op] of ops.entries()) {
                    const c = callOf(op, ids, bad, model);
                    const want = modelOutcome(model, c);
                    const got = await onMemory(m, c);
                    holds(agrees(got, want), '06 §5 / REQ-S115 / REQ-S54 / REQ-S67 / REQ-S24', () => `call ${i} ${c.kind}(${show(c.unit, 80)}, ${show(c.snapshot ?? c.entry ?? c.copy ?? '', 400)}): MemoryStorage ${shown(got)}; the table: ${shown(want)}`);
                }
            }),
        );
    });

    it('06 §5 / REQ-S115 / LIM-100: FileStorage and MemoryStorage end every call of a history alike (a copy put back is the two files under a new FileStorage)', async () => {
        await checkAsync(
            SEED + 1,
            160,
            fc.asyncProperty(histories(), async ({ ids, bad, ops }) =>
                withDir('diff', async (root) => {
                    const model = new MemoryModel();
                    const m = new MemoryStorage();
                    const box = { root, s: new FileStorage(root, { fsync: false }) };
                    try {
                        for (const [i, op] of ops.entries()) {
                            const c = callOf(op, ids, bad, model);
                            modelOutcome(model, c);
                            const mem = await onMemory(m, c);
                            const file = await onFile(box, c, 'value' in mem);
                            // a copy put back is no call of FileStorage: what it holds is compared at the calls after it
                            if (c.kind === 'restore') continue;
                            const same = 'value' in mem ? 'value' in file && file.value === mem.value : 'head' in file && sameWords(file.head) === sameWords(mem.head) && file.reload === mem.reload;
                            holds(same, '06 §5 / REQ-S115 / LIM-100', () => `call ${i} ${c.kind}(${show(c.unit, 80)}, ${show(c.snapshot ?? c.entry ?? c.copy ?? '', 400)}): FileStorage ${shown(file)}; MemoryStorage ${shown(mem)}`);
                        }
                    } finally {
                        box.s.close();
                    }
                }),
            ),
        );
    });
});
