/**
 * Round 28 of the protocol review (docs/reviews/2026-12-15-r28-triage-protocol.md), the session (07, 05 REQ-P60, 08 INV-10):
 * - R28P-A1 (07 REQ-C79): a tick() asked for inside the tick done after a step is done once more, then no more (a clock
 *   whose `now()` calls tick() made one tick() and the heartbeat's timer never return); and the family: at most AFTERS
 *   requests after a step, of all kinds (a clock's `now()` asking for a pump and an editor's `flush` asking for a tick;
 *   PRESENCE_INTERVAL_MS 0 with a `send` that sets a state).
 * - R28P-A2 (07 REQ-C71): the RangeError the session makes for a copy it cannot check says STACK_OUT first, and is the stack
 *   running out when it comes back through an outer copy's `toJSON` (reviewer A's o1: the host replaced `Object.keys`).
 * - R28P-A3 (07 REQ-C85): what close() took to return and did not (its step threw after) is owed to the next close()
 *   (reviewer A's m7).
 * - R28P-A5 (07 REQ-C71): RECOPIES counted once a step: one host call on a live session does not spend it (reviewer A's l1).
 * - R28P-A6 (07 REQ-C103 point 2): the put-back flush is reported as `discarded` (reviewer A's MA13). MA1–MA3 (the
 *   intrinsic `then`, the own `constructor`) need a host that changed the promise machinery: session.cold.p28.test.ts.
 * - R28P-B1 (07 REQ-C89): a snapshot welcome whose final flush ran out of the stack with nothing captured is not taken, at
 *   most REASKS times in a row (reviewer B's p8, p8b).
 * - R28P-B2 (05 REQ-P60): a rejected promise in a flush put back gets its handler at once (reviewer B's p9).
 * - R28P-B3 (07 REQ-C103): the outer copy's `refusing` given back after a nested copy (reviewer B's p11, the killer of W8).
 * - B's QB3 (05's summary): what a timer's step throws reaches nobody.
 * Every count is bounded by a guard in the host's code (the old code ran without end): no test relies on a timeout.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { describe, expect, it } from 'vitest';
import { bookToJson, emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const STACK = 'Maximum call stack size exceeded';
const stackError = (): RangeError => new RangeError(STACK);
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));
const nameOf = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message.slice(0, 60)}` : String(e));
const lostMarks = (l: Lost): string[] => [...marksOf(l.discarded), ...marksOf(l.uncertain)];
const GUARD = 1000;

/** atomic, as ModelEditor's: an entry of the script is used up only once its result is in hand */
class Scripted extends ModelEditor {
    script: ((final: boolean) => unknown)[] = [];
    flushes = 0;
    onFlush: (final: boolean) => void = () => {};
    override flush(final: boolean): never {
        this.flushes++;
        this.onFlush(final);
        const f = this.script[0];
        const out = f ? f(final) : super.flush(final);
        if (f) this.script.shift();
        return out as never;
    }
}

interface Opts {
    /** the clock the session gets, made from the world's FakeClock */
    clock?: (c: FakeClock) => { now(): number; setTimeout(f: () => void, ms: number): unknown; clearTimeout(t: unknown): void };
    /** wraps each Wire the session gets */
    wire?: (w: { send(raw: string): void; close(): void }) => { send(raw: string): void; close(): void };
    limits?: Record<string, number>;
    schedule?: (f: () => void) => void;
    start?: boolean;
}

/** a real Hub, the testkit's Net and FakeClock, session A with a scripted editor */
async function live(o: Opts = {}) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ storage, create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const ed = new Scripted(emptyBook());
    const connector = net.connector('A');
    const session = new Session({
        unit: 'doc',
        editor: ed,
        connect: o.wire ? (h: never) => o.wire!(connector(h) as never) : connector,
        clock: o.clock ? o.clock(clock) : clock,
        random: () => 0.5,
        schedule: o.schedule ?? ((f: () => void) => void clock.setTimeout(f, 0)),
        newKey: () => 'A.key',
        firstSeq: () => 0,
        ...(o.limits ? { limits: o.limits } : {}),
    } as never);
    const heard: string[] = [];
    const events: string[] = [];
    const errors: string[] = [];
    const kinds: string[] = [];
    session.on('resync', (i) => void heard.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
    session.on('stopped', (i) => {
        heard.push(...marksOf(i.discarded), ...marksOf(i.uncertain));
        events.push(`stopped(${i.code}:${[...marksOf(i.discarded), ...marksOf(i.uncertain)].join('+')})`);
        kinds.push(`discarded ${marksOf(i.discarded).join('+')}; uncertain ${marksOf(i.uncertain).join('+')}`);
    });
    session.on('phase', (p) => void events.push(`phase(${p})`));
    session.on('error', (e) => void errors.push(`${e.code}${e.fatal ? ' (fatal)' : ''}`));
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    if (o.start !== false) {
        session.start();
        await run(4);
    }
    /** the marks committed: in the stored document or the loaded room */
    const history = async (): Promise<string[]> => {
        const room = await hub.peek('doc');
        const stored = await storage.load('doc');
        const text = `${room ? JSON.stringify(bookToJson(room.state())) : ''} ${stored ? JSON.stringify(stored) : ''}`;
        return [...new Set([...text.matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!))];
    };
    const accounts = async (marks: string[], returned: Lost[]): Promise<Record<string, number>> => {
        const all = [...(await history()), ...heard, ...returned.flatMap(lostMarks)];
        return Object.fromEntries(marks.map((m) => [m, all.filter((x) => x === m).length]));
    };
    const handed = (): number => (session as unknown as { handed: unknown[] }).handed.length;
    return { clock, net, hub, session, ed, heard, events, errors, kinds, run, history, accounts, handed };
}

