/**
 * Round 16 of the protocol review (record docs/reviews/2026-12-12-r16-triage-protocol.md): reviewer B's R16P-B1 and
 * R16P-B4 (E06), the session's side. R16P-B2 is in session.close.r15.test.ts (the table over every host call).
 *
 * - R16P-B1 (07 REQ-C69 point 3 (b), 08 INV-10): the same op object twice in one `captured` is two edits. The session
 *   took it once ("taken before" was asked of the object, not of the read), and the other edit was neither committed nor
 *   reported. Now an object is taken as often as the one read that holds it most often: `[x, x]` gives two,
 *   `[x, other, x, x]` four; another failure holding the same objects again gives none, a failure whose `captured`
 *   grows from `[x]` to `[x, x]` gives the second.
 * - R16P-B4, B's E06 (07 REQ-C44, REQ-C27): the presence state sent is the text that was checked, not the state written
 *   a second time: a `toJSON` that answers differently the second time is sent as its first answer.
 * - B's doubt QB7 (07 REQ-C84, REQ-C71): CAPTURE_FAILED of a stop's own final flush is told before `closed` and `stopped`.
 * - B's doubt QB1 (10 LIM-170): close() inside `Wire.send` before the frame is written reports the changeset uncertain.
 * - R16P-A2, the session's side (07 REQ-C82): `backoff.maxMs` at most RECONNECT_MOST_MS (30 000), the B the hub's turn
 *   for a writer it sent away is measured by (06 REQ-S168, REQ-S178); it was up to 2^31 - 1.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost, WireHandlers } from '../src/index';
import { describe, expect, it } from 'vitest';
import { bookToJson, emptyBook } from '@univer-collab/ot';
import { LIMITS, RECONNECT_MOST_MS } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));

/**
 * An editor that fails as 04 REQ-AD59 has it, scripted: `failures` are thrown by the flushes in turn (each until the next
 * `load` if `sticky`); a failure's `captured` is a getter that gives `reads[k]` at its k-th read (the last one after that)
 */
class Failing extends ModelEditor {
    failures: { reads: unknown[][]; read: number; error: Error }[] = [];
    sticky = false;
    loads = 0;
    arm(...reads: unknown[][]): void {
        const f = { reads, read: 0, error: new Error('the editor could not capture (scripted)') };
        Object.defineProperty(f.error, 'captured', { get: () => f.reads[Math.min(f.read++, f.reads.length - 1)] });
        this.failures.push(f);
    }
    override flush(final?: boolean): Op[] {
        const f = this.failures[0];
        if (f) {
            if (!this.sticky) this.failures.shift();
            throw f.error;
        }
        return super.flush(final);
    }
    override load(...args: Parameters<ModelEditor['load']>): ReturnType<ModelEditor['load']> {
        this.loads++;
        if (this.sticky) this.failures.shift();
        return super.load(...args);
    }
}

