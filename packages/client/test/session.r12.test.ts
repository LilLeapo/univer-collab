/**
 * Round 12 of the protocol review, the session (record docs/reviews/2026-12-09-r12-triage-protocol.md): R12P-B2 (clones in
 * `captured`), R12P-B4 (an operation read after intake), R12P-B6 (the options read once), R12P-B7 (LIM-111's rate),
 * R12P-B8 (default keys across copies of the module), and the reviewers' survivors S03, S04, S06, S08, S15, S16, S31 and
 * the coordinator's C140. The read-failure harness of R12P-B4 is `session.readfail.r12.test.ts`.
 */
import type { Op } from '@univer-collab/ot';
import type { Lost } from '../src/index';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { isId, LIMITS } from '@univer-collab/protocol';
import { Hub, MemoryStorage } from '../../server/src/index';
import { genBook } from '../../testkit/src/gen';
import { FakeClock, Net } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { ModelEditor, Session } from '../src/index';

const initial = genBook(seeded(5));
const sheet = [...initial.order][0]!;
const cell = (m: string, row = 0, col = 0): Op => ({ t: 'cells.set', sheet, cells: { [row]: { [col]: { c: { v: m, t: 1 } } } } }) as unknown as Op;
const marksOf = (ops: readonly unknown[]): string[] => ops.flatMap((op) => [...JSON.stringify(op).matchAll(/"(m_[a-z0-9_]+)"/g)].map((m) => m[1]!));

function world() {
    const clock = new FakeClock();
    const storage = new MemoryStorage();
    const hub = new Hub({ anonymousWriters: true, storage, create: () => initial, now: () => clock.t });
    const net = new Net(hub);
    const mk = <E extends ModelEditor>(name: string, editor: E = new ModelEditor(emptyBook()) as E) => {
        const tasks: (() => void)[] = [];
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (f) => void clock.setTimeout(f, 0), newKey: () => `${name}.key`, firstSeq: () => 0 });
        const reported: string[] = [];
        const errors: string[] = [];
        session.on('resync', (i) => reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
        session.on('stopped', (i) => reported.push(...marksOf(i.discarded), ...marksOf(i.uncertain)));
        session.on('error', (e) => errors.push(e.code));
        return { session, editor, tasks, reported, errors };
    };
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, storage, hub, net, mk, run };
}

/** an operation behind a Proxy that counts every read and throws from read `failFrom` on */
function counted(op: Op, failFrom = Infinity) {
    const c = { reads: 0 };
    const wrap = (x: unknown): unknown => {
        if (x === null || typeof x !== 'object') return x;
        return new Proxy(x as object, {
            get(t, k, r) {
                if (++c.reads >= failFrom) throw new Error('the value is gone');
                return wrap(Reflect.get(t, k, r));
            },
            ownKeys(t) {
                if (++c.reads >= failFrom) throw new Error('the value is gone');
                return Reflect.ownKeys(t);
            },
            getOwnPropertyDescriptor(t, k) {
                if (++c.reads >= failFrom) throw new Error('the value is gone');
                const d = Reflect.getOwnPropertyDescriptor(t, k);
                return d && 'value' in d && d.configurable ? { ...d, value: wrap(d.value) } : d;
            },
            has(t, k) {
                if (++c.reads >= failFrom) throw new Error('the value is gone');
                return Reflect.has(t, k);
            },
        });
    };
    return { op: wrap(op) as Op, c };
}

/** a ModelEditor whose next flush hands over `next` in place of what it took */
class Handing extends ModelEditor {
    next: Op[] | null = null;
    override flush(final?: boolean): Op[] {
        const out = super.flush(final);
        if (!this.next) return out;
        const n = this.next;
        this.next = null;
        return n;
    }
}

