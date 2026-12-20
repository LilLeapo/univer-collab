/**
 * Family reentry (R11-REENTRY, R11P-B1, R14P-B1, R14P-B2, R15P-B1, R15P-B2, R15P-B3, R16P-B2, R17P-B1, R17P-B4, R22P-QB1,
 * R28P-A1, R5P-B2, R6P-B3, R7P-B1, R7P-B6, R7P-QB3, R8P-QB5, R9P-B1, R24P-B1, RWP-B1): the host's code the session calls
 * (the clock, the transport, the editor and what it hands over, the options, every listener) may call any public method
 * of the session back, close it included, at any of its calls, and throw where its contract lets it; whatever it does:
 *
 * - E1, 07 REQ-C68 / REQ-C81 / 08 INV-10: every edit is committed once, or reported once (each listener hears every
 *   report, 07 REQ-C84's `resync` rule), with what every close() returned; `uncertain` only for a changeset that was
 *   sent and not refused;
 * - E1, 07 REQ-C84 / REQ-C78 / REQ-C55: once closed (or once a close() of the host's returned or threw), no event but
 *   `stopped`, no call of a live session's host functions, no timer, no registration, no connection; close() throws
 *   nothing but the host's stack's RangeError;
 * - E1, 07 REQ-C107: nothing reaches a timer, the transport or the scheduler;
 * - E1, 07 §4 / REQ-C68: the session is live only once the last hello of its connection was answered;
 * - E1, 07 §1.2 / 08 INV-1, REQ-C59 / REQ-C88: healed and not closed, the session is settled, its editor equals the
 *   server, and the other member sees the last presence state it took;
 * - E2, 07 REQ-C104: the re-entries within one call of the host's, one timer, one event of the transport are bounded,
 *   even when the host re-enters at every call (and presence is not paced);
 * - E3, 07 REQ-C67 / REQ-C79: with nothing in the way (no cut, no failure, no close), every edit goes out without
 *   waiting for a timer, whatever the host's code re-enters (a request made while the work that serves it runs is done
 *   after it).
 * - E4, 07 REQ-C67 / REQ-C79: an edit the editor makes inside the flushes of one call of the host's is taken from it
 *   before the call (and the scheduler's deferred calls) end, with no timer and no frame, up to the bound REQ-C79 sets
 *   (three flushes when the pump is done in the step, two when it is done after it; none for a deferred `schedule`);
 *   a request the bound drops leaves no mark: the next edit is taken the same way.
 * - E5, 07 REQ-C79 / REQ-C88 / REQ-C41: a presence state the host sets inside the session's own presence work (the
 *   transport's `send` of a presence frame, the listener of a refused state's `error`, a timer) is the one the other
 *   member ends up seeing.
 * - E6, 07 REQ-C84 / REQ-C51 / 08 INV-10: E1's invariants when the listener that closes the session is the first of
 *   two (the other still hears a `resync`) or the last (nothing stops the session's own code after it but its checks),
 *   with snapshot welcomes from a forgetting room.
 * - E7, 07 REQ-C84: a stop whose clock runs out of stack while it lets the connection go calls nothing of a live
 *   session's (no token, no hello) when that connection opens afterwards.
 * - E8, 07 REQ-C68 / 08 INV-10: a clock that closes the session at any of its reads while edits go out leaves every
 *   edit with one account.
 * - E9, 07 REQ-C84 / REQ-C51 point 1 / 08 INV-10: a `resync` that reports the edits a snapshot welcome took is heard by
 *   every listener it was emitted to, also when one before the others closes the session in it.
 * - E10, 07 REQ-C79 / REQ-C41: a presence state the host sets in the transport's `send` of the presence frame the
 *   session sends after a step is sent after it (the other member sees it; with PRESENCE_INTERVAL_MS 0, before the
 *   host's call returns).
 * - E11, 07 REQ-C24 / 08 INV-10: a changeset whose `send` threw (handed nothing over) and that a stop then finds in
 *   flight is reported discarded, never uncertain.
 * - E12, 07 REQ-C58 / REQ-C84 / 08 INV-10: an editor that fails (any `captured`) and closes the session inside its
 *   flush, before a send or before a remote entry, leaves every edit one account and nothing of a live session runs.
 *
 * E4 and E7 to E10 add hooks to a running world (`World.calls` counts the calls of a site so far) so that a hook acts
 * at a call relative to the host call that follows; their hooks act while frames are delivered (`heal` with the hooks
 * on), where `play` turns them off.
 *
 * Generator: a schedule of user edits, host calls (pump, tick, setPresence, close), deferred flushes run, frames delivered
 * either way, timers fired, time moved, remote edits of a second session, cuts, editor failures of every `captured` kind,
 * PROTOCOL errors (a snapshot welcome), a presence state refused, a changeset rejected, a fatal error, edits after the
 * close; a schedule option that defers, runs at once or never runs; a network that loses or delivers what was written
 * before a close; a token function; flushes handed over as plain operations, wrapped in `toJSON`s, in a Proxy array;
 * an unsubscribe that throws; an `onDirty` that breaks its contract; catch-ups in slices; up to three hooks, each a site of
 * the host's code (or the n-th call of any of them), before or after it, from its n-th call for k calls, re-entering a
 * public method, closing, throwing (where its contract lets it), delivering a frame or a fatal error at once, cutting the
 * connection, refusing an edit, editing.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed } from '../../../testkit/src/props/harness';
import { BASE_WEIGHTS, planArb, play, verdict, type Weights } from './drive';
import { type Act, FAILURES, type Pos, type ScheduleKind, SITES, type Site, World } from './world';

const SEED = propsSeed(20271201);
const ALL_SITES: readonly Site[] = [...SITES, 'any'];
const REENTER: readonly Act[] = ['close', 'pump', 'tick', 'presence', 'start', 'getters', 'deliver', 'cut', 'edit', 'fatal', 'refuse', 'throw', 'close-throw', 'range'];
const LEAD: readonly Act[] = ['close', 'close', 'close', 'close-throw', 'pump', 'tick', 'presence', 'deliver', 'cut', 'edit', 'fatal', 'refuse'];
const WEIGHTS: Weights = { ...BASE_WEIGHTS, refusePresence: 1, reject: 1, fatal: 1, lateEdit: 1 };
const ON: readonly Site[] = SITES.filter((x) => x.startsWith('on.'));
const PROTOCOL = JSON.stringify({ type: 'error', code: 'PROTOCOL', msg: 'the server will not go on (the property)', fatal: false });

/** the host's deferred calls run until there are none left (a bounded number of rounds) */
function drain(w: World): void {
    for (let i = 0; i < 20 && w.tasks.length > 0; i++) w.runTasks();
}

