/**
 * Round 19 of the protocol review (docs/reviews/2026-12-13-r19-triage-protocol.md), the session (reviewer B):
 *
 * - R19P-B1 (07 REQ-C71, 10 LIM-182 (2)): the host's stack ran out inside the `attempt` that copies an element the editor
 *   handed over: a legal edit was taken for no operation, neither sent nor reported (B's chaos batches on the real stack).
 *   Now a RangeError caught there throws out of the copy, which puts the flush back whole (REQ-C85), at most twice for a
 *   flush; the third time it is no operation, as before. Injected as a `toJSON` that throws a RangeError (what an
 *   overflow inside `JSON.stringify` is), and inside `validateOp`, which never throws (02 REQ-M52): its UNREADABLE_OP for
 *   the session's own parsed copy is taken for the stack running out (B's `k18-hook`, a Set's `has` that throws once).
 * - R19P-B2 (07 REQ-C86, 10 LIM-182 (3)): the stack ran out between letting go of the connection and arming the
 *   reconnect: the session read `live` with no connection and no timer, and no call of the host's brought it back (B's
 *   `p2-stuck`). The end of every step now arms the reconnect when nothing would connect a started session, and connects
 *   when the one armed is past due: its timer's callback may have run out of the stack before the session's step in it
 *   ran (the session waited for it for ever: the same state through another window, found while checking B's `c7`).
 * - R19P-B3 (07 REQ-C55, 10 LIM-105): a clock whose `clearTimeout` keeps throwing made the redone `shut()` throw at the
 *   end of every step: every later call of the closed session threw, and close() never returned the edits (B's
 *   `p4-clear-throws`). What it throws is ignored now, but a RangeError in the stop's own `shut()` and in the one the end
 *   of its step does again is let out as before: ignored there, the first fix went on at the same depth, and the editor's
 *   unsubscribe ran out of the stack too (B's batch `c8` on the first fix: 6 worlds of 1 500 kept the registration).
 * - R19P-B5 (10 LIM-183): a snapshot welcome's final flush that returned a thenable had its `then` called between the flush
 *   and the load: an edit made in it was in no account (B's `p13-thenable-flush`). A value refused gets 05 REQ-P57's
 *   rule at the end of the step now (05 REQ-P60): its `then` runs after the load, and the edit made in it is an edit.
 * - R19P-B6 (07 REQ-C85): B's killers of G08, G09 (`p6-untold-uncertain`: what an earlier snapshot welcome took and did not
 *   tell comes first, its `uncertain` too) and G19 (`p8-shut-twice`: a `shut()` done again lets go of the editor's
 *   registration once).
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));
const overflow = () => new RangeError('Maximum call stack size exceeded');
const PROTOCOL = '{"type":"error","code":"PROTOCOL","msg":"scripted","fatal":false}';

type Inside = Record<string, unknown> & { phase: string; opened: boolean; wire: unknown; untold: Lost | null };

/** B's h.ts world: one hub, a session `A` (its editor given) on the simulated network, nothing pumped by itself */
async function world<E extends ModelEditor>(editor: E, opts: { clock?: (base: FakeClock) => unknown } = {}) {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock: opts.clock?.(clock) ?? clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
    const heard: Lost[] = [];
    const errors: string[] = [];
    session.on('resync', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.on('stopped', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.on('error', (e) => void errors.push(e.code));
    const run = async (rounds = 4, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    session.start();
    await run();
    expect(session.phase).toBe('live');
    const link = () => net.links.filter((l) => l.name === 'A').at(-1)!;
    const returned: Lost[] = [];
    const threw: string[] = [];
    const host = (f: () => unknown) => {
        try {
            const r = f();
            if (r && typeof r === 'object' && 'discarded' in r) returned.push(r as Lost);
        } catch (e) {
            threw.push(String(e).slice(0, 40));
        }
    };
    /** 08 INV-10 for the marks given: each committed (once), or reported once (`uncertain` may also be committed) */
    const accounts = async (marks: string[]) => {
        const room = await hub.peek('doc');
        const all = [...heard, ...returned];
        const out: string[] = [];
        for (const m of marks) {
            const h = (room ? room.entries() : []).flatMap((e) => marksOf(e.ops)).filter((x) => x === m).length;
            const disc = all.flatMap((l) => marksOf(l.discarded)).filter((x) => x === m).length;
            const unc = all.flatMap((l) => marksOf(l.uncertain)).filter((x) => x === m).length;
            if (h > 1 || disc + unc > 1 || h + disc + unc === 0 || (h === 1 && disc > 0)) out.push(`${m}: history ${h}, discarded ${disc}, uncertain ${unc}`);
        }
        return out;
    };
    return { clock, hub, net, session, s: session as unknown as Inside, editor, heard, errors, run, link, returned, threw, host, accounts };
}

/** an editor whose next flush hands its first operation over behind a `toJSON` that throws a RangeError `times` times */
class Trapped extends ModelEditor {
    times = 0;
    override flush(final?: boolean): Op[] {
        const ops = super.flush(final);
        if (this.times > 0 && ops.length > 0) {
            let left = this.times;
            this.times = 0;
            const op = ops[0]!;
            ops[0] = Object.defineProperty({ ...op }, 'toJSON', {
                value: () => {
                    if (left-- > 0) throw overflow();
                    return op;
                },
            }) as Op;
        }
        return ops;
    }
}

describe('R19P-B1 / 07 REQ-C71, 10 LIM-182 (2): the copy that ran out of the host\'s stack is made again', () => {
    for (const times of [1, 2] as const) {
        it(`the stack runs out ${times === 1 ? 'once' : 'twice'} while an edit is copied: the pump throws, the next one copies the flush whole; both edits committed once, nothing told`, async () => {
            const w = await world(new Trapped(emptyBook()));
            w.editor.local(cell('m_a', 0, 0));
            w.editor.local(cell('m_b', 1, 0));
            w.editor.times = times;
            for (let i = 0; i < times; i++) w.host(() => w.session.pump());
            expect(w.threw).toEqual(Array(times).fill('RangeError: Maximum call stack size exce'));
            expect(w.session.settled, 'the flush is the session\'s still').toBe(false);
            w.host(() => w.session.pump());
            await w.run(4);
            expect(w.threw.length).toBe(times);
            expect(w.errors).toEqual([]);
            expect(await w.accounts(['m_a', 'm_b'])).toEqual([]);
            const room = (await w.hub.peek('doc'))!;
            expect(room.entries().flatMap((e) => marksOf(e.ops)).sort()).toEqual(['m_a', 'm_b']);
            expect(w.session.settled).toBe(true);
        });
    }

    it('the heartbeat copies it again: no pump of the host\'s after the one that threw', async () => {
        const w = await world(new Trapped(emptyBook()));
        w.editor.local(cell('m_a', 0, 0));
        w.editor.times = 1;
        w.host(() => w.session.pump());
        expect(w.threw.length).toBe(1);
        await w.run(20, 1000);
        expect(await w.accounts(['m_a'])).toEqual([]);
        expect(w.session.settled).toBe(true);
    });

    it('three times: then it is no operation (CAPTURE_FAILED, told once), the other edit is reported once, and the session goes on', async () => {
        const w = await world(new Trapped(emptyBook()));
        w.editor.local(cell('m_a', 0, 0));
        w.editor.local(cell('m_b', 1, 0));
        w.editor.times = 3;
        for (let i = 0; i < 3; i++) w.host(() => w.session.pump());
        expect(w.threw.length).toBe(2);
        await w.run(6, 1000);
        expect(w.errors.filter((c) => c === 'CAPTURE_FAILED')).toEqual(['CAPTURE_FAILED']);
        expect(await w.accounts(['m_b'])).toEqual([]);
        // the next edit goes as usual
        w.editor.local(cell('m_c', 2, 0));
        w.host(() => w.session.pump());
        await w.run(4);
        expect(await w.accounts(['m_c'])).toEqual([]);
        expect(w.session.settled).toBe(true);
    });

    it("inside validateOp (it never throws: 02 REQ-M52): the stack runs out while the copy is checked (B's k18-hook, a Set's `has` there throws the RangeError once); the copy is made again", async () => {
        const w = await world(new ModelEditor(emptyBook()));
        w.editor.local(cell('m_a', 0, 0));
        const has = Set.prototype.has;
        let armed = true;
        Set.prototype.has = function (this: Set<unknown>, v: unknown) {
            if (armed && /validateOp/.test(new Error().stack ?? '') && /copyOf/.test(new Error().stack ?? '')) {
                armed = false;
                throw overflow();
            }
            return has.call(this, v);
        };
        try {
            w.host(() => w.session.pump());
        } finally {
            Set.prototype.has = has;
        }
        expect(armed, 'the hook fired').toBe(false);
        expect(w.threw.length, 'the pump threw (the copy is made again later)').toBe(1);
        w.host(() => w.session.pump());
        await w.run(4);
        expect(w.errors).toEqual([]);
        expect(await w.accounts(['m_a'])).toEqual([]);
        const room = (await w.hub.peek('doc'))!;
        expect(room.entries().flatMap((e) => marksOf(e.ops))).toEqual(['m_a']);
    });

    it('in close(): the final flush\'s copy runs out once; close() throws, the next close() returns both edits', async () => {
        const w = await world(new Trapped(emptyBook()));
        w.editor.local(cell('m_a', 0, 0));
        w.editor.local(cell('m_b', 1, 0));
        w.editor.times = 1;
        w.host(() => w.session.close());
        expect(w.threw).toEqual(['RangeError: Maximum call stack size exce']);
        for (let i = 0; i < 2; i++) w.host(() => w.session.close());
        expect(w.returned.flatMap((l) => marksOf(l.discarded)).sort()).toEqual(['m_a', 'm_b']);
        expect(await w.accounts(['m_a', 'm_b'])).toEqual([]);
        expect(w.errors).toEqual([]);
    });
});

describe('R19P-B2 / 07 REQ-C86, 10 LIM-182 (3): at the end of a step a started session with no connection arms the reconnect (none armed) or connects (one past due)', () => {
    it("B's p2-stuck: the stack runs out at the call of `afterClose` when the server closes the connection; the session reconnects, and its edits are committed", async () => {
        const w = await world(new ModelEditor(emptyBook()));
        const orig = w.s.afterClose as (...a: unknown[]) => unknown;
        let thrown = 0;
        w.s.afterClose = function (this: unknown, ...a: unknown[]) {
            if (!thrown++) throw overflow();
            return orig.apply(this, a);
        };
        w.host(() => w.link().handlers.close());
        expect(thrown).toBe(2);
        expect(w.session.phase).toBe('offline');
        w.editor.local(cell('m_a', 0, 0));
        w.host(() => w.session.pump());
        await w.run(6, 1000);
        expect([w.session.phase, w.s.opened, w.session.settled]).toEqual(['live', true, true]);
        expect(await w.accounts(['m_a'])).toEqual([]);
        expect(w.net.links.filter((l) => l.name === 'A').length).toBe(2);
    });

    it('without the overflow nothing more is armed: one connection a reconnect, none after close()', async () => {
        const w = await world(new ModelEditor(emptyBook()));
        const connects = () => w.net.links.filter((l) => l.name === 'A').length;
        expect(connects()).toBe(1);
        w.host(() => w.link().handlers.close());
        for (let i = 0; i < 3; i++) {
            w.host(() => w.session.pump());
            w.host(() => w.session.tick());
        }
        await w.run(6, 1000);
        expect([w.session.phase, connects()]).toEqual(['live', 2]);
        w.host(() => w.session.close());
        for (let i = 0; i < 3; i++) {
            w.host(() => w.session.pump());
            w.host(() => w.session.tick());
        }
        await w.run(6, 30_000);
        expect([w.session.phase, connects()]).toEqual(['closed', 2]);
        expect(w.threw).toEqual([]);
    });

    it("the reconnect timer's callback runs out of the stack before the session's step in it runs (the timer is gone, the session waited for it for ever): the host's next call after it fell due connects", async () => {
        let trapNext = false;
        const w = await world(new ModelEditor(emptyBook()), {
            clock: (base) => ({
                now: () => base.now(),
                setTimeout: (f: () => void, ms: number) => {
                    if (!trapNext) return base.setTimeout(f, ms);
                    trapNext = false;
                    return base.setTimeout(() => {
                        throw overflow();
                    }, ms);
                },
                clearTimeout: (h: unknown) => base.clearTimeout(h),
            }),
        });
        const connects = () => w.net.links.filter((l) => l.name === 'A').length;
        trapNext = true;
        w.host(() => w.link().handlers.close());
        expect(trapNext, 'the reconnect timer is the next one armed').toBe(false);
        let lost = 0;
        for (let i = 0; i < 3; i++) {
            await w.net.settle();
            try {
                w.clock.advance(1000);
            } catch {
                lost++;
            }
        }
        expect([lost, w.session.phase, connects()]).toEqual([1, 'offline', 1]);
        w.editor.local(cell('m_a', 0, 0));
        w.host(() => w.session.pump());
        await w.run(6, 1000);
        expect([w.session.phase, connects(), w.session.settled]).toEqual(['live', 2, true]);
        expect(await w.accounts(['m_a'])).toEqual([]);
        expect(w.threw).toEqual([]);
    });

    it('a clock that is late (the reconnect past due, its timer not yet fired): the host\'s call connects and lets the timer go; one connection', async () => {
        const w = await world(new ModelEditor(emptyBook()));
        const connects = () => w.net.links.filter((l) => l.name === 'A').length;
        w.host(() => w.link().handlers.close());
        expect([w.session.phase, connects()]).toEqual(['offline', 1]);
        w.clock.t += 5000;
        w.host(() => w.session.pump());
        expect(connects()).toBe(2);
        await w.run(6, 1000);
        expect([w.session.phase, connects()]).toEqual(['live', 2]);
        expect(w.threw).toEqual([]);
    });
});

describe('R19P-B3 / 07 REQ-C55, 10 LIM-105: a clock whose clearTimeout keeps throwing does not keep the session from stopping', () => {
    for (const kind of ['Error', 'RangeError'] as const)
    it(`B's p4-clear-throws${kind === 'Error' ? '' : ', the clock throwing a RangeError each time (the stop\'s own `shut()` and the one the end of its step does again let it out: close() throws once)'}: close() returns the edit; every later call (and a late frame or close from the transport) is quiet`, async () => {
        let broken = false;
        const w = await world(new ModelEditor(emptyBook()), {
            clock: (base) => ({
                now: () => base.now(),
                setTimeout: (f: () => void, ms: number) => base.setTimeout(f, ms),
                clearTimeout: (h: unknown) => {
                    if (broken) throw kind === 'Error' ? new Error('clock.clearTimeout broke') : overflow();
                    return base.clearTimeout(h);
                },
            }),
        });
        w.editor.local(cell('m_1', 0, 0));
        broken = true;
        const link = w.link();
        w.host(() => w.session.close());
        expect(w.session.phase).toBe('closed');
        for (let i = 0; i < 3; i++) {
            w.host(() => w.session.pump());
            w.host(() => w.session.tick());
            w.host(() => w.session.setPresence({ n: i }));
            w.host(() => w.session.close());
            w.host(() => w.session.start());
        }
        w.host(() => link.handlers.message('{"type":"pong","t":1}'));
        w.host(() => link.handlers.close());
        expect(w.threw).toEqual(kind === 'Error' ? [] : ['RangeError: Maximum call stack size exce']);
        expect(await w.accounts(['m_1'])).toEqual([]);
        expect(link.alive, 'the connection was let go of').toBe(false);
    });

    it("the stack runs out at the clock's clearTimeout in close()'s `shut()` (and so at the editor's unsubscribe after it): `shut()` is done again from the step's frame, and the registration is let go of (B's batch c8 on the first fix of B3: 6 of 1 500 worlds)", async () => {
        // the stack is out in the stop's own `shut()` (called from `repay`), not in the one the end of the step does again
        const deep = () => /\brepay\b/.test(new Error().stack ?? '');
        class Held extends ModelEditor {
            override onDirty(f: () => void): () => void {
                const off = super.onDirty(f);
                return () => {
                    if (deep()) throw overflow();
                    off();
                };
            }
        }
        const editor = new Held(emptyBook());
        const w = await world(editor, {
            clock: (base) => ({
                now: () => base.now(),
                setTimeout: (f: () => void, ms: number) => base.setTimeout(f, ms),
                clearTimeout: (h: unknown) => {
                    if (deep()) throw overflow();
                    return base.clearTimeout(h);
                },
            }),
        });
        w.editor.local(cell('m_1', 0, 0));
        const link = w.link();
        w.host(() => w.session.close());
        w.host(() => w.session.close());
        expect(w.session.phase).toBe('closed');
        expect((editor as unknown as { listeners: Set<unknown> }).listeners.size, "the editor's registration").toBe(0);
        expect(link.alive, 'the connection was let go of').toBe(false);
        expect(await w.accounts(['m_1'])).toEqual([]);
    });
});

describe('R19P-B5 / 10 LIM-183: a snapshot welcome\'s final flush that returns a thenable', () => {
    for (const where of ['the result', 'an element'] as const)
        it(`B's p13-thenable-flush: ${where === 'the result' ? 'it returns a thenable' : 'an element of what it returns is a thenable'}: its \`then\` is called once, after the load (no host code between the flush and the load), and the edit made in it is committed; the earlier edits are reported once`, async () => {
            let armed = false;
            let loads = 0;
            const called: number[] = [];
            let flushedAt = -1;
            class Th extends ModelEditor {
                override load(book: Parameters<ModelEditor['load']>[0]): void {
                    loads++;
                    super.load(book);
                }
                override flush(final?: boolean): Op[] {
                    const ops = super.flush(final);
                    if (!armed || !final) return ops;
                    armed = false;
                    flushedAt = loads;
                    const thenable = {
                        then: (res?: (v: unknown) => void) => {
                            called.push(loads);
                            this.local(cell('m_then', 3, 0));
                            res?.(ops);
                        },
                    };
                    return (where === 'the result' ? thenable : [...ops, thenable]) as unknown as Op[];
                }
            }
            const w = await world(new Th(emptyBook()));
            // m_1 in flight, m_2 in the session's buffer: the final flush hands over nothing of them
            w.editor.local(cell('m_1', 0, 0));
            w.host(() => w.session.pump());
            w.editor.local(cell('m_2', 1, 0));
            w.host(() => w.session.pump());
            armed = true;
            // a snapshot is coming
            w.host(() => w.link().handlers.message(PROTOCOL));
            await w.run(10, 4000);
            w.host(() => w.session.close());
            // called once, after the snapshot's load
            expect(called).toEqual([flushedAt + 1]);
            expect(w.errors).toContain('CAPTURE_FAILED');
            expect(await w.accounts(['m_1', 'm_2', 'm_then'])).toEqual([]);
        });

    // 05 REQ-P60 (round 29, the family of R29P-B3, 07 REQ-C109): what a copy refuses goes into `refused` at once, and a copy
    // that threw leaves it there (it was taken back with the flush, from a `finally` that a throw could cut short: the
    // value was given no rule at all); the rule runs once for each value in the life of the session (`ruled`), so the
    // copy that runs whole refuses it again and the rule is not given again
    it("a flush copied again (R19P-B1: the stack ran out in its copy) refuses its thenable again: the rule is given it once, at the end of the step whose copy refused it first (round 29)", async () => {
        let called = 0;
        class E extends ModelEditor {
            armed = false;
            override flush(final?: boolean): Op[] {
                const ops = super.flush(final);
                if (!this.armed || ops.length === 0) return ops;
                this.armed = false;
                const op = ops[0]!;
                let left = 1;
                const trapped = Object.defineProperty({ ...op }, 'toJSON', {
                    value: () => {
                        if (left-- > 0) throw overflow();
                        return op;
                    },
                });
                return [{ then: () => void called++ }, trapped, ...ops.slice(1)] as unknown as Op[];
            }
        }
        const w = await world(new E(emptyBook()));
        w.editor.local(cell('m_a', 0, 0));
        w.editor.armed = true;
        w.host(() => w.session.pump());
        expect(w.threw).toEqual(['RangeError: Maximum call stack size exce']);
        expect(called, 'what the copy that threw refused stays refused (round 29)').toBe(1);
        w.host(() => w.session.pump());
        await w.run(4);
        expect(called, 'refused again by the copy that ran whole: the rule is not given again').toBe(1);
        expect(w.errors).toEqual(['CAPTURE_FAILED']);
        expect(await w.accounts(['m_a'])).toEqual([]);
    });

    it("close()'s final flush returns a thenable among its elements: the rule is given it at the end of close()'s step, on the closed session", async () => {
        const called: string[] = [];
        let phase = () => '';
        class E extends ModelEditor {
            armed = false;
            override flush(final?: boolean): Op[] {
                const ops = super.flush(final);
                if (!final || !this.armed) return ops;
                return [...ops, { then: () => void called.push(phase()) }] as unknown as Op[];
            }
        }
        const w = await world(new E(emptyBook()));
        phase = () => w.session.phase;
        w.editor.local(cell('m_a', 0, 0));
        w.editor.armed = true;
        w.host(() => w.session.close());
        expect(called).toEqual(['closed']);
        expect(w.errors).toEqual(['CAPTURE_FAILED']);
        expect(await w.accounts(['m_a'])).toEqual([]);
    });
});

describe("R19P-B6 / 07 REQ-C85: B's killers of G08, G09 (p6-untold-uncertain) and G19 (p8-shut-twice)", () => {
    it('p6: a snapshot welcome takes m_x, m_d as uncertain and m_e as discarded, and its `resync` cannot be emitted; the next welcome reports them first (m_e before the newer m_f), each once', async () => {
        const w = await world(new ModelEditor(emptyBook()));
        w.editor.local(cell('m_x', 0, 0));
        w.editor.local(cell('m_d', 1, 0));
        // in flight and sent: the frame never reaches the server
        w.host(() => w.session.pump());
        const l1 = w.link();
        l1.up.length = 0;
        w.editor.local(cell('m_e', 2, 0));
        w.host(() => l1.handlers.message(PROTOCOL));
        w.clock.advance(0);
        await w.net.drain();
        let l2 = l1;
        for (let i = 0; i < 8; i++) {
            l2 = w.link();
            if (l2 !== l1 && l2.down.some((e) => e.kind === 'frame' && e.raw.includes('"type":"welcome"'))) break;
            const open = l2.down.findIndex((e) => e.kind === 'open');
            if (open >= 0) {
                l2.down.splice(open, 1);
                l2.handlers.open();
            }
            await w.net.stepUp(l2);
            w.clock.advance(300);
            await w.net.drain();
        }
        const idx = l2.down.findIndex((e) => e.kind === 'frame' && e.raw.includes('"type":"welcome"'));
        expect(idx).toBeGreaterThanOrEqual(0);
        const ev = l2.down.splice(idx, 1)[0] as { raw: string };
        // the id the server derived is not the one A knew: what is in flight cannot be matched (uncertain)
        const forged = JSON.parse(ev.raw) as { client: string };
        forged.client = `someone-else-${forged.client}`;
        const emit = w.s.emit as (...a: unknown[]) => unknown;
        let thrown = 0;
        w.s.emit = function (this: unknown, event: unknown, ...a: unknown[]) {
            if (event === 'resync' && !thrown++) throw overflow();
            return emit.call(this, event, ...a);
        };
        w.host(() => l2.handlers.message(JSON.stringify(forged)));
        expect(thrown).toBe(1);
        expect(w.s.untold && { d: marksOf(w.s.untold.discarded), u: marksOf(w.s.untold.uncertain) }).toEqual({ d: ['m_e'], u: ['m_x', 'm_d'] });
        w.editor.local(cell('m_f', 3, 0));
        await w.run(30, 4000);
        w.host(() => w.session.close());
        const order = w.heard.flatMap((l) => marksOf(l.discarded));
        expect(order.indexOf('m_e')).toBeLessThan(order.indexOf('m_f') < 0 ? Infinity : order.indexOf('m_f'));
        expect(w.heard.flatMap((l) => marksOf(l.uncertain)).sort()).toEqual(['m_d', 'm_x']);
        expect(await w.accounts(['m_x', 'm_d', 'm_e', 'm_f'])).toEqual([]);
    });

    it('p8: a `shut()` that threw after letting go of the registrations is done again: the editor\'s unsubscribe is called once', async () => {
        class Counting extends ModelEditor {
            unsubs = 0;
            override onDirty(f: () => void): () => void {
                const off = super.onDirty(f);
                return () => {
                    this.unsubs++;
                    off();
                };
            }
        }
        const w = await world(new Counting(emptyBook()));
        let v = false;
        let thrown = 0;
        Object.defineProperty(w.session, 'shutDone', {
            get: () => v,
            set: (x: boolean) => {
                if (x && !thrown++) throw overflow();
                v = x;
            },
            configurable: true,
        });
        w.editor.local(cell('m_1', 0, 0));
        w.host(() => w.session.close());
        w.host(() => w.session.pump());
        w.host(() => w.session.tick());
        await w.run(2);
        w.host(() => w.session.close());
        expect([w.editor.unsubs, v]).toEqual([1, true]);
        expect(await w.accounts(['m_1'])).toEqual([]);
    });
});
