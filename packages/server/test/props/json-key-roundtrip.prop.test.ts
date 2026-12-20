/**
 * Family json-key-roundtrip (R4T-F2@storage, R6S-own1, LIM-50@storage, R9SA-4): a text with a key that holds a
 * backslash is neither written nor parsed (REQ-S67: what is written is refused, nothing written; a snapshot or a line put
 * back with one, spelled `\\` or `\`, fails the load untouched, without the mark of REQ-S57); a text that is
 * parsed is taken only when it gives itself back as the storage writes it (REQ-S64: the revision first, REQ-S53), so every
 * entry acknowledged loads again, keys that are indexes and values with backslashes included; both storages alike
 * (06 §5, REQ-S115).
 *
 * Histories of one document on `FileStorage` (as in snapshot-validation, with keys with a backslash in a third of the
 * writes, at the top, nested or in an array, and files put back whose texts are the storage's own, keyed both ways, not
 * written back, or with index keys), and histories of two documents on `MemoryStorage` with copies put back by
 * `restore` (snapshots and lines of every kind, with and without the revision of the copy).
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

const SEED = propsSeed(20270101);

const IDS_FILE = 'REQ-S67 / REQ-S64 / REQ-S53 / LIM-50';

describe('json-key-roundtrip: keys with a backslash neither written nor parsed, texts taken only when they give themselves back', () => {
    it(`${IDS_FILE}: FileStorage refuses to write a key with a backslash, refuses a load of one untouched, and loads every entry it acknowledged`, async () => {
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            600,
            fc.asyncProperty(
                fileHistories({
                    backslashWeight: 5,
                    hostile: false,
                    weights: [1, 6, 3, 3, 1, 3],
                    snapKinds: fc.constantFrom('good', 'good', 'keyed', 'keyed-u005c', 'not-back'),
                    lineKinds: fc.constantFrom('good', 'keyed', 'keyed-u005c', 'not-back', 'index-key'),
                    max: 14,
                }),
                async (h) => withDir('keys', (root) => runHistory(IDS_FILE, root, h, { tally })),
            ),
        );
        cameUp(tally, [
            'create: the snapshot of <unit> has a key with a backslash',
            'append: the entry of <unit> at revision N has a key with a backslash',
            'save: the snapshot of <unit> has a key with a backslash',
            'load: the snapshot of <unit> has a key with a backslash',
            'load: the snapshot of <unit> cannot be read back',
            'load: the line of <unit> log of <unit> at byte N has a key',
            'load: the line of <unit> log of <unit> at byte N cannot be read',
            'load: value',
        ]);
    });

    it('REQ-S67 / REQ-S64 / 06 §5 / REQ-S115: MemoryStorage does the same, for what is written and for what restore puts back', async () => {
        await checkAsync(
            SEED + 1,
            600,
            fc.asyncProperty(histories({ restores: true, backslash: true, hostile: false }), async ({ ids, bad, ops }) => {
                const model = new MemoryModel();
                const m = new MemoryStorage();
                for (const [i, op] of ops.entries()) {
                    const c = callOf(op, ids, bad, model);
                    const want = modelOutcome(model, c);
                    const got = await onMemory(m, c);
                    holds(agrees(got, want), 'REQ-S67 / REQ-S64 / 06 §5 / REQ-S115', () => `call ${i} ${c.kind}(${show(c.unit, 80)}, ${show(c.snapshot ?? c.entry ?? c.copy ?? '', 400)}): MemoryStorage ${JSON.stringify(got).slice(0, 400)}; the table: ${JSON.stringify(want).slice(0, 400)}`);
                }
            }),
        );
    });
});