/** the host's close(), again while it throws (10 LIM-182 (1)), at most 4 times */
function closeUntil(session: Session): { lost: Lost; threw: string[] } {
    const threw: string[] = [];
    for (let i = 0; i < 4; i++) {
        try {
            return { lost: session.close(), threw };
        } catch (e) {
            threw.push(nameOf(e));
        }
    }
    return { lost: { discarded: [], uncertain: [] }, threw };
}

describe('R28P-A1 / 07 REQ-C79, REQ-C104: a tick asked for inside the tick done after a step is done once more, then no more', () => {
    /** a clock whose now() calls tick() every time (at most GUARD times: the old code read it until then) */
    function ticking(c: FakeClock, s: () => Session | null, rec: { calls: number; armed: boolean }) {
        return {
            now: () => {
                const session = s();
                if (rec.armed && session && rec.calls < GUARD) {
                    rec.calls++;
                    session.tick();
                }
                return c.t;
            },
            setTimeout: (f: () => void, ms: number) => c.setTimeout(f, ms),
            clearTimeout: (t: unknown) => c.clearTimeout(t as never),
        };
    }

    it("reviewer A's t1-now-tick: one host tick() reads the clock three times (its own tick, the one done after it, and that one's once more) and returns", async () => {
        const rec = { calls: 0, armed: false };
        let s: Session | null = null;
        const x = await live({ clock: (c) => ticking(c, () => s, rec) });
        s = x.session;
        rec.armed = true;
        x.session.tick();
        rec.armed = false;
        expect(rec.calls, 'tick() calls made by the clock in one host tick()').toBe(3);
        // the bound is a step's (`reticked` starts afresh with each outermost step): a second host tick() is the same
        rec.calls = 0;
        rec.armed = true;
        x.session.tick();
        rec.armed = false;
        expect(rec.calls, 'tick() calls made by the clock in a second host tick()').toBe(3);
        expect(x.session.phase).toBe('live');
    });

    it("the heartbeat's own timer: each firing ends after three ticks", async () => {
        const rec = { calls: 0, armed: false };
        let s: Session | null = null;
        let fired = 0;
        let most = 0;
        const x = await live({
            clock: (c) => {
                const t = ticking(c, () => s, rec);
                return {
                    ...t,
                    setTimeout: (f: () => void, ms: number) =>
                        c.setTimeout(() => {
                            const before = rec.calls;
                            fired++;
                            f();
                            most = Math.max(most, rec.calls - before);
                        }, ms),
                };
            },
        });
        s = x.session;
        rec.armed = true;
        x.clock.advance(16_000);
        rec.armed = false;
        expect(fired, 'the heartbeat fired').toBeGreaterThanOrEqual(1);
        expect(rec.calls, 'tick() calls made by the clock while it advanced 16 s').toBeLessThan(GUARD);
        expect(most, 'tick() calls made by the clock in one timer').toBeLessThanOrEqual(3);
        await x.run(2);
        expect(x.session.phase).toBe('live');
    });
});

describe('R28P-A1 family / 07 REQ-C79, REQ-C104: at most AFTERS requests are done after a step, of all kinds', () => {
    it("a clock whose now() asks for a pump and an editor whose flush asks for a tick (each kind's own bound does not stop them following each other): one host pump() returns after a few, and an edit made later is committed", async () => {
        const rec = { calls: 0, armed: false, flushes: 0 };
        let s: Session | null = null;
        const x = await live({
            clock: (c) => ({
                now: () => {
                    if (rec.armed && s && rec.calls < GUARD) {
                        rec.calls++;
                        s.pump();
                    }
                    return c.t;
                },
                setTimeout: (f: () => void, ms: number) => c.setTimeout(f, ms),
                clearTimeout: (t: unknown) => c.clearTimeout(t as never),
            }),
        });
        s = x.session;
        x.ed.onFlush = () => {
            if (rec.armed && s && rec.calls < GUARD) {
                rec.calls++;
                rec.flushes++;
                s.tick();
            }
        };
        rec.armed = true;
        x.session.pump();
        rec.armed = false;
        // AFTERS (8) requests after the step, each making one call of the host's that asks for the other kind
        expect(rec.calls, 'calls of the host that asked for a pump or a tick in one host pump()').toBeLessThanOrEqual(10);
        x.ed.local(cell('m_late', 5, 0));
        x.session.pump();
        await x.run(3);
        expect(await x.history()).toContain('m_late');
    });

    it('PRESENCE_INTERVAL_MS 0 and a send that sets a new state with every presence frame: one host setPresence() sends at most 1 + AFTERS frames, the rest go out from timers, and the last state set goes out', async () => {
        const rec = { sets: 0, armed: false };
        const sent: number[] = [];
        let s: Session | null = null;
        const x = await live({
            limits: { PRESENCE_INTERVAL_MS: 0 },
            wire: (w) => ({
                send: (raw: string) => {
                    w.send(raw);
                    if (!raw.startsWith('{"type":"presence"')) return;
                    sent.push((JSON.parse(raw) as { state: { n: number } }).state.n);
                    if (rec.armed && s && rec.sets < 40) {
                        rec.sets++;
                        s.setPresence({ n: rec.sets });
                    }
                },
                close: () => w.close(),
            }),
        });
        s = x.session;
        rec.armed = true;
        x.session.setPresence({ n: 0 });
        const inCall = sent.length;
        expect(inCall, 'presence frames in one host setPresence()').toBeLessThanOrEqual(9);
        expect(inCall).toBeGreaterThanOrEqual(2);
        for (let i = 0; i < 20 && rec.sets < 40; i++) x.clock.advance(1);
        x.clock.advance(1);
        rec.armed = false;
        expect(rec.sets, 'the send kept setting states').toBe(40);
        expect(sent.at(-1), 'the last state set went out').toBe(40);
    });
});

