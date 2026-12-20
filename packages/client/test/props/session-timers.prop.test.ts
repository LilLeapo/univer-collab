/**
 * The session's timers, two single-bug families (backoff R2P-7, clock R2P-15):
 *
 * - T1, 07 REQ-C34 / REQ-C102, 05 UNAVAILABLE (R2P-7): a server that answers every changeset with UNAVAILABLE (its
 *   storage is down) for as many connections as the generator likes never makes the session give the changeset up: the
 *   fault is the server's, the send is not counted; once the storage is back, every edit is committed.
 * - T2, 07 REQ-C12 / REQ-C61 / REQ-C11 (R2P-7): connections that fail right after their welcome make the reconnect back-off
 *   grow (the first reconnect at once, each later delay longer than the one before until `maxMs`): a welcome alone does
 *   not reset it; one that stayed up for two heartbeat intervals does (the next delay is the first one again).
 * - T3, 07 REQ-C11 / REQ-C37 (R2P-15): a connection whose frames are delivered promptly is never given up, however late
 *   the host fires the session's timers (time jumps of up to 40 s between them): silence is measured from the ping that
 *   is not answered, not from the last frame.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { World } from './world';

const SEED = propsSeed(20271206);
const connects = (w: World) => w.observations.filter((o) => o.name === 'connect' && o.detail === 'pre').length;

describe('session timers', () => {
    it('T1: UNAVAILABLE answers never make the session give a changeset up, and the edits are committed once the server is back', async () => {
        await checkAsync(SEED, 300, fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 4, max: 9 }), fc.boolean(), async (edits, outages, peer) => {
            const w = new World({ peer, backoff: { minMs: 250, maxMs: 2_000 } });
            await w.begin();
            for (let i = 0; i < edits; i++) w.edit();
            w.runTasks();
            for (let i = 0; i < outages; i++) {
                // the server drops the changeset and says its storage is down; the session reconnects after its back-off
                const link = w.linkA();
                if (link) {
                    const at = link.up.findIndex((raw) => raw.startsWith('{"type":"submit"'));
                    if (at >= 0) link.up.splice(at, 1);
                    await w.frame(JSON.stringify({ type: 'error', code: 'UNAVAILABLE', msg: 'the storage is down (the property)', fatal: false }));
                }
                // until the changeset is sent again: what comes before it goes to the server, the changeset itself never does
                for (let j = 0; j < 8 && !(w.linkA()?.up.some((raw) => raw.startsWith('{"type":"submit"'))); j++) {
                    await w.advance(500);
                    for (const l of w.net.live('A')) while (l.down.length > 0) await w.down(1);
                    for (let l = w.linkA(); l && l.up.length > 0 && !l.up[0]!.startsWith('{"type":"submit"'); l = w.linkA()) if (!(await w.net.stepUp(l))) break;
                }
            }
            await w.heal(20, true, true, 1_000);
            const reasons = [...w.resyncReasons];
            const step = await w.inStep();
            await w.finish();
            holds(!reasons.includes('undeliverable'), 'REQ-C34,REQ-C102', () => `the session gave the changeset up after ${outages} UNAVAILABLE answers (resyncs ${show(reasons)})`);
            holds(step === null, 'REQ-C34,INV-1', () => `${step}`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
        }));
    }, 120_000);

    it('T2: the back-off grows over connections that fail after their welcome, and starts over after one that stayed up', async () => {
        const MIN = 1_000;
        // the most the constructor takes (07 REQ-C61: backoff.maxMs from 1 000 to 30 000)
        const MAX = 30_000;
        await checkAsync(SEED + 1, 200, fc.asyncProperty(fc.array(fc.boolean(), { minLength: 3, maxLength: 8 }), async (longs) => {
            const w = new World({ backoff: { minMs: MIN, maxMs: MAX } });
            await w.begin();
            const delays: { long: boolean; ms: number }[] = [];
            for (const long of longs) {
                if (w.session.phase !== 'live') break;
                // stays up for two heartbeat intervals, or fails at once after its welcome
                if (long) for (let i = 0; i < 31; i++) {
                    await w.advance(1_000);
                    await w.settleAll();
                }
                await w.cut();
                // white-box: when the reconnect falls due (07 REQ-C86's `reconnectDue`), read right after the cut armed it
                const due = (w.session as unknown as { reconnectDue: number | null }).reconnectDue;
                if (due === null) break;
                delays.push({ long, ms: due - w.time.t });
                await w.heal(60, false, true, 1_000);
            }
            await w.finish();
            // A's `random` answers 0.5: the n-th delay is min(maxMs, minMs × 2^n) × 0.75 exactly (07 REQ-C61), the first 0
            const first = delays[0]?.ms ?? 0;
            for (let i = 1; i < delays.length; i++) {
                const { long, ms } = delays[i]!;
                const prev = delays[i - 1]!.ms;
                if (long) holds(ms <= first, 'REQ-C12,REQ-C61,REQ-C11', () => `after a connection that stayed up, the back-off is ${ms} ms, the first was ${first} (${show(delays)})`);
                else if (prev < MAX * 0.75) holds(ms > prev, 'REQ-C12,REQ-C61', () => `after a connection that failed after its welcome, the back-off went from ${prev} to ${ms} ms (${show(delays)})`);
                else holds(ms >= prev, 'REQ-C12,REQ-C61', () => `after a connection that failed after its welcome, the back-off fell from ${prev} to ${ms} ms (${show(delays)})`);
            }
        }));
    }, 120_000);

    it('T3: a connection whose frames arrive promptly is never given up, however late the timers fire', async () => {
        await checkAsync(SEED + 2, 300, fc.asyncProperty(fc.array(fc.tuple(fc.integer({ min: 1_000, max: 40_000 }), fc.integer({ min: 0, max: 2 })), { minLength: 3, maxLength: 14 }), fc.boolean(), async (jumps, peer) => {
            const w = new World({ peer });
            await w.begin();
            for (const [ms, edits] of jumps) {
                for (let i = 0; i < edits; i++) w.edit();
                w.runTasks();
                await w.settleAll();
                await w.late(ms);
            }
            const n = connects(w);
            const reasons = [...w.resyncReasons];
            await w.finish();
            holds(n === 1, 'REQ-C11,REQ-C37', () => `the session connected ${n} times over a healthy connection (late timers ${show(jumps.map(([ms]) => ms))})`);
            holds(reasons.length === 0, 'REQ-C11,INV-13', () => `resynced for ${show(reasons)}`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
        }));
    }, 120_000);
});
