/**
 * Round 12 of the protocol review, the simulation's own checks (record docs/reviews/2026-12-09-r12-triage-protocol.md,
 * reviewer B's doubt QB6): a replica that loses or doubles a remote operation (B's `s1c-power` sabotage of
 * `ModelEditor.prototype.apply`) was found in 183 of 300 runs without editors that fail, 69 with them (`fragile`), and in
 * none of 25 of the wide profile. Two of the ways it hid:
 *
 * - a reload put the replica right again before the end of the run, where INV-C1 was checked. The simulation now also
 *   checks, at every remote `commit` of a replica that holds nothing unconfirmed, that it equals the server's state at that
 *   revision (07 §1.3: the commit of a remote entry comes after the editor applied it);
 * - with `fragile`, every `apply-failed` passed as the failure the scheduler made, also the one of a doubled operation that
 *   no longer applies. Now only a resync that names the simulated failure passes (INV-13).
 *
 * The sabotage restarts its count for every run, so each run is the same every time.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ModelEditor } from '../../client/src/index';
import { simulate } from '../src/sim';
import type { SimOptions } from '../src/sim';

/** no removals: they take a mark away with what they remove (the accounting's condition) */
const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };
const E = ModelEditor.prototype as unknown as { apply: (this: ModelEditor, ...a: unknown[]) => void };
const real = E.apply;
afterEach(() => {
    E.apply = real;
});

/** every 7th `apply` of a run skipped (`skip`) or done twice (`twice`); the runs' messages, failed or not */
async function sabotaged(kind: 'skip' | 'twice', opts: (seed: number) => SimOptions, seeds: number): Promise<string[]> {
    const failures: string[] = [];
    for (let seed = 1; seed <= seeds; seed++) {
        let n = 0;
        E.apply = function (this: ModelEditor, ...a: unknown[]) {
            n++;
            if (kind === 'skip' && n % 7 === 0) return;
            real.apply(this, a);
            if (kind === 'twice' && n % 7 === 0) real.apply(this, a);
        };
        try {
            await simulate(opts(seed));
        } catch (e) {
            failures.push((e as Error).message);
        } finally {
            E.apply = real;
        }
    }
    return failures;
}

describe('QB6: the simulation sees a replica that lost or doubled a remote operation, in the project\'s profiles', () => {
    it('a skipped apply, with pump() inside events and editors that fail (K33\'s profile): found right after it happened', async () => {
        const failures = await sabotaged('skip', (seed) => ({ seed: 88_000 + seed, steps: 300, clients: 3, accounting: true, reentry: 0.3, fragile: 0.03, gen }), 20);
        expect(failures.some((m) => /differs from the server at revision \d+, right after applying it \(INV-C1\)/.test(m)), failures.join('\n')).toBe(true);
    }, 120_000);

    it('a doubled apply that no longer applies, in K33\'s profile: no failure the scheduler made (INV-13)', async () => {
        const failures = await sabotaged('twice', (seed) => ({ seed: 88_000 + seed, steps: 300, clients: 3, accounting: true, reentry: 0.3, fragile: 0.03, gen }), 12);
        expect(failures.some((m) => /had to reload for a reason that should not happen \(INV-13\): apply-failed/.test(m)), failures.join('\n')).toBe(true);
    }, 120_000);

    it('without the sabotage the same runs pass', async () => {
        for (let seed = 1; seed <= 5; seed++) {
            await simulate({ seed: 88_000 + seed, steps: 300, clients: 3, accounting: true, reentry: 0.3, fragile: 0.03, gen });
            await simulate({ seed: 88_000 + seed, steps: 300, clients: 3, fragile: 0.03, gen });
        }
    }, 120_000);
});