describe('session reentry', () => {
    it('E1: whatever the host re-enters, every edit has one account, nothing happens after closed, nothing escapes, and a healed session is in step', async () => {
        await checkAsync(SEED, 12000, fc.asyncProperty(planArb(WEIGHTS, ALL_SITES, REENTER, { steps: { min: 3, max: 30 }, hooks: { lead: LEAD, nth: 6, max: 2 }, extras: { junk: true, dirty: true } }), async (plan) => {
            const p = await play(plan);
            verdict(p, {
                accounts: 'INV-10,REQ-C68,REQ-C81,REQ-C84',
                closed: 'REQ-C84,REQ-C51',
                left: 'REQ-C78,REQ-C55,REQ-C84',
                closeThrows: 'REQ-C55,REQ-C85',
                escapes: 'REQ-C107',
                phases: 'REQ-C68',
                step: 'INV-1,REQ-C68',
                presence: 'REQ-C59,REQ-C88,REQ-C79',
            });
        }));
    }, 120_000);

    it('E2: a host that re-enters at every call of its code ends every call after a bounded number of re-entries', async () => {
        const every = fc.record({
            site: fc.constantFrom<Site>(...SITES),
            act: fc.constantFrom<Act>('pump', 'tick', 'presence', 'start', 'getters'),
        });
        await checkAsync(SEED + 1, 300, fc.asyncProperty(fc.array(every, { minLength: 1, maxLength: 3 }), planArb(BASE_WEIGHTS, ['clock.now'], ['getters'], { steps: { max: 16 }, schedules: ['deferred', 'sync'], extras: false }), async (all, plan) => {
            const hooks = all.map((h) => ({ site: h.site, pos: 'pre' as const, nth: 1, times: 1_000_000, act: h.act }));
            const p = await play({ ...plan, hooks }, { limits: { PRESENCE_INTERVAL_MS: 0 }, guard: 2_000, worldCap: 5_000 });
            verdict(p, { bound: { ids: 'REQ-C104,REQ-C79', most: 120 }, accounts: 'INV-10,REQ-C104', escapes: 'REQ-C107' });
        }));
    }, 120_000);

    it('E3: with nothing in the way, every edit goes out without waiting for a timer, whatever the host re-enters', async () => {
        const calm: Weights = { edit: 6, pump: 1, tick: 1, presence: 1, tasks: 3, up: 3, down: 4, peer: 2 };
        const acts: readonly Act[] = ['pump', 'tick', 'presence', 'getters', 'edit', 'start', 'deliver'];
        await checkAsync(SEED + 2, 1500, fc.asyncProperty(planArb(calm, SITES, acts, { steps: { min: 2, max: 24 }, hooks: { lead: ['pump', 'edit', 'tick', 'presence'], max: 2 }, schedules: ['deferred', 'sync'], extras: false }), async (plan) => {
            const p = await play(plan, { wait: false });
            verdict(p, { accounts: 'INV-10,REQ-C67', step: 'REQ-C67,REQ-C79', escapes: 'REQ-C107' });
        }));
    }, 120_000);

    it("E4: edits made inside the flushes of one call are taken before it ends, up to REQ-C79's bound, and a dropped request leaves no mark", async () => {
        const arb = fc.record({
            schedule: fc.constantFrom<ScheduleKind>('sync', 'sync', 'deferred'),
            // the pump the flushes belong to: done in a step (a user's edit with a synchronous schedule, the host's pump()),
            // or asked for inside a step and done after it (a pump() from the clock, read in the host's tick())
            trigger: fc.constantFrom('edit', 'pump', 'inner'),
            pos: fc.constantFrom<Pos>('post', 'post', 'pre'),
            times: fc.integer({ min: 1, max: 4 }),
            before: fc.integer({ min: 0, max: 2 }),
            peer: fc.boolean(),
            unacked: fc.boolean(),
        });
        await checkAsync(SEED + 3, 400, fc.asyncProperty(arb, async (c) => {
            const w = new World({ schedule: c.schedule, peer: c.peer });
            let done = false;
            try {
                await w.begin();
                holds(w.session.phase === 'live' && w.editor.holding() === 0, 'generator', () => `A is ${w.session.phase}, its editor holds ${w.editor.holding()}`);
                for (let i = 0; i < c.before; i++) w.entry('user.edit', () => w.edit());
                drain(w);
                if (!c.unacked) await w.settleAll();
                // from the next flush on, `times` flushes in a row edit (before or after the editor takes its changes)
                w.hooks.push({ site: 'editor.flush', pos: c.pos, nth: w.calls('editor.flush', c.pos) + 1, times: c.times, act: 'edit' });
                if (c.trigger === 'inner') w.hooks.push({ site: 'clock.now', pos: 'pre', nth: w.calls('clock.now', 'pre') + 1, times: 1, act: 'pump' });
                if (c.trigger === 'edit') w.entry('user.edit', () => w.edit());
                else if (c.trigger === 'pump') w.host('pump');
                else w.host('tick');
                drain(w);
                const allowed = c.schedule === 'deferred' || c.pos === 'pre' ? Infinity : c.trigger === 'inner' ? 1 : 2;
                const phase = (): string => w.session.phase;
                if (c.times <= allowed && phase() !== 'closed') {
                    holds(w.editor.holding() === 0, 'REQ-C67,REQ-C79', () => `the call and the scheduler's deferred calls ended and the editor still holds ${w.editor.holding()} edit(s) made in its flushes (they wait for an ack or a pong)`);
                }
                // a later edit asks for its own pump, whatever the bound dropped before
                w.hooks.length = 0;
                w.entry('user.edit', () => w.edit());
                drain(w);
                if (phase() !== 'closed') holds(w.editor.holding() === 0, 'REQ-C67,REQ-C79', () => `a later edit and the scheduler's deferred calls ended and the editor still holds ${w.editor.holding()} edit(s) (a mark the dropped request left keeps it from asking)`);
                await w.heal(20, true, true);
                await w.finish();
                done = true;
                const a = w.accounts();
                holds(a === null, 'INV-10,REQ-C67', () => `${a}`);
            } finally {
                if (!done) await w.finish();
            }
        }));
    }, 120_000);

    it('E5: a presence state the host sets inside the session\'s presence work is the one the other member sees', async () => {
        const weights: Weights = { presence: 4, refusePresence: 2, edit: 2, tasks: 2, up: 3, down: 3, advance: 2, fire: 2, peer: 1, cut: 1 };
        const sites: readonly Site[] = ['wire.send', 'on.error', 'on.presence', 'on.phase', 'clock.setTimeout', 'clock.now', 'editor.flush'];
        const interval = fc.constantFrom<number | undefined>(undefined, undefined, 100, 0);
        await checkAsync(SEED + 4, 1500, fc.asyncProperty(planArb(weights, sites, ['presence'], { steps: { min: 2, max: 20 }, hooks: { lead: ['presence'], max: 1, nth: 6, times: 2 }, schedules: ['deferred', 'sync'], extras: false }), interval, async (plan, ms) => {
            const p = await play({ ...plan, peer: true }, ms === undefined ? {} : { limits: { PRESENCE_INTERVAL_MS: ms } });
            verdict(p, {
                presence: 'REQ-C79,REQ-C88,REQ-C41',
                accounts: 'INV-10,REQ-C68',
                closed: 'REQ-C84,REQ-C51',
                escapes: 'REQ-C107',
                step: 'INV-1,REQ-C68',
            });
        }));
    }, 120_000);

    it('E6: a listener that closes the session, first or last of two, leaves every edit one account and nothing running', async () => {
        const weights: Weights = { edit: 5, peer: 3, up: 3, down: 4, tasks: 2, reject: 2, protocol: 2, cut: 2, restart: 1, refusePresence: 1, presence: 1, advance: 1, fire: 1, pump: 1 };
        const acts: readonly Act[] = ['close', 'close-throw', 'pump', 'presence', 'edit', 'tick', 'start', 'deliver', 'cut'];
        const room = fc.record({ MAX_BEHIND: fc.integer({ min: 1, max: 3 }), SNAPSHOT_EVERY: fc.integer({ min: 1, max: 3 }) });
        await checkAsync(SEED + 5, 3000, fc.asyncProperty(planArb(weights, ON, acts, { steps: { min: 3, max: 26 }, hooks: { lead: ['close', 'close', 'close-throw'], nth: 6, max: 1 }, extras: false }), fc.constantFrom<0 | 1>(0, 1), fc.option(room), async (plan, actor, limits) => {
            const p = await play({ ...plan, peer: true, actor }, limits ? { room: { limits } } : {});
            verdict(p, {
                accounts: 'INV-10,REQ-C84,REQ-C51',
                closed: 'REQ-C84,REQ-C51',
                left: 'REQ-C78,REQ-C55,REQ-C84',
                closeThrows: 'REQ-C55,REQ-C85',
                escapes: 'REQ-C107',
                phases: 'REQ-C68',
                step: 'INV-1,REQ-C68',
            });
        }));
    }, 120_000);

    it('E7: a stop whose clock runs out of stack while it lets the connection go calls nothing of the host\'s when that connection opens', async () => {
        const arb = fc.record({
            // events of the connection delivered before the stop (none: not open yet)
            delivered: fc.integer({ min: 0, max: 3 }),
            // the clock's clearTimeout runs out of stack `fails` times in a row from its `k`-th call in the stop
            k: fc.integer({ min: 1, max: 3 }),
            fails: fc.integer({ min: 0, max: 3 }),
            how: fc.constantFrom('close', 'fatal'),
            lag: fc.boolean(),
            edits: fc.integer({ min: 0, max: 2 }),
        });
        await checkAsync(SEED + 6, 400, fc.asyncProperty(arb, async (c) => {
            const w = new World({ tokenFn: true, lag: c.lag });
            let done = false;
            try {
                w.host('start');
                for (let i = 0; i < c.delivered; i++) {
                    await w.up(1);
                    await w.down(1);
                }
                for (let i = 0; i < c.edits; i++) w.entry('user.edit', () => w.edit());
                w.hooks.push({ site: 'clock.clearTimeout', pos: 'pre', nth: w.calls('clock.clearTimeout', 'pre') + c.k, times: c.fails, act: 'stack' });
                if (c.how === 'fatal' && w.linkA()?.alive) w.hooks.push({ site: 'clock.now', pos: 'pre', nth: w.calls('clock.now', 'pre') + 1, times: 1, act: 'fatal' });
                w.host(c.how === 'close' ? 'close' : 'tick');
                const healed = await w.heal(20, true, true);
                await w.finish();
                done = true;
                verdict({ w, healed, open: false, step: null, presence: null }, {
                    closed: 'REQ-C84',
                    left: 'REQ-C78,REQ-C55,REQ-C84',
                    closeThrows: 'REQ-C55,REQ-C85',
                    escapes: 'REQ-C107',
                    accounts: 'INV-10,REQ-C84',
                });
            } finally {
                if (!done) await w.finish();
            }
        }));
    }, 120_000);

    it('E8: a clock that closes the session at any of its reads while edits go out leaves every edit one account', async () => {
        const arb = fc.record({
            k: fc.integer({ min: 1, max: 10 }),
            pos: fc.constantFrom<Pos>('pre', 'post'),
            schedule: fc.constantFrom<ScheduleKind>('sync', 'deferred'),
            edits: fc.integer({ min: 1, max: 3 }),
            unacked: fc.boolean(),
            peer: fc.boolean(),
        });
        await checkAsync(SEED + 7, 600, fc.asyncProperty(arb, async (c) => {
            const w = new World({ schedule: c.schedule, peer: c.peer });
            let done = false;
            try {
                await w.begin();
                if (c.unacked) {
                    w.entry('user.edit', () => w.edit());
                    drain(w);
                }
                w.hooks.push({ site: 'clock.now', pos: c.pos, nth: w.calls('clock.now', c.pos) + c.k, times: 1, act: 'close' });
                for (let i = 0; i < c.edits; i++) w.entry('user.edit', () => w.edit());
                drain(w);
                const healed = await w.heal(20, true, true);
                await w.finish();
                done = true;
                verdict({ w, healed, open: false, step: null, presence: null }, {
                    accounts: 'INV-10,REQ-C68,REQ-C81',
                    closed: 'REQ-C84,REQ-C51',
                    left: 'REQ-C78,REQ-C55,REQ-C84',
                    escapes: 'REQ-C107',
                });
            } finally {
                if (!done) await w.finish();
            }
        }));
    }, 120_000);
    it('E9: every listener of a resync hears it, also when one before the others closes the session in it; a close() while a snapshot welcome is handled reports what it took', async () => {
        const arb = fc.record({
            edits: fc.integer({ min: 1, max: 4 }),
            // submits delivered to the server before the trouble (some edits are then committed, the rest discarded)
            up: fc.integer({ min: 0, max: 2 }),
            cause: fc.constantFrom('protocol', 'reject'),
            code: fc.constantFrom('INVALID', 'CONFLICT', 'TOO_OLD', 'UNSTORABLE'),
            act: fc.constantFrom<Act>('close', 'close-throw'),
            // where the host closes while the snapshot welcome is handled: its resync's listener, or another of its calls
            site: fc.constantFrom<Site>('on.resync', 'on.resync', 'on.resync', 'on.phase', 'on.presence', 'on.ready', 'editor.load'),
            pos: fc.constantFrom<Pos>('pre', 'post'),
            nth: fc.integer({ min: 1, max: 2 }),
            actor: fc.constantFrom<0 | 1>(0, 0, 1),
            schedule: fc.constantFrom<ScheduleKind>('deferred', 'sync'),
            peer: fc.boolean(),
            later: fc.integer({ min: 0, max: 2 }),
        });
        await checkAsync(SEED + 8, 800, fc.asyncProperty(arb, async (c) => {
            const w = new World({ schedule: c.schedule, peer: c.peer, actor: c.actor });
            let done = false;
            try {
                await w.begin();
                for (let i = 0; i < c.edits; i++) w.entry('user.edit', () => w.edit());
                drain(w);
                await w.up(c.up);
                const pos: Pos = c.site.startsWith('on.') ? 'pre' : c.pos;
                w.hooks.push({ site: c.site, pos, nth: w.calls(c.site, pos) + c.nth, times: 1, act: c.act });
                if (c.cause === 'protocol') await w.frame(PROTOCOL);
                else await w.reject(c.code);
                for (let i = 0; i < c.later; i++) w.entry('user.edit', () => w.edit());
                // the snapshot welcome and its resync come while the hook still acts
                await w.heal(12, false, true);
                const healed = await w.heal(20, true, true);
                await w.finish();
                done = true;
                verdict({ w, healed, open: false, step: null, presence: null }, {
                    accounts: 'INV-10,REQ-C84,REQ-C51',
                    closed: 'REQ-C84,REQ-C51',
                    left: 'REQ-C78,REQ-C55,REQ-C84',
                    escapes: 'REQ-C107',
                });
            } finally {
                if (!done) await w.finish();
            }
        }));
    }, 120_000);

    it('E10: a presence state the host sets in the send of the presence frame the session sends after a step is the one the other member sees', async () => {
        const arb = fc.record({
            interval: fc.constantFrom<number | undefined>(undefined, 100, 0),
            // where the host sets a state inside a step (done after it), and the host call that makes the step
            inner: fc.constantFrom<Site>('clock.now', 'editor.flush', 'clock.setTimeout'),
            trigger: fc.constantFrom('tick', 'edit', 'pump'),
            // the send (counted from the trigger) in which the host sets a state again, for how many sends
            k: fc.integer({ min: 1, max: 3 }),
            times: fc.integer({ min: 1, max: 2 }),
            wait: fc.constantFrom(0, 50, 1_000),
            schedule: fc.constantFrom<ScheduleKind>('sync', 'deferred'),
        });
        await checkAsync(SEED + 9, 500, fc.asyncProperty(arb, async (c) => {
            const w = new World({ schedule: c.schedule, peer: true, ...(c.interval === undefined ? {} : { limits: { PRESENCE_INTERVAL_MS: c.interval } }) });
            let done = false;
            try {
                await w.begin();
                await w.advance(c.wait);
                w.hooks.push({ site: c.inner, pos: 'pre', nth: w.calls(c.inner, 'pre') + 1, times: 1, act: 'presence' });
                w.hooks.push({ site: 'wire.send', pos: 'pre', nth: w.calls('wire.send', 'pre') + c.k, times: c.times, act: 'presence' });
                if (c.trigger === 'tick') w.host('tick');
                else if (c.trigger === 'pump') w.host('pump');
                else w.entry('user.edit', () => w.edit());
                drain(w);
                // REQ-C79: with no pacing, a state set while the session sends one goes out after it, in the same call (no timer)
                const now = (): string => w.session.phase;
                if (c.interval === 0 && now() === 'live' && w.linkA()?.alive && w.lastPresence !== undefined) {
                    const want = `{"type":"presence","state":${w.lastPresence === null ? 'null' : JSON.stringify(w.lastPresence)}}`;
                    const last = w.presenceSent.at(-1)?.raw;
                    holds(last === want, 'REQ-C79,REQ-C68', () => `the host call returned with PRESENCE_INTERVAL_MS 0 and no timer fired; A's last presence frame is ${last}, its last state ${want}`);
                }
                await w.heal(6, false, true);
                const healed = await w.heal(20, true, true);
                const open = w.session.phase !== 'closed';
                const presence = healed && open ? w.presenceSeen() : null;
                await w.finish();
                done = true;
                verdict({ w, healed, open, step: null, presence }, {
                    presence: 'REQ-C79,REQ-C41',
                    accounts: 'INV-10,REQ-C68',
                    escapes: 'REQ-C107',
                });
            } finally {
                if (!done) await w.finish();
            }
        }));
    }, 120_000);
    it('E11: a changeset whose send threw before handing anything over is never reported uncertain', async () => {
        const arb = fc.record({
            k: fc.integer({ min: 1, max: 3 }),
            times: fc.integer({ min: 1, max: 3 }),
            pos: fc.constantFrom<Pos>('pre', 'pre', 'post'),
            edits: fc.integer({ min: 1, max: 3 }),
            schedule: fc.constantFrom<ScheduleKind>('sync', 'deferred'),
            // what comes between the throw and the stop: nothing, the frames on their way, time
            between: fc.constantFrom('none', 'deliver', 'time'),
            stop: fc.constantFrom('close', 'fatal'),
        });
        await checkAsync(SEED + 10, 500, fc.asyncProperty(arb, async (c) => {
            const w = new World({ schedule: c.schedule, peer: false });
            let done = false;
            try {
                await w.begin();
                w.hooks.push({ site: 'wire.send', pos: c.pos, nth: w.calls('wire.send', c.pos) + c.k, times: c.times, act: 'throw' });
                for (let i = 0; i < c.edits; i++) w.entry('user.edit', () => w.edit());
                drain(w);
                if (c.between === 'deliver') await w.settleAll();
                else if (c.between === 'time') await w.advance(100);
                if (c.stop === 'fatal' && w.linkA()?.alive) await w.frame(JSON.stringify({ type: 'error', code: 'NOT_FOUND', msg: 'the document is gone (the property)', fatal: true }));
                else w.host('close');
                const healed = await w.heal(10, true, true);
                await w.finish();
                done = true;
                verdict({ w, healed, open: false, step: null, presence: null }, {
                    accounts: 'INV-10,REQ-C24',
                    closed: 'REQ-C84',
                    left: 'REQ-C78,REQ-C55,REQ-C84',
                    escapes: 'REQ-C107',
                });
            } finally {
                if (!done) await w.finish();
            }
        }));
    }, 120_000);
    it('E12: an editor that fails and closes the session inside its flush leaves every edit one account and nothing running', async () => {
        const arb = fc.record({
            fail: fc.option(fc.constantFrom(...FAILURES)),
            pos: fc.constantFrom<Pos>('pre', 'post'),
            act: fc.constantFrom<Act>('close', 'close-throw', 'close', 'edit'),
            k: fc.integer({ min: 1, max: 2 }),
            edits: fc.integer({ min: 0, max: 3 }),
            trigger: fc.constantFrom('edit', 'pump', 'remote'),
            schedule: fc.constantFrom<ScheduleKind>('sync', 'deferred'),
        });
        await checkAsync(SEED + 11, 600, fc.asyncProperty(arb, async (c) => {
            const w = new World({ schedule: c.schedule, peer: true });
            let done = false;
            try {
                await w.begin();
                for (let i = 0; i < c.edits; i++) w.entry('user.edit', () => w.edit());
                if (c.fail !== null) w.entry('user.fail', () => w.editor.fail(c.fail!));
                w.hooks.push({ site: 'editor.flush', pos: c.pos, nth: w.calls('editor.flush', c.pos) + c.k, times: 1, act: c.act });
                if (c.trigger === 'edit') w.entry('user.edit', () => w.edit());
                else if (c.trigger === 'pump') w.host('pump');
                else {
                    await w.peerEdit(0);
                    await w.settleAll();
                }
                drain(w);
                await w.heal(8, false, true);
                const healed = await w.heal(20, true, true);
                await w.finish();
                done = true;
                verdict({ w, healed, open: false, step: null, presence: null }, {
                    accounts: 'INV-10,REQ-C58,REQ-C84',
                    closed: 'REQ-C84,REQ-C58',
                    left: 'REQ-C78,REQ-C55,REQ-C84',
                    closeThrows: 'REQ-C55,REQ-C85',
                    escapes: 'REQ-C107',
                });
            } finally {
                if (!done) await w.finish();
            }
        }));
    }, 120_000);
});
