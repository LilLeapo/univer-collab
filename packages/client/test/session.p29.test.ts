/**
 * Round 29 of the protocol review (docs/reviews/2026-12-15-r29-triage-protocol.md), the session (07, 05 REQ-P60, 08 INV-10).
 * The real stack (R29P-A1) and the statement sweep of R29P-B3's family run in plain-Node child processes of their own
 * (session.cold.p29, session.sweep.p29); the timers of R29P-B2 are session.timers.p29.
 * - R29P-B3 and its family (07 REQ-C109): a host that replaced an array method or `JSON.stringify` after the session's
 *   module loaded, the replacement throwing the stack's RangeError once at its k-th call (reviewer B's e7: `unshift` on
 *   `handed` after a put-back; the coordinator's three: `push` onto `handed`, `push` onto `buffer`, `JSON.stringify` after
 *   the batch was taken out of the buffer), every k: every edit has one account.
 * - R29P-B4 (07 REQ-C20): a flush put back, then the hub's digest (B's e8): no false `diverged`, the edit is committed.
 * - R29P-B1 (05 REQ-P60): close() whose shut() throws twice, a rejected promise refused in its final flush (B's p1): it has
 *   its handler by the end of the turn.
 * - R29P-A2 (07 REQ-C79, REQ-C104): the counts of one step when kinds of request ask for each other (A's p2).
 * - R29P-A3 (07 REQ-C105): a step queued inside the outermost one is part of it (A's p6, the killer of MA14).
 * - R29P-A4 (07 REQ-C104, 05 REQ-P60): exactly AFTERS requests after a step (A's p4: MA1, MA2); the element the copy
 *   stopped at gets its handler (A's p5: MA9, MA10, which are B's H4, H5).
 * - R29P-B6 (07 REQ-C106, REQ-C68): B's e5-gaps (B1, B6) and e5b (X1, X4, X5, X6, X7).
 * - A's QA3 (07 REQ-C104, REQ-C107): the latest presence state goes out when the timer `presenceLater` arms could not be
 *   armed.
 * - B's QB4 (07 REQ-C108): what close() owes again when its step throws has edits in it (B's A3c; A3a is equivalent).
 * Every count is bounded by a guard in the host's code: no test relies on a timeout.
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
const lostMarks = (l: Lost): string[] => [...marksOf(l.discarded), ...marksOf(l.uncertain)];
const AFTERS = 8;
const GUARD = 1000;

/**
 * atomic, as ModelEditor's: an entry of the script is used up only once its result is in hand. `shape`: what the next
 * non-final flush that has operations hands over instead (made of the editor's own operations, so that its digest stays
 * the room's); `failNext`: the next flush (final or not, as it says) throws instead
 */
class Scripted extends ModelEditor {
    script: ((final: boolean) => unknown)[] = [];
    shape: ((ops: Op[]) => unknown) | null = null;
    failNext: { final: boolean; err: () => unknown } | null = null;
    flushes = 0;
    onFlush: (final: boolean) => void = () => {};
    override flush(final: boolean): never {
        this.flushes++;
        this.onFlush(final);
        const fail = this.failNext;
        if (fail !== null && fail.final === !!final) {
            this.failNext = null;
            throw fail.err();
        }
        const f = this.script[0];
        if (f) {
            const out = f(final);
            this.script.shift();
            return out as never;
        }
        const ops = super.flush(final);
        const shape = this.shape;
        if (shape === null || final || ops.length === 0) return ops as never;
        this.shape = null;
        return shape(ops) as never;
    }
}

type ClockLike = { now(): number; setTimeout(f: () => void, ms: number): unknown; clearTimeout(t: unknown): void };
interface Opts {
    /** the clock the session gets, made from the world's FakeClock */
    clock?: (c: FakeClock) => ClockLike;
    /** wraps each Wire the session gets */
    wire?: (w: { send(raw: string): void; close(): void }) => { send(raw: string): void; close(): void };
    limits?: Record<string, number>;
    schedule?: (f: () => void) => void;
}