describe('R28P-A1 family / 07 REQ-C104: what is dropped past AFTERS, and what is not', () => {
    /** a clock that asks for a pump at every read, while armed, and keeps count of the timers the session armed and did not clear or see fire */
    function counting(c: FakeClock, rec: { calls: number; armed: boolean; live: Set<unknown>; s: () => Session | null }) {
        return {
            now: () => {
                const session = rec.s();
                if (rec.armed && session && rec.calls < GUARD) {
                    rec.calls++;
                    session.pump();
                }
                return c.t;
            },
            setTimeout: (f: () => void, ms: number) => {
                const t = c.setTimeout(() => {
                    rec.live.delete(t);
                    f();
                }, ms);
                rec.live.add(t);
                return t;
            },
            clearTimeout: (t: unknown) => {
                rec.live.delete(t);
                c.clearTimeout(t as never);
            },
        };
    }

    it("the count is a step's: after a step that reached AFTERS (presence, interval 0), a later host tick() whose clock asks for a tick still does its three", async () => {
        const rec = { sets: 0, armed: false, ticking: false, ticks: 0 };
        let s: Session | null = null;
        const x = await live({
            limits: { PRESENCE_INTERVAL_MS: 0 },
            clock: (c) => ({
                now: () => {
                    if (rec.ticking && s && rec.ticks < GUARD) {
                        rec.ticks++;
                        s.tick();
                    }
                    return c.t;
                },
                setTimeout: (f: () => void, ms: number) => c.setTimeout(f, ms),
                clearTimeout: (t: unknown) => c.clearTimeout(t as never),
            }),
            wire: (w) => ({
                send: (raw: string) => {
                    w.send(raw);
                    if (raw.startsWith('{"type":"presence"') && rec.armed && s && rec.sets < 40) {
                        rec.sets++;
                        s.setPresence({ n: rec.sets });
                    }
                },
                close: () => w.close(),
            }),
        });
        s = x.session;
        rec.armed = true;
        x.session.setPresence({ n: 0 });
        rec.armed = false;
        expect(rec.sets, 'the step reached AFTERS (the rest waits for a timer)').toBeGreaterThanOrEqual(8);
        rec.ticking = true;
        x.session.tick();
        rec.ticking = false;
        expect(rec.ticks, 'tick() calls made by the clock in the later host tick()').toBe(3);
    });

    it("a pump dropped past AFTERS clears 'scheduled' (REQ-C67): with a schedule that runs its callback at once, an edit made after the step asks for a pump again and goes out before any heartbeat", async () => {
        const rec = { calls: 0, armed: false };
        let scheduled = 0;
        let k = 0;
        const refused: string[] = [];
        let s: Session | null = null;
        let ed: ModelEditor | null = null;
        const x = await live({
            schedule: (f) => {
                scheduled++;
                f();
            },
            // at every read of the clock: an edit (the editor tells the session, which asks the scheduler, which runs the
            // pump at once: a pump asked for during the step)
            clock: (c) => ({
                now: () => {
                    if (rec.armed && s && ed && rec.calls < GUARD) {
                        rec.calls++;
                        const why = ed.local(cell(`m_in${k}`, k % 6, k < 6 ? 2 : 1));
                        if (why !== null) refused.push(`m_in${k}: ${why}`);
                        k++;
                    }
                    return c.t;
                },
                setTimeout: (f: () => void, ms: number) => c.setTimeout(f, ms),
                clearTimeout: (t: unknown) => c.clearTimeout(t as never),
            }),
        });
        s = x.session;
        ed = x.ed;
        // and the editor's flush asks for a tick (each kind's own bound does not stop them asking for each other)
        x.ed.onFlush = () => {
            if (rec.armed && rec.calls < GUARD) {
                rec.calls++;
                x.session.tick();
            }
        };
        rec.armed = true;
        x.session.pump();
        rec.armed = false;
        expect(rec.calls, 'calls of the host in one host pump()').toBeLessThan(14);
        expect(refused, 'edits the editor refused').toEqual([]);
        const before = scheduled;
        x.ed.local(cell('m_late', 5, 0));
        expect(scheduled - before, 'the edit made after the step asked the scheduler for a pump').toBe(1);
        await x.run(3);
        const marks = ['m_late', ...Array.from({ length: k }, (_, i) => `m_in${i}`)];
        expect(await x.accounts(marks, [])).toEqual(Object.fromEntries(marks.map((m) => [m, 1])));
    });

    it("a presence state asked for past AFTERS while the interval's timer is armed adds no timer (it goes out when that one fires); close() leaves no timer of the session's", async () => {
        const rec = { calls: 0, armed: false, live: new Set<unknown>(), s: (): Session | null => null };
        const x = await live({ limits: { PRESENCE_INTERVAL_MS: 1000 }, clock: (c) => counting(c, rec) });
        rec.s = () => x.session;
        x.session.setPresence({ n: 0 });
        // within the interval: its timer is armed, the state waits for it
        x.session.setPresence({ n: 1 });
        x.ed.onFlush = () => {
            if (rec.armed && rec.calls < GUARD) {
                rec.calls++;
                x.session.tick();
                x.session.setPresence({ n: 2 + rec.calls });
            }
        };
        rec.armed = true;
        x.session.pump();
        rec.armed = false;
        x.session.close();
        expect([...rec.live], "the session's timers left after close()").toEqual([]);
    });
});

