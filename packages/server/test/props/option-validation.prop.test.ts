/**
 * Family option-validation (R4S-4, R6SB-2, R6SB-4, R8S-QB3, R12SB-4, R13S-QB4, R14SB-3, R15S-QB3): the options of
 * `FileStorage` and of `serveWebSocket` are checked before anything is made, and read once.
 *
 * - REQ-S55: `new FileStorage(root, opts)`: options that are no object (null, a number, a string, a boolean, a function, a
 *   symbol, a bigint) are a TypeError that says what they are; a numeric option that is not of its kind (§6's table: a
 *   whole number from 0 to 2^53 − 1 or Infinity; `chunkBytes` from 1 to 2^30; `maxRemembered` from 1) is a RangeError
 *   naming it, an `onNotice` that is no function a TypeError; whichever is thrown, the root is not made. Anything else
 *   makes the storage, and the root.
 * - REQ-S158: each option is read once, when the storage is made (getters that answer otherwise later, the object
 *   changed afterwards change nothing): `fsync` is off only when it is `false`; notices go to the `onNotice` read then,
 *   called as a plain function (`this` undefined).
 * - REQ-S55: `serveWebSocket(hub, opts)`: options that are no object, a host that is empty or no string, a path that no
 *   request can have, a `verify` or `onError` that is no function, a `server` without one of the functions the transport
 *   calls, a numeric option out of its range: thrown synchronously, of the kind and with the message §7 gives, and nothing
 *   is put on the server given (no listener, no `emit`, none of a stub's functions called) or listened on.
 * - REQ-S158, REQ-S69: the hub's `maxFrameChars` is read once, when the transport is made.
 *
 * Generated: option objects with every option absent, valid or one of many invalid values (numbers at and past each
 * bound, fractions, NaN, infinities, strings, null, booleans, objects, arrays, functions, symbols, bigints), and option
 * values that are no object; getters whose later answers differ, objects changed after the storage is made, `fsync`
 * values of every kind; servers of the transport's own, HTTP servers, stubs missing one function, and values that are
 * no server; hubs whose `maxFrameChars` answers otherwise at each read.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { createServer, type Server as HttpServer } from 'node:http';
import { join } from 'node:path';
import { FileStorage, serveWebSocket, type Hub } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { entryOf } from './storage-shapes';
import { resetWorld, W } from './fsworld';
import { snapOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270113);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
/** A value as the messages show it, for the record of a counterexample (symbols and bigints are not JSON). */
const told = (x: unknown): string => (typeof x === 'symbol' || typeof x === 'bigint' ? String(x) : typeof x === 'function' ? 'a function' : show(x, 120));

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const whole = (v: unknown, lo: number, hi: number): boolean => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/** 06 §6's table: what each numeric option of FileStorage may be. */
const STORAGE_NUMBERS: Record<string, (v: unknown) => boolean> = {
    keepTail: (v) => whole(v, 0, MAX_SAFE) || v === Number.POSITIVE_INFINITY,
    keepTailBytes: (v) => whole(v, 0, MAX_SAFE) || v === Number.POSITIVE_INFINITY,
    compactAboveBytes: (v) => whole(v, 0, MAX_SAFE) || v === Number.POSITIVE_INFINITY,
    chunkBytes: (v) => whole(v, 1, 2 ** 30),
    maxRemembered: (v) => whole(v, 1, MAX_SAFE) || v === Number.POSITIVE_INFINITY,
};

