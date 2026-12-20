/**
 * Round 15 of the protocol review (record docs/reviews/2026-12-11-r15-triage-protocol.md): reviewer B's R15P-B3 to B6, the
 * session's side. R15P-B1 and B2 are in session.close.r15.test.ts (the property over every host call).
 *
 * - R15P-B3 (07 REQ-C67, REQ-C79): with a synchronous `schedule`, the pump done after a step ate the request its own
 *   `flush` made and left `pumpScheduled` set: the edit the editor made after it took its changes, and every edit after
 *   that, waited for the next ack or pong (9 s in B's probe, at most the ping interval). Now the eaten request is done once
 *   more in the step and the deferred pump's mark is cleared: the latency of such an edit is what the `schedule` itself
 *   takes, for every kind of `schedule`.
 * - R15P-B4 (REQ-C27 point 1, REQ-C80): an object with a `toJSON` is checked as what it writes: its own members (a cycle
 *   back to the editor, a deep tree, a getter that throws) are not walked.
 * - R15P-B5 (REQ-C80, 05 REQ-P63): the first walk of `setPresence` takes no more members than its budget: a sparse array of
 *   length 2^32 - 1 ran the process out of memory.
 * - R15P-B6 (REQ-C27 point 1, REQ-C52): under `MAX_PRESENCE_CHARS` 0, `setPresence(null)` is taken.
 */
import type { Op } from '@univer-collab/ot';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { nestsDeeperThan, valuesMoreThan } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;

/** an editor that, in the flush it is armed for, makes an edit after it took its changes (07 §2; session.r10's S07) */
class LateEdit extends ModelEditor {
    armed: Op | null = null;
    flushes = 0;
    override flush(final?: boolean): Op[] {
        this.flushes++;
        const out = super.flush(final);
        if (this.armed) {
            const op = this.armed;
            this.armed = null;
            this.local(op);
        }
        return out;
    }
    get pendingCount(): number {
        return (this as unknown as { pending: Op[] }).pending.length;
    }
}

type Schedule = 'sync' | 'microtask' | 'timer';
const SCHEDULES: Record<Schedule, (clock: FakeClock) => (f: () => void) => void> = {
    sync: () => (f) => f(),
    microtask: () => (f) => queueMicrotask(f),
    timer: (clock) => (f) => void clock.setTimeout(f, 0),
};

function world(schedule: Schedule) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    const ed = new LateEdit(emptyBook());
    const a = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, newKey: () => 'A.key', firstSeq: () => 0, schedule: SCHEDULES[schedule](clock) } as never);
    const b = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: net.connector('B'), clock, random: () => 0.5, newKey: () => 'B.key', firstSeq: () => 0 } as never);
    const run = async (rounds = 3, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, hub, net, ed, a, b, run };
}