/** a real Hub, the testkit's Net and FakeClock, session A with a scripted editor; what threw out of a timer is counted */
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
    session.on('resync', (i) => {
        heard.push(...marksOf(i.discarded), ...marksOf(i.uncertain));
        events.push(`resync(${i.reason})`);
    });
    session.on('stopped', (i) => {
        heard.push(...marksOf(i.discarded), ...marksOf(i.uncertain));
        events.push(`stopped(${i.code})`);
    });
    session.on('error', (e) => void errors.push(e.code));
    let escaped = 0;
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            try {
                clock.advance(ms);
            } catch {
                escaped++;
            }
        }
        await net.settle();
    };
    session.start();
    await run(4);
    expect(session.phase).toBe('live');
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
    const inner = session as unknown as { handed: unknown[]; buffer: unknown[]; refused: unknown[]; unreported: unknown[] };
    return { clock, net, hub, session, ed, heard, events, errors, run, history, accounts, inner, escaped: () => escaped };
}

/** the host's close(), again while it throws (10 LIM-182 (1)), at most 4 times */
function closeUntil(session: Session): Lost[] {
    for (let i = 0; i < 4; i++) {
        try {
            return [session.close()];
        } catch {
            /* the host's stack ran out: it calls close() again */
        }
    }
    return [];
}

/** what the host's call threw, if anything */
const hostCall = (f: () => void): string => {
    try {
        f();
        return 'returned';
    } catch (e) {
        return e instanceof Error ? `threw ${e.name}` : 'threw';
    }
};

/** an element whose toJSON throws the stack's RangeError the first `times` times, then gives `op` */
const trapped = (op: Op, times = 1): Op => {
    let left = times;
    return {
        ...op,
        toJSON: () => {
            if (left-- > 0) throw stackError();
            return op;
        },
    } as unknown as Op;
};

