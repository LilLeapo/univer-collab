/**
 * Round 7 of the transport review (spec 06 §7, REQ-S31, REQ-S55, REQ-S68, REQ-S69; findings R7SB-1, R7SB-2,
 * R7SB-4, R7SB-6, R7SB-8 V5): transports that share an HTTP server, the caller's error listeners, a text message
 * the engine cannot make into a string, the port of a server that listens later.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { WsHandle } from '../src/index';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';

/** every WebSocketServer the transport makes, to reach the sockets on the server's side */
const made = vi.hoisted(() => ({ wss: [] as import('ws').WebSocketServer[] }));
vi.mock('ws', async (original) => {
    const ws = await original<typeof import('ws')>();
    class Watched extends ws.WebSocketServer {
        constructor(...a: ConstructorParameters<typeof ws.WebSocketServer>) {
            super(...a);
            made.wss.push(this);
        }
    }
    return { ...ws, WebSocketServer: Watched };
});

const { Hub, MemoryStorage, serveWebSocket } = await import('../src/index');

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 5));
    }
}

const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
const hub = (opts: Partial<ConstructorParameters<typeof Hub>[0]> = {}) => new Hub({ storage: new MemoryStorage(), create: () => book(1, 4, 2), ...opts });

/** an HTTP server of the caller, listening, closed after the test */
async function callersServer(): Promise<{ http: Server; port: number }> {
    const http = createServer();
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise<void>((r) => {
        http.closeAllConnections();
        http.close(() => r());
    }));
    return { http, port: (http.address() as { port: number }).port };
}

let keys = 0;
/** how an attempt to connect to `path` ends: the type of the first frame, the first text the peer sends, 'refused <status>', or 'error: ...' */
function tryPath(port: number, path: string): Promise<string> {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { handshakeTimeout: 3000 });
        cleanup.push(() => ws.terminate());
        // a key of its own: a second connection with a key that is connected already is refused (REQ-P24)
        ws.once('open', () => ws.send(hello(`k${keys++}`)));
        ws.once('message', (d) => {
            const text = d.toString();
            if (text !== 'caller-hello') return resolve(text.startsWith('{') ? (JSON.parse(text) as { type: string }).type : text);
            // the caller's endpoint echoes: the connection must go on working after the upgrade (nothing else
            // wrote on it); the hello sent on open comes back first
            ws.on('message', (e) => void (e.toString() === 'echo' && resolve(text)));
            ws.once('close', (code) => resolve(`caller-hello, then closed ${code}`));
            ws.send('echo');
        });
        ws.once('unexpected-response', (_req, res) => resolve(`refused ${res.statusCode}`));
        ws.once('error', (e) => resolve(`error: ${e.message}`));
    });
}

/** the caller's own WebSocket endpoint on `path`, routed by hand, as another library would */
async function callersEndpoint(http: Server, path: string, how: 'on' | 'once') {
    const { WebSocketServer } = await import('ws');
    const own = new WebSocketServer({ noServer: true });
    own.on('connection', (s) => {
        s.send('caller-hello');
        s.on('message', (d) => s.send(d.toString()));
    });
    const route = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (req.url === path) own.handleUpgrade(req, socket, head, (s) => own.emit('connection', s, req));
    };
    http[how]('upgrade', route);
    cleanup.push(() => void own.close());
}

