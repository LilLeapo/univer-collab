/**
 * Family thenable (R13P-B5, R8P-B3, R12SB-2): what the deployment's functions return may be a promise or a hand-written
 * thenable of any shape; whatever it does, no rejection is left for nobody to handle (05 REQ-P51, REQ-P57: one ends a
 * Node process), and a rejection that means something is told.
 *
 * - T1, REQ-S155 / REQ-S32: the transport's `send` and `close` answering promises and thenables that fulfil, fulfil with
 *   false or reject: a connection dismissed at the first answer that says a frame was not handed over, the operator told
 *   of the faults, and no rejection unhandled (`hub-send-world.ts`).
 * - T2, REQ-S74 / REQ-S30 / REQ-P57: `room.clientId` returning a thenable of each shape, through the hub: the hello is
 *   refused (a thenable is no id), the operator is told once that it was rejected when it rejects (and not when it
 *   fulfils), no rejection is left unhandled, and the next hello is served.
 * - T3, REQ-S74 / REQ-S30 / REQ-P57: the same through a room joined directly: its `onEvent` hears it.
 * - T4, REQ-S30 / REQ-P57: the observers (`onError`, `room.onEvent`) returning thenables of each shape: nothing is left
 *   unhandled, and the hub serves on.
 *
 * Shapes (R12SB-2): a rejected promise, one rejected later, an `async` function that throws, thenables that reject at
 * once or later, that fulfil with a rejected promise or with a thenable that rejects, that call back twice, whose `then`
 * throws, whose `then` getter throws, a rejected promise whose own `then` does nothing or throws; and fulfilling ones.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room } from '../../src/index';
import { coverage } from './coverage';
import { hubSendWorld } from './hub-send-world';
import { flushAll, helloFrame, hubOf, submitFrame, wire } from './hub-world';
import { connOf, drain, hello } from './room-world';

const SEED = propsSeed(20270231);
/** shrinking a world re-runs it once for every value it tries to lower: bounded, so that a failure is reported in seconds */
const SHRINKS = 200;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;

interface Shape {
    name: string;
    /** whether what it hands over is in the end a rejection */
    rejects: boolean;
    make: (later: (() => void)[]) => unknown;
}
const err = (s: string) => new Error(`thenable: ${s}`);
const SHAPES: readonly Shape[] = [
    { name: 'rejected promise', rejects: true, make: () => Promise.reject(err('rejected')) },
    { name: 'promise rejected later', rejects: true, make: (later) => new Promise((_, no) => later.push(() => no(err('later')))) },
    { name: 'async function that throws', rejects: true, make: () => (async () => {
        throw err('async');
    })() },
    { name: 'thenable that rejects', rejects: true, make: () => ({ then: (_ok: unknown, no: (e: unknown) => void) => no(err('thenable')) }) },
    { name: 'thenable that rejects later', rejects: true, make: (later) => ({ then: (_ok: unknown, no: (e: unknown) => void) => void later.push(() => no(err('thenable later'))) }) },
    { name: 'thenable fulfilled with a rejected promise', rejects: true, make: () => ({ then: (ok: (v: unknown) => void) => ok(Promise.reject(err('inside'))) }) },
    { name: 'thenable fulfilled with a thenable that rejects', rejects: true, make: () => ({ then: (ok: (v: unknown) => void) => ok({ then: (_o: unknown, no: (e: unknown) => void) => no(err('inner thenable')) }) }) },
    { name: 'thenable that rejects, then fulfils with a rejected promise', rejects: true, make: () => ({ then: (ok: (v: unknown) => void, no: (e: unknown) => void) => {
        no(err('first'));
        ok(Promise.reject(err('second')));
    } }) },
    { name: 'thenable whose then throws', rejects: true, make: () => ({ then: () => {
        throw err('then threw');
    } }) },
    { name: 'thenable whose then getter throws', rejects: true, make: () => Object.defineProperty({}, 'then', { get: () => {
        throw err('getter');
    } }) },
    { name: 'rejected promise whose own then does nothing', rejects: true, make: () => Object.assign(Promise.reject(err('own then')), { then: () => undefined }) },
    { name: 'rejected promise whose own then throws', rejects: true, make: () => Object.assign(Promise.reject(err('own then throws')), { then: () => {
        throw err('own then');
    } }) },
    { name: 'fulfilled promise', rejects: false, make: () => Promise.resolve('k') },
    { name: 'thenable that fulfils', rejects: false, make: () => ({ then: (ok: (v: unknown) => void) => ok('k') }) },
    { name: 'thenable fulfilled with a fulfilled promise', rejects: false, make: () => ({ then: (ok: (v: unknown) => void) => ok(Promise.resolve('k')) }) },
];

