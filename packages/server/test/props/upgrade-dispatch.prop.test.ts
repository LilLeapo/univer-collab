/**
 * Family upgrade-dispatch (R7SB-1, R8SB-1/2/3, R9SB-1/2/3, R10SB-2, R10S-QA4, R10S-QB2, R10S-QB4, R11SA-1, R11SB-1, R11SB-4,
 * R12SB-1, R12SB-5, R12S-own1, R13SB-1, R13S-QA4, R14SB-1, R14SB-5, R15SB-2, R16SB-3, R18SB-2, R18SB-4): the dispatcher
 * that shares one HTTP server between transports and the caller.
 *
 * U1 (REQ-S68, REQ-S87, REQ-S88, REQ-S89, REQ-S100, REQ-S183): sequences on a caller's server of opening and closing
 * transports (paths /a, /b, none), the caller adding `'upgrade'` listeners (`on`, `once`, `prependListener`,
 * `prependOnceListener`) and taking them off (its own, or all with `removeAllListeners`), a monitor wrapping the
 * server's `emit` and putting back what it saw, somebody putting back the `emit` from before the first transport, real
 * upgrade requests (paths with and without a query, `websocket` in either case) and upgrades emitted by hand. A model of
 * the spec says, after every step: which `'upgrade'` listeners the server has and in what order (the dispatcher's first
 * whenever it is put on), what the server's `emit` is (the dispatcher's, a monitor's, or the server's own again, own
 * property or none), what each request gets (its transport's 101, the caller's answer, the dispatcher's 400, the
 * caller's request listener), that the caller's listeners are not called for an upgrade a transport claims, which
 * `RangeError` an open is refused with, and what each transport's `onError` is told (put on again, REQ-S89; the
 * transport without a path took one, once, REQ-S88; taken by somebody else, REQ-S112). With no transport left, the
 * server has none of the dispatcher's listeners and its own `shouldUpgradeCallback` again.
 * U2 (REQ-S112, REQ-S117, REQ-S118, REQ-S175): an upgrade on an HTTP, HTTPS or HTTP/2 (HTTP/1.1) connection with a history
 * (connections before the transport, earlier requests answered at once, later or after it, pipelined), monitors before
 * or after, the transport put back or not, and somebody taking the socket first or not (writes, ends, destroys, hands it
 * to ws, at the next tick, in a promise, after an asynchronous check): served exactly when nobody took it.
 * U3 (REQ-S136, REQ-S150, REQ-S117): requests with an Expect header answered as by a reference server without the
 * transports (Node's own bytes, or the caller's listener alone), and the upgrade after it on the connection served.
 * U4a-c (REQ-S136, REQ-S175, REQ-S118, REQ-S112, REQ-S31): the life of an upgrade left alone (windows of the period, signs of
 * life, take-ups, resets), the last transport closed on the way, and close() of a server of its own.
 * U5 (REQ-S99, REQ-S159, REQ-S160): servers whose emit cannot be replaced (not writable, accessors, a Proxy) refused at every
 * try and left as they were; the dispatcher's request listener counted against the same server without the transports.
 * U6 (REQ-S183, REQ-S112, REQ-S89, REQ-S98): what is an upgrade on a caller's server (Upgrade header, path, the caller's
 * shouldUpgradeCallback, its listeners) and on a server of its own; upgrades emitted by hand with what cannot be looked at
 * or taken, an emit that can no longer be replaced, requests emitted again by the caller.
 */
import { describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Duplex as DuplexStream, type Duplex } from 'node:stream';
import { connect as h2connect, createSecureServer, type ServerHttp2Stream } from 'node:http2';
import { WebSocketServer } from 'ws';
import { serveWebSocket, type WsHandle } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { answersOf, ask, classify, fakeSocket, firstWritten, greeter, talk, upgradeText } from './upgrade-world';
import { CERT, KEY, listening, serverOf, type Kind } from './tls-pair';

/** every HTTP server made in this file, the transport's own among them (U4: its emit is wrapped by a monitor) */
const made = vi.hoisted(() => ({ servers: [] as import('node:http').Server[] }));
vi.mock('node:http', async (original) => {
    const http = await original<typeof import('node:http')>();
    return {
        ...http,
        createServer: (...a: unknown[]) => {
            const s = (http.createServer as (...x: unknown[]) => import('node:http').Server)(...a);
            made.servers.push(s);
            return s;
        },
    };
});

const SEED = propsSeed(20270121);
const ENDED = (path: string, period: number) => `an upgrade for ${JSON.stringify(path)} that was left alone was taken up by nobody (not read, nor written to) for ${period} ms: its connection is ended (REQ-S136, LIM-52)`;

/** A socket emitted by hand whose bytes written, backlog and reading the property sets (REQ-S136 point 3). */
type LifeSocket = ReturnType<typeof fakeSocket> & { bytesWritten: number; writableLength: number; readableFlowing: boolean | null };
const lifeSocket = (bytes: number): LifeSocket => Object.assign(fakeSocket(), { bytesWritten: bytes, writableLength: 0, readableFlowing: null });
const upgradeReq = (url: string) => ({ url, headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BYPASSED = 'the \'upgrade\' events of this server no longer passed through the transports\' dispatcher (somebody put back an emit taken before it?): it is put on again (REQ-S89)';
const PATHLESS_TOLD = 'the transport without a path took an upgrade while its server has \'upgrade\' listeners of the caller\'s, which see none of the upgrades it takes (REQ-S88, LIM-52): give it a path';
const PATHLESS_REFUSED = 'serveWebSocket: a transport without a path takes every upgrade, and this server has \'upgrade\' listeners of its own, which would see none of them (REQ-S88, LIM-52): give it a path';
const TAKEN = (path: string) => `an upgrade for ${JSON.stringify(path)} was taken by somebody else (its socket written to, ended, destroyed, given an 'error' listener or to a WebSocket server by a listener of the caller's since its request came; or it is no socket) before the transports' dispatcher came to it: it is left alone (REQ-S112, LIM-52)`;

type How = 'on' | 'once' | 'prependListener' | 'prependOnceListener';
type Path = '/a' | '/b' | undefined;
type Cmd =
    | { c: 'open'; path: Path }
    | { c: 'close'; k: number }
    | { c: 'closeAll' }
    | { c: 'listen'; how: How }
    | { c: 'off'; all: boolean }
    | { c: 'wrap' }
    | { c: 'unwrap' }
    | { c: 'putBack' }
    | { c: 'upgrade'; target: string; header: string }
    | { c: 'hand'; target: string };

/** A function in the server's `emit` as the model sees it: the server's own (an own property or not), a monitor's, a dispatcher's. */
type Layer = { kind: 'base'; own: boolean } | { kind: 'monitor'; id: number; below: Layer } | { kind: 'disp'; gen: number; below: Layer; own: boolean; fn?: unknown };

const pathOf = (target: string) => target.split('?')[0]!;

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ c: fc.constant<'open'>('open'), path: fc.constantFrom<Path>('/a', '/b', undefined) }) },
    { weight: 1, arbitrary: fc.record({ c: fc.constant<'close'>('close'), k: fc.nat(5) }) },
    { weight: 3, arbitrary: fc.record({ c: fc.constant<'listen'>('listen'), how: fc.constantFrom<How>('on', 'once', 'prependListener', 'prependOnceListener') }) },
    { weight: 1, arbitrary: fc.record({ c: fc.constant<'off'>('off'), all: fc.boolean() }) },
    { weight: 1, arbitrary: fc.constant<Cmd>({ c: 'wrap' }) },
    { weight: 2, arbitrary: fc.constant<Cmd>({ c: 'unwrap' }) },
    { weight: 2, arbitrary: fc.constant<Cmd>({ c: 'putBack' }) },
    { weight: 6, arbitrary: fc.record({ c: fc.constant<'upgrade'>('upgrade'), target: fc.constantFrom('/a', '/b', '/c', '/a?x=1', '/b?a/b', '/'), header: fc.constantFrom('websocket', 'WebSocket') }) },
    { weight: 2, arbitrary: fc.record({ c: fc.constant<'hand'>('hand'), target: fc.constantFrom('/c', '/z?q=1') }) },
);
/** a step, or a monitor's round (REQ-S100): it wraps the emit while transports are open, they all close, it puts back what it saw */
const steps: fc.Arbitrary<Cmd[]> = fc.oneof({ weight: 12, arbitrary: cmd.map((c) => [c]) }, { weight: 1, arbitrary: fc.constant<Cmd[]>([{ c: 'wrap' }, { c: 'closeAll' }, { c: 'unwrap' }]) });