const oddValues = fc.constantFrom<unknown>(Number.NaN, Number.NEGATIVE_INFINITY, -1, -0.5, 0.5, 1.5, 2 ** 53, 2 ** 60, 1e15 + 0.5, 1e300, -0, Number.MIN_VALUE, '1', '', null, true, false, {}, [], [1], () => 1, 10n, Symbol('v'));
const numberValue = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom<unknown>(undefined, 0, 1, 2, 7, 1024, 2 ** 30, 2 ** 30 + 1, MAX_SAFE, 1e15, Number.POSITIVE_INFINITY) },
    { weight: 3, arbitrary: oddValues },
    { weight: 1, arbitrary: fc.oneof(fc.integer({ min: -3, max: 2 ** 31 }), fc.double()) },
);
const fnValue = (weightOk: number): fc.Arbitrary<unknown> =>
    fc.oneof(
        { weight: weightOk, arbitrary: fc.constantFrom<unknown>(undefined, () => {}, function named() {}) },
        { weight: 1, arbitrary: fc.constantFrom<unknown>(null, false, 0, '', 'x', 1, true, {}, [], Symbol('f')) },
    );
const notObjects = fc.constantFrom<unknown>(null, 0, 5, Number.NaN, 'x', '', true, false, () => ({}), Symbol('o'), 5n);

