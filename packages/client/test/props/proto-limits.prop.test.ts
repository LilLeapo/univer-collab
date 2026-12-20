/**
 * Families option-validation (R16P-A2, R7SB-3), limits (R1P-32), clock (R3P-5) and hash-flooding (R8-SEED) of the
 * protocol batch: the limits each end works with are the ones the spec gives, whatever the host passes, and agree with
 * each other.
 *
 * - LM1, 06 REQ-S178 / REQ-S55 / 07 REQ-C82 / REQ-C61 (R16P-A2): a hub takes `room.limits.APPEND_WAITER_MS` exactly when it
 *   is left out or a whole number of at least 2 × RECONNECT_MOST_MS (REQ-S178's words otherwise), and its rooms then work
 *   with it, or with the default 60 000; a session takes `backoff.maxMs` exactly from 1 000 to RECONNECT_MOST_MS (REQ-C82's
 *   words otherwise), and every reconnect delay it then takes, with any random draws, plus RECONNECT_MOST_MS for the
 *   connection and hello, fits in the turn of every hub that took its options.
 * - LM2, 06 REQ-S55 / 05 §11 / 07 REQ-C56 (R7SB-3): a limit given as `undefined`, with any others given as `undefined`, is
 *   the default, at each end: the session's ACK_TIMEOUT_MS (the connection given up at the first tick after 60 s, not
 *   before), a room's MAX_OPS_PER_CHANGESET (2 000 operations taken, 2 001 refused TOO_LARGE), a hub's ledger's
 *   APPEND_RETRY_MS (a changeset whose append failed waits 1 000 ms).
 * - LM3, 07 REQ-C37 / 06 §2.1 / 05 REQ-P14 point 5 (R3P-5): with the default clocks, a wall clock (`Date.now`) set back,
 *   ahead or stopped changes nothing: a session's ping is given up once PING_TIMEOUT_MS passed on the monotonic clock, and
 *   not before; a hub refuses the 21st hello of a connection within HELLO_WINDOW_MS.
 * - LM4, 05 REQ-P45 (R8-SEED): in a process whose salt is 0, or already set, any sequence of `Room.create`, `Room.open`, a
 *   hub's room and `new Session`: once the first of them is built the salt is not 0, and it never changes afterwards.
 * - LM5, 05 REQ-P15 point 2 / REQ-P16 / 06 REQ-S8 / REQ-S6 step 4b / REQ-S43 (R1P-32): a room with small MAX_BEHIND,
 *   SNAPSHOT_EVERY on either side of it and MAX_LOG_CHARS small or not, after commits of any sizes: a hello naming any
 *   earlier revision with its hash is continued (with exactly the entries after it) iff that revision is kept and at most
 *   MAX_BEHIND behind; a submit based there is TOO_OLD iff it is below the kept log, below `forgot`, or more than
 *   MAX_BEHIND behind.
 *
 * Deviations (said so in the record): LM3 replaces `Date.now` for a moment of each run; LM4 sets the salt (`seedIndexKeys`) before
 * each run and puts it back after.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { type Entry, LIMITS, RECONNECT_MOST_MS, type ServerMessage } from '@univer-collab/protocol';
import { emptyBook, indexKeySalt, seedIndexKeys } from '@univer-collab/ot';
import { book, setCell, v } from '../../../ot/test/helpers';
import { type Hub, MemoryStorage, Room } from '../../../server/src/index';
import { flushAll, helloFrame, hubOf, submitFrame, wire } from '../../../server/test/props/hub-world';
import { connOf, hello, submit } from '../../../server/test/props/room-world';
import { ModelEditor } from '../../src/index';
import { cell, Peer } from './proto-peer';
import { RefusingStorage } from './proto-storage';

const SEED = propsSeed(20271311);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
/** 06 REQ-S178: twice the longest back-off */
const WAITER_LEAST = 2 * RECONNECT_MOST_MS;
const said = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const welcomeOf = (frames: readonly ServerMessage[]) => frames.find((f) => f.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }> | undefined;