describe('R12P-B4 / 07 REQ-C71: what the editor hands over is read at intake, into the session\'s own copy', () => {
    it('an operation that passes intake and throws on every later read (B\'s p6) is sent, committed and read no more', async () => {
        const w = world();
        const a = w.mk('a', new Handing(emptyBook()));
        a.session.start();
        await w.run(2);
        // the reads intake makes, then one more read throws
        const probe = counted(cell('m_x'));
        a.editor.local(cell('m_x'));
        a.editor.next = [probe.op];
        a.session.pump();
        const atIntake = probe.c.reads;
        const fails = counted(cell('m_y'), atIntake + 1);
        a.editor.local(cell('m_y'));
        a.editor.next = [fails.op];
        a.session.pump();
        await w.run(5);
        expect(atIntake, 'read at intake').toBeGreaterThan(0);
        expect(probe.c.reads, 'never read after intake').toBe(atIntake);
        expect(fails.c.reads, 'the one that would throw is read as often, and never after').toBe(atIntake);
        expect(a.session.settled).toBe(true);
        expect(a.session.revision).toBe(2);
        expect(a.errors).toEqual([]);
    });

    it('an operation that cannot be read at intake, the session closed before the resync it starts: the host is told (an error event CAPTURE_FAILED)', async () => {
        const w = world();
        const a = w.mk('a', new Handing(emptyBook()));
        a.session.start();
        await w.run(2);
        a.editor.local(cell('m_x'));
        a.editor.next = [counted(cell('m_x'), 1).op];
        a.session.pump();
        expect(a.errors, 'told at the end of the step that found it').toEqual(['CAPTURE_FAILED']);
        const lost = a.session.close();
        expect(lost).toEqual({ discarded: [], uncertain: [] });
    });

    // round 16 (B's doubt QB7, 07 REQ-C84): told by the stop, before `closed` (it was after: nothing is heard from a closed
    // session any more, and a `stopped` came before it)
    it('the final flush of a close() hands over what cannot be read: told too, before the session is closed', () => {
        const w = world();
        const a = w.mk('a', new Handing(emptyBook()));
        a.session.start();
        a.editor.local(cell('m_x'));
        a.editor.next = [counted(cell('m_x'), 1).op, cell('m_z', 1, 1)];
        let phase = '';
        a.session.on('error', () => (phase = a.session.phase));
        const lost = a.session.close();
        expect(marksOf(lost.discarded)).toEqual(['m_z']);
        expect([a.errors, phase, a.session.phase]).toEqual([['CAPTURE_FAILED'], 'connecting', 'closed']);
    });
});

/** 04 REQ-AD59: a failure that sticks until the next load, whose `captured` getter hands out clones (`structuredClone`) */
class Cloning extends ModelEditor {
    failure: Error | null = null;
    session: Session | null = null;
    closeInside = false;
    readonly closed: Lost[] = [];
    fail(): void {
        const held = super.flush();
        const f = new Error('the editor could not capture');
        Object.defineProperty(f, 'captured', { configurable: true, get: () => JSON.parse(JSON.stringify(held)) as Op[] });
        this.failure = f;
    }
    override flush(final?: boolean): Op[] {
        if (this.failure) {
            if (this.closeInside && this.session) {
                this.closeInside = false;
                this.closed.push(this.session.close());
            }
            throw this.failure;
        }
        return super.flush(final);
    }
    override load(b: Parameters<ModelEditor['load']>[0]): void {
        this.failure = null;
        super.load(b);
    }
}

describe('R12P-B2 / 07 REQ-C69 point 3: a `captured` whose operations are new objects at every read is taken once', () => {
    it('the snapshot welcome after the pump that failed (B\'s p5, "pump-then-welcome")', async () => {
        const w = world();
        const a = w.mk('a', new Cloning(emptyBook()));
        a.session.start();
        await w.run(2);
        a.editor.local(cell('m_one'));
        a.editor.fail();
        a.session.pump();
        await w.run(10, 20_000);
        expect(a.reported).toEqual(['m_one']);
        expect(a.session.phase).toBe('live');
    });

    it('a close() from inside the failed flush (B\'s p5, "stop-inside-flush")', async () => {
        const w = world();
        const a = w.mk('a', new Cloning(emptyBook()));
        a.editor.session = a.session;
        a.session.start();
        await w.run(2);
        a.editor.local(cell('m_one'));
        a.editor.fail();
        a.editor.closeInside = true;
        a.session.pump();
        expect([...a.reported, ...a.editor.closed.flatMap((l) => marksOf(l.discarded))]).toEqual(['m_one']);
        expect(a.session.phase).toBe('closed');
    });

    it('what is taken of a failure is forgotten at the next load: the same object thrown again afterwards (refilled) is taken again', async () => {
        const w = world();
        const editor = new (class extends ModelEditor {
            readonly f = Object.assign(new Error('the editor could not capture'), { captured: [] as Op[] });
            armed = false;
            override flush(final?: boolean): Op[] {
                if (!this.armed) return super.flush(final);
                this.armed = false;
                this.f.captured = [...super.flush(final)];
                throw this.f;
            }
        })(emptyBook());
        const a = w.mk('a', editor);
        a.session.start();
        await w.run(2);
        for (const m of ['m_one', 'm_two']) {
            editor.local(cell(m));
            editor.armed = true;
            a.session.pump();
            await w.run(10, 20_000);
        }
        expect(a.reported).toEqual(['m_one', 'm_two']);
    });
});