describe('R28P-A2 / 07 REQ-C71: the RangeError the session makes for a copy it cannot check is the stack running out wherever it comes back', () => {
    for (const rethrow of [true, false])
        it(`reviewer A's o1-own-rangeerror: the host replaced Object.keys, which throws the stack's RangeError once while the nested close() checks its copy; op0's toJSON ${rethrow ? "lets close()'s throw through" : "catches close()'s throw (control)"}: every edit has one account after the host's next close()`, async () => {
            const keys = Object.keys;
            let armed = false;
            Object.keys = function (o: object) {
                if (armed && o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, '3') && (new Error().stack ?? '').includes('checkOp')) {
                    armed = false;
                    throw stackError();
                }
                return keys(o);
            } as typeof Object.keys;
            try {
                const x = await live();
                const closes: Lost[] = [];
                const closeThrew: string[] = [];
                const op0 = {
                    toJSON: () => {
                        armed = true;
                        try {
                            closes.push(x.session.close());
                        } catch (e) {
                            closeThrew.push(nameOf(e));
                            if (rethrow) throw e;
                        }
                        return cell('m_a', 1, 0);
                    },
                };
                // the pump's flush, then the stop's final flush (m_c in row 3: its check is the one that fails)
                x.ed.script.push(() => [op0, cell('m_b', 2, 0)], () => [cell('m_c', 3, 0)]);
                try {
                    x.session.pump();
                } catch {
                    // the stack's RangeError, REQ-C85
                }
                armed = false;
                await yieldNow();
                await yieldNow();
                await x.run(3);
                const last = closeUntil(x.session);
                closes.push(last.lost);
                await x.net.settle();
                expect(closeThrew, 'the nested close() threw the session\'s own RangeError').toEqual([expect.stringMatching(/^RangeError: Maximum call stack size exceeded/)]);
                expect(await x.accounts(['m_a', 'm_b', 'm_c'], closes)).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
            } finally {
                Object.keys = keys;
            }
        });
});

describe('R28P-A4 / 07 REQ-C71 (2): the reason is written only for what is not the stack running out', () => {
    it("a toJSON that throws the stack's RangeError (seen through a Proxy that logs its traps): the copy reads only what stackOut reads (its own message, its prototype), none of its members (no reason is written)", async () => {
        const x = await live();
        const log: string[] = [];
        const err = new Proxy(new RangeError(STACK), {
            get(t, k, r) {
                log.push(`get ${String(k)}`);
                return Reflect.get(t, k, r);
            },
            getOwnPropertyDescriptor(t, k) {
                log.push(`own ${String(k)}`);
                return Reflect.getOwnPropertyDescriptor(t, k);
            },
            getPrototypeOf(t) {
                log.push('proto');
                return Reflect.getPrototypeOf(t);
            },
            has(t, k) {
                log.push(`has ${String(k)}`);
                return Reflect.has(t, k);
            },
            ownKeys(t) {
                log.push('keys');
                return Reflect.ownKeys(t);
            },
        });
        let thrown = 0;
        const op1 = {
            toJSON: () => {
                if (thrown++ === 0) throw err;
                return cell('m_b', 2, 0);
            },
        };
        x.ed.script.push(() => [cell('m_a', 1, 0), op1]);
        let caught: unknown = null;
        try {
            x.session.pump();
        } catch (e) {
            caught = e;
        }
        const seen = [...log];
        expect(caught === err, 'pump() threw the RangeError on (the flush put back)').toBe(true);
        // stackOut's two reads (and `instanceof FlushFailed` where pump() looks at what its step threw); writing a reason
        // reads its members (`message`, by `reasonOf`)
        expect(seen.slice(0, 2), "stackOut's reads").toEqual(['own message', 'proto']);
        expect(seen.filter((r) => r !== 'proto'), 'what the session read of the RangeError besides prototypes').toEqual(['own message']);
        expect(x.handed()).toBe(1);
        const lost = x.session.close();
        await x.run(1);
        expect(await x.accounts(['m_a', 'm_b'], [lost])).toEqual({ m_a: 1, m_b: 1 });
    });
});

