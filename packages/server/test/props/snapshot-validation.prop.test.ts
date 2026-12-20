/**
 * Family snapshot-validation (R3P-7, R4S-3, R5SB-4): a snapshot is stored only within the log the storage has (REQ-S36:
 * not beyond its end, not before its beginning, REQ-S54: not older than the one stored, and only at a revision that is a
 * whole number from 0 up); a log that ends before its snapshot is set aside and the operator told (REQ-S37); a snapshot
 * or a line that is no snapshot or no entry is refused at load, and nothing is written on the strength of what was known
 * before a load that failed (REQ-S27, REQ-S53, REQ-S115, REQ-S39).
 *
 * Histories of one document (an id of the grammar of REQ-S24, or a value that is none): creates, appends (revision next,
 * same, skipped, back, none), snapshots (at the end, one before, the middle, the stored one and one before it, the
 * log's beginning and one before it, beyond, none), loads, the storage made again, and files put back by hand (snapshots
 * of 15 kinds at revisions around the history; logs that start before, at or after the snapshot, end before or after
 * it, with a gap, a line of 12 kinds, a torn line, none, empty) under a storage that remembers the document or a new one;
 * the log shortened and the tail cut by small bounds (REQ-S35).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { MemoryStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { cameUp, fileHistories, runHistory } from './file-history';
import { agrees, MemoryModel } from './spec-storage';
import { callOf, histories, modelOutcome, onMemory } from './storage-ops';
import { withDir } from './tmp';

const SEED = propsSeed(20261231);

describe('snapshot-validation: snapshots within the log, logs that end before their snapshot set aside, corrupt files refused', () => {
    it('REQ-S36 / REQ-S37 / REQ-S54 / REQ-S27 / REQ-S53 / REQ-S39: every call of FileStorage gives, tells and leaves on the disk what the spec says', async () => {
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            600,
            fc.asyncProperty(fileHistories({ weights: [1, 6, 5, 3, 1, 3], max: 14 }), async (h) => withDir('snapval', (root) => runHistory('REQ-S36 / REQ-S37 / REQ-S54 / REQ-S27 / REQ-S53 / REQ-S39', root, h, { tally }))),
        );
        cameUp(tally, ['save: snapshot of <unit> at N is beyond', 'save: snapshot of <unit> at N is before', 'save: snapshot of <unit> at N is older', 'save: value, log shortened', 'load: value with tail', 'load: value + notice', 'load: corrupt snapshot', 'load: corrupt log', 'append: corrupt snapshot', 'save: snapshot of <unit> has no valid', 'append: entry for <unit> has no valid']);
    });

    it('REQ-S54 / 06 §5: MemoryStorage refuses a revision that is none, and a snapshot older than the stored one, as the table says', async () => {
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(histories({ restores: false, backslash: false }), async ({ ids, bad, ops }) => {
                const model = new MemoryModel();
                const m = new MemoryStorage();
                for (const [i, op] of ops.entries()) {
                    const c = callOf(op, ids, bad, model);
                    const want = modelOutcome(model, c);
                    const got = await onMemory(m, c);
                    holds(agrees(got, want), 'REQ-S54 / 06 §5', () => `call ${i} ${c.kind}(${show(c.unit, 80)}, ${show(c.snapshot ?? c.entry ?? '', 300)}): MemoryStorage ${JSON.stringify(got).slice(0, 400)}; the table: ${JSON.stringify(want).slice(0, 400)}`);
                }
            }),
        );
    });
});