describe('R29P-B3 family / 07 REQ-C109: a host that replaced a built-in after the module loaded, throwing once at its k-th call', () => {
    const LISTS = ['handed', 'buffer', 'refused', 'unreported'] as const;

    /** Array.prototype[name] replaced: its k-th call on one of the session's lists while armed throws the stack's RangeError, once */
    function replaceArray(name: 'push' | 'unshift' | 'splice' | 'shift', lists: () => unknown[][], k: number) {
        const proto = Array.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
        const orig = proto[name]!;
        const rec = { armed: false, calls: 0, fired: 0 };
        proto[name] = function (this: unknown[], ...a: unknown[]): unknown {
            if (rec.armed && lists().includes(this)) {
                rec.calls++;
                if (rec.calls === k && rec.fired === 0) {
                    rec.fired++;
                    throw stackError();
                }
            }
            return orig.apply(this, a);
        };
        return { rec, restore: () => void (proto[name] = orig) };
    }

    /** JSON.stringify replaced: its k-th call while armed throws the stack's RangeError, once */
    function replaceStringify(k: number) {
        const orig = JSON.stringify;
        const rec = { armed: false, calls: 0, fired: 0 };
        JSON.stringify = ((...a: Parameters<typeof JSON.stringify>) => {
            if (rec.armed) {
                rec.calls++;
                if (rec.calls === k && rec.fired === 0) {
                    rec.fired++;
                    throw stackError();
                }
            }
            return orig(...a);
        }) as typeof JSON.stringify;
        return { rec, restore: () => void (JSON.stringify = orig) };
    }

    type How = 'put back' | 'plain' | 'single';
    const MARKS: Record<How, string[]> = { 'put back': ['m_a', 'm_b', 'm_c'], plain: ['m_a', 'm_b', 'm_c'], single: ['m_a'] };
    const once = (how: How): Record<string, number> => Object.fromEntries(MARKS[how].map((m) => [m, 1]));
    /**
     * three edits (`single`: one, a batch of one operation, whose size the pump looks at); `put back`: the second element's
     * toJSON runs out of the stack once (REQ-C85), the heartbeat copies it again
     */
    async function world(how: How, hook: (s: Session) => { rec: { armed: boolean; calls: number; fired: number }; restore: () => void }, whole: boolean) {
        const x = await live();
        const h = hook(x.session);
        let first = '';
        try {
            for (const [i, m] of MARKS[how].entries()) x.ed.local(cell(m, i + 1, 0));
            if (how === 'put back') x.ed.shape = (ops) => ops.map((op, i) => (i === 1 ? trapped(op) : op));
            h.rec.armed = true;
            first = hostCall(() => x.session.pump());
            if (!whole) h.rec.armed = false;
            await x.run(10, 16_000);
            h.rec.armed = false;
        } finally {
            h.restore();
        }
        const lost = closeUntil(x.session);
        await x.run(1);
        return { first, calls: h.rec.calls, fired: h.rec.fired, acc: await x.accounts(MARKS[how], lost), escaped: x.escaped() };
    }

    for (const name of ['push', 'unshift', 'splice', 'shift'] as const)
        for (const how of ['put back', 'plain', 'single'] as const)
            it(`Array.prototype.${name} on handed, buffer, refused or unreported (${how}): every k, every edit one account (B's e7: unshift; the coordinator's two: push onto handed, onto buffer)`, async () => {
                const lists = (s: Session) => () => LISTS.map((l) => (s as unknown as Record<string, unknown[]>)[l]!);
                const dry = await world(how, (s) => replaceArray(name, lists(s), 0), true);
                expect(dry.acc).toEqual(once(how));
                for (let k = 1; k <= dry.calls + 1; k++) {
                    const r = await world(how, (s) => replaceArray(name, lists(s), k), true);
                    expect(r.acc, `k = ${k} of ${dry.calls} (fired ${r.fired})`).toEqual(once(how));
                    expect(r.escaped).toBe(0);
                }
                // the session's lists are moved with the intrinsics it took when it loaded: the replacement is never called
                // on them; the old code called push and unshift on `handed` and push on `buffer` (B's e7, the coordinator's)
                expect(dry.calls, `calls of ${name} on the session's lists`).toBe(0);
            });

    for (const how of ['put back', 'plain', 'single'] as const)
        it(`JSON.stringify inside the host's pump() (${how}): at its k-th call, every k (the coordinator's third: after the batch was taken)`, async () => {
            const dry = await world(how, () => replaceStringify(0), false);
            expect(dry.acc).toEqual(once(how));
            expect(dry.calls, 'calls of JSON.stringify in one pump()').toBeGreaterThanOrEqual(2);
            for (let k = 1; k <= dry.calls + 1; k++) {
                const r = await world(how, () => replaceStringify(k), false);
                expect(r.acc, `k = ${k} of ${dry.calls}: pump() ${r.first}`).toEqual(once(how));
                expect(r.escaped).toBe(0);
            }
        });

    it("a flush put back stays in `handed` until its operations are in the buffer (the copy that threw left it there, at its place)", async () => {
        const x = await live();
        x.ed.local(cell('m_0', 4, 0));
        x.session.pump();
        await x.net.settle();
        for (const [i, m] of ['m_a', 'm_b', 'm_c'].entries()) x.ed.local(cell(m, i + 1, 0));
        x.ed.shape = (ops) => ops.map((op, i) => (i === 1 ? trapped(op) : op));
        expect(hostCall(() => x.session.pump())).toBe('threw RangeError');
        expect(x.inner.handed.length, 'put back').toBe(1);
        expect(x.inner.buffer.length, 'nothing of it in the buffer').toBe(0);
        await x.run(10, 16_000);
        expect(x.inner.handed.length).toBe(0);
        expect(await x.accounts(['m_0', 'm_a', 'm_b', 'm_c'], closeUntil(x.session))).toEqual({ m_0: 1, m_a: 1, m_b: 1, m_c: 1 });
    });
});

describe('R29P-B4 / 07 REQ-C20: a flush put back, then the hub answers the ping with its digest', () => {
    for (const putBack of [false, true])
        it(`reviewer B's e8 (${putBack ? 'a flush put back' : 'control'}): no 'diverged', the edit is committed`, async () => {
            const x = await live();
            x.session.tick(); // a ping out: the pong with the hub's digest is on its way
            x.ed.local(cell('m_a', 1, 0));
            if (putBack) x.ed.shape = (ops) => ops.map((op) => trapped(op));
            expect(hostCall(() => x.session.pump())).toBe(putBack ? 'threw RangeError' : 'returned');
            expect(x.inner.handed.length).toBe(putBack ? 1 : 0);
            await x.net.settle(); // the pong: onCheck copies the flush put back, and pumps it instead of comparing digests
            expect(x.events.filter((e) => e.startsWith('resync('))).toEqual([]);
            await x.run(8, 16_000);
            expect(x.events).toEqual([]);
            expect(await x.history()).toContain('m_a');
            expect(await x.accounts(['m_a'], closeUntil(x.session))).toEqual({ m_a: 1 });
        });
});