describe('upgrade-dispatch: one server, the transports and the caller', () => {
    it('REQ-S68 / REQ-S87 / REQ-S88 / REQ-S89 / REQ-S100 / REQ-S183: transports opened and closed, the caller\'s listeners and emit rearranged: each upgrade goes where the spec says, and the server is left as it was', async () => {
        const IDS = 'REQ-S68 / REQ-S87 / REQ-S88 / REQ-S89 / REQ-S100 / REQ-S183';
        const tally = new Map<string, number>();
        const count = (k: string) => void tally.set(k, (tally.get(k) ?? 0) + 1);
        await checkAsync(
            SEED,
            150,
            fc.asyncProperty(fc.constantFrom<Path>('/a', '/b', undefined), fc.array(steps, { minLength: 1, maxLength: 10 }), async (first, rest) => {
                const cmds: Cmd[] = [{ c: 'open', path: first }, ...rest.flat()];
                const server = createServer((_q, r) => r.end('R'));
                await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
                const port = (server.address() as { port: number }).port;
                const baseEmit = server.emit;
                const baseDecide = (server as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback;
                const EVENTS = ['connection', 'secureConnection', 'checkExpectation', 'checkContinue', 'newListener', 'request'];
                const baseCounts = EVENTS.map((e) => `${e} ${server.listenerCount(e)}`);
                // the world
                const handles: { h: WsHandle; path: Path; gen: number; told: string[] }[] = [];
                const callerFns = new Map<unknown, number>();
                const calls: [number, string][] = [];
                const monitors: { id: number; fn: unknown; prevFn: unknown; prevLayer: Layer; off: boolean }[] = [];
                // the model
                let top: Layer = { kind: 'base', own: false };
                let D: { gen: number; routes: Map<string | undefined, number>; node: Layer & { kind: 'disp' } } | undefined;
                const toldPathless = new Set<number>();
                const closed = new Set<number>();
                let gens = 0;
                let order: (number | 'D')[] = [];
                const once = new Set<number>();
                const expectedTold: string[][] = [];
                const done: string[] = [];
                const callersNow = () => order.filter((x) => x !== 'D').length;
                const wrapModel = (d: NonNullable<typeof D>) => {
                    let below = top;
                    let own = !(top.kind === 'base' && !top.own);
                    while (below.kind === 'disp' && closed.has(below.gen)) {
                        own = below.own;
                        below = below.below;
                    }
                    d.node = { kind: 'disp', gen: d.gen, below, own };
                    top = d.node;
                };
                const report = (k: number, m: string) => void expectedTold[k]!.push(m);
                const where = (): string => `steps ${show(cmds)}; done ${show(done)}`;
                const check = (): void => {
                    const actualOrder = server.listeners('upgrade').map((f) => callerFns.get(f) ?? 'D');
                    holds(show(actualOrder) === show(order), IDS, () => `${where()}: the 'upgrade' listeners are ${show(actualOrder)}; the spec: ${show(order)} (the dispatcher's first when put on, REQ-S87, REQ-S89)`);
                    const own = Object.prototype.hasOwnProperty.call(server, 'emit');
                    if (top.kind === 'base') holds(server.emit === baseEmit && own === top.own, IDS, () => `${where()}: the server's emit is ${server.emit === baseEmit ? 'its own' : 'something else'}, ${own ? 'an own property' : 'none of its own'}; the spec: its own, ${(top as { own: boolean }).own ? 'an own property' : 'none of its own (REQ-S89 point 3, REQ-S100)'}`);
                    else if (top.kind === 'monitor') {
                        const m = monitors[top.id]!;
                        holds(server.emit === m.fn, IDS, () => `${where()}: the server's emit is not the monitor's; the spec: the monitor's, left in place (REQ-S89 points 2, 3)`);
                    } else {
                        const known = server.emit === baseEmit || monitors.some((m) => m.fn === server.emit);
                        holds(!known && own, IDS, () => `${where()}: the server's emit is ${server.emit === baseEmit ? 'its own' : 'a monitor\'s'}; the spec: the dispatcher's (REQ-S87)`);
                        top.fn ??= server.emit;
                        holds(server.emit === top.fn, IDS, () => `${where()}: the server's emit is another function of the dispatcher than the one put there; the spec: the same, as long as nothing changed it`);
                    }
                    if (!D) {
                        const counts = EVENTS.map((e) => `${e} ${server.listenerCount(e)}`);
                        holds(show(counts) === show(baseCounts), IDS, () => `${where()}: with no transport open the server has listeners ${show(counts)}; the spec: ${show(baseCounts)}, as before the first transport (REQ-S89 point 3)`);
                        holds((server as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback === baseDecide, IDS, () => `${where()}: with no transport open the server's shouldUpgradeCallback is not its own; the spec: put back on the last close (REQ-S183)`);
                    }
                    handles.forEach((x, k) => holds(show(x.told) === show(expectedTold[k]), IDS, () => `${where()}: transport ${k} (${x.path ?? 'no path'}) was told ${show(x.told, 1200)}; the spec: ${show(expectedTold[k], 1200)}`));
                };
                try {
                    for (const c of cmds) {
                        done.push(show(c));
                        if (c.c === 'open') {
                            const callers = callersNow();
                            const refused = D && D.routes.has(c.path) ? 'served' : c.path === undefined && callers > 0 ? 'pathless' : undefined;
                            const k = handles.length;
                            const told: string[] = [];
                            let threw: unknown;
                            let h: WsHandle | undefined;
                            try {
                                h = await serveWebSocket(greeter(k).hub, { server, ...(c.path === undefined ? {} : { path: c.path }), idleTimeoutMs: 10_000, onError: (_u, m) => void told.push(m) });
                            } catch (e) {
                                threw = e;
                            }
                            if (refused) {
                                count(`refused ${refused}`);
                                const message = refused === 'pathless' ? PATHLESS_REFUSED : c.path === undefined ? 'serveWebSocket: a transport without a path is attached to this server already' : `serveWebSocket: path ${JSON.stringify(c.path)} is served by another transport on this server`;
                                holds(threw instanceof RangeError && threw.message === message && h === undefined, IDS, () => `${where()}: the open ${threw === undefined ? 'was taken' : `threw ${String(threw)}`}; the spec: RangeError "${message}" (REQ-S68, REQ-S88)`);
                                await (h as WsHandle | undefined)?.close();
                            } else {
                                holds(h !== undefined, IDS, () => `${where()}: the open threw ${String(threw)}; the spec: taken`);
                                if (!D) {
                                    D = { gen: ++gens, routes: new Map(), node: undefined as unknown as Layer & { kind: 'disp' } };
                                    wrapModel(D);
                                }
                                if (!order.includes('D')) order.unshift('D');
                                D.routes.set(c.path, k);
                                handles.push({ h, path: c.path, gen: D.gen, told });
                                expectedTold.push([]);
                            }
                        } else if (c.c === 'close' || c.c === 'closeAll') {
                            if (handles.length === 0) continue;
                            for (const k of c.c === 'close' ? [c.k % handles.length] : handles.map((_x, j) => j)) {
                                const x = handles[k]!;
                                await x.h.close();
                                if (D && D.gen === x.gen && D.routes.get(x.path) === k) {
                                    D.routes.delete(x.path);
                                    if (D.routes.size === 0) {
                                        order = order.filter((y) => y !== 'D');
                                        if (top === D.node) {
                                            const node: { own: boolean; below: Layer } = D.node;
                                            top = node.own ? (node.below.kind === 'base' ? { kind: 'base', own: true } : node.below) : { kind: 'base', own: false };
                                        }
                                        closed.add(D.gen);
                                        D = undefined;
                                    }
                                }
                            }
                        } else if (c.c === 'listen') {
                            const i = callerFns.size;
                            const f = (req: IncomingMessage, socket: Duplex) => {
                                calls.push([i, String(req.url)]);
                                if (!socket.writableEnded && !socket.destroyed) socket.end(`HTTP/1.1 418 C${i}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
                            };
                            callerFns.set(f, i);
                            (server[c.how] as (e: string, f: unknown) => Server).call(server, 'upgrade', f);
                            if (c.how === 'on' || c.how === 'once') order.push(i);
                            else order.unshift(i);
                            if (c.how === 'once' || c.how === 'prependOnceListener') once.add(i);
                        } else if (c.c === 'off') {
                            if (c.all) {
                                server.removeAllListeners('upgrade');
                                order = [];
                            } else {
                                for (const f of callerFns.keys()) server.off('upgrade', f as () => void);
                                order = order.filter((y) => y === 'D');
                            }
                        } else if (c.c === 'wrap') {
                            const prevFn = server.emit;
                            const fn = function (this: unknown, ...a: unknown[]) {
                                return Reflect.apply(prevFn, this, a) as boolean;
                            };
                            const id = monitors.length;
                            monitors.push({ id, fn, prevFn, prevLayer: top, off: false });
                            server.emit = fn as typeof server.emit;
                            top = { kind: 'monitor', id, below: top };
                        } else if (c.c === 'unwrap') {
                            const m = monitors.filter((y) => !y.off).at(-1);
                            if (!m) continue;
                            m.off = true;
                            server.emit = m.prevFn as typeof server.emit;
                            top = m.prevLayer.kind === 'base' ? { kind: 'base', own: true } : m.prevLayer;
                        } else if (c.c === 'putBack') {
                            server.emit = baseEmit;
                            top = { kind: 'base', own: true };
                        } else {
                            // an upgrade, real or by hand: what the spec says becomes of it
                            const p = pathOf(c.target);
                            const real = c.c === 'upgrade';
                            if (!real && D && D.routes.has(undefined)) continue; // a hand-made socket is not ws's to take
                            const callsBefore = calls.length;
                            let expected: string;
                            let passedOn = false;
                            const decide = (): string => {
                                if (real) {
                                    let upgrade: boolean;
                                    if (D) {
                                        if (D.routes.has(p) || D.routes.has(undefined)) upgrade = true;
                                        else if (callersNow() === 0) upgrade = true;
                                        else upgrade = order.length > 0;
                                    } else upgrade = order.length > 0;
                                    if (!upgrade) return 'R';
                                    // Node hands an upgrade to emit only when the server has an 'upgrade' listener; else it destroys the socket
                                    if (order.length === 0) return 'closed';
                                }
                                let passing: Layer | undefined;
                                for (let n: Layer = top; ; n = n.below) {
                                    if (n.kind === 'monitor') continue;
                                    if (n.kind === 'disp') {
                                        if (D && n.gen === D.gen && (passing === undefined || passing === n)) {
                                            const route = D.routes.get(p) ?? D.routes.get(undefined);
                                            const others = callersNow();
                                            if (route === undefined && others > 0) {
                                                passing ??= n;
                                                continue;
                                            }
                                            if (route === undefined) return '400';
                                            if (!D.routes.has(p) && others > 0 && !toldPathless.has(route)) {
                                                toldPathless.add(route);
                                                report(route, PATHLESS_TOLD);
                                            }
                                            return `T${route}`;
                                        }
                                        continue;
                                    }
                                    break;
                                }
                                // the server's own emit: every listener there is, in order
                                passedOn = true;
                                let answered: string | undefined;
                                let deferred = false;
                                for (const l of [...order]) {
                                    if (l === 'D') {
                                        if (passing || !D) continue;
                                        if (top !== D.node) {
                                            wrapModel(D);
                                            for (const k of D.routes.values()) report(k, BYPASSED);
                                        }
                                        if (callersNow() > 0) continue;
                                        deferred = true;
                                        continue;
                                    }
                                    if (once.has(l)) order = order.filter((y) => y !== l);
                                    answered ??= `C${l}`;
                                }
                                if (deferred && D) {
                                    const route = D.routes.get(p) ?? D.routes.get(undefined);
                                    if (answered) {
                                        for (const k of route === undefined ? D.routes.values() : [route]) report(k, TAKEN(p));
                                        return answered;
                                    }
                                    return route === undefined ? '400' : `T${route}`;
                                }
                                return answered ?? 'nobody';
                            };
                            const bypassedBefore = expectedTold.flat().filter((m) => m === BYPASSED).length;
                            expected = decide();
                            count(`${c.c} ${expected.startsWith('T') ? 'T' : expected.startsWith('C') ? 'C' : expected}`);
                            if (expectedTold.flat().filter((m) => m === BYPASSED).length > bypassedBefore) count('put on again');
                            if (passedOn) count('passed on');
                            let got: string;
                            let returned: unknown = 'not asked';
                            if (real) {
                                got = (await ask('http', port, [upgradeText(c.target, c.header)], { wait: expected === 'nobody' ? 150 : 400 })).outcome;
                                if (expected === 'nobody') expected = got === 'closed' ? 'closed' : 'none';
                            } else {
                                const s = fakeSocket();
                                returned = server.emit('upgrade', { url: c.target, headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } }, s, Buffer.alloc(0));
                                await new Promise((r) => setImmediate(r));
                                const w = firstWritten(s);
                                got = w === '' ? 'nobody' : w.startsWith('HTTP/1.1 400') ? '400' : (/^HTTP\/1\.1 418 (C\d+)/.exec(w)?.[1] ?? w);
                            }
                            await new Promise((r) => setTimeout(r, 2));
                            holds(got === expected, IDS, () => `${where()}: the ${real ? 'request' : 'upgrade emitted by hand'} for ${c.target} got ${got}; the spec: ${expected}`);
                            if (!real) holds(returned === true || (returned === false && expected === 'nobody' && order.length === 0), IDS, () => `${where()}: the server's emit returned ${String(returned)}; the spec: true (dispatched, or heard by a listener)`);
                            if (expected.startsWith('T')) holds(calls.length === callsBefore, IDS, () => `${where()}: the caller's listeners were called for an upgrade transport ${expected.slice(1)} claims: ${show(calls.slice(callsBefore))}; the spec: not at all (REQ-S87)`);
                            await new Promise((r) => setImmediate(r));
                        }
                        check();
                    }
                } finally {
                    for (const x of handles) await x.h.close().catch(() => {});
                    server.closeAllConnections();
                    await new Promise<void>((r) => server.close(() => r()));
                }
            }),
        );
        coverage(['upgrade T', 'upgrade C', 'upgrade 400', 'upgrade R', 'hand 400', 'hand C', 'refused served', 'refused pathless', 'put on again'].every((k) => (tally.get(k) ?? 0) > 3), 'generator', () => show([...tally]));
    });
    it('REQ-S112 / REQ-S117 / REQ-S118 / REQ-S175: an upgrade on a connection with a history, taken or not by somebody before the dispatcher: the transport serves exactly those nobody took, and leaves the others to who took them', async () => {
        const IDS = 'REQ-S112 / REQ-S117 / REQ-S118 / REQ-S175';
        type Get = 'at once' | 'later' | 'after';
        type Taker = 'none' | 'write-end' | 'write' | 'end' | 'destroy' | 'ws' | 'tick-write' | 'promise-write' | 'async-auth';
        const SYNC: Taker[] = ['none', 'write-end', 'write', 'end', 'destroy', 'ws'];
        const ALL: Taker[] = [...SYNC, 'tick-write', 'promise-write', 'async-auth'];
        const tally = new Map<string, number>();
        const count = (k: string) => void tally.set(k, (tally.get(k) ?? 0) + 1);
        const cases = fc
            .record({
                kind: fc.constantFrom<Kind>('http', 'https'),
                state: fc.constantFrom<'usual' | 'put back'>('usual', 'put back'),
                pre: fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 2 }) }),
                gets: fc.array(fc.constantFrom<Get>('at once', 'later', 'after'), { maxLength: 2 }),
                pipelined: fc.boolean(),
                monitor: fc.constantFrom<'none' | 'before' | 'after'>('none', 'before', 'after'),
                handlerListens: fc.boolean(),
                taker: fc.oneof({ weight: 2, arbitrary: fc.constant<Taker>('none') }, { weight: 3, arbitrary: fc.constantFrom(...ALL) }),
            })
            .map((c) => ({
                ...c,
                // a connection from before the transport, over plain HTTP (a TLS socket counts its handshake in what it wrote)
                pre: c.kind === 'http' ? c.pre : 0,
                // a request sent along with the upgrade is answered at once (an answer written later than the upgrade came after it)
                pipelined: c.pipelined && c.gets.length > 0 && c.gets.at(-1) !== 'later',
                // above the dispatcher in its emit, only what is done before handing on can be seen (REQ-S118)
                taker: c.state === 'usual' && !SYNC.includes(c.taker) ? ('write-end' as Taker) : c.taker,
            }));
        await checkAsync(
            SEED + 1,
            90,
            fc.asyncProperty(cases, async (c) => {
                const s = serverOf(c.kind);
                // three different functions: a listener is told apart by its identity (REQ-S117)
                const monitorHeard = () => {};
                const handlerHeard = () => {};
                const takerHeard = () => {};
                const monitor = (x: Duplex) => void x.on('error', monitorHeard);
                const event = c.kind === 'http' ? 'connection' : 'secureConnection';
                if (c.monitor === 'before') s.on(event, monitor);
                const modeOf = (q: IncomingMessage) => new URL(q.url ?? '/', 'http://x').searchParams.get('m');
                s.on('request', (q: IncomingMessage, r: ServerResponse) => {
                    q.resume();
                    const m = modeOf(q);
                    if (m === 'after') return;
                    if (c.handlerListens) q.socket.on('error', handlerHeard);
                    if (m === 'later') setImmediate(() => r.end('R'));
                    else r.end('R');
                });
                const { port, shut } = await listening(s, c.kind);
                const baseEmit = s.emit;
                const callerWss = new WebSocketServer({ noServer: true });
                const threw: unknown[] = [];
                let pre: Awaited<ReturnType<typeof talk>> | undefined;
                const told: string[] = [];
                const g = greeter(0);
                let t: WsHandle | undefined;
                try {
                    if (c.pre > 0) {
                        pre = await talk(c.kind, port);
                        for (let i = 0; i < c.pre; i++) {
                            pre.write(`GET /p${i} HTTP/1.1\r\nHost: x\r\n\r\n`);
                            await pre.until((x) => answersOf(x).n > i);
                        }
                    }
                    t = await serveWebSocket(g.hub, { server: s, path: '/ws', idleTimeoutMs: 10_000, onError: (_u, m) => void told.push(m) });
                    if (c.monitor === 'after') s.on(event, monitor);
                    s.on('request', (q: IncomingMessage, r: ServerResponse) => {
                        if (modeOf(q) === 'after') r.end('R');
                    });
                    const answer = 'HTTP/1.1 418 C0\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
                    const take = (req: IncomingMessage, x: Duplex, head: Buffer) => {
                        const viaWs = () => {
                            try {
                                callerWss.handleUpgrade(req, x, head, (w) => w.send('transport 9'));
                            } catch (e) {
                                threw.push(e);
                            }
                        };
                        if (c.taker === 'write-end') x.end(answer);
                        else if (c.taker === 'write') x.write(answer);
                        else if (c.taker === 'end') x.end();
                        else if (c.taker === 'destroy') x.destroy();
                        else if (c.taker === 'ws') viaWs();
                        else if (c.taker === 'tick-write') process.nextTick(() => x.end(answer));
                        else if (c.taker === 'promise-write') void Promise.resolve().then(() => x.end(answer));
                        else if (c.taker === 'async-auth') {
                            x.on('error', takerHeard);
                            setTimeout(viaWs, 5);
                        }
                    };
                    if (c.state === 'put back') {
                        s.emit = baseEmit;
                        if (c.taker !== 'none') s.prependOnceListener('upgrade', take);
                    } else if (c.taker !== 'none') {
                        const below = s.emit;
                        s.emit = function (this: unknown, e: string | symbol, ...a: unknown[]) {
                            if (e === 'upgrade') take(a[0] as IncomingMessage, a[1] as Duplex, a[2] as Buffer);
                            return Reflect.apply(below, this, [e, ...a]) as boolean;
                        } as typeof s.emit;
                    }
                    const conn = pre ?? (await talk(c.kind, port));
                    pre = conn;
                    const before = answersOf(conn.text()).n;
                    const gets = c.gets.map((m, i) => `GET /g${i}?m=${m.replace(' ', '-')} HTTP/1.1\r\nHost: x\r\n\r\n`);
                    const alone = c.pipelined ? gets.slice(0, -1) : gets;
                    for (let i = 0; i < alone.length; i++) {
                        conn.write(alone[i]!);
                        await conn.until((x) => answersOf(x).n > before + i);
                    }
                    conn.write((c.pipelined ? gets.at(-1)! : '') + upgradeText('/ws'));
                    const lim52 = c.pre > 0 && c.gets.length === 0;
                    const taken = c.taker !== 'none' || lim52;
                    const expected = lim52 && c.taker === 'none' ? 'none' : c.taker === 'none' ? 'T0' : c.taker === 'end' || c.taker === 'destroy' ? 'closed' : c.taker === 'ws' || c.taker === 'async-auth' ? 'T9' : 'C0';
                    const settledAt = (x: string) => {
                        const a = answersOf(x);
                        return a.n >= before + c.gets.length && classify(a.rest, false) !== 'none' && (!a.rest.startsWith('HTTP/1.1 101') || /transport \d/.test(a.rest));
                    };
                    await conn.until((x) => settledAt(x) || conn.closed(), expected === 'none' ? 200 : 1000);
                    await new Promise((r) => setTimeout(r, 15));
                    const a = answersOf(conn.text());
                    const got = classify(a.rest, conn.closed());
                    const told2 = [...(c.state === 'put back' ? [BYPASSED] : []), ...(taken ? [TAKEN('/ws')] : [])];
                    count(`${c.state} ${taken ? 'taken' : 'not taken'}`);
                    if (c.pipelined) count('pipelined');
                    if (c.pre > 0) count(lim52 ? 'LIM-52' : 'from before, asked after');
                    const where = (): string => `${show(c)}: the upgrade got ${got} (after ${a.n} answers, ${show(a.rest.slice(0, 60))}); told ${show(told, 900)}; accepted ${g.accepted()}; thrown in the caller's code ${show(threw.map(String))}`;
                    holds(a.n === before + c.gets.length, IDS, () => `${where()}; the spec: every request before it answered`);
                    holds(got === expected, IDS, () => `${where()}; the spec: ${expected} (${taken ? 'taken, left to who took it' : 'nobody took it: the transport\'s'})`);
                    holds(g.accepted() === (taken ? 0 : 1) && threw.length === 0, IDS, () => `${where()}; the spec: the transport ${taken ? 'takes nothing' : 'takes it'}, nothing thrown at the caller`);
                    holds(show(told) === show(told2), IDS, () => `${where()}; the spec: told ${show(told2, 900)}`);
                } finally {
                    pre?.end();
                    await t?.close();
                    callerWss.close();
                    await shut();
                }
            }),
        );
        coverage(['usual taken', 'usual not taken', 'put back taken', 'put back not taken', 'pipelined', 'LIM-52', 'from before, asked after'].every((k) => (tally.get(k) ?? 0) > 3), 'generator', () => show([...tally]));
    });
    it('REQ-S136 / REQ-S150 / REQ-S117: a request with an Expect is answered as without the transports (Node\'s own bytes, or the caller\'s listener alone), and an upgrade after it on the connection is the transport\'s', async () => {
        const IDS = 'REQ-S136 / REQ-S150 / REQ-S117';
        type Listener = 'none' | 'on-now' | 'once-now' | 'prependOnce-now' | 'on-later' | 'prependOnce-later';
        type Way = 'http' | 'https' | 'h2, HTTP/1.1' | 'h2, a stream';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED + 2,
            80,
            fc.asyncProperty(fc.constantFrom<Way>('http', 'https', 'h2, HTTP/1.1', 'h2, a stream'), fc.constantFrom('100-continue', 'something-else', 'x-y=1'), fc.constantFrom<Listener>('none', 'none', 'on-now', 'once-now', 'prependOnce-now', 'on-later', 'prependOnce-later'), fc.boolean(), async (way, expectation, listener, afterTransport) => {
                const kind: Kind = way === 'http' ? 'http' : way === 'https' ? 'https' : 'h2';
                const event = expectation === '100-continue' ? 'checkContinue' : 'checkExpectation';
                /** one server of `kind`, with the caller's listeners, a transport on /ws or none: what the Expect request got, and the upgrade after it */
                const once = async (withTransport: boolean): Promise<{ answer: string; upgrade: string; threw: string[] }> => {
                    const s = serverOf(kind);
                    const threw: string[] = [];
                    s.on('request', (q: IncomingMessage, r: ServerResponse) => {
                        q.resume();
                        r.end('R');
                    });
                    const answer = (res: ServerResponse) => {
                        try {
                            if (event === 'checkContinue') {
                                // 100 Continue first: without it Node closes the connection after the answer (the client may still send the body)
                                res.writeContinue();
                                res.writeHead(200, { 'x-by': 'caller' });
                                res.end('C');
                            } else {
                                res.writeHead(417, { 'x-by': 'caller' });
                                res.end('no');
                            }
                        } catch (e) {
                            threw.push(String((e as NodeJS.ErrnoException).code ?? e));
                        }
                    };
                    const addListener = () => {
                        if (listener === 'none') return;
                        const f = (_q: IncomingMessage, res: ServerResponse) => (listener.endsWith('later') ? setImmediate(() => answer(res)) : answer(res));
                        const how = listener.startsWith('prependOnce') ? 'prependOnceListener' : listener.startsWith('once') ? 'once' : 'on';
                        (s[how] as (e: string, f: unknown) => Server).call(s, event, f);
                    };
                    if (!afterTransport) addListener();
                    const ends: unknown[] = [];
                    if (way === 'h2, a stream') {
                        s.prependListener('stream', (st: ServerHttp2Stream) => {
                            const respond = st.respond;
                            st.respond = function (this: ServerHttp2Stream, ...a: Parameters<ServerHttp2Stream['respond']>) {
                                ends.push(a[1]?.endStream === true);
                                return Reflect.apply(respond, this, a);
                            } as ServerHttp2Stream['respond'];
                        });
                    }
                    const { port, shut } = await listening(s, kind);
                    const g = greeter(0);
                    const t = withTransport ? await serveWebSocket(g.hub, { server: s, path: '/ws', idleTimeoutMs: 10_000, onError: () => {} }) : undefined;
                    // put on after the transport's: before its listener when prepended (R12S-own1)
                    if (afterTransport) addListener();
                    try {
                        if (way === 'h2, a stream') {
                            const c = h2connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
                            c.on('error', () => {});
                            const got = await new Promise<string>((resolve) => {
                                const req = c.request({ ':method': 'POST', ':path': '/x', expect: expectation });
                                let cont = false;
                                let head = '';
                                let body = '';
                                const timer = setTimeout(() => resolve(`no end: ${cont ? '100 ' : ''}${head} ${body}`), 800);
                                req.on('continue', () => (cont = true));
                                req.on('response', (h) => (head = `${String(h[':status'])} ${String(h['x-by'] ?? '')}`));
                                req.on('data', (d: Buffer) => (body += d.toString()));
                                req.on('end', () => (clearTimeout(timer), resolve(`${cont ? '100 ' : ''}${head} ${body}`)));
                                req.on('error', (e) => (clearTimeout(timer), resolve(`error ${e.message}`)));
                                req.end();
                            });
                            c.close();
                            return { answer: `${got} ends ${ends.join(',')}`, upgrade: 'not asked', threw };
                        }
                        const conn = await talk(kind, port);
                        conn.write(`POST /x HTTP/1.1\r\nHost: x\r\nExpect: ${expectation}\r\nContent-Length: 0\r\n\r\n`);
                        // the whole answer: a final head and its body (100 Continue is no final answer)
                        await conn.until((x) => /HTTP\/1\.1 (?!100)\d{3}[^]*?\r\n\r\n(R|C|no|0\r\n\r\n|1\r\nR\r\n0\r\n\r\n|1\r\nC\r\n0\r\n\r\n|2\r\nno\r\n0\r\n\r\n)$/.test(x), 800);
                        await new Promise((r) => setTimeout(r, 10));
                        const answerText = conn.text().replace(/Date: [^\r]*\r\n/g, '');
                        let upgrade = 'not asked';
                        if (withTransport) {
                            const at = conn.text().length;
                            conn.write(upgradeText('/ws'));
                            await conn.until((x) => /transport \d/.test(x.slice(at)) || (x.length > at && !x.slice(at).startsWith('HTTP/1.1 101') && x.slice(at).includes('\r\n\r\n')), 800);
                            upgrade = classify(conn.text().slice(at), conn.closed());
                        }
                        conn.end();
                        return { answer: answerText, upgrade, threw };
                    } finally {
                        await t?.close();
                        await shut();
                    }
                };
                const reference = await once(false);
                const got = await once(true);
                tally.set(way, (tally.get(way) ?? 0) + 1);
                const where = (): string => `${way}, Expect: ${expectation}, the caller's ${event} listener ${listener}${afterTransport ? ', put on after the transport' : ''}: with the transport ${show(got)}; without ${show(reference)}`;
                holds(got.answer === reference.answer && show(got.threw) === show(reference.threw), IDS, () => `${where()}; the spec: the same answer as without the transports, nothing thrown at the caller (REQ-S136 point 1, REQ-S150)`);
                if (way !== 'h2, a stream' && !/Connection: close/i.test(got.answer)) tally.set('upgrade after it', (tally.get('upgrade after it') ?? 0) + 1);
                if (way !== 'h2, a stream' && !/Connection: close/i.test(got.answer)) holds(got.upgrade === 'T0', IDS, () => `${where()}; the spec: the upgrade after it on the connection is the transport's (REQ-S117)`);
            }),
        );
        coverage(['http', 'https', 'h2, HTTP/1.1', 'h2, a stream', 'upgrade after it'].every((k) => (tally.get(k) ?? 0) > 8), 'generator', () => show([...tally]));
    });
    it('REQ-S136 / REQ-S175 / REQ-S31: an upgrade left alone with nobody to take it lives one idleTimeoutMs past its last sign of life, is ended then and the transports told (none once closed); one taken up is let go; a reset meanwhile is heard', async () => {
        const IDS = 'REQ-S136 / REQ-S175 / REQ-S31';
        const P = 40;
        type Ev = { at: number; what: 'write' | 'backlog' | 'readable' | 'flow' | 'reset' | 'close' };
        const tally = new Map<string, number>();
        const count = (k: string) => void tally.set(k, (tally.get(k) ?? 0) + 1);
        await checkAsync(
            SEED + 3,
            30,
            fc.asyncProperty(
                fc.integer({ min: 1, max: 2 }),
                fc.constantFrom('/ws', '/other'),
                fc.boolean(),
                fc.array(fc.record({ at: fc.integer({ min: 0, max: 2 }), what: fc.constantFrom<Ev['what']>('write', 'write', 'backlog', 'readable', 'flow', 'reset', 'close') }), { maxLength: 3 }),
                async (n, target, oldData, evs) => {
                    const server = createServer();
                    const told: string[][] = [];
                    // periods P and 2P: the shortest of the transports told is the life (REQ-S136 point 3)
                    const handles: WsHandle[] = [];
                    for (let k = 0; k < n; k++) {
                        told.push([]);
                        handles.push(await serveWebSocket(greeter(k).hub, { server, path: k === 0 ? '/ws' : '/x', idleTimeoutMs: k === 0 ? 2 * P : P, onError: (_u, m) => void told[k]!.push(m) }));
                    }
                    const sock = lifeSocket(3);
                    // a 'data' listener from before the upgrade (Node's own reading is taken off: readableFlowing null) is no taking up
                    if (oldData) sock.on('data', () => {});
                    const thrown: string[] = [];
                    try {
                        const route = target === '/ws' ? [0] : handles.map((_h, k) => k);
                        const period = Math.min(...route.map((k) => (k === 0 ? 2 * P : P)));
                        server.emit('upgrade', upgradeReq(target), sock, Buffer.alloc(0));
                        // the model: looks at period, 2 period, ...; what happens in the middle of window w is seen by the look at (w + 1) period
                        const sorted = [...evs].sort((a, b) => a.at - b.at);
                        let destroyedAt = -1;
                        let takenUp = false;
                        let closedAt = Infinity;
                        for (let w = 0; w < 4 && destroyedAt < 0 && !takenUp; w++) {
                            const inside = sorted.filter((e) => e.at === w);
                            if (inside.some((e) => e.what === 'close')) closedAt = Math.min(closedAt, w);
                            if (inside.some((e) => e.what === 'readable' || e.what === 'flow')) takenUp = true;
                            else if (!inside.some((e) => e.what === 'write' || e.what === 'backlog')) destroyedAt = w;
                        }
                        // the windows are of the life's period; events happen in their middle
                        const start = Date.now();
                        const lastWindow = destroyedAt >= 0 ? destroyedAt : 4;
                        for (let w = 0; w <= Math.min(lastWindow, 3); w++) {
                            const wait = start + (w + 0.5) * period - Date.now();
                            if (wait > 0) await sleep(wait);
                            holds(!sock.destroyed, IDS, () => `an upgrade for ${target} left alone (life ${period} ms), events ${show(sorted)}: destroyed by the middle of window ${w}; the spec: ${destroyedAt >= 0 ? `at the end of window ${destroyedAt}` : 'not at all'}, one period after its last sign of life`);
                            for (const e of sorted.filter((x) => x.at === w)) {
                                if (e.what === 'write') sock.bytesWritten += 5;
                                else if (e.what === 'backlog') sock.writableLength += 1;
                                else if (e.what === 'readable') sock.on('readable', () => {});
                                else if (e.what === 'flow') sock.readableFlowing = true;
                                else if (e.what === 'reset') {
                                    // only while the transport holds it: once taken up (seen at the end of an earlier window) it is the taker's
                                    if (sorted.some((x) => x.at < w && (x.what === 'readable' || x.what === 'flow'))) continue;
                                    try {
                                        sock.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
                                    } catch (x) {
                                        thrown.push(String(x));
                                    }
                                } else if (e.what === 'close') for (const h of handles) void h.close();
                            }
                        }
                        await sleep(Math.max(0, start + (lastWindow + 1.6) * period - Date.now()));
                        const expectedDestroyed = destroyedAt >= 0;
                        count(expectedDestroyed ? 'ended' : takenUp ? 'taken up' : 'still written to');
                        if (oldData && expectedDestroyed) count('an old data listener, ended');
                        const where = (): string => `an upgrade for ${target} left alone by ${n} transport(s) (life ${period} ms)${oldData ? ', a data listener from before' : ''}, events ${show(sorted)}: destroyed ${sock.destroyed}; error listeners ${sock.listenerCount('error')}; thrown ${show(thrown)}; told ${show(told, 1500)}`;
                        holds(thrown.length === 0, IDS, () => `${where()}; the spec: a reset of the peer during its life is heard, nothing thrown (REQ-S175)`);
                        holds(sock.destroyed === expectedDestroyed, IDS, () => `${where()}; the spec: ${expectedDestroyed ? `ended at the end of window ${destroyedAt}` : takenUp ? 'taken up: let go, never ended' : 'still alive'}`);
                        if (takenUp) holds(sock.listenerCount('error') === 0, IDS, () => `${where()}; the spec: once taken up the transport's own 'error' listener is off it (REQ-S175)`);
                        for (const k of route) {
                            const want = [TAKEN(target.split('?')[0]!), ...(expectedDestroyed && destroyedAt < closedAt ? [ENDED(target, period)] : [])];
                            holds(show(told[k]) === show(want), IDS, () => `${where()}; the spec: transport ${k} told ${show(want, 900)} (a closed transport tells nothing more)`);
                        }
                    } finally {
                        for (const h of handles) await h.close().catch(() => {});
                    }
                },
            ),
        );
        coverage(['ended', 'taken up', 'an old data listener, ended'].every((k) => (tally.get(k) ?? 0) > 2), 'generator', () => show([...tally]));
    });

    it('REQ-S118 / REQ-S112 / REQ-S175: the last transport closed while an upgrade is on its way: no answer, nobody told; a socket nobody heard gets the life of the last transport, one somebody heard or took is not touched', async () => {
        const IDS = 'REQ-S118 / REQ-S112 / REQ-S175';
        const P = 30;
        type Mode = 'put back, closed before the turn' | 'put back, not closed' | 'put back, taken, then taken up' | 'a monitor above closes' | 'a caller\'s listener closes';
        await checkAsync(
            SEED + 4,
            60,
            fc.asyncProperty(
                fc.constantFrom<Mode>('put back, closed before the turn', 'put back, not closed', 'put back, taken, then taken up', 'a monitor above closes', 'a monitor above closes', 'a caller\'s listener closes'),
                fc.constantFrom<'none' | 'returns nothing' | 'takes it, returns true'>('none', 'returns nothing', 'takes it, returns true'),
                fc.boolean(),
                fc.boolean(),
                async (mode, wrapper, callerKeeps, reset) => {
                    const server = createServer();
                    const baseEmit = server.emit;
                    let kept: unknown;
                    // a wrapper of the caller's below the dispatcher's function (put on before the transport)
                    if (mode === 'a monitor above closes' && wrapper !== 'none') {
                        const below = server.emit;
                        server.emit = function (this: unknown, e: string | symbol, ...a: unknown[]) {
                            const r = Reflect.apply(below, this, [e, ...a]) as boolean;
                            if (e !== 'upgrade') return r;
                            if (wrapper === 'takes it, returns true') {
                                kept = a[1];
                                return true;
                            }
                            return undefined as unknown as boolean;
                        } as typeof server.emit;
                    }
                    const below = server.emit;
                    const told: string[] = [];
                    const h = await serveWebSocket(greeter(0).hub, { server, path: '/ws', idleTimeoutMs: P, onError: (_u, m) => void told.push(m) });
                    const keeper = (_q: unknown, x: unknown) => void (kept = x);
                    const sock = lifeSocket(mode === 'put back, taken, then taken up' ? 3 : 0);
                    const thrown: string[] = [];
                    const resetIt = () => {
                        try {
                            sock.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
                        } catch (x) {
                            thrown.push(String(x));
                        }
                    };
                    let expectLife = false;
                    let expectAnswer = '';
                    let expectTold: string[] = [];
                    let expectEmit: unknown = 'not checked';
                    try {
                        if (mode.startsWith('put back')) {
                            server.emit = baseEmit;
                            server.emit('upgrade', upgradeReq('/other'), sock, Buffer.alloc(0));
                            // between the dispatcher's listener and its turn (REQ-S118): a reset is heard
                            if (reset) resetIt();
                            expectTold = [BYPASSED];
                            if (mode === 'put back, closed before the turn') {
                                void h.close();
                                expectLife = true;
                            } else if (mode === 'put back, not closed') expectAnswer = 'HTTP/1.1 400 Bad Request';
                            else expectTold = [BYPASSED, TAKEN('/other')];
                        } else if (mode === 'a monitor above closes') {
                            if (callerKeeps) server.on('upgrade', keeper);
                            const dispatcherEmit = server.emit;
                            server.emit = function (this: unknown, e: string | symbol, ...a: unknown[]) {
                                if (e === 'upgrade') void h.close();
                                return Reflect.apply(dispatcherEmit, this, [e, ...a]) as boolean;
                            } as typeof server.emit;
                            server.emit('upgrade', upgradeReq('/ws'), sock, Buffer.alloc(0));
                            // heard: a listener of the caller's was there, or the emit below said true (REQ-S112 point 3)
                            expectLife = !callerKeeps && wrapper !== 'takes it, returns true';
                            // a reset while the transport holds it (a socket somebody else heard is theirs to listen to)
                            if (reset && expectLife) resetIt();
                        } else {
                            server.emit = baseEmit;
                            server.prependListener('upgrade', (_q: unknown, x: unknown) => {
                                kept = x;
                                void h.close();
                            });
                            server.emit('upgrade', upgradeReq('/other'), sock, Buffer.alloc(0));
                            // the dispatcher's listener, called after the close in this very emit, does nothing: not put on again (REQ-S89 point 2)
                            expectEmit = baseEmit;
                        }
                        await new Promise((r) => setImmediate(r));
                        if (mode === 'put back, taken, then taken up') {
                            sock.on('readable', () => {});
                        }
                        await sleep(P * 2.5);
                        const where = (): string => `${mode}, a wrapper below ${wrapper}, the caller ${callerKeeps ? 'keeps it' : 'not listening'}${reset ? ', a reset' : ''}: written ${show(sock.written)}, destroyed ${sock.destroyed}, error listeners ${sock.listenerCount('error')}, thrown ${show(thrown)}, told ${show(told, 900)}, emit ${server.emit === baseEmit ? 'the server\'s own' : server.emit === below ? 'what was there before' : 'another'}`;
                        holds(thrown.length === 0, IDS, () => `${where()}; the spec: a reset while the transport holds the socket is heard (REQ-S175)`);
                        holds(firstWritten(sock) === expectAnswer, IDS, () => `${where()}; the spec: ${expectAnswer === '' ? 'nothing written' : expectAnswer}`);
                        holds(sock.destroyed === expectLife, IDS, () => `${where()}; the spec: ${expectLife ? 'nobody heard it: ended after the life of the last transport' : 'not ended by the transport'}`);
                        holds(show(told) === show(expectTold), IDS, () => `${where()}; the spec: told ${show(expectTold, 900)}`);
                        if (expectAnswer !== '' || mode === 'put back, taken, then taken up') holds(sock.listenerCount('error') === (expectAnswer !== '' ? 1 : 0), IDS, () => `${where()}; the spec: the transport's own 'error' listener is off it once it is handed on or taken up (REQ-S175)`);
                        if (expectEmit !== 'not checked') holds(server.emit === expectEmit && Object.prototype.hasOwnProperty.call(server, 'emit'), IDS, () => `${where()}; the spec: the emit put back stays (the closed dispatcher's listener does nothing)`);
                        void kept;
                    } finally {
                        await h.close().catch(() => {});
                    }
                },
            ),
        );
    });

    it('REQ-S31 / REQ-S112: close() of a transport with a server of its own ends the upgrades it left alone, and resolves', async () => {
        const IDS = 'REQ-S31 / REQ-S112';
        await checkAsync(
            SEED + 5,
            12,
            fc.asyncProperty(fc.integer({ min: 1, max: 2 }), fc.boolean(), async (left, plain) => {
                const before = made.servers.length;
                const told: string[] = [];
                const t = await serveWebSocket(greeter(0).hub, { port: 0, idleTimeoutMs: 60_000, onError: (_u, m) => void told.push(m) });
                const own = made.servers[before]!;
                // a monitor above the dispatcher writes to every upgrade's socket: taken, left alone with a life of a minute
                const dispatcherEmit = own.emit;
                own.emit = function (this: unknown, e: string | symbol, ...a: unknown[]) {
                    if (e === 'upgrade') (a[1] as Duplex).write('x');
                    return Reflect.apply(dispatcherEmit, this, [e, ...a]) as boolean;
                } as typeof own.emit;
                const conns = [];
                for (let i = 0; i < left; i++) conns.push(await talk('http', t.port));
                for (const c of conns) c.write(upgradeText('/'));
                await Promise.all(conns.map((c) => c.until((x) => x.length > 0)));
                const others = plain ? [await talk('http', t.port)] : [];
                const outcome = await Promise.race([t.close().then(() => 'resolved'), sleep(2000).then(() => 'not settled within 2 s')]);
                const ended = await Promise.all([...conns, ...others].map((c) => c.until(() => c.closed(), 1000)));
                for (const c of [...conns, ...others]) c.end();
                const where = (): string => `${left} upgrade(s) left alone on a server of its own${plain ? ', a silent connection' : ''}: close() ${outcome}; connections ended ${show(ended)}; told ${show(told, 600)}`;
                holds(outcome === 'resolved', IDS, () => `${where()}; the spec: close() resolves in a bounded time (R11SA-1)`);
                holds(ended.every(Boolean) && !own.listening, IDS, () => `${where()}; the spec: every connection of its server ended, the server closed`);
            }),
        );
    });
    it('REQ-S99: a server whose emit cannot be replaced (not writable, an accessor here or on its prototype, a Proxy that reads back something else) is refused with a TypeError, again at the next try, and nothing of the dispatcher is left on it', async () => {
        const IDS = 'REQ-S99';
        type Shape = 'control' | 'not writable' | 'accessor' | 'accessor on the prototype' | 'proxy reading back the old';
        const EVENTS = ['upgrade', 'connection', 'secureConnection', 'request', 'checkContinue', 'checkExpectation', 'newListener'];
        await checkAsync(
            SEED + 6,
            40,
            fc.asyncProperty(fc.constantFrom<Shape>('control', 'not writable', 'accessor', 'accessor on the prototype', 'proxy reading back the old'), fc.boolean(), fc.integer({ min: 1, max: 3 }), async (shape, callerRequest, tries) => {
                const real = createServer() as Server & Record<string, unknown>;
                if (callerRequest) real.on('request', (_q: IncomingMessage, r: ServerResponse) => r.end('R'));
                const original = real.emit;
                let server: Server = real;
                const protoStore = new WeakMap<object, unknown>();
                if (shape === 'not writable') Object.defineProperty(real, 'emit', { value: original, writable: false, configurable: true });
                if (shape === 'accessor') {
                    let kept: unknown = original;
                    Object.defineProperty(real, 'emit', { get: () => kept, set: (v: unknown) => void (kept = v), configurable: true });
                }
                if (shape === 'accessor on the prototype') {
                    const proto = Object.create(Object.getPrototypeOf(real) as object) as object;
                    const store = protoStore;
                    // a getter that hands out a monitor around what was set (R10S-QA4)
                    Object.defineProperty(proto, 'emit', {
                        get(this: object) {
                            const f = (store.get(this) ?? original) as (...a: unknown[]) => boolean;
                            return function (this: unknown, ...a: unknown[]) {
                                return Reflect.apply(f, this, a);
                            };
                        },
                        set(this: object, v: unknown) {
                            store.set(this, v);
                        },
                        configurable: true,
                    });
                    Object.setPrototypeOf(real, proto);
                }
                if (shape === 'proxy reading back the old') server = new Proxy(real, { get: (t, k) => (k === 'emit' ? original : (Reflect.get(t, k, t) as unknown)) });
                const counts = () => EVENTS.map((e) => `${e} ${real.listenerCount(e)}`);
                // what the emit gives back is what was there (a setter of the accessors stores nothing of the dispatcher)
                const kept = (): boolean => (shape === 'accessor on the prototype' ? !protoStore.has(real) : real.emit === original);
                const before = counts();
                const descriptor = (o: object) => show(Object.getOwnPropertyDescriptor(o, 'emit') ? Object.keys(Object.getOwnPropertyDescriptor(o, 'emit')!) : 'none');
                const descBefore = descriptor(real);
                const outcomes: string[] = [];
                const handles: WsHandle[] = [];
                for (let i = 0; i < tries; i++) {
                    try {
                        handles.push(await serveWebSocket(greeter(i).hub, { server, path: `/w${i}` }));
                        outcomes.push('taken');
                    } catch (e) {
                        // the spec's message for an accessor and for a server that reads back something else; Node's own TypeError for an emit that is not writable
                        const message = shape === 'accessor' || shape === 'accessor on the prototype' ? /^serveWebSocket: the server's emit is an accessor .*\(REQ-S99\)$/ : shape === 'proxy reading back the old' ? /^serveWebSocket: the server's emit took the dispatcher and kept something else .*\(REQ-S99\)$/ : /./;
                        outcomes.push(e instanceof TypeError && message.test(e.message) ? 'TypeError (REQ-S99)' : `threw ${String(e)}`);
                    }
                }
                const after = counts();
                const where = (): string => `a server, ${shape}${callerRequest ? ', with a request listener' : ''}, ${tries} serveWebSocket: ${show(outcomes)}; listeners ${show(after)} (before ${show(before)}); its emit ${descriptor(real)} (before ${descBefore}), ${kept() ? 'gives back what was there' : 'gives back something else'}`;
                try {
                    if (shape === 'control') holds(outcomes.every((o) => o === 'taken'), IDS, () => `${where()}; the spec: each taken`);
                    else {
                        holds(outcomes.every((o) => o === 'TypeError (REQ-S99)'), IDS, () => `${where()}; the spec: a TypeError "... cannot be replaced (REQ-S99)" each time, the next as the first`);
                        holds(show(after) === show(before) && descriptor(real) === descBefore && kept(), IDS, () => `${where()}; the spec: nothing of the dispatcher left (listeners and the emit as before)`);
                    }
                } finally {
                    for (const h of handles) await h.close();
                }
                if (shape === 'control') holds(show(counts()) === show(before), IDS, () => `${where()}; the spec: after the last close the listeners are as before`);
            }),
        );
    });

    it('REQ-S159 / REQ-S160: the dispatcher\'s request listener goes on only beside one of the caller\'s, and comes off with the last transport', async () => {
        const IDS = 'REQ-S159 / REQ-S160';
        type Way = 'http' | 'h2 with a stream listener';
        type Later = 'never' | 'on' | 'prependListener' | 'once';
        await checkAsync(
            SEED + 7,
            40,
            fc.asyncProperty(fc.constantFrom<Way>('http', 'h2 with a stream listener'), fc.boolean(), fc.constantFrom<Later>('never', 'on', 'prependListener', 'once'), fc.integer({ min: 1, max: 2 }), async (way, before, later, n) => {
                const mine = (_q: unknown, r: ServerResponse) => r.end('R');
                const make = (): Server => {
                    const s = (way === 'http' ? createServer() : createSecureServer({ key: KEY, cert: CERT, allowHTTP1: true })) as unknown as Server;
                    if (way !== 'http') s.on('stream', () => {});
                    if (before) s.on('request', mine);
                    return s;
                };
                // the same server without the transports (an HTTP/2 server has a 'newListener' listener of its own until its first 'request' one)
                const ref = make();
                const s = make();
                const counts = (x: Server) => ({ request: x.listenerCount('request'), newListener: x.listenerCount('newListener') });
                const text = (c: { request: number; newListener: number }) => `request ${c.request}, newListener ${c.newListener}`;
                const seen: string[] = [];
                const where = () => `${way}, ${before ? 'a request listener of the caller\'s before' : 'no request listener before'}, the caller's later: ${later}, ${n} transport(s): ${show(seen)}`;
                const handles: WsHandle[] = [];
                try {
                    for (let i = 0; i < n; i++) handles.push(await serveWebSocket(greeter(i).hub, { server: s, path: `/w${i}` }));
                    let r = counts(ref);
                    seen.push(`attached: ${text(counts(s))} (without the transports ${text(r)})`);
                    const callers = r.request > 0;
                    const want = callers ? { request: r.request + 1, newListener: r.newListener } : { request: r.request, newListener: r.newListener + 1 };
                    holds(text(counts(s)) === text(want), IDS, () => `${where()}; the spec: ${callers ? 'the dispatcher\'s request listener beside the caller\'s' : 'no request listener put on (an HTTP/2 server would build its compatibility layer for it); one hook waits for the caller\'s first'} (${text(want)})`);
                    if (later !== 'never') {
                        for (const x of [ref, s]) (x[later] as (e: string, f: unknown) => Server).call(x, 'request', mine);
                        r = counts(ref);
                        seen.push(`the caller's put on (${later}): ${text(counts(s))} (without the transports ${text(r)})`);
                        const now = { request: r.request + 1, newListener: r.newListener };
                        holds(text(counts(s)) === text(now), IDS, () => `${where()}; the spec: the dispatcher's request listener is on beside the caller's, the hook off (${text(now)})`);
                    }
                } finally {
                    for (const h of handles) await h.close();
                }
                seen.push(`closed: ${text(counts(s))} (without the transports ${text(counts(ref))})`);
                holds(text(counts(s)) === text(counts(ref)), IDS, () => `${where()}; the spec: after the last close the server's listeners are as without the transports`);
            }),
        );
    });

    it('REQ-S183: on a caller\'s server a request with an Upgrade header is an upgrade exactly when it asks for WebSocket on a transport\'s path or Node would take it for one without the transports; on a server of its own as ws\'s own server answers', async () => {
        const IDS = 'REQ-S183';
        type Header = 'websocket' | 'WebSocket' | 'h2c' | 'TLS/1.0' | 'none';
        type Decide = 'none' | 'says no' | 'says yes';
        await checkAsync(
            SEED + 8,
            80,
            fc.asyncProperty(fc.constantFrom<Kind>('http', 'https'), fc.constantFrom<Decide>('none', 'says no', 'says yes'), fc.boolean(), fc.constantFrom<Header>('websocket', 'WebSocket', 'h2c', 'TLS/1.0', 'none'), fc.constantFrom('/ws', '/other'), fc.boolean(), async (kind, decide, callerListens, header, target, ownServer) => {
                const g = greeter(0);
                if (ownServer) {
                    // a server of its own answers as ws's own server: every request with an Upgrade header is an upgrade (h2c: 400), others 426
                    const t = await serveWebSocket(g.hub, { port: 0, idleTimeoutMs: 10_000 });
                    try {
                        const req = header === 'none' ? `GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n` : upgradeText(target, header);
                        const got = (await ask('http', t.port, [req])).outcome;
                        const expected = header === 'none' ? 'HTTP/1.1 426 Upgrade Required' : header === 'websocket' || header === 'WebSocket' ? 'T0' : '400';
                        holds(got === expected, IDS, () => `a server of its own, ${header} for ${target}: ${got}; the spec: ${expected}, as ws's own server`);
                    } finally {
                        await t.close();
                    }
                    return;
                }
                const opts = decide === 'none' ? {} : { shouldUpgradeCallback: () => decide === 'says yes' };
                const s = (kind === 'http' ? createServer(opts) : (await import('node:https')).createServer({ key: KEY, cert: CERT, ...opts })) as unknown as Server;
                s.on('request', (q: IncomingMessage, r: ServerResponse) => {
                    q.resume();
                    r.end('R');
                });
                if (callerListens) s.on('upgrade', (_q: IncomingMessage, x: Duplex) => void x.end('HTTP/1.1 418 C0\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
                const { port, shut } = await listening(s, kind);
                const callbackBefore = (s as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback;
                const t = await serveWebSocket(g.hub, { server: s, path: '/ws', idleTimeoutMs: 10_000 });
                try {
                    const req = header === 'none' ? `GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n` : upgradeText(target, header);
                    const got = (await ask(kind, port, [req])).outcome;
                    const ws = header === 'websocket' || header === 'WebSocket';
                    // what was there decides what the transports do not take: the caller's callback, or Node's own (yes, with listeners)
                    const before = decide === 'none' ? callerListens : decide === 'says yes';
                    // 1: a WebSocket upgrade for the transport's path is its; 3: without the caller's listeners, a WebSocket upgrade is one (400), anything else a
                    // request; 2: with them, as what was there says, and one for the transport's path that is not WebSocket goes to it by its path (ws: 400)
                    const expected = header === 'none' ? 'R' : ws && target === '/ws' ? 'T0' : !callerListens ? (ws ? '400' : 'R') : !before ? 'R' : target === '/ws' ? '400' : 'C0';
                    holds(got === expected, IDS, () => `${kind}, the caller's shouldUpgradeCallback ${decide}, ${callerListens ? 'an upgrade listener of the caller\'s' : 'no upgrade listener of the caller\'s'}, ${header} for ${target}: ${got}; the spec: ${expected}`);
                } finally {
                    await t.close();
                    holds((s as unknown as { shouldUpgradeCallback: unknown }).shouldUpgradeCallback === callbackBefore, IDS, () => `${kind}: after the last close the server's shouldUpgradeCallback is not what it was; the spec: put back`);
                    await shut();
                }
            }),
        );
    });

    it('REQ-S112 / REQ-S89 / REQ-S98: upgrades emitted by hand with what cannot be looked at, one ws cannot take, an emit that can no longer be replaced, and requests emitted again by the caller: nothing thrown, each reported or served as the spec says', async () => {
        const IDS = 'REQ-S112 / REQ-S89 / REQ-S98';
        type Case = 'url not a string' | 'no socket' | 'url getter throws' | 'connection with getters that throw' | 'given to a WebSocket server before' | 'emit not writable any more' | 'emitted again';
        const UNREADABLE_HEAD = (path: string) => `an upgrade for ${JSON.stringify(path)} could not be looked at or answered (a request or a socket emitted by hand?), and is left alone: `;
        const NOT_AGAIN_HEAD = 'the \'upgrade\' events of this server no longer passed through the transports\' dispatcher, and it could not be put on again (REQ-S89, REQ-S99): ';
        await checkAsync(
            SEED + 9,
            80,
            fc.asyncProperty(
                fc.constantFrom<Case>('url not a string', 'no socket', 'url getter throws', 'connection with getters that throw', 'given to a WebSocket server before', 'emit not writable any more', 'emitted again', 'emitted again'),
                fc.constantFrom<unknown>(5, null, undefined, {}, 'symbol'),
                fc.constantFrom<'now, same server' | 'later, same server' | 'later, the emit from before' | 'another server'>('now, same server', 'later, same server', 'later, the emit from before', 'another server'),
                fc.constantFrom('/api/ws', '/api/zz'),
                async (c, odd, how, target) => {
                    const server = createServer((_q, r) => r.end('R'));
                    // shut() destroys every connection of the server first: an upgrade nobody answered stays open (and the server's close waits for it)
                    const { port, shut } = await listening(server, 'http');
                    const baseEmit = server.emit;
                    const told: string[] = [];
                    const before = new Map(['connection', 'secureConnection', 'request', 'checkContinue', 'checkExpectation'].map((e) => [e, server.listeners(e)]));
                    const t = await serveWebSocket(greeter(0).hub, { server, path: '/ws', idleTimeoutMs: 10_000, onError: (_u, m) => void told.push(m) });
                    const other = createServer();
                    const shutOther = (await listening(other, 'http')).shut;
                    const t2 = await serveWebSocket(greeter(1).hub, { server: other, path: '/ws', idleTimeoutMs: 10_000 });
                    let thrown = 'nothing';
                    const emit = (...a: unknown[]): unknown => {
                        try {
                            return (server.emit as (...x: unknown[]) => unknown)(...a);
                        } catch (e) {
                            thrown = String(e);
                            return 'threw';
                        }
                    };
                    const where = (): string => `${c}${c === 'url not a string' ? ` (${show(String(odd))})` : c === 'emitted again' ? ` (${how}, ${target})` : ''}: thrown ${thrown}; told ${show(told, 900)}`;
                    try {
                        if (c === 'url not a string') {
                            // REQ-S112 point 5: its path is '': a path nobody serves, answered 400
                            const s = fakeSocket();
                            emit('upgrade', { url: odd === 'symbol' ? Symbol('x') : odd, headers: {} }, s, Buffer.alloc(0));
                            await new Promise((r) => setImmediate(r));
                            holds(thrown === 'nothing' && firstWritten(s) === 'HTTP/1.1 400 Bad Request' && told.length === 0, IDS, () => `${where()}; written ${show(s.written)}; the spec: no path, answered 400, nobody told`);
                        } else if (c === 'no socket') {
                            // REQ-S112 point 1 (R11SB-4): no on, once, end, destroy: taken
                            const sock = odd === null || odd === undefined ? odd : odd === 5 ? [] : odd === 'symbol' ? Object.create(null) : { on: () => {} };
                            emit('upgrade', { url: '/ws', headers: {} }, sock, Buffer.alloc(0));
                            await new Promise((r) => setImmediate(r));
                            holds(thrown === 'nothing' && show(told) === show([TAKEN('/ws')]), IDS, () => `${where()}; the spec: taken (it is no socket), told once, nothing thrown`);
                        } else if (c === 'url getter throws') {
                            const req = {
                                headers: {},
                                get url(): string {
                                    throw new Error('the url getter');
                                },
                            };
                            emit('upgrade', req, fakeSocket(), Buffer.alloc(0));
                            await new Promise((r) => setImmediate(r));
                            holds(thrown === 'nothing' && told.length === 1 && told[0]!.startsWith(UNREADABLE_HEAD('')), IDS, () => `${where()}; the spec: told it could not be looked at (REQ-S112 point 6), nothing thrown`);
                        } else if (c === 'connection with getters that throw') {
                            // the dispatcher's own listeners (Node's own 'connection' listener reads the socket too: not called here)
                            const sock = new Proxy({}, { get: () => { throw new Error('a getter'); } });
                            const mine = (e: string) => server.listeners(e).filter((f) => !before.get(e)!.includes(f));
                            for (const e of ['connection', 'secureConnection', 'request', 'checkContinue', 'checkExpectation']) {
                                for (const f of mine(e)) {
                                    try {
                                        (f as (...a: unknown[]) => void)(sock, sock);
                                        if (e === 'connection' || e === 'secureConnection') (f as (...a: unknown[]) => void)(odd);
                                    } catch (x) {
                                        thrown = `${e}: ${String(x)}`;
                                    }
                                }
                            }
                            await new Promise((r) => setImmediate(r));
                            holds(thrown === 'nothing', IDS, () => `${where()}; the spec: the dispatcher's listeners of the connections and the requests throw nothing, whatever they are given (REQ-S112 point 6)`);
                        } else if (c === 'given to a WebSocket server before') {
                            // a stream another WebSocket server took (nothing written that it counts): ws throws at the second handleUpgrade
                            const d = new DuplexStream({ read() {}, write(_c, _e, cb) { cb(); } }) as DuplexStream & { setTimeout(): void; setNoDelay(): void };
                            d.setTimeout = () => {};
                            d.setNoDelay = () => {};
                            const req = { method: 'GET', url: '/ws', headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } };
                            const theirs = new WebSocketServer({ noServer: true });
                            theirs.handleUpgrade(req as never, d, Buffer.alloc(0), () => {});
                            emit('upgrade', req, d, Buffer.alloc(0));
                            await new Promise((r) => setImmediate(r));
                            theirs.close();
                            holds(thrown === 'nothing' && told.length === 1 && told[0]!.startsWith('an upgrade for "/ws" could not be handed to the WebSocket server, and is left alone: ') && told[0]!.endsWith(' (REQ-S112)'), IDS, () => `${where()}; the spec: what ws throws is told, nothing thrown (REQ-S112 point 2)`);
                        } else if (c === 'emit not writable any more') {
                            Object.defineProperty(server, 'emit', { value: baseEmit, writable: false, configurable: true });
                            const s = fakeSocket();
                            emit('upgrade', { url: '/other', headers: {} }, s, Buffer.alloc(0));
                            await new Promise((r) => setImmediate(r));
                            holds(thrown === 'nothing' && told.length === 1 && told[0]!.startsWith(NOT_AGAIN_HEAD), IDS, () => `${where()}; the spec: told it could not be put on again (REQ-S112 point 4, REQ-S99), nothing thrown`);
                            holds(firstWritten(s) === 'HTTP/1.1 400 Bad Request', IDS, () => `${where()}; written ${show(s.written)}; the spec: nobody else listening, the dispatcher answers it 400 at the next turn`);
                        } else {
                            // REQ-S98: the caller takes /api off and emits the request again: dispatched again, from the top
                            server.once('upgrade', (req: IncomingMessage, sock: Duplex, head: Buffer) => {
                                const again = () => {
                                    req.url = (req.url ?? '').slice(4);
                                    if (how === 'another server') other.emit('upgrade', req, sock, head);
                                    else if (how === 'later, the emit from before') Reflect.apply(baseEmit, server, ['upgrade', req, sock, head]);
                                    else server.emit('upgrade', req, sock, head);
                                };
                                if (how === 'now, same server') again();
                                else setImmediate(again);
                            });
                            const got = (await ask('http', port, [upgradeText(target)])).outcome;
                            const expected = target === '/api/ws' ? (how === 'another server' ? 'T1' : 'T0') : how === 'another server' ? '400' : '400';
                            holds(got === expected, IDS, () => `${where()}: the request got ${got}; the spec: ${expected} (emitted again, it is dispatched again)`);
                        }
                    } finally {
                        if (c === 'emit not writable any more') delete (server as unknown as Record<string, unknown>).emit;
                        await t.close();
                        await t2.close();
                        await shut();
                        await shutOther();
                    }
                },
            ),
        );
    });
});
