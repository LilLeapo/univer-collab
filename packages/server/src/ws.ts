/**
 * WebSocket transport for a hub (spec 06 §7). One text frame per message.
 * Node only; uses the `ws` package.
 */
import type { Server as HttpServer } from 'node:http';
import type { Http2SecureServer } from 'node:http2';
import type { Duplex } from 'node:stream';
import type { RawData } from 'ws';
import type { Hub } from './hub';
import { createServer, IncomingMessage, ServerResponse, STATUS_CODES } from 'node:http';
import { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { LIMITS, reasonOf, shownValue } from '@univer-collab/protocol';
import { WebSocketServer } from 'ws';
import { handleRejection, observe } from './room';

/**
 * Numeric options, `host`, `path`, `server`, `verify` and `onError` are checked when `serveWebSocket` is called
 * (REQ-S55): a value outside its range throws a RangeError (an `onError` or `verify` that is not a function, a
 * `server` that is not a server, options that are no object: a TypeError) before anything is created, and so does a
 * `path` another transport serves on the same server (REQ-S68), and a transport without a path on a server that has
 * `'upgrade'` listeners of the caller's (REQ-S88). `undefined` is the default.
 */
export interface WsOptions {
    /**
     * Attach to an existing HTTP server ... The transport puts no listener for its errors on it: they are the
     * caller's, reach the caller's own `'error'` listeners however they were added, and end the process only when
     * the caller has none, as without this transport (R5SB-5, R6SB-3, R7SB-2). So are its connections: `close()`
     * ends the WebSocket connections of this transport, not the server nor its other connections. Several
     * transports may share a server, each with a path of its own, and the caller may serve other upgrades on it
     * (REQ-S68): an upgrade a transport claims is the transport's alone, the caller's `'upgrade'` listeners are not
     * called for it (REQ-S87). For that the first transport on a server puts a function of its own in the server's
     * `emit` (an own property), and the last one closed puts back what was there (REQ-S89). It has the functions of an
     * HTTP server the transport calls (`on`, `off`, `prependListener`, `listenerCount`, `emit`, `address`); else a
     * TypeError (R12SB-4). An upgrade the transport leaves alone (REQ-S112) while no `'upgrade'` listener of the
     * caller's is there is ended once nobody has taken it up for `idleTimeoutMs` (REQ-S136). R13SB-1 (REQ-S150): an
     * HTTP/2 server that allows HTTP/1.1 (`http2.createSecureServer({ allowHTTP1: true })`) serves the upgrades of its
     * HTTP/1.1 connections; its HTTP/2 streams with `Expect` are answered as without the transport. R14SB-1
     * (REQ-S159): the transport builds no compatibility layer of Node's there (its 'request' listener goes on only beside
     * one of the caller's), so streams the caller answers itself on 'stream' are the caller's alone.
     */
    server?: HttpServer | Http2SecureServer;
    /**
     * ... or listen on a port of its own (0, the default: a free port the system chooses). 0 to 65535. An error of
     * that server after it listens ends the process, as an `'error'` nobody listens for does (QA1); to handle such
     * errors, pass a `server` with a listener of your own.
     */
    port?: number;
    /** Where the port of its own listens: a name or an address, not empty. Default `'127.0.0.1'` (R6SB-2). */
    host?: string;
    /**
     * Serve the upgrades whose path (the URL up to `?`) is exactly this one: a string that begins with `/` and has
     * no `?` (REQ-S55). Without it (or with `''`), every upgrade no other transport on the server claims (REQ-S68);
     * on a server with `'upgrade'` listeners of the caller's, that is refused (REQ-S88).
     */
    path?: string;
    /**
     * Largest frame accepted, in bytes (1 to 2^31 - 1); larger ones close the connection with code 1009. Default:
     * three times the hub's `maxFrameChars`, so that every frame the hub takes gets through. A larger value admits
     * nothing more: a text message of more than three times `maxFrameChars` bytes closes the connection with 1009
     * all the same (REQ-S69); it only lets ws receive and hold that much before it does.
     */
    maxPayload?: number;
    /**
     * Connections that have not answered a ping for this long are closed (1 to 2^31 - 1 ms; default 45 000). Also the
     * life of an upgrade the transport leaves alone, with nobody else to take it, that nobody takes up (REQ-S136).
     */
    idleTimeoutMs?: number;
    /**
     * A connection that has more than this many bytes waiting to be sent when another frame is due does not read
     * what it is sent: it is dropped instead of being buffered for without end. Default 64 MiB; 0 or more.
     */
    maxBufferedBytes?: number;
    /**
     * Refuse a connection before the protocol starts (origin checks and the like). It answers at once: only the
     * answer `true` lets a connection in, anything else (a promise included) refuses it with status 401, and a
     * `verify` that throws refuses it with 500. A function, if given: anything else is a TypeError (R12SB-4).
     */
    verify?: (req: IncomingMessage) => boolean;
    /**
     * Told of what the transport cannot hand to the hub and does not throw (REQ-S69): a text message the engine
     * cannot make into a string; and of how it shares its server with the caller: once, when a transport without a
     * path takes an upgrade while the caller's `'upgrade'` listeners are there (REQ-S88), and when the server's
     * `emit` no longer passed the upgrades through the dispatcher (REQ-S89). `unit` is `undefined`: the transport
     * does not know the document. An observer (REQ-S30): what it throws, and the rejection of a promise it returns,
     * are ignored. A function, if given.
     */
    onError?: (unit: string | undefined, message: string, error: unknown) => void;
}

export interface WsHandle {
    /** The port the server listens on now (R7SB-6): 0 while it does not listen on one, before or after. */
    readonly port: number;
    /** connections currently open */
    readonly connections: number;
    /**
     * Stop: the idle check, every WebSocket connection, and a server of its own with every connection it still has
     * (one that sent half a request included, R6SB-1). Resolves in bounded time, whatever the peers do.
     */
    close(): Promise<void>;
}

/** The largest `maxPayload` ws enforces: it truncates the option to 32 bits and takes 0 (or less) for "no limit". */
const MAX_PAYLOAD = 2 ** 31 - 1;
/** The longest period of a Node timer: a longer one, like 0 or NaN, is taken as 1 ms. */
const MAX_PERIOD = 2 ** 31 - 1;

/**
 * A numeric option (REQ-S55): `undefined` is the default; anything else must pass `ok`, or a RangeError names it. The tidy
 * fix (as R20P-A2 in the hub, 05 REQ-P50): the value is named by `shownValue`, which calls nothing of it (`String` ran a
 * hostile value's `toString` or `Symbol.toPrimitive`, and threw that error, or a TypeError, instead of the RangeError)
 */
function numberOption(name: string, value: unknown, fallback: number, ok: (n: number) => boolean, what: string): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !ok(value)) throw new RangeError(`serveWebSocket: ${name} must be ${what}, got ${shownValue(value)}`);
    return value;
}

const between = (lo: number, hi: number) => (n: number) => Number.isInteger(n) && n >= lo && n <= hi;

type Upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
type Emit = HttpServer['emit'];

/** A transport on a server (REQ-S68). */
interface Route {
    readonly upgrade: Upgrade;
    /** tell the transport's `onError` (an observer, REQ-S30) */
    readonly report: (message: string) => void;
    /** R12SB-1 (REQ-S136): the transport's `idleTimeoutMs`, the life of an upgrade it leaves alone that nobody takes up */
    readonly period: number;
    /** a transport without a path has said that the caller's listeners see none of the upgrades it takes (REQ-S88) */
    told: boolean;
}