describe('protocol: the limits each end works with (option-validation, limits, clock, hash-flooding)', () => {
    it('LM1, REQ-S178 / REQ-C82: the hub\'s turn is longer than every back-off a session takes, plus its connection', async () => {
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const W: unknown = pick(r, [undefined, r.int(0, 3 * WAITER_LEAST), WAITER_LEAST - 1, WAITER_LEAST, WAITER_LEAST + 1, RECONNECT_MOST_MS, RECONNECT_MOST_MS + r.int(1, 29_999), 30_000, 60_000.5, Number.NaN, Infinity, '60000', null, 2 ** 53]);
                const hubTakes = W === undefined || (typeof W === 'number' && Number.isSafeInteger(W) && W >= WAITER_LEAST);
                let made: Hub | null = null;
                let threw: unknown = null;
                try {
                    made = hubOf({ storage: new MemoryStorage(), create: () => book(1, 4, 4), room: { limits: { APPEND_WAITER_MS: W as number } } });
                } catch (e) {
                    threw = e;
                }
                let turn = 0;
                try {
                    holds(hubTakes === (made !== null) && (made !== null || (threw instanceof RangeError && threw.message.startsWith(`Hub: room.limits.APPEND_WAITER_MS must be a whole number, ${WAITER_LEAST} or more, got `))), 'REQ-S178,REQ-S55', () => `APPEND_WAITER_MS ${show(W)}: ${made ? 'taken' : said(threw)}`);
                    if (made) {
                        // what its rooms and its ledger work with: the value given, or the default (REQ-S55: 05's table, 60 000)
                        turn = (W as number | undefined) ?? LIMITS.APPEND_WAITER_MS;
                        holds(turn >= WAITER_LEAST && (W !== undefined || turn === 60_000), 'REQ-S178', () => `APPEND_WAITER_MS ${show(W)}: the turn is ${show(turn)}`);
                    }
                } finally {
                    await made?.close();
                }
                // the session's side
                const maxMs: unknown = pick(r, [undefined, 1000, RECONNECT_MOST_MS, r.int(1000, RECONNECT_MOST_MS), RECONNECT_MOST_MS + r.int(1, 3), r.int(RECONNECT_MOST_MS, 2 ** 31 - 1), 999, 60_000, 1000.5, Number.NaN, '30000']);
                const minMs = pick(r, [1, 250, r.int(1, 100_000), r.int(1, 2 ** 31 - 1)]);
                const f = pick(r, [0, 1, 0.5, r.int(0, 1000) / 1000]);
                const sessionTakes = maxMs === undefined || (typeof maxMs === 'number' && Number.isSafeInteger(maxMs) && maxMs >= 1000 && maxMs <= RECONNECT_MOST_MS);
                let peer: Peer | null = null;
                let sthrew: unknown = null;
                try {
                    peer = new Peer({ options: { backoff: maxMs === undefined ? undefined : { minMs, maxMs: maxMs as number }, random: () => f } as never });
                } catch (e) {
                    sthrew = e;
                }
                try {
                    holds(sessionTakes === (peer !== null) && (peer !== null || (sthrew instanceof RangeError && sthrew.message.startsWith(`Session: backoff.maxMs must be a whole number from 1000 to ${RECONNECT_MOST_MS}, got `))), 'REQ-C82,REQ-C61', () => `backoff.maxMs ${show(maxMs)}: ${peer ? 'taken' : said(sthrew)}`);
                    if (!peer) return;
                    peer.session.start();
                    for (let i = 0; i < 6; i++) {
                        const n = peer.links.length;
                        const from = peer.clock.t;
                        let at: number | null = null;
                        peer.drop();
                        peer.clock.advance(Math.max(RECONNECT_MOST_MS, typeof maxMs === 'number' && maxMs < 2 ** 31 ? maxMs : 0) + 1, () => {
                            if (at === null && peer!.links.length > n) at = peer!.clock.t;
                        });
                        if (at === null && peer.links.length > n) at = from;
                        const delay = at === null ? Infinity : at - from;
                        holds(delay <= RECONNECT_MOST_MS && (!made || delay + RECONNECT_MOST_MS <= turn), 'REQ-C82,REQ-S178', () => `backoff ${show({ minMs, maxMs })}, draw ${f}: reconnect ${i + 1} after ${delay} ms${made ? `, the hub's turn ${turn} ms` : ''}`);
                    }
                } finally {
                    peer?.end();
                }
            }),
        );
    });

    it('LM2, REQ-S55 / REQ-C56: a limit given as undefined is the default, at every end', async () => {
        const SESSION_NAMES = ['MAX_OPS_PER_CHANGESET', 'MAX_CHANGESET_CHARS', 'MAX_CELLS_PER_CHANGESET', 'MAX_FRAME_CHARS', 'PING_INTERVAL_MS', 'PING_TIMEOUT_MS', 'CATCHUP_SLICE_WORK', 'CATCHUP_SLICE_MS', 'PRESENCE_INTERVAL_MS', 'MAX_PRESENCE_CHARS'];
        const ROOM_NAMES = Object.keys(LIMITS);
        const undefs = (r: Rng, names: readonly string[], must: string): Record<string, undefined> => {
            const out: Record<string, undefined> = { [must]: undefined };
            for (const n of names) if (pick(r, [true, false, false])) out[n] = undefined;
            return out;
        };
        await checkAsync(
            SEED + 1,
            40,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const where = pick(r, ['session', 'room', 'hub'] as const);
                if (where === 'session') {
                    const limits = undefs(r, SESSION_NAMES, 'ACK_TIMEOUT_MS');
                    let peer: Peer | null = null;
                    try {
                        try {
                            peer = new Peer({ editor: new ModelEditor(emptyBook()), limits: limits as never });
                        } catch (e) {
                            holds(false, 'REQ-C56', () => `limits ${show(Object.keys(limits))} as undefined: new Session threw ${said(e)}`);
                        }
                        const p = peer!;
                        p.live();
                        (p.editor as ModelEditor).local(cell(1, 1, 'x'));
                        p.session.pump();
                        const link = p.link!;
                        const sentAt = p.clock.t;
                        /** what `f` makes the session send: its pings are answered */
                        const answered = (f: () => void): void => {
                            const seen = link.sent.length;
                            f();
                            for (const raw of link.sent.slice(seen)) if (raw.startsWith('{"type":"ping"')) p.deliver({ type: 'pong', t: 0 });
                        };
                        // the server answers pings, never the submit; a host's tick now and then
                        for (const until of [r.int(1, LIMITS.ACK_TIMEOUT_MS - 1), LIMITS.ACK_TIMEOUT_MS]) {
                            while (p.clock.t < sentAt + until) answered(() => p.clock.advance(Math.min(1000, sentAt + until - p.clock.t)));
                            answered(() => p.session.tick());
                            holds(!link.closed && p.link === link, 'REQ-C12,REQ-C56', () => `limits ${show(Object.keys(limits))} as undefined: given up ${until} ms after the send`);
                        }
                        p.clock.advance(1);
                        p.session.tick();
                        holds(link.closed || p.link !== link, 'REQ-C12,REQ-C56', () => `limits ${show(Object.keys(limits))} as undefined: still held ${p.clock.t - sentAt} ms after the send`);
                    } finally {
                        peer?.end();
                    }
                } else if (where === 'room') {
                    const limits = undefs(r, ROOM_NAMES, 'MAX_OPS_PER_CHANGESET');
                    const room = await Room.create('doc', new MemoryStorage(), book(1, 8, 8), { now: () => 0, limits: limits as never });
                    try {
                        const a = connOf('a', { user: 'a', role: 'writer' }, 'ka');
                        await room.join(a.conn, hello('ka'), a.identity);
                        const many = (n: number, x: string): Op[] => Array.from({ length: n }, (_, i) => setCell(i % 8, Math.floor(i / 8) % 8, { c: v(`${x}${i}`) }));
                        const over = pick(r, [true, false]);
                        const n = over ? LIMITS.MAX_OPS_PER_CHANGESET + r.int(1, 3) : LIMITS.MAX_OPS_PER_CHANGESET - r.int(0, 2);
                        await room.receive(a.conn, submit(1, 0, many(n, 'v')));
                        const answer = a.frames.find((f) => f.type === 'ack' || f.type === 'reject');
                        if (over) holds(answer?.type === 'reject' && answer.code === 'TOO_LARGE' && answer.msg === 'too many operations', 'REQ-S55,REQ-S6', () => `limits ${show(Object.keys(limits))} as undefined: ${n} operations answered ${show(answer)}`);
                        else holds(answer?.type === 'ack', 'REQ-S55,REQ-S6', () => `limits ${show(Object.keys(limits))} as undefined: ${n} operations answered ${show(answer)}`);
                    } finally {
                        await room.close();
                    }
                } else {
                    const limits = undefs(r, ['APPEND_RETRY_MAX_MS', 'MAX_APPEND_FAILURES', 'APPEND_WAITER_MS', 'MAX_BEHIND', 'SNAPSHOT_EVERY'], 'APPEND_RETRY_MS');
                    let t = 5_000_000;
                    const MARK = 'refused';
                    const storage = new RefusingStorage({ now: () => t, mark: MARK, snaps: 'take' });
                    const hub = hubOf({ storage, create: () => book(1, 6, 6), now: () => t, room: { limits: limits as never } });
                    const visit = async (): Promise<boolean> => {
                        const w = wire(hub, `x${t}`);
                        const before = storage.log.filter((e) => e.what === 'fail').length;
                        await w.peer.message(helloFrame('kx', { token: 'x' }));
                        await flushAll(2);
                        const welcome = welcomeOf(w.frames);
                        if (welcome) {
                            await w.peer.message(submitFrame(1, welcome.rev, [cell(1, 1, MARK)]));
                            await flushAll(2);
                        }
                        await w.peer.closed();
                        await flushAll(1);
                        return storage.log.filter((e) => e.what === 'fail').length > before;
                    };
                    try {
                        holds(await visit(), 'generator', () => 'the first submit was not tried');
                        const t0 = t;
                        const early = r.int(1, LIMITS.APPEND_RETRY_MS - 1);
                        t = t0 + early;
                        const tried = await visit();
                        holds(!tried, 'REQ-S55,REQ-S44', () => `limits ${show(Object.keys(limits))} as undefined: tried again ${early} ms after its failure, before ${LIMITS.APPEND_RETRY_MS} ms`);
                        t = t0 + LIMITS.APPEND_RETRY_MS + r.int(0, 50);
                        holds(await visit(), 'REQ-S55,REQ-S44', () => `limits ${show(Object.keys(limits))} as undefined: not tried again ${t - t0} ms after its failure`);
                    } finally {
                        await hub.close();
                    }
                }
            }),
        );
    });

    it('LM3, REQ-C37 / REQ-P14: the default clocks are monotonic: a wall clock set back, ahead or stopped changes nothing', async () => {
        const realNow = Date.now;
        const wall = (mode: 'back' | 'ahead' | 'stopped', d: number): void => {
            const base = realNow();
            Date.now = mode === 'stopped' ? () => base : mode === 'back' ? () => realNow() - d : () => realNow() + d;
        };
        await checkAsync(
            SEED + 2,
            60,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const mode = pick(r, ['back', 'ahead', 'stopped'] as const);
                const d = pick(r, [r.int(1, 1000), r.int(10_001, 3_600_000), r.int(3_600_000, 1e9)]);
                if (pick(r, [true, false])) {
                    // the session, with its default clock
                    const short = pick(r, [true, false]);
                    const timeout = short ? r.int(0, 2) : r.int(20_000, 100_000);
                    const peer = new Peer({ limits: { PING_TIMEOUT_MS: timeout }, options: { clock: undefined } as never });
                    try {
                        peer.live();
                        peer.session.tick();
                        const p0 = performance.now();
                        const link = peer.link!;
                        holds(link.sent.some((s) => s.startsWith('{"type":"ping"')), 'generator', () => 'no ping');
                        try {
                            wall(mode, mode === 'ahead' && !short ? timeout + d : d);
                            if (short) while (performance.now() - p0 <= timeout + 1);
                            peer.session.tick();
                        } finally {
                            Date.now = realNow;
                        }
                        const given = link.closed || peer.link !== link;
                        holds(given === short, 'REQ-C37,REQ-C11', () => `PING_TIMEOUT_MS ${timeout}, the wall clock ${mode} by ${d} ms: ${given ? 'given up' : 'held'} ${(performance.now() - p0).toFixed(1)} ms after the ping`);
                    } finally {
                        Date.now = realNow;
                        peer.end();
                    }
                } else {
                    // the hub, with its default clock: the hello rate (REQ-P14 point 5)
                    const hub = hubOf({ storage: new MemoryStorage(), create: () => book(1, 4, 4) });
                    try {
                        const w = wire(hub, 'a');
                        const step = mode === 'ahead' ? Math.max(d, LIMITS.HELLO_WINDOW_MS + 1) : d;
                        let shift = 0;
                        try {
                            for (let i = 0; i < LIMITS.MAX_HELLOS + 1 && w.closes === 0; i++) {
                                const s = shift;
                                Date.now = mode === 'stopped' ? () => 1e12 : mode === 'back' ? () => realNow() - s : () => realNow() + s;
                                await w.peer.message(helloFrame('ka', { token: 'a' }));
                                await flushAll(1);
                                shift += step;
                            }
                        } finally {
                            Date.now = realNow;
                        }
                        const errors = w.frames.filter((f) => f.type === 'error') as Extract<ServerMessage, { type: 'error' }>[];
                        const welcomes = w.frames.filter((f) => f.type === 'welcome').length;
                        holds(welcomes === LIMITS.MAX_HELLOS && errors.length === 1 && errors[0]!.code === 'PROTOCOL' && errors[0]!.msg === 'too many hellos' && errors[0]!.fatal === false, 'REQ-P14,REQ-C37', () => `the wall clock ${mode} by ${step} ms between hellos: ${welcomes} welcomes, errors ${show(errors)}`);
                        await w.peer.closed();
                        await flushAll(1);
                    } finally {
                        Date.now = realNow;
                        await hub.close();
                    }
                }
            }),
        );
    });

    it('LM4, REQ-P45: the salt is set by the first room or session a process builds, and never changed', async () => {
        const kept = indexKeySalt();
        try {
            await checkAsync(
                SEED + 3,
                120,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const before = pick(r, [0, 0, r.int(1, 2 ** 30 - 1)]);
                    // a stored document to open, made before the salt of the run is set
                    const stored = new MemoryStorage();
                    await (await Room.create('o', stored, book(1, 4, 4), { now: () => 0 })).close();
                    seedIndexKeys(before);
                    const storage = new MemoryStorage();
                    const order: string[] = [];
                    let salt = before;
                    const peers: Peer[] = [];
                    const hubs: Hub[] = [];
                    try {
                        for (let i = r.int(1, 5); i > 0; i--) {
                            const what = pick(r, ['create', 'open', 'hub', 'session'] as const);
                            order.push(what);
                            if (what === 'create') {
                                const room = await Room.create(`d${order.length}`, storage, book(1, 4, 4), { now: () => 0 });
                                await room.close();
                            } else if (what === 'open') {
                                const opened = await Room.open('o', stored, { now: () => 0 });
                                holds(opened !== null, 'generator', () => 'the stored document did not open');
                                await opened?.close();
                            } else if (what === 'hub') {
                                const hub = hubOf({ storage: new MemoryStorage(), create: () => book(1, 4, 4) });
                                hubs.push(hub);
                                const w = wire(hub, 'a');
                                await w.peer.message(helloFrame('ka', { token: 'a' }));
                                await flushAll(2);
                                holds(welcomeOf(w.frames) !== undefined, 'generator', () => `no welcome: ${show(w.frames)}`);
                            } else peers.push(new Peer());
                            const now = indexKeySalt();
                            holds(now !== 0 && (salt === 0 || now === salt), 'REQ-P45', () => `salt ${before} before; after ${order.join(', ')}: ${salt} then ${now}`);
                            salt = now;
                        }
                    } finally {
                        for (const p of peers) p.end();
                        for (const h of hubs) await h.close();
                    }
                }),
            );
        } finally {
            seedIndexKeys(kept);
        }
    });

    it('LM5, REQ-P15 / REQ-S8 / REQ-S6 / REQ-S43: a continuation and a base agree with MAX_BEHIND and the kept log', async () => {
        await checkAsync(
            SEED + 4,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const MAX_BEHIND = r.int(1, 6);
                const SNAPSHOT_EVERY = pick(r, [r.int(1, MAX_BEHIND), r.int(MAX_BEHIND, 16), 200]);
                const MAX_LOG_CHARS = pick(r, [r.int(150, 1500), LIMITS.MAX_LOG_CHARS]);
                const limits = { MAX_BEHIND, SNAPSHOT_EVERY, MAX_LOG_CHARS };
                const name = `MAX_BEHIND ${MAX_BEHIND}, SNAPSHOT_EVERY ${SNAPSHOT_EVERY}, MAX_LOG_CHARS ${MAX_LOG_CHARS}`;
                const room = await Room.create('doc', new MemoryStorage(), book(1, 8, 8), { now: () => 0, limits });
                try {
                    const a = connOf('a', { user: 'a', role: 'writer' }, 'ka');
                    await room.join(a.conn, hello('ka'), a.identity);
                    const w0 = welcomeOf(a.frames)!;
                    const hashes = new Map<number, string>([[w0.rev, w0.h]]);
                    let seq = 0;
                    let head = w0.rev;
                    for (let i = r.int(1, 18); i > 0; i--) {
                        const text = 'x'.repeat(pick(r, [1, r.int(1, 40), r.int(40, 400)]));
                        const ops = [setCell(r.int(0, 3), r.int(0, 3), { c: v(text) })];
                        const s = ++seq;
                        await room.receive(a.conn, submit(s, head, ops));
                        const ack = a.frames.find((f) => f.type === 'ack' && f.seq === s) as Extract<ServerMessage, { type: 'ack' }> | undefined;
                        holds(ack !== undefined, 'generator', () => `${name}: commit ${s} answered ${show(a.frames.at(-1))}`);
                        head = ack!.rev;
                        hashes.set(head, ack!.h);
                    }
                    const kept = room.entries();
                    const floor = kept.length > 0 ? kept[0]!.rev - 1 : head;
                    holds(kept.length === 0 || kept.at(-1)!.rev === head, 'generator', () => `${name}: the kept log ends at ${kept.at(-1)?.rev}, head ${head}`);
                    const b = r.int(0, head);
                    const known = hashes.get(b)!;
                    const h = pick(r, [known, known, 'not this history']);
                    const c = connOf('c', { user: 'c', role: 'writer' }, 'kc');
                    await room.join(c.conn, hello('kc', { have: { rev: b, h } }), c.identity);
                    const wc = welcomeOf(c.frames);
                    holds(wc !== undefined, 'generator', () => `${name}: no welcome for c: ${show(c.frames)}`);
                    const forgot = wc!.forgot;
                    const continued = 'ops' in wc! && wc.ops !== undefined;
                    const wantContinued = h === known && b >= floor && head - b <= MAX_BEHIND;
                    holds(continued === wantContinued, 'REQ-P15,REQ-S8', () => `${name}: head ${head}, kept from ${floor + 1}, a hello at ${b} (${h === known ? 'its hash' : 'another hash'}): ${continued ? 'continued' : 'a snapshot'}`);
                    if (continued) {
                        const revs = (wc as { ops: Entry[] }).ops.map((e) => e.rev);
                        holds(show(revs) === show(Array.from({ length: head - b }, (_, i) => b + 1 + i)), 'REQ-P15', () => `${name}: the continuation from ${b} has ${show(revs)}`);
                    }
                    // a submit based at b, on a cell nobody wrote
                    await room.receive(a.conn, submit(++seq, b, [setCell(7, 7, { c: v('late') })]));
                    const answer = a.frames.filter((f) => (f.type === 'ack' || f.type === 'reject') && f.seq === seq).at(-1) as Extract<ServerMessage, { type: 'ack' | 'reject' }> | undefined;
                    const tooOld = b < floor || b < forgot || head - b > MAX_BEHIND;
                    holds(tooOld ? answer?.type === 'reject' && answer.code === 'TOO_OLD' && answer.msg === 'base is too far behind' : answer?.type === 'ack', 'REQ-S6,REQ-P16,REQ-S43', () => `${name}: head ${head}, kept from ${floor + 1}, forgot ${forgot}: a submit based at ${b} answered ${show(answer)}`);
                } finally {
                    await room.close();
                }
            }),
        );
    });
});