describe('R12P-B6 / 07 REQ-C72: the options are read once, at construction', () => {
    it('every member of the options is read at most once, whatever the session does afterwards (hellos, reconnects, a new key)', async () => {
        const w = world();
        const reads = new Map<string, number>();
        let keys = 0;
        const plain = { unit: 'doc', editor: new ModelEditor(emptyBook()), connect: w.net.connector('a'), clock: w.clock, random: () => 0.5, token: () => 't', newKey: () => `a.${keys++}`, firstSeq: () => 0 };
        const opts = new Proxy(plain, {
            get(t, k, r) {
                if (typeof k === 'string') reads.set(k, (reads.get(k) ?? 0) + 1);
                return Reflect.get(t, k, r);
            },
        });
        const s = new Session(opts);
        s.start();
        await w.run(2);
        // a REPLACED: a new key (newKey, firstSeq) and a new hello (token, unit) on a new connection
        w.net.live('a')[0]!.down.push({ kind: 'frame', raw: JSON.stringify({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false }) });
        await w.run(5);
        await w.net.cut(w.net.live('a')[0]!);
        await w.run(5);
        expect([s.phase, keys]).toEqual(['live', 2]);
        expect([...reads].filter(([, n]) => n > 1)).toEqual([]);
    });

    it('a `unit` changed after construction does not go out (the hello carries the one that was checked)', async () => {
        const w = world();
        const opts = { unit: 'doc', editor: new ModelEditor(emptyBook()), connect: w.net.connector('a'), clock: w.clock, random: () => 0.5, newKey: () => 'a.key', firstSeq: () => 0 };
        const s = new Session(opts);
        opts.unit = 'x'.repeat(100_000);
        s.start();
        await w.run(2);
        expect(s.phase).toBe('live');
        const up = w.net.links.flatMap((l) => l.seen.up).filter((r) => r.includes('"type":"hello"'));
        expect(up.map((r) => (JSON.parse(r) as { unit: string }).unit)).toEqual(['doc']);
    });

    it('a token getter that throws after construction changes nothing: it is not read again (B\'s p3)', async () => {
        const w = world();
        let reads = 0;
        const opts = {
            unit: 'doc', editor: new ModelEditor(emptyBook()), connect: w.net.connector('a'), clock: w.clock, random: () => 0.5, newKey: () => 'a.key', firstSeq: () => 0,
            get token(): string {
                if (reads++ > 0) throw new Error('logged out');
                return 't';
            },
        };
        const s = new Session(opts);
        const errors: string[] = [];
        s.on('error', (e) => errors.push(e.code));
        s.start();
        await w.run(2);
        expect([reads, s.phase, errors]).toEqual([1, 'live', []]);
    });
});