/**
 * The transports on one HTTP server (REQ-S68). ws, given the server, puts a listener of its own on it for every
 * transport, which answers 400 to each upgrade that is not for its path: with two transports on one server, each
 * broke the connections of the other, and the caller's own WebSocket endpoints with them (R7SB-1); and it puts a
 * listener for the server's errors on it, which made them the transport's (R5SB-5, R7SB-2). So ws is not given
 * the server (`noServer`). One dispatcher per server, put on by the first transport on it and taken off by the
 * last, hands each upgrade to the transport whose path is exactly the path of the request, else to the one without
 * a path.
 *
 * R8SB-1 (REQ-S87): a listener cannot keep the listeners after it from being called (`emit` calls every listener
 * there was when the event came), and the caller's own endpoint, written as ws's README writes one, destroys every
 * upgrade it does not know: the connections the transport had just taken. Node hands an upgrade to the server's
 * `emit`; so the dispatcher sits in the server's `emit` (an own property), and an upgrade a transport claims never
 * reaches a listener. What no transport claims goes on to the `emit` that was there, and so to every listener as
 * before. Node only hands upgrades over when the server has an `'upgrade'` listener: the dispatcher puts one on
 * first (`listener`), which does nothing for what passed through it. One that did not pass through it shows that
 * somebody put another `emit` in its place (REQ-S89): the dispatcher is put on again.
 */
interface Dispatch {
    /** the transports on the server, by path; `undefined` is the one without a path */
    readonly routes: Map<string | undefined, Route>;
    readonly listener: Upgrade;
    /**
     * R11SA-1, R11SB-1, R11SB-2 (REQ-S117): the dispatcher's listeners for the server's `'connection'` and
     * `'secureConnection'` (`atRest`), and `'request'` (the end of each answer): what a socket is like at rest
     */
    readonly connection: (socket: unknown) => void;
    readonly request: (req: unknown, res: unknown) => void;
    /**
     * R14SB-1 (REQ-S159): the dispatcher's listener for `'newListener'`, on a server with no `'request'` listener of the
     * caller's: the dispatcher's `'request'` listener goes on with the caller's first one. Put on before, it built an
     * HTTP/2 server's compatibility layer (`http2.createSecureServer({ allowHTTP1: true })` builds it for the first
     * `'request'` listener), which answers the streams the caller handles itself (`'stream'`) before the caller does.
     */
    readonly arrival: (event: unknown, listener: unknown) => void;
    /**
     * R14SB-5, QB6 of round 14 (REQ-S118): the life (`idleTimeoutMs`) of the last transport closed: an upgrade that comes
     * through the dispatcher's `emit` once it is closed, with no listener left to take it, gets it
     */
    left?: number;
    /**
     * R12SB-1 (REQ-S136): the dispatcher's listener for `'checkExpectation'`, which Node emits instead of answering 417
     * itself (an `Expect` other than `100-continue`: no `'request'` is emitted for it) once the server has a listener
     * for it: put first, it notes the socket and the end of the answer, and, when no listener of the caller's is there
     * to answer, answers as Node answers without listeners. Unnoted, the 417 made the socket's next upgrade one taken
     * by somebody else, left alone with its descriptor for ever
     */
    readonly expectation: (req: unknown, res: unknown) => void;
    /** the same for `'checkContinue'` (`Expect: 100-continue`), which Node answers without listeners with `100 Continue` and `'request'` */
    readonly proceed: (req: unknown, res: unknown) => void;
    /**
     * R18SB-2 (REQ-S183): the server's `shouldUpgradeCallback` (Node 24: whether a request with an `Upgrade` header is taken
     * for an upgrade at all; Node's own says yes whenever the server has an `'upgrade'` listener, the dispatcher's
     * included), what was there before (`before`) and the dispatcher's (`mine`), which answers as Node would without the
     * transports but for the WebSocket upgrades they serve. None on a server of the transport's own (it answers as ws's
     * own server does), nor where the server has no such function of its own (a Node without one: LIM-172).
     */
    decide?: { readonly before: (this: unknown, req: IncomingMessage) => unknown; readonly mine: (this: unknown, req: IncomingMessage) => boolean };
    /** the dispatcher's `emit`, what it calls for everything it does not take, and the server's own `emit` before it, if it had one */
    emit: Emit;
    below: Emit;
    own: boolean;
    /**
     * R9SB-1 (REQ-S98): the upgrades this dispatcher left to the caller's listeners and is passing on to them right
     * now, each with the function of the dispatcher that did. A mark lives as long as that one emit: below it, a
     * second function of the same dispatcher (put on again, REQ-S89) and the dispatcher's listener let the upgrade
     * pass; the same request emitted again by a listener, now or later, comes to the top function again and is
     * dispatched again (rewritten, or handed on from another server).
     */
    readonly passing: WeakMap<object, Emit>;
}
const dispatchers = new WeakMap<HttpServer, Dispatch>();
/**
 * R9SB-3 (REQ-S100): every function a dispatcher put in a server's `emit`, with what was there before it. One of a
 * dispatcher whose last transport is closed, and that somebody else put back as the server's `emit` (a monitor that
 * wrapped the server's `emit` while a transport was open, and put back what it saw), is passed over by the next
 * dispatcher: otherwise one more of them would lie under every event of the server at every round.
 */
const layers = new WeakMap<Emit, { d: Dispatch; below: Emit; own: boolean }>();

/**
 * The path of a request, as ws compares it with its `path` option: the URL up to `?`. QB4 of round 10: a `url` that
 * is not a string (an upgrade emitted by hand) is no path, not an exception out of the server's `emit`.
 */
function pathOf(url: unknown): string {
    const u = typeof url === 'string' ? url : '';
    const q = u.indexOf('?');
    return q === -1 ? u : u.slice(0, q);
}

/**
 * R11SA-1, R11SB-1, R11SB-2 (REQ-S117): a socket at rest, before the request that is upgraded now came: the bytes
 * written to it until then (the answers to the requests before it on a connection kept alive) and its `'error'`
 * listeners then (the TLS socket's own, a monitor's). What was written or put on it since is this upgrade's.
 */
interface Rest {
    readonly bytes: number;
    readonly errors: readonly unknown[];
    /**
     * R19SB-3 (the tidy fix, REQ-S117): its bytes not written out yet (`writableLength`, 0 when no number): on TLS the
     * answer to the request before it is still in the buffer when Node hands over an upgrade sent along with that request
     */
    readonly waiting: number;
}
/**
 * By socket: what it was like the last time the HTTP server was done with it, as a dispatcher's listeners saw it (a
 * new connection once the listeners of its event ran; the end of each answer, `'prefinish'`). A socket is of one server.
 */
const rests = new WeakMap<object, Rest>();
/**
 * R12SB-1 (REQ-S136): by answer, how many listeners of the caller's its `'checkExpectation'` or `'checkContinue'` event
 * had when it was emitted through the dispatcher's `emit`: a `once` listener put before the dispatcher's is taken off
 * by Node before the dispatcher's runs, and may answer later.
 */
const asked = new WeakMap<object, number>();
/** A socket no dispatcher saw at rest: as Node hands over a new connection, nothing written, no `'error'` listener. */
const NEW: Rest = { bytes: 0, errors: [], waiting: 0 };

/** Note what `socket` is like now, at rest (REQ-S117); what is not a socket is not noted. */
function atRest(socket: unknown): Rest | undefined {
    if (typeof socket !== 'object' || socket === null) return undefined;
    const s = socket as Partial<Duplex & { bytesWritten: number }>;
    const rest: Rest = { bytes: typeof s.bytesWritten === 'number' ? s.bytesWritten : 0, errors: typeof s.listeners === 'function' ? s.listeners('error') : [], waiting: typeof s.writableLength === 'number' ? s.writableLength : 0 };
    rests.set(socket, rest);
    return rest;
}

/**
 * REQ-S112 point 6, REQ-S117: a dispatcher's listeners note what they see and must never throw out of the caller's
 * server, whatever it emits by hand (an event whose arguments are no socket, no request, an object whose getters throw).
 */
