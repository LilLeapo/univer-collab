/**
 * Edits that move between the session's own lists, the refused values' rule, and the rules kept compiled (family
 * "stack-exhaustion": R29P-B3, R29P-B4, R29P-A1).
 *
 * - LS1, 07 REQ-C109, 08 INV-10: a host that replaces `Array.prototype.push`, `unshift`, `splice`, `shift` or `indexOf`
 *   (a replacement that throws the stack's RangeError once, at a generated call on the session's lists), or
 *   `JSON.stringify` (the same, at a generated call made by the session), while the session runs: the session never
 *   calls a replaced array method on its own lists (`handed`, `buffer`, `unreported`, `refused`: it took the moving
 *   methods at module load), and every edit is committed or reported once.
 * - LS2, 07 REQ-C20, REQ-C85, REQ-C109 (2): a digest check (a `check` frame of the server with the room's digest at the
 *   session's revision, or a `pong` with one) that arrives while edits the editor handed over wait in the session (a
 *   flush put back after an element's copy ran out of the stack, or one the check's own flush takes) never makes it
 *   resync as `diverged`: what waits is sent first; every edit is committed or reported once.
 * - LS3, 05 REQ-P60 (round 29), 07 REQ-C109: a refused value (a thenable that is no promise, as an element of a flush or
 *   as the whole of it, one object handed over by one flush or by several) gets REQ-P57's rule once in the life of the
 *   session, however often a copy that ran out of the stack refuses it again; no rejection is left unhandled.
 * - LS4, 07 REQ-C110 (2), 05 REQ-P74: every step of an open session ends with the rules run again: within each call of
 *   the host's, timer, transport event or scheduled task that ran a step of the session and left it open, the rule's own
 *   promise had its `constructor` read while `Error.stackTraceLimit` was 0 (the one effect of `warmRules()` the caller's
 *   code sees), and `Error.stackTraceLimit` is given back afterwards.
 * - LS5, 07 REQ-C109, 08 INV-10: a host whose stack runs out while the session puts a copied operation into its queue
 *   (an `Array.prototype` element setter that throws the stack's RangeError once, at a generated write into `buffer` or
 *   `unreported`) loses no edit: the flush stays in `handed` until its operations are in the queue.
 *
 * Generated: the session batch's plans (`drive.ts`: edits, pumps, ticks, scheduled tasks, frames both ways, timers,
 * time, the peer's edits, cuts, restarts, editor failures of four kinds, closes, the schedule, the flush wrapping with
 * copies that run out of the stack), and per property the hostile built-in and its call, the check's timing, the
 * refused values' placement and sharing, the element write that runs out.
 *
 * Deviations (stated in the batch record): white-box reads of the session's private lists (`handed`, `buffer`,
 * `unreported`, `refused`) and step count (`steps`); built-ins replaced for the synchronous part of each call into the
 * session (`World.entry` wrapped on the instance), given back after it; `World.editor.flush` wrapped on the instance (LS3).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { BASE_WEIGHTS, doStep, type Plan, planArb, type Step } from './drive';
import { ACTS, marksIn, overflow, SITES, World, type WorldOptions } from './world';
import { Unhandled } from './proto-thenables';

const SEED = propsSeed(20271411);

// ---- the frame ---------------------------------------------------------------------------------------------------

/** white-box: the session's own lists of edits and refused values, and the steps it began */
interface Inside {
    handed: unknown[];
    buffer: unknown[];
    unreported: unknown[];
    refused: unknown[];
    steps: number;
}
const inside = (w: World): Inside => w.session as unknown as Inside;
const listName = (w: World, x: unknown): string | null => {
    const s = inside(w);
    return x === s.handed ? 'handed' : x === s.buffer ? 'buffer' : x === s.unreported ? 'unreported' : x === s.refused ? 'refused' : null;
};