describe("R28P-A3 / 07 REQ-C85, REQ-C108: what close() took to return and did not (its step threw after) is the next close()'s", () => {
    for (const t of [1, 2])
        it(`reviewer A's m7-owed-lost, op1 runs out ${t} time(s); the nested close() threw in its shut() (the clock), owing the queues: every edit has one account once close() returned`, async () => {
            let armed = 0;
            const x = await live({
                clock: (c) => ({
                    now: () => c.t,
                    setTimeout: (f: () => void, ms: number) => c.setTimeout(f, ms),
                    clearTimeout: (h: unknown) => {
                        if (armed > 0) {
                            armed--;
                            throw stackError();
                        }
                        c.clearTimeout(h as never);
                    },
                }),
            });
            // m_c in the session's buffer: the connection is cut first
            await x.net.cut(x.net.live('A')[0]!);
            x.ed.script.push(() => [cell('m_c', 3, 0)]);
            x.session.pump();
            const closes: Lost[] = [];
            let op0Calls = 0;
            let ran = 0;
            const op0 = {
                toJSON: () => {
                    if (op0Calls++ > 0) return cell('m_a', 1, 0);
                    armed = 2;
                    try {
                        closes.push(x.session.close());
                    } catch {
                        // LIM-105: the clock's RangeError in the stop's shut()
                    }
                    return cell('m_a', 1, 0);
                },
            };
            const op1 = {
                toJSON: () => {
                    if (ran++ < t) throw stackError();
                    return cell('m_b', 2, 0);
                },
            };
            x.ed.script.push(() => [op0, op1]);
            expect(() => x.session.pump()).toThrow(STACK);
            await yieldNow();
            await yieldNow();
            armed = 0;
            const last = closeUntil(x.session);
            closes.push(last.lost);
            await x.net.settle();
            expect(await x.accounts(['m_a', 'm_b', 'm_c'], closes)).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
            expect(last.threw.length, 'the host called close() again while it threw').toBe(t - 1);
        });
});

describe('R28P-A5 / 07 REQ-C71, REQ-C105: RECOPIES counted once a step; on a live session three calls of the host spend it', () => {
    for (const reenter of ['pump', 'tick', 'none'] as const) {
        // with no request, each host call copies it once (the third host call would make it no operation: two throws)
        const T = reenter === 'none' ? 2 : 3;
        it(`reviewer A's l1-live-recopies: the element's toJSON asks for a ${reenter}() and throws the stack's RangeError ${T} times: one host pump() leaves it put back, the host's next calls commit it`, async () => {
            const x = await live();
            let calls = 0;
            const op1 = {
                toJSON: () => {
                    calls++;
                    if (reenter === 'pump') x.session.pump();
                    if (reenter === 'tick') x.session.tick();
                    if (calls <= T) throw stackError();
                    return cell('m_b', 2, 0);
                },
            };
            x.ed.script.push(() => [op1]);
            expect(() => x.session.pump()).toThrow(STACK);
            expect(x.handed(), 'put back after one host call').toBe(1);
            expect(x.errors).toEqual([]);
            for (let i = 0; i < 3 && x.handed() > 0; i++) {
                try {
                    x.session.pump();
                } catch {
                    // REQ-C85
                }
            }
            await x.net.settle();
            expect(x.errors, 'never no operation').toEqual([]);
            expect(await x.accounts(['m_b'], [])).toEqual({ m_b: 1 });
        });
    }

    it("10 LIM-182 (2): an element whose toJSON asks for a pump() and throws the stack's RangeError every time is no operation at the third host call, not before", async () => {
        const x = await live();
        let calls = 0;
        const op1 = {
            toJSON: () => {
                calls++;
                x.session.pump();
                if (calls < GUARD) throw stackError();
                return cell('m_b', 2, 0);
            },
        };
        x.ed.script.push(() => [op1]);
        const after: string[] = [];
        for (let i = 1; i <= 3; i++) {
            try {
                x.session.pump();
            } catch {
                // REQ-C85
            }
            after.push(`call ${i}: handed ${x.handed()}, errors ${x.errors.join(',') || 'none'}`);
        }
        expect(after).toEqual(['call 1: handed 1, errors none', 'call 2: handed 1, errors none', 'call 3: handed 0, errors CAPTURE_FAILED']);
        expect(calls, 'toJSON calls, bounded (each step copies it at most a few times)').toBeLessThan(30);
    });
});

describe('R28P-A6 / 07 REQ-C103 point 2: the flush put back after the stop is reported as discarded', () => {
    it("reviewer A's MA13: the report of the end of the step (T = 1) and of the fallback (T = 2) is `discarded`, never `uncertain` (it was never sent)", async () => {
        for (const T of [1, 2]) {
            const x = await live();
            const closes: Lost[] = [];
            let thrown = 0;
            let op0calls = 0;
            const op0 = {
                toJSON: () => {
                    if (++op0calls === 1) closes.push(x.session.close());
                    return cell('m_a', 1, 0);
                },
            };
            const op1 = {
                toJSON: () => {
                    if (thrown < T) {
                        thrown++;
                        throw stackError();
                    }
                    return cell('m_b', 2, 0);
                },
            };
            x.ed.script.push(() => [op0, op1], () => [cell('m_c', 3, 0)]);
            expect(() => x.session.pump()).toThrow(STACK);
            await yieldNow();
            expect(x.kinds, `T = ${T}`).toEqual(['discarded m_a+m_b; uncertain ']);
            expect(await x.accounts(['m_a', 'm_b', 'm_c'], closes)).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
        }
    });
});

