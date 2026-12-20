/**
 * Round 8 of the protocol review, the session's side (record docs/reviews/2026-12-09-r8-triage-protocol.md):
 *
 * - `setPresence` refuses every state the server's parser refuses, by the parser's own predicates on the text it would
 *   read (R8P-B4, 07 REQ-C27 point 1): a state that is no object (a `toJSON` included) was sent after every welcome,
 *   refused, and the session reconnected for ever.
 * - Every limit the session uses is checked when it is constructed (R8P-B6, QB4, 07 REQ-C56), and `pump` never sends
 *   an empty changeset it built: with `MAX_OPS_PER_CHANGESET` 0 the session committed empty changesets at the speed of
 *   the network, for ever, and the user's edit never went out.
 * - Reviewer B's killers for the session's mutants the project's tests did not kill (R8P-B7: S04, S07, S28, S35).
 */
import type { Op } from '@univer-collab/ot';
import type { Limits } from '@univer-collab/protocol';
import type { ResyncInfo, SessionLimits } from '../src/session';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { LIMITS, parseClientMessage } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor } from '../src/editor';
import { Session, SESSION_LIMITS } from '../src/session';

const cell = (r: number, c: number, v: string): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { [c]: { c: { v, t: 1 } } } } }) as Op;

/** a hub with one generated document and sessions on it (reviewer B's rig) */
function rig(opts: { room?: object; session?: object; newKey?: () => string; firstSeq?: () => number } = {}) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => genBook(seeded(1)), now: () => clock.t, ...(opts.room ? { room: opts.room } : {}) });
    const net = new Net(hub);
    const mk = (name: string, key: string, extra: object = {}) => {
        const editor = new ModelEditor(emptyBook());
        const resyncs: ResyncInfo[] = [];
        const errors: string[] = [];
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: opts.newKey ?? (() => key), firstSeq: opts.firstSeq ?? (() => 0), ...(opts.session ?? {}), ...extra });
        session.on('resync', (r) => resyncs.push(r));
        session.on('error', (e) => errors.push(`${e.code}${e.fatal ? ' fatal' : ''}`));
        return { editor, session, resyncs, errors };
    };
    return { clock, hub, net, mk };
}

