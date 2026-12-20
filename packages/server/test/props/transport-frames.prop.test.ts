/**
 * Family transport-frames (R23-R24-FRAMES, R4S-5, R7SB-4): what the transport does with the messages of a connection and
 * with the answer of `verify`.
 *
 * - REQ-S41, REQ-S188 (point 1), REQ-S69, REQ-S15: messages arriving in one read (or two), texts of every size around
 *   `3 × maxFrameChars` bytes (ASCII and three-byte characters), binary messages among them, and a hub that settles each
 *   frame at once, in a later microtask, in a later turn or by rejecting: the hub is handed one frame of a connection at a
 *   time, in the order they arrived; exactly the texts before the first message that ends the connection (binary: 1003;
 *   more bytes than `3 × maxFrameChars`: 1009) are handed, a text of exactly `3 × maxFrameChars` bytes among them; the
 *   connection is closed with that code, and with none when nothing ends it.
 * - REQ-S69, REQ-S30, REQ-S55: a message the engine cannot make into a string (a message object whose `toString` throws an
 *   Error, a RangeError, a string, a number or an object), of a length within `3 × maxFrameChars` bytes or above it, with
 *   an `onError` that records, throws, returns a rejected promise, is an `async` function, or is not given: nothing is
 *   thrown out of the `'message'` event, the connection is closed with 1009, `toString` is called once within the bound
 *   and never above it, `onError` is told exactly once `a text message could not be made into a string: <message>` with
 *   what was thrown (and nothing above the bound), no rejection is left unhandled, and another connection goes on. An
 *   `onError` that is given and is no function is a TypeError when `serveWebSocket` is called, before anything is made.
 * - REQ-S31, REQ-S30: `verify` returning `true`, `false`, truthy values that are not `true` (1, a string, an object, an
 *   array, a function), promises that resolve to `true` or reject, a thenable, or throwing: only `true` admits (101); a
 *   throw refuses that connection with 500, anything else with 401; no rejection is left unhandled.
 *
 * Generated: `maxFrameChars`, the messages (kind, length, characters), how the hub settles each, whether they come in one
 * write or two; the length of the message that cannot be made into a string, what its `toString` throws, the kind of
 * `onError`; what `verify` answers for each of one to three connections.
 */
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { WebSocket } from 'ws';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { bytesOf, frame, rawUpgrade, stubHub, until, type Settle } from './ws-wire';

/** every WebSocketServer the transport makes, to reach a connection on the server's side */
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

const { serveWebSocket } = await import('../../src/index');

const SEED = propsSeed(20270117);

const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => void unhandled.push(e);
beforeAll(() => void process.on('unhandledRejection', onUnhandled));
afterAll(() => void process.off('unhandledRejection', onUnhandled));

type Msg = { kind: 'text'; text: string; how: Settle } | { kind: 'binary'; size: number };

const settles = fc.oneof({ weight: 3, arbitrary: fc.constantFrom<Settle>('micro', 'immediate', 'timer') }, { weight: 1, arbitrary: fc.constantFrom<Settle>('resolved', 'reject') });

/** a message for a hub of `chars` characters: texts below, at and above `3 × chars` bytes, ASCII or three-byte characters */
const message = (chars: number): fc.Arbitrary<Msg> =>
    fc.oneof(
        { weight: 4, arbitrary: fc.record({ kind: fc.constant<'text'>('text'), text: fc.string({ unit: fc.constantFrom('a', 'z', ' ', '{', '"', 'é', '€'), maxLength: chars + 2 }), how: settles }) },
        { weight: 2, arbitrary: fc.record({ kind: fc.constant<'text'>('text'), text: fc.constantFrom('a'.repeat(3 * chars), '€'.repeat(chars), 'a'.repeat(3 * chars + 1), '€'.repeat(chars) + 'a', 'a'.repeat(3 * chars - 1)), how: settles }) },
        { weight: 1, arbitrary: fc.record({ kind: fc.constant<'binary'>('binary'), size: fc.integer({ min: 0, max: 10 }) }) },
    );

