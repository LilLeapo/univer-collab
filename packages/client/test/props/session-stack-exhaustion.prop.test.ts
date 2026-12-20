/**
 * Family stack-exhaustion (R17P-B2, R18P-B1, R18P-B2, R19P-B2, R20P-B1, R21P-B1, R21P-B2, R22P-B3, R27P-A1, R28P-A2, R28P-A3,
 * R28P-A4, R28P-A5, R28P-B1): the host's stack may run out at any call the session makes: in the host's code (a function,
 * a `toJSON`, a getter) or at a call of one of the session's own functions. Whatever call it is, as long as it is not the
 * same copy three times in a row (10 LIM-182 (2)):
 *
 * - S1, 08 INV-10 / 07 REQ-C85, REQ-C89, REQ-C103, REQ-C105, REQ-C106, REQ-C108: every edit keeps one account: what was
 *   handed over is the session's from then on, a copy that threw is redone, a stop that threw owes its report to the next
 *   close() (which the host calls again when one threw); close() throws nothing but the stack's RangeError, and after a
 *   few calls it returns;
 * - S1, 07 REQ-C84 / REQ-C55 / REQ-C78: the stopped session ends shut (no timer, no registration, no connection; a shut
 *   that threw is finished by the end of its step) and nothing a live session does happens after it; except what 10
 *   LIM-182 lets the stack leave: a registration of a start() that ran out, the timers of a setTimeout that threw after it
 *   armed one (the heartbeat's chain may then run twice), and what a close() that threw the stack's RangeError before the
 *   session was closed leaves until it is (the world counts that close() as closing only once it has);
 * - S1, 08 INV-10 under 10 LIM-182 (2): edits of a flush (or failure) whose copy ran out of stack more than RECOPIES (2)
 *   times, and edits a `captured` getter held when the stack ran out in it (that getter throwing), may be lost: only "at
 *   most once" holds for them;
 * - S1, 07 REQ-C107: nothing reaches a timer, the transport or the scheduler (`quietly`);
 * - S1, 07 REQ-C86 / REQ-C107 (R19P-B2, R29): healed, a session that did not stop has a timer of its own armed (the
 *   heartbeat, a reconnect, a slice that a throw cut off is armed again by the end of a step). Not that it is in step
 *   with the server: 10 LIM-182 (3) accepts a state machine stopped half-way (a frame whose handling ran out of stack is
 *   lost; the session stays behind, settled, until the next entry or close()), the accounts unharmed;
 * - S2, 07 REQ-C71 (1) (R20P-B1, R21P-B2): only a RangeError whose prototype's own name is RangeError (any realm) and whose
 *   own message data starts with the stack's text is the stack running out: an element whose `toJSON` throws another
 *   RangeError (`Invalid array length`, a subclass with the stack's message, a message that is a getter) is no operation,
 *   told once, and nothing but the stack's RangeError (of any realm) comes out of pump() or close(); one that throws the
 *   stack's RangeError of another realm is copied again and keeps its account (an editor that handed over what is no
 *   operation is found out by the digest check, which the world runs before it looks at the step).
 *
 * The white-box part (said so in the batch record): S1 replaces, on the instance, one of the session's own methods by one
 * whose n-th call throws the engine's RangeError before it runs (as the example tests of rounds 17 to 28 inject it), once
 * or twice in a row. S2 makes the other realm's RangeError with `node:vm`.
 *
 * Generator: the worlds of `drive.ts` (edits, frames, timers, remote edits, cuts, failures, stops, snapshot welcomes),
 * flushes wrapped in `toJSON`s that throw the stack's RangeError once or twice, the host's functions throwing it at their
 * n-th call, and one injected method of the session's (`METHODS`) at its n-th call (1 to 40), 1 or 2 times.
 */
import vm from 'node:vm';
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { BASE_WEIGHTS, planArb, play, verdict, type Weights } from './drive';
import { type Act, FAILURES, SITES, type Site } from './world';

const SEED = propsSeed(20271203);
const ALL_SITES: readonly Site[] = [...SITES, 'any'];
/** the session's own methods a stack may run out at the call of */
const METHODS = [
    'emit', 'flushEditor', 'finalFlush', 'copyHanded', 'takeFlush', 'takeOp', 'capturedOf', 'unconfirmed', 'repay', 'shut', 'tellUntaken',
    'reportUnreported', 'pumpNow', 'tickNow', 'sendInflight', 'send', 'dropWire', 'forgetConnection', 'onWelcome', 'onEntry', 'onAck', 'resync',
    'setPhase', 'later', 'clear', 'clearClosed', 'connect', 'onOpen', 'sendHello', 'reconnectIfStranded', 'rearmChains', 'armTick',
    'pacePresence', 'presenceNow', 'presenceLater', 'catchUpStep', 'proceed', 'armSlice', 'dispatch', 'onMessage', 'onClose', 'renewId', 'fatal',
    'closeNow', 'giveUp', 'caughtUp', 'onCheck', 'backoff', 'requestPump', 'afterClose', 'heldError',
] as const;
const WEIGHTS: Weights = { ...BASE_WEIGHTS, fail: 2, fatal: 1, close: 2, restart: 1 };
const ACTS: readonly Act[] = ['close', 'pump', 'tick', 'presence', 'edit', 'deliver', 'cut', 'fatal'];