describe('REQ-C27 point 1 (R8P-B4): setPresence refuses what the server\'s parser refuses', () => {
    const deep = (n: number): unknown => (n === 0 ? 1 : { a: deep(n - 1) });
    const STATES: [string, unknown][] = [
        ['a string', 'x'],
        ['a number', 5],
        ['true', true],
        ['an empty array', []],
        ['an array', [1]],
        ['undefined', undefined],
        ['a function', () => 1],
        ['a symbol', Symbol('s')],
        ['an object whose toJSON returns a number', { toJSON: () => 5 }],
        ['an object whose toJSON returns an array', { toJSON: () => [{ a: 1 }] }],
        ['an object whose toJSON returns undefined', { toJSON: () => undefined }],
        ['an object whose toJSON returns a state too deep', { toJSON: () => deep(200) }],
        ['an object whose toJSON returns a state too large', { toJSON: () => ({ s: 'x'.repeat(LIMITS.MAX_PRESENCE_CHARS) }) }],
        ['an object whose toJSON returns a key with a backslash', { toJSON: () => ({ 'a\\b': 1 }) }],
        ['a member whose toJSON returns a key with a backslash', { at: { toJSON: () => ({ 'a\\b': 1 }) } }],
        ['a member that is a symbol (left out of the text)', { a: Symbol('s'), b: 1 }],
        ['control: an object', { a: 1 }],
        ['control: an empty object', {}],
        ['control: null', null],
        ['control: an object whose toJSON returns null (no state, as the server reads it)', { toJSON: () => null }],
        ['control: an object whose toJSON returns an object', { toJSON: () => ({ cursor: [1, 2] }) }],
        ['control: a state of 125 levels', deep(124)],
    ];

    it('REQ-C27: for each state, setPresence throws exactly when the server\'s parser refuses the frame the session would write (a state that makes no text at all is refused too)', () => {
        const { mk } = rig();
        const disagree: string[] = [];
        for (const [name, state] of STATES) {
            const a = mk('A', 'K');
            let threw: string | null = null;
            try {
                a.session.setPresence(state as never);
            } catch (e) {
                threw = (e as Error).message;
            }
            let text: string | undefined;
            try {
                text = JSON.stringify(state);
            } catch {
                text = undefined;
            }
            const refused = text === undefined || !parseClientMessage(`{"type":"presence","state":${text}}`).ok;
            if ((threw !== null) !== refused) disagree.push(`${name}: setPresence ${threw === null ? 'took it' : `threw "${threw}"`}, the parser ${refused ? 'refuses' : 'takes'} it`);
            a.session.close();
        }
        expect(disagree).toEqual([]);
    });

    it('REQ-C27: a state that is no object is refused with its own words, and what was set before stays', () => {
        const { mk } = rig();
        const a = mk('A', 'K');
        a.session.setPresence({ cursor: 1 });
        for (const bad of ['x', 5, [1], { toJSON: () => 5 }, undefined]) expect(() => a.session.setPresence(bad as never)).toThrow(/^presence state must be an object or null$/);
        expect(() => a.session.setPresence({ toJSON: () => deep(200) } as never)).toThrow(/^presence state is nested too deeply$/);
        expect((a.session as unknown as { myPresence: string }).myPresence).toBe('{"cursor":1}');
        a.session.close();
    });

    for (const [name, state] of [['a string', 'x'], ['an object whose toJSON returns a number', { toJSON: () => 5 }]] as const) {
        it(`REQ-C27 (reviewer B's f10): ${name} set as the state of a live session: setPresence throws, or the session stays on one connection for ten minutes and commits an edit made after it (on the old code: 33 connections in the ten minutes, and the edit never committed)`, async () => {
            const { clock, net, mk, hub } = rig();
            const a = mk('A', 'K');
            a.session.start();
            await net.settle();
            let threw = false;
            try {
                a.session.setPresence(state as never);
            } catch {
                threw = true;
            }
            for (let s = 0; s < 600; s++) {
                clock.advance(1000);
                a.session.tick();
                await net.settle();
                if (s === 5) a.editor.local(cell(0, 0, 'after'));
            }
            const out = { threw, connects: net.links.length, phase: a.session.phase, head: (await hub.peek('doc'))?.head ?? 'the room was unloaded' };
            a.session.close();
            expect(out).toEqual({ threw: true, connects: 1, phase: 'live', head: 1 });
        });
    }
});

