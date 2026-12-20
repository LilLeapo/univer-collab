/**
 * Round 25 of the protocol review (docs/reviews/2026-12-14-p25-triage-protocol.md), the session's side: the reviewers'
 * surviving mutants, with killers derived from their probes.
 * - R25P-A3 = R25P-B2 (07 REQ-C102, REQ-C31, REQ-C32): what REQ-C102 does not stretch. A changeset the session gave up
 *   once (by its own timer) is waited for twice as long, and so is silence; the answer to a `hello` (REQ-C32) and a
 *   connection that neither opens nor fails (REQ-C31) are not: a session whose server stops answering tries again every
 *   minute or so, not every eight (A's `k1-unstretched`: mutants RA3 = B's N2, RA4 = B's N3). The stretch is 2^k times
 *   the host's own ACK_TIMEOUT_MS (B's `n18-custom-ack`: N18 added 60 s per doubling, the same only at the default).
 *   REQ-C45: a catch-up that cuts the changeset in flight keeps its count (A's RA5).
 * - R25P-B5 (REQ-C102): silence is stretched on the connection where the changeset waits for a catch-up before it is
 *   sent again (B's `qb2-catchup-silence`: N13, N19).
 * - R25P-B3: REQ-C66 at a key's renewal (SB1969), 07 §1.2's `clientId` just after it (SB1973) and `user` (SE2202),
 *   REQ-C65's reason for a digest the editor cannot give (SC2470), REQ-C69's "the first" (SD1231): B's probes.
 */
import type { Op } from '@univer-collab/ot';
import type { Connect, Editor, Lost, ResyncInfo, SessionOptions } from '../src/index';
import type { Link } from '../../testkit/src/net';
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { FakeClock, Net } from '../../testkit/src/net';
import { ModelEditor, Session } from '../src/index';

const S = 1000;
const inflightOf = (session: Session) => (session as unknown as { inflight: { timeouts: number; seq: number } | null }).inflight;

describe('R25P-A3 / 07 REQ-C102, REQ-C31, REQ-C32: what REQ-C102 does not stretch (reviewer A\'s k1-unstretched)', () => {
    /**
     * A changeset given up once by the session's own timer (the hub swallows every submit: no ack), so it is in flight
     * with timeouts = 1. Then (a) the hub answers no hello, or (b) no connection ever opens. The session must go on
     * trying at the unstretched pace: a hello given up 60 s after it was sent, a connection 45 s after it was begun,
     * each plus at most a heartbeat (15 s) for the check to come round and the back-off (at most 30 s)
     */
    async function run(after: 'no-hello-answer' | 'never-open') {
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 8, 4), room: { clientId: (k) => k }, now: () => clock.t });
        let mode: 'normal' | 'no-hello-answer' | 'never-open' = 'normal';
        const accept = hub.accept.bind(hub);
        hub.accept = (sink) => {
            const peer = accept(sink);
            // a connection whose hello is not answered: nothing of it reaches the hub any more (a room whose queue is stuck)
            let mute = false;
            return {
                message: async (raw) => {
                    if (mute) return;
                    if (typeof raw === 'string' && raw.startsWith('{"type":"submit"')) return;
                    if (mode === 'no-hello-answer' && typeof raw === 'string' && raw.startsWith('{"type":"hello"')) {
                        mute = true;
                        return;
                    }
                    return peer.message(raw);
                },
                closed: () => peer.closed(),
            };
        };
        const net = new Net(hub);
        const base = net.connector('A');
        const attempts: number[] = [];
        const connect: Connect = (h) => {
            attempts.push(clock.t);
            if (mode === 'never-open') {
                let gone = false;
                return {
                    send: () => {
                        throw new Error('not open');
                    },
                    close: () => {
                        if (gone) return;
                        gone = true;
                        void Promise.resolve().then(() => h.close());
                    },
                };
            }
            return base(h);
        };
        const editor = new ModelEditor(emptyBook());
        const session = new Session({ unit: 'doc', editor, connect, clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => 'A', firstSeq: () => 0 });
        let firstGiveUp: number | null = null;
        session.on('phase', (p) => {
            if (p === 'offline' && firstGiveUp === null && mode === 'normal' && attempts.length > 0 && clock.t > 0) {
                firstGiveUp = clock.t;
                mode = after;
            }
        });
        session.start();
        const second = async () => {
            clock.advance(S);
            await net.settle();
        };
        for (let i = 0; i < 5 && session.phase !== 'live'; i++) await second();
        expect(session.phase).toBe('live');
        expect(editor.local(setCell(0, 0, { c: v('never answered') }))).toBe(null);
        await net.settle();
        for (let i = 0; i < 1500 && firstGiveUp === null; i++) await second();
        expect(firstGiveUp, 'the first connection was given up for want of an ack').not.toBe(null);
        const timeouts = inflightOf(session)?.timeouts;
        const from = attempts.length;
        for (let i = 0; i < 1200; i++) await second();
        const later = attempts.slice(from - 1);
        const gaps = later.slice(1).map((t, i) => (t - later[i]!) / S);
        session.close();
        return { timeouts, attempts: later.length - 1, maxGap: Math.max(...gaps) };
    }

    it('REQ-C32: a changeset given up once, then no hello answered: the session tries again every 60 s (plus a heartbeat and the back-off), not 120 s', async () => {
        const r = await run('no-hello-answer');
        expect(r.timeouts).toBe(1);
        expect(r.attempts).toBeGreaterThan(10);
        expect(r.maxGap).toBeLessThanOrEqual(60 + 15 + 30 + 2);
    });

    it('REQ-C31: a changeset given up once, then no connection opens: the session tries again every 45 s (plus a heartbeat and the back-off), not 90 s', async () => {
        const r = await run('never-open');
        expect(r.timeouts).toBe(1);
        expect(r.attempts).toBeGreaterThan(10);
        expect(r.maxGap).toBeLessThanOrEqual(45 + 15 + 30 + 2);
    });
});