describe('R29P-B1 / 05 REQ-P60: what the session refused gets the rule before the end of the step does the stop again', () => {
    for (const control of [false, true])
        it(`reviewer B's p1 (${control ? 'control' : "the clock's clearTimeout throws the stack's RangeError twice"}): close()'s final flush hands over a rejected promise; it has its handler by the end of the turn`, async () => {
            let unhandled = 0;
            const count = (): void => void unhandled++;
            process.on('unhandledRejection', count);
            try {
                let throwClear = 0;
                const x = await live({
                    clock: (c) => ({
                        now: () => c.t,
                        setTimeout: (f, ms) => c.setTimeout(f, ms),
                        clearTimeout: (t) => {
                            if (throwClear > 0) {
                                throwClear--;
                                throw stackError();
                            }
                            c.clearTimeout(t as never);
                        },
                    }),
                });
                x.ed.local(cell('m_a', 1, 0));
                // close()'s final flush (the first flush from here on) hands over the edit and a rejected promise
                x.ed.script.push((final) => [...ModelEditor.prototype.flush.call(x.ed, final), Promise.reject(new Error('a rejected element'))]);
                throwClear = control ? 0 : 2;
                const lost: Lost[] = [];
                const r = hostCall(() => void lost.push(x.session.close()));
                expect(r).toBe(control ? 'returned' : 'threw RangeError');
                await yieldNow();
                await yieldNow();
                expect(unhandled, 'rejections nobody handled').toBe(0);
                expect(await x.accounts(['m_a'], [...lost, ...closeUntil(x.session)])).toEqual({ m_a: 1 });
            } finally {
                process.off('unhandledRejection', count);
            }
        });
});

describe('R29P-A2 / 07 REQ-C79, REQ-C104: the counts of one step when two kinds of request ask for each other', () => {
    /** one live session whose clock's now() and editor's flush each ask for a request, every time (A's p2) */
    async function counts(nowAsks: 'pump' | 'tick' | 'none', flushAsks: 'pump' | 'tick' | 'none', first: 'tick' | 'pump') {
        const c = { tickNow: 0, flush: 0 };
        let armed = false;
        let s: Session | null = null;
        const ask = (what: 'pump' | 'tick' | 'none'): void => {
            if (!armed || !s || what === 'none') return;
            if (what === 'pump') s.pump();
            else s.tick();
        };
        const x = await live({
            clock: (k) => ({
                now: () => {
                    ask(nowAsks);
                    return k.t;
                },
                setTimeout: (f, ms) => k.setTimeout(f, ms),
                clearTimeout: (t) => k.clearTimeout(t as never),
            }),
        });
        s = x.session;
        x.ed.onFlush = () => {
            if (armed) c.flush++;
            ask(flushAsks);
        };
        const inner = x.session as unknown as { tickNow(): void };
        const tickNow = inner.tickNow.bind(x.session);
        inner.tickNow = () => {
            if (armed) c.tickNow++;
            tickNow();
        };
        armed = true;
        if (first === 'tick') x.session.tick();
        else x.session.pump();
        armed = false;
        x.session.close();
        return c;
    }
    it("each kind asked for by itself: three a step (its own, the one after the step, that one's once more)", async () => {
        expect(await counts('tick', 'none', 'tick')).toEqual({ tickNow: 3, flush: 0 });
        expect(await counts('none', 'pump', 'pump')).toEqual({ tickNow: 0, flush: 3 });
    });
    it("the clock's now() asks for a pump and the editor's flush for a tick: more than three of each, at most 1 + AFTERS (reviewer A's p2: 5 and 5)", async () => {
        for (const first of ['tick', 'pump'] as const) {
            const c = await counts('pump', 'tick', first);
            expect(c.tickNow + c.flush, `one host ${first}(): ${JSON.stringify(c)}`).toBeGreaterThan(6);
            expect(c.tickNow, `one host ${first}()`).toBeLessThanOrEqual(1 + AFTERS);
            expect(c.flush, `one host ${first}()`).toBeLessThanOrEqual(1 + AFTERS);
        }
    });
});