describe('REQ-C56 (R8P-B6, QB4): every limit the session uses, in its range, at construction', () => {
    const make = (limits: Partial<Limits & SessionLimits>) => () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), limits });
    const RANGES: [keyof (Limits & SessionLimits), number, number][] = [
        ['MAX_OPS_PER_CHANGESET', 1, Infinity],
        ['MAX_CHANGESET_CHARS', 1, Infinity],
        ['MAX_CELLS_PER_CHANGESET', 1, Infinity],
        ['MAX_FRAME_CHARS', 1025, Infinity],
        ['MAX_OPS_PER_ENTRY', 1, Infinity],
        ['MAX_TRANSFORM_WORK', 0, Infinity],
        // REQ-C61 (R9P-B4): at least 1 000 (1 was hundreds of pings a second on a healthy connection)
        ['PING_INTERVAL_MS', 1000, 2 ** 31 - 1],
        ['PING_TIMEOUT_MS', 0, Infinity],
        ['ACK_TIMEOUT_MS', 0, Infinity],
        ['CATCHUP_SLICE_WORK', 0, Infinity],
        ['CATCHUP_SLICE_MS', 0, Infinity],
        ['PRESENCE_INTERVAL_MS', 0, 2 ** 31 - 1],
    ];

    it('REQ-C56: the table covers every limit the session uses (07 §1.1) and every one of SESSION_LIMITS', () => {
        const used = ['MAX_OPS_PER_CHANGESET', 'MAX_CELLS_PER_CHANGESET', 'MAX_CHANGESET_CHARS', 'MAX_FRAME_CHARS', 'MAX_OPS_PER_ENTRY', 'MAX_TRANSFORM_WORK', 'PING_INTERVAL_MS', 'PING_TIMEOUT_MS', 'ACK_TIMEOUT_MS', ...Object.keys(SESSION_LIMITS)];
        expect(RANGES.map(([n]) => n).sort()).toEqual(used.sort());
    });

    for (const [name, least, most] of RANGES) {
        it(`REQ-C56: limits.${name} from ${least} to ${most === Infinity ? 'Infinity' : most}; anything else is a RangeError that names it (each was taken)`, () => {
            const outside: unknown[] = [least - 1, least + 0.5, Number.NaN, -Infinity, '5', null, true];
            if (most !== Infinity) outside.push(most + 1, Infinity);
            for (const bad of outside) {
                expect(make({ [name]: bad }), `${name} = ${String(bad)}`).toThrow(RangeError);
                expect(make({ [name]: bad })).toThrow(new RegExp(`^Session: limits\\.${name} must be a whole number `));
            }
            for (const good of [least, least + 1, most, undefined]) expect(make({ [name]: good }), `${name} = ${String(good)}`).not.toThrow();
        });
    }

    it('REQ-C56 (reviewer B\'s f13): MAX_OPS_PER_CHANGESET 0, -1 or NaN is refused where it is given (each made a session commit 3 000 empty changesets in 30 s and never send the edit)', () => {
        for (const bad of [0, -1, Number.NaN]) expect(make({ MAX_OPS_PER_CHANGESET: bad })).toThrow(/^Session: limits\.MAX_OPS_PER_CHANGESET must be a whole number of at least 1, or Infinity, got /);
    });

    it('REQ-C56: a batch that comes out empty although the buffer is not (limits changed under the session) is not sent: TOO_LARGE, the edit reported, nothing committed (empty changesets were committed until the deliveries ran out)', async () => {
        const { net, mk, hub } = rig();
        const a = mk('A', 'K');
        a.session.start();
        await net.settle();
        (a.session as unknown as { limits: Record<string, number> }).limits.MAX_OPS_PER_CHANGESET = 0;
        const op = cell(0, 0, 'mine');
        expect(a.editor.local(op)).toBe(null);
        await net.settle(3000);
        const submits = net.links.flatMap((l) => l.seen.up).filter((f) => f.startsWith('{"type":"submit"'));
        expect(submits).toEqual([]);
        expect((await hub.peek('doc'))!.head).toBe(0);
        expect(a.resyncs.map((r) => [r.reason, r.discarded])).toEqual([['TOO_LARGE', [op]]]);
        a.session.close();
    });
    it('REQ-C56: the changeset in flight, lost with its connection, is not resent emptied when no operation fits any more (limits changed under the session): TOO_LARGE, the edit reported, no empty submit', async () => {
        const { clock, net, mk, hub } = rig();
        const a = mk('A', 'K');
        a.session.start();
        await net.settle();
        const op = cell(0, 0, 'mine');
        expect(a.editor.local(op)).toBe(null);
        (a.session as unknown as { limits: Record<string, number> }).limits.MAX_OPS_PER_CHANGESET = 0;
        await net.cut(net.links[0]!); // the submit is lost: the next welcome is a catch-up that does not hold it
        for (let i = 0; i < 5; i++) {
            clock.advance(1000);
            await net.settle(3000);
        }
        const submits = net.links.flatMap((l) => l.seen.up).filter((f) => f.startsWith('{"type":"submit"'));
        expect(submits.filter((f) => f.includes('"ops":[]'))).toEqual([]);
        expect((await hub.peek('doc'))!.head).toBe(0);
        expect(a.resyncs.map((r) => [r.reason, [...r.discarded, ...r.uncertain]])).toEqual([['TOO_LARGE', [op]]]);
        a.session.close();
    });

    /** a clock whose timers run as the platform's do: a delay that is not from 1 to 2^31 - 1 (NaN included) is 1 ms */
    function platformClock(fake: FakeClock) {
        return { now: () => fake.now(), clearTimeout: (h: unknown) => fake.clearTimeout(h), setTimeout: (fn: () => void, ms: number) => fake.setTimeout(fn, ms >= 1 && ms <= 2 ** 31 - 1 ? ms : 1) };
    }

    const BACKOFFS: [string, { minMs: number; maxMs: number }, string][] = [
        ['minMs NaN', { minMs: Number.NaN, maxMs: 30_000 }, 'the session reconnected every millisecond: 49 999 connections in 50 s'],
        ['minMs 0', { minMs: 0, maxMs: 30_000 }, 'the same'],
        ['minMs -1', { minMs: -1, maxMs: 30_000 }, 'the same'],
        ['maxMs 2^32, minMs 10 000', { minMs: 10_000, maxMs: 2 ** 32 }, 'after 18 or 19 doublings a delay past 2^31 - 1 ms, which the platform runs at once'],
        ['maxMs Infinity, minMs 10 000', { minMs: 10_000, maxMs: Infinity }, 'the same'],
        ['maxMs 0', { minMs: 250, maxMs: 0 }, 'every millisecond'],
        // REQ-C61 (R9P-B4, reviewer B's b3b): 650 to 750 connections a second, REQ-C56's own reason for refusing 0
        ['maxMs 1', { minMs: 1, maxMs: 1 }, 'about one connection every millisecond'],
        ['maxMs 999', { minMs: 250, maxMs: 999 }, 'below the least longest back-off (REQ-C61)'],
        // REQ-C82 (round 16, R16P-A2): above RECONNECT_MOST_MS a writer the hub sent away came back after its turn was gone
        // (06 REQ-S168, REQ-S178)
        ['maxMs 30 001', { minMs: 250, maxMs: 30_001 }, 'above RECONNECT_MOST_MS (REQ-C82)'],
        ['maxMs 60 000', { minMs: 250, maxMs: 60_000 }, 'the hub forgot its turn in every gap (REQ-C82)'],
    ];

    for (const [name, backoff, was] of BACKOFFS) {
        it(`REQ-C56: backoff ${name} is a RangeError where it is given (with a server that is never there, it was taken: ${was})`, () => {
            const fake = new FakeClock();
            const make = () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), clock: platformClock(fake), connect: (h) => (fake.setTimeout(() => h.close(), 0), { send() {}, close() {} }), backoff });
            let connects = 0;
            let session: Session;
            try {
                session = make();
            } catch (e) {
                expect(e).toBeInstanceOf(RangeError);
                expect((e as Error).message).toMatch(/^Session: backoff\.(minMs must be a whole number from 1 to 2147483647|maxMs must be a whole number from 1000 to 30000), got /);
                return;
            }
            const connect = (session as unknown as { connect(): void }).connect.bind(session);
            (session as unknown as { connect(): void }).connect = () => (connects++, connect());
            session.start();
            for (let i = 0; i < 100_000 && fake.t < 50_000 && fake.fireNext(); i++);
            const longest = (session as unknown as { backoff(n: number): number }).backoff(20);
            session.close();
            expect.fail(`taken: ${connects} connections in ${fake.t / 1000} s; backoff(20) is ${longest} ms`);
        });
    }

    it('REQ-C56: the back-off given is read once: changing the object afterwards changes nothing (it was read at every reconnection), and the default and edge values are taken', () => {
        const ok = (backoff?: { minMs: number; maxMs: number }) => () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), ...(backoff ? { backoff } : {}) });
        // maxMs below minMs is a fixed delay of maxMs (07 §5.4), which is taken; maxMs at least 1 000 (REQ-C61) and at most
        // 30 000 (REQ-C82, round 16: it was 2^31 - 1)
        for (const b of [undefined, { minMs: 1, maxMs: 1000 }, { minMs: 250, maxMs: 30_000 }, { minMs: 2 ** 31 - 1, maxMs: 30_000 }, { minMs: 30_000, maxMs: 1000 }]) expect(ok(b), JSON.stringify(b)).not.toThrow();
        const given = { minMs: 250, maxMs: 30_000 };
        const s = new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), random: () => 1, backoff: given });
        given.minMs = Number.NaN;
        expect((s as unknown as { backoff(n: number): number }).backoff(0)).toBe(250);
    });
});