/** reviewer B's Host: `flush(true)` may run out of the stack at its call (before the editor took anything) */
class Host extends ModelEditor {
    extras: unknown[] = [];
    finalFaults: ('before' | 'after')[] = [];
    finalFlushes = 0;
    override flush(final?: boolean): Op[] {
        if (final) this.finalFlushes++;
        if (final && this.finalFaults.length) {
            const f = this.finalFaults.shift()!;
            if (f === 'before') throw stackError();
            const taken = super.flush(final);
            const e = stackError();
            Object.defineProperty(e, 'captured', { value: taken });
            throw e;
        }
        const ops = super.flush(final);
        if (!final && ops.length && this.extras.length) {
            const out = [...ops, ...this.extras] as unknown as Op[];
            this.extras = [];
            return out;
        }
        return ops;
    }
}

describe("reviewer B's QB2 / 07 REQ-C103 point 2: a stop that still owes the queues takes the flush put back with them (the next close()), not the end of the step", () => {
    it("close() whose copy of a flush put back runs out of the stack (it owes the editor's final flush, REQ-C89): no stopped at the end of its step; the next close() returns the flush's edits with the rest", async () => {
        const x = await live();
        let thrown = 0;
        const op1 = {
            toJSON: () => {
                if (thrown < 2) {
                    thrown++;
                    throw stackError();
                }
                return cell('m_b', 2, 0);
            },
        };
        x.ed.script.push(() => [cell('m_a', 1, 0), op1]);
        expect(() => x.session.pump()).toThrow(STACK);
        expect(x.handed()).toBe(1);
        expect(() => x.session.close()).toThrow(STACK);
        await yieldNow();
        expect(x.events.filter((e) => e.startsWith('stopped')), 'stopped before the next close()').toEqual([]);
        const lost = x.session.close();
        expect(lostMarks(lost).sort(), "the next close()'s Lost").toEqual(['m_a', 'm_b']);
        expect(await x.accounts(['m_a', 'm_b'], [lost])).toEqual({ m_a: 1, m_b: 1 });
    });
});

