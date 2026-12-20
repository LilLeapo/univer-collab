/**
 * Family liveness (QSB1, R2Q-07#3, R2Q-07#6): the session never waits for ever on a connection that does not go on. Time
 * is the world's (the session's timers fire as it moves); the bounds are the session's own limits.
 *
 * - L1, 07 REQ-C37 (R2Q-07#6): a connection that neither opens nor fails is given up: the session connects again within
 *   PING_TIMEOUT_MS + PING_INTERVAL_MS + the longest back-off.
 * - L2, 07 REQ-C37 / REQ-C32 (R2Q-07#3): a hello that is never answered (the server never gets it) is given up within
 *   ACK_TIMEOUT_MS + PING_INTERVAL_MS + the longest back-off (ACK_TIMEOUT_MS 5 s, 20 s or 60 s; PING_TIMEOUT_MS 45 s or
 *   600 s, so that the heartbeat's silence timeout alone would be too late).
 * - L3, 07 REQ-C9 / REQ-C45 (R2Q-07#3): a frame that cannot be read where the welcome was awaited is reported, and the
 *   session asks again (a new hello) within the back-off, without waiting for the hello's timeout; it is then in step.
 * - L4, 07 REQ-C102 / REQ-C34 (QSB1): a changeset that never reaches the server (the uplink of every connection is
 *   blocked after its hello, in order as 07 REQ-C111 delivers; the downlink works) is given up and reported within MAX_TIMEOUTS ack timeouts, each stretched twice the one before, plus
 *   the heartbeat and the back-off between them; it is reported once.
 *
 * Generator: when in the world's life the fault comes (edits before it, remote edits, time passed), the back-off bounds,
 * the number of edits in flight.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { LIMITS } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { marksIn, World } from './world';

const SEED = propsSeed(20271209);
const MAX_MS = 1_000;
const BACKOFF = { minMs: 250, maxMs: MAX_MS };
const SLACK = 2_000;
const connects = (w: World) => w.observations.filter((o) => o.name === 'connect' && o.detail === 'pre').length;
const hellos = (w: World) => w.net.links.filter((l) => l.name === 'A').reduce((n, l) => n + l.seen.up.filter((r) => r.startsWith('{"type":"hello"')).length, 0) + w.net.links.filter((l) => l.name === 'A').reduce((n, l) => n + l.up.filter((r) => r.startsWith('{"type":"hello"')).length, 0);

/** moves the world's time by `ms` in steps of `step`, delivering nothing */
async function wait(w: World, ms: number, step = 500): Promise<void> {
    for (let t = 0; t < ms; t += step) await w.advance(step);
}