describe('R8P-B7: reviewer B\'s killers for the session\'s surviving mutants', () => {
    it('REQ-P26 (S28): limit 3 on both sides: a peer applies an entry of exactly 3 operations (it is not a protocol error)', async () => {
        const limits = { MAX_OPS_PER_ENTRY: 3 };
        const { net, mk } = rig({ room: { limits }, session: { limits } });
        const tasks: (() => void)[] = [];
        const a = mk('A', 'KA');
        const b = mk('B', 'KB', { schedule: (fn: () => void) => tasks.push(fn) });
        a.session.start();
        b.session.start();
        await net.settle();
        expect(b.editor.local(cell(0, 0, 'x'))).toBe(null);
        expect(b.editor.local(cell(0, 1, 'y'))).toBe(null);
        expect(b.editor.local(cell(0, 2, 'z'))).toBe(null);
        while (tasks.length) tasks.shift()!();
        await net.settle();
        expect(a.resyncs, 'no resync for an entry within the limit').toEqual([]);
        expect(a.session.phase).toBe('live');
        expect(a.editor.digest()).toBe(b.editor.digest());
        expect(a.session.stats.remote).toBeGreaterThan(0);
    });

    it('REQ-C51 (S35): REPLACED heard by a session whose error listener closes it: newKey and firstSeq are not called again', async () => {
        let keys = 0;
        let seqs = 0;
        const { net, mk } = rig({ newKey: () => `K${keys++}`, firstSeq: () => seqs++ });
        const a = mk('A', 'K');
        a.session.start();
        await net.settle();
        const before = { keys, seqs };
        a.session.on('error', () => void a.session.close());
        net.links[0]!.handlers.message(JSON.stringify({ type: 'error', code: 'REPLACED', msg: 'taken over', fatal: false }));
        expect(a.session.phase).toBe('closed');
        expect({ keys, seqs }, 'no new key and no new first seq after close()').toEqual(before);
    });

    it('REQ-C51 (S07): close() in the phase listener at the first live: no `ready` event follows', async () => {
        const { net, mk } = rig();
        const a = mk('A', 'K');
        const events: string[] = [];
        a.session.on('phase', (p) => {
            events.push(`phase ${p}`);
            if (p === 'live') a.session.close();
        });
        a.session.on('ready', () => events.push('ready'));
        a.session.start();
        await net.settle();
        expect(events).toEqual(['phase live', 'phase closed']);
    });

    it('REQ-C51 (S04): the changeset in flight under a key that was given up: a listener of `phase` (live, after the first) closes the session; close() reports it uncertain, once', async () => {
        let keys = 0;
        const { clock, net, mk } = rig({ newKey: () => `K${keys++}` });
        const a = mk('A', 'K');
        a.session.start();
        await net.settle();
        const op = cell(0, 0, 'mine');
        expect(a.editor.local(op)).toBe(null);
        net.links[0]!.handlers.message(JSON.stringify({ type: 'error', code: 'PROTOCOL', msg: 'x', fatal: false }));
        clock.advance(10);
        const second = net.links[1]!;
        await net.stepDown(second); // open
        await net.stepUp(second); // hello
        await net.drain();
        const i = second.down.findIndex((d) => d.kind === 'frame' && d.raw.startsWith('{"type":"welcome"'));
        const w = JSON.parse((second.down[i] as { raw: string }).raw);
        w.seq = 99; // the key is in other hands: the session takes another and asks again
        (second.down[i] as { raw: string }).raw = JSON.stringify(w);
        let closed: { discarded: unknown[]; uncertain: unknown[] } | undefined;
        a.session.on('phase', (p) => {
            if (p === 'live' && keys > 0 && !closed) closed = a.session.close();
        });
        await net.settle();
        expect(a.session.phase).toBe('closed');
        expect(closed, 'closed from the phase listener').toBeDefined();
        expect(closed!.uncertain, 'reported by close(): the welcome had taken it from the queues').toEqual([op]);
        expect(closed!.discarded).toEqual([]);
        expect(a.resyncs, 'and not once more as a resync').toEqual([]);
    });
});

