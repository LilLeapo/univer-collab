/**
 * Round 13 of the protocol review, R13P-B6 (record docs/reviews/2026-12-10-r13-triage-protocol.md): the simulation's stops
 * made its runs short. `stopsInFlight` (K31) stops a session with a changeset in flight; three clients became one or two for
 * most of a run, and a replica that dropped every 7th remote operation (reviewer B's sabotage, `s3-factors`) was found in
 * 0 of 60 runs of K33 with `stopsInFlight` .04 (20 of 60 without the stops). A stopped session is now replaced
 * (`replaceStopped`), and the profile the project runs with stops in flight (`sim.r10.test.ts`) sets it. Measured here:
 * that profile, with and without the replacement, against the sabotage.
 */
import type { SimOptions } from '../src/sim';
import { describe, expect, it } from 'vitest';
import { ModelEditor } from '../../client/src/index';
import { simulate } from '../src/sim';

const RUNS = Number(process.env.SIM_RUNS ?? 40);
/** no removals: they take a mark away with what they remove (the accounting's condition) */
const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };
const E = ModelEditor.prototype as unknown as { apply: (this: ModelEditor, ...a: unknown[]) => void };
const turn = () => new Promise((r) => setImmediate(r));

/** sim.r10's profile (K31), and K33's with stops in flight (reviewer B's blind one) */
const K31 = (seed: number, extra: Partial<SimOptions> = {}): SimOptions => ({ seed, steps: 300, clients: 3, accounting: true, stopsInFlight: 0.03, uncertain: true, gen, ...extra });
const K33S = (seed: number, extra: Partial<SimOptions> = {}): SimOptions => ({ seed, steps: 300, clients: 3, accounting: true, reentry: 0.3, fragile: 0.03, stopsInFlight: 0.04, uncertain: true, gen, ...extra });

/** runs of `profile` that fail while every 7th apply of a remote entry's operations is dropped */
async function found(profile: (seed: number) => SimOptions, from: number): Promise<{ failed: number; stops: number }> {
    const real = E.apply;
    let failed = 0;
    let stops = 0;
    for (let s = 1; s <= RUNS; s++) {
        let n = 0;
        E.apply = function (this: ModelEditor, ...a: unknown[]) {
            if (++n % 7 === 0) return;
            real.apply(this, a);
        };
        try {
            stops += (await simulate(profile(from + s))).stops;
        } catch {
            failed++;
        } finally {
            E.apply = real;
        }
        if (s % 10 === 0) await turn();
    }
    return { failed, stops };
}

describe('R13P-B6: a profile with stops in flight finds a replica that drops remote operations', () => {
    it(`sim.r10's profile (K31) with the replacement, ${RUNS} runs: the sabotage is found in a fifth of them at least`, async () => {
        const without = await found((s) => K31(s), 130_000);
        const withIt = await found((s) => K31(s, { replaceStopped: true }), 130_000);
        console.log(`R13P-B6: K31 without replacement ${without.failed}/${RUNS}, with it ${withIt.failed}/${RUNS}`);
        expect(withIt.failed).toBeGreaterThanOrEqual(RUNS / 5);
    }, 600_000);

    // K33 alone finds it in 30 of 100 runs (seeds 88 001 on), K33 with the stops in 0, with the replacement in 14: a stopped
    // replica's history is cut short, and its replacement starts from a snapshot (`.review-scratch/r13-protocol-fix/logs/b6-rates.log`)
    it(`K33 with stops in flight .04 (B's blind profile) and the replacement, ${RUNS} runs: found in a tenth of them at least`, async () => {
        const without = await found((s) => K33S(s), 140_000);
        const withIt = await found((s) => K33S(s, { replaceStopped: true }), 140_000);
        console.log(`R13P-B6: K33 + stopsInFlight .04 without replacement ${without.failed}/${RUNS}, with it ${withIt.failed}/${RUNS}`);
        expect(withIt.failed).toBeGreaterThanOrEqual(RUNS / 10);
    }, 600_000);

    it(`without the sabotage, ${RUNS} runs of each profile with the replacement pass (INV-C1 of every live replica, INV-10, INV-13)`, async () => {
        let stops = 0;
        for (let s = 1; s <= RUNS; s++) {
            const r = await simulate(K31(150_000 + s, { replaceStopped: true }));
            stops += r.stops;
            await simulate(K33S(160_000 + s, { replaceStopped: true }));
            if (s % 10 === 0) await turn();
        }
        expect(stops).toBeGreaterThan(RUNS / 2);
    }, 600_000);
});
