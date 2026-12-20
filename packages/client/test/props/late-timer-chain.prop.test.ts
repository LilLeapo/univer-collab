/**
 * The session's chains of timers after a clock that threw (family "timer-chain": R29P-B2, R29P-QA3).
 *
 * - LT1, 07 REQ-C107 (round 29), REQ-C11, REQ-C41, 08 INV-1, INV-10: a session whose clock throws (a plain Error or the
 *   stack's RangeError) once or twice, in `now()`, `setTimeout()` or `clearTimeout()`, at a generated call while one of
 *   its timers' work goes on (the heartbeat, a heartbeat that has to give up a connection that went deaf, a catch-up's
 *   slices, the reconnect, a resync's back-off, the presence interval, a presence state past AFTERS, the deferred pump),
 *   goes on as if it had not: once the clock is honest, over the next five minutes it pings the server (at least 15
 *   pings delivered), it is live and in step with the server (settled, the editor shows the room's state: the edits made
 *   before are committed without waiting for another edit), the latest presence state it took is the one its current
 *   connection carried to the server, nothing reached the clock, and every edit is accounted for. A later edit and
 *   presence state go out too. The generator never makes a second `setTimeout` throw right after a first one: the
 *   re-arm at the end of that step then fails as well, and 07 REQ-C107 leaves it to the next step (none comes when the
 *   session is alone and idle: an accepted limit of the spec, not a case of this property).
 *
 * Generated: the timer's kind, the faults (site, which call after arming, Error or RangeError, an optional second fault
 * at the next call of a site), whether A is alone in the document (no peer whose frames give it steps), edits before,
 * an edit pending while the fault hits, idle heartbeats before the fault, the peer's edits (catch-up length) and how
 * many presence states the host sets.
 *
 * Harness: the session batch's `World` (MemoryStorage, the testkit's in-memory `Net`, a real `Hub`, fake clocks on the
 * world's time); the faults sit behind the world's own clock hook (`HostClock.hook`), on A's clock only.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Link } from '../../../testkit/src/net';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { overflow, World } from './world';
import type { Pos, Site } from './world';

const SEED = propsSeed(20271401);
const STEP_MS = 15_000;

type ClockSite = 'clock.now' | 'clock.setTimeout' | 'clock.clearTimeout';
interface Fault {
    site: ClockSite;
    /** the n-th call of `site` after arming (after the first fault threw, for the second) */
    nth: number;
    /** the stack's RangeError (a host stack that ran out), else a plain Error */
    stack: boolean;
}
type Kind = 'heartbeat' | 'giveUp' | 'slice' | 'reconnect' | 'resync' | 'presence' | 'presenceLater' | 'pump';
interface Case {
    kind: Kind;
    alone: boolean;
    first: Fault;
    then: Fault | null;
    before: number;
    pending: boolean;
    lead: number;
    extra: number;
}

/** A's clock throws at the faults' calls, one after the other, while armed */
class Faults {
    armed = false;
    private i = 0;
    private seen = 0;
    readonly fired: string[] = [];
    constructor(private readonly list: Fault[]) {}
    hit(site: Site, pos: Pos): void {
        if (!this.armed || pos !== 'pre' || this.i >= this.list.length) return;
        const f = this.list[this.i]!;
        if (f.site !== site || ++this.seen < f.nth) return;
        this.i++;
        this.seen = 0;
        this.fired.push(`${site}${f.stack ? ' (stack)' : ''}`);
        throw f.stack ? overflow() : new Error(`the clock's ${site} threw (the property)`);
    }
}

const site = (now: number, set: number, clear: number): fc.Arbitrary<ClockSite> =>
    fc.oneof({ weight: now, arbitrary: fc.constant('clock.now' as const) }, { weight: set, arbitrary: fc.constant('clock.setTimeout' as const) }, { weight: clear, arbitrary: fc.constant('clock.clearTimeout' as const) });