function quietly(f: () => void): void {
    try {
        f();
    } catch {
        // nothing is noted: an upgrade on that socket is judged as one on a new connection (NEW)
    }
}

/**
 * R16SB-3 (REQ-S175): the `'error'` listener of a socket the transport holds (`hold`): Node takes its own off the socket
 * of an upgrade before it emits the event, and an `'error'` nobody listens for (a peer that resets the connection:
 * ECONNRESET) would end the process. Node has destroyed the socket by the time it emits one: nothing is left to do.
 */
function HELD(): void {
    // the socket is destroyed already, and whoever takes it up later has the error of it in its own listeners
}

/**
 * R16SB-3 (REQ-S175): the transport holds `socket` from here on (it gives it a life, `expire`; the dispatcher decides on it
 * at the next turn): it gets `HELD` once, as far as it is a socket. `taken` does not count it as somebody else's.
 */
function hold(socket: unknown): void {
    quietly(() => {
        const s = socket as Partial<Duplex>;
        if (typeof s !== 'object' || s === null || typeof s.on !== 'function' || typeof s.listeners !== 'function') return;
        if (!s.listeners('error').includes(HELD)) s.on('error', HELD);
    });
}

/** R16SB-3 (REQ-S175): the transport holds `socket` no more (it hands it on, or somebody took it up): `HELD` comes off. */
function release(socket: unknown): void {
    quietly(() => {
        const s = socket as Partial<Duplex>;
        if (typeof s === 'object' && s !== null && typeof s.off === 'function') s.off('error', HELD);
    });
}

/**
 * R15SB-4 (REQ-S160): what `f` threw, if it threw. A step of the dispatcher's bookkeeping on the server (a listener put
 * on or taken off) calls the caller's `'newListener'` or `'removeListener'` listeners, which may throw: the steps after
 * it are taken all the same, and what was thrown is handed on by the one who asked (`steps`, `close()`) or reported
 * (`arrival`).
 */
function failureOf(f: () => void): { e: unknown } | undefined {
    try {
        f();
        return undefined;
    } catch (e) {
        return { e };
    }
}

/** R15SB-4 (REQ-S160): every step is taken, whatever one throws; the first thing thrown is thrown after the last step. */
function steps(...all: (() => void)[]): void {
    let first: { e: unknown } | undefined;
    for (const step of all) {
        const failed = failureOf(step);
        first ??= failed;
    }
    if (first) throw first.e;
}

/**
 * R11SA-1, R12SB-5 (REQ-S117): a request on `socket` has come, answered by `res`: the socket is noted at rest now (the
 * answers before it on a connection kept alive), and again once the whole of this answer has been handed to the socket
 * (`'prefinish'`: at once, inside `res.end()`, when the answer is written in the request's event, whichever listener
 * of that event writes it; R12SB-5: `'finish'` came too late for an upgrade sent along with the request, and a caller's
 * listener added after the transport's answered it in between). A `res` that is no response is not followed.
 */
function noteRequest(socket: unknown, res: unknown): void {
    atRest(socket);
    if (typeof res === 'object' && res !== null && typeof (res as ServerResponse).once === 'function') (res as ServerResponse).once('prefinish', () => quietly(() => atRest(socket)));
}

/**
 * R12SB-1 (REQ-S136): what the transport does with an upgrade it leaves alone (REQ-S112 point 1) while nobody else is
 * there to take it (no listener of the caller's): somebody above the dispatcher may have taken it, or an answer the
 * dispatcher did not see was written on its connection, and nobody reads it, so a peer that leaves is never noticed.
 * It is given a life: once, for a whole `period`, nobody has read it (made it flow, listened for `'readable'`),
 * managed its reading (`pause`, `resume`) or written to it, and its backlog (`writableLength`) has not changed, it is
 * destroyed and the transports `tell` are told. One somebody takes up is not looked at again, nor is something that
 * is no socket. QA5 of round 13 (LIM-52 (5)): Node hands what is buffered to the system as one write and counts it
 * out only when the whole of it is written, so a large write that the peer is still reading shows no change: such a
 * socket ends about a period after its last write, read or not. Whoever writes to it takes it up first.
 */
function expire(socket: Duplex, period: number, path: string, tell: (message: string) => void): void {
    // R16SB-3 (REQ-S175): for as long as it has that life, a reset of the peer is heard
    hold(socket);
    let last = -1;
    let pending = -1;
    const look = (): void =>
        quietly(() => {
            const s = socket as Partial<Duplex & { bytesWritten: number }>;
            if (typeof s !== 'object' || s === null || typeof s.destroy !== 'function' || typeof s.listenerCount !== 'function' || s.destroyed === true) return;
            // taken up: somebody reads it (a 'data' listener added since, which made it flow; a 'readable' one), or
            // decides when it is read (pause, resume). Node takes its own reading off at the upgrade (`readableFlowing`
            // null): a 'data' listener from before it is fed nothing more, and is no taking up
            if (s.listenerCount('readable') > 0 || (s.readableFlowing ?? null) !== null) {
                // R16SB-3 (REQ-S175): whoever took it up has it, as without the transports
                release(socket);
                return;
            }
            const bytes = typeof s.bytesWritten === 'number' ? s.bytesWritten : 0;
            const waiting = typeof s.writableLength === 'number' ? s.writableLength : 0;
            if (last < 0 || bytes !== last || waiting !== pending) {
                // the first look, or somebody wrote to it during the period, or its backlog changed (a write the system
                // took whole: Node shows no progress inside one, QA5): one more period
                last = bytes;
                pending = waiting;
                setTimeout(look, period).unref?.();
                return;
            }
            s.destroy();
            tell(ENDED(path, period));
        });
    look();
}

/**
 * R10SB-2, R11SA-1, R11SB-1, R11SB-2 (REQ-S112 point 1, REQ-S117): whether somebody else has begun to answer this socket since the
 * request that is upgraded now came (`rest`: the socket then). It was ended or destroyed, or has bytes waiting to
 * be sent; it was written to since (`bytesWritten` counts the whole connection: on one kept alive, the answers
 * to the requests before this one are in it, and are not this upgrade's); or, where the caller's listeners have had
 * the upgrade already (`seen`: the dispatcher's listener, in the state of REQ-S89 point 2), it got an `'error'`
 * listener since, as ws's `handleUpgrade` and the asynchronous pattern of ws's README put one on first (the TLS
 * socket's own, and a monitor's put on at the connection, were there at rest). Such a socket is left alone:
 * answering it, or handing it to ws a second time (which throws), would break the caller's connection or end the
 * process. Something that is no socket (not an object; R11SB-4: no `on`, `once`, `end`, `destroy`) cannot be
 * answered either.
 */
function taken(socket: Duplex, seen: boolean, rest: Rest): boolean {
    if (typeof socket !== 'object' || socket === null) return true;
    const s = socket as Partial<Duplex & { bytesWritten: number }>;
    if (typeof s.on !== 'function' || typeof s.once !== 'function' || typeof s.end !== 'function' || typeof s.destroy !== 'function') return true;
    // R19SB-3 (the tidy fix): more bytes waiting than at rest; those of the answers before this request are not this upgrade's
    // (on TLS the answer just written is still in the buffer: a healthy upgrade sent along with its request was left alone)
    if (s.destroyed === true || s.writableEnded === true || (s.writableLength ?? 0) > rest.waiting) return true;
    if ((typeof s.bytesWritten === 'number' ? s.bytesWritten : 0) > rest.bytes) return true;
    // R16SB-3 (REQ-S175): the transport's own (`HELD`, put on by the dispatcher's listener) is nobody else's
    return seen && typeof s.listeners === 'function' && s.listeners('error').some((f) => f !== HELD && !rest.errors.includes(f));
}

