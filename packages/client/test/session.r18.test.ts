/**
 * Round 18 of the protocol review (record docs/reviews/2026-12-12-r18-triage-protocol.md): reviewer B's R18P-B1, B2, B5
 * and B8, the session's stops when the host's stack runs out in them. The overflow is injected, as in B's `k18-calls.mjs`
 * and `p25-shut-inner.mjs`: an instance patch makes one call of the session's own method (or of the clock's) throw a
 * RangeError once, before the method runs, which is what an overflow at that call is; the host then goes on from a shallow
 * stack. Two edits: `m_x` in flight, `m_y` still in the editor. 08 INV-10 as B checks it: each is committed, or reported
 * once (`uncertain` may also be committed, `discarded` may not).
 *
 * - R18P-B1 (07 REQ-C85, 10 LIM-182 (1)): a fatal error cleared what it owed before it emitted `stopped`, and a snapshot
 *   welcome what it had taken before it emitted `resync`: an `emit` the host's stack could not make (or the first
 *   listener's call) left the edits nowhere, and close() returned nothing. Now the account is the host's from the moment
 *   the session calls the first listener; until then it is owed (to the next close(), or to the next snapshot welcome).
 * - R18P-B2 (07 REQ-C65): a `shut()` that threw at its call in a fatal error left the session `resyncing` and `stopping`,
 *   and close() could not close it. R18P-B8: one that threw inside (its clock's `clearTimeout`s, `dropWire`) left it
 *   `closed` with a connection, a room member and an editor registration. A stop that threw is now finished at the end of
 *   its step (`drain`); `stopped` is emitted only after a whole `shut()`.
 * - R18P-B5 (B's mutants N18, N22, N24): the next close() asks for the final flush again after a close() whose final
 *   flush threw at its call; a fatal error owes what it took before its `error` event; a fatal error whose tell of what it
 *   could not take threw is closed by the end of the step.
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
const FATAL = '{"type":"error","code":"AUTH","msg":"scripted","fatal":true}';
const PROTOCOL = '{"type":"error","code":"PROTOCOL","msg":"scripted","fatal":false}';

type Inside = Record<string, unknown> & { phase: string; stopping: boolean; owed: unknown };

/** B's h.ts world: one hub, a session `A` on the simulated network, nothing pumped by itself; its accounts as they came */
async function world() {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const editor = new ModelEditor(emptyBook());
    const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
    const heard: Lost[] = [];
    const events: string[] = [];
    session.on('resync', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    session.on('stopped', (i) => void heard.push({ discarded: i.discarded, uncertain: i.uncertain }));
    for (const ev of ['phase', 'ready', 'resync', 'error', 'stopped'] as const) session.on(ev, ((i: unknown) => void events.push(`${ev}${ev === 'phase' ? `:${String(i)}` : ''}`)) as never);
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
    editor.local(cell('m_x', 0, 0));
    session.pump();
    editor.local(cell('m_y', 1, 0));
    // kept: the hub unloads the room once the last session has gone
    const room = (await hub.peek('doc'))!;
    const link = () => net.links.filter((l) => l.name === 'A').at(-1)!;
    const s = session as unknown as Inside;
    /** the n-th call of the session's own method `name` (from now on) throws, once, before it runs */
    const failAt = (name: string, n = 1, when: (...a: unknown[]) => boolean = () => true) => {
        const orig = s[name] as (...a: unknown[]) => unknown;
        let seen = 0;
        s[name] = function (this: unknown, ...a: unknown[]) {
            if (when(...a) && ++seen === n) throw overflow();
            return orig.apply(this, a);
        };
        return () => seen;
    };
    /** what the host's calls return, and whether they threw */
    const returned: Lost[] = [];
    const threw: string[] = [];
    const host = (f: () => void) => {
        try {
            f();
        } catch (e) {
            threw.push(String(e).slice(0, 40));
        }
    };
    const close = () => host(() => returned.push(session.close()));
    /** 08 INV-10 for m_x and m_y, as B's probes check it */
    const problems = () => {
        const out: string[] = [];
        const all = [...heard, ...returned];
        const hist = (m: string) => room.entries().flatMap((e) => marksOf(e.ops)).filter((x) => x === m).length;
        for (const m of ['m_x', 'm_y']) {
            const disc = all.flatMap((l) => marksOf(l.discarded)).filter((x) => x === m).length;
            const unc = all.flatMap((l) => marksOf(l.uncertain)).filter((x) => x === m).length;
            const h = hist(m);
            if (h > 1 || disc + unc > 1 || h + disc + unc === 0 || (h === 1 && disc > 0)) out.push(`${m}: history ${h}, discarded ${disc}, uncertain ${unc}`);
        }
        return out;
    };
    return { clock, hub, net, session, s, editor, heard, events, run, room, link, failAt, returned, threw, host, close, problems };
}

/** nothing of the closed session is left running: no connection, no registration on the editor, no event after `closed` */
function leftOver(w: Awaited<ReturnType<typeof world>>): string[] {
    const out: string[] = [];
    if (w.session.phase !== 'closed') out.push(`phase ${w.session.phase}`);
    const live = w.net.links.filter((l) => l.name === 'A' && l.alive).length;
    if (live > 0) out.push(`${live} connection(s) alive`);
    const regs = (w.editor as unknown as { listeners: Set<unknown> }).listeners.size;
    if (regs > 0) out.push(`${regs} registration(s) on the editor`);
    const after = w.events.slice(w.events.indexOf('phase:closed') + 1);
    if (after.length > 0) out.push(`events after closed: ${after.join(',')}`);
    return out;
}

describe('R18P-B1 / 07 REQ-C85, 10 LIM-182 (1): the account of a stop or a snapshot welcome is owed until a listener is called', () => {
    it("B's k18-calls emitStopped: the stack runs out at the call of `emit('stopped')`; the next close() returns the edits", async () => {
        const w = await world();
        w.failAt('emit', 1, (ev) => ev === 'stopped');
        w.host(() => w.link().handlers.message(FATAL));
        expect(w.session.phase).toBe('closed');
        expect(w.heard).toEqual([]);
        await w.run(6, 4000);
        for (let i = 0; i < 3; i++) w.close();
        expect(w.problems()).toEqual([]);
        expect(w.returned.flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).sort()).toEqual(['m_x', 'm_y']);
        expect(leftOver(w)).toEqual([]);
    });

    it("B's k18-calls emitResync: the stack runs out at the call of `emit('resync')`; the next snapshot welcome reports the edits", async () => {
        const w = await world();
        w.failAt('emit', 1, (ev) => ev === 'resync');
        // a non-fatal error: the session reconnects and asks for a snapshot; the first `resync` is cut short, the guard of
        // the frame asks for another one, whose `resync` reports what the first one took
        w.host(() => w.link().handlers.message(PROTOCOL));
        await w.run(6, 4000);
        expect(w.session.phase).toBe('live');
        const resyncs = w.heard.filter((l) => l.discarded.length + l.uncertain.length > 0);
        expect(resyncs.flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).sort()).toEqual(['m_x', 'm_y']);
        for (let i = 0; i < 3; i++) w.close();
        expect(w.problems()).toEqual([]);
    });

    it('every `resync` cut short: each welcome reports nothing, what they took is kept (the older first) and close() returns it, once', async () => {
        const w = await world();
        const emit = w.s.emit as (...a: unknown[]) => unknown;
        let cut = 0;
        w.s.emit = function (this: unknown, ...a: unknown[]) {
            if (a[0] === 'resync') {
                cut++;
                throw overflow();
            }
            return emit.apply(this, a);
        };
        w.host(() => w.link().handlers.message(PROTOCOL));
        // each snapshot welcome's `resync` throws at its call; the guard of the frame asks for another welcome
        await w.run(12, 4000);
        expect(cut).toBeGreaterThanOrEqual(2);
        expect(w.heard).toEqual([]);
        w.close();
        expect(w.problems()).toEqual([]);
        expect(w.returned.flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).sort()).toEqual(['m_x', 'm_y']);
    });

    it('a listener that was called has the account, also when it throws (a RangeError of its own): close() returns nothing', async () => {
        for (const event of ['stopped', 'resync'] as const) {
            const w = await world();
            let got: Lost | null = null;
            let inside: Lost | null = null;
            w.session.on(event, (i: Lost) => {
                got ??= { discarded: i.discarded, uncertain: i.uncertain };
                // a close() inside the listener is told of nothing (R6P-B3; REQ-C51)
                inside ??= w.session.close();
                throw overflow();
            });
            w.host(() => w.link().handlers.message(event === 'stopped' ? FATAL : PROTOCOL));
            await w.run(6, 4000);
            expect(got, event).not.toBeNull();
            expect(inside, event).toEqual({ discarded: [], uncertain: [] });
            for (let i = 0; i < 3; i++) w.close();
            expect(w.returned.every((l) => l.discarded.length + l.uncertain.length === 0), event).toBe(true);
            expect(w.problems(), event).toEqual([]);
        }
    });
});

