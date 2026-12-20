/**
 * A room and the guard it tells (06 §3.1 `AppendGuard`): worlds of joins, submits (valid, refused before the storage,
 * duplicates), leaves, flushes, storage calls answered at once or later (stored, refused, refused with the mark, thrown),
 * verdicts of every kind, and connections whose `send` answers in every way; and the rules of what the room tells the
 * guard, checked on the trace of everything that happened (`Ev`):
 *
 * - G1 (§3.10 step 1c, REQ-S169, REQ-S168): a verdict is asked only for a writer member's changeset that passed step 1,
 *   with its identity as `who`;
 * - G2 (REQ-S44 point 5, R5P-B1): a probe's snapshot only after the verdict `probe`, for a changeset that passed steps
 *   2–6, before its append; every such changeset gets one; an append only after `go`, or after its probe was stored;
 *   a probe refused plainly sends the author away (UNAVAILABLE, closed, `away(who)`), the room goes on;
 * - G3 (§3.11, REQ-S77): every snapshot's outcome is told, as it was, with whether it was the probe;
 * - G4 (§3.4, REQ-S177 (2), REQ-S179): a failed append is told (`failed`), then each writer identity among the members
 *   and the joins still queued is told `away(who, true)`, once; nothing else is `away(…, true)` (joins of one identity
 *   counted, a hello of another identity with a key a member holds, refused, among them);
 * - G5 (REQ-S180): every storage call is told `busy(true)` just before it begins and `busy(false)` once it settled,
 *   before anything else (the load of a room opened from a stored document too);
 * - G6 (REQ-S154 point 1, REQ-S155, R15P-A2, R17P-A2): a refusal is sent as `reject UNSTORABLE`, and told with its
 *   number exactly when the connection's `send` answered something other than false (a promise: once it fulfils so);
 * - G7 (REQ-S130): a welcome that names a stored seq, and a duplicate that is acknowledged again, tell `known`;
 * - G8 (REQ-S101): `flush` while the guard says the document is down stores no snapshot.
 */
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import type { Conn, Ev, Plan, SendAnswer } from './room-world';
import { book, setCell, v } from '../../../ot/test/helpers';
import { Room } from '../../src/index';
import { connOf, drain, hello, RecordingGuard, ScriptStorage, settleSends, submit, turns } from './room-world';

interface Sub {
    key: string;
    seq: number;
    valid: boolean;
    conn: Conn;
}

interface RoomInside {
    members: Map<unknown, { client: string; identity: { user: string; role: string } }>;
}

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

