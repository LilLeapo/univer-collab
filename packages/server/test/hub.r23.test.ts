/**
 * Round 23 of the protocol review (docs/reviews/2026-12-14-r23-triage-protocol.md), the hub and the room, point tests:
 *
 * - R23P-A1 (06 REQ-S189, REQ-S187, REQ-S40; 10 LIM-186): what one connection makes the hub and its room hold is bounded by
 *   REQ-S40's limits. Round 22 released a presence that a later one replaced in the room's queue (REQ-S187) from REQ-S40's
 *   count at once, but kept the frame itself (its text, its closures, the promises waiting on the room's promise for the
 *   place) until the room handled the place: one connection sending presence frames one at a time while the queue waits on
 *   storage grew the hub without bound (reviewer A's a1: 300 000 frames held 148.8 MiB; a2, over `serveWebSocket`, 124 MiB).
 *   Now the count of a presence goes to its place (one record per place, one reaction on the room's promise for it), and
 *   nothing of a merged frame stays.
 * - R23P-A2: reviewer A's d1-killers (its mutants R4 and H2 of round 22's code survived the project's tests).
 * - R23P-B2 (06 REQ-S55, REQ-S128): `room` is read as `room.limits` is, every own member by one listing of its keys, the
 *   non-enumerable ones too (reviewer B's q10: `limits`, `families`, `now`, `clientId`, `onEvent` defined not enumerable were
 *   ignored, an invalid one never checked); an array is no `room` (B's W06).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Identity, Peer, Sink } from '../src/index';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book, setCell, v } from '../../ot/test/helpers';
import { Hub, MemoryStorage, Room, serveWebSocket } from '../src/index';

const tick = async (n = 20) => {
    for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};
const MiB = (b: number) => b / 2 ** 20;

/** a promise's state, without waiting for it */
function track(p: Promise<unknown>): { done: boolean } {
    const s = { done: false };
    void p.then(() => (s.done = true));
    return s;
}

/**
 * A frame as a transport that pauses reading hands it over (REQ-S41): the next one once this one's promise has settled.
 * Bounded (as round 22's `paced`): a frame the hub has not followed after a few turns fails the test at once (it waits for
 * the room, whose append is held: the test would hang until its timeout, and so would a mutant run of this file)
 */
async function paced(peer: Peer, raw: string): Promise<void> {
    const s = track(peer.message(raw));
    for (let i = 0; i < 8 && !s.done; i++) await Promise.resolve();
    for (let i = 0; i < 30 && !s.done; i++) await new Promise<void>((r) => setImmediate(r));
    if (!s.done) throw new Error(`the hub did not follow ${raw.slice(0, 40)}: it waits for the room (06 REQ-S186, REQ-S188)`);
}

/** appends wait in order until `go` lets the oldest one go (the resolvers stay reachable, so the queue is kept) */
class Gate extends MemoryStorage {
    readonly waiting: (() => void)[] = [];
    stuck = true;
    override async append(unit: string, entry: Entry) {
        if (this.stuck) await new Promise<void>((r) => this.waiting.push(r));
        return super.append(unit, entry);
    }
    go(): void {
        this.waiting.shift()?.();
    }
}

interface Conn {
    key: string;
    peer: Peer;
    frames: Record<string, unknown>[];
    errors: string[];
    closed: boolean;
}

let connNo = 0;
const helloText = (key: string, token: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn: ++connNo, token });
const submitText = (seq: number, row: number, text: string) => JSON.stringify({ type: 'submit', seq, base: 0, ops: [setCell(row, 0, { c: v(text) })] });
const presenceText = (x: string, pad = 0) => JSON.stringify({ type: 'presence', state: pad > 0 ? { x, pad: 'p'.repeat(pad) } : { x } });

