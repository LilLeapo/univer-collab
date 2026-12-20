/**
 * Long-running sweep for `pnpm fuzz` (project "fuzz"). FUZZ_RUNS defaults to one million cases here; 40 % of them
 * use the wide vocabulary of the generators (R3T-8).
 */
import { describe, expect, it } from 'vitest';
import { fuzzTp1 } from '../../testkit/src/fuzz';
import type { GenOptions } from '../../testkit/src/gen';

const RUNS = Number(process.env.FUZZ_RUNS ?? 1_000_000);
const SEED = Number(process.env.FUZZ_SEED ?? Date.now() % 2 ** 31);
const CHUNK = 20_000;

describe(`TP1 sweep (seed ${SEED})`, () => {
    const groups: [string, number, number, GenOptions | undefined][] = [
        ['pairs', 0.3, 1, undefined],
        ['sequences', 0.3, 6, undefined],
        ['wide pairs', 0.2, 1, { wide: true }],
        ['wide sequences', 0.2, 6, { wide: true }],
    ];
    for (const [name, share, maxLen, gen] of groups) {
        const total = Math.ceil(RUNS * share);
        it(`${name}: ${total} cases`, async () => {
            let cases = 0;
            let converged = 0;
            let conflicts = 0;
            for (let done = 0; done < total; done += CHUNK) {
                const seed = (SEED + maxLen + (gen ? 1_000_003 : 0) + done * 7919) >>> 0;
                const { stats, failure } = fuzzTp1({ seed, runs: Math.min(CHUNK, total - done), maxLen, gen });
                expect(failure, failure ? `seed=${failure.seed} ${failure.reason}\nA=${JSON.stringify(failure.a)}\nB=${JSON.stringify(failure.b)}\n${failure.file}` : '').toBeUndefined();
                cases += stats.cases;
                converged += stats.converged;
                conflicts += stats.conflicts;
                // let the test runner breathe: a long synchronous loop starves its worker channel
                await new Promise((resolve) => setImmediate(resolve));
            }
            // eslint-disable-next-line no-console
            console.log(`[fuzz ${name}] seed=${SEED} cases=${cases} converged=${converged} conflicts=${conflicts}`);
            expect(cases).toBeGreaterThan(total * 0.9);
        });
    }
});
