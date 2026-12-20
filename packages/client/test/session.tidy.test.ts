/**
 * The wrap-up tidy of the protocol (docs/reviews/2026-12-14-wrapup-triage-server.md), the session, point tests:
 *
 * - R24P-B1 (07 REQ-C88): the session drops the presence state the server refused **before** it emits the `error` event, so a
 *   state the host sets again from its `error` listener (where it hears why) is kept and sent after the next welcome. Round
 *   24's code dropped it after the event: the new state was lost and never sent (reviewer B's `b2-c88-listener`).
 * - R24P-B2: four of reviewer B's one-line mutants of `session.ts` survived the project's tests although the code is right;
 *   B's `b11`, `b13` and `b14 a|b` kill them, ported here: the `refused` event's `reason` is a string whatever the editor
 *   handed over (07 REQ-C47); a frame held behind a catch-up that is no `error` is not heard as one when the connection
 *   closes (REQ-C40); an `ack` for nothing in flight is ignored, and one that skips revisions is a protocol fault (REQ-C14).
 * - B's QB1 (07 REQ-C67, 10 LIM-182 (3)): a deferred pump whose callback never runs leaves `pumpScheduled` set; later edits
 *   wait for the next pump from any source: the next pong with a digest, here within one heartbeat (`PING_INTERVAL_MS`;
 *   reviewer B's `b4-lost-schedule`: 12 000 ms of 15 000).
 *
 * The final tidy (docs/reviews/2026-12-14-final-tidy.md), wrap-up reviewer B's findings:
 *
 * - RW-B1 (07 REQ-C67, REQ-C89, 10 LIM-182 (3)): that bound is about two heartbeats, not one. A pong without a digest runs
 *   no pump, and the room gives none for a ping when it computed a digest of an older revision within DIGEST_INTERVAL_MS
 *   (06 REQ-S45). B's `t3b-lost-schedule-targeted leaves` timeline, ported: the edit is committed at the second heartbeat
 *   after it (23 499 ms), at the first with the room's pacing switched off (8 499 ms); the spec now says so.
 * - RW-B3 (07 REQ-C14): an ack for another seq than the one in flight, at the next revision, is an answer to something
 *   already settled: ignored (B's mutant SS06 took it for the answer; B's `t4-ack-wrong-seq` kills it, ported).
 */
import type { Op } from '@univer-collab/ot';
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

function world() {
    const clock = new FakeClock();
    const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true });
    const net = new Net(hub);
    const mk = (name: string, extra: Record<string, unknown> = {}) => {
        const editor = (extra.editor as ModelEditor | undefined) ?? new ModelEditor(emptyBook());
        const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule: (f: () => void) => void clock.setTimeout(f, 0), newKey: () => `${name}.key`, firstSeq: () => 0, ...extra } as never);
        const errors: { code: string; msg: string }[] = [];
        session.on('error', (e) => errors.push(e));
        return { session, editor, errors };
    };
    const run = async (rounds = 10, ms = 1000) => {
        for (let i = 0; i < rounds; i++) {
            await net.settle();
            clock.advance(ms);
        }
        await net.settle();
    };
    return { clock, hub, net, mk, run };
}

/** a frame from "the server" on A's live connection, as a faulty or refusing server sends it */
const forge = (net: Net, name: string, m: unknown) => net.live(name).at(-1)!.down.push({ kind: 'frame', raw: JSON.stringify(m) });