/** `enter` and `leave` around the synchronous part of every outermost call into A (the world's `entry`) */
function aroundEntries(w: World, enter: (name: string) => void, leave: (name: string) => void): void {
    const inner = World.prototype.entry;
    let depth = 0;
    w.entry = function <T>(this: World, name: string, f: () => T): T {
        if (depth++ === 0) enter(name);
        try {
            return inner.call(this, name, f) as T;
        } finally {
            if (--depth === 0) leave(name);
        }
    };
}

/** a step of a plan; the host's pump and tick are the host's calls (`World.host`) */
async function act(w: World, s: Step): Promise<void> {
    if (s.k === 'pump' || s.k === 'tick') return w.host(s.k);
    return doStep(w, s);
}

interface Ended {
    w: World;
    healed: boolean;
    open: boolean;
    step: string | null;
}

/** the world of `plan`, with `setup` done before A starts: begun, every step done, healed, then closed by the host */
async function playWith(plan: Plan, o: Partial<WorldOptions>, setup: (w: World) => void): Promise<Ended> {
    const { steps, hooks, schedule, peer, early, ...extras } = plan;
    const w = new World({ ...o, ...extras, hooks, schedule, peer });
    setup(w);
    await w.begin(early ? async () => {
        for (const s of early) await act(w, s);
    } : undefined);
    for (const s of steps) await act(w, s);
    let healed = await w.heal(40, true, true);
    if (healed && w.session.phase !== 'closed' && (w.editor.mayDiverge() || w.stackActs > 0)) {
        await w.digestRound();
        healed = await w.heal(40, true, true);
    }
    const open = w.session.phase !== 'closed';
    const step = healed && open ? await w.inStep() : null;
    await w.finish();
    return { w, healed, open, step };
}

const ctx = (w: World): string => `; resyncs ${show(w.resyncReasons)}; errors ${show(w.errors.map((e) => e.code))}; threw ${show(w.threw.map(String).slice(0, 3))}`;