describe('R29P-A3 / 07 REQ-C105: a step queued inside the outermost one is part of it (RECOPIES)', () => {
    for (const T of [1, 2, 3])
        it(`reviewer A's p6, T = ${T}: the clock fires its timers inside the element's toJSON (the heartbeat's step is queued and copies again); every edit committed, no CAPTURE_FAILED`, async () => {
            const pending = new Map<unknown, () => void>();
            let fc!: FakeClock;
            const x = await live({
                clock: (c) => {
                    fc = c;
                    const clock: ClockLike = {
                        now: () => c.t,
                        setTimeout: (f, ms) => {
                            const t = c.setTimeout(() => {
                                pending.delete(t);
                                f();
                            }, ms);
                            pending.set(t, f);
                            return t;
                        },
                        clearTimeout: (t) => {
                            pending.delete(t);
                            c.clearTimeout(t as never);
                        },
                    };
                    return clock;
                },
            });
            const fireAll = (): number => {
                const all = [...pending.entries()];
                for (const [t] of all) {
                    pending.delete(t);
                    fc.clearTimeout(t as never);
                }
                for (const [, f] of all) f();
                return all.length;
            };
            let threw = 0;
            let fired = 0;
            const el = {
                toJSON: () => {
                    if (threw < T) {
                        fired += fireAll();
                        threw++;
                        throw stackError();
                    }
                    return cell('m_b', 2, 0);
                },
            };
            x.ed.script.push(() => [cell('m_a', 1, 0), el]);
            for (let i = 0; i < 3 && (i === 0 || x.inner.handed.length > 0); i++) {
                hostCall(() => x.session.pump());
                await yieldNow();
            }
            expect(fired, 'timers fired inside the toJSON').toBeGreaterThan(0);
            await x.run(3);
            expect(x.errors).not.toContain('CAPTURE_FAILED');
            expect(await x.accounts(['m_a', 'm_b'], closeUntil(x.session))).toEqual({ m_a: 1, m_b: 1 });
            expect(await x.history()).toEqual(expect.arrayContaining(['m_a', 'm_b']));
        });
});

describe('R29P-A4 / 07 REQ-C104: exactly AFTERS requests after a step when they never stop coming', () => {
    /** A's p4: one host call; the requests the end of its step did (pumpNow(true), tickNow, pacePresence wrapped) */
    async function afters(host: 'pump' | 'tick' | 'presence') {
        let armed = false;
        let s: Session | null = null;
        const guard = { n: 0 };
        const ask = (f: () => void): void => {
            if (armed && guard.n++ < GUARD) f();
        };
        let n = 0;
        const x = await live({
            clock: (k) => ({
                now: () => {
                    if (host !== 'presence' && s) ask(() => s!.pump());
                    return k.t;
                },
                setTimeout: (f, ms) => k.setTimeout(f, ms),
                clearTimeout: (t) => k.clearTimeout(t as never),
            }),
            wire: (w) => ({
                send: (raw) => {
                    w.send(raw);
                    if (host === 'presence' && s && raw.startsWith('{"type":"presence"')) ask(() => s!.setPresence({ n: ++n }));
                },
                close: () => w.close(),
            }),
            ...(host === 'presence' ? { limits: { PRESENCE_INTERVAL_MS: 0 } } : {}),
        });
        s = x.session;
        x.ed.onFlush = () => {
            if (host !== 'presence' && s) ask(() => s!.tick());
        };
        const inner = x.session as unknown as Record<string, (...a: unknown[]) => unknown>;
        const c = { pump: 0, tick: 0, presence: 0 };
        for (const [m, k] of [['pumpNow', 'pump'], ['tickNow', 'tick'], ['pacePresence', 'presence']] as const) {
            const orig = inner[m]!.bind(x.session);
            inner[m] = (...args: unknown[]) => {
                if (armed && (m !== 'pumpNow' || args[0] === true)) c[k]++;
                return orig(...args);
            };
        }
        armed = true;
        if (host === 'pump') x.session.pump();
        else if (host === 'tick') x.session.tick();
        else x.session.setPresence({ n: 0 });
        armed = false;
        // the host's own call: tick() runs one tickNow, setPresence() one pacePresence, in its step (not after it)
        const own = host === 'pump' ? 0 : 1;
        x.session.close();
        return { c, done: c.pump + c.tick + c.presence - own, asked: guard.n };
    }
    for (const host of ['pump', 'tick', 'presence'] as const)
        it(`reviewer A's p4, host ${host}(): the end of its step does exactly AFTERS (8) requests (the killer of MA1, MA2)`, async () => {
            const r = await afters(host);
            expect(r.asked, 'requests asked').toBeGreaterThan(AFTERS);
            expect(r.done, JSON.stringify(r.c)).toBe(AFTERS);
        });
});