/**
 * What ws answers to an upgrade for a path it does not serve, and what it does with that socket. R14SB-2 (REQ-S112
 * point 6): what the socket's `destroy` throws after the answer (a socket emitted by hand) is not thrown out of the
 * socket's events either, where nothing would catch it.
 */
function refuse(socket: Duplex, code: number): void {
    const text = STATUS_CODES[code]!;
    socket.on('error', () => quietly(() => socket.destroy()));
    socket.once('finish', () => quietly(() => socket.destroy()));
    socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
}

/**
 * R18SB-2 (REQ-S183): a request that asks for WebSocket: its `Upgrade` header names `websocket` among the protocols it
 * lists (in any case), as a WebSocket client sends it. Anything else (`h2c`, `TLS/1.0`) no transport serves.
 */
function asksForWebSocket(req: IncomingMessage): boolean {
    const upgrade = req.headers.upgrade;
    return typeof upgrade === 'string' && upgrade.split(',').some((p) => p.trim().toLowerCase() === 'websocket');
}

/**
 * R18SB-2 (REQ-S183): the dispatcher's `shouldUpgradeCallback`. A WebSocket upgrade a transport serves (its path, or a
 * transport without one) is an upgrade, and the transport's (REQ-S87). Anything else is decided as without the
 * transports: with `'upgrade'` listeners of the caller's, by what was there (the caller's option, or Node's own, which
 * says yes); without them, by what Node's own would say then, no (an ordinary request, its `'request'` listeners'), but
 * a WebSocket upgrade for a path no transport serves is one (the dispatcher answers it 400, REQ-S68). What cannot be looked
 * at or counted (a request or a server whose getters throw) is left to what was there.
 */
function decider(server: HttpServer, d: Dispatch, before: (this: unknown, req: IncomingMessage) => unknown): (this: unknown, req: IncomingMessage) => boolean {
    return function (this: unknown, req: IncomingMessage): boolean {
        let mine: boolean | undefined;
        quietly(() => {
            if (d.routes.size === 0) return;
            const ws = asksForWebSocket(req);
            if (ws && (d.routes.has(pathOf(req.url)) || d.routes.has(undefined))) mine = true;
            else if (callers(server, d) === 0) mine = ws;
        });
        return mine ?? Boolean(Reflect.apply(before, this, [req]));
    };
}

/** How many `'upgrade'` listeners of the caller's the server has: every one but the dispatcher's. */
function callers(server: HttpServer, d: Dispatch | undefined): number {
    return server.listenerCount('upgrade') - (d ? server.listenerCount('upgrade', d.listener) : 0);
}

const PATHLESS_REFUSED = 'serveWebSocket: a transport without a path takes every upgrade, and this server has \'upgrade\' listeners of its own, which would see none of them (REQ-S88, LIM-52): give it a path';
const PATHLESS_TOLD = 'the transport without a path took an upgrade while its server has \'upgrade\' listeners of the caller\'s, which see none of the upgrades it takes (REQ-S88, LIM-52): give it a path';
const BYPASSED = 'the \'upgrade\' events of this server no longer passed through the transports\' dispatcher (somebody put back an emit taken before it?): it is put on again (REQ-S89)';
const NOT_AGAIN = 'the \'upgrade\' events of this server no longer passed through the transports\' dispatcher, and it could not be put on again (REQ-S89, REQ-S99): ';
const UNREADABLE = (path: string, e: unknown) => `an upgrade for ${JSON.stringify(path)} could not be looked at or answered (a request or a socket emitted by hand?), and is left alone: ${reasonOf(e)} (REQ-S112)`;
const TAKEN = (path: string) => `an upgrade for ${JSON.stringify(path)} was taken by somebody else (its socket written to, ended, destroyed, given an 'error' listener or to a WebSocket server by a listener of the caller's since its request came; or it is no socket) before the transports' dispatcher came to it: it is left alone (REQ-S112, LIM-52)`;
const ENDED = (path: string, period: number) => `an upgrade for ${JSON.stringify(path)} that was left alone was taken up by nobody (not read, nor written to) for ${period} ms: its connection is ended (REQ-S136, LIM-52)`;
const NO_REQUEST = (e: unknown) => `the dispatcher's 'request' listener could not be put on beside the caller's ('newListener' listeners threw: ${reasonOf(e)}): it is tried again when the caller puts on another; until then an upgrade that follows an answer on a connection kept alive is taken for one somebody else took (REQ-S159, REQ-S160, LIM-52)`;

/**
 * Refuse a second transport for a path on one server, and one without a path on a server with `'upgrade'` listeners
 * of the caller's (REQ-S88): it would take every upgrade from them. Before anything is made (REQ-S68, REQ-S55).
 */
function checkRoute(server: HttpServer, path: string | undefined): void {
    const d = dispatchers.get(server);
    if (d?.routes.has(path)) throw new RangeError(path === undefined ? 'serveWebSocket: a transport without a path is attached to this server already' : `serveWebSocket: path ${JSON.stringify(path)} is served by another transport on this server`);
    if (path === undefined && callers(server, d) > 0) throw new RangeError(PATHLESS_REFUSED);
}

/**
 * An upgrade, at the dispatcher (REQ-S87): one a transport claims is handed to it and to nothing else; with nobody
 * else to take it, one no transport claims is answered 400, as ws answers a path it does not serve (Node would
 * destroy the socket). True: it was dealt with here. False: it is left to the caller's listeners (`others`: how many
 * there are). R10SB-2 (REQ-S112): a socket somebody else took since its request came (`taken`, against `rest`;
 * `seen`: the caller's listeners have had it) is neither handed to a transport nor answered; the transport that would
 * have taken it (or every one, when none would) is told. R11SB-4: whatever is thrown on the way (a request or a
 * socket emitted by hand, whose getters or methods throw) is taken for that too, never thrown out of the server's
 * `emit`.
 */
function dispatch(d: Dispatch, req: IncomingMessage, socket: Duplex, head: Buffer, seen: boolean, others: number, rest: Rest): boolean {
    let path = '';
    let route: Route | undefined;
    let why: string;
    try {
        path = pathOf(req.url);
        const exact = d.routes.get(path);
        route = exact ?? d.routes.get(undefined);
        if (!route && others > 0) return false;
        if (!taken(socket, seen, rest)) {
            // R16SB-3 (REQ-S175): handed on (an answer puts its own 'error' listener on, as ws's handleUpgrade does first)
            release(socket);
            if (!route) {
                refuse(socket, 400);
                return true;
            }
            // R8SB-2 (REQ-S88): the caller's listeners came after the transport without a path; they see nothing
            if (!exact && others > 0 && !route.told) {
                route.told = true;
                route.report(PATHLESS_TOLD);
            }
            route.upgrade(req, socket, head);
            return true;
        }
        why = TAKEN(path);
    } catch (e) {
        // no upgrade that can be answered: left alone, as a socket taken is
        why = UNREADABLE(path, e);
    }
    const told = route ? [route] : [...d.routes.values()];
    for (const r of told) r.report(why);
    // what the caller's listeners would do with it is theirs, as without the transports
    if (others > 0) return false;
    // R12SB-1 (REQ-S136): with nobody else to take it, it is ended once nobody has taken it up for a whole period
    if (told.length > 0) {
        // the shortest of the transports told (a loop, not a spread: REQ-P32)
        let period = told[0]!.period;
        for (const r of told) period = Math.min(period, r.period);
        expire(socket, period, path, (m) => {
            for (const r of told) r.report(m);
        });
    }
    return true;
}

