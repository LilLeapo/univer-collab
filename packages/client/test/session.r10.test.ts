/**
 * Round 10 of the protocol review, the session (record docs/reviews/2026-12-09-r10-triage-protocol.md):
 *
 * - R10P-B1 (07 REQ-C63, REQ-C64): a token function or a `connect` that throws (or gives what is no Wire) fails the
 *   attempt; an `error` event (TOKEN_FAILED, CONNECT_FAILED, not fatal) says so each time and the next attempt follows
 *   the back-off; once the callback heals the session goes live. The exception escaped into the transport's `open`
 *   handler (a ping went out as the first frame) or out of the reconnect timer (nothing tried again). On the first
 *   attempt `start()` throws, as REQ-C30 (2) has it, and leaves nothing behind.
 * - R10P-B2, R10P-B6 (07 REQ-C65, 08 INV-10): a sticky failing editor (04 REQ-AD59) that stops the session from inside its
 *   failing flush reports each edit once (it was twice); reviewer B's S07 (a stop in a flush nested in a flush: one
 *   `stopped` event).
 * - R10P-B3 (07 REQ-C66, 10 LIM-104), the review's QB: the default key and the back-off whatever the random sources and
 *   the `random`, `newKey` and `firstSeq` options give (NaN, negative, Infinity, a symbol: about 770 connection attempts
 *   a second against 4 to 5).
 * - 07 REQ-C67: a `schedule` that throws or never calls back still has the edit served.
 * - R10P-B7: reviewer B's killers of S13, S24b, S25, S44, T02 in our words; 10 LIM-105 (the clock is trusted): what a
 *   clock that throws does.
 */
import type { Op } from '@univer-collab/ot';
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../../server/src/index';
import type { Connect, Lost } from '../src/index';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const cell = (tag: string, r = 0, c = 0): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v: tag, t: 1 } } } } }) as Op;
const marksOf = (ops: readonly Op[]): string[] => [...JSON.stringify(ops).matchAll(/"(m_[A-Za-z0-9_]+)"/g)].map((m) => m[1]!);

class Recording implements Storage {
    readonly appended: Entry[] = [];
    readonly inner = new MemoryStorage();
    load(u: string) { return this.inner.load(u); }
    create(u: string, s: StoredSnapshot) { return this.inner.create(u, s); }
    async append(u: string, e: Entry) { await this.inner.append(u, e); this.appended.push(JSON.parse(JSON.stringify(e)) as Entry); }
    saveSnapshot(u: string, s: StoredSnapshot) { return this.inner.saveSnapshot(u, s); }
}

/** an editor that runs queued hooks inside its flushes (before or after it takes its operations), and counts digests */
class HookEditor extends ModelEditor {
    hooks: { when: 'pre' | 'post'; only?: 'final' | 'plain'; run: () => void }[] = [];
    digestsAfterClose = 0;
    session: Session | null = null;
    override flush(final?: boolean): Op[] {
        const h = this.hooks[0];
        const fires = h && (!h.only || (h.only === 'final') === !!final);
        if (fires) this.hooks.shift();
        if (fires && h.when === 'pre') h.run();
        const out = super.flush(final);
        if (fires && h.when === 'post') h.run();
        return out;
    }
    override digest(): string {
        if (this.session?.phase === 'closed') this.digestsAfterClose++;
        return super.digest();
    }
}

interface Member {
    session: Session;
    editor: HookEditor;
    tasks: (() => void)[];
    reports: { where: string; lost: Lost }[];
    errors: string[];
    escaped: unknown[];
}

