/**
 * Families frame-limit (R1P-10, R7P-B8), fatal-error (R6P-B5), storage-failure (R1P-9) and append-ledger (R3P-9) of the
 * protocol batch: one invariant, nothing is tried for ever. What cannot succeed on a later attempt is answered so that
 * the attempts stop; what may succeed later is tried a bounded number of times, at growing intervals.
 *
 * - NR1, 07 REQ-C24 / REQ-C12 / REQ-C102 (R1P-10, R1P-9): a session whose changeset is never acknowledged, by a scripted
 *   server that answers its pings (R1P-9: a room that stopped acking) or whose connections the transport cuts after each
 *   submit (R1P-10), at any mix of the two, any ACK_TIMEOUT_MS and any steps of time: its connection is given up at the
 *   first `tick` later than ACK_TIMEOUT_MS × 2^timeouts after the last send and not before, and the changeset is sent
 *   again on each new connection until MAX_SENDS cut sends or MAX_TIMEOUTS timeouts, then given up as `undeliverable`
 *   with REQ-C24's words; never a fifth send.
 * - NR2, 05 REQ-P31 / 07 REQ-C43 (R6P-B5): a hello with any of its fields malformed (any mix, any bad value): the parser
 *   and the hub answer the first check that fails, in REQ-P31's order and words, VERSION or AUTH and fatal for the fields
 *   a session cannot change, PROTOCOL and not fatal for the key; the connection is closed; a good hello is welcomed.
 *   `new Session` throws REQ-C43's RangeError exactly for a unit that is not an id.
 * - NR3, 05 REQ-P40 / 06 REQ-S84 / REQ-P8 (R7P-B8): a frame longer than the hub's maxFrameChars, at the boundaries of
 *   MAX_HELLO_CHARS and MAX_PRESENCE_FRAME_CHARS and anywhere: a hello or presence a session sends again on every attempt
 *   (`unshrinkable`, by its start and length) is answered VERSION, fatal, with REQ-S84's words, and the operator is told
 *   (`onError`, with the unit once known); any other is PROTOCOL, not fatal, not reported.
 * - NR4, 06 REQ-S44 / REQ-S71 (R3P-9): through a real hub, a storage that always refuses one writer's changeset (and
 *   stores the others; snapshots taken, refused, or refused with REQ-S57's mark), the writer coming back under one of a few
 *   identities, another writer writing now and then or every round: the refused changeset is tried again only after its
 *   own doubling wait, min(M, R × 2^(k − 1)) after its k-th failure; it is refused (UNSTORABLE) exactly at the first
 *   submit after max(1, MAX − 1) of its failures came each after a store; and, while the other writer writes every round,
 *   within M + (2·MAX − 1) × B of its first failure (REQ-S71 (1), B the round; two rounds of slack).
 *
 * Deviations (said so in the record): the scripted server sets nothing of the session's; NR4 drives raw connections of
 * the hub (`hub-world.ts`'s `wire`), its storage a `MemoryStorage` subclass that refuses by the changeset's mark.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { LIMITS, MAX_HELLO_CHARS, MAX_PRESENCE_FRAME_CHARS, MAX_TOKEN_CHARS, OT_VERSION, parseClientMessage, PROTOCOL_VERSION, RECONNECT_MOST_MS, type ServerMessage, unshrinkable } from '@univer-collab/protocol';
import { book } from '../../../ot/test/helpers';
import { MemoryStorage } from '../../../server/src/index';
import { flushAll, helloFrame, hubOf, submitFrame, wire } from '../../../server/test/props/hub-world';
import { ModelEditor, Session } from '../../src/index';
import { cell, Peer } from './proto-peer';
import { RefusingStorage } from './proto-storage';
import { emptyBook } from '@univer-collab/ot';

const SEED = propsSeed(20271310);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const MAX_SENDS = 4;
const MAX_TIMEOUTS = 4;
const isCount = (x: unknown): boolean => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isId = (x: unknown): boolean => typeof x === 'string' && x.length >= 1 && x.length <= LIMITS.MAX_ID_LENGTH;

describe('protocol: nothing is tried for ever (frame-limit, fatal-error, storage-failure, append-ledger)', () => {
    it('NR1, REQ-C24 / REQ-C12 / REQ-C102: an unacknowledged changeset: given up on time, sent a bounded number of times', () => {
        check(
            SEED,
            300,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const A = pick(r, [r.int(0, 50), r.int(1, 5000), r.int(1000, 100_000)]);
                const peer = new Peer({ editor: new ModelEditor(emptyBook()), limits: { ACK_TIMEOUT_MS: A, PING_TIMEOUT_MS: 1e12 } });
                const bad: string[] = [];
                let sends = 0;
                let timeouts = 0;
                let gaveUp = false;
                const plan: string[] = [];
                try {
                    peer.live();
                    (peer.editor as ModelEditor).local(cell(1, 1, 'unacked'));
                    peer.session.pump();
                    for (let round = 0; round < 12 && !gaveUp; round++) {
                        const link = peer.link!;
                        const submits = link.sent.filter((s) => s.startsWith('{"type":"submit"'));
                        if (sends >= MAX_SENDS || timeouts >= MAX_TIMEOUTS) {
                            const want = sends >= MAX_SENDS ? 'changeset 1 could not be delivered' : `changeset 1 could not be delivered: no answer on ${timeouts} connections`;
                            // the session asks for the server's state (a hello without `have`); the snapshot brings the report
                            const asked = link.sent.at(-1)?.startsWith('{"type":"hello"') === true && !link.sent.at(-1)!.includes('"have"');
                            if (asked) {
                                peer.welcome({ seq: 0 });
                                peer.runTasks();
                            }
                            const rs = peer.heard('resync').map((a) => a[0] as { reason: string; detail?: string });
                            holds(asked && submits.length === 0 && rs.length === 1 && rs[0]!.reason === 'undeliverable' && rs[0]!.detail === want, 'REQ-C24,REQ-C102', () => `after ${sends} cut sends and ${timeouts} timeouts (${plan.join(' ')}): ${submits.length} submit(s) on the new connection, resyncs ${show(rs)}, not undeliverable "${want}"`);
                            gaveUp = true;
                            break;
                        }
                        holds(submits.length === 1 && (JSON.parse(submits[0]!) as { seq: number }).seq === 1, 'REQ-C24,REQ-C16', () => `after ${sends} cut sends and ${timeouts} timeouts (${plan.join(' ')}): the changeset was sent ${submits.length} time(s) on the new connection`);
                        const sentAt = peer.clock.t;
                        const deadline = A * 2 ** timeouts;
                        if (pick(r, ['cut', 'silent', 'silent'] as const) === 'cut') {
                            // the transport cuts the connection before the deadline: a send that counts (REQ-C24)
                            if (deadline > 0) peer.clock.advance(r.int(0, deadline - 1));
                            holds(!link.closed && peer.link === link, 'REQ-C12', () => `the connection was given up ${peer.clock.t - sentAt} ms after the send, deadline ${deadline}`);
                            peer.drop();
                            sends++;
                            plan.push('cut');
                        } else {
                            // the server answers every ping and never the submit (R1P-9)
                            for (let s = 0; s < 40 && !link.closed && peer.link === link; s++) {
                                const left = sentAt + deadline - peer.clock.t;
                                const step = left > 0 ? pick(r, [r.int(1, Math.max(1, left)), left, left + 1, r.int(1, Math.max(1, Math.ceil(left / 3)))]) : 1;
                                const seen = link.sent.length;
                                peer.clock.advance(step);
                                for (const raw of link.sent.slice(seen)) if (raw.startsWith('{"type":"ping"')) peer.deliver({ type: 'pong', t: 0 });
                                if (!link.closed && pick(r, [true, false])) peer.session.tick();
                                const late = peer.clock.t - sentAt > deadline;
                                const given = link.closed || peer.link !== link;
                                if (given && !late) {
                                    bad.push(`given up ${peer.clock.t - sentAt} ms after the send, deadline ${deadline} (k ${timeouts})`);
                                    break;
                                }
                                if (late && !given) {
                                    // the host's tick, if no tick came since the deadline passed: it gives the connection up
                                    peer.session.tick();
                                    if (!(link.closed || peer.link !== link)) bad.push(`still held at a tick ${peer.clock.t - sentAt} ms after the send, deadline ${deadline} (k ${timeouts})`);
                                    break;
                                }
                                if (given) break;
                            }
                            holds(bad.length === 0 && (link.closed || peer.link !== link), 'REQ-C12,REQ-C102', () => `${plan.join(' ')}: ${bad.join('; ') || `never given up (ACK_TIMEOUT_MS ${A}, k ${timeouts})`}`);
                            timeouts++;
                            plan.push('timeout');
                        }
                        // the next connection: after the back-off; opened and welcomed by a server that never got the changeset
                        const at = peer.links.indexOf(link);
                        peer.clock.advance(RECONNECT_MOST_MS + 1);
                        holds(peer.links.length === at + 2, 'REQ-C10', () => `${peer.links.length - at - 1} new connection(s) after ${plan.join(' ')}`);
                        peer.open();
                        // a continuation (the hello names the revision the session has): nothing committed since, nor the changeset
                        peer.deliver({ type: 'welcome', rev: peer.rev, h: peer.h, client: peer.clientOf(), seq: 0, forgot: 0, ops: [], role: 'writer', user: 'u', peers: [], caps: { families: [], exclusive: true } });
                        peer.runTasks();
                    }
                    holds(gaveUp, 'REQ-C24,REQ-C102', () => `${plan.join(' ')}: never given up as undeliverable`);
                    holds(peer.escaped.length === 0 && peer.clock.escaped.length === 0, 'REQ-C107', () => `escaped: ${show([...peer.escaped, ...peer.clock.escaped].map(String))}`);
                } finally {
                    peer.end();
                }
            }),
        );
    });

    it('NR2, REQ-P31 / REQ-C43: a hello the session cannot change is refused fatally, in the spec\'s order and words', async () => {
        const BAD_COUNT: unknown[] = [-1, 1.5, '7', null, true, [], {}, 2 ** 53, -0.5];
        const longId = (n: number) => 'u'.repeat(n);
        await checkAsync(
            SEED + 1,
            400,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const key = `k${r.int(1, 1e6)}`;
                const m: Record<string, unknown> = { type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, token: 'u' };
                if (pick(r, [true, false])) m.conn = r.int(0, 50);
                if (pick(r, [true, false])) m.have = { rev: 0, h: '' };
                if (pick(r, [true, false])) m.families = pick(r, [[], ['x.f'], ['a', 'b']]);
                const fields = ['v', 'ot', 'unit', 'key', 'token', 'conn', 'have', 'families'] as const;
                const broken = new Set<string>();
                for (let i = r.int(0, 2); i > 0; i--) {
                    const f = pick(r, fields);
                    broken.add(f);
                    if (f === 'v' || f === 'ot' || f === 'conn') m[f] = pick(r, BAD_COUNT);
                    else if (f === 'unit' || f === 'key') m[f] = pick(r, ['', longId(LIMITS.MAX_ID_LENGTH + r.int(1, 3)), 7, null, ['doc'], { id: 'doc' }]);
                    else if (f === 'token') m[f] = pick(r, [7, null, ['t'], { t: 1 }, false, 't'.repeat(MAX_TOKEN_CHARS + r.int(1, 3))]);
                    else if (f === 'have') m[f] = pick(r, [null, [], 'h', { rev: -1, h: '' }, { rev: 0, h: 'x'.repeat(65) }, { rev: 1.5, h: '' }, { h: '' }, { rev: 0 }, { rev: 0, h: 7 }]);
                    else m[f] = pick(r, [null, 'x.f', [''], [7], [longId(LIMITS.MAX_ID_LENGTH + 1)], { 0: 'a', length: 1 }, Array.from({ length: LIMITS.MAX_FAMILIES + 1 }, (_, j) => `f${j}`)]);
                }
                // what REQ-P31 says, in its order
                const has = (k: string) => m[k] !== undefined;
                let want: { code: string; msg: string } | null = null;
                if (!isCount(m.v) || !isCount(m.ot)) want = { code: 'VERSION', msg: 'hello: bad version' };
                else if (!isId(m.unit)) want = { code: 'VERSION', msg: 'hello: bad unit or key' };
                else if (!isId(m.key)) want = { code: 'PROTOCOL', msg: 'hello: bad unit or key' };
                else if (has('token') && (typeof m.token !== 'string' || m.token.length > MAX_TOKEN_CHARS)) want = { code: 'AUTH', msg: 'hello: bad token' };
                else if (has('conn') && !isCount(m.conn)) want = { code: 'VERSION', msg: 'hello: bad conn' };
                else if (has('have') && (typeof m.have !== 'object' || m.have === null || Array.isArray(m.have) || !isCount((m.have as { rev?: unknown }).rev) || typeof (m.have as { h?: unknown }).h !== 'string' || ((m.have as { h: string }).h).length > 64)) want = { code: 'VERSION', msg: 'hello: bad have' };
                else if (has('families') && !(Array.isArray(m.families) && m.families.length <= LIMITS.MAX_FAMILIES && m.families.every(isId))) want = { code: 'VERSION', msg: 'hello: bad families' };
                // a hello with a version that is a count but not this one's would be refused later, for its value: kept out
                if (isCount(m.v) && m.v !== PROTOCOL_VERSION) return;
                if (isCount(m.ot) && m.ot !== OT_VERSION) return;
                const raw = JSON.stringify(m);
                const name = `${show(raw.slice(0, 300))} (broken: ${[...broken].join(', ') || 'none'})`;
                const parsed = parseClientMessage(raw);
                if (want) holds(!parsed.ok && parsed.error === want.msg && (parsed as { code?: string }).code === (want.code === 'PROTOCOL' ? undefined : want.code), 'REQ-P31', () => `${name}: parsed ${show(parsed)}, not ${show(want)}`);
                else holds(parsed.ok, 'REQ-P31', () => `${name}: refused ${show(parsed)}`);
                const hub = hubOf({ storage: new MemoryStorage(), create: () => book(1, 4, 4) });
                try {
                    const w = wire(hub, 'a');
                    await w.peer.message(raw);
                    await flushAll(2);
                    const first = w.frames[0] as ServerMessage | undefined;
                    if (want) {
                        const e = first as Extract<ServerMessage, { type: 'error' }> | undefined;
                        holds(e?.type === 'error' && e.code === want.code && e.msg === want.msg && e.fatal === (want.code !== 'PROTOCOL') && w.frames.length === 1 && w.closes >= 1, 'REQ-P31,REQ-P17', () => `${name}: the hub answered ${show(w.frames)} (closed ${w.closes}), not ${show({ ...want, fatal: want.code !== 'PROTOCOL' })} and a close`);
                    } else holds(first?.type === 'welcome' && w.closes === 0, 'REQ-P31', () => `${name}: the hub answered ${show(w.frames)}`);
                    await w.peer.closed();
                    await flushAll(1);
                } finally {
                    await hub.close();
                }
                // 07 REQ-C43: the session refuses, where it is given, a unit the server would refuse
                const unit: unknown = pick(r, ['', 'd', longId(LIMITS.MAX_ID_LENGTH), longId(LIMITS.MAX_ID_LENGTH + 1), longId(r.int(1, 200)), 7, null, undefined, ['doc'], { toString: () => 'doc' }]);
                let threw: unknown = null;
                let made: Session | null = null;
                try {
                    made = new Session({ unit: unit as string, editor: new ModelEditor(emptyBook()), connect: () => ({ send: () => undefined, close: () => undefined }) });
                } catch (e) {
                    threw = e;
                } finally {
                    made?.close();
                }
                const refused = threw instanceof RangeError && threw.message.startsWith(`Session: unit must be 1 to ${LIMITS.MAX_ID_LENGTH} characters, got `);
                holds(refused === !isId(unit), 'REQ-C43,REQ-P31', () => `new Session with unit ${show(typeof unit === 'string' ? `${unit.length} characters` : unit)}: ${threw === null ? 'made' : String(threw)}`);
            }),
        );
    });

    it('NR3, REQ-P40 / REQ-S84 / REQ-P8: a frame too large is fatal exactly when the session would send it again', async () => {
        const HELLO = '{"type":"hello",';
        const PRESENCE = '{"type":"presence","state":';
        const OTHERS = ['{"type":"submit",', '{"type":"ping",', '{"type":"hello" ,', ' {"type":"hello",', '{"type":"presence","state" :', '{"type":"presence",', '{"state":{},"type":"presence",', '["hello",'];
        const frameOf = (prefix: string, length: number): string => `${prefix}"p":"${'x'.repeat(length - prefix.length - 7)}"}`;
        await checkAsync(
            SEED + 2,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const prefix = pick(r, [HELLO, HELLO, PRESENCE, PRESENCE, ...OTHERS]);
                const near = prefix === PRESENCE || prefix.includes('presence') ? MAX_PRESENCE_FRAME_CHARS : MAX_HELLO_CHARS;
                const least = prefix.length + 7;
                const length = Math.max(least + 1, pick(r, [near + r.int(-2, 2), near + r.int(-2, 2), r.int(least + 1, 2 * MAX_HELLO_CHARS), r.int(least + 1, 3 * MAX_PRESENCE_FRAME_CHARS)]));
                const raw = frameOf(prefix, length);
                const max = pick(r, [r.int(1, length - 1), length - 1, r.int(Math.min(length - 1, 200), length - 1)]);
                const kind = prefix === HELLO && length <= MAX_HELLO_CHARS ? 'hello' : prefix === PRESENCE && length <= MAX_PRESENCE_FRAME_CHARS ? 'presence' : null;
                const name = `a frame "${prefix}…" of ${length} characters, maxFrameChars ${max}`;
                holds(unshrinkable(raw) === kind, 'REQ-P40', () => `${name}: unshrinkable says ${show(unshrinkable(raw))}, not ${show(kind)}`);
                const told: unknown[][] = [];
                const hub = hubOf({ storage: new MemoryStorage(), create: () => book(1, 4, 4), maxFrameChars: max, onError: (...a: unknown[]) => void told.push(a) });
                try {
                    const w = wire(hub, 'a');
                    const hello = helloFrame(`k${r.int(1, 1e6)}`, { token: 'u' });
                    const joined = hello.length <= max && pick(r, [true, false]);
                    if (joined) {
                        await w.peer.message(hello);
                        await flushAll(2);
                        holds(w.frames[0]?.type === 'welcome', 'generator', () => `${name}: the hello was answered ${show(w.frames)}`);
                    }
                    const before = w.frames.length;
                    await w.peer.message(raw);
                    await flushAll(2);
                    const e = w.frames[before] as Extract<ServerMessage, { type: 'error' }> | undefined;
                    if (kind) {
                        const report = `a session's ${kind} of ${length} characters is larger than maxFrameChars (${max}), and the session would send it again on every attempt: it is stopped (REQ-S84)`;
                        holds(e?.type === 'error' && e.code === 'VERSION' && e.fatal === true && e.msg === `frame too large: this server takes frames of at most ${max} characters` && w.closes >= 1, 'REQ-P40,REQ-S84', () => `${name}: answered ${show(w.frames.slice(before))}, closed ${w.closes}`);
                        holds(told.length === 1 && told[0]![0] === (joined ? 'doc' : undefined) && told[0]![1] === report && told[0]![2] === undefined, 'REQ-S84', () => `${name}: the operator was told ${show(told)}`);
                    } else {
                        holds(e?.type === 'error' && e.code === 'PROTOCOL' && e.fatal === false && e.msg === 'frame too large' && w.closes >= 1, 'REQ-P40,REQ-P8', () => `${name}: answered ${show(w.frames.slice(before))}, closed ${w.closes}`);
                        holds(told.length === 0, 'REQ-S84', () => `${name}: the operator was told ${show(told)}`);
                    }
                    await w.peer.closed();
                    await flushAll(1);
                } finally {
                    await hub.close();
                }
            }),
        );
    });

    it('NR4, REQ-S44 / REQ-S71: a changeset the storage keeps refusing waits longer each time, and is refused at the spec\'s count and time', async () => {
        const MARK = 'refused-for-ever';
        const xop = (): Op[] => [cell(1, 1, MARK)];
        await checkAsync(
            SEED + 3,
            60,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                // `spec`: REQ-S44's proportions (R = 1 s, B = 30 s, M = 5 min by default): every wait of the changeset within B, and
                // M a few B; there REQ-S71 (1) gives its bound. `tight`: rounds shorter than the waits, any M; no bound there
                const spec = pick(r, [true, false]);
                const MAX = r.int(1, 5);
                const R = spec ? r.int(10, 400) : r.int(10, 2000);
                const B = spec ? R * 2 ** MAX * r.int(1, 2) : r.int(Math.max(1, Math.floor(R / 4)), 3 * R);
                const M = spec ? B * r.int(2, 8) : R * 2 ** r.int(2, 5);
                const snaps = pick(r, ['take', 'refuse', 'mark'] as const);
                const yEvery = pick(r, [true, false]);
                const tokens = Array.from({ length: r.int(1, 3) }, (_, i) => `x${i}`);
                let t = 1_000_000;
                const storage = new RefusingStorage({ now: () => t, mark: MARK, snaps });
                const hub = hubOf({ storage, create: () => book(1, 6, 6), now: () => t, room: { limits: { APPEND_RETRY_MS: R, APPEND_RETRY_MAX_MS: M, MAX_APPEND_FAILURES: MAX } } });
                const name = `${spec ? 'spec' : 'tight'}: R ${R}, M ${M}, MAX ${MAX}, B ${B}, snapshots ${snaps}, ${tokens.length} identit${tokens.length > 1 ? 'ies' : 'y'} of the refused writer, the other writer ${yEvery ? 'every round' : 'now and then'}`;
                const trace: string[] = [];
                let ySeq = 0;
                let refusedAt: number | null = null;
                const fails: number[] = [];
                let strikes = 0;
                /** where in the storage's log the changeset's last failure is */
                let lastFail = -1;
                const visit = async (who: 'x' | 'y'): Promise<void> => {
                    const w = wire(hub, `${who}${t}`);
                    try {
                        await w.peer.message(helloFrame(who === 'x' ? 'kx' : 'ky', { token: who === 'x' ? pick(r, tokens) : 'y' }));
                        await flushAll(2);
                        const welcome = w.frames.find((f) => f.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }> | undefined;
                        if (!welcome) {
                            trace.push(`${who}:no-welcome`);
                            return;
                        }
                        if (who === 'y') {
                            ySeq = Math.max(ySeq, welcome.seq) + 1;
                            await w.peer.message(submitFrame(ySeq, welcome.rev, [cell(2, 2, `y${ySeq}`)]));
                            await flushAll(2);
                            trace.push(`y:${w.frames.slice(1).map((f) => (f.type === 'error' ? f.code : f.type)).join(',')}`);
                            return;
                        }
                        // the model, at this submit: the record is forgotten once 2M passed since its last failure
                        if (fails.length > 0 && t - fails.at(-1)! > 2 * M) {
                            fails.length = 0;
                            strikes = 0;
                        }
                        const mustRefuse = fails.length > 0 && strikes >= Math.max(1, MAX - 1);
                        const logged = storage.log.length;
                        await w.peer.message(submitFrame(1, welcome.rev, xop()));
                        await flushAll(2);
                        const answers = w.frames.slice(1);
                        const tried = storage.log.slice(logged).some((e) => e.what === 'fail');
                        const unstorable = answers.some((f) => f.type === 'reject' && f.code === 'UNSTORABLE' && f.msg === 'the storage keeps refusing this changeset');
                        trace.push(`x@${t}:${answers.map((f) => (f.type === 'error' ? f.code : f.type === 'reject' ? `reject:${f.code}` : f.type)).join(',')}${tried ? ':tried' : ''}`);
                        holds(unstorable === mustRefuse && !(mustRefuse && tried), 'REQ-S71', () => `${name}: ${fails.length} failure(s), ${strikes} after a store: ${mustRefuse ? 'not refused' : 'refused'} (${trace.join(' ')})`);
                        if (unstorable) refusedAt = t;
                        if (tried) {
                            const k = fails.length;
                            const at = logged + storage.log.slice(logged).findIndex((e) => e.what === 'fail');
                            if (k > 0) {
                                const wait = Math.min(M, R * 2 ** (k - 1));
                                holds(t - fails.at(-1)! >= wait, 'REQ-S44', () => `${name}: tried again ${t - fails.at(-1)!} ms after its failure ${k}, before its wait of ${wait} ms (${trace.join(' ')})`);
                                // REQ-S71: a failure after a store since the one before is a strike
                                if (storage.log.slice(lastFail + 1, at).some((e) => e.what === 'store' || e.what === 'snap')) strikes++;
                            }
                            fails.push(t);
                            lastFail = at;
                        }
                    } finally {
                        await w.peer.closed();
                        await flushAll(1);
                    }
                };
                try {
                    for (let round = 0; round < 160 && refusedAt === null; round++) {
                        const order = pick(r, [['x', 'y'], ['y', 'x']] as const);
                        for (const who of order) if (who === 'x' || yEvery || pick(r, [true, false, false])) await visit(who);
                        if (fails.length > 0 && spec && yEvery && t - fails[0]! > M + (2 * MAX + 1) * B) break;
                        t += B;
                    }
                    if (spec && yEvery && fails.length > 0) {
                        const bound = M + (2 * MAX + 1) * B;
                        holds(refusedAt !== null && refusedAt - fails[0]! <= bound, 'REQ-S71', () => `${name}: ${refusedAt === null ? 'not refused' : `refused ${refusedAt - fails[0]!} ms`} after its first failure, bound ${bound} (${fails.length} failures, ${strikes} after a store; ${trace.join(' ')})`);
                    }
                } finally {
                    await hub.close();
                }
            }),
        );
    });
});