describe('R18P-B1: with no listener the account is given at once, as before (a later close() returns nothing)', () => {
    it('a fatal error, and a snapshot welcome, with nobody listening', async () => {
        for (const frame of [FATAL, PROTOCOL]) {
            const clock = new FakeClock();
            const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
            const net = new Net(hub);
            const editor = new ModelEditor(emptyBook());
            const session = new Session({ unit: 'doc', editor, connect: net.connector('A'), clock, random: () => 0.5, schedule: () => {}, newKey: () => 'A.key', firstSeq: () => 0 } as never);
            const run = async (rounds: number) => {
                for (let i = 0; i < rounds; i++) {
                    await net.settle();
                    clock.advance(4000);
                }
            };
            session.start();
            await run(2);
            editor.local(cell('m_x', 0, 0));
            session.pump();
            editor.local(cell('m_y', 1, 0));
            net.links.filter((l) => l.name === 'A').at(-1)!.handlers.message(frame);
            await run(6);
            expect(session.close(), frame).toEqual({ discarded: [], uncertain: [] });
        }
    });
});

describe('R18P-B2, B8: a closed session whose `shut()` finished is not shut again', () => {
    it('a later close() calls nothing of the clock', async () => {
        const w = await world();
        w.close();
        expect(w.session.phase).toBe('closed');
        const calls: string[] = [];
        for (const name of ['now', 'setTimeout', 'clearTimeout'] as const) {
            const orig = (w.clock[name] as (...a: unknown[]) => unknown).bind(w.clock);
            (w.clock as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => (calls.push(name), orig(...a));
        }
        for (let i = 0; i < 2; i++) w.close();
        expect(calls).toEqual([]);
        expect(w.problems()).toEqual([]);
    });
});

describe('R18P-B2 / 07 REQ-C65: a stop whose `shut()` threw at its call is finished at the end of its step', () => {
    it("B's k18-calls shut (a fatal error): closed right after the frame, never `resyncing`; no `stopped`, the next close() returns the edits", async () => {
        const w = await world();
        w.failAt('shut');
        w.host(() => w.link().handlers.message(FATAL));
        expect(w.threw).toEqual([]);
        expect(w.session.phase).toBe('closed');
        expect(w.events.slice(w.events.indexOf('error'))).toEqual(['error', 'phase:closed']);
        await w.run(6, 4000);
        for (let i = 0; i < 3; i++) w.close();
        expect(w.problems()).toEqual([]);
        expect(w.returned.flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).sort()).toEqual(['m_x', 'm_y']);
        expect(leftOver(w)).toEqual([]);
    });

    it('the same at the call of `shut()` in close(): close() throws, the session is closed, the next close() returns the edits', async () => {
        const w = await world();
        w.failAt('shut');
        w.close();
        expect(w.threw).toEqual(['RangeError: Maximum call stack size exce']);
        expect(w.session.phase).toBe('closed');
        for (let i = 0; i < 3; i++) w.close();
        await w.run(3, 1000);
        expect(w.problems()).toEqual([]);
        expect(leftOver(w)).toEqual([]);
    });
});