describe('R15P-B3 / 07 REQ-C67, REQ-C79: an edit made inside the flush of a pump done after a step', () => {
    for (const schedule of ['sync', 'microtask', 'timer'] as const) {
        for (const from of ['a listener', 'outside a step'] as const) {
            it(`schedule ${schedule}, pump() from ${from}: the late edit goes out with no wait of its own, and so does the edit after it`, async () => {
                const w = world(schedule);
                w.a.start();
                w.b.start();
                await w.run(3);
                expect(w.a.phase).toBe('live');
                if (from === 'a listener') w.a.on('presence', () => w.a.pump());
                w.ed.armed = cell('m_late', 1, 1);
                const submitted = w.a.stats.submitted;
                if (from === 'a listener') w.b.setPresence({ n: 1 });
                else w.a.pump();
                // no fake time beyond what the network and a 0 ms timer take
                await w.run(2, 0);
                expect(w.ed.pendingCount, 'the late edit is still in the editor').toBe(0);
                expect(w.a.stats.submitted - submitted).toBe(1);
                // and an edit after it is not held back by a mark left set (REQ-C67)
                await w.run(2, 100);
                w.ed.local(cell('m_after', 2, 2));
                await w.run(2, 0);
                expect(w.ed.pendingCount, 'the edit after it is still in the editor').toBe(0);
                await w.run(3, 100);
                expect(w.a.settled).toBe(true);
            });
        }
    }

    it('the latency, in fake time, until the editor holds nothing: 0 ms for every schedule (B measured 9 s with a synchronous one)', async () => {
        const got: Record<string, number> = {};
        for (const schedule of ['sync', 'microtask', 'timer'] as const) {
            const w = world(schedule);
            w.a.start();
            w.b.start();
            await w.run(3);
            w.a.on('presence', () => w.a.pump());
            w.ed.armed = cell('m_late', 1, 1);
            w.b.setPresence({ n: 1 });
            const t0 = w.clock.t;
            let at = -1;
            for (let ms = 0; ms <= 60_000 && at < 0; ms += 100) {
                await w.run(1, ms === 0 ? 0 : 100);
                if (w.ed.pendingCount === 0) at = w.clock.t - t0;
            }
            got[schedule] = at;
        }
        console.log(`R15B3 latency (fake ms): ${JSON.stringify(got)}`);
        expect(got).toEqual({ sync: 0, microtask: 0, timer: 0 });
    });

    it('an editor that asks for a pump inside every flush is still flushed a bounded number of times (REQ-C79): three for one pump()', async () => {
        const w = world('sync');
        let flushes = 0;
        let s: Session | null = null;
        class Pumping extends ModelEditor {
            override flush(final?: boolean): Op[] {
                if (++flushes < 50) s?.pump();
                return super.flush(final);
            }
        }
        const ed = new Pumping(emptyBook());
        s = new Session({ unit: 'doc', editor: ed, connect: w.net.connector('P'), clock: w.clock, random: () => 0.5, newKey: () => 'P.key', firstSeq: () => 0, schedule: (f: () => void) => f() } as never);
        s.start();
        await w.run(3);
        flushes = 0;
        s.pump();
        expect(flushes).toBe(3);
        // and in a step of its own, again three: the once-more is per step, not once for ever
        flushes = 0;
        s.pump();
        expect(flushes).toBe(3);
    });

    it('after such a bounded pump, with nothing in flight, the next edit alone asks for a pump and goes out (the deferred pump\'s mark is cleared)', async () => {
        const w = world('sync');
        // an editor that says it has changes in each of its next `noisy` flushes, with none to give (no ack will come to
        // pump for it): the third request is the one the bound eats
        class Noisy extends ModelEditor {
            noisy = 0;
            override flush(final?: boolean): Op[] {
                const out = super.flush(final);
                if (this.noisy > 0) {
                    this.noisy--;
                    for (const l of [...(this as unknown as { listeners: Set<() => void> }).listeners]) l();
                }
                return out;
            }

            get pendingCount(): number {
                return (this as unknown as { pending: Op[] }).pending.length;
            }
        }
        const ed = new Noisy(emptyBook());
        const s = new Session({ unit: 'doc', editor: ed, connect: w.net.connector('N'), clock: w.clock, random: () => 0.5, newKey: () => 'N.key', firstSeq: () => 0, schedule: (f: () => void) => f() } as never);
        s.start();
        w.b.start();
        await w.run(3);
        expect(s.settled).toBe(true);
        ed.noisy = 3;
        s.pump();
        await w.run(2, 0);
        const submitted = s.stats.submitted;
        // no pump(): the edit's own request is all there is
        expect(ed.local(cell('m_alone', 1, 2))).toBeNull();
        await w.run(2, 0);
        expect(ed.pendingCount, 'the edit is still in the editor').toBe(0);
        expect(s.stats.submitted - submitted).toBe(1);
    });
});

describe('R15P-B2 / 07 `Wire.send`, REQ-C24: a send that threw handed nothing over (what `wired` is put back to)', () => {
    it('close() after the transport threw on the submit reports the changeset discarded, not uncertain', async () => {
        const w = world('microtask');
        const ed = new ModelEditor(emptyBook());
        let breakNext = false;
        const base = w.net.connector('S');
        const s = new Session({
            unit: 'doc',
            editor: ed,
            connect: (h: Parameters<ReturnType<Net['connector']>>[0]) => {
                const wire = base(h);
                return {
                    send: (raw: string) => {
                        if (breakNext && raw.includes('"submit"')) {
                            breakNext = false;
                            throw new Error('the socket broke before the frame went out');
                        }
                        wire.send(raw);
                    },
                    close: () => wire.close(),
                };
            },
            clock: w.clock,
            random: () => 0.5,
            newKey: () => 'S.key',
            firstSeq: () => 0,
        } as never);
        s.start();
        await w.run(3);
        expect(s.phase).toBe('live');
        breakNext = true;
        expect(ed.local(cell('m_broken', 1, 1))).toBeNull();
        // the pump, now: the transport throws, and close() comes before the session connects again (it would send the
        // changeset again and have it committed)
        s.pump();
        expect(breakNext, 'the submit was sent').toBe(false);
        expect(s.phase).not.toBe('live');
        const lost = s.close() as unknown as { discarded: Op[]; uncertain: Op[] };
        expect(lost.uncertain).toEqual([]);
        expect(lost.discarded).toHaveLength(1);
    });
});