/**
 * Reviewer B's uplink world (`uplink.mjs`): the real Hub on memory storage, the testkit's network, a delivery of its own.
 * A's submit frames need `U` ms from their write to arrive whole, and what A writes after one waits behind it (head of line:
 * a ping too). `maxDown(n)`: how many events the n-th connection of A receives (its open, its welcome), the rest never.
 * `busy`: another writer B edits every so many ms, so that A has a catch-up to do after a reconnection.
 */
function uplinkWorld(o: { U: number; limits?: SessionOptions['limits']; busy?: number; editor?: (clock: FakeClock) => ModelEditor; maxDown?: (n: number) => number }) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: { clientId: (k) => k }, now: () => clock.t });
    const net = new Net(hub);
    const stamps = new Map<Link, number[]>();
    const nth = new Map<Link, number>();
    const downs = new Map<Link, number>();
    const created: number[] = [];
    const connectA: Connect = (h) => {
        const wire = net.connector('A')(h);
        const link = net.links[net.links.length - 1]!;
        const written: number[] = [];
        stamps.set(link, written);
        nth.set(link, nth.size + 1);
        created.push(clock.t);
        return {
            send: (raw) => {
                if (link.alive) written.push(clock.t);
                wire.send(raw);
            },
            close: () => wire.close(),
        };
    };
    const mk = (name: string, connect: Connect, editor: ModelEditor, limits?: SessionOptions['limits']) =>
        new Session({ unit: 'doc', editor, connect, clock, random: () => 0.5, schedule: (f) => void clock.setTimeout(f, 0), newKey: () => `${name}.key`, firstSeq: () => 0, ...(limits ? { limits } : {}) });
    const aEditor = o.editor ? o.editor(clock) : new ModelEditor(emptyBook());
    const a = mk('A', connectA, aEditor, o.limits);
    const bEditor = new ModelEditor(emptyBook());
    const b = o.busy ? mk('B', net.connector('B'), bEditor) : null;
    const deliver = async () => {
        for (let guard = 0; guard < 10_000; guard++) {
            let moved = false;
            for (const link of [...net.links]) {
                const n = nth.get(link);
                const most = n === undefined ? Infinity : (o.maxDown?.(n) ?? Infinity);
                while (link.alive && link.down.length > 0 && (downs.get(link) ?? 0) < most && (await net.stepDown(link))) {
                    downs.set(link, (downs.get(link) ?? 0) + 1);
                    moved = true;
                }
                const written = stamps.get(link);
                while (link.alive && link.up.length > 0) {
                    if (written && link.up[0]!.startsWith('{"type":"submit"') && clock.t - written[0]! < o.U) break;
                    await net.stepUp(link);
                    written?.shift();
                    moved = true;
                }
            }
            if (!moved) return;
        }
    };
    return { clock, net, storage, hub, a, aEditor, b, bEditor, deliver, created, nth };
}