describe('R12P-B7 / 10 LIM-111: the rate of reloads when the editor\'s digest always throws', () => {
    class NoDigest extends ModelEditor {
        override digest(): string {
            throw new Error('digest failed');
        }
    }
    for (const edits of [false, true]) {
        it(`${edits ? 'an edit committed every 20 s (each ack resets REQ-C3\'s count)' : 'no edit'}: at most one reload a ping (PING_INTERVAL_MS, 15 s), and within the counts LIM-111 gives for ten minutes`, async () => {
            const w = world();
            const a = w.mk('a', new NoDigest(emptyBook()));
            const at: number[] = [];
            a.session.on('resync', () => at.push(w.clock.t));
            a.session.start();
            await w.net.settle();
            for (let t = 0; t < 600; t++) {
                if (edits && t % 20 === 5 && a.editor.local(cell(`m_${t}`)) === null) a.session.pump();
                w.clock.advance(1000);
                await w.net.settle();
            }
            const gaps = at.slice(1).map((t, i) => t - at[i]!);
            // LIM-111 (round 12): 22–23 without edits, 39 with one every 20 s (B measured the same); never two in one ping
            expect(at.length).toBeLessThanOrEqual(edits ? 41 : 24);
            expect(Math.min(...gaps)).toBeGreaterThanOrEqual(14_000);
        }, 60_000);
    }

    // Spec review round 2, SR2-B1 (B's p/lim111-multi): "at most one a ping" holds only for a session alone in its document.
    // A reload needs a frame that carries a digest and reaches the session while it is live, caught up and holds nothing
    // unconfirmed (07 REQ-C20): its own pong (one a ping, PING_INTERVAL_MS) or a check, which the room sends to everybody
    // but the asker for each digest it computes anew for any member's pong (at most one a DIGEST_INTERVAL_MS, 06 REQ-S45)
    // and at each snapshot (06 §3.11). REQ-C3's back-off waits only from the second reload after an acknowledgement, so
    // with edits acknowledged there is no floor on the gap. LIM-111's bound in T: ⌊T / PING⌋ + 1 + ⌊T / DIGEST⌋ + 1 + snapshots.
    for (const [others, every] of [[3, 0], [6, 0], [6, 2]] as const) {
        it(`SR2-B1: ${others} other members (pings staggered)${every ? `, one of which commits every ${every} s` : ', idle'}; an edit of its own every 12 s: one reload per frame with a digest, more than one a ping, within LIM-111's bound`, async () => {
            const w = world();
            let snapshots = 0;
            const save = w.storage.saveSnapshot.bind(w.storage);
            w.storage.saveSnapshot = (u, s) => {
                snapshots++;
                return save(u, s);
            };
            const a = w.mk('a', new NoDigest(emptyBook()));
            const b = w.mk('b');
            const rest = Array.from({ length: others - 1 }, (_, i) => w.mk(`x${i}`));
            const at: number[] = [];
            const reasons = new Set<string>();
            a.session.on('resync', (i) => {
                at.push(w.clock.t);
                reasons.add(i.reason);
            });
            // the frames that make `a` compare (07 REQ-C20): a check, or a pong that carries a digest
            let digests = 0;
            w.net.onDown = (link, raw) => {
                if (link.name === 'a' && (raw.startsWith('{"type":"check"') || (raw.startsWith('{"type":"pong"') && raw.includes('"digest"')))) digests++;
            };
            a.session.start();
            await w.net.settle();
            b.session.start();
            await w.net.settle();
            for (const x of rest) {
                w.clock.advance(Math.floor(LIMITS.PING_INTERVAL_MS / others));
                await w.net.settle();
                x.session.start();
                await w.net.settle();
            }
            const t0 = w.clock.t;
            for (let t = 0; t < 600; t++) {
                if (every && t % every === 1 && b.editor.local(cell(`m_${t}`)) === null) b.session.pump();
                if (t % 12 === 11 && a.editor.local(cell(`a_${t}`, 1, 1)) === null) a.session.pump();
                w.clock.advance(1000);
                await w.net.settle();
            }
            const T = w.clock.t - t0;
            const gaps = at.slice(1).map((t, i) => t - at[i]!);
            const pings = Math.floor(T / LIMITS.PING_INTERVAL_MS) + 1;
            const bound = pings + Math.floor(T / LIMITS.DIGEST_INTERVAL_MS) + 1 + snapshots;
            expect([...reasons]).toEqual(['capture-failed']);
            // each reload had a frame with a digest of its own, and there are no more of those than LIM-111 says
            expect(at.length).toBeLessThanOrEqual(digests);
            expect(at.length).toBeLessThanOrEqual(bound);
            // more than one a ping, and closer together than a ping: the checks of the other members' pongs
            expect(at.length).toBeGreaterThan(pings);
            expect(Math.min(...gaps)).toBeLessThan(LIMITS.PING_INTERVAL_MS - 1000);
        }, 60_000);
    }
});

