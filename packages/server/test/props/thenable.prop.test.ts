/**
 * Family thenable (R5SA-5, R10SB-1, R11SA-2): what a caller's function returns, when it may be a thenable, is observed
 * by one rule, and never leaves a rejection nobody handles.
 *
 * - REQ-S30, REQ-S111, REQ-S74: `onNotice` (a load that makes a new log tells it), `verify` (an upgrade), the
 *   transport's `onError` (an upgrade it cannot look at), the hub's `onError` (an `authenticate` that throws) and
 *   `room.clientId` (a hello) return a value of one of eighteen shapes (promises and thenables that fulfil or reject, now,
 *   later or never; `async` `then`; a `then` that returns a rejected promise, throws, or is a getter that throws; a
 *   rejected promise of another realm, of a subclass, with an own `then` or `then` getter that throws; a thenable that
 *   calls back twice or fulfils with a rejected promise): the function is called, the call it came from goes on as
 *   without it (the load resolves), no rejection is left unhandled, and the failures of the value that the rule counts
 *   (a rejection, what reading or calling `then` throws, what the value it fulfils with fails with) are told to the hub's
 *   `onError` for `clientId`, once each, and only those.
 *
 * Generated: the shape, the observer, the moment the value settles.
 */
import { afterAll, beforeAll, describe, it } from 'vitest';
import fc from 'fast-check';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { OT_VERSION } from '@univer-collab/ot';
import { book } from '../../../ot/test/helpers';
import { FileStorage, Hub, MemoryStorage, serveWebSocket } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { snapOf } from './storage-world';
import { withDir } from './tmp';

const SEED = propsSeed(20270115);

/** rejections nobody handled, seen while the property runs */
const unhandled: unknown[] = [];
const seen = (reason: unknown): void => void unhandled.push(reason);
beforeAll(() => void process.on('unhandledRejection', seen));
afterAll(() => void process.off('unhandledRejection', seen));

const turns = async (ms: number): Promise<void> => {
    await new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

type Shape =
    | 'fulfils-later'
    | 'fulfils-now'
    | 'rejects-later'
    | 'rejects-now'
    | 'rejected-promise'
    | 'async-function'
    | 'async-then'
    | 'then-returns-rejected'
    | 'then-throws'
    | 'then-getter-throws'
    | 'fulfils-with-rejected'
    | 'promise-own-then-throws'
    | 'promise-then-getter-throws'
    | 'other-realm'
    | 'subclass'
    | 'calls-back-twice'
    | 'never'
    | 'plain-value';
const SHAPES: Shape[] = ['fulfils-later', 'fulfils-now', 'rejects-later', 'rejects-now', 'rejected-promise', 'async-function', 'async-then', 'then-returns-rejected', 'then-throws', 'then-getter-throws', 'fulfils-with-rejected', 'promise-own-then-throws', 'promise-then-getter-throws', 'other-realm', 'subclass', 'calls-back-twice', 'never', 'plain-value'];
/** the shapes whose outcome the rule (05 REQ-P57, 06 REQ-S30) counts as a failure */
const FAILS = new Set<Shape>(['rejects-later', 'rejects-now', 'rejected-promise', 'async-function', 'then-throws', 'then-getter-throws', 'fulfils-with-rejected', 'promise-own-then-throws', 'promise-then-getter-throws', 'other-realm', 'subclass', 'calls-back-twice']);

class SubPromise<T> extends Promise<T> {}

/** A fresh value of `shape` (made when the observer is called: a rejected promise made earlier would be nobody's). */
function valueOf(shape: Shape): unknown {
    const e = new Error(`the ${shape} value failed`);
    switch (shape) {
        case 'fulfils-later':
            return { then: (ok: (v: unknown) => void) => void setTimeout(() => ok(1), 1) };
        case 'fulfils-now':
            return { then: (ok: (v: unknown) => void) => ok(1) };
        case 'rejects-later':
            return { then: (_ok: unknown, no: (e: unknown) => void) => void setTimeout(() => no(e), 1) };
        case 'rejects-now':
            return { then: (_ok: unknown, no: (e: unknown) => void) => no(e) };
        case 'rejected-promise':
            return Promise.reject(e);
        case 'async-function':
            return (async () => {
                throw e;
            })();
        case 'async-then':
            return {
                async then() {
                    throw e;
                },
            };
        case 'then-returns-rejected':
            return { then: () => Promise.reject(e) };
        case 'then-throws':
            return {
                then() {
                    throw e;
                },
            };
        case 'then-getter-throws':
            return {
                get then(): unknown {
                    throw e;
                },
            };
        case 'fulfils-with-rejected':
            return { then: (ok: (v: unknown) => void) => ok(Promise.reject(e)) };
        case 'promise-own-then-throws':
            return Object.assign(Promise.reject(e), {
                then() {
                    throw new Error('its own then');
                },
            });
        case 'promise-then-getter-throws': {
            const p = Promise.reject(e);
            Object.defineProperty(p, 'then', {
                get() {
                    throw new Error('its then getter');
                },
            });
            return p;
        }
        case 'other-realm':
            return runInNewContext('Promise.reject(new Error("another realm"))') as unknown;
        case 'subclass':
            return SubPromise.reject(e);
        case 'calls-back-twice':
            return {
                then: (ok: (v: unknown) => void, no: (e: unknown) => void) => {
                    no(e);
                    ok(1);
                    no(e);
                },
            };
        case 'never':
            return { then: () => {} };
        case 'plain-value':
            return 'a value';
    }
}

const hello = (unit: string): string => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit, key: 'k' });
/** a connection to the hub, by hand: what it is sent */
function connect(hub: Hub): { sent: string[]; peer: { message(text: string): Promise<void> | void } } {
    const sent: string[] = [];
    const peer = hub.accept({ send: (raw: string) => void sent.push(raw), close: () => {} }) as unknown as { message(text: string): Promise<void> | void };
    return { sent, peer };
}