const fault = (s: fc.Arbitrary<ClockSite>, most: number): fc.Arbitrary<Fault> =>
    fc.record({ site: s, nth: fc.oneof({ weight: 3, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 2, max: most }) }), stack: fc.boolean() });
const caseArb: fc.Arbitrary<Case> = fc
    .record({
        kind: fc.oneof({ weight: 3, arbitrary: fc.constant('heartbeat' as const) }, { weight: 7, arbitrary: fc.constantFrom<Kind>('giveUp', 'slice', 'reconnect', 'resync', 'presence', 'presenceLater', 'pump') }),
        alone: fc.boolean(),
        first: fault(site(2, 2, 1), 4),
        then: fc.option(fault(site(1, 2, 1), 2), { freq: 3 }),
        before: fc.integer({ min: 0, max: 2 }),
        pending: fc.boolean(),
        lead: fc.integer({ min: 0, max: 3 }),
        extra: fc.integer({ min: 0, max: 3 }),
    })
    // 07 REQ-C107: a re-arm whose `setTimeout` throws again is the next step's to do (none comes to a session alone)
    .filter((c) => !(c.first.site === 'clock.setTimeout' && c.then?.site === 'clock.setTimeout'));

/** the frame text's `state`, or undefined when it is no presence frame */
const presenceOf = (raw: string): unknown => (raw.startsWith('{"type":"presence"') ? (JSON.parse(raw) as { state: unknown }).state : undefined);