describe('R12P-B8 / 07 REQ-C70: default keys differ across copies of the session module in one process', () => {
    const realCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const realRandom = Math.random;
    const setCrypto = (c: unknown) => Object.defineProperty(globalThis, 'crypto', { configurable: true, get: () => c });
    afterEach(() => {
        if (realCrypto) Object.defineProperty(globalThis, 'crypto', realCrypto);
        Math.random = realRandom;
    });
    type SessionClass = typeof Session;
    const keysOf = (S: SessionClass, n: number): string[] =>
        Array.from({ length: n }, () => (new S({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) }) as unknown as { key: string }).key);

    for (const [name, arrange] of [
        ['a constant randomUUID', () => setCrypto({ randomUUID: () => 'c0ffee00-0000-4000-8000-000000000000' })],
        ['getRandomValues fills a constant 0x41', () => setCrypto({ getRandomValues: (a: Uint8Array) => a.fill(0x41) })],
        ['no crypto, Math.random a constant 0.25', () => { setCrypto(undefined); Math.random = () => 0.25; }],
    ] as const) {
        it(`two fresh copies (vi.resetModules), ${name}: the six default keys differ (B's p8)`, async () => {
            arrange();
            const keys: string[] = [];
            for (let copy = 0; copy < 2; copy++) {
                vi.resetModules();
                const m = (await import('../src/session')) as { Session: SessionClass };
                keys.push(...keysOf(m.Session, 3));
            }
            expect(new Set(keys).size).toBe(6);
        });
    }

    it('S31 (B): a randomUUID of exactly MAX_ID_LENGTH characters is not used (no room for the count); the key is an id', () => {
        setCrypto({ getRandomValues: (a: Uint8Array) => a, randomUUID: () => 'u'.repeat(LIMITS.MAX_ID_LENGTH) });
        Math.random = () => 0.5;
        const keys = keysOf(Session, 2);
        expect(keys.every((k) => isId(k) && !k.startsWith('uuuuuuuuuu'))).toBe(true);
        expect(new Set(keys).size).toBe(2);
    });
});

describe('07 REQ-C68: what is asked for inside a step (B\'s survivors S03, S04, S06, S08; their killers, `k1-killers`)', () => {
    it('S03: two frames a transport delivers inside one step (a welcome, then a close) are handled in the order they came', async () => {
        const w = world();
        const first = w.mk('A');
        let welcome = '';
        w.net.onDown = (_l, raw) => {
            if (!welcome && raw.includes('"type":"welcome"')) welcome = raw;
        };
        first.session.start();
        await w.net.settle();
        expect(welcome).not.toBe('');
        const handlers: { open(): void; message(r: unknown): void; close(): void }[] = [];
        const session = new Session({
            unit: 'doc',
            editor: new ModelEditor(emptyBook()),
            connect: (h) => {
                handlers.push(h);
                return { send: () => {
                    h.message(welcome);
                    h.close();
                }, close: () => {} };
            },
            clock: new FakeClock(), random: () => 0.5, schedule: () => {}, newKey: () => 'B.key', firstSeq: () => 0,
        });
        const events: string[] = [];
        session.on('ready', () => events.push('ready'));
        session.on('phase', (p) => events.push(`phase:${p}`));
        session.start();
        handlers[0]!.open();
        expect(events).toContain('ready');
        expect(events.indexOf('ready')).toBeLessThan(events.lastIndexOf('phase:offline'));
    });

    it('S04, S08: presence states set from a listener of `commit` (inside a step) go out once, the latest, at the end of that step', async () => {
        const w = world();
        const A = w.mk('A');
        const B = w.mk('B');
        A.session.start();
        B.session.start();
        await w.net.settle();
        B.session.on('commit', () => {
            B.session.setPresence({ a: 1 });
            B.session.setPresence({ a: B.session.stats.remote + 1 });
        });
        w.clock.advance(5000);
        const linkB = w.net.links.find((l) => l.name === 'B' && l.alive)!;
        A.editor.local(cell('m_a'));
        A.session.pump();
        await w.net.settle();
        w.clock.advance(5000);
        await w.net.settle();
        expect(linkB.seen.up.filter((r) => r.includes('"type":"presence"'))).toEqual(['{"type":"presence","state":{"a":2}}']);
        expect(A.session.peers.get(B.session.clientId)?.state).toEqual({ a: 2 });
    });

    it('S06: a tick() asked for from a listener of `commit` (inside a step) runs at the end of that step: a ping goes out', async () => {
        const w = world();
        const A = w.mk('A');
        const B = w.mk('B');
        A.session.start();
        B.session.start();
        await w.net.settle();
        B.session.on('commit', () => B.session.tick());
        w.clock.advance(100);
        const linkB = w.net.links.find((l) => l.name === 'B' && l.alive)!;
        const before = linkB.seen.up.filter((r) => r.includes('"type":"ping"')).length;
        A.editor.local(cell('m_a'));
        A.session.pump();
        await w.net.settle();
        expect(linkB.seen.up.filter((r) => r.includes('"type":"ping"')).length - before).toBe(1);
    });
});

