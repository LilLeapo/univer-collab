/**
 * Family client-id of the protocol batch (R2P-2, R2P-3, R2S-3, R3P-4): whose connection a client id is, and when a session
 * takes a key of its own.
 *
 * - CI1, 05 REQ-P22 / REQ-P24 / 06 REQ-S28: hellos of one or two keys on several connections, with any connection numbers
 *   (`conn`, absent counting as 0), in any order, through a real `Hub` or to a `Room` with its default options: the client id of a welcome is clientIdOf(key)
 *   (the first 22 characters of the base64url SHA-256 of the key's UTF-8), never the key; each client id has at most one
 *   connection, the one whose hello has the largest number so far: a hello numbered no higher than the holder's is
 *   refused with REPLACED and closed; a higher one takes over, and the holder is told REPLACED and closed.
 * - CI2, 07 REQ-C18 / REQ-C19 / REQ-C21 / REQ-C36 / REQ-C38 / REQ-C66: a session against a scripted server that commits
 *   its changesets, tells it REPLACED, and welcomes it with the last seq committed under its id (its own, none, or one it
 *   never sent): every hello carries the number of its connection (1, 2, …; the same for each hello on a connection);
 *   the key changes exactly after a REPLACED and after a welcome whose seq is not 0 and outside (seq0, seq]; the first
 *   changeset under a key is numbered firstSeq() + 1 (the default firstSeq is floor(random() * 2^40)); the session stops
 *   with CLIENT_ID exactly when more than MAX_ID_CHANGES (3) changes of key follow each other with no commit of its own
 *   between them.
 */
import { createHash } from 'node:crypto';
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { RECONNECT_MOST_MS } from '@univer-collab/protocol';
import { book } from '../../../ot/test/helpers';
import type { ServerMessage } from '@univer-collab/protocol';
import { MemoryStorage, Room } from '../../../server/src/index';
import { flushAll, helloFrame, hubOf, wire } from '../../../server/test/props/hub-world';
import { connOf, hello } from '../../../server/test/props/room-world';
import { ModelEditor } from '../../src/index';
import { emptyBook } from '@univer-collab/ot';
import { cell, Peer } from './proto-peer';

const SEED = propsSeed(20271306);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
/** 05 REQ-P22 */
const clientIdOf = (key: string): string => createHash('sha256').update(key, 'utf8').digest('base64url').slice(0, 22);
const MAX_ID_CHANGES = 3;