describe('option-validation: options checked before anything is made, and read once', () => {
    it('REQ-S55: FileStorage refuses options that are no object, and numeric options not of their kind, before the root is made', async () => {
        const IDS = 'REQ-S55';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED,
            400,
            fc.asyncProperty(
                fc.oneof(
                    { weight: 2, arbitrary: notObjects },
                    { weight: 1, arbitrary: fc.constantFrom<unknown>(undefined, []) },
                    { weight: 10, arbitrary: fc.record({ keepTail: numberValue, keepTailBytes: numberValue, compactAboveBytes: numberValue, chunkBytes: numberValue, maxRemembered: numberValue, onNotice: fnValue(6), fsync: fc.constantFrom<unknown>(true, false, 0, '', null, 'no') }, { requiredKeys: [] }) },
                ),
                async (opts) =>
                    withDir('options', (top) => {
                        const root = join(top, 'r', 'oot');
                        // what the spec makes of them: nothing wrong, or the failures that may be thrown (one of them is)
                        const wrong: { kind: string; head: string }[] = [];
                        if (opts !== undefined && (typeof opts !== 'object' || opts === null)) wrong.push({ kind: 'TypeError', head: `FileStorage: the options must be an object, got ${opts === null ? 'null' : typeof opts}` });
                        else if (opts !== undefined) {
                            const o = opts as Record<string, unknown>;
                            for (const [name, ok] of Object.entries(STORAGE_NUMBERS)) if (o[name] !== undefined && !ok(o[name])) wrong.push({ kind: 'RangeError', head: `FileStorage: ${name} must be ` });
                            if (o.onNotice !== undefined && typeof o.onNotice !== 'function') wrong.push({ kind: 'TypeError', head: 'FileStorage: onNotice must be a function' });
                        }
                        let made: FileStorage | undefined;
                        let thrown: unknown;
                        try {
                            made = new FileStorage(root, opts as never);
                        } catch (e) {
                            thrown = e;
                        }
                        made?.close();
                        const where = (): string => `options ${opts !== null && typeof opts === 'object' && !Array.isArray(opts) ? show(Object.fromEntries(Object.entries(opts).map(([k, v]) => [k, told(v)]))) : told(opts)}: ${thrown === undefined ? 'made' : `${(thrown as Error)?.constructor?.name}: ${(thrown as Error)?.message}`}; the spec: ${wrong.length ? show(wrong) : 'made'}`;
                        tally.set(wrong.length ? `refused ${wrong[0]!.kind}` : 'made', (tally.get(wrong.length ? `refused ${wrong[0]!.kind}` : 'made') ?? 0) + 1);
                        if (wrong.length === 0) {
                            holds(made !== undefined, IDS, where);
                            holds(W.real.existsSync(root), IDS, () => `${where()}; the root is not made`);
                            return;
                        }
                        const e = thrown as Error | undefined;
                        holds(e !== undefined && wrong.some((w) => e.constructor?.name === w.kind && (w.kind === 'TypeError' && w.head.startsWith('FileStorage: the options') ? e.message === w.head : e.message.startsWith(w.head))), IDS, where);
                        holds(!W.real.existsSync(join(top, 'r')), IDS, () => `${where()}; the root was made`);
                    }),
            ),
        );
        coverage(['made', 'refused RangeError', 'refused TypeError'].every((k) => (tally.get(k) ?? 0) > 40), 'generator', () => show([...tally]));
    });

    it('REQ-S158: each option of FileStorage is read once, when it is made; fsync is off only when false; onNotice is called as a function', async () => {
        const IDS = 'REQ-S158';
        type How = 'absent' | 'plain' | 'getter';
        const how = fc.constantFrom<How>('absent', 'plain', 'getter', 'getter');
        await checkAsync(
            SEED + 1,
            150,
            fc.asyncProperty(
                fc.record({
                    fsync: fc.tuple(how, fc.constantFrom<unknown>(false, true, 0, '', null, Number.NaN, 'no', 1, {}), fc.constantFrom<unknown>(false, true)),
                    keepTail: fc.tuple(how, fc.constantFrom(1, 2, Number.POSITIVE_INFINITY), fc.constantFrom(0, 5)),
                    keepTailBytes: fc.tuple(how, fc.constantFrom(64, 4096, Number.POSITIVE_INFINITY), fc.constantFrom(0, 1)),
                    compactAboveBytes: fc.tuple(how, fc.constantFrom(0, 100, Number.POSITIVE_INFINITY), fc.constantFrom(0, Number.POSITIVE_INFINITY)),
                    chunkBytes: fc.tuple(how, fc.constantFrom(1, 7, 4096), fc.constantFrom(2, 1 << 20)),
                    maxRemembered: fc.tuple(how, fc.constantFrom(1, 2, Number.POSITIVE_INFINITY), fc.constantFrom(1, 3)),
                    notice: how,
                }),
                fc.boolean(),
                async (o, changeAfter) =>
                    withDir('read-once', async (top) => {
                        const reads = new Map<string, number>();
                        const calls: { by: string; self: unknown; message: string }[] = [];
                        const first = function (this: unknown, _u: string, m: string): void {
                            calls.push({ by: 'first', self: this, message: m });
                        };
                        const later = function (this: unknown, _u: string, m: string): void {
                            calls.push({ by: 'later', self: this, message: m });
                        };
                        const opts: Record<string, unknown> = {};
                        const put = (name: string, h: How, v1: unknown, v2: unknown): void => {
                            if (h === 'plain') opts[name] = v1;
                            if (h === 'getter') {
                                Object.defineProperty(opts, name, {
                                    enumerable: true,
                                    configurable: true,
                                    get: () => {
                                        const n = (reads.get(name) ?? 0) + 1;
                                        reads.set(name, n);
                                        return n === 1 ? v1 : v2;
                                    },
                                });
                            }
                        };
                        for (const name of ['fsync', 'keepTail', 'keepTailBytes', 'compactAboveBytes', 'chunkBytes', 'maxRemembered'] as const) put(name, o[name][0], o[name][1], o[name][2]);
                        put('onNotice', o.notice, first, later);
                        const storage = new FileStorage(join(top, 'data'), opts as never);
                        const atMaking = new Map(reads);
                        // what is done to the object afterwards changes nothing
                        if (changeAfter) {
                            const plain = (h: How): boolean => h !== 'getter';
                            if (plain(o.fsync[0])) opts.fsync = o.fsync[1] !== false ? false : true;
                            if (plain(o.notice)) opts.onNotice = later;
                            for (const name of ['keepTail', 'keepTailBytes', 'compactAboveBytes'] as const) if (plain(o[name][0])) opts[name] = 0;
                            if (plain(o.chunkBytes[0])) opts.chunkBytes = 1;
                            if (plain(o.maxRemembered[0])) opts.maxRemembered = 1;
                        }
                        let fsyncs = 0;
                        W.on = true;
                        W.hook = (x) => {
                            if (x.when === 'at' && x.call === 'fsync') fsyncs++;
                            return null;
                        };
                        await storage.create('d', JSON.parse(snapOf(0, 'd')));
                        for (let r = 1; r <= 3; r++) await storage.append('d', entryOf(r, body));
                        await storage.saveSnapshot('d', JSON.parse(snapOf(3, 'e')));
                        // a log taken away: the next load makes a new one and tells (06 REQ-S27 step 3)
                        W.real.rmSync(join(top, 'data', 'd', 'log.jsonl'));
                        const loaded = await storage.load('d');
                        W.on = false;
                        W.hook = null;
                        storage.close();
                        const fsyncFirst = o.fsync[0] === 'absent' ? undefined : o.fsync[1];
                        const where = (): string => `${show(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) ? v.map(told) : v])))}${changeAfter ? ', changed after' : ''}: read when made ${show([...atMaking])}, in all ${show([...reads])}; ${fsyncs} fsyncs; notices ${show(calls.map((c) => `${c.by}${c.self === undefined ? '' : ' (with this)'}`))}`;
                        holds(loaded !== null, IDS, where);
                        for (const [name, n] of reads) {
                            holds(atMaking.get(name) === 1, IDS, () => `${where()}; the spec: ${name} read once when the storage is made`);
                            holds(n === 1, IDS, () => `${where()}; the spec: ${name} not read again afterwards`);
                        }
                        // only false turns fsync off
                        holds(fsyncFirst === false ? fsyncs === 0 : fsyncs > 0, IDS, () => `${where()}; the spec: fsync ${fsyncFirst === false ? 'off' : 'on'}`);
                        if (o.notice === 'absent') holds(calls.length === 0, IDS, where);
                        else holds(calls.length > 0 && calls.every((c) => c.by === 'first' && c.self === undefined), IDS, () => `${where()}; the spec: every notice to the onNotice read when the storage was made, called as a function`);
                    }),
            ),
        );
    });

    it('REQ-S55: serveWebSocket refuses what it cannot use, synchronously, before anything is put on a server or listened on', async () => {
        const IDS = 'REQ-S55';
        type ServerKind = 'none' | 'http' | 'null' | 'number' | 'string' | 'empty-object' | 'missing-on' | 'missing-off' | 'missing-prependListener' | 'missing-listenerCount' | 'missing-emit' | 'missing-address';
        const FUNCTIONS = ['on', 'off', 'prependListener', 'listenerCount', 'emit', 'address'];
        const EVENTS = ['upgrade', 'request', 'connection', 'listening', 'close', 'error', 'clientError', 'checkContinue', 'checkExpectation'];
        const hub = { maxFrameChars: 1000, accept: () => ({ message: async () => {}, closed: () => {} }) } as unknown as Hub;
        const tally = new Map<string, number>();
        const numberIn = (lo: number, hi: number) => fc.oneof({ weight: 8, arbitrary: fc.constant<unknown>(undefined) }, { weight: 4, arbitrary: fc.constantFrom<unknown>(lo, hi, lo + 1) }, { weight: 1, arbitrary: fc.constantFrom<unknown>(lo - 1, hi + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, true, {}) });
        await checkAsync(
            SEED + 2,
            400,
            fc.asyncProperty(
                fc.oneof(
                    { weight: 1, arbitrary: notObjects.map((v) => ({ not: v })) },
                    {
                        weight: 8,
                        arbitrary: fc.record({
                            host: fc.oneof({ weight: 10, arbitrary: fc.constantFrom<unknown>(undefined, '127.0.0.1', 'localhost') }, { weight: 1, arbitrary: fc.constantFrom<unknown>('', 0, 1, null, true, false, {}, [], ['127.0.0.1'], Symbol('h'), 5n) }),
                            path: fc.oneof({ weight: 10, arbitrary: fc.constantFrom<unknown>(undefined, '', '/', '/ws', '/a/b', '/ws/', '/é') }, { weight: 1, arbitrary: fc.constantFrom<unknown>('ws', '/ws?x=1', '?', '*', '/a?', 5, null, true, {}, ['/ws'], Symbol('p')) }),
                            verify: fnValue(15),
                            onError: fnValue(15),
                            server: fc.oneof({ weight: 15, arbitrary: fc.constantFrom<ServerKind>('none', 'http') }, { weight: 2, arbitrary: fc.constantFrom<ServerKind>('null', 'number', 'string', 'empty-object', 'missing-on', 'missing-off', 'missing-prependListener', 'missing-listenerCount', 'missing-emit', 'missing-address') }),
                            port: fc.oneof({ weight: 12, arbitrary: fc.constantFrom<unknown>(undefined, 0) }, { weight: 1, arbitrary: fc.constantFrom<unknown>(-1, 1.5, 65_536, Number.NaN, '80', null) }),
                            maxPayload: numberIn(1, 2 ** 31 - 1),
                            idleTimeoutMs: numberIn(1, 2 ** 31 - 1),
                            maxBufferedBytes: numberIn(0, MAX_SAFE),
                        }),
                    },
                ),
                async (g) => {
                    let opts: unknown;
                    let server: HttpServer | undefined;
                    const stubCalls: string[] = [];
                    const wrong: { kind: string; head: string }[] = [];
                    let kind: ServerKind = 'none';
                    if ('not' in g) {
                        opts = g.not;
                        wrong.push({ kind: 'TypeError', head: 'serveWebSocket: the options must be an object' });
                    } else {
                        kind = g.server;
                        const hostOk = g.host === undefined || g.host === '127.0.0.1' || g.host === 'localhost';
                        const portOk = g.port === undefined || g.port === 0;
                        // a transport of its own listens only on this machine, and on a port the system picks: anything else goes with a server given
                        if (kind === 'none' && (!hostOk || !portOk)) kind = 'http';
                        const o: Record<string, unknown> = { ...g };
                        delete o.server;
                        if (kind === 'http') server = createServer();
                        if (kind !== 'none') {
                            if (kind === 'http') o.server = server;
                            else if (kind === 'null') o.server = null;
                            else if (kind === 'number') o.server = 80;
                            else if (kind === 'string') o.server = 'server';
                            else if (kind === 'empty-object') o.server = {};
                            else {
                                const stub: Record<string, unknown> = {};
                                for (const f of FUNCTIONS) if (`missing-${f}` !== kind) stub[f] = (...a: unknown[]) => void stubCalls.push(`${f}(${a.map((x) => (typeof x === 'string' ? x : typeof x)).join(', ')})`);
                                o.server = stub;
                            }
                        }
                        opts = o;
                        if (g.host !== undefined && (typeof g.host !== 'string' || g.host === '')) wrong.push({ kind: 'RangeError', head: 'serveWebSocket: host must be ' });
                        if (!(g.path === undefined || g.path === '' || (typeof g.path === 'string' && g.path.startsWith('/') && !g.path.includes('?')))) wrong.push({ kind: 'RangeError', head: 'serveWebSocket: path must be a string that begins with / and has no ?, got ' });
                        if (g.verify !== undefined && typeof g.verify !== 'function') wrong.push({ kind: 'TypeError', head: 'serveWebSocket: verify must be a function, got ' });
                        if (g.onError !== undefined && typeof g.onError !== 'function') wrong.push({ kind: 'TypeError', head: 'serveWebSocket: onError must be a function' });
                        if (kind !== 'none' && kind !== 'http') wrong.push({ kind: 'TypeError', head: 'serveWebSocket: server must be an HTTP server' });
                        if (!(g.port === undefined || whole(g.port, 0, 65_535))) wrong.push({ kind: 'RangeError', head: 'serveWebSocket: port must be ' });
                        if (!(g.maxPayload === undefined || whole(g.maxPayload, 1, 2 ** 31 - 1))) wrong.push({ kind: 'RangeError', head: 'serveWebSocket: maxPayload must be ' });
                        if (!(g.idleTimeoutMs === undefined || whole(g.idleTimeoutMs, 1, 2 ** 31 - 1))) wrong.push({ kind: 'RangeError', head: 'serveWebSocket: idleTimeoutMs must be ' });
                        if (!(g.maxBufferedBytes === undefined || whole(g.maxBufferedBytes, 0, MAX_SAFE))) wrong.push({ kind: 'RangeError', head: 'serveWebSocket: maxBufferedBytes must be ' });
                    }
                    const listening = (): number => process.getActiveResourcesInfo().filter((x) => x === 'TCPServerWrap').length;
                    const emitBefore = server?.emit;
                    const counts = (): string => (server === undefined ? '' : show([EVENTS.map((e) => server!.listenerCount(e)), server.emit === emitBefore]));
                    const listenersBefore = counts();
                    const listeningBefore = listening();
                    let thrown: unknown;
                    let made: Promise<{ close(): Promise<void> }> | undefined;
                    try {
                        made = serveWebSocket(hub, opts as never);
                    } catch (e) {
                        thrown = e;
                    }
                    const listenersAfter = counts();
                    const listeningAfter = listening();
                    let handle: { close(): Promise<void> } | undefined;
                    let rejected: unknown;
                    if (made !== undefined) {
                        try {
                            handle = await made;
                        } catch (e) {
                            rejected = e;
                        }
                    }
                    await handle?.close();
                    const where = (): string => `options ${'not' in g ? told(g.not) : show(Object.fromEntries(Object.entries(g).map(([k, v]) => [k, told(v)])))} (server ${kind}): ${thrown !== undefined ? `threw ${(thrown as Error)?.constructor?.name}: ${(thrown as Error)?.message}` : rejected !== undefined ? `rejected ${(rejected as Error)?.message}` : 'made'}; the spec: ${wrong.length ? show(wrong) : 'made'}`;
                    tally.set(wrong.length ? 'refused' : 'made', (tally.get(wrong.length ? 'refused' : 'made') ?? 0) + 1);
                    if (wrong.length === 0) {
                        holds(handle !== undefined, IDS, where);
                        return;
                    }
                    const e = thrown as Error | undefined;
                    holds(e !== undefined && wrong.some((w) => e.constructor?.name === w.kind && e.message.startsWith(w.head)), IDS, () => `${where()}; the spec: one of these, thrown synchronously`);
                    holds(stubCalls.length === 0, IDS, () => `${where()}; called on the server given: ${show(stubCalls)}`);
                    holds(listenersAfter === listenersBefore, IDS, () => `${where()}; the server's listeners went from ${listenersBefore} to ${listenersAfter}`);
                    holds(listeningAfter === listeningBefore, IDS, () => `${where()}; a server was made to listen`);
                },
            ),
        );
        coverage(['made', 'refused'].every((k) => (tally.get(k) ?? 0) > 60), 'generator', () => show([...tally]));
    });

    it('REQ-S158 / REQ-S69: the hub\'s maxFrameChars is read once, when the transport is made', async () => {
        const IDS = 'REQ-S158 / REQ-S69';
        await checkAsync(
            SEED + 3,
            40,
            fc.asyncProperty(fc.array(fc.constantFrom<number | undefined>(undefined, 1, 100, 1000, 2 ** 20), { minLength: 2, maxLength: 4 }), fc.constantFrom<unknown>(undefined, 1, 4096, 2 ** 31 - 1), fc.boolean(), async (answers, maxPayload, given) => {
                let reads = 0;
                const hub = {
                    get maxFrameChars() {
                        return answers[Math.min(reads++, answers.length - 1)];
                    },
                    accept: () => ({ message: async () => {}, closed: () => {} }),
                } as unknown as Hub;
                const server = given ? createServer() : undefined;
                const t = await serveWebSocket(hub, { ...(server ? { server } : { port: 0 }), ...(maxPayload === undefined ? {} : { maxPayload: maxPayload as number }) });
                const made = reads;
                await t.close();
                holds(made === 1 && reads === 1, IDS, () => `answers ${show(answers)}, maxPayload ${show(maxPayload)}, ${given ? 'a server given' : 'a server of its own'}: read ${made} times when made, ${reads} in all`);
            }),
        );
    });
});
