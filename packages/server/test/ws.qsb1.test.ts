/**
 * QSB1 (spec review round 2, reviewer B; the coordinator's probe `.review-scratch/coord-qsb1/fragments.test.ts`), the
 * transport's side, 06 REQ-S41: `serveWebSocket`'s idle check terminates a connection on which neither a whole message
 * nor a pong arrived since the check before, and pings the others. Reviewer B took it to bound a slow upload (the
 * session's changeset counted at every cut, 07 REQ-C24); that holds only while the peer's pong waits behind the whole
 * message. RFC 6455 lets a peer send one message as several frames (§5.4), lets control frames come between them
 * (§5.5), and lets an intermediary change the fragmentation: such a peer answers every ping while its long message is
 * still on its way, and is never cut, by design (it is alive). So the session cannot rely on the server to end a slow
 * upload: 07 REQ-C102 bounds it on the session's side (`packages/client/test/session.qsb1.test.ts`).
 *
 * Real loopback sockets, a `ws` client, the project's Hub; the idle check in the test's hands (`sweep()` runs one round of
 * it; its own period is too long ever to come), each round followed by a round trip that shows the transport has read
 * what the client sent before it.
 */
import type { Hub as HubType, WsHandle } from '../src/index';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** the transport with its idle check in the test's hands (as in ws.test.ts) */
async function swept(hub: HubType) {
    const PERIOD = 987_654;
    const spy = vi.spyOn(globalThis, 'setInterval');
    let server: WsHandle;
    let sweep: () => void;
    try {
        server = await serveWebSocket(hub, { port: 0, host: '127.0.0.1', idleTimeoutMs: PERIOD });
        const at = spy.mock.calls.findIndex((c) => c[1] === PERIOD);
        expect(at).toBeGreaterThanOrEqual(0);
        sweep = spy.mock.calls[at]![0] as () => void;
    } finally {
        spy.mockRestore();
    }
    cleanup.push(() => server.close());
    return { server, sweep };
}

/** a hello of about 7 000 characters, as `parts` text frames of one message */
function fragments(parts: number): string[] {
    const text = JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'qsb1', token: 'x'.repeat(7000) });
    const size = Math.ceil(text.length / parts);
    return Array.from({ length: parts }, (_, i) => text.slice(i * size, (i + 1) * size));
}

async function client(port: number, autoPong: boolean) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { autoPong, perMessageDeflate: false });
    cleanup.push(() => ws.terminate());
    const state = { closed: false, pings: 0, frames: [] as string[] };
    ws.on('close', () => {
        state.closed = true;
    });
    ws.on('error', () => {});
    ws.on('ping', () => state.pings++);
    ws.on('message', (data) => state.frames.push(String(data)));
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    /** a ping of the client's own, answered: the transport has read everything the client sent before it */
    const roundTrip = () =>
        new Promise<void>((resolve) => {
            if (state.closed) return resolve();
            const done = () => {
                ws.off('pong', done);
                ws.off('close', done);
                resolve();
            };
            ws.on('pong', done);
            ws.on('close', done);
            ws.ping();
        });
    /** the server's ping arrived (answered at once by `ws` when `autoPong`), or the connection is gone */
    const pinged = (before: number) =>
        new Promise<void>((resolve) => {
            if (state.pings > before || state.closed) return resolve();
            const done = () => {
                ws.off('ping', done);
                ws.off('close', done);
                resolve();
            };
            ws.on('ping', done);
            ws.on('close', done);
        });
    const closed = () => new Promise<void>((resolve) => (state.closed ? resolve() : ws.once('close', () => resolve())));
    const welcomed = () =>
        new Promise<void>((resolve) => {
            if (state.frames.some((f) => f.includes('"welcome"')) || state.closed) return resolve();
            const check = () => {
                if (!state.frames.some((f) => f.includes('"welcome"')) && !state.closed) return;
                ws.off('message', check);
                ws.off('close', check);
                resolve();
            };
            ws.on('message', check);
            ws.on('close', check);
        });
    return { ws, state, roundTrip, pinged, closed, welcomed };
}

describe('QSB1 / 06 REQ-S41: the idle check against a peer uploading one long message', () => {
    it('QSB1 / REQ-S41: a peer that sends its message as 20 fragments, one between each two idle checks, and answers the pings between them is never cut (19 checks, 19 pings answered); the message arrives whole and is answered', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 4, 2) });
        const { server, sweep } = await swept(hub);
        const c = await client(server.port, true);
        const parts = fragments(20);
        for (let i = 0; i < parts.length - 1; i++) {
            c.ws.send(parts[i]!, { fin: false });
            const before = c.state.pings;
            sweep();
            await c.pinged(before);
            await c.roundTrip();
            expect(c.state.closed, `cut at the idle check ${i + 1}`).toBe(false);
        }
        expect(c.state.pings, 'every check pinged it, and it answered').toBe(parts.length - 1);
        expect(c.state.frames, 'nothing reached the hub yet: the message is not whole').toEqual([]);
        c.ws.send(parts.at(-1)!, { fin: true });
        await c.welcomed();
        expect(c.state.closed).toBe(false);
        expect(JSON.parse(c.state.frames[0]!)).toMatchObject({ type: 'welcome', rev: 0 });
    });

    it('QSB1 / REQ-S41 (control): the same peer that does not answer the pings is cut at the second idle check, although its fragments keep coming (they are no whole message)', async () => {
        const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 4, 2) });
        const { server, sweep } = await swept(hub);
        const c = await client(server.port, false);
        const parts = fragments(20);
        let checks = 0;
        for (let i = 0; i < parts.length - 1 && !c.state.closed; i++) {
            c.ws.send(parts[i]!, { fin: false });
            await c.roundTrip(); // the fragment was read (a pong to the client's own ping is no answer to the server's)
            sweep();
            checks++;
            if (checks === 1) await c.pinged(0);
            else await c.closed();
        }
        expect(c.state.closed).toBe(true);
        expect(checks, 'pinged at the first check, cut at the second').toBe(2);
        expect(c.state.frames).toEqual([]);
    });
});