describe('client-id (protocol): one connection per client id, and a key of its own', () => {
    it('CI1, REQ-P22 / REQ-P24 / REQ-S28: the client id is derived from the key, and the connection numbered highest holds it', async () => {
        const CHARS = ['a', 'Z', '0', '-', '_', 'é', '中', '😀', '.'];
        await checkAsync(
            SEED,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const keys = Array.from({ length: r.int(1, 2) }, (_, i) => `${i}${Array.from({ length: r.int(0, 30) }, () => pick(r, CHARS)).join('')}`);
                const m = r.int(2, 5);
                const plan = Array.from({ length: m }, () => ({ key: pick(r, keys), conn: pick(r, [undefined, 0, 1, 2, 3, 4]) }));
                const order = Array.from({ length: m }, (_, i) => i);
                for (let i = m - 1; i > 0; i--) {
                    const j = r.int(0, i);
                    [order[i], order[j]] = [order[j]!, order[i]!];
                }
                // through a Hub (the frames' text and its parser), or a Room of its own defaults
                const viaHub = pick(r, [true, false]);
                const hub = viaHub ? hubOf({ storage: new MemoryStorage(), create: () => book(1, 4, 4) }) : null;
                const room = viaHub ? null : await Room.create('doc', new MemoryStorage(), book(1, 4, 4));
                const wires: { frames: ServerMessage[]; closes: () => number; hello: (i: number) => Promise<void> }[] = plan.map((p, i) => {
                    const helloExtra = p.conn === undefined ? {} : { conn: p.conn };
                    if (hub) {
                        const w = wire(hub, `w${i}`);
                        return { frames: w.frames, closes: () => w.closes, hello: async () => void (await w.peer.message(helloFrame(p.key, { token: `u${i}`, ...helloExtra }))) };
                    }
                    const c = connOf(`w${i}`, { user: `u${i}`, role: 'writer' }, p.key);
                    return { frames: c.frames, closes: () => (c.closed ? 1 : 0), hello: async () => void (await room!.join(c.conn, hello(p.key, helloExtra), c.identity)) };
                });
                // the model: per client id, the holder and its number; per wire, what it is told
                const holder = new Map<string, { i: number; n: number }>();
                const want: string[][] = plan.map(() => []);
                try {
                    for (const i of order) {
                        const p = plan[i]!;
                        await wires[i]!.hello(i);
                        await flushAll(2);
                        const id = clientIdOf(p.key);
                        const n = p.conn ?? 0;
                        const h = holder.get(id);
                        if (h && h.n >= n) want[i]!.push('REPLACED: a newer connection holds this client id');
                        else {
                            want[i]!.push(`welcome ${id}`);
                            if (h) want[h.i]!.push('REPLACED: another connection took over this client id');
                            holder.set(id, { i, n });
                        }
                    }
                } finally {
                    await hub?.close();
                    await room?.close();
                }
                const name = `${viaHub ? 'a Hub' : 'a Room'}, hellos ${show(order.map((i) => ({ w: i, key: plan[i]!.key, conn: plan[i]!.conn })))}`;
                for (let i = 0; i < m; i++) {
                    const w = wires[i]!;
                    const told = w.frames.filter((f) => f.type === 'welcome' || (f.type === 'error' && f.code === 'REPLACED')).map((f) => (f.type === 'welcome' ? `welcome ${f.client}` : `REPLACED: ${(f as { msg?: string }).msg}`));
                    // a hub that closes stops the connections it holds after this: only what came before counts
                    const got = told.slice(0, want[i]!.length);
                    holds(show(got) === show(want[i]), 'REQ-P24,REQ-P22,REQ-S28', () => `${name}: w${i} (key ${show(plan[i]!.key)}, conn ${String(plan[i]!.conn)}) was told ${show(told)}, not ${show(want[i])}`);
                    for (const f of w.frames) if (f.type === 'welcome') holds(f.client !== plan[i]!.key, 'REQ-P22', () => `${name}: w${i}'s client id is its key`);
                    if (want[i]!.some((x) => x.startsWith('REPLACED'))) holds(w.closes() >= 1, 'REQ-P24', () => `${name}: w${i}, told REPLACED, was not closed`);
                    if (want[i]!.some((x) => x.startsWith('REPLACED'))) holds(!w.frames.some((f) => f.type === 'error' && f.fatal), 'REQ-P24', () => `${name}: w${i} told a fatal error`);
                }
            })
        );
    });

    it('CI2, REQ-C18 / REQ-C19 / REQ-C21 / REQ-C36 / REQ-C38 / REQ-C66: numbered connections, a new key exactly when another holds the old one, and a stop after MAX_ID_CHANGES in a row', () => {
        type Ev = 'edit' | 'replaced' | 'own' | 'foreign';
        const tally: Record<string, number> = {};
        check(
            SEED + 1,
            400,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const given = pick(r, [true, false]);
                const s0 = r.int(0, 2 ** 40);
                const r0 = pick(r, [0.3, 0.5, 0.999999, r.int(0, 2 ** 20) / 2 ** 20]);
                const seq0Of = (): number => (given ? s0 : Math.floor(r0 * 2 ** 40));
                const evs: Ev[] = Array.from({ length: r.int(3, 10) }, () => pick(r, ['edit', 'edit', 'replaced', 'own', 'foreign'] as const));
                const editor = new ModelEditor(emptyBook());
                const peer = new Peer({ editor, options: { random: () => r0, firstSeq: given ? () => s0 : undefined } });
                const bad: string[] = [];
                // the model
                let seq0 = seq0Of();
                let seq = seq0;
                let changes = 0;
                let fatal = false;
                let edits = 0;
                const done: string[] = [];
                /** the hellos seen so far, and the key the next one must (not) have */
                let seen = 0;
                let lastKey = '';
                const hellos = (): { key: string; conn: unknown; link: number }[] =>
                    peer.links.flatMap((l, li) => l.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>).filter((m) => m.type === 'hello').map((m) => ({ key: String(m.key), conn: m.conn, link: li })));
                /** the hellos since the last look: each numbered by its connection; the first with a new key or the same */
                const look = (newKey: boolean | null, what: string): void => {
                    const hs = hellos();
                    for (const h of hs.slice(seen)) if (h.conn !== h.link + 1) bad.push(`${what}: a hello on connection ${h.link + 1} carried conn ${String(h.conn)}`);
                    const fresh = hs.slice(seen);
                    if (newKey !== null) {
                        if (fresh.length === 0) bad.push(`${what}: no hello`);
                        else if (newKey && fresh[0]!.key === lastKey) bad.push(`${what}: the hello kept the key ${lastKey}`);
                        else if (!newKey && fresh[0]!.key !== lastKey) bad.push(`${what}: the hello changed the key`);
                    }
                    if (hs.length > 0) lastKey = hs.at(-1)!.key;
                    seen = hs.length;
                };
                const reconnect = (): void => {
                    peer.clock.advance(RECONNECT_MOST_MS + 1);
                    peer.open();
                };
                const renewed = (what: string): boolean => {
                    changes++;
                    if (changes > MAX_ID_CHANGES) {
                        fatal = true;
                        return false;
                    }
                    seq0 = seq0Of();
                    seq = seq0;
                    void what;
                    return true;
                };
                try {
                    peer.live();
                    look(null, 'the first hello');
                    for (const ev of evs) {
                        if (fatal || bad.length > 0) break;
                        done.push(ev);
                        if (ev === 'edit') {
                            const before = peer.frames().filter((m) => m.type === 'submit').length;
                            editor.local(cell(edits % 6, 0, `e${edits++}`));
                            peer.session.pump();
                            const subs = peer.frames().filter((m) => m.type === 'submit');
                            if (subs.length !== before + 1) {
                                bad.push(`edit: ${subs.length - before} submits`);
                                break;
                            }
                            seq++;
                            if (subs.at(-1)!.seq !== seq) bad.push(`edit: the changeset is numbered ${String(subs.at(-1)!.seq)}, not ${seq} (seq0 ${seq0})`);
                            peer.ack();
                            peer.runTasks();
                            changes = 0;
                        } else if (ev === 'replaced') {
                            peer.deliver({ type: 'error', code: 'REPLACED', msg: 'another connection took over this client id', fatal: false });
                            if (!renewed('REPLACED')) break;
                            reconnect();
                            look(true, 'after REPLACED');
                            peer.welcome();
                            peer.runTasks();
                        } else {
                            peer.drop();
                            reconnect();
                            look(false, 'a reconnect');
                            const foreign = ev === 'foreign';
                            const w = foreign ? (seq0 >= 1 && pick(r, [true, false]) ? seq0 - r.int(0, Math.min(seq0 - 1, 5)) : seq + r.int(1, 5)) : seq > seq0 && pick(r, [true, false]) ? r.int(seq0 + 1, seq) : 0;
                            peer.welcome({ seq: w });
                            peer.runTasks();
                            if (foreign) {
                                if (!renewed('foreign')) break;
                                look(true, `a welcome with seq ${w} outside (${seq0}, ${seq}]`);
                                peer.welcome();
                                peer.runTasks();
                            } else look(null, `a welcome with seq ${w}`);
                        }
                    }
                } finally {
                    peer.end();
                }
                const stops = peer.heard('error').filter((a) => (a[0] as { code?: string }).code === 'CLIENT_ID');
                tally[fatal ? 'fatal' : 'not'] = (tally[fatal ? 'fatal' : 'not'] ?? 0) + 1;
                const name = `${given ? `firstSeq ${s0}` : `random ${r0}`}, ${done.join(', ')}`;
                holds(bad.length === 0, 'REQ-C18,REQ-C19,REQ-C21,REQ-C38,REQ-C66', () => `${name}: ${bad.join('; ')}`);
                holds((stops.length > 0) === fatal, 'REQ-C36,REQ-C19', () => `${name}: ${changes} changes of key in a row: CLIENT_ID told ${stops.length} times`);
            })
        );
        holds((tally.fatal ?? 0) > 20, 'generator', () => show(tally));
    });
});
