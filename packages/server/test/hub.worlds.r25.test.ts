/**
 * Round 25 of the protocol review (docs/reviews/2026-12-14-p25-triage-protocol.md), R25P-A1: reviewer A's u2b world
 * (`.review-scratch/r25-protocol-a/u2b-shared-identity.test.ts`, "u2b-rare"), made small enough for the project. 06
 * REQ-S181 holds an identity's changesets outside the room's queue, one at a time. The session gives the connection that
 * carried its changeset up after 60, 120, 240, 480 s without an answer (07 REQ-C12, REQ-C102) and connects again; the
 * new connection's `hello` replaced the old one (05 REQ-P24) at once, ahead of the old connection's changeset still held:
 * that copy was ignored in its turn (REQ-P2) and the resend went to the back of the line. After four give-ups REQ-C102
 * reported the changeset `undeliverable`, with everything behind it. With distinct identities nothing was lost: there
 * the changeset is in the queue, and the `hello` waits behind it. 06 REQ-S205: a `hello` that replaces a connection whose
 * changeset came before it waits for that changeset's turn, as it would in the queue. Its cost is 10 LIM-218: the
 * session is offline while its changeset waits (here at most 865 s, `longestAwayS`; 145 s before, when the hello was
 * welcomed at once and the changeset lost its place; 13 users: 2 296 s, before and after). Measured with HUB_R25_PRINT=1:
 * before, the anonymous writers and the tabs lost 26 of 334 edits (2 `undeliverable`, 140 connections); now none of 338
 * (381 connections); the users none of 332 (387).
 *
 * The world: the real Hub, Room and Session on a fake clock; a storage whose every append takes L (and succeeds); a
 * network that delivers each frame after 30 ms, a connection's frames one at a time to the hub (06 REQ-S41: the next
 * once the promise of the one before has settled) and a client's close after what it wrote. m writers edit a cell every
 * 60 to 120 s for 40 minutes, online or not; then the storage answers at once, and after 20 more minutes every session is closed.
 * The writers are anonymous (`anonymousWriters`: one identity), one user's m tabs, or m users (the control). Each run is
 * about half a second of thread CPU (`cpuS`).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Lost, ResyncInfo, WireHandlers } from '../../client/src/session';
import type { Peer } from '../src/index';
import { describe, expect, it } from 'vitest';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book, setCell, v } from '../../ot/test/helpers';
import { checkAccounting } from '../../testkit/src/check';
import { FakeClock } from '../../testkit/src/net';
import { seeded } from '../../testkit/src/rng';
import { Hub, MemoryStorage } from '../src/index';

const S = 1000;
const ROWS = 400;
const LATENCY = 30;

class SlowStorage extends MemoryStorage {
    readonly stored: Entry[] = [];
    healed = false;
    constructor(private readonly clock: FakeClock, private readonly L: number) {
        super();
    }
    override async append(unit: string, entry: Entry) {
        if (!this.healed) await new Promise<void>((r) => this.clock.setTimeout(r, this.L));
        await super.append(unit, entry);
        this.stored.push(JSON.parse(JSON.stringify(entry)) as Entry);
    }
}

interface Wire {
    peer: Peer;
    handlers: WireHandlers;
    clientOpen: boolean;
    serverOpen: boolean;
    busy: boolean;
    /** what has arrived at the server and waits for the hub; null: the client's close */
    inbox: (string | null)[];
}

type Kind = 'anonymous' | 'tabs' | 'users';