describe("R18P-B8 / 07 REQ-C55, REQ-C65: a `shut()` that threw inside is done again, whole (B's p25-shut-inner)", () => {
    for (const how of ['close', 'fatal'] as const)
        for (const place of ['clearTimeout1', 'clearTimeout2', 'clearTimeout3', 'dropWire'] as const)
            it(`${place}, ${how === 'close' ? 'in close()' : 'in a fatal error'}: nothing is left running, each edit once`, async () => {
                const w = await world();
                let fired = 0;
                if (place === 'dropWire') w.failAt('dropWire');
                else {
                    const n = Number(place.slice(-1));
                    const orig = w.clock.clearTimeout.bind(w.clock);
                    let c = 0;
                    w.clock.clearTimeout = (h: never) => {
                        if (++c === n && fired++ === 0) throw overflow();
                        return orig(h);
                    };
                }
                if (how === 'close') w.close();
                else w.host(() => w.link().handlers.message(FATAL));
                for (let i = 0; i < 3; i++) w.close();
                await w.run(3, 1000);
                if (place !== 'dropWire') expect(fired).toBe(1);
                expect(leftOver(w)).toEqual([]);
                expect(w.problems()).toEqual([]);
            });
});

describe("R18P-B5 / 07 REQ-C85: B's k18-calls finalFlush, emitError, tellUntaken (mutants N18, N22, N24)", () => {
    it('finalFlush (N18): close() throws at the call of the final flush; the next close() asks for it again', async () => {
        const w = await world();
        w.failAt('finalFlush');
        w.close();
        expect(w.threw.length).toBe(1);
        expect(w.session.phase).toBe('closed');
        for (let i = 0; i < 3; i++) w.close();
        expect(w.problems()).toEqual([]);
        expect(w.returned.flatMap((l) => marksOf(l.discarded))).toEqual(['m_y']);
        expect(leftOver(w)).toEqual([]);
    });

    it("finalFlush in a fatal error (round 17's retired C174): closed by the end of the step, never `resyncing`; the next close() asks for the final flush again", async () => {
        const w = await world();
        w.failAt('finalFlush');
        w.host(() => w.link().handlers.message(FATAL));
        expect(w.session.phase).toBe('closed');
        expect(w.events).not.toContain('phase:resyncing');
        expect(w.s.owed).toBe('ask');
        for (let i = 0; i < 3; i++) w.close();
        await w.run(3, 1000);
        expect(w.problems()).toEqual([]);
        expect(w.returned.flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).sort()).toEqual(['m_x', 'm_y']);
        expect(leftOver(w)).toEqual([]);
    });

    it("emitError (N22): a fatal error's `error` event throws at its call; what it took is owed, the next close() returns it", async () => {
        const w = await world();
        w.failAt('emit', 1, (ev) => ev === 'error');
        w.host(() => w.link().handlers.message(FATAL));
        expect(w.session.phase).toBe('closed');
        for (let i = 0; i < 3; i++) w.close();
        expect(w.problems()).toEqual([]);
        expect(w.returned.flatMap((l) => [...marksOf(l.discarded), ...marksOf(l.uncertain)]).sort()).toEqual(['m_x', 'm_y']);
    });

    it('tellUntaken (N24): the tell before `closed` throws at its call; the session is closed right after, the next close() returns the edits', async () => {
        const w = await world();
        w.failAt('tellUntaken');
        w.host(() => w.link().handlers.message(FATAL));
        expect(w.session.phase).toBe('closed');
        expect(w.s.owed).not.toBeNull();
        for (let i = 0; i < 3; i++) w.close();
        await w.run(3, 1000);
        expect(w.problems()).toEqual([]);
        expect(leftOver(w)).toEqual([]);
    });
});
