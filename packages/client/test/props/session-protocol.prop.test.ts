/**
 * The session's protocol rules, five single-bug families (07 §4 to §6):
 *
 * - resend-base (R1P-1), P1, 07 REQ-C10 / REQ-C33, 08 INV-1, INV-13: an in-flight changeset that remote entries rewrote is
 *   sent again after a reconnect with its current operations and the revision the session has; with edits both ways and
 *   cuts at any point, the session comes back in step within the back-off (no ack timeout needed), and never resyncs for
 *   a reason INV-13 does not expect (no `diverged`, `protocol`, `conflict`, `apply-failed`).
 * - fatal-error (R1P-11), P2, 05 §error codes / 07 REQ-C29: VERSION, AUTH, NOT_FOUND stop the session whatever `fatal`
 *   says: it ends closed, says `stopped` with the code, and connects no more.
 * - stray-frame (R1P-15), P3, 07 REQ-C9 / INV-13: an ack or a reject for a changeset already settled is ignored: no resync.
 * - state-machine (R1P-16), P4, 07 §4 / REQ-C9: while a hello for a snapshot is on its way, the frames of the abandoned
 *   conversation are ignored (no commit is applied while resyncing), and the session is live only on an open connection
 *   whose last hello was answered.
 * - transport-close (R2P-16), P4 / P5, 07 §4: a connection that broke during a catch-up (in slices), or whose send threw
 *   (the resend of the changeset in flight after a catch-up among them: P5 makes the n-th frame A sends throw), never
 *   leaves the session live on it: `live` is never emitted on a connection A closed itself or that was closed before the
 *   host's current entry into A began (one closed from inside a step is heard after the step, REQ-C68).
 *
 * Generator: user edits, remote edits of a second session (cell writes, row and column inserts that rewrite the
 * changeset in flight), frames delivered either way, timers fired, cuts at any point, catch-ups in slices or not; P2
 * adds the stop codes, P3 duplicated answers, P4 editor failures and PROTOCOL errors (resyncs on the same connection and
 * new ones).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { doStep, planArb, play, verdict, type Weights } from './drive';
import { SITES, World } from './world';

const SEED = propsSeed(20271204);
/** the resync reasons INV-13 expects in worlds without failures: none of these */
const UNEXPECTED = ['diverged', 'protocol', 'conflict', 'apply-failed', 'undeliverable', 'too-much-work'];
const BACKOFF = { minMs: 250, maxMs: 1_000 };