/** Put the dispatcher in the server's `emit`, above whatever is there (REQ-S87). */
function wrap(server: HttpServer, d: Dispatch): void {
    // QB2, QA4 of round 10 (REQ-S99): an emit that is an accessor (on the server or a prototype of it) keeps what is
    // set as its setter likes, and its getter may hand out a function wrapped around that: the dispatcher could not
    // tell whether it is in the emit, and one put under a getter that wraps it would be called through the very
    // function it passes events on to, for ever. Refused before anything is set.
    for (let o: object | null = server; o !== null; o = Object.getPrototypeOf(o) as object | null) {
        const p = Object.getOwnPropertyDescriptor(o, 'emit');
        if (!p) continue;
        if (!('value' in p)) throw new TypeError('serveWebSocket: the server\'s emit is an accessor (a getter and a setter): it cannot be replaced (REQ-S99)');
        break;
    }
    let own = Object.prototype.hasOwnProperty.call(server, 'emit');
    let below = server.emit;
    // R9SB-3 (REQ-S100): what a closed dispatcher (its routes are empty for good) left as the server's emit is passed
    // over, down to what was under it
    for (let left = layers.get(below); left && left.d.routes.size === 0; left = layers.get(below)) {
        below = left.below;
        own = left.own;
    }
    const emit = function (this: unknown, event: string | symbol, ...args: unknown[]): boolean {
        const req = args[0] as IncomingMessage | null | undefined;
        // the routes of a dispatcher whose last transport is gone are empty: a wrapper left under somebody else's passes everything on
        if (event === 'upgrade' && d.routes.size > 0 && typeof req === 'object' && req !== null) {
            const by = d.passing.get(req);
            // R9SB-1 (REQ-S98): not when a function of this dispatcher above this one passes it on, in this very emit
            if (by === undefined || by === emit) {
                if (dispatch(d, req, args[1] as Duplex, args[2] as Buffer, false, callers(server, d), rests.get(args[1] as object) ?? NEW)) return true;
                d.passing.set(req, emit);
                try {
                    return Reflect.apply(below, this, [event, ...args]) as boolean;
                } finally {
                    if (by === undefined) d.passing.delete(req);
                }
            }
        }
        if ((event === 'checkExpectation' || event === 'checkContinue') && d.routes.size > 0 && typeof args[1] === 'object' && args[1] !== null) {
            asked.set(args[1], server.listenerCount(event) - server.listenerCount(event, event === 'checkContinue' ? d.proceed : d.expectation));
        }
        // R15SB-2 (REQ-S112 point 3): whether a listener of the caller's will hear it is counted before it is handed down
        // (one put on with `once` is gone after), not read from what the emit below returns alone: a wrapper of the
        // caller's under this one may return nothing. What cannot be counted is taken for heard.
        let none = false;
        if (event === 'upgrade' && d.routes.size === 0 && d.left !== undefined) quietly(() => void (none = server.listenerCount('upgrade') === 0));
        const heard = Reflect.apply(below, this, [event, ...args]) as boolean;
        // QB6 of round 14 (REQ-S118, REQ-S112 point 3): the last transport was closed after Node took this request for an
        // upgrade (the dispatcher's 'upgrade' listener was there then) and before it came here (a wrapper of the
        // caller's above this function closed it first): no listener heard it, and Node neither answers nor ends such
        // a socket. It gets the life of the last transport (REQ-S136; then the only one there, QB1 of round 15), and
        // nobody is told (a closed transport tells nothing). One the emit below says it took (true) is not given one.
        if (none && heard !== true) {
            const left = d.left!;
            quietly(() => expire(args[1] as Duplex, left, '', () => {}));
        }
        return heard;
    } as Emit;
    layers.set(emit, { d, below, own });
    // R19SB-1 (the tidy fix, REQ-S99, REQ-S160 point 1): the server's own emit as it was, put back should the server keep
    // something else (the emit stayed wrapped by the serveWebSocket that threw)
    const was = Object.getOwnPropertyDescriptor(server, 'emit');
    server.emit = emit;
    // QB2 of round 10 (REQ-S99): a server that takes the assignment and reads back something else (an accessor is
    // refused above; a Proxy, say) cannot have its emit replaced either
    if (server.emit !== emit) {
        quietly(() => void (was !== undefined ? Reflect.defineProperty(server, 'emit', was) : Reflect.deleteProperty(server, 'emit')));
        throw new TypeError('serveWebSocket: the server\'s emit took the dispatcher and kept something else (a Proxy?): it cannot be replaced (REQ-S99)');
    }
    d.emit = emit;
    d.below = below;
    d.own = own;
}