function world() {
    const clock = new FakeClock();
    const storage = new Recording();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => genBook(seeded(1)), now: () => clock.t });
    const net = new Net(hub);
    const mk = (name: string, o: { editor?: HookEditor; connect?: (real: Connect) => Connect; random?: () => unknown; token?: () => unknown; start?: boolean; clock?: FakeClock } = {}): Member => {
        const editor = o.editor ?? new HookEditor(emptyBook());
        const tasks: (() => void)[] = [];
        const escaped: unknown[] = [];
        let ids = 0;
        const real = net.connector(name);
        // what the session throws into the transport's handlers is caught here and noted
        const guarded: Connect = (h) =>
            real({
                open: () => {
                    try {
                        h.open();
                    } catch (e) {
                        escaped.push(e);
                    }
                },
                message: (raw) => {
                    try {
                        h.message(raw);
                    } catch (e) {
                        escaped.push(e);
                    }
                },
                close: () => {
                    try {
                        h.close();
                    } catch (e) {
                        escaped.push(e);
                    }
                },
            });
        const session = new Session({
            unit: 'doc', editor, connect: o.connect ? o.connect(guarded) : guarded, clock: o.clock ?? clock, random: (o.random ?? (() => 0.5)) as () => number, schedule: (fn) => tasks.push(fn),
            newKey: () => `${name}.${ids++}`, firstSeq: () => 0, ...(o.token ? { token: o.token as () => string } : {}),
        });
        editor.session = session;
        const reports: { where: string; lost: Lost }[] = [];
        const errors: string[] = [];
        session.on('resync', (i) => reports.push({ where: `resync ${i.reason}: ${i.detail}`, lost: { discarded: i.discarded, uncertain: i.uncertain } }));
        session.on('stopped', (i) => reports.push({ where: `stopped ${i.code}`, lost: { discarded: i.discarded, uncertain: i.uncertain } }));
        session.on('error', (e) => errors.push(`${e.code}${e.fatal ? ' fatal' : ''}`));
        if (o.start !== false) session.start();
        return { session, editor, tasks, reports, errors, escaped };
    };
    const run = async (n = 3) => {
        for (let i = 0; i < n; i++) await net.settle();
    };
    /** how often each mark is in the history, and reported as discarded or uncertain */
    const account = (reports: { lost: Lost }[]) => {
        const m = new Map<string, { hist: number; disc: number; unc: number }>();
        const get = (k: string) => m.get(k) ?? (m.set(k, { hist: 0, disc: 0, unc: 0 }), m.get(k)!);
        for (const k of storage.appended.flatMap((e) => marksOf(e.ops))) get(k).hist++;
        for (const r of reports) {
            for (const k of marksOf(r.lost.discarded)) get(k).disc++;
            for (const k of marksOf(r.lost.uncertain)) get(k).unc++;
        }
        return m;
    };
    /** run the clock on in steps of a second, settling the network after each */
    const advance = async (ms: number) => {
        for (let t = 0; t < ms; t += 1000) {
            clock.advance(1000);
            await net.settle();
        }
    };
    return { clock, storage, hub, net, mk, run, account, advance };
}

const drain = (m: Member) => {
    while (m.tasks.length) m.tasks.shift()!();
};

describe('R10P-B1 / REQ-C63: a token function that throws fails the attempt, not the session', () => {
    it('throws once (undefined), then heals: one TOKEN_FAILED, nothing escapes into the transport, live after the back-off, no frame before the hello', async () => {
        const w = world();
        let fails = 1;
        const a = w.mk('a', {
            token: () => {
                if (fails-- > 0) throw undefined; // eslint-disable-line no-throw-literal
                return 'ok';
            },
        });
        const first: string[] = [];
        w.net.onUp = (l, raw) => {
            if (l.name === 'a' && first.length < 3) first.push(raw.slice(0, 16));
        };
        await w.run();
        expect(a.errors).toEqual(['TOKEN_FAILED']);
        expect(a.escaped).toEqual([]);
        await w.advance(5000);
        expect(a.session.phase).toBe('live');
        expect(first[0], 'the hello is the first frame of a connection').toBe('{"type":"hello",');
    });

    it('always throws: an event per attempt, the attempts paced by the back-off, never stopped', async () => {
        const w = world();
        const a = w.mk('a', {
            token: () => {
                throw new Error('vault down');
            },
        });
        await w.run();
        await w.advance(5 * 60_000);
        expect(a.escaped).toEqual([]);
        expect(a.session.phase).not.toBe('closed');
        expect(a.errors.every((e) => e === 'TOKEN_FAILED')).toBe(true);
        // REQ-C61: the back-off doubles from 1 s up to 30 s, the jitter at 0.5 takes three quarters of it
        expect(a.errors.length).toBeGreaterThanOrEqual(10);
        expect(a.errors.length).toBeLessThanOrEqual(25);
    });
});