describe('session protocol', () => {
    it('P1: an in-flight changeset is resent after a reconnect as remote entries rewrote it, and the session is back in step within the back-off', async () => {
        const weights: Weights = { edit: 6, up: 4, down: 5, tasks: 3, peer: 5, cut: 3, fire: 1, advance: 1 };
        await checkAsync(SEED, 3000, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 4, max: 30 }, hooks: { max: 0 }, schedules: ['deferred', 'sync'] }), async (plan) => {
            // healed in 1 s steps for 20 s: past the back-off (1 s at most), short of the ack timeout (60 s) and the silence (45 s)
            const p = await play({ ...plan, peer: true, offThrows: false, dirty: 'ok', wrap: undefined }, { backoff: BACKOFF, healRounds: 20, healMs: 1_000 });
            const bad = p.w.resyncReasons.filter((r) => UNEXPECTED.includes(r));
            holds(bad.length === 0, 'INV-13,REQ-C10,REQ-C33', () => `resynced for ${show(bad)}`);
            verdict(p, { accounts: 'INV-10', step: 'REQ-C10,REQ-C33,INV-1', phases: 'REQ-C9' });
        }));
    }, 120_000);

    it('P2: VERSION, AUTH and NOT_FOUND stop the session whatever `fatal` says', async () => {
        const weights: Weights = { edit: 4, up: 3, down: 4, tasks: 2, peer: 2, cut: 1, fire: 1 };
        await checkAsync(SEED + 1, 1000, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 2, max: 16 }, hooks: { max: 0 }, extras: false }), fc.constantFrom('VERSION', 'AUTH', 'NOT_FOUND'), async (plan, code) => {
            const w = new World({ schedule: plan.schedule, peer: plan.peer });
            await w.begin();
            for (const s of plan.steps) await doStep(w, s);
            await w.heal(20, true, true, 1_000);
            if (w.session.phase === 'closed' || !w.linkA()?.alive) return w.finish();
            await doStep(w, { k: 'stopCode', code });
            const connects = w.observations.filter((o) => o.name === 'connect' && o.detail === 'pre').length;
            await w.heal(20, true, true, 16_000);
            const after = w.observations.filter((o) => o.name === 'connect' && o.detail === 'pre').length;
            const phase: string = (w.session as { phase: string }).phase;
            const stopped = w.views[1].stopped.map((x) => x.code);
            await w.finish();
            holds(phase === 'closed', 'REQ-C29,REQ-P15', () => `after ${code} the session is ${phase}`);
            holds(stopped.length === 1 && stopped[0] === code, 'REQ-C29', () => `stopped events ${show(stopped)} after ${code}`);
            holds(after === connects, 'REQ-C29', () => `${after - connects} connection(s) made after ${code}`);
            holds(w.accounts() === null, 'INV-10,REQ-C29', () => `${w.accounts()}`);
        }));
    }, 120_000);

    it('P3: an ack or a reject for a changeset already settled is ignored', async () => {
        const weights: Weights = { edit: 5, up: 4, down: 5, tasks: 3, peer: 2, dup: 4, reject: 1, fire: 1 };
        await checkAsync(SEED + 2, 2000, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 4, max: 30 }, hooks: { max: 0 }, extras: false }), async (plan) => {
            const p = await play({ ...plan, peer: true }, { backoff: BACKOFF });
            const bad = p.w.resyncReasons.filter((r) => UNEXPECTED.includes(r));
            holds(bad.length === 0, 'INV-13,REQ-C9', () => `resynced for ${show(bad)}`);
            verdict(p, { accounts: 'INV-10', step: 'INV-1' });
        }));
    }, 120_000);

    it('P4: the frames of an abandoned conversation are ignored, and the session is live only on an open connection that answered its hello', async () => {
        const weights: Weights = { edit: 5, up: 4, down: 5, tasks: 3, peer: 4, cut: 2, fail: 2, protocol: 2, fire: 2, advance: 1, reject: 1 };
        await checkAsync(SEED + 3, 3000, fc.asyncProperty(planArb(weights, SITES, ['deliver', 'cut', 'throw', 'getters'], { steps: { min: 4, max: 30 }, hooks: { max: 1 } }), async (plan) => {
            const p = await play({ ...plan, peer: true }, { backoff: BACKOFF });
            verdict(p, { phases: 'REQ-C9,REQ-C68', accounts: 'INV-10', step: 'INV-1', left: 'REQ-C55' });
        }));
    }, 120_000);

    it('P5: a send that throws (the resend after a catch-up among them) never leaves the session live on that connection', async () => {
        // a changeset in flight when the connection breaks, remote edits meanwhile, and after each cut the k-th frame A sends
        // throws (07 §1.1: before it hands anything over), whenever it is sent: in a step or while the world heals
        const weights: Weights = { edit: 5, up: 4, down: 5, tasks: 3, peer: 4, cut: 3, fire: 2, advance: 1 };
        await checkAsync(SEED + 4, 2000, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 4, max: 24 }, hooks: { max: 0 }, extras: false }), fc.integer({ min: 1, max: 3 }), fc.boolean(), async (plan, k, slices) => {
            const w = new World({ schedule: plan.schedule, peer: true, backoff: BACKOFF, slices });
            let armed = 0;
            // white-box: the world's own hook point, wrapped (the plan's hooks stop while the world heals; this one does not)
            const at = w.at.bind(w);
            w.at = (site, pos) => {
                at(site, pos);
                if (site === 'wire.send' && pos === 'pre' && armed > 0 && --armed === 0) throw new Error('the connection is gone (the property)');
            };
            await w.begin();
            for (const s of plan.steps) {
                if (s.k === 'cut') armed = k;
                await doStep(w, s);
            }
            const healed = await w.heal(20, true, true, 1_000);
            const open = w.session.phase !== 'closed';
            const step = healed && open ? await w.inStep() : null;
            await w.finish();
            verdict({ w, healed, open, step, presence: null }, { phases: 'REQ-C9,REQ-C68', accounts: 'INV-10', step: 'INV-1' });
        }));
    }, 120_000);
});