function world() {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    const ed = new Failing(emptyBook());
    const a = new Session({ unit: 'doc', editor: ed, connect: net.connector('A'), clock, random: () => 0.5, newKey: () => 'A.key', firstSeq: () => 0, schedule: (f: () => void) => void clock.setTimeout(f, 0) } as never);
    const reported: string[] = [];
    const committed: string[] = [];
    a.on('resync', (i) => reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
    a.on('stopped', (i) => reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
    a.on('commit', (c) => {
        if (c.own) committed.push(...marksOf(c.ops));
    });
    const run = async (rounds = 8, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, hub, net, ed, a, reported, committed, run };
}

describe('R16P-B1 / 07 REQ-C69 point 3 (b): an op object that one read of `captured` holds more than once', () => {
    const x = (): Op => cell('m_dup', 0, 0);
    // [name, the reads of `captured`, sticky, edits of x, edits in all]
    const cases: [string, (o: Op) => unknown[][], boolean, number, number][] = [
        ['[x, x]: two edits', (o) => [[o, o]], false, 2, 2],
        ['[x, other, x, x]: four edits', (o) => [[o, cell('m_other', 1, 1), o, o]], false, 3, 4],
        ['a sticky failure read twice, [x, x] both times: two edits, not four', (o) => [[o, o]], true, 2, 2],
        ['a sticky failure whose `captured` grows from [x] to [x, x]: the second is an edit too', (o) => [[o], [o, o]], true, 2, 2],
    ];
    for (const [name, reads, sticky, edits, total] of cases) {
        it(name, async () => {
            const w = world();
            w.a.start();
            await w.run(3);
            expect(w.a.phase).toBe('live');
            w.ed.sticky = sticky;
            const o = x();
            w.ed.arm(...reads(o));
            w.a.pump();
            await w.run(8);
            // every edit the editor handed over is accounted for once (INV-10): reported (the failure resyncs) or committed
            const all = [...w.reported, ...w.committed];
            expect(all.filter((m) => m === 'm_dup').length).toBe(edits);
            expect(all.length).toBe(total);
            w.a.close();
        });
    }
    it('another failure holding the same objects again gives none: [x, x], then a new failure [x, x, y]: x twice and y', async () => {
        const w = world();
        w.a.start();
        await w.run(3);
        const o = x();
        const y = cell('m_y', 2, 2);
        // the pump's flush throws the first; the snapshot welcome's flush(true) throws the second (07 REQ-C42)
        w.ed.arm([o, o]);
        w.ed.arm([o, o, y]);
        w.a.pump();
        await w.run(8);
        const all = [...w.reported, ...w.committed];
        expect(all.filter((m) => m === 'm_dup').length).toBe(2);
        expect(all.filter((m) => m === 'm_y').length).toBe(1);
        w.a.close();
    });
    it('close(): the last flush of a stop takes [x, x] as two edits (Lost.discarded)', async () => {
        const w = world();
        w.a.start();
        await w.run(3);
        const o = x();
        w.ed.arm([o, o]);
        const lost = w.a.close();
        expect(marksOf([...lost.discarded, ...lost.uncertain])).toEqual(['m_dup', 'm_dup']);
    });
});

describe('R16P-B4 (2), B\'s E06 / 07 REQ-C44, REQ-C27: the presence state sent is the text that was checked', () => {
    it('a state whose toJSON answers differently the second time is sent as its first answer, and the peer sees that', async () => {
        const w = world();
        const sent: string[] = [];
        const inner = w.net.connector('S');
        const s = new Session({
            unit: 'doc',
            editor: new ModelEditor(emptyBook()),
            connect: (h: Parameters<typeof inner>[0]) => {
                const wire = inner(h);
                return { send: (t: string) => (sent.push(t), wire.send(t)), close: () => wire.close() };
            },
            clock: w.clock,
            random: () => 0.5,
            newKey: () => 'S.key',
            firstSeq: () => 0,
        } as never);
        let calls = 0;
        const big = { big: 'x'.repeat(5000) };
        // a getter or a toJSON that gives something else every time it is asked (the application changed the object)
        const state = { toJSON: () => (++calls === 1 ? { ok: 1 } : big) };
        s.setPresence(state as never);
        let connects = 0;
        s.on('phase', (p) => {
            if (p === 'offline' || p === 'resyncing') connects++;
        });
        w.a.start();
        s.start();
        await w.run(6);
        const frames = sent.filter((t) => t.startsWith('{"type":"presence"'));
        expect(frames.length).toBeGreaterThan(0);
        for (const f of frames) expect(f).toBe('{"type":"presence","state":{"ok":1}}');
        // the peer holds the checked state; nobody was sent away for a frame too large, and the session did not reconnect
        expect([...w.a.peers.values()].map((p) => JSON.stringify(p.state))).toEqual(['{"ok":1}']);
        expect(s.phase).toBe('live');
        expect(connects).toBe(0);
        // the state is read once, by the check (JSON.stringify), not again for the frame or after a reconnect
        expect(calls).toBe(1);
        s.close();
        w.a.close();
    });
});

describe('R16P-A2 / 07 REQ-C82: the longest back-off is at most RECONNECT_MOST_MS', () => {
    const build = (backoff?: unknown) => () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), random: () => 1, ...(backoff !== undefined ? { backoff: backoff as never } : {}) });
    it('30 000 and below are taken; above is a RangeError that names both ends (06 REQ-S178: the hub keeps a turn twice that long)', () => {
        expect(RECONNECT_MOST_MS).toBe(30_000);
        expect(LIMITS.APPEND_WAITER_MS).toBeGreaterThanOrEqual(2 * RECONNECT_MOST_MS);
        for (const maxMs of [1000, 15_000, 30_000]) expect(build({ minMs: 250, maxMs }), String(maxMs)).not.toThrow();
        for (const maxMs of [30_001, 45_000, 60_000, 2 ** 31 - 1, 2 ** 31]) expect(build({ minMs: 250, maxMs }), String(maxMs)).toThrow(new RangeError(`Session: backoff.maxMs must be a whole number from 1000 to 30000, got ${maxMs}`));
        // minMs keeps its range: a fixed delay of maxMs when it is the larger
        expect(build({ minMs: 2 ** 31 - 1, maxMs: 30_000 })).not.toThrow();
        expect(build({ minMs: 2 ** 31, maxMs: 30_000 })).toThrow(new RangeError(`Session: backoff.minMs must be a whole number from 1 to 2147483647, got ${2 ** 31}`));
    });
    it('every delay the session waits between two connections is at most 30 000 ms, by default and at the top of the range', () => {
        for (const b of [undefined, { minMs: 250, maxMs: 30_000 }, { minMs: 2 ** 31 - 1, maxMs: 30_000 }]) {
            const s = build(b)() as unknown as { backoff(n: number): number; close(): void };
            const most = Math.max(...Array.from({ length: 40 }, (_, n) => s.backoff(n)));
            expect(most, JSON.stringify(b)).toBe(RECONNECT_MOST_MS);
            s.close();
        }
    });
});