describe('tidy, R24P-B1 / 07 REQ-C88: a presence state the host sets again in its error listener is kept (reviewer B\'s b2)', () => {
    it('the state set from the listener reaches the other member after the next welcome', async () => {
        const w = world();
        const A = w.mk('A');
        const B = w.mk('B');
        A.session.start();
        B.session.start();
        await w.run(3);
        let reacted = false;
        A.session.on('error', (e) => {
            if (!reacted && e.msg.startsWith('presence:')) {
                reacted = true;
                A.session.setPresence({ again: 'set in the error listener' });
            }
        });
        A.session.setPresence({ first: 1 });
        await w.run(2);
        expect(B.session.peers.get(A.session.clientId)?.state).toEqual({ first: 1 });
        // the refusal the real server sends for a refused state (05 REQ-P68)
        forge(w.net, 'A', { type: 'error', code: 'PROTOCOL', msg: 'presence: too large', fatal: false });
        await w.run(20);
        expect(reacted).toBe(true);
        expect(A.session.phase).toBe('live');
        expect(B.session.peers.get(A.session.clientId)?.state ?? null).toEqual({ again: 'set in the error listener' });
    });
    it('without a new state from the listener the refused one is dropped and not sent again (REQ-C88 as before)', async () => {
        const w = world();
        const A = w.mk('A');
        const B = w.mk('B');
        A.session.start();
        B.session.start();
        await w.run(3);
        A.session.setPresence({ first: 1 });
        await w.run(2);
        forge(w.net, 'A', { type: 'error', code: 'PROTOCOL', msg: 'presence: too large', fatal: false });
        await w.run(20);
        expect(A.errors.map((e) => e.msg)).toEqual(['presence: too large']);
        expect(A.session.phase).toBe('live');
        expect(B.session.peers.get(A.session.clientId)?.state ?? null).toBe(null);
    });
});

describe('tidy, R24P-B2 / 07 REQ-C47: the refused event\'s reason is a string whatever the editor handed over (reviewer B\'s b11)', () => {
    it('a number, undefined, null, an object, an Error and an array come out as strings; a long string as it was', async () => {
        const w = world();
        const model = new ModelEditor(emptyBook());
        let refuse: ((r: { reason: unknown }) => void) | null = null;
        const editor = Object.create(model) as ModelEditor & { onRefused: unknown };
        editor.onRefused = (cb: (r: { reason: unknown }) => void) => {
            refuse = cb;
            return () => (refuse = null);
        };
        const A = w.mk('A', { editor });
        const got: { reason: unknown }[] = [];
        A.session.on('refused', (e) => got.push(e));
        A.session.start();
        await w.run(5);
        expect(refuse).not.toBe(null);
        const long = 'x'.repeat(3000);
        const cases: [unknown, string | null][] = [['too many rows', 'too many rows'], [long, long], [5, null], [undefined, null], [null, null], [{ a: 1 }, null], [new Error('boom'), 'boom'], [[1, 2], null]];
        for (const [reason, want] of cases) {
            got.length = 0;
            refuse!({ reason });
            expect(got.length).toBe(1);
            expect(typeof got[0]!.reason).toBe('string');
            if (want !== null) expect(got[0]!.reason).toBe(want);
        }
    });
});

describe('tidy, R24P-B2 / 07 REQ-C40: a frame held behind a catch-up that is no error is not heard as one (reviewer B\'s b13)', () => {
    it('B\'s presence waits behind A\'s unfinished catch-up when the connection closes: no error event, A goes live again', async () => {
        const w = world();
        let blocked = false;
        const ac = w.net.connector('A');
        const A = w.mk('A', { limits: { CATCHUP_SLICE_WORK: 0, CATCHUP_SLICE_MS: 0 }, connect: (h: never) => (blocked ? (() => { throw new Error('offline'); })() : ac(h)) });
        const B = w.mk('B');
        A.session.start();
        B.session.start();
        await w.run(5);
        blocked = true; // A cannot connect while B works
        await w.net.cut(w.net.live('A')[0]!);
        for (let i = 0; i < 4; i++) {
            B.editor.local(cell(`m_b${i}`, i, 0));
            await w.run(3);
        }
        blocked = false;
        for (let i = 0; i < 120 && !w.net.live('A')[0]; i++) w.clock.advance(1000);
        const link = w.net.live('A')[0]!;
        await w.net.stepDown(link); // open: A's hello
        await w.net.stepUp(link); // the welcome with the 4 entries
        await w.net.stepDown(link); // the catch-up starts, cut into slices; the next slice's timer has not fired
        const before = A.session.stats.held;
        B.session.setPresence({ n: 1 });
        await w.net.stepUp(w.net.live('B')[0]!); // the server sends it to A
        while (await w.net.stepDown(link));
        expect(A.session.stats.held - before).toBe(1);
        await w.net.cut(link); // the connection closes with that frame held
        const atClose = A.errors.filter((e) => e.code !== 'CONNECT_FAILED');
        await w.run(120);
        expect(atClose).toEqual([]);
        expect(A.errors.filter((e) => e.code !== 'CONNECT_FAILED')).toEqual([]);
        expect(A.session.phase).toBe('live');
    });
});