/** the end every world is checked by */
function ends(e: Ended, o: { step: boolean }): void {
    const { w } = e;
    holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}${ctx(w)}`);
    holds(w.escapes() === null, 'REQ-C107', () => `escaped: ${w.escapes()}${ctx(w)}`);
    holds(w.afterClosed() === null, 'REQ-C84', () => `${w.afterClosed()}${ctx(w)}`);
    if (o.step && !w.startThrew) {
        holds(e.healed, 'INV-1', () => `A did not come to rest when healed (${w.session.phase})${ctx(w)}`);
        holds(e.step === null, 'INV-1', () => `${e.step}${ctx(w)}`);
    }
}

const WEIGHTS = { ...BASE_WEIGHTS, restart: 1, close: 1 };
const plans = (max = 18): fc.Arbitrary<Plan> => planArb(WEIGHTS, SITES, ACTS, { steps: { min: 2, max }, hooks: { max: 0 }, extras: { outs: true } });

// ---- LS1: replaced built-ins ---------------------------------------------------------------------------------------

const METHODS = ['push', 'unshift', 'splice', 'shift', 'indexOf'] as const;
type Hostile = (typeof METHODS)[number] | 'stringify';

/** the session's own frame: a call of `JSON.stringify` made by `client/src/session.ts` */
function bySession(): boolean {
    const o: { stack?: string } = {};
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 4;
    try {
        Error.captureStackTrace(o, bySession);
    } finally {
        Error.stackTraceLimit = limit;
    }
    // [0] "Error", [1] the replacement, [2] its caller
    return /client[\\/]src[\\/]session\.ts/.test(o.stack?.split('\n')[2] ?? '');
}

describe('late: stack exhaustion, the session\'s own lists, the rules kept compiled', () => {
    it('LS1: a replaced array method is never called on the session\'s lists; a replaced JSON.stringify loses no edit', async () => {
        await checkAsync(SEED, 1500, fc.asyncProperty(plans(), fc.constantFrom<Hostile>(...METHODS, 'stringify'), fc.integer({ min: 1, max: 6 }), async (plan, hostile, k) => {
            const called: string[] = [];
            let n = 0;
            let threw = 0;
            const e = await playWith(plan, {}, (w) => {
                const proto = Array.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
                const orig = (hostile === 'stringify' ? JSON.stringify : proto[hostile]!) as (...x: unknown[]) => unknown;
                const replacement = hostile === 'stringify'
                    ? function (this: unknown, ...a: unknown[]): unknown {
                          if (bySession() && ++n === k) {
                              threw++;
                              w.editor.stackEverywhere++;
                              throw overflow();
                          }
                          return orig.apply(JSON, a);
                      }
                    : function (this: unknown, ...a: unknown[]): unknown {
                          const list = listName(w, this);
                          if (list !== null) {
                              called.push(`${hostile} on ${list}`);
                              if (++n === k) {
                                  threw++;
                                  w.editor.stackEverywhere++;
                                  throw overflow();
                              }
                          }
                          return orig.apply(this, a);
                      };
                aroundEntries(
                    w,
                    () => {
                        if (hostile === 'stringify') (JSON as { stringify: unknown }).stringify = replacement;
                        else proto[hostile] = replacement;
                    },
                    () => {
                        if (hostile === 'stringify') (JSON as { stringify: unknown }).stringify = orig;
                        else proto[hostile] = orig;
                    }
                );
            });
            holds(called.length === 0, 'REQ-C109', () => `the host's replaced Array.prototype.${hostile} was called on the session's own lists: ${show(called.slice(0, 6))}${ctx(e.w)}`);
            // 10 LIM-182 (1), (3): where the stack runs out the session may be left to the host's next call; in step only without it
            ends(e, { step: threw === 0 });
        }));
    }, 600_000);

    // ---- LS2: a digest check while edits wait ----------------------------------------------------------------------

    it('LS2: a digest check that arrives while handed-over edits wait never resyncs as diverged', async () => {
        const caseArb = fc.record({
            schedule: fc.constantFrom<'deferred' | 'sync' | 'never'>('deferred', 'sync', 'never'),
            peer: fc.boolean(),
            before: fc.integer({ min: 0, max: 2 }),
            rounds: fc.array(fc.record({
                edits: fc.integer({ min: 1, max: 4 }),
                // at most RECOPIES (2) copies of a flush run out of the stack: no element is taken for no operation (10 LIM-182 (2))
                outs: fc.oneof(
                    fc.constant<[number, number][]>([]),
                    fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 2 })).map((t): [number, number][] => [t]),
                    fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 })).filter(([a, b]) => a !== b).map(([a, b]): [number, number][] => [[a, 1], [b, 1]])
                ),
                trigger: fc.constantFrom<'pump' | 'tasks' | 'tick' | 'none'>('pump', 'tasks', 'tick', 'none'),
                check: fc.constantFrom<'frame' | 'pong' | 'both'>('frame', 'pong', 'both'),
                peerEdit: fc.boolean(),
            }), { minLength: 1, maxLength: 3 }),
        });
        await checkAsync(SEED + 1, 1000, fc.asyncProperty(caseArb, async (c) => {
            const w = new World({ schedule: c.schedule, peer: c.peer, wrap: { toJSON: true, outs: new Map(), from: 1 } });
            try {
                await w.begin();
                for (let i = 0; i < c.before; i++) w.entry('user.edit', () => w.edit());
                await w.heal(12, false);
                for (const r of c.rounds) {
                    if (r.peerEdit) await w.peerEdit(2);
                    await w.settleAll();
                    // the elements' copies run out of the stack `times` times in every flush from now on (put back, copied again)
                    w.editor.wrap = { ...w.editor.wrap, outs: new Map(r.outs) };
                    for (let i = 0; i < r.edits; i++) w.entry('user.edit', () => w.edit());
                    if (r.trigger === 'pump' || r.trigger === 'tick') w.host(r.trigger);
                    else if (r.trigger === 'tasks') w.runTasks();
                    // the server's check of the room's digest at A's revision, and a ping with A's revision answered
                    const room = await w.net.hub.peek('doc');
                    if (room && room.head === w.session.revision) {
                        if (r.check === 'frame' || r.check === 'both') await w.frame(JSON.stringify({ type: 'check', rev: room.head, digest: room.digest() }));
                        if (r.check === 'pong' || r.check === 'both') await w.frame(JSON.stringify({ type: 'pong', t: w.time.t, rev: room.head, digest: room.digest() }));
                    }
                    w.editor.wrap = { ...w.editor.wrap, outs: new Map() };
                    await w.heal(12, false, true, 1_000);
                }
                await w.heal(40, true);
                if (w.editor.mayDiverge() && w.session.phase !== 'closed') {
                    await w.digestRound();
                    await w.heal(40, true);
                }
                const diverged = w.resyncReasons.filter((x) => x === 'diverged').length;
                holds(diverged === 0 || w.editor.mayDiverge(), 'REQ-C20,REQ-C85,REQ-C109', () => `resynced as diverged ${diverged} time(s) with every edit handed over and taken (resyncs ${show(w.resyncReasons)}; details ${show(w.resyncDetails)})`);
                const step = await w.inStep();
                holds(step === null, 'INV-1', () => `${step}${ctx(w)}`);
            } finally {
                await w.finish();
            }
            holds(w.accounts() === null, 'INV-10', () => `${w.accounts()}${ctx(w)}`);
            holds(w.escapes() === null, 'REQ-C107', () => `escaped: ${w.escapes()}${ctx(w)}`);
        }));
    }, 600_000);

    // ---- LS3: the refused values' rule, once ------------------------------------------------------------------------

    it('LS3: a refused thenable gets the rule once in the session\'s life, however often a copy refuses it', async () => {
        const refusing = fc.record({
            where: fc.constantFrom<'element' | 'result'>('element', 'element', 'result'),
            at: fc.integer({ min: 0, max: 3 }),
            shared: fc.boolean(),
            from: fc.integer({ min: 1, max: 3 }),
            every: fc.integer({ min: 1, max: 2 }),
        });
        await checkAsync(SEED + 2, 1000, fc.asyncProperty(plans(14), refusing, async (plan, rf) => {
            const watcher = new Unhandled().on();
            const calls = new Map<object, number>();
            let thenables = 0;
            let shared: object | null = null;
            const thenable = (): object => {
                if (rf.shared && shared) return shared;
                const id = ++thenables;
                const t = {
                    then: (_ok: unknown, no?: (e: unknown) => void): void => {
                        calls.set(t, (calls.get(t) ?? 0) + 1);
                        no?.(new Error(`a thenable the editor handed over (${id}, the property)`));
                    },
                };
                calls.set(t, 0);
                shared = t;
                return t;
            };
            let e: Ended;
            try {
                e = await playWith({ ...plan, wrap: { ...plan.wrap, toJSON: true } }, {}, (w) => {
                    const ed = w.editor;
                    const base = ed.flush.bind(ed);
                    let flushes = 0;
                    ed.flush = (final?: boolean): Op[] => {
                        // the test's own editor: what it holds before the flush (the marks a thenable for a result takes away)
                        const held = marksIn((ed as unknown as { pending: Op[] }).pending);
                        const out = base(final);
                        const n = ++flushes;
                        if (out.length === 0 || n < rf.from || (n - rf.from) % rf.every !== 0) return out;
                        if (rf.where === 'result') {
                            // no list at all: what the editor held is lost with it (nobody's, 04 REQ-AD59 not kept)
                            for (const m of held) ed.unowned.add(m);
                            return thenable() as unknown as Op[];
                        }
                        const els = Array.from(out as unknown as ArrayLike<unknown>);
                        els.splice(Math.min(rf.at, els.length), 0, thenable());
                        return els as Op[];
                    };
                });
                for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
            } finally {
                watcher.off();
            }
            const twice = [...calls.values()].filter((x) => x > 1);
            holds(twice.length === 0, 'REQ-P60,REQ-C109', () => `a refused thenable's then was called ${show([...calls.values()])} times (the rule runs once in the session's life)${ctx(e.w)}`);
            holds(watcher.seen.length === 0, 'REQ-P60,REQ-P51', () => `unhandled rejection(s): ${show(watcher.seen)}${ctx(e.w)}`);
            ends(e, { step: false });
        }));
    }, 600_000);

    // ---- LS4: the rules run again at the end of every step ----------------------------------------------------------

    it('LS4: every step of an open session ends with the rules run again, Error.stackTraceLimit given back', async () => {
        await checkAsync(SEED + 3, 400, fc.asyncProperty(plans(), async (plan) => {
            const missing: string[] = [];
            const notBack: string[] = [];
            let hushed = 0;
            let steps0 = 0;
            let limit0: unknown;
            const desc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor')!;
            const e = await playWith(plan, {}, (w) => {
                aroundEntries(
                    w,
                    () => {
                        hushed = 0;
                        steps0 = inside(w).steps;
                        limit0 = Error.stackTraceLimit;
                        Object.defineProperty(Promise.prototype, 'constructor', {
                            configurable: true,
                            get() {
                                if (Error.stackTraceLimit === 0) hushed++;
                                return Promise;
                            },
                        });
                    },
                    (name) => {
                        Object.defineProperty(Promise.prototype, 'constructor', desc);
                        if (Error.stackTraceLimit !== limit0) notBack.push(`${name}: ${String(Error.stackTraceLimit)}`);
                        const ran = inside(w).steps - steps0;
                        if (ran > 0 && w.session.phase !== 'closed' && hushed === 0) missing.push(`${name} (${ran} step(s))`);
                    }
                );
            });
            holds(missing.length === 0, 'REQ-C110,REQ-P74', () => `calls into the open session that ran steps and did not run the rules at their end: ${show(missing.slice(0, 5))} of ${missing.length}${ctx(e.w)}`);
            holds(notBack.length === 0, 'REQ-P74', () => `Error.stackTraceLimit not given back after: ${show(notBack.slice(0, 5))}`);
            ends(e, { step: true });
        }));
    }, 600_000);

    // ---- LS5 (last: an element accessor on Array.prototype slows every array of the worker afterwards) -------------

    it('LS5: a stack that runs out while a copied operation goes into the queue loses no edit', async () => {
        const INDEXES = 24;
        await checkAsync(SEED + 4, 400, fc.asyncProperty(plans(14), fc.integer({ min: 1, max: 6 }), async (plan, k) => {
            let n = 0;
            let threw = 0;
            const proto = Array.prototype as unknown as Record<number, unknown>;
            const e = await playWith(plan, {}, (w) => {
                const target = (x: unknown): boolean => {
                    const s = inside(w);
                    return x === s.buffer || x === s.unreported;
                };
                aroundEntries(
                    w,
                    () => {
                        for (let i = 0; i < INDEXES; i++) {
                            Object.defineProperty(proto, i, {
                                configurable: true,
                                get: () => undefined,
                                set(this: unknown[], v: unknown) {
                                    if (target(this) && ++n === k) {
                                        threw++;
                                        w.editor.stackEverywhere++;
                                        throw overflow();
                                    }
                                    Object.defineProperty(this, i, { value: v, writable: true, enumerable: true, configurable: true });
                                },
                            });
                        }
                    },
                    () => {
                        for (let i = 0; i < INDEXES; i++) delete proto[i];
                    }
                );
            });
            ends(e, { step: threw === 0 });
        }));
    }, 600_000);
});
