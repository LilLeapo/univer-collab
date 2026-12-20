/**
 * Round 17 of the protocol review (docs/reviews/2026-12-12-r17-triage-protocol.md), reviewer B's surviving mutant S05 of
 * the simulation: its check after a fatal frame (`fatalStops`, round 16) asks two things, that the session is `closed`
 * and that it emitted exactly one `stopped` event (07 §1.3, REQ-C55: a fatal error is followed by `stopped`, also when
 * there is nothing to report). S05 dropped the second half, and no test told: reviewer B's code mutant CM1 (a fatal stop
 * with nothing to report emits no `stopped`) was still found, but by another check ("did not come to rest"), so the
 * second half looked redundant. It is what names the fault: here the sabotage is CM1, and the run must fail on it.
 */
import type { SimOptions } from '../src/sim';
import { describe, expect, it } from 'vitest';
import { Session } from '../../client/src/index';
import { simulate } from '../src/sim';

const RUNS = Number(process.env.SIM_RUNS ?? 40);
/** sim.r16.test.ts's profile K38: stops of both kinds, the replacement, repeats and lagging closes */
const gen = { weights: { 'rows.remove': 0, 'cols.remove': 0, 'sheet.remove': 0, opaque: 0, exclusive: 1 } };
const K38 = (seed: number): SimOptions => ({ seed, steps: 300, clients: 3, accounting: true, reentry: 0.3, fragile: 0.03, stopsInFlight: 0.02, fatalStops: 0.03, uncertain: true, replaceStopped: true, lagging: true, weights: { replayUp: 3, replayDown: 3 }, gen });
const turn = () => new Promise((r) => setImmediate(r));

type Emit = (this: Session, event: string, info: unknown) => void;
type Lost = { code?: string; discarded: unknown[]; uncertain: unknown[] };
const P = Session.prototype as unknown as { emit: Emit };

describe("S05 (reviewer B's survivor of the simulation) / 07 §1.3, REQ-C55: a fatal frame stops the session with one `stopped` event", () => {
    it('a fatal stop with nothing to report that emits no `stopped` (B\'s CM1) fails the run on that check', async () => {
        const orig = P.emit;
        P.emit = function (this: Session, event: string, info: unknown) {
            const l = info as Lost;
            if (event === 'stopped' && l.code !== 'CLOSED' && l.discarded.length === 0 && l.uncertain.length === 0) return;
            orig.call(this, event, info);
        };
        let failed = 0;
        let named = 0;
        let first = '';
        try {
            for (let s = 1; s <= RUNS; s++) {
                try {
                    await simulate(K38(210_000 + s));
                } catch (e) {
                    const msg = String((e as Error).message);
                    failed++;
                    first ||= msg.slice(0, 200);
                    if (/was sent a fatal frame and is closed, with 0 stopped event\(s\)/.test(msg)) named++;
                }
                if (s % 10 === 0) await turn();
            }
        } finally {
            P.emit = orig;
        }
        console.log(`S05: no stopped after a fatal stop with nothing to report, ${failed}/${RUNS} runs failed, ${named} on the check of the stop: ${first}`);
        expect(failed).toBeGreaterThan(0);
        expect(named, 'every run that failed failed on the check of the fatal stop').toBe(failed);
    }, 600_000);
});
