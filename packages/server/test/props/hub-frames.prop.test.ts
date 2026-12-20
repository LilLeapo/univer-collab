/**
 * Families limits (R5P-A3, R5SB-QB1), flow-control (R3P-10, R4S-Q4), transport-close (R5SB-QB3) and information-leak
 * (R5SB-QB4): what a frame may be, how many may wait, what a transport that fails does to the room, and what a client is
 * told when the server fails.
 *
 * - F1, REQ-S55: a hub's `room.limits` are each a whole number, 0 or more, or Infinity, and `MAX_FRAME_CHARS` among them
 *   is left out or the hub's `maxFrameChars`; the rooms get the hub's `maxFrameChars` as theirs.
 * - F2, REQ-S6 step 5e / 05 REQ-P27 / REQ-S55: a hub's room commits no entry longer than the hub's `maxFrameChars`: one
 *   that would be is refused TOO_LARGE, `too large as an entry` when it was not transformed and `too large after the
 *   transform` when it was; the others are acknowledged.
 * - F3, REQ-S55 / REQ-S69 / 05 REQ-P7: the WebSocket transport and the hub take every text frame of at most the hub's
 *   `maxFrameChars` characters (raised above the default, in any UTF-8 width).
 * - F4, REQ-S40 / REQ-S84 / REQ-S15: frames handed over at once are checked as they arrive, in REQ-S40's order (not
 *   text, too large (REQ-S84 for a presence the session would send again), too many waiting, too much waiting); the first
 *   one refused closes the connection, and none of the frames that came with it is dealt with; else all of them are.
 * - F5, REQ-S41: while a frame of a connection is with the hub, `serveWebSocket` does not read that connection.
 * - F6, REQ-S32 / REQ-S56: a transport whose `send` or `close` throws (or whose `close` rejects) is a connection that is
 *   gone: it is dismissed once, the operator hears of it, `Peer.message` is never rejected, and the room and its other
 *   members carry on.
 * - F7, REQ-S56: a failure of `authenticate`, of the storage, of `create`, of `clientId` or of anything else is told to
 *   the client in fixed words, and to the operator with its reason; no frame carries the reason.
 */
import type { Socket } from 'node:net';
import { createServer } from 'node:http';
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { WebSocket } from 'ws';
import type { Rng } from '../../../testkit/src/rng';
import type { Op } from '@univer-collab/ot';
import type { Entry, ServerMessage } from '@univer-collab/protocol';
import type { Identity } from '../../src/index';
import { transformSeq } from '@univer-collab/ot';
import { chainHash, LIMITS, MAX_PRESENCE_FRAME_CHARS } from '@univer-collab/protocol';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, MemoryStorage, Room, serveWebSocket } from '../../src/index';
import { coverage } from './coverage';
import { flushAll, helloFrame, submitFrame, wire, type Wire } from './hub-world';
import { inside } from './ledger-world';

const SEED = propsSeed(20270321);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
type Frame = ServerMessage & Record<string, unknown>;
const writerOrReader = (token: string | undefined): Identity | null => (token === undefined ? null : token.startsWith('r') ? { user: token, role: 'reader' } : { user: token, role: 'writer' });
/** what `JSON.stringify` writes of an `op` frame, but the type in front (REQ-S151) */
const OP_PREFIX = '"type":"op",'.length;

