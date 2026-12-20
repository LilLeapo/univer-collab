/**
 * Family accounting (R1P-14, R1P-27, R10P-B6, R11P-B2, R11P-B7, R12P-B2, R13P-B2, R16P-B1, R16P-QB7, R2P-4, R2S-1, R2S-7,
 * R4S-1, R7P-A3): every local edit the session accepted ends up in exactly one of three places (08 INV-10): committed,
 * reported `discarded` (and not committed), or reported `uncertain` (sent, and the session cannot know: 07's fate rule,
 * only where 07 lists it). Reports are the `resync` and `stopped` events (each listener hears each) and what close()
 * returns.
 *
 * - A1, 08 INV-10 / 07 REQ-C42, REQ-C65, REQ-C69, REQ-C74, REQ-C25, REQ-C29: an editor that fails stickily with every kind
 *   of `captured` (the same growing array, new copies at every read, every operation twice, a new failure object at every
 *   flush with the same operations, unreadable, none), flushes that mix operations and elements that are no operations,
 *   edits before the first load, during a resync, while a changeset is in flight; stopped by close() (also from inside
 *   the editor's flush, its `captured`, a listener of the error, `stopped` or `resync`), by a fatal error, by a PROTOCOL
 *   error and its snapshot welcome, by a server restart: each edit has one account; nothing is told after `closed` but
 *   the stop's own reports (07 REQ-C84: CAPTURE_FAILED before `closed`, R16P-QB7).
 * - A2, 08 INV-10 ③ / 07 §6 (the fate rule), 05 `welcome.seq` and `welcome.forgot`: with a server that forgets the
 *   changesets of clients that are gone (small MAX_BEHIND, a snapshot after every few entries), changesets lost on their
 *   way and rejected, connections cut while a changeset is in flight: what is committed is never reported discarded, a
 *   changeset the session was told was rejected is reported discarded (never `uncertain`), `uncertain` only for a
 *   changeset that was handed to a connection.
 * - A4, 08 INV-10 / 07 REQ-C25, REQ-C55 (R2S-7): the user edits after start() and before the first welcome (the editor
 *   fails too); the host closes, the server stops the session (fatal, VERSION/AUTH/NOT_FOUND) or refuses a frame, the
 *   connection is cut, or the welcome comes and loads: each of those edits has one account, nothing is told after
 *   `closed` but the stop's own reports.
 * - A5, 07 REQ-C71 / REQ-C84 (R16P-QB7): flushes that hand elements that are no operations (from the first to the
 *   third flush on, mixed in at up to two places), stopped by close(), a fatal error, a server's stop or a PROTOCOL
 *   refusal: every such flush of an open session is told (`error` CAPTURE_FAILED) before `closed` (the stop's own final
 *   flush by the stop), and every account holds.
 * - A6, 07 REQ-C75 / REQ-C74 / REQ-C69 point 3, 08 INV-10 (R13P-B2): editors that fail with every kind of `captured`,
 *   snapshot welcomes, and the host closing A (or editing, or pumping) inside the editor's `load`, its `captured`, its
 *   flush or a listener: a failure whose `captured` cannot be read is told (CAPTURE_FAILED) at most once for each load it
 *   is read before (counted from the start of each load), and what a welcome took of a failure is not taken and reported
 *   again by a close() inside the load (every account holds).
 * - A7, 07 REQ-C49 / REQ-C102 / REQ-C21 (R7P-A3): a changeset that never reaches the server while the connections that
 *   carry it are cut by the network, given up by the session's own timers (no ack while pings are answered; nothing at
 *   all), or closed after an UNAVAILABLE: it is given up (`undeliverable`) only after MAX_SENDS (4) connections the
 *   network or the server closed, or MAX_TIMEOUTS (4) the session gave up itself; never after a mix of fewer of each.
 * - A8, 08 INV-10 ③ / 07 REQ-C34, the fate rule (R2S-1): a changeset the server rejected (any code), the connection cut or not
 *   before the snapshot welcome, remote commits meanwhile on a server that forgets fast: it is reported discarded, never
 *   uncertain; and (A2 too) a snapshot welcome reports a changeset uncertain only when it was handed to a connection other
 *   than the one the welcome came on (REQ-C34 row 4).
 * - A3, 07 REQ-C34 / REQ-C102 (R7P-A3): a slow network (the server's answer comes later than the session's own timers)
 *   never makes the session give up a changeset it is still sending: it is committed, or reported, once.
 *
 * Generator: as `session-reentry.prop.test.ts` (`drive.ts`), weighted toward editor failures, stops and snapshot
 * welcomes; A2 adds the server's limits (MAX_BEHIND 1 to 4, SNAPSHOT_EVERY 1 to 3) and rejects; A3 moves time by up to two
 * minutes between frames; A4 draws up to 12 steps between start() and the first welcome.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { planArb, play, type Step, stepsArb, verdict, type Weights } from './drive';
import type { Link } from '../../../testkit/src/net';
import { type Act, FAILURES, SITES, type Site, World } from './world';

const SEED = propsSeed(20271202);
const ALL_SITES: readonly Site[] = [...SITES, 'any'];
const STOP_SITES: readonly Site[] = ['editor.flush', 'failure.captured', 'op.toJSON', 'array.length', 'editor.load', 'editor.apply', 'on.error', 'on.stopped', 'on.resync', 'on.phase', 'any'];
const ACTS: readonly Act[] = ['close', 'close-throw', 'fatal', 'throw', 'pump', 'tick', 'edit', 'deliver', 'cut', 'refuse'];
const WEIGHTS: Weights = { edit: 6, fail: 3, close: 2, fatal: 2, protocol: 2, cut: 1, restart: 1, peer: 2, up: 4, down: 5, tasks: 3, fire: 1, advance: 1, reject: 1, pump: 1 };
const IDS = { accounts: 'INV-10,REQ-C65,REQ-C69,REQ-C42', closed: 'REQ-C84,REQ-C71', left: 'REQ-C55,REQ-C78', closeThrows: 'REQ-C55,REQ-C65', escapes: 'REQ-C107', step: 'INV-1,REQ-C42' };

describe('session accounting', () => {
    it('A1: failing editors, stops and snapshot welcomes: every edit has one account', async () => {
        await checkAsync(SEED, 8000, fc.asyncProperty(planArb(WEIGHTS, ALL_SITES, ACTS, { steps: { min: 3, max: 30, fails: FAILURES }, hooks: { lead: ['close', 'close', 'close-throw', 'fatal'], max: 2 }, extras: { junk: true } }), fc.constantFrom(...STOP_SITES), async (plan, site) => {
            // the lead hook acts at a place of a stop or a copy
            const hooks = plan.hooks.map((h, i) => (i === 0 ? { ...h, site } : h));
            verdict(await play({ ...plan, hooks }), IDS);
        }));
    }, 120_000);

    it('A2: a server that forgets, changesets lost and rejected: committed is never discarded, rejected is discarded, uncertain only when sent', async () => {
        const weights: Weights = { edit: 6, up: 4, down: 5, tasks: 3, peer: 4, cut: 3, reject: 2, protocol: 1, fire: 1, advance: 2, close: 1, restart: 1, fail: 1 };
        await checkAsync(SEED + 1, 5000, fc.asyncProperty(planArb(weights, ALL_SITES, ACTS, { steps: { min: 4, max: 34 }, hooks: { max: 1 } }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 3 }), async (plan, behind, every) => {
            const p = await play({ ...plan, peer: true }, { room: { limits: { MAX_BEHIND: behind, SNAPSHOT_EVERY: every } } });
            verdict(p, IDS);
            const f = p.w.fates();
            holds(f === null, 'INV-10,REQ-C34', () => `${f}`);
        }));
    }, 120_000);

    it('A8: a changeset the server rejected is reported discarded, whatever connection the snapshot comes on and whatever the server forgot', async () => {
        // edits, the changeset rejected (any code), the connection cut or not before the snapshot welcome, remote commits
        // meanwhile on a server that forgets fast (MAX_BEHIND 1 to 3, a snapshot after every 1 or 2 entries)
        const codes = ['INVALID', 'CONFLICT', 'TOO_OLD', 'FORBIDDEN', 'TOO_LARGE', 'UNSTORABLE'] as const;
        await checkAsync(SEED + 7, 800, fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.constantFrom(...codes), fc.boolean(), fc.integer({ min: 0, max: 6 }), fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 2 }), fc.constantFrom<'deferred' | 'sync'>('deferred', 'sync'), async (n, code, cut, remote, behind, every, schedule) => {
            const steps: Step[] = [{ k: 'edit', n }, { k: 'tasks' }, { k: 'reject', code }, ...(cut ? [{ k: 'cut' } as Step] : []), ...Array.from({ length: remote }, (_, i): Step => ({ k: 'peer', kind: i % 3 })), { k: 'fire' }];
            const p = await play({ steps, hooks: [], schedule, peer: true }, { room: { limits: { MAX_BEHIND: behind, SNAPSHOT_EVERY: every } } });
            verdict(p, IDS);
            const f = p.w.fates();
            holds(f === null, 'INV-10,REQ-C34', () => `${f}`);
        }));
    }, 120_000);

    it('A4: edits before the first load, and a stop before the first welcome: every edit has one account', async () => {
        // after start() and before A's first welcome: the user edits, the editor fails, the hello and the welcome go part of
        // the way, the host closes, the server stops or refuses the session
        const early: Weights = { edit: 6, fail: 2, tasks: 2, pump: 1, up: 2, down: 1, cut: 1, fire: 1, close: 1, protocol: 1 };
        const later: Weights = { edit: 3, up: 3, down: 3, tasks: 2, close: 1, cut: 1, fire: 1 };
        const lastArb = fc.constantFrom<Step[]>([{ k: 'close' }], [{ k: 'fatal' }], [{ k: 'stopCode', code: 'AUTH' }], [{ k: 'protocol' }], []);
        const earlyArb = fc.tuple(fc.integer({ min: 1, max: 4 }), stepsArb(early, { min: 0, max: 8, fails: FAILURES }), lastArb).map(([n, mid, last]) => [{ k: 'edit', n } as Step, ...mid, ...last]);
        await checkAsync(SEED + 3, 2000, fc.asyncProperty(planArb(later, ALL_SITES, ACTS, { steps: { min: 0, max: 10, fails: FAILURES }, hooks: { max: 1 } }), earlyArb, async (plan, before) => {
            verdict(await play({ ...plan, early: before }, { seeded: true }), IDS);
        }));
    }, 120_000);

    it('A5: what a flush hands over that is no operation is told (CAPTURE_FAILED), by a stop before closed', async () => {
        // no hooks and no stack running out: every flush is read by an open session, which tells what it could not take
        const weights: Weights = { edit: 5, close: 2, fatal: 1, stopCode: 1, tasks: 2, up: 2, down: 2, pump: 1, protocol: 1, cut: 1 };
        await checkAsync(SEED + 4, 2000, fc.asyncProperty(planArb(weights, SITES, ACTS, { steps: { min: 1, max: 16 }, hooks: { max: 0 } }), fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 2 }), fc.integer({ min: 1, max: 3 }), fc.boolean(), async (plan, junk, from, toJSON) => {
            const p = await play({ ...plan, wrap: { toJSON, length: false, outs: new Map(), junk, from } });
            const u = p.w.untold();
            holds(u === null, 'REQ-C71,REQ-C84', () => `${u}`);
            verdict(p, IDS);
        }));
    }, 120_000);

    it('A6: a failure whose captured cannot be read is told once before each load; what a welcome took is not taken again by a close() inside the load', async () => {
        // every kind of failure, nothing that is no operation handed over: the only CAPTURE_FAILED is an unreadable `captured`
        const weights: Weights = { edit: 5, fail: 3, tasks: 2, pump: 2, up: 3, down: 3, protocol: 2, cut: 1, fire: 1, close: 1, peer: 1 };
        const sites: readonly Site[] = ['editor.load', 'editor.load', 'failure.captured', 'editor.flush', 'on.resync', 'on.error'];
        // the failures whose `captured` gives new copies at every read, or cannot be read, twice as often
        const fails = ['copies', 'unreadable', ...FAILURES] as const;
        // in some worlds the lead hook is a close() inside the load of the first snapshot welcome after the initial one
        const loadClose = fc.option(fc.integer({ min: 2, max: 3 }), { nil: null });
        await checkAsync(SEED + 5, 2500, fc.asyncProperty(planArb(weights, sites, ['close', 'edit', 'pump'], { steps: { min: 3, max: 24, fails }, hooks: { lead: ['close', 'close', 'close-throw', 'edit'], max: 1, nth: 3 }, extras: false }), loadClose, async (plan, nth) => {
            const hooks = nth === null ? plan.hooks : [{ site: 'editor.load' as const, pos: 'pre' as const, nth, times: 1, act: 'close' as const }, ...plan.hooks.slice(1)];
            const p = await play({ ...plan, hooks });
            const told = p.w.errors.filter((e) => e.code === 'CAPTURE_FAILED').length;
            holds(told <= p.w.editor.unreadPairs, 'REQ-C75,REQ-C71', () => `${told} CAPTURE_FAILED told for ${p.w.editor.unreadPairs} (unreadable failure, load) pair(s) read`);
            verdict(p, IDS);
        }));
    }, 120_000);

    it('A7: connections the session gives up by its own timers are no sends: a changeset is given up only after MAX_SENDS the network closed, or MAX_TIMEOUTS of its own', async () => {
        // the fate of each connection that carries the changeset (which never reaches the server meanwhile): cut by the network,
        // given up by the session when no ack comes (the server answers pings), given up when nothing at all comes (silent),
        // or closed after the server's UNAVAILABLE (its storage is down: no send either)
        type Fate = 'cut' | 'ack' | 'silent' | 'unavailable';
        const UNAVAILABLE = JSON.stringify({ type: 'error', code: 'UNAVAILABLE', msg: 'the storage is down (the property)', fatal: false });
        await checkAsync(SEED + 6, 300, fc.asyncProperty(fc.array(fc.constantFrom<Fate>('cut', 'ack', 'silent', 'unavailable'), { minLength: 2, maxLength: 7 }), fc.integer({ min: 1, max: 3 }), async (fates, edits) => {
            const w = new World({ backoff: { minMs: 250, maxMs: 1_000 } });
            const silent = new WeakSet<Link>();
            let holding = true;
            // white-box: the network's uplink, wrapped (as the liveness family does): while `holding`, A's changesets never
            // reach the server, and nothing but its hello does on a silent connection
            const deliver = w.net.stepUp.bind(w.net);
            w.net.stepUp = async (link) => {
                if (holding && link.name === 'A' && link.alive && link.up.length > 0) {
                    const type = (JSON.parse(link.up[0]!) as { type: string }).type;
                    if (type === 'submit' || (silent.has(link) && type !== 'hello')) {
                        link.seen.up.push(link.up.shift()!);
                        return true;
                    }
                }
                return deliver(link);
            };
            await w.begin();
            for (let i = 0; i < edits; i++) w.edit();
            w.runTasks();
            for (const fate of fates) {
                if (w.session.phase === 'closed') break;
                // connected, welcomed, the changeset handed to this connection
                for (let k = 0; k < 10 && !(w.linkA() && w.session.phase === 'live'); k++) {
                    await w.advance(1_000);
                    await w.settleAll();
                    w.runTasks();
                }
                const link = w.linkA();
                if (!link) continue;
                if (fate === 'silent') silent.add(link);
                if (fate === 'cut') await w.cut();
                else if (fate === 'unavailable') await w.frame(UNAVAILABLE);
                else for (let k = 0; k < 60 && link.alive; k++) {
                    await w.advance(10_000);
                    await w.settleAll();
                }
            }
            holding = false;
            const healed = await w.heal(30, true, true, 1_000);
            const open = w.session.phase !== 'closed';
            const step = healed && open ? await w.inStep() : null;
            await w.finish();
            const u = w.undeliverable();
            holds(u === null, 'REQ-C49,REQ-C102,REQ-C21,REQ-C34', () => `${u} (fates ${show(fates)}; resyncs ${show(w.resyncReasons)})`);
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}`);
            holds(step === null, 'INV-1', () => `${step}`);
        }));
    }, 120_000);

    it('A3: a slow network never makes the session give up a changeset it is still sending', async () => {
        const weights: Weights = { edit: 4, up: 2, down: 3, tasks: 2, peer: 1, fire: 4, advance: 6 };
        await checkAsync(SEED + 2, 1500, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 4, max: 30 }, hooks: { max: 0 }, extras: false }), async (plan) => {
            const p = await play({ ...plan, peer: true });
            verdict(p, { ...IDS, step: 'REQ-C34,REQ-C102,INV-1' });
            // only the session's own timers gave connections up: no send counts against the changeset (INV-13)
            holds(!p.w.resyncReasons.includes('undeliverable'), 'REQ-C102,REQ-C34,INV-13', () => `the session gave a changeset up as undeliverable on a network that only was slow (resyncs ${show(p.w.resyncReasons)})`);
        }));
    }, 120_000);
});