describe('R10P-B1 / REQ-C64: a connect that throws or gives no Wire', () => {
    it('on the first attempt start() throws, and the session is left as before it: start() again works', async () => {
        const w = world();
        let broken = true;
        const a = w.mk('a', {
            start: false,
            connect: (real) => (h) => {
                if (broken) throw new TypeError('no WebSocket here');
                return real(h);
            },
        });
        expect(() => a.session.start()).toThrow('no WebSocket here');
        expect(a.session.phase).not.toBe('closed');
        broken = false;
        a.session.start();
        await w.run();
        expect(a.session.phase).toBe('live');
    });

    for (const [name, bad] of [
        ['throws undefined', () => { throw undefined; }], // eslint-disable-line no-throw-literal
        ['returns null', () => null],
        ['returns an object whose send is no function', () => ({ send: 1, close: () => {} })],
        ['returns a promise that rejects', () => Promise.reject(new Error('later'))],
    ] as const) {
        it(`on a later attempt it ${name}: CONNECT_FAILED (not fatal), the next attempt after the back-off, live once it heals`, async () => {
            const w = world();
            let breaks = 0;
            const unhandled: unknown[] = [];
            const on = (e: unknown) => void unhandled.push(e);
            process.on('unhandledRejection', on);
            try {
                const a = w.mk('a', {
                    connect: (real) => (h) => {
                        if (breaks > 0) {
                            breaks--;
                            return (bad as () => never)();
                        }
                        return real(h);
                    },
                });
                await w.run();
                expect(a.session.phase).toBe('live');
                breaks = 2;
                w.net.live('a')[0]!.handlers.close();
                await w.advance(10_000);
                expect(a.errors).toEqual(['CONNECT_FAILED', 'CONNECT_FAILED']);
                expect(a.escaped).toEqual([]);
                await w.advance(30_000);
                expect(a.session.phase).toBe('live');
                for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
            } finally {
                process.off('unhandledRejection', on);
            }
            expect(unhandled).toEqual([]);
        });
    }
});

/** 04 REQ-AD59: after a failure every flush throws the same exception with the same `captured`, until a load */
class Sticky extends HookEditor {
    failure: (Error & { captured: Op[] }) | null = null;
    failNext = false;
    /** runs inside the failing flush, before it throws */
    inFailing: (() => void) | null = null;
    override flush(final?: boolean): Op[] {
        if (this.failure) throw this.failure;
        const out = ModelEditor.prototype.flush.call(this, final);
        if (this.failNext) {
            this.failNext = false;
            this.failure = Object.assign(new Error('capture failed'), { captured: out });
            const h = this.inFailing;
            this.inFailing = null;
            h?.();
            throw this.failure;
        }
        return out;
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        this.failure = null;
        super.load(b);
    }
}

describe('R10P-B6 / REQ-C65 / INV-10: a sticky failing editor that stops the session inside its failing flush', () => {
    for (const stop of ['close', 'fatal frame'] as const) {
        it(`${stop} inside the failing flush of a pump: every edit reported once (it was twice)`, async () => {
            const w = world();
            const ed = new Sticky(emptyBook());
            const a = w.mk('a', { editor: ed });
            w.mk('b');
            await w.run();
            ed.local(cell('m_f', 0, 0));
            drain(a);
            ed.local(cell('m_b', 1, 1));
            drain(a);
            ed.local(cell('m_p', 2, 2));
            a.tasks.length = 0;
            ed.failNext = true;
            ed.inFailing = () => {
                if (stop === 'close') a.reports.push({ where: 'close()', lost: a.session.close() });
                else w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'x', fatal: true }));
            };
            a.session.pump();
            await w.run(6);
            expect(a.session.phase).toBe('closed');
            const acc = w.account(a.reports);
            for (const m of ['m_f', 'm_b', 'm_p']) {
                const x = acc.get(m) ?? { hist: 0, disc: 0, unc: 0 };
                expect(x.hist + x.disc + x.unc, `${m}: committed or reported`).toBeGreaterThanOrEqual(1);
                expect(x.disc + x.unc, `${m}: reported once`).toBe(x.hist > 0 ? 0 : 1);
            }
        });
    }

    for (const [stop, when] of [['close', 'pre'], ['close', 'post'], ['fatal', 'pre'], ['fatal', 'post']] as const) {
        // round 11 (07 REQ-C68): the pump() from inside the flush is no longer nested in it: it runs after the step, and its
        // own flush is where the stop comes. A close() there that took everything itself has no stopped event (REQ-C58);
        // a fatal frame there waits for the end of the step and stops the session then, with its own stopped event
        it(`S07: ${stop} in the flush of a pump() asked for from inside a flush (hook ${when}): at most one stopped event; every edit once`, async () => {
            const w = world();
            const ed = new HookEditor(emptyBook());
            const a = w.mk('a', { editor: ed });
            w.mk('b');
            await w.run();
            const s = a.session;
            const stopped: string[] = [];
            s.on('stopped', (i) => stopped.push(i.code));
            ed.local(cell('m_o', 2, 2));
            a.tasks.length = 0;
            const doStop = () => {
                if (stop === 'close') a.reports.push({ where: 'close()', lost: s.close() });
                else w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'x', fatal: true }));
            };
            ed.hooks = [
                {
                    when: 'post',
                    run: () => {
                        expect(ed.local(cell('m_n', 1, 0))).toBe(null);
                        s.pump(); // the nested flush
                    },
                },
                { when, run: doStop },
            ];
            s.pump();
            await w.run();
            expect(s.phase).toBe('closed');
            const acc = w.account(a.reports);
            expect(acc.get('m_o')!.disc + acc.get('m_o')!.unc).toBe(1);
            expect(acc.get('m_n')!.disc + acc.get('m_n')!.unc).toBe(1);
            expect(stopped.length, 'one stopped event for one stop, but none for a close() that took everything itself').toBe(stop === 'close' && when === 'pre' ? 0 : 1);
        });
    }
});