describe('tidy, R24P-B2 / 07 REQ-C14: acks a faulty server sends (reviewer B\'s b14)', () => {
    async function one() {
        const w = world();
        const A = w.mk('A');
        A.session.start();
        await w.run(5);
        const resyncs: unknown[] = [];
        A.session.on('resync', (i) => resyncs.push(i));
        const s = A.session as unknown as { serverRev: number; reason?: string; detail?: string; inflight: { seq: number } | null; client: string };
        return { w, A, s, resyncs };
    }
    it('a: an ack for nothing in flight, at a revision ahead: an answer to something settled, ignored', async () => {
        const { w, A, s, resyncs } = await one();
        const rev0 = s.serverRev;
        forge(w.net, 'A', { type: 'ack', seq: 7, rev: rev0 + 5, h: '0'.repeat(16) });
        while (await w.net.stepDown(w.net.live('A')[0]!));
        expect(resyncs).toEqual([]);
        expect(A.session.phase).toBe('live');
        expect(s.reason).toBe(undefined);
    });
    it('b: an ack for the changeset in flight at a revision that skips ahead: resync for a protocol fault, the id kept', async () => {
        const { w, A, s } = await one();
        const rev0 = s.serverRev;
        A.editor.local(cell('m_x', 0, 0));
        w.clock.advance(1); // the pump: the submit is on its way, not delivered
        const seq = s.inflight?.seq;
        expect(typeof seq).toBe('number');
        const client = s.client;
        forge(w.net, 'A', { type: 'ack', seq, rev: rev0 + 3, h: '0'.repeat(16) });
        while (await w.net.stepDown(w.net.live('A')[0]!));
        expect(s.reason).toBe('protocol');
        expect(String(s.detail)).toBe(`ack for revision ${rev0 + 3} after ${rev0}`);
        expect(s.client).toBe(client);
    });
    it('RW-B3, c: an ack for another seq than the one in flight, at the next revision: an answer to something settled, ignored; the real ack commits the changeset (reviewer B\'s t4)', async () => {
        const { w, A, s, resyncs } = await one();
        const rev0 = s.serverRev;
        A.editor.local(cell('m_x', 0, 0));
        w.clock.advance(1); // the pump: the submit is on its way, not delivered
        const seq = s.inflight?.seq;
        expect(typeof seq).toBe('number');
        const client = s.client;
        forge(w.net, 'A', { type: 'ack', seq: seq! + 50, rev: rev0 + 1, h: '0'.repeat(16) });
        while (await w.net.stepDown(w.net.live('A')[0]!));
        expect({ phase: A.session.phase, resyncs: resyncs.length, client: s.client === client, inflight: s.inflight?.seq }).toEqual({ phase: 'live', resyncs: 0, client: true, inflight: seq });
        await w.run(5);
        expect({ settled: A.session.settled, revision: s.serverRev, resyncs: resyncs.length }).toEqual({ settled: true, revision: rev0 + 1, resyncs: 0 });
    });
});

describe('tidy, QB1 / 07 REQ-C67, 10 LIM-182 (3): a deferred pump that never runs delays edits by at most one heartbeat (reviewer B\'s b4)', () => {
    for (const mode of ['drop-first', 'never'] as const)
        it(`${mode}: both edits are committed within PING_INTERVAL_MS of the first; schedule is asked once`, async () => {
            const w = world();
            let calls = 0;
            const schedule = (f: () => void) => {
                calls++;
                if (mode === 'never' || calls === 1) return;
                void w.clock.setTimeout(f, 0);
            };
            const A = w.mk('A', { schedule });
            const commits: number[] = [];
            const marks: string[] = [];
            A.session.on('commit', (c) => {
                if (!c.own) return;
                commits.push(w.clock.t);
                marks.push(...[...JSON.stringify(c.ops).matchAll(/"(e[12])"/g)].map((m) => m[1]!));
            });
            A.session.start();
            const run = async (ms: number) => {
                const end = w.clock.t + ms;
                while (w.clock.t < end) {
                    await w.net.settle();
                    w.clock.advance(250);
                }
                await w.net.settle();
            };
            await run(3000);
            const t0 = w.clock.t;
            A.editor.local(cell('e1', 0));
            await run(1000);
            A.editor.local(cell('e2', 1));
            await run(60_000);
            expect(calls).toBe(1);
            expect(marks.sort()).toEqual(['e1', 'e2']);
            expect(Math.max(...commits) - t0).toBeLessThanOrEqual(15_000);
        });
});