describe('R7SB-1 / REQ-S68: transports that share an HTTP server', () => {
    it('R7SB-1 / REQ-S68: two transports with different paths on one server of the caller each serve their own path; nested paths are distinct exact paths', async () => {
        const { http, port } = await callersServer();
        const handles: WsHandle[] = [];
        for (const path of ['/one', '/two', '/a', '/a/b']) {
            const h = await serveWebSocket(hub(), { server: http, path });
            cleanup.push(() => h.close());
            handles.push(h);
        }
        for (const [i, path] of ['/one', '/two', '/a', '/a/b'].entries()) {
            expect(await tryPath(port, path), path).toBe('welcome');
            expect(handles.map((h) => h.connections), path).toEqual(handles.map((_h, j) => (j <= i ? 1 : 0)));
        }
        expect(await tryPath(port, '/one?token=x')).toBe('welcome');
        expect(await tryPath(port, '/a/b/c')).toBe('refused 400');
        expect(await tryPath(port, '/')).toBe('refused 400');
    });

    for (const how of ['on', 'once'] as const) {
        for (const when of ['before', 'after'] as const) {
            it(`R7SB-1 / REQ-S68: an upgrade no transport claims is left to the caller's own listener (registered by ${how}, ${when} the transport)`, async () => {
                const { http, port } = await callersServer();
                if (when === 'before') await callersEndpoint(http, '/other', how);
                const h = await serveWebSocket(hub(), { server: http, path: '/ws' });
                cleanup.push(() => h.close());
                if (when === 'after') await callersEndpoint(http, '/other', how);
                expect(await tryPath(port, '/other')).toBe('caller-hello');
                expect(await tryPath(port, '/ws')).toBe('welcome');
            });
        }
    }

    it('R7SB-1 / REQ-S68 / LIM-52: with nobody else listening for upgrades, one no transport claims is answered 400; a transport without a path takes every path no other transport has', async () => {
        const { http, port } = await callersServer();
        const one = await serveWebSocket(hub(), { server: http, path: '/one' });
        cleanup.push(() => one.close());
        expect(await tryPath(port, '/other')).toBe('refused 400');
        const any = await serveWebSocket(hub(), { server: http });
        cleanup.push(() => any.close());
        expect(await tryPath(port, '/other')).toBe('welcome');
        expect(await tryPath(port, '/one')).toBe('welcome');
        expect([one.connections, any.connections]).toEqual([1, 1]);
    });

    it('R7SB-1 / REQ-S68: a second transport with the same path on the same server, or a second one without a path, is refused with a RangeError before anything is made; once the first is closed, the path may be taken again', async () => {
        const { http, port } = await callersServer();
        const h = hub();
        const one = await serveWebSocket(h, { server: http, path: '/one' });
        const any = await serveWebSocket(h, { server: http });
        const before = made.wss.length;
        expect(() => serveWebSocket(h, { server: http, path: '/one' })).toThrow(/^serveWebSocket: path "\/one" is served by another transport on this server$/);
        expect(() => serveWebSocket(h, { server: http, path: '/one' })).toThrow(RangeError);
        expect(() => serveWebSocket(h, { server: http })).toThrow(/^serveWebSocket: a transport without a path is attached to this server already$/);
        expect(made.wss.length).toBe(before);
        await one.close();
        await any.close();
        const again = await serveWebSocket(h, { server: http, path: '/one' });
        cleanup.push(() => again.close());
        expect(await tryPath(port, '/one')).toBe('welcome');
    });

    it('R7SB-1 / REQ-S68: closing one transport leaves the others on the server serving; when the last is closed, nothing of the transports listens on the server', async () => {
        const { http, port } = await callersServer();
        const mine = () => {};
        http.on('upgrade', mine);
        const one = await serveWebSocket(hub(), { server: http, path: '/one' });
        const two = await serveWebSocket(hub(), { server: http, path: '/two' });
        expect(http.listenerCount('upgrade')).toBe(2);
        await one.close();
        expect(await tryPath(port, '/two')).toBe('welcome');
        await two.close();
        expect(http.listeners('upgrade')).toEqual([mine]);
        expect(http.listenerCount('error')).toBe(0);
    });
});

describe('R7SB-2 / REQ-S31: the errors of the caller\'s server are the caller\'s', () => {
    /** what reaches the process-level handler for uncaught exceptions during the test, instead of ending the run */
    function uncaught(): unknown[] {
        const others = process.listeners('uncaughtException');
        process.removeAllListeners('uncaughtException');
        const got: unknown[] = [];
        process.on('uncaughtException', (e) => void got.push(e));
        cleanup.push(() => {
            process.removeAllListeners('uncaughtException');
            for (const l of others) process.on('uncaughtException', l);
        });
        return got;
    }

    for (const how of ['on', 'once'] as const) {
        for (const when of ['before', 'after'] as const) {
            it(`R7SB-2 / REQ-S31: a listener for errors the caller registered by ${how}, ${when} the transports, handles a failed listen, and the process goes on`, async () => {
                const thrown = uncaught();
                const { port } = await callersServer();
                const http = createServer();
                const handled: string[] = [];
                const listener = (e: NodeJS.ErrnoException) => void handled.push(e.code ?? e.message);
                if (when === 'before') http[how]('error', listener);
                const one = await serveWebSocket(hub(), { server: http, path: '/one' });
                const two = await serveWebSocket(hub(), { server: http, path: '/two' });
                cleanup.push(() => one.close(), () => two.close());
                if (when === 'after') http[how]('error', listener);
                http.listen(port, '127.0.0.1');
                await until(() => handled.length > 0 || thrown.length > 0, 'the error');
                await new Promise((r) => setImmediate(r));
                expect(thrown).toEqual([]);
                expect(handled).toEqual(['EADDRINUSE']);
            });
        }
    }

    it('R7SB-6 / REQ-S31: attached to a server that starts listening after serveWebSocket, the handle reports the port it listens on', async () => {
        const http = createServer();
        const h = await serveWebSocket(hub(), { server: http });
        cleanup.push(() => h.close());
        expect(h.port).toBe(0);
        await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
        cleanup.push(() => new Promise<void>((r) => http.close(() => r())));
        expect(h.port).toBe((http.address() as { port: number }).port);
        expect(await tryPath(h.port, '/')).toBe('welcome');
    });
});