/**
 * The stack's RangeError as an engine throws it, of this realm or another: a RangeError itself (no subclass), whose own
 * `message` is a value (no getter) that is V8's text (07 REQ-C71's `stackOut`)
 */
function stackOf(e: unknown): boolean {
    if (typeof e !== 'object' || e === null) return false;
    const d = Object.getOwnPropertyDescriptor(e, 'message');
    if (!d || !('value' in d) || d.value !== 'Maximum call stack size exceeded') return false;
    const proto = Object.getPrototypeOf(e) as { constructor?: { name?: string } } | null;
    if (proto === RangeError.prototype) return true;
    const parent = proto ? (Object.getPrototypeOf(proto) as { constructor?: { name?: string } } | null) : null;
    return !(e instanceof RangeError) && proto?.constructor?.name === 'RangeError' && parent?.constructor?.name === 'Error';
}

describe('session stack exhaustion', () => {
    it('S1: the stack running out at any call keeps every account, ends shut, lets nothing escape, and heals', async () => {
        const injected = fc.record({ method: fc.constantFrom(...METHODS), nth: fc.integer({ min: 1, max: 40 }), times: fc.integer({ min: 1, max: 2 }) });
        const stack = fc.record({ site: fc.constantFrom(...ALL_SITES), pos: fc.constantFrom<'pre' | 'post'>('pre', 'post'), nth: fc.integer({ min: 1, max: 40 }), times: fc.integer({ min: 1, max: 2 }), act: fc.constant<Act>('stack') });
        await checkAsync(SEED, 6000, fc.asyncProperty(
            planArb(WEIGHTS, ALL_SITES, ACTS, { steps: { min: 3, max: 28, fails: FAILURES }, hooks: { max: 1 }, extras: { outs: true, junk: true } }),
            fc.option(injected, { nil: undefined, freq: 3 }),
            fc.option(stack, { nil: undefined }),
            async (plan, inj, st) => {
                const p = await play({ ...plan, hooks: [...plan.hooks, ...(st ? [st] : [])], inject: inj ? [inj] : [] });
                verdict(p, {
                    accounts: 'INV-10,REQ-C85,REQ-C89,REQ-C103,REQ-C108',
                    closed: 'REQ-C84',
                    left: 'REQ-C55,REQ-C78,REQ-C85',
                    closeThrows: 'REQ-C85,REQ-C89',
                    escapes: 'REQ-C107',
                });
                holds(!p.healed || !p.unarmed, 'REQ-C86,REQ-C107', () => `A came to rest, not closed, with no timer of its own armed (phase ${p.w.session.phase}, connections ${p.w.net.live('A').length})`);
                holds(p.w.session.phase === 'closed', 'REQ-C89,REQ-C85', () => `close() called four times left the session ${p.w.session.phase}`);
            },
        ));
    }, 120_000);

    it('S2: only the stack\'s RangeError (of any realm) is the stack running out; others are no operation and nothing throws', async () => {
        const realm = () => vm.runInNewContext('new RangeError("Maximum call stack size exceeded")') as unknown;
        const weights: Weights = { edit: 6, pump: 2, tasks: 3, up: 4, down: 5, peer: 1, close: 1, fatal: 1, protocol: 1 };
        await checkAsync(SEED + 1, 2500, fc.asyncProperty(
            planArb(weights, SITES, ['getters'], { steps: { min: 3, max: 24 }, hooks: { max: 0 }, extras: false }),
            fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.constantFrom<'range' | 'subclass' | 'getter'>('range', 'subclass', 'getter')), { maxLength: 2 }),
            fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 2 })), { maxLength: 2 }),
            fc.integer({ min: 1, max: 3 }),
            async (plan, bad, foreign, from) => {
                const badMap = new Map(bad);
                const foreignMap = new Map(foreign.filter(([i]) => !badMap.has(i)));
                const p = await play(plan, { wrap: { toJSON: true, length: false, from, outs: new Map(), bad: badMap, foreign: foreignMap, realm } });
                verdict(p, { accounts: 'INV-10,REQ-C71', closed: 'REQ-C84', escapes: 'REQ-C107', step: 'REQ-C71,INV-1' });
                // the stack's RangeError of another realm is the stack's: it goes on to the caller as the engine's does (07 REQ-C85,
                // REQ-C89); nothing else comes out of a public method
                const others = p.w.threw.filter((e) => !stackOf(e));
                holds(others.length === 0, 'REQ-C71,REQ-C85', () => `a public method threw ${show(others.map(String))}`);
            },
        ));
    }, 120_000);
});