export async function roomGuardWorld(r: Rng, steps: number): Promise<{ bad: string | null; tally: Record<string, number> }> {
    const tally: Record<string, number> = {};
    const count = (k: string) => void (tally[k] = (tally[k] ?? 0) + 1);
    const trace: Ev[] = [];
    const bad: string[] = [];
    const conns: Conn[] = [];
    const subs = new Map<string, Sub>();
    const dups: { key: string; seq: number }[] = [];
    /** the identities of the writers a stop must tell, taken when `failed` is called */
    const expectedAway: Set<string>[] = [];
    let room!: Room;
    const writersThere = (): Set<string> => {
        const s = new Set<string>();
        for (const m of (room as unknown as RoomInside).members.values()) if (m.identity.role === 'writer') s.add(m.identity.user);
        for (const c of conns) {
            if (c.identity.role !== 'writer' || c.closed) continue;
            if (!c.frames.some((f) => f.type === 'welcome' || f.type === 'error')) s.add(c.identity.user);
        }
        return s;
    };
    const verdictPlan = (): 'go' | 'wait' | 'probe' | 'refuse' => {
        const x = r.int(0, 99);
        return x < 50 ? 'go' : x < 62 ? 'wait' : x < 87 ? 'probe' : 'refuse';
    };
    const guard = new RecordingGuard(trace, verdictPlan, { failed: () => expectedAway.push(writersThere()) });
    // G1: checked when the verdict is asked, against the room's members as they are then
    const verdict = guard.verdict.bind(guard);
    guard.verdict = (client, seq, who, out) => {
        const m = [...(room as unknown as RoomInside).members.values()].find((x) => x.client === client);
        if (!m) bad.push(`G1: a verdict for ${seq} ${client}, which is no member`);
        else if (m.identity.role !== 'writer') bad.push(`G1 (REQ-S169): a verdict for ${seq} ${client}, a reader's changeset`);
        else if (who !== m.identity.user) bad.push(`G1 (REQ-S168): the verdict for ${seq} ${client} names who ${JSON.stringify(who)}, its identity is ${JSON.stringify(m.identity.user)}`);
        return verdict(client, seq, who, out);
    };
    /** while the world settles, every storage call answers at once */
    let draining = false;
    const storage = new ScriptStorage(trace, (op) => {
        if (op === 'create' || op === 'load') return 'ok';
        if (draining) return 'ok';
        const x = r.int(0, 99);
        if (op === 'append') return x < 50 ? 'ok' : x < 63 ? 'plain' : x < 72 ? 'marked' : x < 76 ? 'throw' : 'defer';
        return x < 55 ? 'ok' : x < 68 ? 'plain' : x < 78 ? 'marked' : x < 82 ? 'throw' : 'defer';
    });
    const opts = { clientId: (k: string) => k, appendGuard: guard, limits: { SNAPSHOT_EVERY: r.int(1, 6) } };
    if (r.int(0, 2) === 0) {
        // a document stored before (straight into the storage under the script, nothing traced): the room opens it, its
        // load told busy as every storage call is (G5)
        const before = await Room.create('doc', storage.inner, book(1, 8, 4), { clientId: (k) => k });
        await before.close();
        const opened = await Room.open('doc', storage, opts);
        if (!opened) throw new Error('the document stored before was not found');
        room = opened;
        count('opened');
    } else room = await Room.create('doc', storage, book(1, 8, 4), opts);

    const users = ['a', 'b', 'c', ''].slice(0, r.int(2, 4));
    const keys = ['k1', 'k2', 'k3', 'k4', 'k5'].slice(0, r.int(2, 5));
    const role = new Map(users.map((u) => [u, r.int(0, 4) === 0 ? 'reader' : 'writer'] as const));
    const userOf = new Map(keys.map((k) => [k, pick(r, users)]));
    const number = new Map<string, number>();
    const nextSeq = new Map<string, number>();
    const acked = new Map<string, number[]>();
    let names = 0;

    const live = (): Conn[] => conns.filter((c) => !c.closed && c.frames.some((f) => f.type === 'welcome'));
    const answerPlan = (): SendAnswer => pick(r, ['none', 'none', 'true', 'false', 'later-true', 'later-false', 'later-reject'] as const);

    /** lets every held call and send go until `p` (the room's idleness by default) settles; false when it never did */
    const quiesce = async (p?: Promise<unknown>): Promise<boolean> => {
        draining = true;
        let done = false;
        void (p ?? room.idle()).then(() => void (done = true));
        for (let i = 0; i < 400 && !done; i++) {
            while (storage.release('ok')) await turns(4);
            settleSends(conns);
            await turns(4);
            if (i % 8 === 7) await new Promise((r) => setImmediate(r));
        }
        draining = false;
        return done;
    };

    for (let step = 0; step < steps; step++) {
        const op = r.int(0, 99);
        const holders = live().filter((c) => c.identity.role === 'writer');
        if (op < 5 && holders.length > 0) {
            // a hello of an identity no key belongs to (f) with a key a member holds, numbered no higher: refused (REQ-P24)
            // when it is served, after which another hello of f may still wait in the queue (REQ-S179: counted per identity)
            const h = pick(r, holders);
            const c = connOf(`c${++names}`, { user: 'f', role: 'writer' }, h.key);
            conns.push(c);
            count('a stale hello of another identity');
            void room.join(c.conn, hello(h.key, { conn: 0 }), c.identity, h.key);
        } else if (op < 18 || live().length === 0) {
            const key = pick(r, keys);
            const user = userOf.get(key)!;
            const c = connOf(`c${++names}`, { user, role: role.get(user) as 'writer' | 'reader' }, key);
            c.answer = (msg) => (msg.type === 'reject' && msg.code === 'UNSTORABLE' ? answerPlan() : 'none');
            conns.push(c);
            number.set(key, (number.get(key) ?? 0) + 1);
            count('join');
            void room.join(c.conn, hello(key, { conn: number.get(key)! }), c.identity, key);
        } else if (op < 60) {
            const c = pick(r, live());
            const head = room.head;
            const kind = r.int(0, 9);
            let ops: Op[] = [setCell(r.int(0, 7), r.int(0, 3), { c: v(`x${step}`) })];
            let base = head;
            let valid = true;
            let seq = (nextSeq.get(c.key) ?? 0) + 1;
            if (kind === 0) {
                ops = [setCell(0, 0, { c: v('y') }, 'no-such-sheet')];
                valid = false;
            } else if (kind === 1) {
                base = head + 3;
                valid = false;
            } else if (kind === 2 && (acked.get(c.key) ?? []).length > 0) {
                seq = pick(r, acked.get(c.key)!);
                valid = false;
                count('duplicate');
            }
            if (seq > (nextSeq.get(c.key) ?? 0)) nextSeq.set(c.key, seq);
            // a duplicate keeps the record of the changeset it repeats
            if (kind === 2 && !valid) dups.push({ key: c.key, seq });
            else subs.set(`${seq} ${c.key}`, { key: c.key, seq, valid, conn: c });
            count(valid ? 'submit valid' : 'submit refused before the storage');
            void room.receive(c.conn, submit(seq, base, ops));
        } else if (op < 66) {
            const c = pick(r, live());
            void room.receive(c.conn, r.int(0, 1) === 0 ? { type: 'presence', state: { at: step } } : { type: 'ping', t: step, rev: room.head });
        } else if (op < 72) {
            const c = pick(r, live());
            count('leave');
            void room.leave(c.conn);
        } else if (op < 85) {
            if (storage.held.length > 0) {
                const o = pick(r, ['ok', 'ok', 'plain', 'marked'] as const);
                count(`held ${storage.held[0]!.op} ${o}`);
                storage.release(o);
            }
        } else if (op < 90) {
            settleSends(conns);
        } else if (op < 95) {
            // G8: a flush once the queue is idle, while the document is down or up
            while (storage.release(pick(r, ['ok', 'plain'] as const))) await turns();
            if (!(await quiesce())) {
                bad.push('the room never became idle (before a flush)');
                break;
            }
            const down = r.int(0, 1) === 0;
            guard.isDown = down;
            const from = trace.length;
            if (!(await quiesce(room.flush()))) {
                bad.push('a flush never settled');
                break;
            }
            if (down && trace.slice(from).some((e) => e.k === 'call' && e.op === 'saveSnapshot')) bad.push('G8 (REQ-S101): flush stored a snapshot while the document was down');
            count(down ? 'flush down' : 'flush up');
            guard.isDown = false;
        } else {
            // a join of a known key again (a session's reconnect), possibly while a changeset of it is held
            const key = pick(r, keys);
            const user = userOf.get(key)!;
            const c = connOf(`c${++names}`, { user, role: role.get(user) as 'writer' | 'reader' }, key);
            c.answer = (msg) => (msg.type === 'reject' && msg.code === 'UNSTORABLE' ? answerPlan() : 'none');
            conns.push(c);
            number.set(key, (number.get(key) ?? 0) + 1);
            count('rejoin');
            void room.join(c.conn, hello(key, { conn: number.get(key)! }), c.identity, key);
        }
        await turns();
        for (const c of conns) for (const f of c.frames) if (f.type === 'ack') acked.set(c.key, [...new Set([...(acked.get(c.key) ?? []), f.seq])]);
        if (room.dead) break;
    }
    if (!(await quiesce())) bad.push('the room never became idle at the end');
    await drain();

    // ---- the trace's rules --------------------------------------------------------------------------------------
    const guardKinds = new Set(['verdict', 'failed', 'stored', 'known', 'snapshot', 'away', 'busy']);
    let task: { client: string; seq: number; v: string; probe: string | null; appended: boolean; valid: boolean } | null = null;
    const endTask = () => {
        if (task && task.v === 'probe' && task.valid && task.probe === null && !room.dead) {
            const s = subs.get(`${task.seq} ${task.client}`);
            const gone = s?.conn.closed === true;
            if (!gone) bad.push(`G2 (REQ-S44 point 5): ${task.seq} ${task.client} was judged probe and passed steps 2–6, and no probe snapshot was made`);
        }
    };
    let failedAt = -1;
    let awayRun: Set<string> | null = null;
    let failedIndex = 0;
    let pendingSettle: { op: string; outcome: string } | null = null;
    const closeAwayRun = () => {
        if (awayRun === null) return;
        const want = expectedAway[failedIndex - 1] ?? new Set<string>();
        const got = [...awayRun].sort();
        const exp = [...want].sort();
        if (JSON.stringify(got) !== JSON.stringify(exp)) bad.push(`G4 (REQ-S177 (2), REQ-S179): the stop after a failed append told away ${JSON.stringify(got)}, the writers there and queued were ${JSON.stringify(exp)}`);
        awayRun = null;
    };
    for (let i = 0; i < trace.length; i++) {
        const e = trace[i]!;
        if (e.k !== 'away' && awayRun !== null) closeAwayRun();
        if (e.k === 'call') {
            let j = i - 1;
            while (j >= 0 && !guardKinds.has(trace[j]!.k)) j--;
            const prev = trace[j];
            if (!(prev && prev.k === 'busy' && prev.on)) bad.push(`G5 (REQ-S180): the storage's ${e.op} began without busy(true) just before it (the guard's last word: ${JSON.stringify(prev)})`);
            if (e.op === 'append') {
                if (!task) bad.push('G2: an append outside any submit');
                else if (task.v === 'probe' ? task.probe !== 'stored' : task.v !== 'go') bad.push(`G2 (REQ-S44 point 5): ${task.seq} ${task.client} was appended after the verdict ${task.v}${task.v === 'probe' ? ` and a probe ${task.probe ?? 'not made'}` : ''}`);
                else if (task) task.appended = true;
            }
        } else if (e.k === 'settled') {
            let j = i + 1;
            while (j < trace.length && !guardKinds.has(trace[j]!.k)) j++;
            const next = trace[j];
            if (!(next && next.k === 'busy' && !next.on)) bad.push(`G5 (REQ-S180): the storage's ${e.op} settled and the guard's next word was ${JSON.stringify(next)}, not busy(false)`);
            if (e.op === 'saveSnapshot') pendingSettle = { op: e.op, outcome: e.outcome === 'ok' ? 'stored' : e.outcome === 'marked' ? 'reload' : 'refused' };
        } else if (e.k === 'snapshot') {
            if (pendingSettle === null) bad.push(`G3: a snapshot told ${e.outcome} without a snapshot that settled`);
            else if (pendingSettle.outcome !== e.outcome) bad.push(`G3 (§3.11): a snapshot that settled ${pendingSettle.outcome} was told ${e.outcome}`);
            pendingSettle = null;
            if (e.probe) {
                if (!task || task.v !== 'probe') bad.push(`G2: a probe snapshot without the verdict probe (${JSON.stringify(task)})`);
                else if (!task.valid) bad.push(`G2 (R5P-B1): a probe snapshot for ${task.seq} ${task.client}, a changeset refused before the storage`);
                else if (task.appended) bad.push('G2: a probe snapshot after the append');
                else task.probe = e.outcome;
            }
        } else if (e.k === 'verdict') {
            endTask();
            if (pendingSettle) bad.push(`G3 (§3.11): a snapshot settled ${pendingSettle.outcome} and was not told`);
            pendingSettle = null;
            const s = subs.get(`${e.seq} ${e.client}`);
            task = { client: e.client, seq: e.seq, v: e.v, probe: null, appended: false, valid: s?.valid ?? false };
            count(`verdict ${e.v}`);
        } else if (e.k === 'failed') {
            failedAt = i;
            failedIndex++;
            awayRun = new Set();
        } else if (e.k === 'away') {
            if (e.stop === true) {
                if (awayRun === null) bad.push(`G4 (REQ-S177): away(${JSON.stringify(e.who)}, stop) without a failed append just before it`);
                else if (awayRun.has(e.who)) bad.push(`G4: away(${JSON.stringify(e.who)}, stop) twice for one stop`);
                else awayRun.add(e.who);
            } else {
                const prev = trace.slice(0, i).reverse().find((x) => guardKinds.has(x.k));
                if (!(prev && prev.k === 'snapshot' && prev.probe && prev.outcome === 'refused')) bad.push(`G4 (REQ-S177 (1)): away(${JSON.stringify(e.who)}) not right after a probe refused plainly, and not for a stop (stop: ${String(e.stop)})`);
                else if (task) {
                    const s = subs.get(`${task.seq} ${task.client}`);
                    if (s && e.who !== s.conn.identity.user) bad.push(`G4 (REQ-S177 (1)): away(${JSON.stringify(e.who)}) after ${task.client}'s probe; its identity is ${JSON.stringify(s.conn.identity.user)}`);
                }
            }
        }
    }
    closeAwayRun();
    endTask();
    void failedAt;
    // G2: a probe refused plainly sends its author away and the room goes on
    for (let i = 0; i < trace.length; i++) {
        const e = trace[i]!;
        if (e.k !== 'snapshot' || !e.probe || e.outcome !== 'refused') continue;
        const v = trace.slice(0, i).reverse().find((x) => x.k === 'verdict');
        if (!v || v.k !== 'verdict') continue;
        const s = subs.get(`${v.seq} ${v.client}`);
        if (!s) continue;
        const sentAway = s.conn.frames.some((f) => f.type === 'error' && f.code === 'UNAVAILABLE') && s.conn.closed;
        if (!sentAway) bad.push(`G2 (REQ-S44 point 5): ${v.seq} ${v.client}'s probe was refused and its author was not sent away`);
        const away = trace.slice(i + 1).find((x) => x.k === 'away' || x.k === 'verdict');
        if (!away || away.k !== 'away' || away.stop === true) bad.push(`G4 (REQ-S177 (1)): ${v.seq} ${v.client}'s probe was refused plainly and its writer was not told away`);
        count('probe refused plainly');
    }
    // G6: refusals sent and told exactly when handed over
    const told = trace.filter((e): e is Extract<Ev, { k: 'told' }> => e.k === 'told');
    for (const e of trace) {
        if (e.k !== 'verdict' || e.v !== 'refuse') continue;
        const s = subs.get(`${e.seq} ${e.client}`);
        if (!s) continue;
        const rej = s.conn.frames.find((f) => f.type === 'reject' && f.seq === e.seq);
        if (!rej || rej.type !== 'reject' || rej.code !== 'UNSTORABLE') {
            bad.push(`G6 (REQ-S71): ${e.seq} ${e.client} was judged refuse and its author got ${JSON.stringify(rej ?? null)}`);
            continue;
        }
        const a = s.conn.answered.get(rej);
        const handed = a === 'none' || a === 'true' || a === 'later-true';
        const got = told.filter((t) => t.client === e.client && t.seq === e.seq);
        const right = got.filter((t) => t.refusal === e.refusal);
        count(`refusal answered ${a}`);
        if (handed && (right.length !== 1 || got.length !== 1)) bad.push(`G6 (REQ-S154 point 1): ${e.seq} ${e.client}'s refusal #${e.refusal} was handed over (${a}) and told ${JSON.stringify(got)}`);
        if (!handed && got.length !== 0) bad.push(`G6 (REQ-S154 point 1, REQ-S155): ${e.seq} ${e.client}'s refusal #${e.refusal} was not handed over (${a}) and was told ${JSON.stringify(got)}`);
    }
    // G7: known at a welcome that names a stored seq, and before a duplicate is acknowledged again
    for (const c of conns) {
        for (const f of c.frames) {
            if (f.type === 'welcome' && f.seq > 0 && !trace.some((e) => e.k === 'known' && e.client === f.client && e.seq === f.seq)) bad.push(`G7 (REQ-S130): ${c.name}'s welcome names stored seq ${f.seq} and the guard was not told known`);
        }
    }
    for (const s of dups) {
        const acks = conns.filter((x) => x.key === s.key).flatMap((x) => x.frames.filter((f) => f.type === 'ack' && f.seq === s.seq));
        if (acks.length > 1 && !trace.some((e) => e.k === 'known' && e.client === s.key && e.seq === s.seq)) bad.push(`G7 (REQ-S130): ${s.seq} ${s.key} was acknowledged again as a duplicate and the guard was not told known`);
        if (acks.length > 1) count('duplicate acknowledged again');
    }
    return { bad: bad.length ? `${bad.slice(0, 4).join('\n')}\ntrace tail: ${JSON.stringify(trace.slice(-30))}` : null, tally };
}

export type { Plan };
