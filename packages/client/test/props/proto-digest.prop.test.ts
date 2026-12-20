/**
 * Family digest of the protocol batch (R1P-30, R2P-14, R3P-12), with history-hash (R1P-3): how the two ends find out that
 * they hold different states.
 *
 * - DG1, 05 REQ-P19 / 06 REQ-S45 / REQ-S10: a room's pongs and checks under commits, pings that name the room's revision,
 *   another one or none, snapshots every few commits and a clock that moves: a pong carries a digest only for a ping
 *   that names the room's revision, and then the one the room has for it, or one computed only when none was computed
 *   within DIGEST_INTERVAL_MS; every digest the room sends is the digest of its state at the revision it names; a digest
 *   computed for a pong goes to every other member as a check, and each snapshot sends one to every member.
 * - DG2, 05 REQ-P19 / 07 REQ-C20: a session with edits in flight, waiting or none, heartbeats and checks or pongs that
 *   agree or not: a ping names the session's revision exactly when nothing of its own is unconfirmed; a check or a pong
 *   with a digest, at the session's revision, while nothing is unconfirmed, that differs from the editor's restarts it
 *   (`diverged`, a hello that asks for the state); nothing else does.
 * - DG3, 06 REQ-S9 (`tailFor`), 05 REQ-P19: a hello whose `have` names a revision the room keeps and the history hash the
 *   room has at that revision is answered with the entries after it; any other hash (another history at the same
 *   revision), or a revision the room does not keep, gets the state.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { chainHash, LIMITS, type ServerMessage } from '@univer-collab/protocol';
import { digestBook, emptyBook } from '@univer-collab/ot';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room } from '../../../server/src/index';
import { connOf, hello, submit } from '../../../server/test/props/room-world';
import { ModelEditor } from '../../src/index';
import { cell, Peer } from './proto-peer';

const SEED = propsSeed(20271307);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const writer = (u: string) => ({ user: u, role: 'writer' as const });

describe('digest (protocol): a different state is found, and only then', () => {
    it('DG1, REQ-P19 / REQ-S45 / REQ-S10: the room gives a digest only for its own revision, paced, and always the right one', async () => {
        type Ev = 'commit' | 'ping' | 'pingOther' | 'pingNone' | 'advance';
        await checkAsync(
            SEED,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const interval = pick(r, [1000, 10_000]);
                const every = r.int(2, 6);
                const evs: Ev[] = Array.from({ length: r.int(4, 24) }, () => pick(r, ['commit', 'commit', 'ping', 'ping', 'pingOther', 'pingNone', 'advance'] as const));
                let t = r.int(0, 100_000);
                const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { now: () => t, limits: { DIGEST_INTERVAL_MS: interval, SNAPSHOT_EVERY: every } });
                const a = connOf('a', writer('ua'), 'ka');
                const b = connOf('b', writer('ub'), 'kb');
                const bad: string[] = [];
                // the model
                let rev = 0;
                let snapRev = 0;
                let digestRev: number | null = null;
                let digestTime: number | null = null;
                const checksA: string[] = [];
                const checksB: string[] = [];
                const digestNow = (): string => digestBook(room.state());
                const computed = (): void => {
                    if (digestRev !== rev) {
                        digestRev = rev;
                        digestTime = t;
                    }
                };
                try {
                    await room.join(a.conn, hello('ka', { conn: 1 }), a.identity);
                    await room.join(b.conn, hello('kb', { conn: 1 }), b.identity);
                    let seq = 0;
                    for (const ev of evs) {
                        if (ev === 'advance') {
                            t += r.int(0, 2 * interval);
                            continue;
                        }
                        if (ev === 'commit') {
                            await room.receive(a.conn, submit(++seq, rev, [setCell(r.int(0, 3), r.int(0, 3), { c: v(`x${seq}`) })]));
                            if (!a.frames.some((f) => f.type === 'ack' && f.seq === seq)) {
                                bad.push(`commit ${seq}: no ack (${show(a.frames.at(-1))})`);
                                break;
                            }
                            rev++;
                            if (rev - snapRev >= every) {
                                computed();
                                snapRev = rev;
                                const d = `${rev}:${digestNow()}`;
                                checksA.push(d);
                                checksB.push(d);
                            }
                            continue;
                        }
                        const named = ev === 'ping' ? rev : ev === 'pingOther' ? pick(r, [rev + 1, Math.max(0, rev - 1) === rev ? rev + 2 : rev - 1]) : undefined;
                        const before = a.frames.length;
                        await room.receive(a.conn, { type: 'ping', t: 7, ...(named === undefined ? {} : { rev: named }) });
                        const pong = a.frames.slice(before).find((f) => f.type === 'pong') as Extract<ServerMessage, { type: 'pong' }> | undefined;
                        let want: string | null = null;
                        if (named === rev) {
                            const had = digestRev === rev;
                            if (had) want = digestNow();
                            else if (!(digestTime !== null && t - digestTime < interval)) {
                                computed();
                                want = digestNow();
                                checksB.push(`${rev}:${want}`);
                            }
                        }
                        const got = pong?.digest ?? null;
                        if (!pong) bad.push(`${ev} ${String(named)}: no pong`);
                        else if (got !== want || (want !== null && pong.rev !== rev)) bad.push(`${ev} naming ${String(named)} at revision ${rev}, time ${t} (last digest at ${String(digestTime)} for ${String(digestRev)}): pong ${show(pong)}, the digest wanted ${String(want)}`);
                    }
                    // REQ-S10: close() snapshots what came after the last snapshot, and says so with a check
                    if (rev > snapRev) {
                        const d = `${rev}:${digestNow()}`;
                        checksA.push(d);
                        checksB.push(d);
                    }
                } finally {
                    await room.close();
                }
                const name = `interval ${interval}, a snapshot every ${every}, ${evs.join(', ')}`;
                holds(bad.length === 0, 'REQ-P19,REQ-S45', () => `${name}: ${bad.join('; ')}`);
                const told = (c: typeof a) => c.frames.filter((f) => f.type === 'check').map((f) => `${(f as { rev: number }).rev}:${(f as { digest: string }).digest}`);
                holds(show(told(b)) === show(checksB), 'REQ-S45,REQ-S10,REQ-P19', () => `${name}: b was sent the checks ${show(told(b))}, not ${show(checksB)}`);
                holds(show(told(a)) === show(checksA), 'REQ-S45,REQ-S10,REQ-P19', () => `${name}: a was sent the checks ${show(told(a))}, not ${show(checksA)}`);
            })
        );
    });

    it('DG2, REQ-P19 / REQ-C20: the ping names the revision when nothing is unconfirmed; a differing digest then restarts the session, nothing else does', () => {
        type Ev = 'edit' | 'ack' | 'tick' | 'check';
        const tally: Record<string, number> = {};
        check(
            SEED + 1,
            400,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const evs: Ev[] = Array.from({ length: r.int(2, 9) }, () => pick(r, ['edit', 'ack', 'tick', 'check', 'check'] as const));
                const editor = new ModelEditor(emptyBook());
                const peer = new Peer({ editor });
                const bad: string[] = [];
                let inflight = false;
                let buffered = 0;
                let ticks = 0;
                let edits = 0;
                let restarted = false;
                const done: string[] = [];
                const hellos = (): number => peer.frames(true).filter((m) => m.type === 'hello').length;
                /** a frame with a digest: agreeing with the editor or not, at the session's revision or not */
                const digestFrame = (kind: 'check' | 'pong'): void => {
                    const atRev = pick(r, [true, true, false]);
                    const agree = pick(r, [true, false]);
                    const at = atRev ? peer.rev : peer.rev + 1;
                    const mine = editor.digest();
                    const digest = agree ? mine : digestBook(book(1, 2, 2)) === mine ? digestBook(book(1, 3, 3)) : digestBook(book(1, 2, 2));
                    const settled = !inflight && buffered === 0;
                    const before = hellos();
                    peer.deliver(kind === 'check' ? { type: 'check', rev: at, digest } : { type: 'pong', t: 0, rev: at, digest });
                    const wanted = settled && atRev && !agree;
                    const asked = peer.frames().slice(-1)[0]?.type === 'hello' && hellos() === before + 1;
                    const what = `a ${kind} ${agree ? 'agreeing' : 'differing'} at ${atRev ? 'the' : 'another'} revision, ${settled ? 'nothing unconfirmed' : `${inflight ? 'one in flight' : ''} ${buffered} waiting`}`;
                    done.push(what);
                    if (wanted !== (asked && peer.session.phase === 'resyncing')) bad.push(`${what}: ${asked ? 'restarted' : 'not restarted'} (${peer.session.phase})`);
                    if (wanted) {
                        restarted = true;
                        const info = peer.frames().at(-1)!;
                        if (info.snapshot === false || 'have' in info) bad.push(`${what}: the hello does not ask for the state`);
                    }
                };
                try {
                    peer.live();
                    for (const ev of evs) {
                        if (restarted || bad.length > 0) break;
                        if (ev === 'edit') {
                            editor.local(cell(edits % 6, 1, `d${edits++}`));
                            peer.session.pump();
                            if (inflight) buffered++;
                            else inflight = true;
                            done.push('edit');
                        } else if (ev === 'ack') {
                            if (!inflight) continue;
                            peer.ack();
                            peer.runTasks();
                            inflight = buffered > 0;
                            buffered = 0;
                            done.push('ack');
                        } else if (ev === 'tick') {
                            if (ticks++ >= 3) continue;
                            const before = peer.frames().length;
                            peer.clock.advance(LIMITS.PING_INTERVAL_MS);
                            const ping = peer.frames().slice(before).find((m) => m.type === 'ping');
                            const settled = !inflight && buffered === 0;
                            done.push(`tick (${settled ? 'settled' : 'not settled'})`);
                            if (!ping) bad.push('tick: no ping');
                            else if (('rev' in ping) !== settled || (settled && ping.rev !== peer.rev)) bad.push(`tick: the ping ${show(ping)} with ${settled ? 'nothing unconfirmed' : 'something unconfirmed'} at revision ${peer.rev}`);
                            else if (pick(r, [true, false])) peer.deliver({ type: 'pong', t: 0 });
                            else digestFrame('pong');
                        } else digestFrame('check');
                    }
                } finally {
                    peer.end();
                }
                tally[restarted ? 'restarted' : 'not'] = (tally[restarted ? 'restarted' : 'not'] ?? 0) + 1;
                holds(bad.length === 0, 'REQ-C20,REQ-P19', () => `${done.join('; ')}: ${bad.join('; ')}`);
            })
        );
        holds((tally.restarted ?? 0) > 60 && (tally.not ?? 0) > 60, 'generator', () => show(tally));
    });

    it('DG3, REQ-S9 / REQ-P19: a hello\'s have is continued exactly when its hash is the room\'s at a revision the room keeps', async () => {
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const commits = r.int(0, 8);
                const behind = r.int(1, 6);
                const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { limits: { MAX_BEHIND: behind } });
                const a = connOf('a', writer('ua'), 'ka');
                let have: { rev: number; h: string } = { rev: 0, h: '' };
                let wantTail: Op[][] | null = null;
                let got: ServerMessage | undefined;
                try {
                    await room.join(a.conn, hello('ka', { conn: 1 }), a.identity);
                    const w = a.frames.find((f) => f.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>;
                    // the room's history hash at each revision, as its frames said
                    const hashes = [w.h];
                    const opsAt: Op[][] = [];
                    for (let i = 1; i <= commits; i++) {
                        const ops = [setCell(i % 4, 0, { c: v(`h${i}`) })];
                        await room.receive(a.conn, submit(i, i - 1, ops));
                        const ack = a.frames.find((f) => f.type === 'ack' && f.seq === i) as Extract<ServerMessage, { type: 'ack' }> | undefined;
                        if (!ack) throw new Error(`commit ${i} was not acknowledged`);
                        hashes.push(ack.h);
                        opsAt.push(ops);
                    }
                    const at = r.int(0, commits + 1);
                    const kind = pick(r, ['ours', 'ours', 'other'] as const);
                    const theirs = at <= commits ? hashes[at]! : hashes[commits]!;
                    have = { rev: at, h: kind === 'ours' ? theirs : chainHash(theirs, 'someone else', 1, []) };
                    const kept = at <= commits && commits - at <= behind;
                    wantTail = kind === 'ours' && kept ? opsAt.slice(at) : null;
                    const c = connOf('c', writer('uc'), 'kc');
                    await room.join(c.conn, hello('kc', { conn: 1, have }), c.identity);
                    got = c.frames.find((f) => f.type === 'welcome');
                } finally {
                    await room.close();
                }
                const wl = got as (Extract<ServerMessage, { type: 'welcome' }> & { ops?: { ops: Op[] }[]; snapshot?: unknown }) | undefined;
                const name = `${commits} commits (MAX_BEHIND ${behind}), have ${show(have)}`;
                holds(wl !== undefined, 'REQ-S9', () => `${name}: no welcome`);
                if (wantTail === null) holds(wl!.snapshot !== undefined && wl!.ops === undefined, 'REQ-S9,REQ-P19', () => `${name}: continued with ${show(wl!.ops)}, not given the state`);
                else holds(wl!.snapshot === undefined && show((wl!.ops ?? []).map((e) => e.ops)) === show(wantTail), 'REQ-S9', () => `${name}: ${wl!.snapshot !== undefined ? 'given the state' : `entries ${show(wl!.ops)}`}, not the ${wantTail!.length} entries after it`);
            })
        );
    });
});
