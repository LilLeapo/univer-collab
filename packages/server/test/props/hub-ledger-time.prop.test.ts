/**
 * Families clock (R13P-A5, R14P-A1) and accounting (R3S-2): what the hub and its rooms remember is stamped with a clock
 * that may throw, give what is no finite number, jump ahead or step back; once the clock is sane again, nothing stamped
 * during its faults costs anything more, and what the ledgers hold expires.
 *
 * - T1, REQ-S142 / REQ-S153 / REQ-S44: one document's writes on the hub's guard and on the reference (`ledger-world.ts`,
 *   as L1 of `hub-append-ledger`), the clock always faulting now and then (a throw, NaN, ±Infinity, a string, an object
 *   with `valueOf`, null, a bigint) and stepping back and jumping ahead: every answer of the hub is the reference's.
 * - T2, REQ-S153 point 3 / REQ-S44 point 4 / REQ-S102 / REQ-S126 / REQ-S141: a hub of several documents whose writers
 *   come and go while the storage of some refuses and the clock lies (a day or hours ahead, behind, throwing, NaN). Once
 *   the clock is sane and nobody is connected (sometimes everybody left while it read ahead, so that only the sweep looks
 *   at those ledgers after the step back), with the sweep looking now and then, within 4M + 3W every ledger goes and no
 *   room is kept.
 * - T3, REQ-S45 / REQ-S142 / REQ-S153 point 2: a room's own clock: whether a pong carries a digest computed now is what the
 *   spec's pacing gives, the last time the clock gave standing in while it faults, a digest time later than now taken as
 *   now.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Hub, MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { flushAll, helloFrame, submitFrame, wire, type Wire } from './hub-world';
import { inside, ledgerWorld } from './ledger-world';
import { connOf, hello, submit } from './room-world';

const SEED = propsSeed(20270311);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** a memory storage that refuses the appends and snapshots of the documents that are down */
class DownStorage extends MemoryStorage {
    readonly down = new Set<string>();
    override async append(unit: string, e: Entry) {
        if (this.down.has(unit)) throw new Error('the storage is down');
        return super.append(unit, e);
    }
    override async saveSnapshot(unit: string, s: StoredSnapshot) {
        if (this.down.has(unit)) throw new Error('the storage is down');
        return super.saveSnapshot(unit, s);
    }
}