describe('R29P-A4 / 05 REQ-P60, REQ-P73: the element the copy stopped at gets its handler at once', () => {
    for (const where of ['flush', 'captured'] as const)
        it(`reviewer A's p5 (${where}): a rejected promise whose own toJSON throws the stack's RangeError the first time; no rejection unhandled (the killer of MA9, MA10, B's H4, H5)`, async () => {
            let unhandled = 0;
            const count = (): void => void unhandled++;
            process.on('unhandledRejection', count);
            try {
                const x = await live();
                let calls = 0;
                let given = false;
                x.ed.script.push(() => {
                    if (given) return [];
                    given = true;
                    const p = Promise.reject(new Error('a rejected element'));
                    Object.defineProperty(p, 'toJSON', {
                        value: () => {
                            if (calls++ === 0) throw stackError();
                            return undefined;
                        },
                    });
                    const items = [cell('m_a', 1, 0), p];
                    if (where === 'flush') return items;
                    const failure = new Error('the editor failed');
                    Object.defineProperty(failure, 'captured', { value: items });
                    throw failure;
                });
                expect(hostCall(() => x.session.pump())).toBe('threw RangeError');
                expect(x.inner.handed.length, 'put back').toBe(1);
                await yieldNow();
                await yieldNow();
                expect(unhandled, 'unhandled by the end of the turn').toBe(0);
                await x.run(20);
                expect(unhandled).toBe(0);
                expect(await x.accounts(['m_a'], closeUntil(x.session))).toEqual({ m_a: 1 });
            } finally {
                process.off('unhandledRejection', count);
            }
        });
});

describe('R29P-B6 / 07 REQ-C106: what the welcome branch must not do (B\'s e5-gaps)', () => {
    it("[B1] a NON-final flush that runs out of the stack at its call with nothing captured is a failed flush (a CAPTURE_FAILED reload): pump() returns", async () => {
        const x = await live();
        x.ed.local(cell('m_a', 0, 0));
        x.ed.failNext = { final: false, err: stackError };
        expect(hostCall(() => x.session.pump())).toBe('returned');
        await x.run(6);
        expect(x.events.some((e) => e.startsWith('resync('))).toBe(true);
        expect(await x.accounts(['m_a'], closeUntil(x.session))).toEqual({ m_a: 1 });
    });

    it('[B6] a welcome\'s final flush failing with a PLAIN error, capturing nothing: loaded at once, the editor not asked again', async () => {
        const x = await live();
        let loads = 0;
        const load = x.ed.load.bind(x.ed);
        x.ed.load = ((b: never) => {
            loads++;
            return load(b);
        }) as typeof x.ed.load;
        let finals = 0;
        x.ed.onFlush = (final) => void (final && finals++);
        x.ed.failNext = { final: true, err: () => new Error('the editor failed, plain') };
        (x.session as unknown as { resync(r: string, d: string): void }).resync('conflict', 'a probe');
        await x.run(10, 2000);
        expect(x.session.phase).toBe('live');
        expect(loads, 'loads of this welcome').toBe(1);
        expect(finals, 'final flushes').toBe(1);
        expect(x.events).toEqual(['resync(conflict)']);
    });
});