describe('session liveness', () => {
    it('L1: a connection that never opens is given up', async () => {
        await checkAsync(SEED, 200, fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 20_000 }), async (edits, before) => {
            const w = new World({ backoff: BACKOFF });
            w.host('start');
            for (let i = 0; i < edits; i++) w.edit();
            await wait(w, before);
            const n = connects(w);
            const lastConnect = w.time.t;
            await wait(w, LIMITS.PING_TIMEOUT_MS + LIMITS.PING_INTERVAL_MS + MAX_MS + SLACK);
            const after = connects(w);
            await w.finish();
            holds(after > n || n > 1, 'REQ-C37', () => `no new connection ${LIMITS.PING_TIMEOUT_MS + LIMITS.PING_INTERVAL_MS + MAX_MS + SLACK} ms after one that never opened (connects ${n} → ${after}, at ${lastConnect})`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
        }));
    }, 120_000);

    it('L2: a hello that is never answered is given up', async () => {
        // the hello's own timeout (REQ-C32) shorter than, or as long as, the default; the silence timeout of the heartbeat
        // as by default, or far longer (only the hello's timeout then gives the connection up in time)
        await checkAsync(SEED + 1, 200, fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.constantFrom(5_000, 20_000, LIMITS.ACK_TIMEOUT_MS), fc.constantFrom(LIMITS.PING_TIMEOUT_MS, 600_000), async (edits, ack, silence) => {
            const w = new World({ backoff: BACKOFF, limits: { ACK_TIMEOUT_MS: ack, PING_TIMEOUT_MS: silence } });
            w.host('start');
            for (let i = 0; i < edits; i++) w.edit();
            await w.down(1); // open: the hello goes out, and is lost
            const n = connects(w);
            const most = ack + LIMITS.PING_INTERVAL_MS + MAX_MS + SLACK;
            await wait(w, most);
            const after = connects(w);
            await w.finish();
            holds(after > n, 'REQ-C37,REQ-C32', () => `no new connection ${most} ms after a hello that was never answered (ACK_TIMEOUT_MS ${ack}, PING_TIMEOUT_MS ${silence})`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
        }));
    }, 120_000);

    it('L3: an unreadable frame where the welcome was awaited makes the session ask again at once', async () => {
        const garbage = ['{"type":"welcome","rev":', 'not json', '{"type":"welcome"}', '[]', '{"type":"nope"}'];
        await checkAsync(SEED + 2, 300, fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.constantFrom(...garbage), fc.boolean(), async (edits, junk, peer) => {
            const w = new World({ backoff: BACKOFF, peer });
            w.host('start');
            w.peer?.session.start();
            for (let i = 0; i < edits; i++) w.edit();
            w.runTasks();
            await w.down(1);
            await w.up(4);
            const link = w.linkA()!;
            // the welcome is lost and an unreadable frame comes instead
            const at = link.down.findIndex((d) => d.kind === 'frame' && d.raw.startsWith('{"type":"welcome"'));
            if (at >= 0) link.down[at] = { kind: 'frame', raw: junk };
            await w.down(link.down.length);
            const before = hellos(w);
            for (let t = 0; t < MAX_MS + SLACK; t += 250) {
                await w.advance(250);
                for (const l of w.net.live('A')) if (l !== link) while (l.down.length && l.down[0]!.kind === 'open') await w.down(1);
            }
            const after = hellos(w);
            const errors = w.errors.map((e) => e.code);
            const healed = await w.heal(30, true, true, 1_000);
            const step = healed ? await w.inStep() : 'not healed';
            await w.finish();
            holds(after > before, 'REQ-C9,REQ-C45', () => `no new hello within ${MAX_MS + SLACK} ms of an unreadable frame where the welcome was awaited (${show(junk)}; errors ${show(errors)})`);
            holds(step === null, 'REQ-C45,INV-1', () => `${step}`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
        }));
    }, 120_000);

    it('L4: a changeset that never reaches the server is given up and reported within its timeouts', async () => {
        // MAX_TIMEOUTS (4) ack timeouts, stretched 1, 2, 4, 8 times, each followed by a heartbeat and a back-off
        const bound = LIMITS.ACK_TIMEOUT_MS * (1 + 2 + 4 + 8) + 5 * (LIMITS.PING_INTERVAL_MS + MAX_MS) + SLACK;
        await checkAsync(SEED + 3, 60, fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.boolean(), async (edits, peer) => {
            const w = new World({ backoff: BACKOFF, peer });
            await w.begin();
            // from here on the uplink of every connection of A is blocked after its hello (a frame that never arrives holds
            // back every frame behind it: 07 REQ-C111 delivers in order or not at all); the downlink works
            const deliver = w.net.stepUp.bind(w.net);
            w.net.stepUp = (link) => {
                if (link.name === 'A') for (let i = link.up.length - 1; i >= 0; i--) if (!link.up[i]!.startsWith('{"type":"hello"')) link.up.splice(i, 1);
                return deliver(link);
            };
            for (let i = 0; i < edits; i++) w.edit();
            w.runTasks();
            const made = [...w.editor.made];
            const start = w.time.t;
            let reported = false;
            for (let t = 0; t <= bound && !reported; t += 1_000) {
                await w.settleAll();
                await w.advance(1_000);
                const told = w.views[1].resyncs.flatMap((r) => [...marksIn(r.discarded), ...marksIn(r.uncertain)]);
                reported = made.every((m) => told.includes(m));
            }
            const at = w.time.t - start;
            await w.finish();
            holds(reported, 'REQ-C102,REQ-C34', () => `a changeset that never arrived was not reported within ${bound} ms (resyncs ${show(w.resyncReasons)})`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()} (reported after ${at} ms)`);
        }));
    }, 120_000);
});
