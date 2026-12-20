/**
 * The seeds of reviewer B's eighth-round property (record 2026-12-09-impl-r8-adapters-b) as fixed cases of the property
 * driver (testkit `engine-sim.ts` `runModel`, `engine-more.ts` for the `engineMix` model), with the oracle of 04
 * REQ-AD111: every client against every other one with no excuse, and against a fresh Univer with only the outcomes a
 * limitation names. Each is one run of 2 clients unless the table gives 3 (the property's runs alternate 2 and 3), the
 * way B replayed it alone (B's group seed = its R8_SEED + the group's index x 1000 + the run's index; the models of
 * `engine-user.ts` draw alike in both drivers).
 *
 *  - 803000 (arrays, 120 steps; R8A-B1): two clients write arrays that cross, each blocks the other's;
 *  - 902014 (structure; R8A-B1): `#SPILL!` on one client, the spill on the other;
 *  - 953026 (arrays; R8A-B6): a value written over the second of two crossing arrays, the first array's old spill kept;
 *  - 961026, 921022 (engineMix; R8A-B2, ASM-AD55): an orphan member under a blocked array, a typed empty text on one
 *    client only;
 *  - 951024 (cycles, each step 4 ms apart; R8A-B7): circular formulas that show other values on one client.
 *
 * R8_SEEDS_LOG=1 prints what failed. B's seeds 630045 and 640060 come from B's own simulation (`p04b-sim`, its user
 * `user3.ts`), not from this driver: they are replayed with B's probe (the record, §14).
 */
import { describe, expect, it } from 'vitest';
import type { AnyModel } from '../../testkit/src/engine-more';
import { runModel } from '../../testkit/src/engine-sim';

const LOG = process.env.R8_SEEDS_LOG === '1';

/** [finding, model, seed, steps, pace, clients] */
const SEEDS: Array<[string, AnyModel, number, number, number, number?]> = [
    ['R8A-B1', 'arrays', 803000, 120, 0],
    ['R8A-B1', 'structure', 902014, 200, 0],
    ['R8A-B6', 'arrays', 953026, 200, 0],
    ['R8A-B2', 'engineMix', 961026, 200, 0],
    ['R8A-B2', 'engineMix', 921022, 200, 0],
    ['R8A-B7', 'cycles', 951024, 200, 4],
    // the round-8 property's engineMix group (seed 71800 on), each failing while the fix was made (the record, §2)
    ['R8A-B5 / ASM-AD57', 'engineMix', 71805, 200, 0],
    ['REQ-AD113', 'engineMix', 71802, 200, 0],
    ['REQ-AD113', 'engineMix', 71801, 200, 0, 3],
    ['REQ-AD113', 'engineMix', 71812, 200, 0],
    ['REQ-AD113', 'engineMix', 71819, 200, 0, 3],
    ['R9A-A8 / REQ-AD124', 'engineMix', 71830, 200, 0],
    ['REQ-AD113', 'engineMix', 71838, 200, 0],
];

/**
 * Known, not fixed (the record §8; the hand-back report lists them first). `clients`: the clients still show
 * different things; `fresh`: they agree, and show other than a fresh Univer. None since round 9 (R9A-A8): every client
 * at rest shows the stable result of its model (REQ-AD124).
 *  - 71830 (clients until round 9): a formula cell kept an empty text, an error or another array's outcome on one client.
 * 921022 and 71838 were `fresh` until the put-back of REQ-AD113 item 5 (the round-8 record §17; that rule retired in
 * round 9): a spilled value where the ranges of a spilled and a blocked array cross was missing on every client.
 */
const KNOWN: Record<number, 'clients' | 'fresh'> = {};

const between = (l: string) => /^c\d+~c\d+ /.test(l) || l.startsWith('sim:') || l.includes('did not come to rest');

describe('REQ-AD111: reviewer B\'s seeds, every client shows what every other one and a fresh Univer show', () => {
    for (const [finding, model, seed, steps, pace, clients] of SEEDS) {
        const runs = new Map<number, Promise<{ failed: string[]; limited: string[] }>>();
        const run = () => {
            let r = runs.get(seed);
            if (!r) {
                r = runModel(model, [model], seed, new Map(), { runs: 1, steps, pace, clients }).then(([o]) => o!);
                runs.set(seed, r);
            }
            return r;
        };
        const known = KNOWN[seed];
        const label = `${finding}: ${model} seed ${seed} (${steps} steps${pace ? `, ${pace} ms a step` : ''}${clients ? `, ${clients} clients` : ''})`;
        (known === 'clients' ? it.fails : it)(`${label}: the clients show the same${known === 'clients' ? ' [known: they do not]' : ''}`, async () => {
            const o = await run();
            if (LOG && o.failed.length) console.log(`seed ${seed}: ${o.failed.join('\n    ')}`);
            if (LOG && o.limited.length) console.log(`seed ${seed} limited: ${o.limited.slice(0, 8).join('\n    ')}`);
            expect(o.failed.filter(between)).toEqual([]);
        });
        (known ? it.fails : it)(`${label}: each shows what a fresh Univer shows${known ? ' [known: not]' : ''}`, async () => {
            const o = await run();
            expect(o.failed).toEqual([]);
        });
    }
});