describe('frames: what a frame may be, how many wait, and what a failing transport or server tells', () => {
    it('F1, REQ-S55: room.limits are whole numbers, MAX_FRAME_CHARS among them the hub\'s, and the rooms get the hub\'s frame limit', () => {
        const tally: Record<string, number> = {};
        const names = Object.keys(LIMITS).filter((n) => n !== 'APPEND_WAITER_MS' && n !== 'MAX_FRAME_CHARS');
        const BAD: unknown[] = [-1, 1.5, Number.NaN, -Infinity, 2 ** 53, '7', null, true, {}];
        check(
            SEED,
            400,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const F = r.int(0, 2) === 0 ? undefined : r.int(1, 10_000_000);
                const eff = F ?? LIMITS.MAX_FRAME_CHARS;
                const limits: Record<string, unknown> = {};
                for (let i = r.int(0, 3); i > 0; i--) limits[pick(r, names)] = pick(r, [0, r.int(1, 100_000), Infinity]);
                const bad = r.int(0, 2) === 0 ? pick(r, names) : null;
                if (bad !== null) limits[bad] = pick(r, BAD);
                const mfc = r.int(0, 3);
                if (mfc === 1) limits.MAX_FRAME_CHARS = eff;
                else if (mfc === 2) limits.MAX_FRAME_CHARS = eff + pick(r, [-1, 1, 1000]);
                else if (mfc === 3) limits.MAX_FRAME_CHARS = undefined;
                let made: Hub | null = null;
                let error: unknown = null;
                try {
                    made = new Hub({ storage: new MemoryStorage(), maxFrameChars: F, room: { limits } });
                } catch (e) {
                    error = e;
                }
                const want = bad !== null ? `Hub: room.limits.${bad} must be ` : mfc === 2 ? 'Hub: room.limits.MAX_FRAME_CHARS must be left out or equal maxFrameChars' : null;
                const key = bad !== null ? 'a bad limit' : mfc === 2 ? 'another frame limit' : 'sound';
                tally[key] = (tally[key] ?? 0) + 1;
                if (want !== null) {
                    holds(error instanceof RangeError && error.message.startsWith(want), 'REQ-S55', () => `room.limits ${show(limits)} with maxFrameChars ${F}: ${error ? show(String(error)) : 'the hub was made'}; want a RangeError "${want}…"`);
                    return;
                }
                holds(made !== null, 'REQ-S55', () => `room.limits ${show(limits)} with maxFrameChars ${F} were refused: ${String(error)}`);
                const given = inside(made!).roomOptions('doc') as unknown as { limits: Record<string, unknown> };
                holds(given.limits.MAX_FRAME_CHARS === eff, 'REQ-S55 / R5P-A3', () => `a room of a hub whose maxFrameChars is ${eff} is given MAX_FRAME_CHARS ${show(given.limits.MAX_FRAME_CHARS)}`);
            })
        );
        console.log(show(tally));
    });

    it('F2, REQ-S6 step 5e / REQ-P27: no entry longer than the hub\'s maxFrameChars is committed; the refusal says whether it was transformed', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 1,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const F = r.int(1500, 8000);
                const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), maxFrameChars: F, authenticate: writerOrReader, room: { clientId: (k: string) => k } });
                const A = wire(hub, 'a');
                const B = wire(hub, 'b');
                const O = wire(hub, 'o');
                await A.peer.message(helloFrame('ka', { token: 'ua' }));
                await B.peer.message(helloFrame('kb', { token: 'ub' }));
                await O.peer.message(helloFrame('ko', { token: 'ro' }));
                const welcome = O.frames.find((f) => f.type === 'welcome') as { h: string };
                const entries: Entry[] = [];
                const caught = () => {
                    for (const f of O.frames) if (f.type === 'op' && !entries.some((e) => e.rev === f.rev)) entries.push(f as unknown as Entry);
                };
                const head = () => entries.length;
                const hAt = (rev: number) => (rev === 0 ? welcome.h : entries[rev - 1]!.h);
                let aSeq = 0;
                let bSeq = 0;
                for (let step = 0; step < r.int(2, 8); step++) {
                    caught();
                    if (r.int(0, 2) === 0) {
                        bSeq++;
                        await B.peer.message(submitFrame(bSeq, head(), [setCell(r.int(4, 7), r.int(0, 3), { c: v(`b${bSeq}`) })]));
                        await flushAll(1);
                        continue;
                    }
                    const base = r.int(0, 1) === 0 ? head() : r.int(Math.max(0, head() - 3), head());
                    aSeq++;
                    const row = r.int(0, 3);
                    const col = step % 4;
                    const opsOf = (pad: number): Op[] => [setCell(row, col, { c: v('x'.repeat(pad)) })];
                    const concurrent = entries.filter((e) => e.rev > base).flatMap((e) => e.ops);
                    const entryOf = (ops: Op[]): number => {
                        const t = concurrent.length ? transformSeq(concurrent, ops, Infinity) : null;
                        const out = t ? (t.B1 ?? ops) : ops;
                        return JSON.stringify({ rev: head() + 1, client: 'ka', seq: aSeq, user: 'ua', ops: out, h: chainHash(hAt(head()), 'ka', aSeq, out) }).length;
                    };
                    const e0 = entryOf(opsOf(0));
                    const f0 = submitFrame(aSeq, base, opsOf(0)).length;
                    let pad = Math.max(0, F + r.int(-40, 40) - e0);
                    if (f0 + pad > F) pad = F - f0;
                    const ops = opsOf(pad);
                    const size = entryOf(ops);
                    const before = A.frames.length;
                    const h0 = head();
                    await A.peer.message(submitFrame(aSeq, base, ops));
                    await flushAll(1);
                    caught();
                    const answer = A.frames.slice(before).find((f) => f.type === 'ack' || f.type === 'reject') as Frame | undefined;
                    const transformed = base < h0;
                    const want = size > F ? { type: 'reject', code: 'TOO_LARGE', msg: transformed ? 'too large after the transform' : 'too large as an entry' } : { type: 'ack' };
                    const key = `${want.type}${size > F ? (transformed ? ' transformed' : ' as it came') : ''}`;
                    tally[key] = (tally[key] ?? 0) + 1;
                    holds(answer !== undefined && answer.type === want.type && (want.type === 'ack' || (answer.code === want.code && answer.msg === want.msg)), 'REQ-S6 step 5e / REQ-P27 / REQ-S55', () => `A's changeset ${aSeq} on base ${base} (head ${head()}), its entry ${size} characters, maxFrameChars ${F}: answered ${show(answer)}, want ${show(want)}`);
                }
                const over = O.raws.filter((raw) => raw.startsWith('{"type":"op"') && raw.length - OP_PREFIX > F);
                holds(over.length === 0, 'REQ-P27 / REQ-S55', () => `${over.length} entries longer than maxFrameChars ${F} reached a member: ${over.map((x) => x.length - OP_PREFIX).join(', ')}`);
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage((tally['reject transformed'] ?? 0) > 10 && (tally['reject as it came'] ?? 0) > 10 && (tally.ack ?? 0) > 50, 'generator', () => show(tally));
    });

    it('F3, REQ-S55 / REQ-S69: the WebSocket transport and the hub take every text frame of at most maxFrameChars characters, raised above the default', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 2,
            5,
            fc.asyncProperty(fc.limitShrink(fc.gen(), 10), async (g) => {
                const r = rngOf(g);
                const F = r.int(LIMITS.MAX_FRAME_CHARS + 300_000, LIMITS.MAX_FRAME_CHARS + 1_500_000);
                const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 4), maxFrameChars: F, anonymousWriters: true });
                const server = await serveWebSocket(hub, { port: 0 });
                const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
                try {
                    await new Promise<void>((ok, no) => {
                        ws.once('open', () => ok());
                        ws.once('error', no);
                    });
                    const width = r.int(0, 3) === 0 ? 'é' : r.int(0, 2) === 0 ? 'a' : '中';
                    const chars = r.int(LIMITS.MAX_FRAME_CHARS + 1000, F);
                    const head = '{"type":"ping","t":1,"pad":"';
                    const raw = `${head}${width.repeat(chars - head.length - 2)}"}`;
                    const got = new Promise<string>((done) => {
                        ws.once('message', (data) => done(data.toString()));
                        ws.once('close', (code) => done(`closed ${code}`));
                    });
                    ws.send(raw);
                    const answer = await got;
                    tally[width] = (tally[width] ?? 0) + 1;
                    holds(answer.startsWith('{') && (JSON.parse(answer) as { msg?: string }).msg === 'hello must come first', 'REQ-S55 / REQ-S69 / R5SB-QB1', () => `a frame of ${raw.length} characters (${Buffer.byteLength(raw)} bytes) to a hub whose maxFrameChars is ${F}: ${answer.slice(0, 200)}; want the hub's "hello must come first"`);
                } finally {
                    ws.terminate();
                    await server.close();
                    await hub.close();
                }
            })
        );
        console.log(show(tally));
        coverage((tally['中'] ?? 0) >= 1, 'generator', () => show(tally));
    });

    it('F4, REQ-S40 / REQ-S84 / REQ-S15: frames handed over at once are checked as they arrive, the first refused closes, none dealt with', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 3,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const F = r.int(600, 3000);
                const N = r.int(1, 6);
                const c = r.int(0, 4);
                const C = c === 0 ? Infinity : c <= 2 ? r.int(Math.floor(F / 2), F) : r.int(F, 4 * F);
                const reports: string[] = [];
                const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), maxFrameChars: F, maxPendingFrames: N, maxPendingChars: C, authenticate: writerOrReader, onError: (_u, m) => void reports.push(m), room: { clientId: (k: string) => k, limits: { SNAPSHOT_EVERY: 1000 } } });
                const R = wire(hub, 'r');
                const O = wire(hub, 'o');
                await R.peer.message(helloFrame('kr', { token: 'ur' }));
                await O.peer.message(helloFrame('ko', { token: 'ro' }));
                await flushAll(1);
                let seq = 0;
                let t = 0;
                let open = true;
                for (let burst = 0; burst < r.int(1, 5) && open; burst++) {
                    const head = Math.max(0, ...R.frames.map((f) => (f.type === 'welcome' || f.type === 'ack' || f.type === 'op' ? (f as { rev: number }).rev : 0)));
                    const frames: { raw: unknown; kind: string; seq?: number; t?: number; state?: number }[] = [];
                    const size = (lo: number, hi: number) => r.int(lo, Math.max(lo, hi));
                    for (let i = r.int(1, N + 3); i > 0; i--) {
                        const k = r.int(0, 99);
                        if (k < 25) {
                            t++;
                            frames.push({ raw: JSON.stringify({ type: 'ping', t }), kind: 'ping', t });
                        } else if (k < 50) {
                            seq++;
                            const base = submitFrame(seq, head, [setCell(seq % 8, 0, { c: v('') })]).length;
                            frames.push({ raw: submitFrame(seq, head, [setCell(seq % 8, 0, { c: v('s'.repeat(size(0, r.int(0, 1) ? 40 : F - base))) })]), kind: 'submit', seq });
                        } else if (k < 75) {
                            t++;
                            const base = JSON.stringify({ type: 'presence', state: { i: t, p: '' } }).length;
                            frames.push({ raw: JSON.stringify({ type: 'presence', state: { i: t, p: 'p'.repeat(size(0, r.int(0, 1) ? 40 : F - base)) } }), kind: 'presence', state: t });
                        } else if (k < 85) {
                            const head = '{"type":"submit","seq":1,"base":0,"ops":[],"pad":"';
                            frames.push({ raw: `${head}${'z'.repeat(F + r.int(1, 300) - head.length - 2)}"}`, kind: 'too large' });
                        } else if (k < 92) {
                            const head = '{"type":"presence","state":"';
                            const n = r.int(F + 1, MAX_PRESENCE_FRAME_CHARS);
                            frames.push({ raw: `${head}${'q'.repeat(Math.max(0, n - head.length - 2))}"}`, kind: 'too large presence' });
                        } else frames.push({ raw: pick(r, [Buffer.from('{"type":"ping","t":1}'), 42, { type: 'ping', t: 1 }, null]), kind: 'not text' });
                    }
                    // the model of REQ-S40 (and REQ-S84): nothing of this connection waits when the burst begins
                    let waiting = 0;
                    let chars = 0;
                    let refused: { at: number; code: string; msg: string; fatal: boolean } | null = null;
                    for (const [i, f] of frames.entries()) {
                        const raw = f.raw;
                        if (typeof raw !== 'string') refused = { at: i, code: 'PROTOCOL', msg: 'frame is not text', fatal: false };
                        else if (raw.length > F) {
                            const again = raw.startsWith('{"type":"presence","state":') && raw.length <= MAX_PRESENCE_FRAME_CHARS;
                            refused = again ? { at: i, code: 'VERSION', msg: `frame too large: this server takes frames of at most ${F} characters`, fatal: true } : { at: i, code: 'PROTOCOL', msg: 'frame too large', fatal: false };
                        } else if (waiting >= N) refused = { at: i, code: 'PROTOCOL', msg: 'too many frames waiting', fatal: false };
                        else if (waiting > 0 && chars + raw.length > C) refused = { at: i, code: 'PROTOCOL', msg: 'too much waiting', fatal: false };
                        if (refused) break;
                        waiting++;
                        chars += (raw as string).length;
                    }
                    const rBefore = R.frames.length;
                    const oBefore = O.frames.length;
                    const settled: Promise<string>[] = frames.map((f) => R.peer.message(f.raw as string).then(() => 'ok', (e: unknown) => `rejected: ${String(e)}`));
                    const outcomes = await Promise.all(settled);
                    await flushAll(2);
                    await hub.idle();
                    await flushAll(1);
                    holds(outcomes.every((o) => o === 'ok'), 'REQ-S32 / REQ-S15', () => `Peer.message: ${show(outcomes)}`);
                    const got = R.frames.slice(rBefore) as Frame[];
                    const errors = got.filter((f) => f.type === 'error');
                    const dealt = got.filter((f) => f.type === 'ack' || f.type === 'reject' || f.type === 'pong');
                    const presence = (O.frames.slice(oBefore) as Frame[]).filter((f) => f.type === 'presence' && f.client === 'kr' && 'state' in f);
                    const kinds = frames.map((f) => f.kind).join(', ');
                    if (refused) {
                        count(`refused: ${refused.msg.startsWith('frame too large:') ? 'frame too large (REQ-S84)' : refused.msg}`);
                        if (refused.at > 0) count('refused after frames that came with it');
                        holds(errors.length === 1 && errors[0]!.code === refused.code && errors[0]!.msg === refused.msg && errors[0]!.fatal === refused.fatal && R.closes === 1, 'REQ-S40 / REQ-S84', () => `a burst of ${kinds} (maxFrameChars ${F}, maxPendingFrames ${N}, maxPendingChars ${C}): the hub answered ${show(errors)} and closed ${R.closes} time(s); the model refuses frame ${refused!.at} with ${show(refused)}`);
                        holds(dealt.length === 0 && presence.length === 0, 'REQ-S15 / REQ-S40', () => `a burst of ${kinds} was refused at frame ${refused!.at}, yet the room dealt with ${show(dealt)} and the others heard ${show(presence)}`);
                        if (refused.fatal) holds(reports.some((m) => m.includes('it is stopped (REQ-S84)')), 'REQ-S84', () => `a presence the session would send again was refused, the operator was not told: ${show(reports)}`);
                        open = false;
                    } else {
                        count('all taken');
                        holds(errors.length === 0 && R.closes === 0, 'REQ-S40', () => `a burst of ${kinds} within the limits (maxFrameChars ${F}, maxPendingFrames ${N}, maxPendingChars ${C}) was refused: ${show(errors)}`);
                        for (const f of frames) {
                            if (f.kind === 'submit') holds(dealt.some((d) => (d.type === 'ack' || d.type === 'reject') && d.seq === f.seq), 'REQ-S15', () => `submit ${f.seq} of a burst taken whole was not answered: ${show(dealt)}`);
                            if (f.kind === 'ping') holds(dealt.some((d) => d.type === 'pong' && d.t === f.t), 'REQ-S15', () => `ping ${f.t} of a burst taken whole was not answered`);
                        }
                        const lastState = [...frames].reverse().find((f) => f.kind === 'presence')?.state;
                        if (lastState !== undefined) holds((presence.at(-1)?.state as { i?: number } | undefined)?.i === lastState, 'REQ-S15 / REQ-S187', () => `the others end the burst with R's presence ${show(presence.at(-1))}, R sent ${lastState} last`);
                    }
                }
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage(['refused: too many frames waiting', 'refused: too much waiting', 'refused: frame too large', 'refused: frame too large (REQ-S84)', 'refused: frame is not text', 'all taken', 'refused after frames that came with it'].every((k) => (tally[k] ?? 0) > 5), 'generator', () => show(tally));
    });

    it('F5, REQ-S41: while a frame of a connection is with the hub, serveWebSocket does not read that connection', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 4,
            12,
            fc.asyncProperty(fc.limitShrink(fc.gen(), 10), async (g) => {
                const r = rngOf(g);
                let admit: ((who: Identity | null) => void) | null = null;
                let called = () => {};
                const asked = new Promise<void>((ok) => (called = ok));
                const hub = new Hub({
                    storage: new MemoryStorage(),
                    create: () => book(1, 4, 4),
                    authenticate: () =>
                        new Promise<Identity | null>((ok) => {
                            admit = ok;
                            called();
                        }),
                });
                const http = createServer();
                const sockets: Socket[] = [];
                http.on('connection', (s) => void sockets.push(s));
                await new Promise<void>((ok) => http.listen(0, '127.0.0.1', () => ok()));
                const server = await serveWebSocket(hub, { server: http });
                const port = (http.address() as { port: number }).port;
                const ws = new WebSocket(`ws://127.0.0.1:${port}`);
                try {
                    await new Promise<void>((ok, no) => {
                        ws.once('open', () => ok());
                        ws.once('error', no);
                    });
                    const frames: Frame[] = [];
                    const waiters: (() => void)[] = [];
                    ws.on('message', (data) => {
                        frames.push(JSON.parse(data.toString()) as Frame);
                        for (const w of waiters.splice(0)) w();
                    });
                    const until = async (cond: () => boolean) => {
                        while (!cond()) await new Promise<void>((ok) => waiters.push(ok));
                    };
                    ws.send(helloFrame('kw', { token: 't' }));
                    await asked;
                    const socket = sockets[0]!;
                    holds(socket.isPaused(), 'REQ-S41 / R3P-10', () => 'while the hello waited for authenticate, the transport read its connection');
                    const n = r.int(1, 20);
                    for (let i = 1; i <= n; i++) ws.send(JSON.stringify({ type: 'ping', t: i }));
                    holds(socket.isPaused(), 'REQ-S41 / R3P-10', () => `after ${n} more frames, the transport read its connection while the hello waited`);
                    admit!({ user: 'u', role: 'writer' });
                    const want = n + 1;
                    await until(() => frames.filter((f) => f.type === 'pong').length >= n);
                    ws.send(JSON.stringify({ type: 'ping', t: want }));
                    await until(() => frames.some((f) => f.type === 'pong' && f.t === want));
                    tally.runs = (tally.runs ?? 0) + 1;
                    holds(frames[0]?.type === 'welcome' && frames.filter((f) => f.type === 'pong').map((f) => f.t).join() === Array.from({ length: want }, (_, i) => i + 1).join(), 'REQ-S41 / REQ-S15', () => `after the hello was let in, the connection got ${show(frames.map((f) => [f.type, f.t]))}`);
                } finally {
                    ws.terminate();
                    await server.close();
                    await new Promise<void>((ok) => http.close(() => ok()));
                    await hub.close();
                }
            })
        );
        console.log(show(tally));
    });

    it('F6, REQ-S32 / REQ-S56: a transport whose send or close throws is dismissed once and told of; the room and the others carry on', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        const unhandled: unknown[] = [];
        const catcher = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', catcher);
        try {
            await checkAsync(
                SEED + 5,
                250,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const reports: { unit: string | undefined; msg: string }[] = [];
                    let commits = 0;
                    const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 8, 4), authenticate: writerOrReader, onError: (unit, msg) => void reports.push({ unit, msg }), room: { clientId: (k: string) => k, onEvent: (e) => void (e.type === 'commit' && commits++) } });
                    const A = wire(hub, 'A');
                    const healthy = [wire(hub, 'B'), wire(hub, 'C')];
                    const O = wire(hub, 'O');
                    const throwAt = r.int(0, 3) === 0 ? Infinity : r.int(1, 8);
                    let sends = 0;
                    A.answer = () => (++sends === throwAt ? 'throw' : 'none');
                    A.closeAnswer = pick(r, ['none', 'throw', 'reject'] as const);
                    const outcomes: Promise<string>[] = [];
                    const say = (w: Wire, raw: string) => {
                        const p = w.peer.message(raw).then(() => 'ok', (e: unknown) => `rejected: ${String(e)}`);
                        outcomes.push(p);
                        return p;
                    };
                    await say(A, helloFrame('ka', { token: 'ua' }));
                    for (const [i, w] of healthy.entries()) await say(w, helloFrame(`k${i}`, { token: `u${i}` }));
                    await say(O, helloFrame('ko', { token: 'ro' }));
                    const seqs = new Map<Wire, number>();
                    for (let i = 0; i < r.int(3, 12); i++) {
                        const w = pick(r, [A, ...healthy, O]);
                        const x = r.int(0, 2);
                        if (x === 0 && w !== O) {
                            seqs.set(w, (seqs.get(w) ?? 0) + 1);
                            const head = Math.max(0, ...O.frames.map((f) => (f.type === 'welcome' || f.type === 'op' ? (f as { rev: number }).rev : 0)));
                            await say(w, submitFrame(seqs.get(w)!, head, [setCell(r.int(0, 7), r.int(0, 3), { c: v(`${w.name}${i}`) })]));
                        } else if (x === 1) await say(w, JSON.stringify({ type: 'presence', state: { i } }));
                        else await say(w, JSON.stringify({ type: 'ping', t: i }));
                        await flushAll(1);
                    }
                    await flushAll(3);
                    const threw = sends >= throwAt;
                    count(threw ? `A's send threw, its close ${A.closeAnswer}` : 'A never threw');
                    const settledAll = await Promise.all(outcomes);
                    holds(settledAll.every((o) => o === 'ok'), 'REQ-S32', () => `Peer.message: ${show(settledAll.filter((o) => o !== 'ok'))}`);
                    const sendReports = reports.filter((x) => x.msg.startsWith('the transport could not send: '));
                    const closeReports = reports.filter((x) => x.msg.startsWith('the transport could not close: '));
                    if (threw) {
                        holds(A.closes === 1, 'REQ-S32', () => `A's send threw: the hub closed it ${A.closes} time(s)`);
                        holds(sendReports.length === 1 && sendReports[0]!.msg === 'the transport could not send: the transport of A cannot send', 'REQ-S32 / REQ-S56', () => `A's send threw: the operator was told ${show(sendReports)}`);
                        const wantClose = A.closeAnswer === 'none' ? [] : [`the transport could not close: the transport of A ${A.closeAnswer === 'throw' ? 'cannot close' : 'failed to close'}`];
                        holds(show(closeReports.map((x) => x.msg)) === show(wantClose), 'REQ-S32 / REQ-S56', () => `A's close ${A.closeAnswer === 'none' ? 'did not fail' : A.closeAnswer === 'throw' ? 'threw' : 'rejected'}: the operator was told ${show(closeReports)}`);
                    } else holds(A.closes === 0 && sendReports.length === 0, 'REQ-S32', () => `A's send never threw, yet it was closed ${A.closes} time(s), and the operator told ${show(sendReports)}`);
                    for (const w of [...healthy, O]) {
                        holds(!w.frames.some((f) => f.type === 'error') && w.closes === 0, 'REQ-S32', () => `${w.name}, whose transport never failed, got ${show(w.frames.filter((f) => f.type === 'error'))} and was closed ${w.closes} time(s) (A's send threw at ${throwAt}, its close ${A.closeAnswer})`);
                    }
                    const heard = O.frames.filter((f) => f.type === 'op').length;
                    holds(heard === commits && unhandled.length === 0, 'REQ-S32 / REQ-P57', () => `O heard ${heard} of ${commits} commits; unhandled rejections ${show(unhandled.map(String))}`);
                    unhandled.length = 0;
                    await hub.close();
                })
            );
        } finally {
            process.off('unhandledRejection', catcher);
        }
        console.log(show(tally));
        coverage(['none', 'throw', 'reject'].every((c) => (tally[`A's send threw, its close ${c}`] ?? 0) > 20), 'generator', () => show(tally));
    });

    it('F7, REQ-S56: a failure is told to the client in fixed words and to the operator with its reason; no frame carries it', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 6,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const secret = `EACCES: permission denied, open '/srv/${r.int(0, 1e9).toString(36)}/doc.json'`;
                const fault = new Error(secret);
                const kind = pick(r, ['authenticate throws', 'authenticate rejects', 'load throws', 'create throws', 'clientId throws', 'the room throws'] as const);
                const reports: { unit: string | undefined; msg: string; error: unknown }[] = [];
                class Failing extends MemoryStorage {
                    override async load(unit: string) {
                        if (kind === 'load throws') throw fault;
                        return super.load(unit);
                    }
                }
                const hub = new Hub({
                    storage: new Failing(),
                    create: () => {
                        if (kind === 'create throws') throw fault;
                        return book(1, 4, 4);
                    },
                    authenticate: (token) => {
                        if (kind === 'authenticate throws') throw fault;
                        if (kind === 'authenticate rejects') return Promise.reject(fault);
                        return writerOrReader(token);
                    },
                    onError: (unit, msg, error) => void reports.push({ unit, msg, error }),
                    room: {
                        clientId: (k: string) => {
                            if (kind === 'clientId throws') throw fault;
                            return k;
                        },
                    },
                });
                const A = wire(hub, 'a');
                const unit = `d${r.int(0, 9)}`;
                const outcomes: string[] = [];
                outcomes.push(await A.peer.message(helloFrame('ka', { unit, token: 'ua' })).then(() => 'ok', (e: unknown) => `rejected: ${String(e)}`));
                if (kind === 'the room throws') {
                    const room = (await (inside(hub).rooms.get(unit) as Promise<Room | null>))!;
                    room.receive = () => {
                        throw fault;
                    };
                    const frame = r.int(0, 1) === 0 ? JSON.stringify({ type: 'ping', t: 1 }) : JSON.stringify({ type: 'presence', state: { a: 1 } });
                    outcomes.push(await A.peer.message(frame).then(() => 'ok', (e: unknown) => `rejected: ${String(e)}`));
                }
                await flushAll(2);
                const said = { 'authenticate throws': 'authentication is unavailable', 'authenticate rejects': 'authentication is unavailable', 'load throws': 'the document could not be loaded', 'create throws': 'the document could not be loaded', 'clientId throws': 'the client id is unavailable', 'the room throws': 'unexpected error' }[kind];
                const told = { 'authenticate throws': 'authentication is unavailable', 'authenticate rejects': 'authentication is unavailable', 'load throws': 'the document could not be loaded', 'create throws': 'the document could not be loaded', 'clientId throws': 'clientId failed', 'the room throws': 'unexpected error' }[kind];
                tally[kind] = (tally[kind] ?? 0) + 1;
                holds(outcomes.every((o) => o === 'ok'), 'REQ-S32 / REQ-S56', () => `${kind}: Peer.message ${show(outcomes)}`);
                const errors = A.frames.filter((f) => f.type === 'error') as Frame[];
                holds(errors.length === 1 && errors[0]!.code === 'INTERNAL' && errors[0]!.msg === said && errors[0]!.fatal === false, 'REQ-S56', () => `${kind}: the client was told ${show(errors)}; want INTERNAL "${said}"`);
                holds(!A.raws.some((raw) => raw.includes('/srv/') || raw.includes('EACCES')), 'REQ-S56 / R5SB-QB4', () => `${kind}: a frame carried the reason: ${show(A.raws.filter((raw) => raw.includes('EACCES')))}`);
                const report = reports.find((x) => x.msg === `${told}: ${secret}`);
                holds(report !== undefined && report.unit === unit && report.error === fault, 'REQ-S56', () => `${kind}: the operator was told ${show(reports.map((x) => [x.unit, x.msg]))}; want ${show([unit, `${told}: ${secret}`])} with the error itself`);
                await hub.close();
            })
        );
        console.log(show(tally));
    });
});