describe('transport-frames: one frame of a connection at a time, and only those the hub could take', () => {
    it('REQ-S41 / REQ-S188 / REQ-S69 / REQ-S15: messages of one read are handed one at a time, in order, up to the first one that ends the connection', async () => {
        const IDS = 'REQ-S41 / REQ-S188 / REQ-S69 / REQ-S15';
        const tally = new Map<string, number>();
        const count = (k: string) => void tally.set(k, (tally.get(k) ?? 0) + 1);
        await checkAsync(
            SEED,
            150,
            fc.asyncProperty(
                fc.integer({ min: 2, max: 30 }).chain((chars) => fc.tuple(fc.constant(chars), fc.array(message(chars), { minLength: 1, maxLength: 8 }), fc.oneof({ weight: 4, arbitrary: fc.constant(-1) }, { weight: 1, arbitrary: fc.nat() }))),
                async ([chars, msgs, cut]) => {
                    const bound = 3 * chars;
                    const hows = msgs.flatMap((m) => (m.kind === 'text' ? [m.how] : []));
                    const { hub, ledger } = stubHub(chars, (_t, i) => ({ how: hows[i] ?? 'resolved' }));
                    const t = await serveWebSocket(hub, { port: 0, maxPayload: bound + 64, idleTimeoutMs: 10_000 });
                    const raw = await rawUpgrade(t.port);
                    try {
                        const bytes = Buffer.concat(msgs.map((m) => (m.kind === 'text' ? frame(1, Buffer.from(m.text, 'utf8')) : frame(2, Buffer.alloc(m.size, 7)))));
                        if (cut < 0) raw.write(bytes);
                        else {
                            const at = cut % (bytes.length + 1);
                            raw.write(bytes.subarray(0, at));
                            await new Promise((r) => setImmediate(r));
                            raw.write(bytes.subarray(at));
                        }
                        const end = msgs.findIndex((m) => m.kind === 'binary' || bytesOf(m.text) > bound);
                        const before = (end < 0 ? msgs : msgs.slice(0, end)).flatMap((m) => (m.kind === 'text' ? [m.text] : []));
                        const code = end < 0 ? 0 : msgs[end]!.kind === 'binary' ? 1003 : 1009;
                        await until(() => (end < 0 ? ledger.handed.length >= before.length : raw.closeCode() !== 0) && ledger.inFlight === 0);
                        await new Promise((r) => setTimeout(r, 10));
                        count(code === 0 ? 'nothing ends it' : `ends ${code}`);
                        if (msgs.some((m) => m.kind === 'text' && bytesOf(m.text) === bound)) count('a text of exactly the bound');
                        if (before.length > 1 && cut < 0) count('several in one read');
                        const where = (): string =>
                            `maxFrameChars ${chars} (bound ${bound} bytes), ${cut < 0 ? 'one write' : `two writes cut at ${cut % (bytes.length + 1)}`}, messages ${show(msgs.map((m) => (m.kind === 'text' ? `text ${bytesOf(m.text)} bytes ${m.how}` : `binary ${m.size}`)))}: handed ${show(ledger.handed.map(bytesOf))}, at most ${ledger.maxInFlight} at once, closed with ${raw.closeCode()}`;
                        holds(ledger.maxInFlight <= 1, IDS, () => `${where()}; the spec: one frame of a connection at a time (REQ-S41, REQ-S188 point 1)`);
                        holds(show(ledger.handed) === show(before), IDS, () => `${where()}; the spec: handed in order exactly the texts before the first message that ends the connection, ${show(before.map(bytesOf))} bytes`);
                        holds(raw.closeCode() === code, IDS, () => `${where()}; the spec: closed with ${code || 'nothing'}`);
                    } finally {
                        raw.end();
                        await t.close();
                    }
                },
            ),
        );
        coverage((tally.get('ends 1003') ?? 0) > 5 && (tally.get('ends 1009') ?? 0) > 5 && (tally.get('nothing ends it') ?? 0) > 5 && (tally.get('a text of exactly the bound') ?? 0) > 5 && (tally.get('several in one read') ?? 0) > 10, 'generator', () => show([...tally]));
    });

    it('REQ-S69 / REQ-S30 / REQ-S55: a message that cannot be made into a string closes its connection with 1009 and goes to onError once; nothing is thrown, others go on', async () => {
        const IDS = 'REQ-S69 / REQ-S30 / REQ-S55';
        type Kind = 'records' | 'throws' | 'rejects' | 'async' | 'none' | 'number' | 'string' | 'null' | 'object' | 'boolean';
        const NOT_FUNCTIONS: Partial<Record<Kind, unknown>> = { number: 1, string: 'log', null: null, object: {}, boolean: true };
        const thrownOf = {
            'too long': () => Object.assign(new Error('Cannot create a string longer than 0x1fffffe8 characters'), { code: 'ERR_STRING_TOO_LONG' }),
            range: () => new RangeError('too long'),
            string: () => 'no string of it',
            number: () => 7,
            object: () => ({ why: 'none' }),
        };
        await checkAsync(
            SEED + 1,
            80,
            fc.asyncProperty(
                fc.integer({ min: 2, max: 40 }),
                fc.oneof({ weight: 3, arbitrary: fc.constant('within') }, { weight: 1, arbitrary: fc.constant('above') }),
                fc.nat(),
                fc.constantFrom(...(Object.keys(thrownOf) as (keyof typeof thrownOf)[])),
                fc.oneof({ weight: 5, arbitrary: fc.constantFrom<Kind>('records', 'throws', 'rejects', 'async', 'none') }, { weight: 1, arbitrary: fc.constantFrom<Kind>('number', 'string', 'null', 'object', 'boolean') }),
                async (chars, side, k, thrownKind, kind) => {
                    const bound = 3 * chars;
                    const told: [unknown, string, unknown][] = [];
                    const record = (u: unknown, m: string, e: unknown) => void told.push([u, m, e]);
                    const onError =
                        kind === 'records'
                            ? record
                            : kind === 'throws'
                              ? (u: unknown, m: string, e: unknown) => {
                                    record(u, m, e);
                                    throw new Error('the logger is down');
                                }
                              : kind === 'rejects'
                                ? (u: unknown, m: string, e: unknown) => (record(u, m, e), Promise.reject(new Error('the logger is down')))
                                : kind === 'async'
                                  ? async (u: unknown, m: string, e: unknown) => {
                                        await Promise.resolve();
                                        record(u, m, e);
                                        throw new Error('the logger is down, later');
                                    }
                                  : kind === 'none'
                                    ? undefined
                                    : NOT_FUNCTIONS[kind];
                    const { hub, ledger } = stubHub(chars, () => ({ how: 'resolved' }));
                    const wssBefore = made.wss.length;
                    if (kind in NOT_FUNCTIONS) {
                        let threw: unknown = 'nothing';
                        try {
                            void serveWebSocket(hub, { port: 0, onError: onError as never });
                        } catch (e) {
                            threw = e;
                        }
                        holds(threw instanceof TypeError && threw.message.startsWith('serveWebSocket: onError must be a function, got '), IDS, () => `onError ${show(onError)}: threw ${String(threw)}; the spec: a TypeError "serveWebSocket: onError must be a function, got …" when serveWebSocket is called`);
                        holds(made.wss.length === wssBefore, IDS, () => `onError ${show(onError)}: a WebSocket server was made; the spec: checked before anything is made`);
                        return;
                    }
                    const t = await serveWebSocket(hub, { port: 0, maxPayload: bound + 64, ...(onError === undefined ? {} : { onError: onError as never }) });
                    const wss = made.wss.at(-1)!;
                    const a = await rawUpgrade(t.port);
                    const b = await rawUpgrade(t.port);
                    try {
                        await until(() => wss.clients.size === 2);
                        const [socket] = [...wss.clients];
                        const length = side === 'within' ? k % (bound + 1) : bound + 1 + (k % 1000);
                        const thrown = thrownOf[thrownKind]();
                        let calls = 0;
                        const fake = {
                            length,
                            toString: () => {
                                calls++;
                                throw thrown;
                            },
                        };
                        let out: unknown = 'nothing';
                        const unhandledBefore = unhandled.length;
                        try {
                            socket!.emit('message', fake, false);
                        } catch (e) {
                            out = e;
                        }
                        await until(() => a.closeCode() !== 0 || b.closeCode() !== 0);
                        // the other connection goes on
                        b.write(frame(1, Buffer.from('after')));
                        await until(() => ledger.handed.includes('after'));
                        await new Promise((r) => setTimeout(r, 5));
                        const closedOne = a.closeCode() !== 0 ? a : b;
                        const other = closedOne === a ? b : a;
                        const shown = thrown instanceof Error ? thrown.message : String(thrown);
                        const message = `a text message could not be made into a string: ${shown}`;
                        const where = (): string => `maxFrameChars ${chars}, a message of ${length} bytes (bound ${bound}) whose toString throws ${thrownKind}, onError ${kind}: thrown out of the event ${String(out)}; toString called ${calls} time(s); closed with ${closedOne.closeCode()}; told ${show(told.map(([u, m, e]) => [u, m, e === thrown ? 'what toString threw' : String(e)]))}; unhandled ${unhandled.length - unhandledBefore}; handed ${show(ledger.handed)}`;
                        holds(out === 'nothing', IDS, () => `${where()}; the spec: nothing is thrown out of the 'message' event`);
                        holds(closedOne.closeCode() === 1009 && other.closeCode() === 0, IDS, () => `${where()}; the spec: that connection closed with 1009, the other not`);
                        holds(calls === (side === 'within' ? 1 : 0), IDS, () => `${where()}; the spec: made into a string ${side === 'within' ? 'once' : 'never, above the bound'}`);
                        const expected = side === 'within' && kind !== 'none' ? [[undefined, message, 'what toString threw']] : [];
                        holds(show(told.map(([u, m, e]) => [u, m, e === thrown ? 'what toString threw' : String(e)])) === show(expected), IDS, () => `${where()}; the spec: onError told ${show(expected)}`);
                        holds(unhandled.length === unhandledBefore, IDS, () => `${where()}; the spec: what onError throws or rejects with is observed (REQ-S30), no rejection left unhandled`);
                        holds(ledger.handed.includes('after') && !ledger.handed.some((h) => h !== 'after'), IDS, () => `${where()}; the spec: the other connection goes on, nothing else handed`);
                    } finally {
                        a.end();
                        b.end();
                        await t.close();
                    }
                },
            ),
        );
    });

    it('REQ-S31 / REQ-S30: only a verify that returns true admits; one that throws refuses with 500, anything else with 401', async () => {
        const IDS = 'REQ-S31 / REQ-S30';
        type Answer = 'true' | 'false' | 'one' | 'string' | 'object' | 'array' | 'function' | 'null' | 'undefined' | 'promise-true' | 'promise-rejects' | 'thenable-true' | 'throws-error' | 'throws-string';
        const ANSWERS: Answer[] = ['true', 'false', 'one', 'string', 'object', 'array', 'function', 'null', 'undefined', 'promise-true', 'promise-rejects', 'thenable-true', 'throws-error', 'throws-string'];
        const valueOf = (a: Answer): unknown => {
            switch (a) {
                case 'true':
                    return true;
                case 'false':
                    return false;
                case 'one':
                    return 1;
                case 'string':
                    return 'yes';
                case 'object':
                    return { ok: true };
                case 'array':
                    return [true];
                case 'function':
                    return () => true;
                case 'null':
                    return null;
                case 'undefined':
                    return undefined;
                case 'promise-true':
                    return Promise.resolve(true);
                case 'promise-rejects':
                    return Promise.reject(new Error('the lookup failed'));
                case 'thenable-true':
                    return { then: (r: (v: unknown) => void) => r(true) };
                case 'throws-error':
                    throw new Error('verify failed');
                case 'throws-string':
                    throw 'verify failed';
            }
        };
        const expectedOf = (a: Answer) => (a === 'true' ? 'open' : a.startsWith('throws') ? 'refused 500' : 'refused 401');
        await checkAsync(
            SEED + 2,
            60,
            fc.asyncProperty(fc.array(fc.oneof({ weight: 1, arbitrary: fc.constant<Answer>('true') }, { weight: 4, arbitrary: fc.constantFrom(...ANSWERS) }), { minLength: 1, maxLength: 3 }), async (answers) => {
                const { hub } = stubHub(100, () => ({ how: 'resolved' }));
                const asked: string[] = [];
                const t = await serveWebSocket(hub, {
                    port: 0,
                    idleTimeoutMs: 300,
                    verify: (req) => {
                        const i = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('i'));
                        asked.push(String(i));
                        return valueOf(answers[i]!) as boolean;
                    },
                });
                const unhandledBefore = unhandled.length;
                const got: string[] = [];
                try {
                    for (let i = 0; i < answers.length; i++) {
                        got.push(
                            await new Promise<string>((resolve) => {
                                const c = new WebSocket(`ws://127.0.0.1:${t.port}/?i=${i}`, { handshakeTimeout: 1500 });
                                const done = (s: string) => {
                                    c.removeAllListeners();
                                    c.on('error', () => {});
                                    c.terminate();
                                    resolve(s);
                                };
                                c.once('open', () => done('open'));
                                c.once('unexpected-response', (_q, res) => done(`refused ${res.statusCode}`));
                                c.once('error', (e) => done(`error: ${e.message}`));
                            }),
                        );
                    }
                    await new Promise((r) => setImmediate(r));
                    const expected = answers.map(expectedOf);
                    const where = (): string => `verify answering ${show(answers)}: ${show(got)}; asked ${show(asked)}; unhandled ${unhandled.length - unhandledBefore}`;
                    holds(show(got) === show(expected), IDS, () => `${where()}; the spec: ${show(expected)} (only true admits; a throw is 500; anything else 401)`);
                    holds(unhandled.length === unhandledBefore, IDS, () => `${where()}; the spec: a promise verify returns is observed, no rejection left unhandled`);
                } finally {
                    await t.close();
                }
            }),
        );
    });
});