describe('R10P-B3, QB / REQ-C66, REQ-C61: whatever `random`, `newKey` and `firstSeq` give', () => {
    for (const [name, value] of [
        ['NaN', Number.NaN],
        ['-1', -1],
        ['Infinity', Infinity],
        ['a symbol', Symbol('r')],
        ['a throw', 'throw'],
    ] as const) {
        it(`random gives ${name}: the back-off keeps its floors (it made about 770 attempts a second)`, async () => {
            const w = world();
            let attempts = 0;
            // the delays the session asks of its clock (a fake clock never fires a NaN timer; a real one fires it at once)
            const delays: number[] = [];
            const clock = Object.assign(Object.create(w.clock) as FakeClock, {
                setTimeout: (fn: () => void, ms: number) => {
                    delays.push(ms);
                    return w.clock.setTimeout(fn, ms);
                },
            });
            const a = w.mk('a', {
                clock,
                random: () => {
                    if (value === 'throw') throw new Error('no randomness');
                    return value;
                },
                connect: (real) => (h) => {
                    attempts++;
                    return real(h);
                },
            });
            await w.run();
            expect(a.session.phase).toBe('live');
            // the server refuses every connection from now on (a hub shutting down): the session reconnects by its back-off
            await w.hub.close();
            const before = attempts;
            await w.advance(60_000);
            expect(a.escaped).toEqual([]);
            expect(attempts - before, 'attempts in a minute').toBeLessThanOrEqual(12);
            expect(delays.filter((ms) => !(Number.isFinite(ms) && ms >= 0)), 'every delay is a time').toEqual([]);
        });
    }

    it('newKey and firstSeq that give what is no key or no start: a RangeError from the constructor, saying which', () => {
        const base = { unit: 'doc', editor: new ModelEditor(emptyBook()), connect: (() => ({ send() {}, close() {} })) as Connect, clock: new FakeClock() };
        expect(() => new Session({ ...base, newKey: () => '' })).toThrow(RangeError);
        expect(() => new Session({ ...base, newKey: (() => 42) as never })).toThrow(/newKey/);
        expect(() => new Session({ ...base, firstSeq: () => 2 ** 53 })).toThrow(/firstSeq/);
        expect(() => new Session({ ...base, firstSeq: () => Number.NaN })).toThrow(RangeError);
        expect(() => new Session({ ...base, newKey: () => { throw new Error('no key'); } })).toThrow('no key');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('LIM-104: without crypto and with a Math.random that throws, the default key is still made, and unique in this process', () => {
        vi.stubGlobal('crypto', undefined);
        vi.spyOn(Math, 'random').mockImplementation(() => {
            throw new Error('lockdown');
        });
        const make = () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: (() => ({ send() {}, close() {} })) as Connect, clock: new FakeClock() });
        const keys = new Set([make(), make(), make()].map((s) => (s as unknown as { key: string }).key));
        expect(keys.size).toBe(3);
        // the clocks are in it: another process without randomness does not make the same keys unless its clocks agree
        expect([...keys][0]).toMatch(/^nokey\.[0-9a-z]+\.[0-9a-z]+\.\d+$/);
        expect([...keys][0]).not.toMatch(/^nokey\.0\.0\./);
    });

    it('LIM-104: a Math.random that gives the same number every time (a stub) is no source: the keys still differ', () => {
        vi.stubGlobal('crypto', undefined);
        vi.spyOn(Math, 'random').mockImplementation(() => 0.5);
        const make = () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: (() => ({ send() {}, close() {} })) as Connect, clock: new FakeClock() });
        const keys = new Set([make(), make(), make()].map((s) => (s as unknown as { key: string }).key));
        expect(keys.size).toBe(3);
    });
});