describe('R15P-B4 / 07 REQ-C27 point 1, REQ-C80: an object with a toJSON is checked as what it writes', () => {
    const live = async () => {
        const w = world('microtask');
        w.a.start();
        await w.run(3);
        return w;
    };
    class Selection {
        constructor(readonly editor: unknown, readonly ranges: number[][]) {}
        toJSON() {
            return { ranges: this.ranges };
        }
    }
    it('a selection whose editor refers back to it (a cycle) is taken, and its text is what toJSON writes', async () => {
        const w = await live();
        const editor: Record<string, unknown> = {};
        const sel = new Selection(editor, [[0, 0, 1, 1]]);
        editor.selection = sel;
        expect(() => w.a.setPresence({ sel } as never)).not.toThrow();
        expect((w.a as unknown as { myPresence: string }).myPresence).toBe('{"sel":{"ranges":[[0,0,1,1]]}}');
    });
    it('a selection whose editor is a tree 200 levels deep is taken', async () => {
        const w = await live();
        let deep: Record<string, unknown> = {};
        for (let i = 0; i < 200; i++) deep = { down: deep };
        expect(() => w.a.setPresence({ sel: new Selection(deep, [[1, 1, 2, 2]]) } as never)).not.toThrow();
    });
    it('a selection with an own member whose getter throws is taken (toJSON does not read it)', async () => {
        const w = await live();
        const sel = new Selection(null, [[0, 0, 0, 0]]);
        Object.defineProperty(sel, 'broken', { get() { throw new Error('not ready'); }, enumerable: true });
        expect(() => w.a.setPresence({ sel } as never)).not.toThrow();
    });
    it('what toJSON writes is still checked: a deep one is refused, by the check of the text read back', async () => {
        const w = await live();
        let deep: unknown = 1;
        for (let i = 0; i < 200; i++) deep = [deep];
        expect(() => w.a.setPresence({ x: { toJSON: () => deep } } as never)).toThrow('presence state is nested too deeply');
    });
    it('the server takes the text of each state the session took (its parser, 05 REQ-P30)', async () => {
        const w = await live();
        const editor: Record<string, unknown> = {};
        editor.selection = new Selection(editor, [[0, 0, 1, 1]]);
        w.a.setPresence({ sel: editor.selection } as never);
        await w.run(2, 2000);
        expect(w.net.refused).toEqual([]);
    });
});

describe('R15P-B5 / 07 REQ-C80, 05 REQ-P63: the first walk is bounded in width too', () => {
    it('nestsDeeperThan with a budget reads no more members than the budget, however wide the value', () => {
        for (const width of [1_000, 1_000_000]) {
            let reads = 0;
            const arr = new Proxy(new Array(width).fill(0), { get: (t, k) => (typeof k === 'string' && /^\d+$/.test(k) && reads++, Reflect.get(t, k)) });
            expect(nestsDeeperThan({ a: arr }, 125, 101)).toBe(false);
            expect(reads, `elements read of ${width}`).toBeLessThanOrEqual(101);
            let gets = 0;
            const obj = new Proxy(Object.fromEntries(Array.from({ length: Math.min(width, 200_000) }, (_, i) => [`k${i}`, 0])), { get: (t, k) => (gets++, Reflect.get(t, k)) });
            expect(nestsDeeperThan({ a: obj }, 125, 101)).toBe(false);
            expect(gets, `members read of ${Math.min(width, 200_000)}`).toBeLessThanOrEqual(101);
        }
    });
    it('the budget is the number of values looked at: 0 looks at none (false), 1 at the value itself (B\'s Q8 at its edge)', () => {
        expect(nestsDeeperThan([[0]], 0, 0)).toBe(false);
        expect(nestsDeeperThan([[0]], 0, 1)).toBe(true);
        expect(nestsDeeperThan([[0]], 1, 1)).toBe(false);
        expect(nestsDeeperThan([[0]], 1, 2)).toBe(true);
    });

    it('a deep path within the budget is still found', () => {
        let deep: unknown = 0;
        for (let i = 0; i < 130; i++) deep = [deep];
        expect(nestsDeeperThan({ a: deep }, 125, 4097)).toBe(true);
        expect(nestsDeeperThan({ a: deep }, 125)).toBe(true);
    });
    it('setPresence of a sparse array of length 2^32 - 1, or 3 * 10^7, answers at once (it ran the process out of memory)', async () => {
        const w = world('microtask');
        for (const n of [2 ** 32 - 1, 30_000_000]) {
            // thread CPU, not the wall clock (09: with other processes on the machine one run took 377 ms of wall time)
            const t = process.threadCpuUsage();
            expect(() => w.a.setPresence({ a: new Array(n) } as never)).toThrow('presence state is too large');
            const d = process.threadCpuUsage(t);
            expect((d.user + d.system) / 1000, `CPU ms for ${n}`).toBeLessThan(200);
        }
    });
    it('valuesMoreThan, the control: the same bound', () => {
        let reads = 0;
        const arr = new Proxy(new Array(1_000_000).fill(0), { get: (t, k) => (typeof k === 'string' && /^\d+$/.test(k) && reads++, Reflect.get(t, k)) });
        expect(valuesMoreThan({ a: arr }, 100)).toBe(true);
        expect(reads).toBeLessThanOrEqual(101);
    });
});