describe("R29P-B6 / 07 REQ-C68, REQ-C107: what a request done after a step throws reaches nobody (B's e5b)", () => {
    it('[X4] setPresence() whose clock asks for a pump while it paces; the pump\'s copy runs out of the stack: setPresence() returns, the edit is committed later', async () => {
        let onNow: (() => void) | null = null;
        const x = await live({
            clock: (c) => ({
                now: () => {
                    const f = onNow;
                    onNow = null;
                    f?.();
                    return c.t;
                },
                setTimeout: (f, ms) => c.setTimeout(f, ms),
                clearTimeout: (t) => c.clearTimeout(t as never),
            }),
        });
        x.ed.local(cell('m_a', 1, 0));
        x.ed.shape = (ops) => ops.map((op) => trapped(op));
        onNow = () => x.session.pump();
        expect(hostCall(() => x.session.setPresence({ cursor: 1 }))).toBe('returned');
        expect(x.inner.handed.length, 'the pump ran after the step, and its flush was put back').toBe(1);
        await x.run(8, 16_000);
        expect(await x.history()).toContain('m_a');
    });

    it("[X1] a flush put back, and tick() copies it again and runs out of the stack again: tick() returns", async () => {
        const x = await live();
        x.ed.local(cell('m_a', 1, 0));
        x.ed.shape = (ops) => ops.map((op) => trapped(op, 2));
        expect(hostCall(() => x.session.pump())).toBe('threw RangeError');
        expect(hostCall(() => x.session.tick())).toBe('returned');
        await x.run(8, 16_000);
        expect(await x.history()).toContain('m_a');
    });

    for (const [id, inside, what] of [
        ['X5', 'tickNow', "pump() whose editor's flush asks for a tick; the clock throws in that tick"],
        ['X6', 'pacePresence', "pump() whose editor's flush sets a presence state; the clock throws while it is paced"],
    ] as const)
        it(`[${id}] ${what}: pump() returns`, async () => {
            let thrown = 0;
            let armed = false;
            const x = await live({
                clock: (c) => ({
                    now: () => {
                        if (armed && thrown === 0 && new Error().stack!.includes(inside)) {
                            thrown++;
                            throw new Error('the host clock');
                        }
                        return c.t;
                    },
                    setTimeout: (f, ms) => c.setTimeout(f, ms),
                    clearTimeout: (t) => c.clearTimeout(t as never),
                }),
            });
            x.ed.local(cell('m_a', 1, 0));
            let once = true;
            x.ed.onFlush = (final) => {
                if (final || !once) return;
                once = false;
                if (id === 'X5') x.session.tick();
                else x.session.setPresence({ cursor: 1 });
            };
            armed = true;
            expect(hostCall(() => x.session.pump())).toBe('returned');
            armed = false;
            expect(thrown, `the clock threw in ${inside}`).toBe(1);
            await x.run(8, 16_000);
            expect(await x.history()).toContain('m_a');
        });

    it("[X7] PRESENCE_INTERVAL_MS 0 and a send that sets a state with every frame: setPresence() reaches AFTERS; the clock's setTimeout throws in presenceLater: setPresence() returns, and the last state set goes out (A's QA3)", async () => {
        let thrown = 0;
        let armed = false;
        let sets = 0;
        let s: Session | null = null;
        const states: string[] = [];
        const x = await live({
            limits: { PRESENCE_INTERVAL_MS: 0 },
            clock: (c) => ({
                now: () => c.t,
                setTimeout: (f, ms) => {
                    if (armed && thrown === 0 && new Error().stack!.includes('presenceLater')) {
                        thrown++;
                        throw new Error('the host clock');
                    }
                    return c.setTimeout(f, ms);
                },
                clearTimeout: (t) => c.clearTimeout(t as never),
            }),
            wire: (w) => ({
                send: (raw) => {
                    w.send(raw);
                    if (raw.startsWith('{"type":"presence"')) {
                        states.push(raw);
                        if (armed && s && sets < 12) {
                            sets++;
                            s.setPresence({ n: sets });
                        }
                    }
                },
                close: () => w.close(),
            }),
        });
        s = x.session;
        armed = true;
        expect(hostCall(() => x.session.setPresence({ n: 0 }))).toBe('returned');
        armed = false;
        expect(thrown, 'AFTERS was reached and presenceLater ran').toBe(1);
        await x.run(2, 16_000);
        expect(states.at(-1), 'the last presence frame sent').toContain(`"n":${sets}`);
    });
});