describe('R10P-B2 / REQ-C65: what the editor gives or throws is read once, and stopping completes whatever it is', () => {
    const revokedProxy = (): object => {
        const r = Proxy.revocable({}, {});
        r.revoke();
        return r.proxy;
    };
    const unreadable: [string, () => unknown][] = [
        ['a revoked Proxy', revokedProxy],
        ['an object whose captured getter throws undefined', () => Object.defineProperty({}, 'captured', { get() { throw undefined; } })],
    ];
    for (const [name, thrown] of unreadable) {
        it(`close() while the editor throws ${name} from every flush: it returns, with the buffered edit, and the session is closed`, async () => {
            const w = world();
            const a = w.mk('a');
            await w.run();
            // an edit the session holds (taken from the editor, not yet sent: no pump has run)
            a.editor.local(cell('m_b', 0, 0));
            (a.session as unknown as { buffer: Op[] }).buffer.push(...a.editor.flush());
            a.editor.flush = () => {
                throw thrown();
            };
            let lost: Lost | undefined;
            expect(() => (lost = a.session.close())).not.toThrow();
            expect(a.session.phase).toBe('closed');
            expect(marksOf(lost!.discarded)).toEqual(['m_b']);
        });
    }

    it('a flush that returns what is no list of operations is a failed flush (capture-failed); nothing of it is sent', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        const flush = a.editor.flush.bind(a.editor);
        let junk = true;
        a.editor.flush = (final?: boolean) => {
            if (!junk) return flush(final);
            junk = false;
            return [{ t: 'no such operation', sheet: 's1' } as unknown as Op];
        };
        a.session.pump();
        await w.run(4);
        expect(a.reports.map((r) => r.where)).toEqual([expect.stringContaining('resync capture-failed: the editor\'s flush returned what is no operation')]);
        expect(w.storage.appended).toEqual([]);
        // REQ-C71 (round 12): what the session could not take is told to the host at once, too (an error event)
        expect(a.errors).toEqual(['CAPTURE_FAILED']);
        expect(a.escaped).toEqual([]);
    });
});

describe('REQ-C67: a schedule that throws, or never calls back', () => {
    it('throws: the edit is still sent (a microtask runs the pump)', async () => {
        const w = world();
        const editor = new HookEditor(emptyBook());
        const session = new Session({
            unit: 'doc', editor, connect: w.net.connector('a'), clock: w.clock, random: () => 0.5, newKey: () => 'a.0', firstSeq: () => 0,
            schedule: () => {
                throw new Error('scheduler gone');
            },
        });
        session.start();
        await w.run();
        editor.local(cell('m_s', 0, 0));
        await w.run(4);
        expect(w.storage.appended.flatMap((e) => marksOf(e.ops))).toEqual(['m_s']);
    });

    it('never calls back: the next pump from anywhere (here the tick) serves it', async () => {
        const w = world();
        const editor = new HookEditor(emptyBook());
        const session = new Session({ unit: 'doc', editor, connect: w.net.connector('a'), clock: w.clock, random: () => 0.5, newKey: () => 'a.0', firstSeq: () => 0, schedule: () => {} });
        session.start();
        await w.run();
        editor.local(cell('m_t', 0, 0));
        await w.run();
        session.pump();
        await w.run(4);
        expect(w.storage.appended.flatMap((e) => marksOf(e.ops))).toEqual(['m_t']);
    });
});