describe('R7SB-4 / REQ-S69: a text message is made into a string only when the hub could take it', () => {
    /** a transport whose hub takes frames of `chars` characters; the socket on the server's side of a client that said hello */
    async function connected(chars: number, opts: Parameters<typeof serveWebSocket>[1] = {}) {
        const reports: { unit: unknown; message: string; error: unknown }[] = [];
        const h = await serveWebSocket(hub({ maxFrameChars: chars }), { port: 0, maxPayload: 1000, onError: (unit, message, error) => void reports.push({ unit, message, error }), ...opts });
        cleanup.push(() => h.close());
        const wss = made.wss.at(-1)!;
        const client = new WebSocket(`ws://127.0.0.1:${h.port}`);
        cleanup.push(() => client.terminate());
        const frames: string[] = [];
        let code = 0;
        client.on('message', (d) => frames.push(d.toString()));
        client.on('close', (c) => {
            code = c;
        });
        await new Promise((r) => client.once('open', r));
        await until(() => wss.clients.size === 1, 'the connection on the server\'s side');
        const [socket] = [...wss.clients];
        return { h, client, socket: socket!, frames, closedWith: () => code, reports };
    }

    it('R7SB-4 / REQ-S69: a message of more bytes than three times maxFrameChars closes the connection with 1009, unread: nothing reaches the hub, no string is made of it', async () => {
        const c = await connected(10);
        c.client.send('x'.repeat(31));
        await until(() => c.closedWith() !== 0, 'the close');
        expect(c.closedWith()).toBe(1009);
        expect(c.frames).toEqual([]);
        // the same, with a message that would say when it is made into a string
        const d = await connected(10);
        let made = 0;
        d.socket.emit('message', { length: 31, toString: () => String(made++) }, false);
        await until(() => d.closedWith() !== 0, 'the close');
        expect([d.closedWith(), made]).toEqual([1009, 0]);
    });

    it('R7SB-4 / REQ-S69: exactly three times maxFrameChars bytes is handed to the hub, which refuses a frame of more than maxFrameChars characters itself', async () => {
        const c = await connected(10);
        c.client.send('x'.repeat(30));
        await until(() => c.frames.length > 0 || c.closedWith() !== 0, 'an answer');
        expect(JSON.parse(c.frames[0]!)).toMatchObject({ type: 'error', code: 'PROTOCOL', msg: 'frame too large' });
    });

    it('R7SB-4 / REQ-S69: a message the engine cannot make into a string (longer than V8\'s longest string) closes that connection with 1009 and goes to onError; nothing is thrown out of the handler, and the other connections go on', async () => {
        // a hub that takes a hello, so that the other connection can say one
        const c = await connected(200);
        const other = new WebSocket(`ws://127.0.0.1:${c.h.port}`);
        cleanup.push(() => other.terminate());
        const answers: string[] = [];
        other.on('message', (d) => answers.push((JSON.parse(d.toString()) as { type: string }).type));
        await new Promise((r) => other.once('open', r));
        const tooLong = Object.assign(new Error('Cannot create a string longer than 0x1fffffe8 characters'), { code: 'ERR_STRING_TOO_LONG' });
        expect(() => c.socket.emit('message', { length: 30, toString: () => { throw tooLong; } }, false)).not.toThrow();
        await until(() => c.closedWith() !== 0, 'the close');
        expect(c.closedWith()).toBe(1009);
        expect(c.reports).toEqual([{ unit: undefined, message: 'a text message could not be made into a string: Cannot create a string longer than 0x1fffffe8 characters', error: tooLong }]);
        other.send(hello('other'));
        await until(() => answers.length > 0, 'the welcome');
        expect(answers).toEqual(['welcome']);
    });

    it('R7SB-4 / REQ-S69 / REQ-S30: without onError, or with one that throws or returns a promise that rejects, the connection is closed all the same and nothing reaches the process', async () => {
        const unhandled: unknown[] = [];
        const onRejection = (e: unknown) => void unhandled.push(e);
        process.on('unhandledRejection', onRejection);
        cleanup.push(() => void process.off('unhandledRejection', onRejection));
        const fails = { length: 30, toString: () => { throw new RangeError('too long'); } };
        for (const onError of [undefined, () => { throw new Error('the logger is down'); }, () => Promise.reject(new Error('the logger is down'))]) {
            const c = await connected(10, { onError: onError as never });
            expect(() => c.socket.emit('message', fails, false)).not.toThrow();
            await until(() => c.closedWith() !== 0, 'the close');
            expect(c.closedWith()).toBe(1009);
        }
        await new Promise((r) => setImmediate(r));
        expect(unhandled).toEqual([]);
    });

    it('R7SB-4 / REQ-S55: onError, when given, must be a function', () => {
        for (const bad of [1, 'log', null, {}]) expect(() => serveWebSocket(hub(), { onError: bad } as never), String(bad)).toThrow(/^serveWebSocket: onError must be a function, got /);
        expect(() => serveWebSocket(hub(), { onError: 1 } as never)).toThrow(TypeError);
    });
});

describe('R7SB-8 (V5) / REQ-S55: the bounds of the transport\'s options', () => {
    it('R7SB-8 (V5) / REQ-S55: maxBufferedBytes is at most 2^53 - 1: 2^53 is refused when serveWebSocket is called', async () => {
        expect(() => serveWebSocket(hub(), { maxBufferedBytes: 2 ** 53 })).toThrow(/^serveWebSocket: maxBufferedBytes must be a whole number from 0 to 2\^53 - 1, got 9007199254740992$/);
        const h = await serveWebSocket(hub(), { port: 0, maxBufferedBytes: Number.MAX_SAFE_INTEGER });
        await h.close();
    });
});
