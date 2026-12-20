/**
 * Family hostile-host-value (R10P-B2, R10P-QB1, R12-READFAIL, R12P-B4, R12P-B6, R19P-B3, R28P-QB3, R9P-B6): what the host
 * hands the session (the editor's results and failures, the options, the clock, the transport's events) may throw when
 * read, change between reads, or be no value of the kind asked for. The session reads each once, guarded, and goes on.
 *
 * - H1, 07 REQ-C65 / REQ-C69 / REQ-C71, 08 INV-10: an editor whose `captured`, elements (`toJSON`) or array (`length`)
 *   throw when read, whose elements can be read once and then never again, whose flushes mix in elements that are no
 *   operations, whose unsubscribe throws: every edit the session took keeps one account (what cannot be read once is no
 *   edit), close() throws nothing but the stack's RangeError, nothing escapes, a healed session is in step; and an element
 *   that is no operation is told (CAPTURE_FAILED).
 * - H2, 07 REQ-C72 (R12P-B6, R12-READFAIL): every option is read once, in the constructor: an options object whose members
 *   are getters (answering something else, or throwing, from their second read on) is read once per member however many
 *   connections, hellos and back-offs follow.
 * - H3, 07 REQ-C66 (R10P-QB1): whatever `random` gives (outside [0, 1], NaN, ±Infinity, no number, or it throws), every
 *   delay the session asks of the clock is a finite number from 0 to the longest of its intervals and its back-off.
 * - H4, 07 REQ-C55 / 10 LIM-105 (R19P-B3): a clock whose clearTimeout throws at every call once the session stops does
 *   not keep close() from ending it: the stack's RangeError comes out of the first close() and at most the second
 *   (RESHUTS), another error never; the third call returns; the session ends closed, released and disconnected.
 * - H5, 07 REQ-C107 (R28P-QB3): the stack's RangeError thrown in a step that has no caller of the host's (a timer, the
 *   transport's open, message and close, the scheduled pump) reaches none of them.
 * - H6, 07 REQ-C62 (R9P-B6): an editor that throws what is no Error (undefined, null, a string, a number, an object without
 *   a prototype, a symbol) from flush, apply or load: the session resyncs (or stops with LOAD_FAILED), every `detail`
 *   and `msg` it writes is a string and says what was thrown as 05 REQ-P56's `reasonOf` writes it (LOAD_FAILED the last
 *   value the load threw; an apply-failed resync always with a detail), and every account holds.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { LIMITS, reasonOf } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import type { SessionOptions } from '../../src/index';
import { BASE_WEIGHTS, doStep, planArb, play, verdict, type Weights } from './drive';
import { type Act, FAILURES, isOverflow, overflow, SITES, type Site, World } from './world';

const SEED = propsSeed(20271210);
const READS: readonly Site[] = ['failure.captured', 'op.toJSON', 'array.length', 'editor.unsubscribe', 'editor.flush'];

describe('session hostile host values', () => {
    it('H1: what the editor hands over may throw when read; every account holds and nothing escapes', async () => {
        const weights: Weights = { ...BASE_WEIGHTS, fail: 3 };
        await checkAsync(SEED, 4000, fc.asyncProperty(
            planArb(weights, [...READS, 'any'], ['throw', 'range', 'close', 'pump'], { steps: { min: 3, max: 28, fails: FAILURES }, hooks: { lead: ['throw', 'range', 'throw'], max: 2 }, extras: { junk: true } }),
            fc.constantFrom(...READS),
            fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 2 })), { maxLength: 2 }),
            async (plan, site, failAfter) => {
                const hooks = plan.hooks.map((h, i) => (i === 0 ? { ...h, site } : h));
                const wrap = { ...plan.wrap, toJSON: plan.wrap?.toJSON || failAfter.length > 0, failAfter: new Map(failAfter) };
                const p = await play({ ...plan, hooks, wrap });
                verdict(p, { accounts: 'INV-10,REQ-C65,REQ-C71', closeThrows: 'REQ-C65,REQ-C55', escapes: 'REQ-C107,REQ-C65', step: 'REQ-C71,INV-1', left: 'REQ-C55' });
                const told = p.w.errors.some((e) => e.code === 'CAPTURE_FAILED');
                const stops = plan.steps.some((s) => ['close', 'fatal', 'fail', 'protocol', 'cut', 'restart', 'reject', 'refusePresence'].includes(s.k)) || plan.hooks.length > 0;
                if (!stops && (plan.wrap?.junk?.length ?? 0) > 0 && p.w.editor.junkHanded > 0) holds(told, 'REQ-C69,REQ-C71', () => `${p.w.editor.junkHanded} flush(es) held elements that are no operations, and CAPTURE_FAILED was never told`);
            },
        ));
    }, 120_000);

    it('H2: every option is read once, in the constructor', async () => {
        const weights: Weights = { edit: 4, up: 4, down: 5, tasks: 2, cut: 3, protocol: 1, fire: 2, advance: 2, presence: 1, peer: 1 };
        await checkAsync(SEED + 1, 600, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 4, max: 24 }, hooks: { max: 0 }, schedules: ['deferred', 'sync'], extras: false }), fc.boolean(), fc.constantFrom('throw', 'other'), async (plan, tokenFn, later) => {
            const reads = new Map<string, number>();
            const optionsHook = (o: SessionOptions): SessionOptions => {
                const out = {} as Record<string, unknown>;
                for (const [k, v] of Object.entries(o)) {
                    Object.defineProperty(out, k, {
                        enumerable: true,
                        get: () => {
                            const n = (reads.get(k) ?? 0) + 1;
                            reads.set(k, n);
                            if (n === 1) return v;
                            if (later === 'throw') throw new Error(`option ${k} read again (the property)`);
                            return typeof v === 'function' ? () => {
                                throw new Error(`option ${k} read again and called (the property)`);
                            } : typeof v === 'string' ? `${v}-other` : v;
                        },
                    });
                }
                return out as unknown as SessionOptions;
            };
            const p = await play({ ...plan, peer: plan.peer }, { tokenFn, optionsHook, backoff: { minMs: 250, maxMs: 1_000 } });
            for (const [k, n] of reads) holds(n === 1, 'REQ-C72', () => `the option ${k} was read ${n} times`);
            verdict(p, { accounts: 'INV-10,REQ-C72', step: 'REQ-C72,INV-1' });
        }));
    }, 120_000);

    it('H3: whatever random gives, every delay asked of the clock is finite and within the session\'s intervals', async () => {
        const MAX = 2_000;
        const rnd = fc.oneof(fc.double({ noNaN: false }), fc.constantFrom<unknown>(Number.NaN, Infinity, -Infinity, -1, 2, 1e9, -1e9, '0.5', null, undefined, 'throw'));
        const weights: Weights = { edit: 2, up: 3, down: 4, tasks: 1, cut: 4, protocol: 1, fire: 2, advance: 3 };
        await checkAsync(SEED + 2, 800, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 4, max: 20 }, hooks: { max: 0 }, extras: false }), rnd, async (plan, r) => {
            const random = () => {
                if (r === 'throw') throw new Error('no random (the property)');
                return r;
            };
            const p = await play(plan, { random, backoff: { minMs: 500, maxMs: MAX } });
            const most = Math.max(MAX, LIMITS.PING_INTERVAL_MS);
            for (const d of p.w.clockA.delays) holds(typeof d === 'number' && Number.isFinite(d) && d >= 0 && d <= most, 'REQ-C66,REQ-C61', () => `random gave ${show(r)}; the session asked the clock for a delay of ${show(d)} ms (most ${most})`);
            verdict(p, { accounts: 'INV-10', step: 'REQ-C66,INV-1' });
        }));
    }, 120_000);

    it('H4: a clock whose clearTimeout throws once the session stops does not keep close() from ending it', async () => {
        const weights: Weights = { edit: 4, up: 3, down: 4, tasks: 2, cut: 2, fire: 1, peer: 1, presence: 1 };
        await checkAsync(SEED + 3, 800, fc.asyncProperty(planArb(weights, SITES, ['getters'], { steps: { min: 2, max: 16 }, hooks: { max: 0 }, extras: false }), fc.constantFrom('error', 'stack', 'stack-once'), async (plan, how) => {
            const w = new World({ schedule: plan.schedule, peer: plan.peer });
            await w.begin();
            for (const s of plan.steps) await doStep(w, s);
            const clock = w.clockA;
            let n = 0;
            clock.clearTimeout = (h: unknown) => {
                clock.timers.delete(h as number);
                n++;
                if (how === 'error') throw new Error('clearTimeout threw (the property)');
                if (how === 'stack' || n === 1) throw overflow();
            };
            const outcomes: string[] = [];
            for (let i = 0; i < 3; i++) {
                try {
                    w.session.close();
                    outcomes.push('returned');
                    break;
                } catch (e) {
                    outcomes.push(isOverflow(e) ? 'stack' : `other: ${String(e)}`);
                }
            }
            const phase = w.session.phase;
            const regs = w.editor.live;
            await w.finish();
            holds(!outcomes.some((o) => o.startsWith('other')), 'REQ-C55,LIM-105', () => `close() threw ${show(outcomes)}`);
            holds(outcomes.at(-1) === 'returned', 'REQ-C55,LIM-105', () => `close() called three times did not return (${show(outcomes)})`);
            if (how === 'stack') holds(outcomes[0] === 'stack', 'REQ-C55,LIM-105', () => `the stack's RangeError of clearTimeout did not come out of the first close() (${show(outcomes)})`);
            holds(phase === 'closed' && regs === 0, 'REQ-C55', () => `after close(): ${phase}, ${regs} registration(s) left`);
        }));
    }, 120_000);

    it('H5: the stack\'s RangeError in a step without a caller reaches no timer, transport handler or scheduler', async () => {
        const methods = ['tickNow', 'pumpNow', 'onMessage', 'dispatch', 'onWelcome', 'onEntry', 'onAck', 'onClose', 'onOpen', 'sendHello', 'connect', 'emit', 'drain', 'resync', 'setPhase', 'fatal', 'shut', 'repay', 'proceed', 'catchUpStep', 'sendInflight', 'flushEditor', 'copyHanded', 'rearmChains', 'reconnectIfStranded', 'afterClose'];
        const weights: Weights = { ...BASE_WEIGHTS, fatal: 1, fail: 1 };
        await checkAsync(SEED + 4, 3000, fc.asyncProperty(
            planArb(weights, SITES, ['getters', 'pump', 'tick', 'close', 'fatal'] as Act[], { steps: { min: 3, max: 26 }, hooks: { max: 1 }, extras: { outs: true } }),
            fc.record({ method: fc.constantFrom(...methods), nth: fc.integer({ min: 1, max: 30 }), times: fc.integer({ min: 1, max: 2 }) }),
            async (plan, inj) => {
                const p = await play({ ...plan, inject: [inj] });
                verdict(p, { escapes: 'REQ-C107', accounts: 'INV-10,REQ-C107' });
            },
        ));
    }, 120_000);

    it('H6: what is no Error thrown by the editor is written as a string, and every account holds', async () => {
        const weights: Weights = { ...BASE_WEIGHTS, fail: 1, protocol: 2, peer: 3 };
        await checkAsync(SEED + 5, 3000, fc.asyncProperty(
            planArb(weights, ['editor.flush', 'editor.apply', 'editor.load'], ['odd'], { steps: { min: 3, max: 26 }, hooks: { lead: ['odd'], max: 2 }, extras: false }),
            async (plan) => {
                const p = await play({ ...plan, peer: true });
                for (const d of p.w.resyncDetails) holds(d === undefined || typeof d === 'string', 'REQ-C62', () => `a resync detail is ${show(d)}`);
                for (const e of p.w.errors) holds(typeof e.msg === 'string', 'REQ-C62', () => `an error's msg is ${show(e.msg)}`);
                // what it writes says what was thrown, as 05 REQ-P56's `reasonOf` writes any value: LOAD_FAILED the last value the
                // editor's load threw; an apply-failed resync always says why (what apply threw, or what is malformed)
                const loads = p.w.oddThrown.filter((o) => o.site === 'editor.load');
                for (const e of p.w.errors.filter((x) => x.code === 'LOAD_FAILED')) {
                    const want = loads.length ? `the document could not be loaded: ${reasonOf(loads.at(-1)!.v)}` : null;
                    holds(e.msg === want, 'REQ-C62,REQ-P56', () => `LOAD_FAILED says ${show(e.msg)}; the load threw ${loads.length ? show(loads.at(-1)!.v) : 'nothing'}`);
                }
                for (const r of p.w.views[1].resyncs.filter((x) => x.reason === 'apply-failed')) holds(typeof r.detail === 'string' && r.detail.length > 0, 'REQ-C62,REQ-P56', () => `an apply-failed resync says ${show(r.detail)}`);
                verdict(p, { accounts: 'INV-10,REQ-C62', escapes: 'REQ-C107', step: 'REQ-C62,INV-1', closeThrows: 'REQ-C62' });
            },
        ));
    }, 120_000);
});