describe('R28P-B1 / 07 REQ-C89, REQ-C106: a snapshot welcome whose final flush ran out of the stack with nothing captured is not taken, at most REASKS times in a row', () => {
    async function hostWorld() {
        const clock = new FakeClock();
        const storage = new MemoryStorage();
        const hub = new Hub({ storage, create: () => initial, now: () => clock.t, anonymousWriters: true });
        const net = new Net(hub);
        const editor = new Host(initial);
        const seen: string[] = [];
        const resyncs: string[] = [];
        const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
        session.on('resync', (i) => {
            seen.push(...marksOf(i.discarded), ...marksOf(i.uncertain));
            resyncs.push(i.reason);
        });
        session.on('stopped', (i) => void seen.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
        const run = async (n: number) => {
            for (let i = 0; i < n; i++) {
                await net.settle();
                clock.advance(1000);
            }
        };
        const accounted = async (marks: string[], lost: Lost) => {
            const history = marksOf(((await storage.load('doc'))?.entries ?? []).map((e) => e.ops));
            const room = await hub.peek('doc');
            const all = [...seen, ...lostMarks(lost), ...history, ...(room ? marksOf([bookToJson(room.state())]) : [])];
            return Object.fromEntries(marks.map((m) => [m, all.filter((x) => x === m).length > 0 ? 1 : 0]));
        };
        return { clock, net, editor, session, seen, resyncs, run, accounted };
    }

    it("reviewer B's p8b: edits made before the first welcome, whose final flush runs out of the stack at its call: they are reported once the next welcome loads", async () => {
        const w = await hostWorld();
        w.editor.local(cell('m_1', 0, 0));
        w.editor.local(cell('m_2', 0, 1));
        w.editor.finalFaults.push('before');
        w.session.start();
        await w.run(4);
        const lost = w.session.close();
        expect(await w.accounted(['m_1', 'm_2'], lost)).toEqual({ m_1: 1, m_2: 1 });
    });

    it("reviewer B's p8 (during, fault before, close while resyncing): a CAPTURE_FAILED reload, an edit made meanwhile, the reload's final flush runs out at its call: every edit has an account", async () => {
        const w = await hostWorld();
        w.session.start();
        await w.run(3);
        w.editor.local(cell('m_1', 0, 0));
        w.editor.local(cell('m_2', 0, 1));
        w.editor.extras = [{ t: 'nope' }];
        w.editor.finalFaults.push('before');
        w.session.pump();
        w.editor.local(cell('m_3', 1, 1));
        await w.net.settle();
        let lost: Lost = { discarded: [], uncertain: [] };
        try {
            lost = w.session.close();
        } catch {
            lost = w.session.close();
        }
        await w.run(3);
        expect(await w.accounted(['m_1', 'm_2', 'm_3'], lost)).toEqual({ m_1: 1, m_2: 1, m_3: 1 });
    });

    it('a final flush that runs out at its call every time: two welcomes are not taken, the third loads (a failed flush), and the session is live', async () => {
        const w = await hostWorld();
        w.editor.finalFaults.push('before', 'before', 'before', 'before', 'before');
        w.session.start();
        await w.run(6);
        expect(w.session.phase).toBe('live');
        expect(w.editor.finalFlushes, 'two welcomes not taken, the third taken').toBe(3);
        expect(w.editor.finalFaults.length).toBe(2);
    });

    it('a welcome taken counts afresh (`rewelcomed` back to 0 at the load): after two welcomes not taken and a third taken, a later reload whose final flush runs out at its call is not taken either, and the edit the editor held has its account', async () => {
        const w = await hostWorld();
        w.editor.finalFaults.push('before', 'before', 'before');
        w.session.start();
        await w.run(6);
        expect(w.session.phase).toBe('live');
        expect(w.editor.finalFlushes, 'two welcomes not taken, the third taken').toBe(3);
        w.editor.local(cell('m_1', 0, 0));
        w.editor.extras = [{ t: 'nope' }];
        w.editor.finalFaults.push('before');
        w.session.pump();
        w.editor.local(cell('m_2', 1, 1));
        await w.run(4);
        expect(w.editor.finalFlushes, 'the reload: one welcome not taken, the next taken').toBe(5);
        const lost = closeUntil(w.session).lost;
        await w.run(1);
        expect(await w.accounted(['m_1', 'm_2'], lost)).toEqual({ m_1: 1, m_2: 1 });
    });

    it("the control: a failure that captured what it took (B's fault after) is a failed flush, and the welcome loads at once", async () => {
        const w = await hostWorld();
        w.editor.local(cell('m_1', 0, 0));
        w.editor.finalFaults.push('after');
        w.session.start();
        await w.run(4);
        expect(w.session.phase).toBe('live');
        expect(w.editor.finalFlushes).toBe(1);
        expect(w.seen).toEqual(['m_1']);
    });
});

describe('R28P-B2 / 05 REQ-P60, REQ-P73: a rejected promise among a flush put back gets its handler at once', () => {
    class Rejecting extends ModelEditor {
        armed = false;
        failed = false;
        before = false;
        override flush(final?: boolean): Op[] {
            const ops = super.flush(final);
            if (!this.armed || final || ops.length === 0) return ops;
            this.armed = false;
            let thrown = 1;
            const items: unknown[] = ops.map((op, k) => ({
                ...op,
                toJSON: () => {
                    if (k === 0 && thrown-- > 0) throw stackError();
                    return op;
                },
            }));
            const rejected = Promise.reject(new Error('a rejected element'));
            if (this.before) items.unshift(rejected);
            else items.push(rejected);
            if (this.failed) {
                const failure = new Error('the editor could not say what changed');
                Object.defineProperty(failure, 'captured', { value: items });
                throw failure;
            }
            return items as unknown as Op[];
        }
    }
    for (const failed of [false, true])
        for (const before of [false, true])
            it(`reviewer B's p9: ${failed ? "a failure's captured" : 'a flush'} with a rejected promise ${before ? 'before' : 'after'} an element that throws the stack's RangeError once: no rejection is unhandled at the end of the turn`, async () => {
                let unhandled = 0;
                const count = (): void => void unhandled++;
                process.on('unhandledRejection', count);
                try {
                    const clock = new FakeClock();
                    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
                    const net = new Net(hub);
                    const editor = new Rejecting(initial);
                    editor.failed = failed;
                    editor.before = before;
                    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
                    session.start();
                    for (let i = 0; i < 3; i++) {
                        await net.settle();
                        clock.advance(1000);
                    }
                    editor.local(cell('m_1', 0, 0));
                    editor.local(cell('m_2', 0, 1));
                    editor.armed = true;
                    expect(() => session.pump()).toThrow(STACK);
                    expect((session as unknown as { handed: unknown[] }).handed.length, 'put back').toBe(1);
                    await yieldNow();
                    await yieldNow();
                    expect(unhandled).toBe(0);
                    session.close();
                } finally {
                    process.off('unhandledRejection', count);
                }
            });
});

describe('R28P-B3 / 07 REQ-C103: the outer copy gets its own refused list back after a nested copy', () => {
    it("reviewer B's p11 (the killer of W8): a thenable the outer copy refused, put back and copied again, has its then called once", async () => {
        const x = await live();
        let thens = 0;
        const thenable = {
            then: () => {
                thens++;
            },
        };
        let closed = false;
        let thrown = 1;
        const closes: Lost[] = [];
        const op0 = {
            toJSON: () => {
                if (!closed) {
                    closed = true;
                    closes.push(x.session.close());
                }
                return cell('m_a', 1, 0);
            },
        };
        const op1 = {
            toJSON: () => {
                if (thrown-- > 0) throw stackError();
                return cell('m_b', 2, 0);
            },
        };
        x.ed.script.push(() => [op0, thenable, op1], () => [cell('m_c', 3, 0)]);
        expect(() => x.session.pump()).toThrow(STACK);
        for (let i = 0; i < 3; i++) await yieldNow();
        expect(x.session.phase).toBe('closed');
        expect(thens, "05 REQ-P60: the rule is given once (the thenable's then called once)").toBe(1);
        expect(await x.accounts(['m_a', 'm_b', 'm_c'], closes)).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
    });
});

describe("reviewer B's QB3 / 05's summary, 07 REQ-C107: what a timer's step throws reaches nobody", () => {
    it("the reconnect timer's step, in which the clock's now() closes the session and the stop's copy runs out of the stack: nothing escapes into the timer, and the host's next close() returns every edit", async () => {
        const escaped: string[] = [];
        let closing = false;
        let s: Session | null = null;
        const closes: Lost[] = [];
        const x = await live({
            clock: (c) => ({
                now: () => {
                    if (closing && s) {
                        closing = false;
                        // the host lets close()'s throw through (its own code, no try)
                        closes.push(s.close());
                    }
                    return c.t;
                },
                setTimeout: (f: () => void, ms: number) =>
                    c.setTimeout(() => {
                        try {
                            f();
                        } catch (e) {
                            escaped.push(nameOf(e));
                        }
                    }, ms),
                clearTimeout: (t: unknown) => c.clearTimeout(t as never),
            }),
        });
        s = x.session;
        let thrown = 0;
        const op1 = {
            toJSON: () => {
                if (thrown < 2) {
                    thrown++;
                    throw stackError();
                }
                return cell('m_b', 2, 0);
            },
        };
        // the flush is put back (counted once, in the host's step)
        x.ed.script.push(() => [cell('m_a', 1, 0), op1], () => [cell('m_c', 3, 0)]);
        expect(() => x.session.pump()).toThrow(STACK);
        expect(x.handed()).toBe(1);
        // offline: no heartbeat pump copies it; the reconnect timer's step reads the clock first
        await x.net.cut(x.net.live('A')[0]!);
        closing = true;
        x.clock.advance(5_000);
        expect(closing, 'the clock closed the session in a timer').toBe(false);
        expect(thrown, "the nested stop's copy ran out of the stack").toBe(2);
        expect(escaped, 'nothing escaped into the timer').toEqual([]);
        const last = closeUntil(x.session);
        closes.push(last.lost);
        await x.net.settle();
        expect(await x.accounts(['m_a', 'm_b', 'm_c'], closes)).toEqual({ m_a: 1, m_b: 1, m_c: 1 });
    });
});

describe("reviewer B's QB3 / 05's summary, 07 REQ-C107: what a step with no caller of the host's throws reaches nobody (the transport's handlers, schedule's callback)", () => {
    it("a clock that throws while the transport's open, message and close handlers run: nothing escapes into the transport", () => {
        let boom = false;
        const clock = new FakeClock();
        const thrower = <T,>(f: () => T): T => {
            if (boom) throw new Error('the clock threw');
            return f();
        };
        const handlers: { open(): void; message(raw: string): void; close(): void }[] = [];
        const session = new Session({
            unit: 'doc',
            editor: new ModelEditor(emptyBook()),
            connect: (h: never) => {
                handlers.push(h);
                return { send: () => {}, close: () => {} };
            },
            clock: {
                now: () => thrower(() => clock.t),
                setTimeout: (f: () => void, ms: number) => thrower(() => clock.setTimeout(f, ms)),
                clearTimeout: (t: unknown) => thrower(() => clock.clearTimeout(t as never)),
            },
            random: () => 0.5,
            schedule: () => {},
            newKey: () => 'A.key',
            firstSeq: () => 0,
        } as never);
        session.start();
        expect(handlers.length).toBe(1);
        const h = handlers[0]!;
        const escaped: string[] = [];
        const call = (what: string, f: () => void) => {
            boom = true;
            try {
                f();
            } catch (e) {
                escaped.push(`${what}: ${nameOf(e)}`);
            } finally {
                boom = false;
            }
        };
        call('open', () => h.open());
        call('message', () => h.message(JSON.stringify({ t: 'pong', at: 1 })));
        call('close', () => h.close());
        expect(escaped, 'nothing escaped into the transport').toEqual([]);
        expect(() => session.close()).not.toThrow();
        expect(session.phase).toBe('closed');
    });

    it("schedule's callback: the pump it runs throws the stack's RangeError (a flush put back): nothing escapes into the scheduler, and the edits are committed later", async () => {
        const queue: (() => void)[] = [];
        const x = await live({ schedule: (f) => void queue.push(f) });
        let thrown = 0;
        const op1 = {
            toJSON: () => {
                if (thrown < 1) {
                    thrown++;
                    throw stackError();
                }
                return cell('m_q', 2, 0);
            },
        };
        x.ed.script.push(() => [op1]);
        x.ed.local(cell('m_r', 3, 0));
        expect(queue.length, 'the edit asked the scheduler for a pump').toBeGreaterThanOrEqual(1);
        const escaped: string[] = [];
        while (queue.length > 0) {
            const f = queue.shift()!;
            try {
                f();
            } catch (e) {
                escaped.push(nameOf(e));
            }
        }
        expect(thrown, "the copy ran out of the stack in schedule's callback").toBe(1);
        expect(escaped, 'nothing escaped into the scheduler').toEqual([]);
        for (let i = 0; i < 20 && (x.handed() > 0 || !x.session.settled); i++) {
            await x.run(1, 15_000);
            while (queue.length > 0) queue.shift()!();
        }
        expect(await x.accounts(['m_q', 'm_r'], [x.session.close()])).toEqual({ m_q: 1, m_r: 1 });
    });
});