describe('R15P-B6 / 07 REQ-C27 point 1, REQ-C52: under MAX_PRESENCE_CHARS 0, null is taken', () => {
    for (const most of [0, 1, 2, 4096]) {
        it(`MAX_PRESENCE_CHARS ${most}: setPresence(null) is taken; {} is taken only when its two characters fit`, () => {
            const s = new Session({ unit: 'u', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), newKey: () => 'k', firstSeq: () => 0, limits: { MAX_PRESENCE_CHARS: most } } as never);
            expect(() => s.setPresence(null)).not.toThrow();
            if (most >= 2) expect(() => s.setPresence({})).not.toThrow();
            else expect(() => s.setPresence({})).toThrow('presence state is too large');
            // a state whose toJSON writes null is none too
            expect(() => s.setPresence({ toJSON: () => null } as never)).not.toThrow();
        });
    }
});

describe('survivors C142, C144 / 07 REQ-C51: the handling of an event a listener closed the session in ends there', () => {
    /** a session whose clock and `random` count the calls made after `after` was set */
    const counted = () => {
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => initial, now: () => clock.t });
        const net = new Net(hub);
        let after = false;
        const late: string[] = [];
        const note = (what: string) => void (after && late.push(what));
        const myClock = {
            now: () => (note('now'), clock.now()),
            setTimeout: (fn: () => void, ms: number) => (note('setTimeout'), clock.setTimeout(fn, ms)),
            clearTimeout: (h: unknown) => (note('clearTimeout'), clock.clearTimeout(h)),
        };
        class Failing extends ModelEditor {
            fail = false;
            override flush(final?: boolean): Op[] {
                if (this.fail) {
                    this.fail = false;
                    throw new Error('the editor failed');
                }
                return super.flush(final);
            }
        }
        const ed = new Failing(emptyBook());
        const s = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock: myClock, random: () => (note('random'), 0.5), newKey: () => 'A.key', firstSeq: () => 0, schedule: (f: () => void) => queueMicrotask(f) } as never);
        const run = async (rounds = 3, ms = 1000) => {
            for (let i = 0; i < rounds; i++) {
                await net.settle();
                clock.advance(ms);
            }
            await net.settle();
        };
        return { s, ed, net, run, late, closeAt: (phase: string) => s.on('phase', (p) => {
            if (p !== phase) return;
            s.close();
            after = true;
        }) };
    };

    it('C142: a listener of `offline` closes the session: no clock or random is called after it (no reconnect is prepared)', async () => {
        const w = counted();
        w.s.start();
        await w.run();
        expect(w.s.phase).toBe('live');
        w.closeAt('offline');
        for (const l of w.net.live('A')) await w.net.cut(l);
        await w.run();
        expect(w.s.phase).toBe('closed');
        expect(w.late).toEqual([]);
    });

    it('C144: a listener of `resyncing` closes the session: no clock or random is called after it (no hello is prepared)', async () => {
        const w = counted();
        w.s.start();
        await w.run();
        expect(w.s.phase).toBe('live');
        w.closeAt('resyncing');
        w.ed.fail = true;
        w.ed.local(cell('m_x'));
        await w.run();
        expect(w.s.phase).toBe('closed');
        expect(w.late).toEqual([]);
    });
});