describe('B\'s QB7 / 07 REQ-C84, REQ-C71: what a stop\'s own final flush could not take is told before `closed` and `stopped`', () => {
    /** an editor whose flushes hand over a value that is no list of operations (REQ-C65) once `junk` is set */
    class Junk extends ModelEditor {
        junk = false;
        override flush(final?: boolean): Op[] {
            return this.junk ? (5n as unknown as Op[]) : super.flush(final);
        }
    }
    function rig() {
        const ed = new Junk(emptyBook());
        let h: WireHandlers | null = null;
        const s = new Session({ unit: 'doc', editor: ed, connect: (handlers: WireHandlers) => ((h = handlers), { send() {}, close() {} }), clock: new FakeClock(), random: () => 0.5, newKey: () => 'J.key', firstSeq: () => 0 } as never);
        const heard: string[] = [];
        s.on('error', (e) => heard.push(`error ${e.code}${e.fatal ? ' fatal' : ''}`));
        s.on('phase', (p) => heard.push(`phase ${p}`));
        s.on('stopped', (i) => heard.push(`stopped ${i.code}`));
        return { ed, s, heard, handlers: () => h! };
    }
    it('close(): CAPTURE_FAILED, then `closed`; nothing after', () => {
        const { ed, s, heard } = rig();
        s.start();
        heard.length = 0;
        ed.junk = true;
        expect(s.close()).toEqual({ discarded: [], uncertain: [] });
        expect(heard).toEqual(['error CAPTURE_FAILED', 'phase closed']);
    });
    it('a fatal frame: the fatal error, CAPTURE_FAILED, `closed`, `stopped` (it came after `stopped`)', () => {
        const { ed, s, heard, handlers } = rig();
        s.start();
        handlers().open();
        heard.length = 0;
        ed.junk = true;
        handlers().message(JSON.stringify({ type: 'error', code: 'AUTH', msg: 'no', fatal: true }));
        expect(heard).toEqual(['error AUTH fatal', 'error CAPTURE_FAILED', 'phase closed', 'stopped AUTH']);
    });
});

describe('10 LIM-170 / 07 REQ-C81 point 2 (B\'s doubt QB1): close() inside Wire.send, before the frame is written', () => {
    it('the changeset is reported uncertain (it was handed over when send was called), though send then throws and nothing was written', async () => {
        const w = world();
        const ed = new ModelEditor(emptyBook());
        const written: string[] = [];
        let armed = false;
        let lost: Lost | null = null;
        const inner = w.net.connector('Q');
        const s: Session = new Session({
            unit: 'doc',
            editor: ed,
            connect: (h: WireHandlers) => {
                const wire = inner(h);
                return {
                    send: (t: string) => {
                        if (armed && t.startsWith('{"type":"submit"')) {
                            armed = false;
                            lost = s.close();
                            throw new Error('the socket closed under it');
                        }
                        written.push(t);
                        wire.send(t);
                    },
                    close: () => wire.close(),
                };
            },
            clock: w.clock,
            random: () => 0.5,
            newKey: () => 'Q.key',
            firstSeq: () => 0,
        } as never);
        s.start();
        await w.run(3);
        expect(s.phase).toBe('live');
        armed = true;
        expect(ed.local(cell('m_q'))).toBeNull();
        s.pump();
        await w.run(4);
        expect(s.phase).toBe('closed');
        // uncertain: "it may be in the document"; it is not (nothing was written), and the session cannot tell (LIM-170)
        expect(marksOf(lost!.uncertain)).toEqual(['m_q']);
        expect(lost!.discarded).toEqual([]);
        expect(written.filter((t) => t.includes('m_q'))).toEqual([]);
        // the document (opened again by another session): an edit that was written is in its text, m_q is not
        w.a.start();
        await w.run(3);
        expect(w.ed.local(cell('m_seen'))).toBeNull();
        w.a.pump();
        await w.run(4);
        const text = JSON.stringify(bookToJson((await w.hub.peek('doc'))!.state()));
        expect(text).toContain('m_seen');
        expect(text).not.toContain('m_q');
        w.a.close();
    });
});

describe('R16P-B2 / 07 REQ-C84: a connect() that closes the session', () => {
    it('the connection it hands back is closed at once, and nothing else of the host\'s is called', () => {
        const calls: string[] = [];
        let s!: Session;
        s = new Session({
            unit: 'doc',
            editor: new ModelEditor(emptyBook()),
            connect: () => {
                s.close();
                calls.push('connect');
                return { send: () => void calls.push('send'), close: () => void calls.push('wire.close') };
            },
            clock: { now: () => (calls.push('now'), 0), setTimeout: () => (calls.push('setTimeout'), 1), clearTimeout: () => void calls.push('clearTimeout') },
            random: () => (calls.push('random'), 0.5),
            newKey: () => 'C.key',
            firstSeq: () => 0,
        } as never);
        s.start();
        expect(s.phase).toBe('closed');
        // what start() did before connect (the tick's timer, the clock), close() inside connect, then only the wire's close
        expect(calls.slice(calls.indexOf('connect'))).toEqual(['connect', 'wire.close']);
    });
});