export async function shared(kind: Kind, m: number, L: number, seed = 7) {
    const cpu = process.threadCpuUsage();
    const rng = seeded(seed);
    const random = () => rng.int(0, 999_999) / 1_000_000;
    const clock = new FakeClock();
    const storage = new SlowStorage(clock, L);
    const hub = new Hub({
        storage,
        ...(kind === 'anonymous' ? { anonymousWriters: true } : { authenticate: (token: string | undefined) => ({ user: token ?? 'nobody', role: 'writer' as const }) }),
        create: () => book(1, ROWS, 8),
        room: { clientId: (key: string) => key },
        now: () => clock.t,
    });
    const serverSide = (w: Wire) => {
        if (w.busy || !w.serverOpen) return;
        const raw = w.inbox.shift();
        if (raw === undefined) return;
        if (raw === null) {
            w.serverOpen = false;
            void w.peer.closed();
            return;
        }
        w.busy = true;
        const done = () => {
            w.busy = false;
            serverSide(w);
        };
        void w.peer.message(raw).then(done, done);
    };
    const connect = (handlers: WireHandlers) => {
        const w: Wire = { peer: undefined as unknown as Peer, handlers, clientOpen: true, serverOpen: true, busy: false, inbox: [] };
        w.peer = hub.accept({
            send: (raw) => {
                if (w.serverOpen) clock.setTimeout(() => w.clientOpen && w.handlers.message(raw), LATENCY);
            },
            close: () => {
                if (!w.serverOpen) return;
                w.serverOpen = false;
                w.inbox.length = 0;
                void w.peer.closed();
                clock.setTimeout(() => {
                    if (!w.clientOpen) return;
                    w.clientOpen = false;
                    w.handlers.close();
                }, LATENCY);
            },
        });
        clock.setTimeout(() => w.clientOpen && w.handlers.open(), 2 * LATENCY);
        const arrive = (raw: string | null) => {
            if (!w.serverOpen) return;
            w.inbox.push(raw);
            serverSide(w);
        };
        return {
            send: (raw: string) => {
                if (!w.clientOpen) throw new Error('socket is not open');
                clock.setTimeout(() => arrive(raw), LATENCY);
            },
            close: () => {
                if (!w.clientOpen) return;
                w.clientOpen = false;
                clock.setTimeout(() => arrive(null), LATENCY);
            },
        };
    };
    const writers = Array.from({ length: m }, (_, i) => {
        const name = `w${i}`;
        const editor = new ModelEditor(book(1, 1, 1));
        let k = 0;
        const session = new Session({
            unit: 'doc',
            editor,
            connect,
            clock,
            schedule: (fn) => fn(),
            random,
            newKey: () => `${name}k${k++}`,
            ...(kind === 'tabs' ? { token: 'one' } : kind === 'users' ? { token: `u${i}` } : {}),
        });
        const w = { i, session, editor, resyncs: [] as ResyncInfo[], stopped: [] as Lost[], closed: null as Lost | null, next: 60 * S + 60 * S * random(), live: false, away: null as number | null, longestAway: 0 };
        // LIM-218: how long the session was without a welcomed connection, once it had had one
        session.on('phase', (p) => {
            if (p === 'live') {
                if (w.away !== null) w.longestAway = Math.max(w.longestAway, clock.t - w.away);
                w.live = true;
                w.away = null;
            } else if (w.live && w.away === null) w.away = clock.t;
        });
        session.on('resync', (info) => w.resyncs.push(info));
        session.on('stopped', (info) => w.stopped.push(info));
        return w;
    });
    const marks = new Map<string, string>();
    let n = 0;
    for (const w of writers) w.session.start();
    const flush = async () => {
        for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
    };
    const STEP = 500;
    const EDIT_UNTIL = 40 * 60 * S;
    const END = 60 * 60 * S;
    for (let t = 0; t < END; t += STEP) {
        if (t >= EDIT_UNTIL) storage.healed = true;
        else {
            for (const w of writers) {
                if (t < w.next) continue;
                w.next = t + 60 * S + 60 * S * random();
                // offline too: the editor takes an edit once it has the document (the first welcome)
                if (w.session.phase === 'closed') continue;
                const mark = `m${n++}_c${w.i}`;
                if (w.editor.local(setCell(rng.int(0, ROWS - 1), rng.int(0, 7), { c: v(mark) })) === null) marks.set(mark, `w${w.i}`);
            }
        }
        clock.advance(STEP);
        await flush();
    }
    for (const w of writers) if (w.session.phase !== 'closed') w.closed = w.session.close();
    await flush();
    const reports: Lost[] = writers.flatMap((w) => [...w.resyncs, ...w.stopped, ...(w.closed ? [w.closed] : [])]);
    const committed = new Set(JSON.stringify(storage.stored.map((e) => e.ops)).match(/m\d+_c\d+/g) ?? []);
    const used = process.threadCpuUsage(cpu);
    return {
        violation: checkAccounting(marks, storage.stored, reports),
        marks: marks.size,
        lost: [...marks.keys()].filter((k) => !committed.has(k)).length,
        undeliverable: writers.reduce((s, w) => s + w.resyncs.filter((r) => r.reason === 'undeliverable').length, 0),
        connects: writers.reduce((s, w) => s + w.session.stats.connects, 0),
        longestAwayS: Math.round(Math.max(...writers.map((w) => w.longestAway)) / S),
        cpuS: +((used.user + used.system) / 1e6).toFixed(1),
    };
}

describe('R25P-A1 / 06 REQ-S205, REQ-S181: a give-up does not throw away the place of a changeset held for its identity', () => {
    // 13 writers, appends of 70 s: an identity's line of changesets is about 13 × 70 s long. The session gives each up 4
    // times in 60 + 120 + 240 + 480 s; on the code before REQ-S205 the anonymous writers and the tabs lost about 7 % of
    // their edits (`undeliverable`), the users none
    for (const kind of ['anonymous', 'tabs', 'users'] as const) {
        it(`13 ${kind === 'users' ? 'users (the control)' : kind === 'tabs' ? 'tabs of one user' : 'anonymous writers'}, appends of 70 s: no edit is lost`, async () => {
            const r = await shared(kind, 13, 70 * S);
            if (process.env.HUB_R25_PRINT) console.log(kind, JSON.stringify(r));
            expect(r.violation).toBe(null);
            expect(r.marks).toBeGreaterThan(200);
            expect({ undeliverable: r.undeliverable, lost: r.lost }).toEqual({ undeliverable: 0, lost: 0 });
        });
    }
});