describe('thenable: what a caller\'s function returns is observed by one rule', () => {
    it('REQ-S30 / REQ-S111 / REQ-S74: no rejection is left unhandled, the call goes on, and clientId\'s failures are told once', async () => {
        const IDS = 'REQ-S30 / REQ-S111 / REQ-S74';
        type Observer = 'onNotice' | 'verify' | 'transport-onError' | 'hub-onError' | 'clientId';
        await checkAsync(
            SEED,
            150,
            fc.asyncProperty(fc.constantFrom(...SHAPES), fc.constantFrom<Observer>('onNotice', 'verify', 'transport-onError', 'hub-onError', 'clientId', 'clientId'), async (shape, observer) =>
                withDir('thenable', async (top) => {
                    unhandled.length = 0;
                    let called = 0;
                    const give = (): unknown => {
                        called++;
                        return valueOf(shape);
                    };
                    const told: string[] = [];
                    let outcome = '';
                    if (observer === 'onNotice') {
                        const root = join(top, 'data');
                        const s = new FileStorage(root, { fsync: false, onNotice: () => give() });
                        await s.create('d', JSON.parse(snapOf(0, 'd')));
                        s.close();
                        // a log taken away: the next load makes a new one, and tells (06 REQ-S27 step 3)
                        rmSync(join(root, 'd', 'log.jsonl'));
                        const t = new FileStorage(root, { fsync: false, onNotice: () => give() });
                        outcome = await t.load('d').then(
                            (v) => (v === null ? 'null' : 'loaded'),
                            (e: Error) => `failed ${e.message}`,
                        );
                        t.close();
                        holds(outcome === 'loaded', IDS, () => `onNotice returning ${shape}: the load ${outcome}; the spec: loaded (the value is not awaited)`);
                    } else if (observer === 'verify') {
                        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 2, 2) });
                        const t = await serveWebSocket(hub, { verify: () => give() as never });
                        try {
                            const c = new WebSocket(`ws://127.0.0.1:${t.port}/`);
                            outcome = await new Promise<string>((resolve) => {
                                c.on('error', () => resolve('error'));
                                c.on('unexpected-response', (_q, res) => resolve(`refused ${res.statusCode}`));
                                c.on('open', () => resolve('open'));
                            });
                            c.terminate();
                        } finally {
                            await t.close();
                        }
                        holds(outcome === 'refused 401', IDS, () => `verify returning ${shape}: ${outcome}; the spec: refused with 401 (only true lets in)`);
                    } else if (observer === 'transport-onError') {
                        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 2, 2) });
                        const http = createServer();
                        const t = await serveWebSocket(hub, { server: http, path: '/ws', onError: (_u, m) => (told.push(m), give()) as never });
                        // an upgrade emitted by hand, with no socket: it cannot be answered, and onError is told (REQ-S112)
                        http.emit('upgrade', { url: '/ws', headers: {} }, null, Buffer.alloc(0));
                        await t.close();
                    } else if (observer === 'hub-onError') {
                        const hub = new Hub({
                            storage: new MemoryStorage(),
                            create: () => book(1, 2, 2),
                            authenticate: () => {
                                throw new Error('no authentication');
                            },
                            onError: (_u, m) => (told.push(m), give()) as never,
                        });
                        const { peer } = connect(hub);
                        await peer.message(hello('doc'));
                    } else {
                        const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 2, 2), onError: (_u, m) => void told.push(m), room: { clientId: () => give() as never } });
                        const { peer } = connect(hub);
                        await peer.message(hello('doc'));
                    }
                    await turns(10);
                    const where = (): string => `${observer} returning ${shape}: called ${called} times; ${outcome ? `${outcome}; ` : ''}told ${show(told, 600)}; unhandled ${show(unhandled.map((u) => (u instanceof Error ? u.message : String(u))))}`;
                    holds(called >= 1, IDS, () => `${where()}; the spec: the function is called`);
                    holds(unhandled.length === 0, IDS, () => `${where()}; the spec: no rejection left unhandled`);
                    if (observer === 'clientId') {
                        const rejected = told.filter((m) => m.startsWith('clientId returned a promise that was rejected: '));
                        holds(rejected.length === (FAILS.has(shape) ? 1 : 0), IDS, () => `${where()}; the spec: ${FAILS.has(shape) ? 'its failure told to onError, once' : 'no rejection told'}`);
                    }
                }),
            ),
        );
    });
});