describe('R25P-B2 / 07 REQ-C102: the stretch is 2^k times the host\'s ACK_TIMEOUT_MS (reviewer B\'s n18-custom-ack)', () => {
    it('ACK_TIMEOUT_MS 10 s, a frame that needs 65 s to arrive whole: given up after 10, 20, 40 s, committed on the 4th connection (which waits 80 s)', async () => {
        const w = uplinkWorld({ U: 65 * S, limits: { ACK_TIMEOUT_MS: 10 * S, PING_TIMEOUT_MS: 100 * S } });
        w.a.start();
        for (let i = 0; i < 4; i++) {
            await w.deliver();
            w.clock.advance(500);
        }
        expect(w.a.phase).toBe('live');
        expect(w.aEditor.local(setCell(0, 0, { c: v('m_slow') }))).toBe(null);
        let links: number | null = null;
        for (let t = 0; t < 900 * S && links === null; t += 500) {
            w.clock.advance(500);
            await w.deliver();
            if (w.a.settled && w.a.stats.acked > 0) links = w.nth.size;
        }
        expect(links).toBe(4);
        const room = (await w.hub.peek('doc'))!;
        expect(room.entries().filter((e) => JSON.stringify(e.ops).includes('m_slow'))).toHaveLength(1);
        w.a.close();
    });
});

describe('R25P-B5 / 07 REQ-C102: silence is stretched while the changeset waits for a catch-up before it is resent (reviewer B\'s qb2-catchup-silence)', () => {
    /** applying an entry costs a second of the session's clock (07 REQ-C39), so that a catch-up of ~100 entries takes minutes */
    class SlowApply extends ModelEditor {
        constructor(private readonly clock: FakeClock) {
            super(emptyBook());
        }
        override apply(ops: readonly Op[]): void {
            this.clock.t += S;
            super.apply(ops);
        }
    }

    it("A's frame never arrives; connections 1 and 2 given up by the ack timeout, 3 by silence (180 s); the 4th, silent after its welcome, has a long catch-up to do first: it is kept 8 × 45 s", async () => {
        // the 3rd and 4th connections of A: the open and the welcome arrive, then nothing (no pong, no entry)
        const w = uplinkWorld({ U: 1e12, busy: 2 * S, editor: (clock) => new SlowApply(clock), limits: { CATCHUP_SLICE_MS: 1 }, maxDown: (n) => (n === 3 || n === 4 ? 2 : Infinity) });
        w.a.start();
        w.b!.start();
        for (let i = 0; i < 4; i++) {
            await w.deliver();
            w.clock.advance(S);
        }
        expect(w.aEditor.local(setCell(0, 0, { c: v('m_a') }))).toBe(null);
        for (let n = 1; n <= 1200 && w.created.length < 5; n++) {
            w.clock.advance(S);
            if (n % 2 === 0) w.bEditor.local(setCell(n % 2, (n >> 1) % 2, { c: v(`m_b${n}`) }));
            await w.deliver();
        }
        const lived = w.created.slice(1).map((t, i) => Math.round((t - w.created[i]!) / S));
        // 1: 60 s and a heartbeat; 2: 120 s; 3: silence of 4 × 45 s after a ping; 4: 8 × 45 s, its catch-up included
        expect(lived.length).toBe(4);
        expect(inflightOf(w.a)?.timeouts).toBe(4);
        expect(lived[3]).toBeGreaterThanOrEqual(300);
        w.a.close();
        w.b!.close();
    });
});