/** a hub whose identities are their tokens (`r:` a reader), each connection's client id its key */
function setup(extra: Record<string, unknown> = {}, keepFrames = true) {
    const storage = new Gate();
    storage.stuck = false;
    const authenticate = (token: unknown) => ({ user: String(token).replace(/^r:/, ''), role: String(token).startsWith('r:') ? 'reader' : 'writer' }) as Identity;
    const hub = new Hub({ storage, create: () => book(1, 4, 4), authenticate, room: { clientId: (k: string) => k }, onError: () => {}, ...extra });
    const open = async (key: string, token: string): Promise<Conn> => {
        const c: Conn = { key, peer: undefined as unknown as Peer, frames: [], errors: [], closed: false };
        c.peer = hub.accept({
            send: (raw) => {
                const f = JSON.parse(raw) as Record<string, unknown>;
                if (f.type === 'error') c.errors.push(String(f.msg));
                if (keepFrames) c.frames.push(f);
            },
            close: () => {
                c.closed = true;
            },
        });
        await c.peer.message(helloText(key, token));
        return c;
    };
    return { storage, hub, open };
}
const statesOf = (obs: Conn, client: string) => obs.frames.filter((f) => f.type === 'presence' && f.client === client && f.state).map((f) => (f.state as { x: string }).x);

/**
 * R23P-A1: how many reactions each promise the room returned for a frame gets (`then` called on it: the hub's own hang of a
 * place, or a promise that follows it, as `step.then((r) => r?.queued)` made one for every frame of round 22). The room
 * returns the same promise for every presence merged into one place (REQ-S187); each such reaction held a whole frame
 */
function countReactions() {
    const counts = new Map<Promise<void>, number>();
    const receive = Room.prototype.receive;
    Room.prototype.receive = function (this: Room, conn, msg) {
        const p = receive.call(this, conn, msg);
        if (!counts.has(p)) {
            counts.set(p, 0);
            const then = p.then;
            Object.defineProperty(p, 'then', {
                configurable: true,
                writable: true,
                value(this: Promise<void>, ...a: Parameters<Promise<void>['then']>) {
                    counts.set(p, counts.get(p)! + 1);
                    return then.apply(this, a);
                },
            });
        }
        return p;
    } as typeof receive;
    return {
        counts,
        restore: () => {
            Room.prototype.receive = receive;
        },
    };
}

