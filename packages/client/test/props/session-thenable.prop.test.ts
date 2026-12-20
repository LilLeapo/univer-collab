/**
 * Family thenable (R19P-B5): what the editor's flush hands over may be a thenable (instead of the list, or among its
 * elements). The session never calls into it in the middle of its work: such values are noted, and 05 REQ-P57's rule
 * (attach a handler, so that a rejection is never left unhandled) is applied at the end of the step.
 *
 * - TH1, 07 REQ-C69 / REQ-C86, 05 REQ-P57 / REQ-P60: when a final flush (a stop's, or a snapshot welcome's) hands over a
 *   thenable, its `then` is called only after the step's own work: never before the editor's load that the same
 *   snapshot welcome makes; it is called (the rejection handled) by the end of the step; no rejection is left
 *   unhandled; every account of the edits the session could take holds, and a healed session is in step.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { planArb, play, verdict, type Weights } from './drive';
import { SITES } from './world';

const SEED = propsSeed(20271213);

describe('session thenable', () => {
    it('TH1: a thenable a final flush hands over is called into only at the end of the step, after the load', async () => {
        const weights: Weights = { edit: 6, up: 4, down: 5, tasks: 3, peer: 2, protocol: 3, fail: 2, reject: 1, close: 1, fatal: 1, fire: 1 };
        await checkAsync(SEED, 2000, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 3, max: 26 }, hooks: { max: 0 }, extras: false }), fc.constantFrom<'result' | 'element'>('result', 'element'), fc.integer({ min: 1, max: 3 }), async (plan, kind, from) => {
            const unhandled: unknown[] = [];
            const catcher = (e: unknown) => void unhandled.push(e);
            process.on('unhandledRejection', catcher);
            let p;
            try {
                p = await play(plan, {
                    optionsHook: (o) => {
                        const ed = o.editor as unknown as { thenables: unknown; note: (what: string) => void };
                        ed.thenables = { kind, from };
                        return o;
                    },
                });
                await new Promise<void>((r) => setImmediate(r));
            } finally {
                process.off('unhandledRejection', catcher);
            }
            const w = p.w;
            const events = w.thenLog;
            for (const [i, e] of events.entries()) {
                if (!e.what.startsWith('handed')) continue;
                const id = e.what.slice('handed '.length);
                const load = events.findIndex((x, j) => j > i && x.what === 'load' && x.entry === e.entry);
                const thens = events.map((x, j) => (x.what === `then ${id}` ? j : -1)).filter((j) => j >= 0);
                if (load >= 0) for (const j of thens) holds(j > load, 'REQ-C69,REQ-P60', () => `the thenable of final flush ${id} was called into before the load of its snapshot welcome (${show(events.slice(i, load + 1).map((x) => x.what))})`);
            }
            holds(unhandled.length === 0, 'REQ-P57', () => `${unhandled.length} rejection(s) left unhandled`);
            verdict(p, { accounts: 'INV-10,REQ-C69', escapes: 'REQ-C107', step: 'INV-1' });
        }));
    }, 120_000);
});