async function play(c: Case): Promise<void> {
    const peer = c.kind === 'slice' || !c.alone;
    const w = new World({ peer, slices: c.kind === 'slice', ...(c.kind === 'presenceLater' ? { limits: { PRESENCE_INTERVAL_MS: 0 } } : {}) });
    const faults = new Faults(c.then ? [c.first, c.then] : [c.first]);
    const base = w.clockA.hook;
    w.clockA.hook = (s, p) => {
        base(s, p);
        faults.hit(s, p);
    };
    // what reaches the server from A: pings (when), presence frames (on which connection)
    const pings: number[] = [];
    const presence: { link: Link; state: unknown }[] = [];
    w.net.onUp = (link, raw) => {
        if (link.name !== 'A') return;
        if (raw.startsWith('{"type":"ping"')) pings.push(w.time.t);
        const st = presenceOf(raw);
        if (st !== undefined) presence.push({ link, state: st });
    };
    // the host sets a presence state; one whose call threw leaves the latest state unknown to this property
    let sets = 0;
    let setThrew = false;
    const setP = (): void => {
        const n = ++sets;
        // states of its own (`p` from 1 000: the world's own setter, the transport's in `presenceLater`, counts from 1)
        const state = n % 4 === 0 ? null : { p: 1_000 + n };
        w.lastPresence = state;
        try {
            w.entry('host.presence', () => w.session.setPresence(state));
        } catch {
            setThrew = true;
        }
    };
    const idle = async (n: number): Promise<void> => {
        for (let i = 0; i < n; i++) {
            w.runTasks();
            await w.settleAll();
            await w.advance(STEP_MS);
        }
    };
    await w.begin();
    for (let i = 0; i < c.before; i++) w.edit();
    if (c.extra > 1) setP();
    w.runTasks();
    await w.settleAll();
    switch (c.kind) {
        case 'heartbeat':
            await idle(c.lead);
            faults.armed = true;
            break;
        case 'giveUp': {
            // the connection goes deaf: nothing A writes reaches the server any more (a half-open connection)
            const link = w.linkA();
            if (link) (link.up as unknown as { push: (...x: string[]) => number }).push = () => link.up.length;
            await idle(c.lead);
            faults.armed = true;
            break;
        }
        case 'slice': {
            await w.cut();
            for (let i = 0; i < 2 + c.extra; i++) await w.peerEdit(i + c.lead);
            if (c.alone) w.peer?.session.close();
            // until the welcome with the catch-up came and its first slice is done (the next one waits for a timer)
            const welcomed = (): boolean => w.linkA()?.seen.down.some((raw) => raw.startsWith('{"type":"welcome"')) ?? false;
            for (let i = 0; i < 10 && !welcomed(); i++) {
                await w.advance(1_000);
                await w.settleAll();
            }
            faults.armed = true;
            break;
        }
        case 'reconnect':
            await idle(c.lead);
            faults.armed = true;
            await w.cut();
            break;
        case 'resync': {
            // two checks with a digest the editor's is not: the second resync's hello goes out from its back-off timer
            const check = (): string => JSON.stringify({ type: 'check', rev: w.session.revision, digest: 'x' });
            await w.frame(check());
            await w.settleAll();
            faults.armed = true;
            await w.frame(check());
            break;
        }
        case 'presence':
            // a state inside the interval goes out from the presence timer, which the faults meet
            setP();
            await w.settleAll();
            for (let i = 0; i <= c.extra; i++) setP();
            faults.armed = true;
            break;
        case 'presenceLater':
            // states set in the transport's send: past AFTERS the latest goes out from a timer of 0 ms (07 REQ-C104)
            w.hooks.push({ site: 'wire.send', pos: 'post', nth: w.calls('wire.send', 'post') + 1, times: 9 + c.extra, act: 'presence' });
            faults.armed = true;
            setP();
            break;
        case 'pump':
            // the deferred pump of an edit meets the faults (its clock is read after the flush)
            w.edit();
            faults.armed = true;
            w.runTasks();
            break;
    }
    if (c.pending) w.edit();
    if (c.alone && w.peer && w.peer.session.phase !== 'closed') w.peer.session.close();
    // five minutes with the faults armed (each throws once at most), then an honest clock for five more
    await idle(20);
    faults.armed = false;
    const honest = w.time.t;
    await idle(20);
    w.runTasks();
    await w.settleAll();
    const what = () => `${c.kind}${c.alone ? ', alone' : ''}; faults thrown: ${show(faults.fired)}`;
    const latest = (): string | null => {
        if (setThrew || w.lastPresence === undefined) return null;
        const link = w.linkA();
        const seen = presence.filter((p) => p.link === link).at(-1)?.state ?? null;
        return JSON.stringify(seen) === JSON.stringify(w.lastPresence) ? null : `the server has A's presence ${show(seen)} from its connection, A's latest state is ${show(w.lastPresence)}`;
    };
    try {
        holds(w.escapes() === null, 'REQ-C107', () => `${w.escapes()} (${what()})`);
        const step = await w.inStep();
        holds(step === null, 'REQ-C107,INV-1', () => `ten minutes after the clock threw: ${step} (${what()})`);
        const late = pings.filter((t) => t > honest).length;
        holds(late >= 15, 'REQ-C107,REQ-C11', () => `${late} ping(s) reached the server in the five minutes after the clock was honest again (${what()})`);
        holds(latest() === null, 'REQ-C107,REQ-C41', () => `${latest()} (${what()})`);
        holds(w.accounts() === null, 'INV-10', () => `${w.accounts()} (${what()})`);
        // a later edit and presence state go out too
        w.edit();
        setP();
        await idle(8);
        w.runTasks();
        await w.settleAll();
        const after = await w.inStep();
        holds(after === null, 'REQ-C107,INV-1', () => `two minutes after a later edit: ${after} (${what()})`);
        holds(latest() === null, 'REQ-C107,REQ-C41', () => `after a later state: ${latest()} (${what()})`);
        holds(w.accounts() === null, 'INV-10', () => `${w.accounts()} (${what()})`);
        holds(w.escapes() === null, 'REQ-C107', () => `${w.escapes()} (${what()})`);
    } finally {
        await w.finish();
    }
}

describe('late: timer chains after a clock that threw', () => {
    it('LT1: the heartbeat, slices, presence and pumps go on after one or two throws of the clock', async () => {
        await checkAsync(SEED, 1500, fc.asyncProperty(caseArb, play));
    }, 600_000);
});