describe('R10P-B7: reviewer B\'s S13, S24b, S25, S44, T02', () => {
    it('S13 (REQ-C58): a pump() from inside the final flush of a close() a commit listener started: the buffered edit is discarded, not sent', async () => {
        const w = world();
        const a = w.mk('a');
        w.mk('b');
        await w.run();
        const ed = a.editor;
        ed.local(cell('m_1', 0, 0));
        drain(a);
        ed.local(cell('m_2', 1, 1));
        drain(a);
        const link = w.net.live('a')[0]!;
        let sentAtClose = -1;
        let closed = false;
        a.session.on('commit', (c) => {
            if (!c.own || closed) return;
            closed = true;
            sentAtClose = link.seen.up.length;
            ed.hooks = [{ when: 'post', only: 'final', run: () => a.session.pump() }];
            a.reports.push({ where: 'close() in commit', lost: a.session.close() });
        });
        await w.run(4);
        expect(closed).toBe(true);
        expect(link.seen.up.slice(sentAtClose).some((f) => f.includes('m_2')), 'm_2 sent from a stopping session').toBe(false);
        const x = w.account(a.reports).get('m_2')!;
        expect([x.disc, x.unc]).toEqual([1, 0]);
    });

    it('S24b (REQ-C58): a close() inside the flush of a check: the editor is not asked for its digest afterwards', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        a.editor.hooks = [{ when: 'post', run: () => void a.session.close() }];
        w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'check', rev: a.session.revision, digest: 'whatever' }));
        expect(a.session.phase).toBe('closed');
        expect(a.editor.digestsAfterClose).toBe(0);
    });

    it('S25 (REQ-C59): after the null state went out on a connection, a welcome on the same connection sends no null again', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        const sent: string[] = [];
        w.net.onUp = (l, raw) => {
            if (l.name === 'a') sent.push(raw);
        };
        a.session.setPresence({ x: 1 });
        await w.run();
        w.clock.advance(1000);
        a.session.setPresence(null);
        await w.run();
        const presence = () => sent.filter((r) => r.startsWith('{"type":"presence"')).length;
        expect(presence()).toBe(2);
        (a.session as unknown as { resync(r: string, d: string): void }).resync('protocol', 'probe');
        await w.run(4);
        expect(a.session.phase).toBe('live');
        expect(presence(), 'nothing for a state the server does not hold').toBe(2);
    });

    it('T02 (07 §2): `settled` is false while a changeset waits in the buffer (read in the listener of the first own commit)', async () => {
        const w = world();
        const a = w.mk('a');
        await w.run();
        const seen: boolean[] = [];
        a.session.on('commit', (c) => {
            if (c.own) seen.push(a.session.settled);
        });
        a.editor.local(cell('m_1', 0, 0));
        drain(a);
        a.editor.local(cell('m_2', 1, 1));
        drain(a);
        await w.run();
        expect(seen).toEqual([false, true]);
        expect(a.session.settled).toBe(true);
    });

    it('S44 (REQ-C62, 05 REQ-P46): what a frame\'s handling throws (here the clock, at the welcome) restarts the session, which says what was thrown', async () => {
        const w = world();
        let armed = 0;
        const clock = Object.assign(Object.create(w.clock) as FakeClock, {
            now: () => {
                if (armed > 0 && --armed === 0) throw 'clock broke'; // eslint-disable-line no-throw-literal
                return w.clock.now();
            },
        });
        let arm = false;
        const a = w.mk('a', {
            clock,
            connect: (real) => (h) =>
                real({
                    ...h,
                    message: (raw) => {
                        // the first call is the slice's start, before the frame is handled; the second, the welcome's
                        if (arm && String(raw).startsWith('{"type":"welcome"')) {
                            arm = false;
                            armed = 2;
                        }
                        h.message(raw);
                    },
                }),
        });
        await w.run();
        arm = true;
        // the connection drops: the welcome of the next one is the frame whose handling throws
        w.net.live('a')[0]!.handlers.close();
        await w.advance(10_000);
        expect(a.escaped).toEqual([]);
        expect(a.reports.map((r) => r.where)).toContain('resync protocol: could not handle a message: clock broke');
        expect(a.session.phase).toBe('live');
    });
});

describe('LIM-105: the clock is trusted', () => {
    // round 28 (reviewer B's QB3, 05's summary): what a step the transport's handler made throws reaches nobody (`quietly`);
    // it reached the transport's message handler (the counterexample of the limit until round 28)
    it('a clock whose now() throws when a frame arrives: the exception reaches nobody, not the transport\'s message handler (07 REQ-C107)', async () => {
        const w = world();
        let armed = false;
        const clock = Object.assign(Object.create(w.clock) as FakeClock, {
            now: () => {
                if (armed) throw new Error('clock broke');
                return w.clock.now();
            },
        });
        const a = w.mk('a', { clock });
        await w.run();
        armed = true;
        let reads = 0;
        const now = clock.now;
        clock.now = () => (reads++, now());
        w.net.live('a')[0]!.handlers.message(JSON.stringify({ type: 'pong' }));
        armed = false;
        expect(reads, 'the clock was read in the pong\'s step').toBeGreaterThan(0);
        expect(a.escaped).toEqual([]);
    });
});