describe('R23P-A1 / 06 REQ-S189, REQ-S187, REQ-S40: nothing of a merged presence frame stays in the hub', () => {
    it('2 000 presence frames sent one at a time behind an append that waits: one place, one reaction on its promise (round 22: one a frame, each holding the frame)', async () => {
        const reactions = countReactions();
        try {
            const { storage, open } = setup();
            const z = await open('kz', 'Z');
            const x = await open('kx', 'r:X');
            storage.stuck = true;
            void z.peer.message(submitText(1, 0, 'z'));
            await tick();
            const before = new Set(reactions.counts.keys());
            for (let i = 0; i < 2000; i++) await paced(x.peer, presenceText(`P${i}`));
            await tick();
            const places = [...reactions.counts].filter(([p]) => !before.has(p));
            expect(x.errors).toEqual([]);
            expect(places.length, 'the frames merged into one place').toBe(1);
            expect(places[0]![1], 'reactions on the place').toBeLessThanOrEqual(1);
            storage.stuck = false;
            storage.go();
            await tick();
            expect(statesOf(z, 'kx')).toEqual(['P1999']);
        } finally {
            reactions.restore();
        }
    });

    it("A's a1, bounded: the heap after gc does not grow with the frames merged into a place (50 000 frames of a null state, 5 000 of a state of 4 000 characters made anew)", async () => {
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        // one at a time (a transport that pauses reading, REQ-S41): the next frame once the promise for the one before settled
        const held = async (n: number, frame: (i: number) => string): Promise<{ mib: number; closed: boolean; errors: string[] }> => {
            const { storage, open } = setup({}, false);
            const z = await open('kz', 'Z');
            const x = await open('kx', 'r:X');
            storage.stuck = true;
            void z.peer.message(submitText(1, 0, 'z'));
            await tick();
            gc();
            gc();
            const start = process.memoryUsage().heapUsed;
            for (let i = 0; i < n && !x.closed; i++) await paced(x.peer, frame(i));
            await tick(40);
            gc();
            gc();
            const mib = MiB(process.memoryUsage().heapUsed - start);
            storage.stuck = false;
            storage.go();
            await tick(40);
            return { mib, closed: x.closed, errors: x.errors };
        };
        const nulls = await held(50_000, () => '{"type":"presence","state":null}');
        const pad = 'q'.repeat(3980);
        const wide = await held(5_000, (i) => `{"type":"presence","state":{"p":"${pad}","i":${i}}}`);
        console.log(`R23P-A1 a1: 50 000 null states held ${nulls.mib.toFixed(1)} MiB; 5 000 states of 4 000 characters held ${wide.mib.toFixed(1)} MiB (round 22: about 24.8 and 22)`);
        expect([nulls.closed, wide.closed]).toEqual([false, false]);
        expect(nulls.errors).toEqual([]);
        expect(wide.errors).toEqual([]);
        expect(nulls.mib).toBeLessThanOrEqual(4);
        expect(wide.mib).toBeLessThanOrEqual(4);
    });

    it("A's a2, bounded: a reader floods merged presence frames over serveWebSocket while an append waits; never refused, and the heap after gc does not grow with them (30 000 frames)", async () => {
        setFlagsFromString('--expose-gc');
        const gc = runInNewContext('gc') as () => void;
        const storage = new Gate();
        storage.stuck = false;
        const authenticate = (token: unknown) => (String(token).startsWith('r:') ? { user: String(token).slice(2), role: 'reader' } : { user: String(token), role: 'writer' }) as Identity;
        const hub = new Hub({ storage, create: () => book(1, 4, 4), authenticate, room: { clientId: (k: string) => k } });
        let handed = 0;
        const target = { n: Infinity, done: () => {} };
        // the transport talks to this wrapper, which counts what it hands the hub
        const counting = {
            maxFrameChars: hub.maxFrameChars,
            accept(sink: Sink): Peer {
                const p = hub.accept(sink);
                return {
                    message: (raw: unknown) => {
                        if (++handed >= target.n) target.done();
                        return p.message(raw);
                    },
                    closed: () => p.closed(),
                };
            },
        };
        /** waits for `p`, failing at once when the hub has been handed nothing new for 2 000 turns of the event loop (it
         * waits for the room, whose append is held, and the socket's buffers are full: bounded, as `paced`) */
        const progressing = async (p: Promise<unknown>, what: string) => {
            const s = track(p);
            let last = handed;
            let idle = 0;
            while (!s.done) {
                await new Promise<void>((r) => setImmediate(r));
                if (handed !== last) {
                    last = handed;
                    idle = 0;
                } else if (++idle > 2000) throw new Error(`the hub was handed nothing new for 2 000 turns while ${what} (${handed} handed): it waits for the room (06 REQ-S188)`);
            }
        };
        const served = await serveWebSocket(counting as unknown as Hub, { port: 0, host: '127.0.0.1' });
        const client = async (hello: string) => {
            const ws = new WebSocket(`ws://127.0.0.1:${served.port}/`);
            const c = { ws, frames: [] as Record<string, unknown>[], closed: false, welcomed: undefined as unknown as Promise<void>, gone: undefined as unknown as Promise<void> };
            let welcome = () => {};
            c.welcomed = new Promise<void>((r) => (welcome = r));
            c.gone = new Promise<void>((r) =>
                ws.on('close', () => {
                    c.closed = true;
                    r();
                })
            );
            ws.on('message', (d) => {
                const f = JSON.parse(String(d)) as Record<string, unknown>;
                c.frames.push(f);
                if (f.type === 'welcome') welcome();
            });
            await new Promise<void>((r) => ws.on('open', () => r()));
            ws.send(hello);
            await c.welcomed;
            return c;
        };
        try {
            const a = await client(helloText('ka', 'A'));
            const x = await client(helloText('kx', 'r:X'));
            storage.stuck = true;
            a.ws.send(submitText(1, 0, 'a'));
            await tick();
            const N = 30_000;
            const all = new Promise<void>((r) => {
                target.n = handed + N;
                target.done = r;
            });
            gc();
            gc();
            const start = process.memoryUsage().heapUsed;
            const pad = 'p'.repeat(60);
            for (let i = 0; i < N && !x.closed; i++) {
                const frame = `{"type":"presence","state":{"pad":"${pad}","sel":${i % 10000}}}`;
                // every 500 frames, wait until ws has written them to the socket: what the client buffers stays small
                if (i % 500 === 499) await progressing(new Promise<void>((r) => x.ws.send(frame, () => r())), `the client wrote frame ${i}`);
                else x.ws.send(frame);
            }
            await progressing(Promise.race([all, x.gone]), 'the hub was handed the rest');
            await tick(40);
            gc();
            gc();
            const mib = MiB(process.memoryUsage().heapUsed - start);
            const errors = x.frames.filter((f) => f.type === 'error').map((f) => String(f.msg));
            storage.stuck = false;
            storage.go();
            await hub.idle();
            console.log(`R23P-A1 a2: ${N} frames over serveWebSocket held ${mib.toFixed(1)} MiB; the reader closed ${x.closed}, errors ${JSON.stringify(errors)} (round 22: 124 MiB for 200 000, about 650 bytes a frame)`);
            a.ws.close();
            x.ws.close();
            expect(x.closed).toBe(false);
            expect(errors).toEqual([]);
            expect(mib).toBeLessThanOrEqual(6);
        } finally {
            await served.close();
        }
    });

    it('a place counts as the frame whose state the room keeps for it, until the room is done with it: then nothing of it counts', async () => {
        // maxPendingChars 1 100: a small presence makes the place (counted by its characters); a 897-character one merges into
        // it (the place now counts 897, REQ-S40 hands nothing on early: 897 + 1 000 > 1 100); once the append is let go the
        // place counts nothing, once: three pings of 321 characters handed at once are let in (963 <= 1 100), and a fourth on
        // top of three is too much waiting (1 284 > 1 100)
        const { storage, open } = setup({ maxFrameChars: 1000, maxPendingChars: 1100 });
        const z = await open('kz', 'Z');
        const a = await open('ka', 'A');
        storage.stuck = true;
        void z.peer.message(submitText(1, 0, 'z'));
        await tick();
        await paced(a.peer, presenceText('P1'));
        const big = presenceText('P2', 850);
        expect(big.length).toBe(897);
        let followed = false;
        void a.peer.message(big).then(() => (followed = true));
        await tick();
        expect(followed, 'not followed early: 897 + 1 000 > 1 100').toBe(false);
        storage.stuck = false;
        storage.go();
        await tick();
        expect(followed).toBe(true);
        expect(statesOf(z, 'ka')).toEqual(['P2']);
        const ping = JSON.stringify({ type: 'ping', t: 1 }) + ' '.repeat(300);
        expect(ping.length).toBe(321);
        for (let i = 0; i < 3; i++) void a.peer.message(ping);
        await tick();
        expect(a.errors).toEqual([]);
        for (let i = 0; i < 4; i++) void a.peer.message(ping);
        await tick();
        expect(a.errors).toEqual(['too much waiting']);
    });

    it('LIM-186: a connection has at most maxPendingFrames places and pings in the room at once (presence and ping alternating, sent one at a time behind an append that waits)', async () => {
        const reactions = countReactions();
        try {
            const { storage, open } = setup({ maxPendingFrames: 4 });
            const z = await open('kz', 'Z');
            const x = await open('kx', 'r:X');
            storage.stuck = true;
            void z.peer.message(submitText(1, 0, 'z'));
            await tick();
            const before = new Set(reactions.counts.keys());
            let sent = 0;
            // the transport pauses (REQ-S41): the next frame once the promise for the one before has settled
            const pump = (async () => {
                for (let i = 0; i < 40; i++) {
                    await x.peer.message(i % 2 === 0 ? presenceText(`P${i}`) : JSON.stringify({ type: 'ping', t: i }));
                    sent++;
                }
            })();
            await tick();
            const inRoom = [...reactions.counts.keys()].filter((p) => !before.has(p)).length;
            expect(inRoom, 'places and pings in the room').toBeLessThanOrEqual(4);
            expect(sent).toBeLessThan(40);
            storage.stuck = false;
            storage.go();
            await pump;
            await tick();
            expect(x.errors).toEqual([]);
            expect(statesOf(z, 'kx').at(-1)).toBe('P38');
        } finally {
            reactions.restore();
        }
    });
});