/** A hub on memory storage, the testkit's network, sessions on it; ids are the keys (session.r6's world) */
function world(o: { room?: ConstructorParameters<typeof Hub>[0]['room'] } = {}) {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: { clientId: (k) => k, ...o.room }, now: () => clock.t });
    const net = new Net(hub);
    const join = <E extends Editor>(name: string, editor: E, opts: Partial<SessionOptions> = {}) => {
        let n = 0;
        const session = new Session({
            unit: 'doc', editor, connect: net.connector(name), clock, schedule: (fn) => fn(), random: () => 0.5,
            newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0, ...opts,
        });
        const c = { editor, session, resyncs: [] as ResyncInfo[], errors: [] as { code: string; msg: string; fatal: boolean }[], stopped: [] as (Lost & { code: string })[] };
        session.on('resync', (i) => c.resyncs.push(i));
        session.on('error', (e) => c.errors.push(e));
        session.on('stopped', (e) => c.stopped.push(e));
        return c;
    };
    const run = async (ms: number, step = 1000) => {
        for (let t = 0; t < ms; t += step) {
            clock.advance(step);
            await net.settle();
        }
    };
    return { clock, storage, hub, net, join, run };
}

const REPLACED = JSON.stringify({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false });

describe('R25P-A3 (RA5) / 07 REQ-C45, REQ-C102: a catch-up that cuts the changeset in flight keeps its count of give-ups', () => {
    it("MAX_OPS_PER_CHANGESET 1: A's removal is never answered and the session gives the connection up; on the next one a catch-up splits it around B's insert: still given up once, so waited for twice as long", async () => {
        const limits = { MAX_OPS_PER_CHANGESET: 1 };
        const w = world({ room: { limits } });
        const a = w.join('a', new ModelEditor(emptyBook()), { limits });
        const b = w.join('b', new ModelEditor(emptyBook()), { limits });
        a.session.start();
        b.session.start();
        await w.net.settle();
        const first = w.net.live('a')[0]!;
        // what A writes on its first connection from now on never arrives; its second one is held from its welcome on
        const held = new Set<Link>([first]);
        let welcomedAt: number | null = null;
        let splitTimeouts: number | undefined;
        w.net.onDown = (link, raw) => {
            if (link.name === 'a' && link !== first && welcomedAt === null && raw.startsWith('{"type":"welcome"')) {
                welcomedAt = w.clock.t;
                held.add(link);
            }
        };
        const step = async () => {
            w.clock.advance(S);
            for (let g = 0; g < 100; g++) {
                let moved = false;
                for (const link of [...w.net.links]) {
                    while (await w.net.stepDown(link)) moved = true;
                    while (!held.has(link) && (await w.net.stepUp(link))) moved = true;
                }
                if (!moved) break;
            }
            if (welcomedAt !== null && splitTimeouts === undefined) splitTimeouts = inflightOf(a.session)?.timeouts;
        };
        expect(a.editor.local({ t: 'rows.remove', sheet: 's1', at: 2, n: 4 })).toBe(null);
        expect(b.editor.local({ t: 'rows.insert', sheet: 's1', at: 4, n: 1 })).toBe(null);
        for (let i = 0; i < 200 && welcomedAt === null; i++) await step();
        expect(welcomedAt).not.toBe(null);
        // the catch-up cut it: the rest waits in the buffer, the head is resent under the same seq
        expect(splitTimeouts).toBe(1);
        expect(inflightOf(a.session)?.seq).toBe(1);
        const second = w.net.links.filter((l) => l.name === 'a')[1]!;
        for (let i = 0; i < 300 && second.alive; i++) await step();
        // a changeset given up once is waited for 120 s, and silence 90 s after a ping: not 60 s, 45 s
        expect((w.clock.t - welcomedAt!) / S).toBeGreaterThanOrEqual(90);
        // the third connection carries both parts: the removal was cut in two
        for (let i = 0; i < 60; i++) await step();
        const room = (await w.hub.peek('doc'))!;
        expect(room.entries().map((e) => `${e.client}:${e.ops.map((op) => op.t).join('+')}`)).toEqual(['b:rows.insert', 'a:rows.remove', 'a:rows.remove']);
        expect([a.resyncs, b.resyncs]).toEqual([[], []]);
        a.session.close();
        b.session.close();
    });
});

