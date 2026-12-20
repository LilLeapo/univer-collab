/**
 * Round 10 of the protocol review, the simulation's own checks (record docs/reviews/2026-12-09-r10-triage-protocol.md,
 * R10P-B7):
 *
 * - SB8 (reviewer B's sabotage: `unconfirmed()` leaves the changeset sent and not answered out of `uncertain`): no stop
 *   of the simulation reached that branch (its stops came only after a reject), so the checker could not see it (10
 *   LIM-74). `stopsInFlight` (K31) stops sessions with such a changeset, their connection cut first half the time; with
 *   the accounting (INV-10) every one of those changesets is in the history or reported, once.
 * - K04 (reviewer B's mutant): a session that stops on a fatal error fails the run.
 */
import { describe, expect, it } from 'vitest';
import { modelKit, simulate } from '../src/sim';

const RUNS = Number(process.env.SIM_RUNS ?? 40);
/** no removals: they take a mark away with what they remove (the accounting's condition) */
const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };

describe('R10P-B7: the simulation stops sessions with a changeset in flight (K31), and the accounting sees what they report', () => {
    it(`INV-10 with stops in flight, ${RUNS} runs: every edit in the history or reported once; the uncertain branch is reached`, async () => {
        let stops = 0;
        let uncertain = 0;
        for (let seed = 1; seed <= RUNS; seed++) {
            // round 13 (R13P-B6): a stopped session is replaced, so the run keeps three replicas to compare (without it, a
            // replica that dropped every 7th remote operation was found in 4 of 40 runs of this profile; `sim.r13.test.ts`)
            const r = await simulate({ seed: 10_000 + seed, steps: 300, clients: 3, accounting: true, stopsInFlight: 0.03, uncertain: true, gen, replaceStopped: true });
            stops += r.stops;
            uncertain += r.uncertain;
        }
        expect(stops).toBeGreaterThan(RUNS / 2);
        expect(uncertain, 'changesets reported as uncertain at a stop').toBeGreaterThan(0);
    }, 300_000);
});

describe('K04: a session that stops on a fatal error fails the run', () => {
    it('a client whose editor cannot load the first snapshot (LOAD_FAILED)', async () => {
        const base = modelKit({ weights: { opaque: 0, exclusive: 1 } }, false);
        const kit = {
            client: (name: string, i: number) => {
                const parts = base.client(name, i);
                if (i === 0) {
                    (parts.editor as unknown as { load: () => void }).load = () => {
                        throw new Error('this editor cannot load');
                    };
                }
                return parts;
            },
        };
        await expect(simulate({ seed: 7, steps: 40, clients: 2, kit })).rejects.toThrow(/c0 stopped/);
    });
});
