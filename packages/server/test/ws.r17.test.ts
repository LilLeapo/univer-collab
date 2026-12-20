/**
 * Round 17 of the transport review (06 §7, REQ-S175; finding R17SB-4, B's mutant WA1). The transport's own `'error'`
 * listener (`HELD`) comes off a socket it holds no more, and only that one: whoever took the socket up, or listens on
 * its connection, keeps theirs. Both places it comes off: a socket left alone that somebody takes up (`expire`), and one
 * the dispatcher hands on (`dispatch`). In process, without a real reset (one nobody hears would end this process): the
 * listeners are counted, and an error is emitted by hand where a throw of it is caught.
 */
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage, serveWebSocket } from '../src/index';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
const hub = () => {
    const h = new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2) });
    cleanup.push(() => h.close());
    return h;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const upgradeText = (target: string) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
async function listening(server: Server): Promise<number> {
    await new Promise<void>((r) => void server.listen(0, '127.0.0.1', r));
    cleanup.push(
        () =>
            new Promise<void>((r) => {
                server.closeAllConnections();
                server.close(() => r());
                setTimeout(r, 500).unref();
            }),
    );
    return (server.address() as { port: number }).port;
}
/** a raw TCP client that sends an upgrade for `target`: what the server sent back */
async function upgrade(port: number, target: string): Promise<{ sock: Socket; got: () => string }> {
    const sock = connect(port, '127.0.0.1');
    let buf = '';
    sock.on('data', (d) => void (buf += d.toString('latin1')));
    sock.on('error', () => {});
    cleanup.push(() => void sock.destroy());
    await new Promise((r) => sock.once('connect', r));
    sock.write(upgradeText(target));
    return { sock, got: () => buf };
}
const IDLE = 120;
type Emit = (this: unknown, event: string | symbol, ...args: unknown[]) => boolean;

/** an error emitted on `socket` by hand: what its listeners heard, or what the emit threw (nobody listened) */
function emitted(socket: Duplex, heard: string[]): string {
    try {
        socket.emit('error', Object.assign(new Error('read ECONNRESET (emitted by the test)'), { code: 'ECONNRESET' }));
        return `heard ${heard.join(',')}`;
    } catch (e) {
        return `thrown: ${(e as Error).message}`;
    }
}

describe('R17SB-4 / REQ-S175: the transport takes its own error listener off, and only its own (B\'s WA1)', () => {
    it('a socket left alone that a monitor takes up (reads it) with an error listener of its own: the transport\'s comes off, the monitor\'s stays and hears the error', async () => {
        const server = createServer();
        const port = await listening(server);
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
        cleanup.push(() => t.close());
        const below = server.emit as Emit;
        let socket: Duplex | undefined;
        const heard: string[] = [];
        const mine = (e: NodeJS.ErrnoException) => void heard.push(String(e.code));
        server.emit = function (this: unknown, event: string | symbol, ...args: unknown[]) {
            if (event === 'upgrade') {
                socket = args[1] as Duplex;
                // written to by somebody above the dispatcher: the transport leaves it alone and gives it a life (REQ-S136)
                socket.write('X');
                // a while later, the monitor takes it up: its own listener, then it reads
                setTimeout(() => {
                    socket!.on('error', mine);
                    socket!.resume();
                }, IDLE / 2);
            }
            return below.call(this, event, ...args);
        } as typeof server.emit;
        await upgrade(port, '/ws');
        for (let i = 0; i < 100 && socket === undefined; i++) await sleep(5);
        const held = socket!.listenerCount('error');
        await sleep(IDLE * 3);
        const after = socket!.listeners('error');
        expect({ held, after: after.length, mine: after.includes(mine), destroyed: socket!.destroyed, emit: emitted(socket!, heard) }).toEqual({
            held: 1,
            after: 1,
            mine: true,
            destroyed: false,
            emit: 'heard ECONNRESET',
        });
    });

    it('a socket the dispatcher hands on to ws, with a monitor\'s error listener put on at its connection: the monitor\'s stays, and hears the error', async () => {
        const server = createServer();
        const heard: string[] = [];
        const mine = (e: NodeJS.ErrnoException) => void heard.push(String(e.code));
        let socket: Duplex | undefined;
        server.on('connection', (s) => {
            socket = s;
            s.on('error', mine);
        });
        const port = await listening(server);
        const t = await serveWebSocket(hub(), { server, path: '/ws', idleTimeoutMs: IDLE, onError: () => {} });
        cleanup.push(() => t.close());
        const { got } = await upgrade(port, '/ws');
        for (let i = 0; i < 200 && !got().startsWith('HTTP/1.1 101'); i++) await sleep(5);
        expect(got().startsWith('HTTP/1.1 101')).toBe(true);
        const listeners = socket!.listeners('error');
        expect({ mine: listeners.includes(mine), emit: emitted(socket!, heard) }).toEqual({ mine: true, emit: 'heard ECONNRESET' });
    });
});