describe("R23P-A2: reviewer A's d1-killers (its R4 and H2 survived round 22's tests)", () => {
    it('R4 (06 REQ-S187): a presence merges into the latest place of its connection, also after an earlier place of it has started', async () => {
        const { storage, open } = setup();
        const z = await open('kz', 'Z');
        const y = await open('ky', 'Y');
        const a = await open('ka', 'A');
        const o = await open('ko', 'r:O');
        storage.stuck = true;
        void z.peer.message(submitText(1, 0, 'z'));
        await tick();
        await paced(a.peer, presenceText('P1'));
        void y.peer.message(submitText(1, 1, 'y'));
        await tick();
        await paced(a.peer, JSON.stringify({ type: 'ping', t: 1 }));
        await paced(a.peer, presenceText('P2'));
        // Z's append goes: P1's place starts, then Y's append waits; P2's place has not started
        storage.go();
        await tick();
        await paced(a.peer, presenceText('P3'));
        storage.go();
        await tick();
        expect(statesOf(o, 'ka')).toEqual(['P1', 'P3']);
    });

    it('H2 (06 REQ-S187, REQ-S40 point 4): after a merge the new frame counts (its characters), not the one it replaced: a frame handed on top is too much waiting', async () => {
        const { storage, open } = setup({ maxFrameChars: 1000, maxPendingChars: 1100 });
        const z = await open('kz', 'Z');
        const a = await open('ka', 'A');
        storage.stuck = true;
        void z.peer.message(submitText(1, 0, 'z'));
        await tick();
        await paced(a.peer, presenceText('P1'));
        void a.peer.message(presenceText('P2', 850));
        await tick(2);
        void a.peer.message(JSON.stringify({ type: 'ping', t: 1 }) + ' '.repeat(300));
        await tick(2);
        expect(a.errors).toEqual(['too much waiting']);
    });
});