describe('clock and accounting: a lying clock costs nothing once it is sane, and the ledgers expire', () => {
    it('T1, REQ-S142 / REQ-S153 / REQ-S44: under a clock that faults, steps back and jumps, every answer of the hub\'s ledger is the reference\'s', () => {
        const tally: Record<string, number> = {};
        check(
            SEED,
            200,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const w = ledgerWorld(r, { steps: 250, flood: r.int(0, 3) === 0, faults: true, steps_back: true });
                for (const [k, n] of Object.entries(w.tally)) tally[k] = (tally[k] ?? 0) + n;
                holds(w.diff === null, 'REQ-S142 / REQ-S153 / REQ-S44', () => w.diff!);
            })
        );
        console.log(show(tally));
        coverage((tally['clock fault'] ?? 0) > 200 && (tally['step back'] ?? 0) > 200 && (tally['jump ahead'] ?? 0) > 50, 'generator', () => show(tally));
    });

    it('T2, REQ-S153 point 3 / REQ-S44 point 4 / REQ-S102 / REQ-S126: once the clock is sane and nobody is connected, every ledger goes and no room is kept', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 1,
            80,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const M = pick(r, [20 * S, 60 * S]);
                const W = 60 * S;
                const storage = new DownStorage();
                /** the true time, and what the clock gives: the true time and an offset, or a fault */
                let t = r.int(0, 3) === 0 ? 0 : r.int(1, 1000) * S;
                let offset = 0;
                let fault: 'throw' | 'nan' | null = null;
                const clock = (): number => {
                    if (fault === 'throw') throw new Error('the clock is broken');
                    if (fault === 'nan') return Number.NaN;
                    return t + offset;
                };
                const hub = new Hub({
                    storage,
                    now: clock,
                    onError: () => undefined,
                    create: () => book(1, 4, 4),
                    authenticate: (token) => (token === undefined ? null : { user: token, role: 'writer' }),
                    room: { clientId: (k: string) => k, limits: { APPEND_RETRY_MS: S, APPEND_RETRY_MAX_MS: M, MAX_APPEND_FAILURES: 2, APPEND_WAITER_MS: W, SNAPSHOT_EVERY: 1000 } },
                });
                const h = inside(hub);
                const sweep = () => (hub as unknown as { sweepLedgers(): void }).sweepLedgers();
                const docs = Array.from({ length: r.int(1, 5) }, (_, i) => `d${i}`);
                for (const d of docs) if (r.int(0, 1) === 0) storage.down.add(d);
                const users = ['u0', 'u1', 'u2'];
                const wires: { w: Wire; doc: string; key: string; seq: number; gone: boolean }[] = [];
                let made = 0;
                const ahead = () => offset > 0;
                const steps = r.int(20, 60);
                const log: string[] = [];
                for (let step = 0; step < steps; step++) {
                    const x = r.int(0, 99);
                    const open = wires.filter((o) => !o.gone && o.w.closes === 0);
                    if (x < 25) {
                        const doc = pick(r, docs);
                        const key = `k${made++}`;
                        const w = wire(hub, key);
                        wires.push({ w, doc, key, seq: 0, gone: false });
                        await w.peer.message(helloFrame(key, { unit: doc, token: pick(r, users) }));
                        log.push(`hello ${key} ${doc}`);
                    } else if (x < 50 && open.length) {
                        const o = pick(r, open);
                        const welcome = o.w.frames.find((f) => f.type === 'welcome') as { rev?: number; seq?: number } | undefined;
                        if (!welcome) continue;
                        const revs = o.w.frames.map((f) => (f.type === 'ack' || f.type === 'op' || f.type === 'welcome' ? (f as { rev: number }).rev : 0));
                        o.seq = Math.max(o.seq, welcome.seq ?? 0) + 1;
                        await o.w.peer.message(submitFrame(o.seq, Math.max(0, ...revs), [setCell(r.int(0, 3), r.int(0, 3), { c: v(`${o.key}.${o.seq}`) })]));
                        if (storage.down.has(o.doc) && ahead()) count('a failure while the clock is ahead');
                        log.push(`submit ${o.key} ${o.seq} on ${o.doc}${storage.down.has(o.doc) ? ' (down)' : ''}`);
                    } else if (x < (ahead() ? 75 : 65) && wires.length) {
                        const o = pick(r, wires);
                        if (ahead() && h.ledgers.has(o.doc)) count('a connection let go while the clock is ahead');
                        o.gone = true;
                        await o.w.peer.closed();
                        log.push(`closed ${o.key}`);
                    } else if (x < 80) {
                        t += pick(r, [r.int(0, 3) * S, r.int(1, M), r.int(M, 3 * M)]);
                        log.push(`time ${t}`);
                    } else if (x < 85) {
                        offset = pick(r, [DAY, 3 * HOUR, 1e9]);
                        fault = null;
                        count('the clock jumps ahead');
                        log.push(`ahead by ${offset}`);
                    } else if (x < 90) {
                        offset = r.int(0, 1) === 0 ? 0 : -r.int(1, 2 * HOUR);
                        fault = null;
                        log.push(`the clock at ${offset}`);
                    } else if (x < 94) {
                        fault = r.int(0, 1) === 0 ? 'throw' : 'nan';
                        log.push(`the clock faults (${fault})`);
                    } else if (x < 96) {
                        fault = null;
                    } else {
                        const d = pick(r, docs);
                        if (storage.down.has(d)) storage.down.delete(d);
                        else storage.down.add(d);
                        log.push(`${d} ${storage.down.has(d) ? 'down' : 'up'}`);
                    }
                    await flushAll(1);
                }
                if ([...h.kept.values()].length > 0 && ahead()) count('rooms kept while the clock is ahead');
                // sometimes everybody leaves while the clock still reads ahead: after the step back nothing but the sweep looks
                // at those documents' ledgers, so the sweep itself catches each up with the step (REQ-S153)
                if (ahead() && r.int(0, 1) === 0) {
                    fault = null;
                    for (const o of wires) await o.w.peer.closed();
                    await flushAll(2);
                    if (h.ledgers.size > 0) count('everybody left while the clock read ahead');
                }
                // the clock is sane from here (a step back, if it read ahead), and everybody leaves
                offset = 0;
                fault = null;
                const from = t;
                for (const o of wires) await o.w.peer.closed();
                await flushAll(2);
                const ledgers = h.ledgers.size;
                if (ledgers > 0) count('ledgers when the clock is sane again');
                // the sweep looks now and then (as failures, loads and unloads of other documents make it look)
                const every = Math.floor(M / 4);
                while (t < from + 4 * M + 3 * W) {
                    t += every;
                    sweep();
                }
                t += every;
                const z = wire(hub, 'z');
                await z.peer.message(helloFrame('kz', { unit: 'zz', token: 'u9' }));
                await z.peer.closed();
                await flushAll(2);
                const left = [...h.ledgers.keys()].filter((d) => d !== 'zz');
                holds(left.length === 0, 'REQ-S153 point 3 / REQ-S44 point 4 / REQ-S126', () => `${4 * M + 3 * W + 2 * every} ms after the clock was sane and nobody connected (M ${M}, W ${W}), the ledgers of ${show(left)} are still there\n${log.slice(-30).join('\n')}`);
                holds(h.kept.size === 0, 'REQ-S153 point 2 / REQ-S102', () => `${4 * M + 3 * W + 2 * every} ms after the clock was sane (M ${M}, W ${W}), the rooms of ${show([...h.kept.keys()])} are still kept\n${log.slice(-30).join('\n')}`);
                await hub.close();
            })
        );
        console.log(show(tally));
        coverage(
            (tally['a failure while the clock is ahead'] ?? 0) > 10 &&
                (tally['a connection let go while the clock is ahead'] ?? 0) > 10 &&
                (tally['ledgers when the clock is sane again'] ?? 0) > 20 &&
                (tally['everybody left while the clock read ahead'] ?? 0) > 5,
            'generator',
            () => show(tally)
        );
    });

    it('T3, REQ-S45 / REQ-S142 / REQ-S153 point 2: a pong carries a digest computed now exactly when the spec\'s pacing gives one', async () => {
        const tally: Record<string, number> = {};
        const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const I = r.int(1, 10) * 1000;
                type Raw = { t: 'num'; v: number } | { t: 'throw' } | { t: 'bad'; v: unknown };
                let raw: Raw = { t: 'num', v: r.int(3, 50) * I };
                const clock = (): number => {
                    if (raw.t === 'throw') throw new Error('the clock is broken');
                    return raw.v as number;
                };
                const room = await Room.create('doc', new MemoryStorage(), book(1, 8, 4), { clientId: (k) => k, now: clock, limits: { DIGEST_INTERVAL_MS: I, SNAPSHOT_EVERY: 1000 } });
                const cs = [connOf('a', { user: 'ua', role: 'writer' }, 'ka'), connOf('b', { user: 'ub', role: 'writer' }, 'kb')];
                for (const c of cs) await room.join(c.conn, hello(c.key, { conn: 1 }), c.identity, c.key);
                // the spec's room: the last time the clock gave stands in (0 before it gave any), and the pacing of REQ-S45
                let last = 0;
                const read = (): number => (raw.t === 'num' ? (last = raw.v) : last);
                let digestAt: number | null = null;
                let digestTime: number | null = null;
                const seqs = new Map<string, number>();
                let faulted = false;
                const log: string[] = [];
                for (let i = 0; i < r.int(10, 40); i++) {
                    const x = r.int(0, 99);
                    const c = pick(r, cs);
                    if (x < 20) {
                        seqs.set(c.key, (seqs.get(c.key) ?? 0) + 1);
                        await room.receive(c.conn, submit(seqs.get(c.key)!, room.head, [setCell(r.int(0, 7), r.int(0, 3), { c: v(`${c.key}${i}`) })]));
                        log.push(`commit, rev ${room.head}`);
                    } else if (x < 55) {
                        const head = room.head;
                        const rev = r.int(0, 5) === 0 ? Math.max(0, head - 1) : head;
                        const before = c.frames.length;
                        await room.receive(c.conn, { type: 'ping', t: i, rev });
                        const pong = c.frames.slice(before).find((f) => f.type === 'pong') as { digest?: string } | undefined;
                        let want = false;
                        if (rev === head) {
                            if (digestAt === head) want = true;
                            else {
                                const now = read();
                                if (digestTime !== null && digestTime > now) digestTime = now;
                                if (!(digestTime !== null && now - digestTime < I)) {
                                    digestAt = head;
                                    digestTime = read();
                                    want = true;
                                    count(faulted ? 'a digest computed after a fault' : 'a digest computed');
                                } else count(faulted ? 'paced after a fault' : 'paced');
                            }
                        }
                        log.push(`ping at ${rev} of ${head} (clock ${raw.t === 'num' ? raw.v : raw.t}): ${pong?.digest !== undefined ? 'a digest' : 'none'}`);
                        holds((pong?.digest !== undefined) === want, 'REQ-S45 / REQ-S142 / REQ-S153', () => `the pong ${pong?.digest !== undefined ? 'carried' : 'did not carry'} a digest; the spec's pacing (DIGEST_INTERVAL_MS ${I}, the last time it gave ${last}, digest time ${digestTime}) ${want ? 'gives one' : 'gives none'}\n${log.join('\n')}`);
                    } else if (x < 70) {
                        raw = { t: 'num', v: (raw.t === 'num' ? raw.v : last) + r.int(0, 2 * I) };
                        log.push(`clock ${raw.v}`);
                    } else if (x < 78) {
                        raw = { t: 'num', v: Math.max(0, (raw.t === 'num' ? raw.v : last) - r.int(1, 3 * I)) };
                        log.push(`clock back to ${raw.v}`);
                    } else if (x < 82) {
                        raw = { t: 'num', v: (raw.t === 'num' ? raw.v : last) + pick(r, [DAY, 50 * I]) };
                        log.push(`clock ahead to ${raw.v}`);
                    } else {
                        raw = r.int(0, 1) === 0 ? { t: 'throw' } : { t: 'bad', v: pick(r, [Number.NaN, Infinity, -Infinity, '5', null, { valueOf: (): number => 7 }]) };
                        faulted = true;
                        log.push(`clock faults (${raw.t})`);
                    }
                }
                await room.close();
            })
        );
        console.log(show(tally));
        coverage((tally['a digest computed after a fault'] ?? 0) > 50 && (tally['paced after a fault'] ?? 0) > 50, 'generator', () => show(tally));
    });
});