describe('R25P-B3 / 07 REQ-C66, §1.2, REQ-C65, REQ-C69: reviewer B\'s survivors', () => {
    it("SB1969 / REQ-C66: a key generator that throws at the renewal a REPLACED forces stops the session (CLIENT_ID, fatal) and reports the edit in flight", async () => {
        const w = world();
        let calls = 0;
        const editor = new ModelEditor(emptyBook());
        const a = w.join('A', editor, {
            newKey: () => {
                if (calls++ === 0) return 'A';
                throw new Error('no more keys');
            },
        });
        a.session.start();
        await w.run(4 * S);
        expect(editor.local(setCell(0, 0, { c: v('m_x') }))).toBe(null);
        w.net.live('A')[0]!.down.push({ kind: 'frame', raw: REPLACED });
        await w.run(6 * S);
        expect(a.session.phase).toBe('closed');
        expect(a.errors.filter((e) => e.fatal).map((e) => `${e.code}: ${e.msg}`)).toEqual(['CLIENT_ID: could not make a new key: newKey threw no more keys']);
        expect(a.stopped.map((s) => [s.code, JSON.stringify([...s.discarded, ...s.uncertain]).includes('m_x')])).toEqual([['CLIENT_ID', true]]);
    });

    it("SB1973 / 07 §1.2: right after a REPLACED renewed the key, clientId is '' until the next welcome", async () => {
        const w = world();
        const a = w.join('A', new ModelEditor(emptyBook()));
        a.session.start();
        await w.run(6 * S);
        const before = a.session.clientId;
        w.net.live('A')[0]!.handlers.message(REPLACED);
        const during = a.session.clientId;
        await w.run(8 * S);
        expect([before, during, a.session.clientId]).toEqual(['A', '', 'A#2']);
    });

    it("SE2202 / 07 §1.2: `user` is the user of the latest welcome", async () => {
        const w = world();
        const a = w.join('A', new ModelEditor(emptyBook()));
        a.session.start();
        await w.run(6 * S);
        const welcomes = w.net.links.flatMap((l) => l.seen.down).filter((raw) => raw.startsWith('{"type":"welcome"')).map((raw) => (JSON.parse(raw) as { user: string }).user);
        expect(welcomes).toEqual(['anonymous']);
        expect(a.session.user).toBe('anonymous');
    });

    it("SC2470 / REQ-C65: an editor whose digest throws at a check: reloaded as capture-failed, and the detail names what it threw", async () => {
        class Throwing extends ModelEditor {
            throwing = false;
            override digest(): string {
                if (this.throwing) throw new Error('digest boom');
                return super.digest();
            }
        }
        const w = world();
        const editor = new Throwing(emptyBook());
        const a = w.join('A', editor);
        a.session.start();
        await w.run(8 * S);
        editor.throwing = true;
        w.net.live('A')[0]!.handlers.message(JSON.stringify({ type: 'check', rev: a.session.revision, digest: 'whatever' }));
        await w.run(6 * S);
        expect(a.resyncs[0]?.reason).toBe('capture-failed');
        expect(a.resyncs[0]?.detail).toMatch(/could not give its digest: .*digest boom/);
    });

    it("SD1231 / REQ-C69: a flush that fails with something in `captured` that is no operation: CAPTURE_FAILED names the first such element", async () => {
        class Failing extends ModelEditor {
            armed = false;
            override flush(final?: boolean): Op[] {
                if (this.armed && !final) {
                    this.armed = false;
                    const ops = super.flush(false);
                    throw Object.assign(new Error('flush failed half way'), { captured: [...ops, 5, 'x'] });
                }
                return super.flush(final);
            }
        }
        const w = world();
        const editor = new Failing(emptyBook());
        const a = w.join('A', editor);
        a.session.start();
        await w.run(6 * S);
        editor.armed = true;
        expect(editor.local(setCell(0, 0, { c: v('m_x') }))).toBe(null);
        await w.run(8 * S);
        const texts = a.errors.filter((e) => e.code === 'CAPTURE_FAILED').map((e) => e.msg);
        expect(texts.length).toBeGreaterThan(0);
        for (const t of texts) expect(t).toMatch(/\(2 of what it captured is no operation; the first: captured\[1\]: /);
    });
});