describe('R23P-B2 / 06 REQ-S55, REQ-S128: every own member of `room` is read once, the non-enumerable ones too', () => {
    const storage = new MemoryStorage();
    const made = (room: unknown): string => {
        try {
            new Hub({ storage, room } as never);
            return 'accepted';
        } catch (e) {
            return `${(e as Error).name}: ${(e as Error).message}`;
        }
    };
    const hidden = (name: string, value: unknown) => Object.defineProperty({}, name, { value, enumerable: false, writable: true, configurable: true });

    it("reviewer B's q10: limits, families, now, clientId and onEvent defined not enumerable are checked as the enumerable ones are", () => {
        const cases: [string, unknown][] = [
            ['limits', { MAX_BEHIND: -1 }],
            ['families', 'nope'],
            ['now', 'x'],
            ['clientId', 'x'],
            ['onEvent', 'x'],
        ];
        for (const [name, value] of cases) {
            const told = made({ [name]: value });
            expect(told, name).not.toBe('accepted');
            expect(made(hidden(name, value)), name).toBe(told);
        }
    });

    it('a non-enumerable member that is valid is used; one with a getter is read once; a symbol key is not read; an inherited member is not read', async () => {
        let reads = 0;
        const room = Object.defineProperty({}, 'clientId', {
            enumerable: false,
            get() {
                reads++;
                return (k: string) => `id-${k}`;
            },
        });
        let symbolRead = false;
        Object.defineProperty(room, Symbol('x'), {
            enumerable: true,
            get() {
                symbolRead = true;
                return 1;
            },
        });
        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 4), anonymousWriters: true, room } as never);
        const frames: Record<string, unknown>[] = [];
        const peer = hub.accept({ send: (raw) => void frames.push(JSON.parse(raw) as Record<string, unknown>), close: () => {} });
        await peer.message(helloText('ka', 't'));
        expect(frames.find((f) => f.type === 'welcome')?.client).toBe('id-ka');
        expect(reads).toBe(1);
        expect(symbolRead).toBe(false);
        expect(made(Object.create({ limits: { MAX_BEHIND: -1 } }))).toBe('accepted');
    });

    it("reviewer B's W06: an array is no `room` (TypeError); nor is a function, null or a string", () => {
        expect(made([5])).toMatch(/^TypeError: Hub: room must be an object or left out/);
        expect(made(() => {})).toMatch(/^TypeError: Hub: room must be an object or left out/);
        expect(made(null)).toMatch(/^TypeError: Hub: room must be an object or left out/);
        expect(made('x')).toMatch(/^TypeError: Hub: room must be an object or left out/);
    });

    it("the hub's other options are read by name, once each: one defined not enumerable is checked and used as an enumerable one", () => {
        const opts = Object.defineProperty({ storage: new MemoryStorage() }, 'maxFrameChars', { value: 0, enumerable: false });
        expect(() => new Hub(opts as never)).toThrow(/^Hub: maxFrameChars must be/);
        const ok = Object.defineProperty({ storage: new MemoryStorage() }, 'maxFrameChars', { value: 5000, enumerable: false });
        expect(new Hub(ok as never).maxFrameChars).toBe(5000);
    });
});