/** runs `body` with the rejections nobody handled collected, and resolves with them */
async function watching(body: () => Promise<void>): Promise<string[]> {
    const unhandled: string[] = [];
    const catcher = (e: unknown) => void unhandled.push(e instanceof Error ? e.message : typeof e);
    process.on('unhandledRejection', catcher);
    try {
        await body();
        await flushAll(4);
    } finally {
        process.off('unhandledRejection', catcher);
    }
    return unhandled;
}

describe('thenable: no rejection is left for nobody, and one that means something is told', () => {
    it('T1, REQ-S155 / REQ-S32: what the transport returns for send and close is handled, and its faults told', async () => {
        const tally: Record<string, number> = {};
        const unhandled: unknown[] = [];
        const catcher = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', catcher);
        try {
            await checkAsync(
                SEED,
                250,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const w = await hubSendWorld(rngOf(g), unhandled);
                    for (const [k, n] of Object.entries(w.tally)) tally[k] = (tally[k] ?? 0) + n;
                    holds(w.bad === null, 'REQ-S155 / REQ-S32 / REQ-P57', () => w.bad!);
                })
            );
        } finally {
            process.off('unhandledRejection', catcher);
        }
        console.log(show(tally));
        coverage(['later-reject', 'thenable-reject', 'later-false'].every((a) => (tally[`reject ${a}`] ?? 0) > 3), 'generator', () => show(tally));
    });

    it('T2, REQ-S74 / REQ-S30 / REQ-P57: a clientId that returns a thenable, through the hub: refused, its rejection told once and handled', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const shape = pick(r, SHAPES);
                const later: (() => void)[] = [];
                const reports: string[] = [];
                let first = true;
                const A = { frames: [] as { type: string }[] };
                const B = { frames: [] as { type: string }[] };
                const unhandled = await watching(async () => {
                    const hub = hubOf({
                        storage: new MemoryStorage(),
                        create: () => book(1, 4, 4),
                        onError: (_u, m) => void reports.push(m),
                        room: {
                            clientId: (k: string) => {
                                if (!first) return k;
                                first = false;
                                return shape.make(later) as string;
                            },
                        },
                    });
                    const a = wire(hub, 'A');
                    await a.peer.message(helloFrame('ka', { token: 'ua' }));
                    await flushAll(2);
                    for (const s of later.splice(0)) s();
                    await flushAll(2);
                    const b = wire(hub, 'B');
                    await b.peer.message(helloFrame('kb', { token: 'ub' }));
                    await flushAll(2);
                    await hub.idle();
                    A.frames = a.frames;
                    B.frames = b.frames;
                    await hub.close();
                });
                tally[shape.name] = (tally[shape.name] ?? 0) + 1;
                const told = reports.filter((m) => m.startsWith('clientId returned a promise that was rejected'));
                holds(unhandled.length === 0, 'REQ-S74 / REQ-P57', () => `clientId returned a ${shape.name}: rejections nobody handled: ${show(unhandled)}`);
                holds(told.length === (shape.rejects ? 1 : 0), 'REQ-S74 / REQ-S30', () => `clientId returned a ${shape.name}: the operator was told ${show(reports)}`);
                holds(!A.frames.some((f) => f.type === 'welcome'), 'REQ-S74', () => `clientId returned a ${shape.name} and the hello was welcomed`);
                holds(B.frames.some((f) => f.type === 'welcome'), 'REQ-S74', () => `after clientId returned a ${shape.name}, the next hello got ${show(B.frames)}`);
            })
        );
        console.log(show(tally));
        coverage(SHAPES.every((s) => (tally[s.name] ?? 0) > 3), 'generator', () => show(tally));
    });

    it('T3, REQ-S74 / REQ-S30 / REQ-P57: a clientId that returns a thenable, to a room joined directly: its onEvent hears the rejection, nothing is unhandled', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 2,
            300,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const shape = pick(r, SHAPES);
                const later: (() => void)[] = [];
                const events: string[] = [];
                const c = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                const d = connOf('d', { user: 'ud', role: 'writer' }, 'kd');
                const unhandled = await watching(async () => {
                    let first = true;
                    const room = await Room.create('doc', new MemoryStorage(), book(1, 4, 4), {
                        clientId: (k) => {
                            if (!first) return k;
                            first = false;
                            return shape.make(later) as string;
                        },
                        onEvent: (e) => void events.push(e.type === 'error' ? `error: ${e.msg}` : e.type),
                    });
                    await room.join(c.conn, hello('ka', { conn: 1 }), c.identity);
                    for (const s of later.splice(0)) s();
                    await drain();
                    await room.join(d.conn, hello('kd', { conn: 1 }), d.identity);
                    await room.idle();
                    await room.close();
                });
                tally[shape.name] = (tally[shape.name] ?? 0) + 1;
                const told = events.filter((m) => m.startsWith('error: clientId returned a promise that was rejected'));
                holds(unhandled.length === 0, 'REQ-S74 / REQ-P57', () => `clientId returned a ${shape.name}: rejections nobody handled: ${show(unhandled)}`);
                holds(told.length === (shape.rejects ? 1 : 0), 'REQ-S74 / REQ-S30', () => `clientId returned a ${shape.name}: onEvent heard ${show(events)}`);
                holds(!c.frames.some((f) => f.type === 'welcome') && d.frames.some((f) => f.type === 'welcome'), 'REQ-S74', () => `clientId returned a ${shape.name}: the first join got ${show(c.frames.map((f) => f.type))}, the next ${show(d.frames.map((f) => f.type))}`);
            })
        );
        console.log(show(tally));
        coverage(SHAPES.every((s) => (tally[s.name] ?? 0) > 3), 'generator', () => show(tally));
    });

    it('T4, REQ-S30 / REQ-P57: observers that return thenables leave nothing unhandled, and the hub serves on', async () => {
        const tally: Record<string, number> = {};
        await checkAsync(
            SEED + 3,
            150,
            fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                const r = rngOf(g);
                const onErrorShape = pick(r, SHAPES);
                const onEventShape = pick(r, SHAPES);
                const later: (() => void)[] = [];
                let errors = 0;
                let events = 0;
                let A: { type: string; seq?: number }[] = [];
                const unhandled = await watching(async () => {
                    const hub = hubOf({
                        storage: new MemoryStorage(),
                        create: () => book(1, 4, 4),
                        authenticate: (t) => {
                            if (t === 'bad') throw err('authentication is down');
                            return t === undefined ? null : { user: t, role: 'writer' };
                        },
                        onError: () => (errors++, onErrorShape.make(later)),
                        room: { onEvent: () => (events++, onEventShape.make(later)) },
                    });
                    const bad = wire(hub, 'bad');
                    await bad.peer.message(helloFrame('kx', { token: 'bad' }));
                    const a = wire(hub, 'A');
                    await a.peer.message(helloFrame('ka', { token: 'ua' }));
                    await flushAll(2);
                    // one changeset at a time: the next once the last is answered (07: a client waits for the ack)
                    for (let i = 1; i <= r.int(1, 4); i++) {
                        await a.peer.message(submitFrame(i, Math.max(0, ...a.frames.map((f) => ((f as { rev?: number }).rev ?? 0))), [setCell(i % 4, 1, { c: v(`x${i}`) })]));
                        await flushAll(2);
                        await hub.idle();
                    }
                    await flushAll(2);
                    for (const s of later.splice(0)) s();
                    await flushAll(2);
                    await hub.idle();
                    A = [...a.frames];
                    await hub.close();
                    for (const s of later.splice(0)) s();
                });
                tally[`onError ${onErrorShape.name}`] = (tally[`onError ${onErrorShape.name}`] ?? 0) + 1;
                tally[`onEvent ${onEventShape.name}`] = (tally[`onEvent ${onEventShape.name}`] ?? 0) + 1;
                holds(unhandled.length === 0, 'REQ-S30 / REQ-P57', () => `onError returned a ${onErrorShape.name}, onEvent a ${onEventShape.name}: rejections nobody handled: ${show(unhandled)}`);
                holds(errors > 0 && events > 0, 'REQ-S30', () => `the observers were called ${errors} and ${events} times`);
                const acks = A.filter((f) => f.type === 'ack').length;
                holds(A.some((f) => f.type === 'welcome') && acks > 0 && !A.some((f) => f.type === 'error'), 'REQ-S30', () => `onError returned a ${onErrorShape.name}, onEvent a ${onEventShape.name}: A got ${show(A.map((f) => (f.type === 'error' ? f : f.type)))}`);
            })
        );
        console.log(show(tally));
        coverage(SHAPES.every((s) => (tally[`onError ${s.name}`] ?? 0) > 2 && (tally[`onEvent ${s.name}`] ?? 0) > 2), 'generator', () => show(tally));
    });
});