describe("B's QB4 / 07 REQ-C108, REQ-C84: what close() owes again when its step throws is a Lost with edits in it (B's A3c)", () => {
    it("a copy put back gives `untaken` back as it was (the stop inside it had told it); a close() whose step throws with nothing to return owes nothing: the next close() does not tell it again", async () => {
        const x = await live();
        const nested: Lost[] = [];
        let op0Calls = 0;
        const op0 = {
            toJSON: () => {
                if (op0Calls++ === 0) nested.push(x.session.close());
                return cell('m_a', 1, 0);
            },
        };
        const op1 = {
            toJSON: () => {
                throw stackError();
            },
        };
        // F0: an element that is no operation, then one that runs out of the stack once: the first pump() puts it back
        x.ed.script.push(() => [{ t: 'no such operation' }, trapped(cell('m_x', 2, 0))]);
        expect(hostCall(() => x.session.pump())).toBe('threw RangeError');
        expect(x.errors).toEqual([]);
        // F0 is copied (its fault is `untaken`), F1's copy closes the session (the stop tells it), then runs out: F1 is put
        // back, and `untaken` is what it was when F1's copy began
        x.ed.script.push(() => [op0, op1]);
        expect(hostCall(() => x.session.pump())).toBe('threw RangeError');
        expect(x.session.phase).toBe('closed');
        expect(x.errors).toEqual(['CAPTURE_FAILED']);
        // nothing owed; the end of this close()'s step copies F1 again, which runs out (its second count)
        expect(hostCall(() => x.session.close())).toBe('threw RangeError');
        // F1's element is no operation now; F1 is reported (`stopped`, CLOSED)
        const last = closeUntil(x.session);
        await yieldNow();
        await yieldNow();
        expect(x.errors, 'what the stop told, told once').toEqual(['CAPTURE_FAILED']);
        expect(await x.accounts(['m_a', 'm_x'], [...nested, ...last])).toEqual({ m_a: 1, m_x: 1 });
    });
});

describe("07 REQ-C103 point 2 (the catalog's C487, reviewer A's MS6 of round 27, its text corrected for round 29): the end of the step reports a flush put back before the host's call returns", () => {
    it('a close() from inside the copy, the copy runs out once: the end of the same step copies it again and reports it (`stopped`, CLOSED), not a later turn', async () => {
        const x = await live();
        const nested: Lost[] = [];
        let calls = 0;
        const op0 = {
            toJSON: () => {
                if (calls++ === 0) nested.push(x.session.close());
                return cell('m_a', 1, 0);
            },
        };
        x.ed.script.push(() => [op0, trapped(cell('m_b', 2, 0))]);
        hostCall(() => x.session.pump());
        expect(x.session.phase).toBe('closed');
        expect([...x.heard].sort(), 'heard before the host\'s call returned').toEqual(['m_a', 'm_b']);
        await yieldNow();
        await yieldNow();
        expect(await x.accounts(['m_a', 'm_b'], nested)).toEqual({ m_a: 1, m_b: 1 });
    });
});

describe("07 REQ-C105, 10 LIM-182 (2) (the catalog's C488, reviewer A's MS7 of round 27, its text corrected for round 29): a flush copied inside another copy counts against its own RECOPIES", () => {
    it("the stop inside a copy copies the editor's final flush, whose element always runs out: counted for that flush, so the host's close() throws once more and then returns, the element no operation", async () => {
        const x = await live();
        const n0 = {
            toJSON: () => {
                throw stackError();
            },
        };
        let calls = 0;
        let inner = 'none';
        const op0 = {
            toJSON: () => {
                if (calls++ === 0) inner = hostCall(() => x.session.close());
                return cell('m_a', 1, 0);
            },
        };
        x.ed.script.push(() => [op0, cell('m_b', 2, 0)], () => [n0]);
        expect(hostCall(() => x.session.pump())).toBe('returned');
        expect(inner, "the inner close(): its stop's copy of the final flush ran out (the first count)").toBe('threw RangeError');
        expect(x.session.phase).toBe('closed');
        let threw = 0;
        let lost: Lost | null = null;
        for (let i = 0; i < 4 && lost === null; i++) {
            try {
                lost = x.session.close();
            } catch {
                threw++;
            }
        }
        expect(threw, 'the second count, then no operation').toBe(1);
        expect(lost).not.toBeNull();
        expect(x.errors).toContain('CAPTURE_FAILED');
        await yieldNow();
        expect(await x.accounts(['m_a', 'm_b'], [lost!])).toEqual({ m_a: 1, m_b: 1 });
    });
});