/** The dispatcher of a server that has none yet (REQ-S87); `given`: the caller's server, not one of the transport's own (REQ-S183). */
function attach(server: HttpServer, given: boolean): Dispatch {
    const routes = new Map<string | undefined, Route>();
    const d: Dispatch = {
        routes,
        listener: (req, socket, head) => {
            // R10SB-2 (REQ-S89, REQ-S112): a dispatcher whose last transport was closed (during this very emit, by a
            // listener of the caller's before this one) does nothing: it is not put on again, and answers nothing
            if (typeof req !== 'object' || req === null || d.passing.has(req) || routes.size === 0) return;
            // REQ-S89: this upgrade did not pass through the dispatcher. Somebody put back an `emit` taken before it
            // (or emitted the event without the server's `emit`): the dispatcher is put on again, for the next ones.
            // An `emit` that cannot be replaced any more is reported, not thrown out of the event (REQ-S112).
            if (server.emit !== d.emit) {
                let why = BYPASSED;
                try {
                    wrap(server, d);
                } catch (e) {
                    why = NOT_AGAIN + (e instanceof Error ? e.message : String(e));
                }
                for (const r of routes.values()) r.report(why);
            }
            // This one has gone to every listener there is: with others, it is theirs, as it would be without the
            // transports (handing it to a transport too could make two parties answer it). Without, it is handled
            // here, unless one of the caller's listeners took it and is gone (a once listener, R10SB-2).
            if (callers(server, d) > 0) return;
            // R11SB-1 (REQ-S118): decided once what the caller's code began in this turn is done (a once
            // listener before this one, gone now, that takes the socket at the next tick or in a promise; a function
            // that put back the emit and writes after the listeners): the socket is judged then, against what it
            // was like at rest before this request
            const rest = rests.get(socket) ?? NEW;
            // R14SB-5 (REQ-S118, REQ-S112 point 3): should the last transport be closed before then, the dispatcher answers
            // nothing, and the socket, which Node took for an upgrade and neither answers nor ends, gets the life of the
            // transports there now (REQ-S136); nobody is told (a closed transport tells nothing)
            let period = Number.POSITIVE_INFINITY;
            for (const r of routes.values()) period = Math.min(period, r.period);
            // R16SB-3 (REQ-S175): until then the transport holds it, and a reset of the peer meanwhile is heard
            hold(socket);
            setImmediate(() => {
                if (routes.size > 0) dispatch(d, req, socket, head, true, 0, rest);
                else expire(socket, period, '', () => {});
            });
        },
        connection: (socket) =>
            quietly(() => {
                if (!atRest(socket)) return;
                // and once every listener of this connection ran: what a monitor put on it after this one is the socket's at rest
                process.nextTick(() => quietly(() => atRest(socket)));
            }),
        // a connection kept alive that came before the transport: the answers before this request, and this one's
        request: (req, res) => quietly(() => noteRequest((req as IncomingMessage).socket, res)),
        // R14SB-1 (REQ-S159): the caller's first 'request' listener, on a server that had none: the dispatcher's goes on
        // first (an HTTP/2 server builds its compatibility layer for the caller's anyway). R15SB-4 (a) (REQ-S160): and only
        // then is this hook taken off. Should a 'newListener' listener of the caller's throw at the dispatcher's (Node then
        // does not put it on), the transports are told, and the hook stays, to try again at the caller's next one.
        arrival: (event, listener) =>
            quietly(() => {
                if (event !== 'request' || listener === d.request) return;
                if (server.listenerCount('request', d.request) === 0) {
                    const failed = failureOf(() => server.on('request', d.request));
                    if (failed) {
                        const why = NO_REQUEST(failed.e);
                        for (const r of routes.values()) r.report(why);
                        return;
                    }
                }
                server.off('newListener', d.arrival);
            }),
        // Node answers these itself when the server has no listener for the event: so does the dispatcher, as Node does
        // it (outside `quietly`: what a listener on the answer throws is thrown as from Node's own call), unless a
        // listener of the caller's is there, or has answered already (one added with `once` before this one). R13SB-1,
        // R18SB-4 (REQ-S136 point 1): 417 written as Node writes it: HTTP/1.1 `writeHead(417)` and `end()` (an empty chunked
        // body; `statusCode` and `end()` gave `Content-Length: 0`), the HTTP/2 layer `statusCode` and `end()` (the head ends
        // the stream)
        expectation: (req, res) => {
            quietly(() => noteRequest((req as IncomingMessage).socket, res));
            if (alone(server, 'checkExpectation', d.expectation, req, res)) {
                if (res instanceof ServerResponse) res.writeHead(417);
                else res.statusCode = 417;
                res.end();
            }
        },
        proceed: (req, res) => {
            quietly(() => noteRequest((req as IncomingMessage).socket, res));
            if (alone(server, 'checkContinue', d.proceed, req, res)) {
                res.writeContinue();
                server.emit('request', req, res);
            }
        },
        emit: server.emit,
        below: server.emit,
        own: false,
        passing: new WeakMap(),
    };
    // R9SB-2 (REQ-S99): a server whose emit cannot be replaced throws here, and nothing of the dispatcher is left
    wrap(server, d);
    // R11SA-1 (REQ-S117): the listeners that see the sockets at rest, from now until the last transport is closed;
    // R12SB-1 (REQ-S136): those for 'checkExpectation' and 'checkContinue' first, so that they count the caller's before
    // those run. R14SB-1 (REQ-S159): the one for 'request' only beside one of the caller's: on a server with none, it
    // waits for the caller's first (`arrival`). Requests nobody listens for are answered by nobody, and noted by nobody.
    // R15SB-4 (c) (REQ-S99, REQ-S160): should a 'newListener' listener of the caller's throw at one of them (Node then
    // does not put it on), what was put on is taken off again, the last first, the emit put back, and the dispatcher is
    // not kept: the serveWebSocket that throws leaves nothing
    const failed = failureOf(() => {
        // R18SB-2 (REQ-S183): Node asks the server's own function whether a request with an Upgrade header is an upgrade
        // (24.x: an own property every HTTP server has); the dispatcher's answers in its place until the last transport is
        // closed. R19SB-1 (the tidy fix, REQ-S99, REQ-S160): in this block, so that a server that refuses or throws at it (a
        // Proxy) has the emit and all else taken off again (it stayed wrapped)
        const p = given ? Object.getOwnPropertyDescriptor(server, 'shouldUpgradeCallback') : undefined;
        if (p !== undefined && 'value' in p && p.writable === true && typeof p.value === 'function') {
            const before = p.value as (this: unknown, req: IncomingMessage) => unknown;
            d.decide = { before, mine: decider(server, d, before) };
            (server as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback = d.decide.mine;
        }
        for (const [event, f] of watched(d)) {
            if (event === 'request' && server.listenerCount('request') === 0) server.on('newListener', d.arrival);
            else server.on(event, f);
        }
        server.prependListener('checkExpectation', d.expectation);
        server.prependListener('checkContinue', d.proceed);
    });
    if (failed) {
        quietly(() => takeOff(server, d));
        throw failed.e;
    }
    dispatchers.set(server, d);
    return d;
}

/**
 * R12SB-1 (REQ-S136): no listener of the caller's for `event` was there to answer this request when it was emitted (a
 * `once` one put first is gone by now, and may answer later), nor has one answered it already: the dispatcher answers
 * it as Node does without listeners. R13SB-1: a request and an answer of Node's own, of HTTP/1.1 or of the
 * compatibility layer of an HTTP/2 server (`http2.createSecureServer({ allowHTTP1: true })`), which Node answers
 * alike. A request or an answer emitted by hand is not answered; R13SB-2 (REQ-S112 point 6): nor is one that cannot be
 * looked at (a getter that throws, a Proxy), and nothing of it is thrown out of the server's `emit`.
 */
function alone(server: HttpServer, event: string, mine: (...args: never[]) => void, req: unknown, res: unknown): res is ServerResponse | Http2ServerResponse {
    try {
        if (!((req instanceof IncomingMessage && res instanceof ServerResponse) || (req instanceof Http2ServerRequest && res instanceof Http2ServerResponse))) return false;
        if (res.headersSent || res.writableEnded) return false;
        // counted as the event was emitted, where it passed through the dispatcher's emit (else now: LIM-52)
        return (asked.get(res) ?? server.listenerCount(event) - server.listenerCount(event, mine)) === 0;
    } catch {
        return false;
    }
}

/** The dispatcher's listeners of the sockets at rest, by event (REQ-S112): a TLS server's sockets are its `'secureConnection'`'s. */
function watched(d: Dispatch): [string, (...args: unknown[]) => void][] {
    return [['connection', d.connection], ['secureConnection', d.connection], ['request', d.request]];
}

/** Hand the upgrades for `path` on `server` to `upgrade`; what it returns takes them away again. `given`: the server is the caller's (REQ-S183). */
function route(server: HttpServer, path: string | undefined, upgrade: Upgrade, report: (message: string) => void, given: boolean, period: number): () => void {
    checkRoute(server, path);
    const found = dispatchers.get(server);
    const d = found ?? attach(server, given);
    // R8SB-3 (REQ-S89): the caller may have taken every 'upgrade' listener off the server since; Node would hand no upgrade over
    if (server.listenerCount('upgrade', d.listener) === 0) {
        const failed = failureOf(() => server.prependListener('upgrade', d.listener));
        if (failed) {
            // R15SB-4 (c) (REQ-S99, REQ-S160): a dispatcher attached for this call is taken off again, the last first
            if (!found) quietly(() => takeOff(server, d));
            throw failed.e;
        }
    }
    const entry: Route = { upgrade, report, period, told: false };
    d.routes.set(path, entry);
    return () => {
        // a handle closed again after another transport took its path takes nothing away (B2)
        if (d.routes.get(path) !== entry) return;
        d.routes.delete(path);
        if (d.routes.size > 0) return;
        // R14SB-5, QB6 of round 14 (REQ-S118): the life of an upgrade that comes through the closed dispatcher's emit
        d.left = period;
        // R15SB-4 (b) (REQ-S160): every step, whatever the caller's 'removeListener' listeners throw; then the first of it
        takeOff(server, d);
    };
}

/**
 * R15SB-4 (REQ-S160): take a dispatcher off its server: its listeners, the last put on first ('upgrade', 'checkContinue',
 * 'checkExpectation', 'request' or the hook that waits for it, 'secureConnection', 'connection'), then the server's own
 * `emit` back (unless somebody put another above the dispatcher's, which passes everything on now), and the dispatcher
 * forgotten. Every step is taken whatever the caller's 'removeListener' listeners throw (Node takes a listener off
 * before it calls them); the first thing thrown is thrown at the end. A listener that is not there is no step: Node
 * calls nobody for it.
 */
function takeOff(server: HttpServer, d: Dispatch): void {
    steps(
        () => server.off('upgrade', d.listener),
        () => server.off('checkContinue', d.proceed),
        () => server.off('checkExpectation', d.expectation),
        () => server.off('request', d.request),
        () => server.off('newListener', d.arrival),
        () => server.off('secureConnection', d.connection),
        () => server.off('connection', d.connection),
        () => {
            // R18SB-2 (REQ-S183): the server's own decision back, unless somebody put another in its place since (then the
            // dispatcher's, under it, asks what was there: its routes are empty)
            const s = server as unknown as { shouldUpgradeCallback: unknown };
            if (d.decide !== undefined && s.shouldUpgradeCallback === d.decide.mine) s.shouldUpgradeCallback = d.decide.before;
        },
        () => {
            if (server.emit !== d.emit) return;
            if (d.own) server.emit = d.below;
            else Reflect.deleteProperty(server, 'emit');
        },
        () => dispatchers.delete(server),
    );
}

/** A `path` option (REQ-S55, QB3): `undefined` or `''` (no path), or a path a request can have. */
function pathOption(path: unknown): string | undefined {
    if (path === undefined || path === '') return undefined;
    if (typeof path === 'string' && path.startsWith('/') && !path.includes('?')) return path;
    const shown = typeof path === 'string' ? JSON.stringify(path) : path === null || typeof path === 'number' || typeof path === 'boolean' ? String(path) : typeof path;
    throw new RangeError(`serveWebSocket: path must be a string that begins with / and has no ?, got ${shown}`);
}

/**
 * A `server` option (R12SB-4, REQ-S55): something with the functions of an HTTP server the transport calls (`on`,
 * `off`, `prependListener`, `listenerCount`, `emit`, `address`); a TypeError otherwise.
 */
function serverOption(server: unknown): void {
    const has = (o: object, name: string) => typeof (o as Record<string, unknown>)[name] === 'function';
    if (typeof server === 'object' && server !== null && ['on', 'off', 'prependListener', 'listenerCount', 'emit', 'address'].every((name) => has(server, name))) return;
    throw new TypeError(`serveWebSocket: server must be an HTTP server (with on, off, prependListener, listenerCount, emit and address), got ${server === null ? 'null' : typeof server}`);
}

/** What a server of the transport's own answers to a request that is not an upgrade: what ws's own server answers. */
function upgradeRequired(_req: IncomingMessage, res: ServerResponse): void {
    const body = STATUS_CODES[426]!;
    res.writeHead(426, { 'Content-Length': body.length, 'Content-Type': 'text/plain' });
    res.end(body);
}

export function serveWebSocket(hub: Hub, opts: WsOptions = {}): Promise<WsHandle> {
    // R12SB-4 (REQ-S55): the options, `server` and `verify` are checked too, before anything is made: unchecked, a
    // `verify` that is no function was taken for none when falsy and refused every connection with 500 when truthy
    // (thrown at each upgrade, never at the call), and a `server` that is no server threw from the middle of the
    // dispatcher, half put on
    if (typeof opts !== 'object' || opts === null) throw new TypeError(`serveWebSocket: the options must be an object, got ${opts === null ? 'null' : typeof opts}`);
    // Checked before anything is created. Unchecked, a maxPayload of 0, NaN, 2^31 or 2^32 meant no limit at
    // all for ws, and an idleTimeoutMs of 0 dropped every connection after a few milliseconds (R5SA-6).
    const port = numberOption('port', opts.port, 0, between(0, 65_535), 'a whole number from 0 to 65535');
    // UTF-8 takes up to three bytes per UTF-16 code unit: by default every frame the hub takes gets through (QB1).
    // A hub's maxFrameChars is at most 2^29, so three times it is within MAX_PAYLOAD. QB3 of round 15 (REQ-S158): read
    // once, so that what ws takes by default and what is made into a string below (`maxFrameBytes`) agree.
    const frameChars = hub.maxFrameChars ?? LIMITS.MAX_FRAME_CHARS;
    const maxPayload = numberOption('maxPayload', opts.maxPayload, 3 * frameChars, between(1, MAX_PAYLOAD), 'a whole number from 1 to 2^31 - 1');
    const period = numberOption('idleTimeoutMs', opts.idleTimeoutMs, LIMITS.PING_TIMEOUT_MS, between(1, MAX_PERIOD), 'a whole number from 1 to 2^31 - 1');
    const maxBuffered = numberOption('maxBufferedBytes', opts.maxBufferedBytes, 64 * 1024 * 1024, between(0, Number.MAX_SAFE_INTEGER), 'a whole number from 0 to 2^53 - 1');
    // An empty host is taken by Node for "every interface": an empty environment variable would open the port to
    // the network (R6SB-2). A host that is given is a name or an address.
    const host = opts.host;
    if (host !== undefined && (typeof host !== 'string' || host === '')) throw new RangeError(`serveWebSocket: host must be a name or an address, not empty, got ${shownValue(host)}`);
    const verify = opts.verify;
    if (verify !== undefined && typeof verify !== 'function') throw new TypeError(`serveWebSocket: verify must be a function, got ${verify === null ? 'null' : typeof verify}`);
    const onError = opts.onError;
    if (onError !== undefined && typeof onError !== 'function') throw new TypeError(`serveWebSocket: onError must be a function, got ${typeof onError}`);
    // REQ-S69: more bytes than this are more characters than the hub takes, whatever they are (UTF-8 takes at
    // most three bytes per UTF-16 code unit): such a message is not made into a string.
    const maxFrameBytes = 3 * frameChars;
    const path = pathOption(opts.path);
    // R13SB-1 (REQ-S150): an HTTP/2 server's compatibility layer emits what an HTTP server does, for its HTTP/1.1
    // connections; its own events are not listened for
    const given = opts.server as HttpServer | undefined;
    if (given !== undefined) {
        serverOption(given);
        checkRoute(given, path);
    }
    // Without `server` the transport makes its own, as ws would, but keeps it: `close()` must end the connections
    // that have not become WebSocket connections yet (R6SB-1), which only the server knows of.
    const own = given === undefined;
    const server = given ?? createServer(upgradeRequired);
    /**
     * R11SA-1, R11SB-2 (REQ-S31): the connections of a server of its own. One whose upgrade was left alone (REQ-S112)
     * is no WebSocket connection, and Node does not count it among those `closeAllConnections` ends: `close()` ends
     * it, or the server would wait for it for ever.
     */
    const sockets = new Set<Duplex>();
    if (own) {
        server.on('connection', (socket: Duplex) => {
            sockets.add(socket);
            socket.once('close', () => sockets.delete(socket));
        });
    }
    // ws is not given the server, nor the path: the upgrades are handed to it by `route` (REQ-S68).
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload,
        ...(verify !== undefined
            ? {
                verifyClient: (info: { req: IncomingMessage }, answer: (ok: boolean, status?: number, reason?: string) => void) => {
                    let ok: unknown;
                    try {
                        ok = verify(info.req);
                    } catch {
                        // Thrown from here it would be an exception nobody catches, which ends the process and
                        // with it every connection (R4S-5). The one who asked is told that it failed.
                        answer(false, 500, 'Internal Server Error');
                        return;
                    }
                    // `verify` answers at once. A promise is not an answer (taken for one, it would let everybody
                    // in), so the connection is refused; and should the promise reject later, that must not be a
                    // rejection nobody handles, which ends the process like the exception above, every
                    // connection with it (R5SA-5): any thenable is observed as an observer's (REQ-S30), and so is
                    // a promise its `then` makes (R11SA-2).
                    handleRejection(ok, () => {});
                    answer(ok === true, 401, 'Unauthorized');
                },
            }
            : {}),
    });
    /** QA4, QB2 of round 13 (REQ-S136): `close()` was called */
    let closed = false;
    // The server's errors are not listened for: a caller's server's are the caller's (R5SB-5, R6SB-3, R7SB-2), and
    // those of a server of its own after it listens end the process (QA1). ws, not given the server, emits none.
    const detach = route(
        server,
        path,
        (req, socket, head) => {
            // R10SB-2 (REQ-S112): what ws throws (a socket given to a WebSocket server already) is reported, never
            // thrown out of the server's 'upgrade' event, where nothing catches it and the process ends
            try {
                wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
            } catch (e) {
                observe(() => onError?.(undefined, `an upgrade for ${JSON.stringify(pathOf(req.url))} could not be handed to the WebSocket server, and is left alone: ${e instanceof Error ? e.message : String(e)} (REQ-S112)`, e));
            }
        },
        // QA4, QB2 of round 13 (REQ-S136): a transport that was closed tells nothing more, also of the upgrades it left
        // alone whose life goes on (`expire`)
        (message) => {
            if (!closed) observe(() => onError?.(undefined, message, undefined));
        },
        // R18SB-2 (REQ-S183): the caller's server, whose decision on upgrades the dispatcher takes over; not one of its own
        !own,
        period,
    );
    const alive = new WeakSet<object>();
    /** connections that are not read at the moment, because a frame of theirs is still being dealt with */
    const held = new WeakSet<object>();
    wss.on('connection', (socket) => {
        alive.add(socket);
        // QB2 of round 14 (REQ-S112 point 2): the connection's errors are listened for before anything else is done with
        // it. ws emits 'error' for a frame it cannot take, and one nobody listens for ends the process.
        socket.on('error', () => socket.terminate());
        /** frames handed to the hub that it has not dealt with yet (at most one since the tidy fix, REQ-S41) */
        let pending = 0;
        /**
         * REQ-S41 (the tidy fix; round 23's QA1, round 24's QA2): ws emits the complete messages of one read (at most 64 KiB, or
         * the end of one long message and what follows it in that read) together, before the pause takes effect. Those that
         * come while a frame of this connection is with the hub wait here, in order, and each is taken once the one before it
         * is dealt with: the hub is handed one frame of a connection at a time, as a transport that pauses between frames
         * (REQ-S188 point 1). Never more than one read's messages, released one by one; when the socket is destroyed while
         * paused, ws hands over what its read buffer still held as one more chunk, and the close lets go of what is left
         */
        const later: [RawData, boolean][] = [];
        /** the hub, or the transport itself, is done with this connection: whatever still arrives is of no interest */
        let dismissed = false;
        let peer: ReturnType<Hub['accept']>;
        try {
            peer = hub.accept({
                send: (raw) => {
                    if (socket.readyState !== socket.OPEN) return;
                    if (socket.bufferedAmount > maxBuffered) {
                        socket.terminate();
                        return;
                    }
                    socket.send(raw);
                },
                close: () => {
                    dismissed = true;
                    socket.close();
                },
            });
        } catch (e) {
            // QB2 of round 14 (REQ-S112 point 2): a hub whose accept throws took no connection: it is ended, and onError is told
            socket.terminate();
            observe(() => onError?.(undefined, `a WebSocket connection could not be handed to the hub, and is ended: ${e instanceof Error ? e.message : String(e)} (REQ-S112)`, e));
            return;
        }
        /** a message of this connection, in its turn: closed for, or handed to the hub */
        const take = (data: RawData, isBinary: boolean): void => {
            if (isBinary) {
                // the transport is done with it: whatever its peer sends before the close goes through is not read
                dismissed = true;
                socket.close(1003, 'text frames only');
                return;
            }
            // REQ-S69: a message the hub could not take is not made into a string. One of more bytes than V8's
            // longest string threw out of this handler, and so out of ws's, which ended the process and every
            // connection with it (R7SB-4); with a maxPayload above the default, ws hands such messages over.
            if ((data as Buffer).length > maxFrameBytes) {
                dismissed = true;
                socket.close(1009, 'message too large');
                return;
            }
            let text: string;
            try {
                text = data.toString();
            } catch (e) {
                // a message within that size that is still too long a string, when maxFrameChars is that large
                dismissed = true;
                socket.close(1009, 'message too large');
                observe(() => onError?.(undefined, `a text message could not be made into a string: ${e instanceof Error ? e.message : String(e)}`, e));
                return;
            }
            // REQ-S41: nothing more is read from a connection while a frame of it waits. What its peer goes on
            // sending stays in the peer's buffers and the network's, not in this process (R3P-10). Frames that
            // were read along with this one wait in `later` (the tidy fix; they were handed on at once, REQ-S40 counted them).
            if (pending++ === 0) {
                held.add(socket);
                socket.pause();
            }
            const dealtWith = () => {
                if (--pending > 0) return;
                // the next message read along with this one, in its turn; the connection stays held while a frame is with
                // the hub. One that ends the connection (binary, too large) leaves the rest unread
                while (pending === 0 && !dismissed && later.length > 0) {
                    const [next, binary] = later.shift()!; // no spread into the call (05 REQ-P32)
                    take(next, binary);
                }
                if (pending > 0) return;
                later.length = 0;
                held.delete(socket);
                alive.add(socket); // it could not answer a ping meanwhile
                socket.resume();
            };
            // whatever becomes of the frame, the connection is read again
            void peer.message(text).then(dealtWith, dealtWith);
        };
        socket.on('message', (data, isBinary) => {
            alive.add(socket);
            if (dismissed) return;
            if (pending > 0) later.push([data, isBinary]);
            else take(data, isBinary);
        });
        socket.on('pong', () => alive.add(socket));
        // REQ-S15: what was read and not handed on before the close would not be handled; it is not kept either
        socket.on('close', () => {
            later.length = 0;
            void peer.closed();
        });
    });
    // half-open connections: whoever has been silent for a whole interval is pinged, and dropped after the next
    const interval = setInterval(() => {
        for (const socket of wss.clients) {
            // its silence is this server's doing: it is neither asked nor dropped until it is read again
            if (held.has(socket)) continue;
            if (!alive.has(socket)) {
                socket.terminate();
                continue;
            }
            alive.delete(socket);
            socket.ping();
        }
    }, period);
    interval.unref?.();

    return new Promise((resolve, reject) => {
        const ready = () => {
            resolve({
                // read when asked: a server of the caller's may start listening after this (R7SB-6)
                get port() {
                    const addr = server.address();
                    return typeof addr === 'object' && addr ? addr.port : 0;
                },
                get connections() {
                    return wss.clients.size;
                },
                close: () =>
                    new Promise<void>((done, fail) => {
                        clearInterval(interval);
                        // R15SB-4 (b) (REQ-S160): what the caller's 'removeListener' listeners throw at the dispatcher's
                        // listeners stops no step of the close (each listener is off all the same, `takeOff`); the close
                        // is rejected with the first of it once every step is taken
                        const failed = failureOf(detach);
                        // QA4, QB2 of round 13 (REQ-S136): the upgrades left alone keep their life (on the caller's server
                        // nobody else may be there to end them; on its own, the server's connections end below), and
                        // `onError` is not told of them any more
                        closed = true;
                        for (const socket of wss.clients) socket.terminate();
                        const end = () => (failed ? fail(failed.e) : done());
                        wss.close(() => {
                            if (!own) return end();
                            // Node's close() waits for every connection to end by itself; one that sent half a
                            // request never does (R6SB-1). The server is this transport's: all of them are ended.
                            server.close(() => end());
                            server.closeAllConnections();
                            for (const socket of sockets) socket.destroy();
                        });
                    }),
            });
        };
        if (!own) ready();
        else {
            const failed = (e: Error) => {
                // nothing listens: nothing is left running (QB5)
                clearInterval(interval);
                detach();
                wss.close();
                reject(e);
            };
            server.once('error', failed);
            server.listen(port, host ?? '127.0.0.1', () => {
                server.off('error', failed);
                ready();
            });
        }
    });
}