describe('tidy, RW-B1 / 07 REQ-C67, REQ-C89, 10 LIM-182 (3): a deferred pump that never runs delays an edit by at most about two heartbeats, since a pong without a digest pumps nothing (reviewer B\'s t3b leaves)', () => {
    /** 05 §14, 06 REQ-S45, written out */
    const PING = 15_000;
    const DIGEST = 10_000;
    /**
     * B's `leaves` timeline: C (a heartbeat) pings at 15 000, the room computes the digest of revision r0 and checks the
     * others; C commits r1 at 16 000 and leaves at 16 200; A, whose `schedule` takes the pump and never calls it, edits at
     * 16 500; its heartbeats come at 24 999 and 39 999 (it started at 9 999). B is a member without a heartbeat.
     */
    async function leaves(pacing: boolean) {
        const clock = new FakeClock();
        const hub = new Hub({ storage: new MemoryStorage(), create: () => initial, now: () => clock.t, anonymousWriters: true, ...(pacing ? {} : { room: { limits: { DIGEST_INTERVAL_MS: 0 } } }) });
        const net = new Net(hub);
        const pongs: string[] = [];
        net.onDown = (link, raw) => {
            if (link.name === 'A' && raw.includes('"type":"pong"')) pongs.push(`${clock.t} ${raw.includes('"digest"') ? 'with' : 'without'} digest`);
        };
        const mk = (name: string, schedule: (f: () => void) => void, limits?: Record<string, number>) => {
            const editor = new ModelEditor(emptyBook());
            const session = new Session({ unit: 'doc', editor, connect: net.connector(name), clock, random: () => 0.5, schedule, newKey: () => `${name}.key`, firstSeq: () => 0, ...(limits ? { limits } : {}) } as never);
            return { editor, session };
        };
        const A = mk('A', () => undefined);
        const B = mk('B', (f) => f(), { PING_INTERVAL_MS: 2_000_000_000 });
        const C = mk('C', (f) => f());
        const commits: number[] = [];
        A.session.on('commit', (c) => {
            if (c.own) commits.push(clock.t);
        });
        const at = async (t: number) => {
            while (clock.t < t) {
                await net.settle();
                clock.advance(Math.min(1, t - clock.t));
            }
            await net.settle();
        };
        C.session.start();
        B.session.start();
        await at(9999);
        A.session.start();
        await at(16_000);
        C.editor.local(cell('c0', 1));
        await at(16_200);
        await C.session.close();
        await at(16_500);
        const edit = clock.t;
        A.editor.local(cell('a1', 0));
        await at(60_000);
        return { edit, commits, after: pongs.filter((p) => Number(p.split(' ')[0]) > edit) };
    }
    it('with the room\'s pacing: the first heartbeat after the edit gets a pong without a digest; the edit is committed at the second (23 499 ms: more than one heartbeat, within PING_INTERVAL_MS + DIGEST_INTERVAL_MS)', async () => {
        const r = await leaves(true);
        expect(r.edit).toBe(16_500);
        expect(r.after.slice(0, 2)).toEqual(['24999 without digest', '39999 with digest']);
        expect(r.commits).toEqual([39_999]);
        const waited = r.commits[0]! - r.edit;
        expect(waited).toBeGreaterThan(PING);
        expect(waited).toBeLessThanOrEqual(PING + DIGEST);
    });
    it('control, the pacing switched off (DIGEST_INTERVAL_MS 0): the first heartbeat after the edit gets the digest and commits it (8 499 ms)', async () => {
        const r = await leaves(false);
        expect(r.after[0]).toBe('24999 with digest');
        expect(r.commits).toEqual([24_999]);
        expect(r.commits[0]! - r.edit).toBeLessThanOrEqual(PING);
    });
});
