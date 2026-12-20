/**
 * Family accounting of the protocol batch (R2P-6, R3P-8): what the room remembers of a client, and how far, and what a
 * session concludes from it.
 *
 * - AC1, 07 REQ-C34 / 08 INV-10: a changeset in flight when a snapshot welcome comes (never handed to a connection,
 *   refused by the server, sent under a key given up, committed, last sent on this very connection, or sent before the
 *   server's `forgot`), on the same connection or a new one: the session reports it as the table says, first row that
 *   holds: discarded, uncertain, or (committed) not at all.
 * - AC2, 06 REQ-S12 / 05 REQ-P23 / 08 INV-10: writers that come, commit and go, a room that snapshots often with a small
 *   MAX_BEHIND and is closed and opened again from its storage: a writer that comes back is told the seq of its last
 *   committed changeset, or a `forgot` above that changeset's revision (so that no session can take a committed
 *   changeset for a discarded one, REQ-C34 row 5).
 * - AC3, 06 REQ-S42 / REQ-S43 / REQ-S10: commits of any size against small SNAPSHOT_EVERY, SNAPSHOT_CHARS and
 *   MAX_LOG_CHARS: the room snapshots (and sends its check) exactly when SNAPSHOT_EVERY revisions or more than
 *   SNAPSHOT_CHARS characters of entries came since the last snapshot, and keeps in memory exactly the newest entries
 *   whose characters fit in MAX_LOG_CHARS (always the newest one), no older than MAX_BEHIND before the last snapshot.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { RECONNECT_MOST_MS, type ServerMessage } from '@univer-collab/protocol';
import { emptyBook } from '@univer-collab/ot';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room } from '../../../server/src/index';
import { connOf, hello, submit } from '../../../server/test/props/room-world';
import { ModelEditor } from '../../src/index';
import { cell, Peer } from './proto-peer';

const SEED = propsSeed(20271308);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const writer = (u: string) => ({ user: u, role: 'writer' as const });

describe('accounting (protocol): every changeset keeps one account, as far as the room remembers', () => {
    it('AC1, REQ-C34 / INV-10: the changeset in flight at a snapshot welcome is reported as the first row that holds says', () => {
        type How = 'offline' | 'reject-same' | 'reject-drop' | 'replaced' | 'drop' | 'same';
        const tally: Record<string, number> = {};
        check(
            SEED,
            500,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const how = pick(r, ['offline', 'reject-same', 'reject-drop', 'replaced', 'drop', 'drop', 'same', 'same'] as const satisfies readonly How[]);
                const pre = r.int(0, 3);
                const post = how === 'offline' ? 0 : r.int(0, 2);
                let failApply = false;
                class Editor extends ModelEditor {
                    override apply(ops: readonly Op[]): void {
                        if (failApply) {
                            failApply = false;
                            throw new Error('the editor could not apply it');
                        }
                        super.apply(ops);
                    }
                }
                const editor = new Editor(emptyBook());
                const peer = new Peer({ editor });
                const MARK = 'mine-mark';
                let otherSeq = 0;
                const remote = (): void => peer.deliver({ type: 'op', ...peer.entry([cell(5, otherSeq % 6, `p${otherSeq}`)], 'other', ++otherSeq) });
                let base0 = -1;
                let seq = -1;
                let wseq = 0;
                let forgot = 0;
                let fate = '';
                let reported = '';
                try {
                    peer.live();
                    for (let i = 0; i < pre; i++) remote();
                    if (how === 'offline') {
                        peer.drop();
                        editor.local(cell(1, 1, MARK));
                        peer.session.pump();
                        peer.clock.advance(RECONNECT_MOST_MS + 1);
                        peer.open();
                    } else {
                        base0 = peer.rev;
                        editor.local(cell(1, 1, MARK));
                        peer.session.pump();
                        const sub = peer.frames().filter((m) => m.type === 'submit').at(-1);
                        if (!sub) throw new Error(`the edit was not sent (${how}, ${pre} before; ${peer.session.phase}; ${show(peer.frames(true).map((m) => m.type))}; ${show(peer.events.map((e) => e.name))}; ${show(peer.heard('error'))})`);
                        seq = sub.seq as number;
                        for (let i = 0; i < post; i++) remote();
                        if (how === 'reject-same' || how === 'reject-drop') {
                            peer.deliver({ type: 'reject', seq, code: 'INVALID', msg: 'not taken' });
                            if (how === 'reject-drop') {
                                peer.drop();
                                peer.clock.advance(RECONNECT_MOST_MS + 1);
                                peer.open();
                            }
                        } else if (how === 'replaced') {
                            peer.deliver({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false });
                            peer.clock.advance(RECONNECT_MOST_MS + 1);
                            peer.open();
                        } else if (how === 'drop') {
                            peer.drop();
                            peer.clock.advance(RECONNECT_MOST_MS + 1);
                            peer.open();
                        } else {
                            failApply = true;
                            remote();
                        }
                        const committedHere = (how === 'drop' || how === 'same') && pick(r, [true, false]);
                        wseq = committedHere ? seq : 0;
                    }
                    forgot = pick(r, [0, Math.max(0, base0), base0 + 1, base0 + 2, base0 + r.int(3, 6)]);
                    // REQ-C34, first row that holds
                    const wired = how !== 'offline';
                    const refused = how === 'reject-same' || how === 'reject-drop';
                    const orphan = how === 'replaced';
                    const sameConn = how === 'same' || how === 'reject-same';
                    fate = !wired || refused ? 'discarded' : orphan ? 'uncertain' : wseq === seq ? 'committed' : sameConn ? 'discarded' : base0 + 1 >= forgot ? 'discarded' : 'uncertain';
                    const hasHello = peer.frames().some((m) => m.type === 'hello');
                    if (!hasHello) throw new Error(`${how}: no hello to answer`);
                    peer.welcome({ rev: Math.max(peer.rev, forgot), seq: wseq, forgot });
                    peer.runTasks();
                    const info = peer.heard('resync').at(-1)?.[0] as { discarded?: unknown; uncertain?: unknown } | undefined;
                    const inD = JSON.stringify(info?.discarded ?? []).includes(MARK);
                    const inU = JSON.stringify(info?.uncertain ?? []).includes(MARK);
                    reported = inD && inU ? 'both' : inD ? 'discarded' : inU ? 'uncertain' : 'committed';
                } finally {
                    peer.end();
                }
                tally[fate] = (tally[fate] ?? 0) + 1;
                holds(reported === fate, 'REQ-C34,INV-10', () => `${how}, ${pre} entries before it, ${post} after (first sent at ${base0}), welcome seq ${wseq} (the changeset's ${seq}), forgot ${forgot}: reported ${reported}, not ${fate}`);
            })
        );
        holds((tally.committed ?? 0) > 40 && (tally.discarded ?? 0) > 100 && (tally.uncertain ?? 0) > 60, 'generator', () => show(tally));
    });

    it('AC2, REQ-S12 / REQ-P23 / INV-10: a writer that comes back is told its last seq, or a forgot above that changeset\'s revision', async () => {
        type Ev = 'visit' | 'fill' | 'reopen' | 'return';
        await checkAsync(
            SEED + 1,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const limits = { MAX_BEHIND: r.int(1, 4), SNAPSHOT_EVERY: r.int(1, 4) };
                const keys = ['k0', 'k1', 'k2'];
                const evs: Ev[] = Array.from({ length: r.int(3, 14) }, () => pick(r, ['visit', 'visit', 'fill', 'fill', 'reopen', 'return'] as const));
                const storage = new MemoryStorage();
                let room = await Room.create('doc', storage, book(1, 4, 4), { limits });
                const conns = new Map<string, number>();
                const nextConn = (k: string): number => {
                    const n = (conns.get(k) ?? 0) + 1;
                    conns.set(k, n);
                    return n;
                };
                const seqs = new Map<string, number>();
                const last = new Map<string, { seq: number; rev: number }>();
                let rev = 0;
                let w = connOf('w', writer('uw'), 'kw');
                await room.join(w.conn, hello('kw', { conn: nextConn('kw') }), w.identity);
                const bad: string[] = [];
                const commit = async (c: ReturnType<typeof connOf>, key: string): Promise<boolean> => {
                    const s = (seqs.get(key) ?? 0) + 1;
                    seqs.set(key, s);
                    await room.receive(c.conn, submit(s, rev, [setCell(r.int(0, 3), r.int(0, 3), { c: v(`${key}.${s}`) })]));
                    const ack = c.frames.find((f) => f.type === 'ack' && f.seq === s) as Extract<ServerMessage, { type: 'ack' }> | undefined;
                    if (!ack) {
                        bad.push(`${key}'s changeset ${s} was not acknowledged: ${show(c.frames.at(-1))}`);
                        return false;
                    }
                    rev = ack.rev;
                    last.set(key, { seq: s, rev });
                    return true;
                };
                const comeBack = async (key: string): Promise<void> => {
                    const c = connOf(`${key}.${conns.get(key) ?? 0}`, writer(`u${key}`), key);
                    await room.join(c.conn, hello(key, { conn: nextConn(key) }), c.identity);
                    const wl = c.frames.find((f) => f.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }> | undefined;
                    const l = last.get(key);
                    if (!wl) bad.push(`${key} came back to no welcome`);
                    else if (l && wl.seq !== l.seq && !(wl.forgot > l.rev)) bad.push(`${key}, whose changeset ${l.seq} was committed at revision ${l.rev}, came back at revision ${rev} to seq ${wl.seq} and forgot ${wl.forgot}`);
                    else if (l && wl.seq !== l.seq && wl.seq !== 0) bad.push(`${key} came back to seq ${wl.seq}, not ${l.seq} or 0`);
                    await room.leave(c.conn);
                };
                try {
                    for (const ev of evs) {
                        if (bad.length > 0) break;
                        if (ev === 'visit') {
                            const key = pick(r, keys);
                            const c = connOf(`${key}.v`, writer(`u${key}`), key);
                            await room.join(c.conn, hello(key, { conn: nextConn(key) }), c.identity);
                            for (let i = r.int(0, 2); i > 0; i--) if (!(await commit(c, key))) break;
                            await room.leave(c.conn);
                        } else if (ev === 'fill') {
                            for (let i = r.int(1, 6); i > 0; i--) if (!(await commit(w, 'kw'))) break;
                        } else if (ev === 'reopen') {
                            await room.close();
                            const again = await Room.open('doc', storage, { limits });
                            if (!again) {
                                bad.push('the room could not be opened again');
                                break;
                            }
                            room = again;
                            w = connOf('w', writer('uw'), 'kw');
                            await room.join(w.conn, hello('kw', { conn: nextConn('kw') }), w.identity);
                        } else await comeBack(pick(r, keys));
                    }
                    for (const key of keys) if (bad.length === 0) await comeBack(key);
                } finally {
                    await room.close();
                }
                holds(bad.length === 0, 'REQ-S12,REQ-P23,INV-10', () => `MAX_BEHIND ${limits.MAX_BEHIND}, a snapshot every ${limits.SNAPSHOT_EVERY}, ${evs.join(', ')}: ${bad.join('; ')}`);
            })
        );
    });

    it('AC3, REQ-S42 / REQ-S43 / REQ-S10: snapshots by revisions and by characters, and the log kept in memory by characters', async () => {
        await checkAsync(
            SEED + 2,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const limits = { SNAPSHOT_EVERY: r.int(2, 12), SNAPSHOT_CHARS: r.int(200, 3000), MAX_LOG_CHARS: r.int(200, 3000), MAX_BEHIND: r.int(1, 20) };
                const n = r.int(1, 25);
                const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), { limits });
                const a = connOf('a', writer('ua'), 'ka');
                const b = connOf('b', writer('ub'), 'kb');
                const bad: string[] = [];
                // the model
                let lastSnap = 0;
                let unsnapshotted = 0;
                let floor = 0;
                const sizes: number[] = [];
                const snaps: number[] = [];
                try {
                    await room.join(a.conn, hello('ka', { conn: 1 }), a.identity);
                    await room.join(b.conn, hello('kb', { conn: 1 }), b.identity);
                    for (let rev = 1; rev <= n && bad.length === 0; rev++) {
                        const text = 'x'.repeat(pick(r, [r.int(1, 20), r.int(20, 400), r.int(400, 2500)]));
                        await room.receive(a.conn, submit(rev, rev - 1, [setCell(rev % 4, 0, { c: v(text) })]));
                        const op = b.frames.find((f) => f.type === 'op' && (f as { rev: number }).rev === rev) as (ServerMessage & Record<string, unknown>) | undefined;
                        if (!op) {
                            bad.push(`commit ${rev}: no entry sent (${show(a.frames.at(-1))})`);
                            break;
                        }
                        const { type: _t, ...entry } = op;
                        const size = JSON.stringify(entry).length;
                        sizes.push(size);
                        unsnapshotted += size;
                        // REQ-S43: the oldest go until what is left fits, the newest always stays
                        let chars = sizes.slice(floor).reduce((x, y) => x + y, 0);
                        while (rev - floor > 1 && chars > limits.MAX_LOG_CHARS) chars -= sizes[floor++]!;
                        // REQ-S10, REQ-S42
                        if (rev - lastSnap >= limits.SNAPSHOT_EVERY || unsnapshotted > limits.SNAPSHOT_CHARS) {
                            snaps.push(rev);
                            lastSnap = rev;
                            unsnapshotted = 0;
                            floor = Math.max(floor, rev - limits.MAX_BEHIND);
                        }
                        const kept = room.entries().map((e) => e.rev);
                        const want = Array.from({ length: rev - floor }, (_, i) => floor + 1 + i);
                        if (show(kept) !== show(want)) bad.push(`after commit ${rev} (sizes ${show(sizes)}): the room keeps ${show(kept)}, not ${show(want)}`);
                        const checks = a.frames.filter((f) => f.type === 'check').map((f) => (f as { rev: number }).rev);
                        if (show(checks) !== show(snaps)) bad.push(`after commit ${rev} (sizes ${show(sizes)}): snapshots at ${show(checks)}, not ${show(snaps)}`);
                    }
                } finally {
                    await room.close();
                }
                holds(bad.length === 0, 'REQ-S42,REQ-S43,REQ-S10', () => `${show(limits)}: ${bad[0]}`);
            })
        );
    });
});