describe('the doubts QB3 and QB5 of round 8: close() and an editor outside REQ-C5', () => {
    it('REQ-C55 (QB3), REQ-C65 (round 10): both unsubscribe functions throw: both are called, close() throws neither, and nothing is left running', async () => {
        const calls: string[] = [];
        class BothThrow extends ModelEditor {
            override onDirty(cb: () => void): () => void {
                super.onDirty(cb);
                return () => {
                    calls.push('onDirty');
                    throw new Error('onDirty off');
                };
            }

            onRefused(): () => void {
                return () => {
                    calls.push('onRefused');
                    throw new Error('onRefused off');
                };
            }
        }
        const { clock, net, mk } = rig();
        const a = mk('A', 'K', { editor: new BothThrow(emptyBook()) });
        a.session.start();
        await net.settle();
        expect(() => a.session.close()).not.toThrow();
        expect(calls).toEqual(['onDirty', 'onRefused']);
        expect(a.session.phase).toBe('closed');
        expect(clock.timers.size).toBe(0);
    });

    /** an editor whose final flush calls close() on its session, once (QB5: outside REQ-C5, which lists what the editor does) */
    class ClosingInFlush extends ModelEditor {
        session: Session | null = null;
        inner: { discarded: Op[]; uncertain: Op[] }[] = [];
        override flush(final?: boolean): Op[] {
            const out = super.flush(final);
            const s = this.session;
            if (final && s) {
                this.session = null;
                this.inner.push(s.close());
            }
            return out;
        }
    }

    it('REQ-C57 (QB5): close() from inside the editor\'s final flush, during close(): each unconfirmed edit is reported once, by the outer close(); the inner one is told of nothing', async () => {
        const { net, mk } = rig();
        const editor = new ClosingInFlush(emptyBook());
        const a = mk('A', 'K', { editor });
        a.session.start();
        await net.settle();
        // nothing is delivered until the test settles the network: the submit stays unanswered
        const sent = cell(0, 0, 'sent');
        expect(editor.local(sent)).toBe(null);
        const queued = cell(0, 1, 'queued');
        expect(editor.local(queued)).toBe(null);
        editor.session = a.session;
        const outer = a.session.close();
        expect(editor.inner, 'the inner close()').toEqual([{ discarded: [], uncertain: [] }]);
        expect(outer).toEqual({ discarded: [queued], uncertain: [sent] });
    });

    it('REQ-C57 (QB5): close() from inside the editor\'s final flush, during a fatal error: the edits are reported once, in stopped; the inner close() is told of nothing', async () => {
        const { net, mk } = rig();
        const editor = new ClosingInFlush(emptyBook());
        const a = mk('A', 'K', { editor });
        const stopped: Op[][] = [];
        a.session.on('stopped', (s) => stopped.push([...s.discarded, ...s.uncertain]));
        a.session.start();
        await net.settle();
        // nothing is delivered until the test settles the network: the submit stays unanswered
        const sent = cell(0, 0, 'sent');
        expect(editor.local(sent)).toBe(null);
        editor.session = a.session;
        (a.session as unknown as { fatal(c: string, m: string): void }).fatal('VERSION', 'test');
        expect(editor.inner, 'the inner close()').toEqual([{ discarded: [], uncertain: [] }]);
        expect(stopped).toEqual([[sent]]);
    });
});