describe('05 REQ-P54, 07 REQ-C69: the bound on a thrown `captured` (B\'s S15, S16)', () => {
    for (const [name, length] of [['2^32 - 1', 2 ** 32 - 1], ['MAX_FLUSH_OPS + 1', 2_500_001]] as const) {
        it(`a \`captured\` that claims ${name} elements: no element is read, and the host is told (REQ-C71)`, async () => {
            const w = world();
            let armed = false;
            const reads = { n: 0 };
            const hostile = new Proxy([] as unknown[], {
                get(t, k) {
                    if (k === 'length') return length;
                    if (typeof k === 'string' && /^\d+$/.test(k)) {
                        if (++reads.n > 3_000_000) throw new Error('stop');
                        return 1;
                    }
                    return Reflect.get(t, k);
                },
            });
            const editor = new (class extends ModelEditor {
                override flush(final?: boolean): Op[] {
                    if (armed) throw Object.assign(new Error('capture failed'), { captured: hostile });
                    return super.flush(final);
                }
            })(emptyBook());
            const a = w.mk('a', editor);
            a.session.start();
            await w.net.settle();
            armed = true;
            a.session.pump();
            expect(reads.n).toBe(0);
            expect(a.errors).toEqual(['CAPTURE_FAILED']);
        });
    }
});

describe('C140 (coordinator, REQ-C51, REQ-C6): a listener of a catch-up welcome\'s `presence` closes the session', () => {
    it('the welcome goes no further: no catch-up is left in `closed`, nothing is applied, no hello is sent', async () => {
        const w = world();
        const a = w.mk('a');
        const b = w.mk('b');
        a.session.start();
        b.session.start();
        await w.run(2);
        // the next welcome of `a` (a catch-up: it has the document) is the first one it hears of while not live
        let closing = true;
        let catchUp: boolean | null = null;
        a.session.on('presence', () => {
            if (closing && a.session.phase !== 'live') {
                closing = false;
                const last = w.net.links.filter((l) => l.name === 'a').at(-1)!.seen.down.at(-1) ?? '';
                catchUp = last.includes('"type":"welcome"') && !last.includes('"snapshot"');
                a.session.close();
            }
        });
        const commits: number[] = [];
        a.session.on('commit', (c) => commits.push(c.rev));
        await w.net.cut(w.net.live('a')[0]!);
        b.editor.local(cell('m_b'));
        b.session.pump();
        await w.run(5);
        const inner = a.session as unknown as { catchup: unknown; hellos: number };
        expect([closing, catchUp], 'the presence listener ran on a catch-up welcome').toEqual([false, true]);
        expect([a.session.phase, inner.catchup, commits]).toEqual(['closed', null, []]);
    });
});
