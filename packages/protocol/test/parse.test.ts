/**
 * The two parsers are the only way a frame gets into the system (ENG-8). They must hold against anything:
 * never throw, never let an unknown shape through, and give back only what they checked.
 */
import type { ClientMessage, ServerMessage } from '../src/index';
import { describe, expect, it } from 'vitest';
import { seeded } from '../../testkit/src/rng';
import { chainHash, LIMITS, nestsDeeperThan, parseClientMessage, parseServerMessage } from '../src/index';

const CLIENT: ClientMessage[] = [
    { type: 'hello', v: 3, ot: 1, unit: 'doc', key: 'k1' },
    { type: 'hello', v: 3, ot: 1, unit: 'doc', key: 'k1', token: 't', have: { rev: 3, h: 'abc' }, families: ['cf'] },
    // REQ-P24: the number of the connection
    { type: 'hello', v: 4, ot: 2, unit: 'doc', key: 'k1', conn: 7, token: 't', families: [] },
    { type: 'submit', seq: 1, base: 0, ops: [] },
    { type: 'submit', seq: 7, base: 5, ops: [{ t: 'rows.insert', sheet: 's', at: 0, n: 1 }] },
    { type: 'presence', state: null },
    { type: 'presence', state: { sheet: 's', r: 1 } },
    { type: 'ping', t: 12 },
    { type: 'ping', t: 12, rev: 4 },
];

const SERVER: ServerMessage[] = [
    { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: { sheets: {} }, role: 'writer', user: 'u', peers: [], caps: { families: [], exclusive: false } },
    { type: 'welcome', rev: 2, h: 'h2', client: 'c', seq: 1, forgot: 1, ops: [{ rev: 2, client: 'c', seq: 1, user: 'u', ops: [], h: 'h2' }], role: 'reader', user: 'u', peers: [{ client: 'p', user: 'x', state: null }], caps: { families: ['cf'], exclusive: true } },
    { type: 'ack', seq: 1, rev: 1, h: 'h' },
    { type: 'op', rev: 1, client: 'c', seq: 1, user: 'u', ops: [], h: 'h' },
    { type: 'reject', seq: 1, code: 'CONFLICT', msg: 'm' },
    { type: 'reject', seq: 1, code: 'UNSTORABLE', msg: 'm' },
    { type: 'check', rev: 3, digest: 'd' },
    { type: 'presence', client: 'c', user: 'u', state: { a: 1 } },
    { type: 'presence', client: 'c', user: 'u', leave: true },
    { type: 'pong', t: 1 },
    { type: 'pong', t: 1, rev: 3, digest: 'd' },
    { type: 'error', code: 'INTERNAL', msg: 'm', fatal: false },
];

/** A valid hello of this protocol with some fields replaced (undefined: left out). */
function hello(fields: Record<string, unknown>): string {
    return JSON.stringify({ type: 'hello', v: 3, ot: 1, unit: 'd', key: 'k', ...fields });
}

describe('parseClientMessage (REQ-P7, REQ-P8)', () => {
    it('accepts every message of the protocol and gives it back unchanged', () => {
        for (const m of CLIENT) expect(parseClientMessage(JSON.stringify(m))).toEqual({ ok: true, msg: m });
    });

    it('gives back only the fields it knows', () => {
        const r = parseClientMessage(JSON.stringify({ type: 'hello', v: 3, ot: 1, unit: 'doc', key: 'k', client: 'somebody-else', role: 'writer', user: 'root', have: { rev: 1, h: 'x', extra: 1 } }));
        expect(r).toEqual({ ok: true, msg: { type: 'hello', v: 3, ot: 1, unit: 'doc', key: 'k', have: { rev: 1, h: 'x' } } });
        const s = parseClientMessage(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [], client: 'somebody-else', user: 'root' }));
        expect(s).toEqual({ ok: true, msg: { type: 'submit', seq: 1, base: 0, ops: [] } });
    });

    const bad: [string, unknown][] = [
        ['not text', { type: 'ping', t: 1 }],
        ['not text (bytes)', new Uint8Array([1, 2, 3])],
        ['not JSON', '{'],
        ['not an object', '[1,2]'],
        ['null', 'null'],
        ['no type', '{}'],
        ['unknown type', '{"type":"fetch","from":0}'],
        // every bad hello differs from a valid one (v 3, a key) in the one field it names
        ['hello without key', hello({ key: undefined })],
        ['hello with the client id of protocol 2 instead of a key', hello({ key: undefined, client: 'c' })],
        ['hello with an empty key', hello({ key: '' })],
        ['hello with a long key', hello({ key: 'x'.repeat(LIMITS.MAX_ID_LENGTH + 1) })],
        ['hello with empty unit', hello({ unit: '' })],
        ['hello with a fractional version', hello({ v: 2.5 })],
        ['hello with a negative transform version', hello({ ot: -1 })],
        ['hello with a numeric token', hello({ token: 5 })],
        ['hello with a huge token', hello({ token: 'x'.repeat(8193) })],
        ['hello with have as a number', hello({ have: 3 })],
        ['hello with have null', hello({ have: null })],
        ['hello with a negative have.rev', hello({ have: { rev: -1, h: 'x' } })],
        ['hello with a long hash', hello({ have: { rev: 1, h: 'x'.repeat(65) } })],
        ['hello with families as a string', hello({ families: 'cf' })],
        ['hello with a family that is not a name', hello({ families: ['cf', 7] })],
        ['hello with too many families', hello({ families: Array.from({ length: LIMITS.MAX_FAMILIES + 1 }, (_, i) => `f${i}`) })],
        ['hello with a fractional connection number (REQ-P24)', hello({ conn: 1.5 })],
        ['hello with a negative connection number (REQ-P24)', hello({ conn: -1 })],
        ['hello with a connection number as a string (REQ-P24)', hello({ conn: '2' })],
        ['submit with seq 0', '{"type":"submit","seq":0,"base":0,"ops":[]}'],
        ['submit with a fractional seq', '{"type":"submit","seq":1.5,"base":0,"ops":[]}'],
        ['submit with an unsafe seq', '{"type":"submit","seq":1e300,"base":0,"ops":[]}'],
        ['submit with a negative base', '{"type":"submit","seq":1,"base":-1,"ops":[]}'],
        ['submit with ops as an object', '{"type":"submit","seq":1,"base":0,"ops":{}}'],
        ['submit with a string id (protocol 1)', '{"type":"submit","id":"c:1","base":0,"ops":[]}'],
        ['presence with a string state', '{"type":"presence","state":"x"}'],
        ['presence with an array state', '{"type":"presence","state":[1]}'],
        ['presence without state', '{"type":"presence"}'],
        ['presence too large', JSON.stringify({ type: 'presence', state: { x: 'y'.repeat(LIMITS.MAX_PRESENCE_CHARS) } })],
        ['ping without t', '{"type":"ping"}'],
        ['ping with a string', '{"type":"ping","t":"1"}'],
    ];
    for (const [name, raw] of bad) {
        it(`refuses: ${name}`, () => {
            const r = parseClientMessage(raw);
            expect(r.ok).toBe(false);
            expect(typeof (r as { error: string }).error).toBe('string');
            expect((r as { error: string }).error.length).toBeLessThanOrEqual(200);
        });
    }

    it('the hello the refusals are made from is valid, and so are the largest token and key', () => {
        expect(parseClientMessage(hello({})).ok).toBe(true);
        expect(parseClientMessage(hello({ token: 'x'.repeat(8192), key: 'k'.repeat(LIMITS.MAX_ID_LENGTH), families: Array.from({ length: LIMITS.MAX_FAMILIES }, (_, i) => `f${i}`) })).ok).toBe(true);
    });

    it('refuses a ping whose revision is not a count', () => {
        expect(parseClientMessage('{"type":"ping","t":1,"rev":-1}').ok).toBe(false);
        expect(parseClientMessage('{"type":"ping","t":1,"rev":"3"}').ok).toBe(false);
        expect(parseClientMessage('{"type":"ping","t":1,"rev":3}')).toEqual({ ok: true, msg: { type: 'ping', t: 1, rev: 3 } });
    });

    it('refuses a frame over the limit before parsing it', () => {
        const frame = JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [{ pad: 'x'.repeat(100) }] });
        expect(parseClientMessage(frame, 50)).toEqual({ ok: false, error: 'frame too large' });
        expect(parseClientMessage(frame, frame.length).ok).toBe(true);
    });
});

describe('parseServerMessage (REQ-P7, REQ-P8)', () => {
    it('accepts every message of the protocol', () => {
        for (const m of SERVER) {
            const r = parseServerMessage(JSON.stringify(m));
            expect(r.ok, JSON.stringify(m)).toBe(true);
            expect((r as { msg: ServerMessage }).msg).toEqual(m);
        }
    });

    const bad: [string, unknown][] = [
        ['not text', 5],
        ['not JSON', 'welcome'],
        ['unknown type', '{"type":"ops","from":0,"list":[]}'],
        ['welcome with neither snapshot nor ops', JSON.stringify({ ...SERVER[0], snapshot: undefined })],
        ['welcome with both', JSON.stringify({ ...SERVER[0], ops: [] })],
        ['welcome with a bad role', JSON.stringify({ ...SERVER[0], role: 'admin' })],
        ['welcome without caps', JSON.stringify({ ...SERVER[0], caps: undefined })],
        ['welcome with caps null', JSON.stringify({ ...SERVER[0], caps: null })],
        ['welcome with a broken entry', JSON.stringify({ ...SERVER[1], ops: [{ rev: 1, client: 'c', seq: 1, user: 'u', ops: 'x', h: 'h' }] })],
        ['welcome with a snapshot that is an array', JSON.stringify({ ...SERVER[0], snapshot: [] })],
        ['ack without hash', '{"type":"ack","seq":1,"rev":1}'],
        ['ack with a negative rev', '{"type":"ack","seq":1,"rev":-1,"h":"h"}'],
        ['op without ops', '{"type":"op","rev":1,"client":"c","seq":1,"user":"u","h":"h"}'],
        ['op with an empty client', '{"type":"op","rev":1,"client":"","seq":1,"user":"u","ops":[],"h":"h"}'],
        ['reject with an unknown code', '{"type":"reject","seq":1,"code":"NOPE","msg":"m"}'],
        ['reject with __proto__ as code', '{"type":"reject","seq":1,"code":"__proto__","msg":"m"}'],
        ['check without digest', '{"type":"check","rev":1}'],
        ['presence without client', '{"type":"presence","user":"u"}'],
        ['pong with a string', '{"type":"pong","t":"1"}'],
        ['error with an unknown code', '{"type":"error","code":"OOPS","msg":"m","fatal":true}'],
    ];
    for (const [name, raw] of bad) {
        it(`refuses: ${name}`, () => {
            expect(parseServerMessage(raw).ok).toBe(false);
        });
    }

    it('gives back only the fields it knows, also inside a welcome and a presence', () => {
        const w = { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: { sheets: {} }, role: 'writer', user: 'u', extra: 1, peers: [{ client: 'p', user: 'x', state: { a: 1 }, admin: true }], caps: { families: ['cf'], exclusive: false, more: 1 } };
        expect(parseServerMessage(JSON.stringify(w))).toEqual({
            ok: true,
            msg: { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: { sheets: {} }, role: 'writer', user: 'u', peers: [{ client: 'p', user: 'x', state: { a: 1 } }], caps: { families: ['cf'], exclusive: false } },
        });
        expect(parseServerMessage(JSON.stringify({ type: 'presence', client: 'c', user: 'u', leave: true, state: { a: 1 }, x: 1 }))).toEqual({ ok: true, msg: { type: 'presence', client: 'c', user: 'u', leave: true } });
        expect(parseServerMessage(JSON.stringify({ type: 'presence', client: 'c', user: 'u', x: 1 }))).toEqual({ ok: true, msg: { type: 'presence', client: 'c', user: 'u', state: null } });
    });

    const badServer: [string, object][] = [
        ['welcome without the client id', { type: 'welcome', rev: 0, h: 'g', seq: 0, forgot: 0, snapshot: {}, role: 'writer', user: 'u', peers: [], caps: { families: [], exclusive: false } }],
        ['welcome without forgot', { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, snapshot: {}, role: 'writer', user: 'u', peers: [], caps: { families: [], exclusive: false } }],
        ['welcome with a peer that is not an object', { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: {}, role: 'writer', user: 'u', peers: [1], caps: { families: [], exclusive: false } }],
        ['welcome with a peer without id', { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: {}, role: 'writer', user: 'u', peers: [{ user: 'x' }], caps: { families: [], exclusive: false } }],
        ['welcome with a peer whose state is a string', { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: {}, role: 'writer', user: 'u', peers: [{ client: 'p', user: 'x', state: 's' }], caps: { families: [], exclusive: false } }],
        ['welcome with a family that is not a name', { type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: {}, role: 'writer', user: 'u', peers: [], caps: { families: [1], exclusive: false } }],
        ['presence with a state that is not an object', { type: 'presence', client: 'c', user: 'u', state: 5 }],
        ['pong with a digest but no revision', { type: 'pong', t: 1, digest: 'd' }],
        ['pong with a revision but no digest', { type: 'pong', t: 1, rev: 1 }],
        ['pong with a long digest', { type: 'pong', t: 1, rev: 1, digest: 'd'.repeat(65) }],
        ['an error code that does not exist', { type: 'error', code: 'WHATEVER', msg: 'm', fatal: false }],
    ];
    for (const [name, msg] of badServer) {
        it(`refuses: ${name}`, () => {
            expect(parseServerMessage(JSON.stringify(msg)).ok).toBe(false);
        });
    }

    it('knows UNAVAILABLE and REPLACED', () => {
        expect(parseServerMessage(JSON.stringify({ type: 'error', code: 'UNAVAILABLE', msg: 'm', fatal: false }))).toEqual({ ok: true, msg: { type: 'error', code: 'UNAVAILABLE', msg: 'm', fatal: false } });
        expect(parseServerMessage(JSON.stringify({ type: 'error', code: 'REPLACED', msg: 'm', fatal: false }))).toEqual({ ok: true, msg: { type: 'error', code: 'REPLACED', msg: 'm', fatal: false } });
        expect(parseServerMessage(JSON.stringify({ type: 'error', code: 'REPLACE', msg: 'm', fatal: false })).ok).toBe(false);
    });

    it('an error is fatal only when it says so', () => {
        const r = parseServerMessage('{"type":"error","code":"AUTH","msg":"m","fatal":"yes"}');
        expect(r).toEqual({ ok: true, msg: { type: 'error', code: 'AUTH', msg: 'm', fatal: false } });
    });
});

describe('both parsers hold against arbitrary input', () => {
    const atoms: unknown[] = [null, true, false, 0, 1, -1, 1.5, 1e308, '', 'x', 'hello', 'submit', 'welcome', 'op', '__proto__', [], {}, [1], { rev: 1 }, { h: 'x' }];
    const keys = ['type', 'v', 'ot', 'unit', 'key', 'conn', 'client', 'forgot', 'token', 'have', 'families', 'seq', 'base', 'ops', 'state', 't', 'rev', 'h', 'snapshot', 'role', 'user', 'peers', 'caps', 'code', 'msg', 'fatal', 'digest', 'leave', '__proto__', 'constructor'];

    it('mutated messages never make them throw, and what they accept has a known type', () => {
        const rng = seeded(99);
        const types = new Set(['hello', 'submit', 'presence', 'ping', 'welcome', 'ack', 'op', 'reject', 'check', 'pong', 'error']);
        let accepted = 0;
        for (let i = 0; i < 20000; i++) {
            const base = JSON.parse(JSON.stringify(rng.int(0, 1) ? CLIENT[rng.int(0, CLIENT.length - 1)] : SERVER[rng.int(0, SERVER.length - 1)])) as Record<string, unknown>;
            for (let k = rng.int(1, 3); k > 0; k--) {
                const key = keys[rng.int(0, keys.length - 1)]!;
                if (rng.int(0, 3) === 0) delete base[key];
                else Object.defineProperty(base, key, { value: atoms[rng.int(0, atoms.length - 1)], enumerable: true, configurable: true, writable: true });
            }
            const raw = JSON.stringify(base);
            for (const parse of [parseClientMessage, parseServerMessage]) {
                const r = parse(raw);
                if (r.ok) {
                    accepted++;
                    expect(types.has((r.msg as { type: string }).type)).toBe(true);
                    expect(Object.getPrototypeOf(r.msg)).toBe(Object.prototype);
                } else {
                    expect(typeof r.error).toBe('string');
                }
            }
        }
        expect(accepted).toBeGreaterThan(1000);
    });
});

describe('deeply nested frames (REQ-P8) [R2P-12, R2P-13]', () => {
    const nest = (depth: number, open = '{"a":', close = '}') => `${open.repeat(depth)}1${close.repeat(depth)}`;

    it('nestsDeeperThan counts levels of arrays and objects without recursing', () => {
        expect(nestsDeeperThan(1, 0)).toBe(false);
        expect(nestsDeeperThan({}, 1)).toBe(false);
        expect(nestsDeeperThan({ a: {} }, 1)).toBe(true);
        expect(nestsDeeperThan({ a: [{ b: 1 }] }, 3)).toBe(false);
        expect(nestsDeeperThan({ a: [{ b: 1 }] }, 2)).toBe(true);
        expect(nestsDeeperThan([[[[]]]], 4)).toBe(false);
        expect(nestsDeeperThan([[[[]]]], 3)).toBe(true);
        expect(nestsDeeperThan(JSON.parse(nest(200_000, '[', ']')), 128)).toBe(true);
    });

    it('a frame at the depth limit is read; one level more is refused', () => {
        // the frame itself is level 1, `ops` level 2, its operation level 3 (a presence state has a bound of its own
        // since round 6, three levels less: 05 REQ-P30, parse.r6.test.ts)
        const ok = `{"type":"submit","seq":1,"base":0,"ops":[${nest(LIMITS.MAX_FRAME_DEPTH - 2)}]}`;
        const deep = `{"type":"submit","seq":1,"base":0,"ops":[${nest(LIMITS.MAX_FRAME_DEPTH - 1)}]}`;
        expect(parseClientMessage(ok).ok).toBe(true);
        expect(parseClientMessage(deep)).toEqual({ ok: false, error: 'frame is nested too deeply' });
    });

    it('neither parser throws on nesting that would overflow the stack of a recursive walk', () => {
        const d = 100_000;
        const frames = [
            `{"type":"presence","state":${nest(d)}}`,
            `{"type":"submit","seq":1,"base":0,"ops":[${nest(d)}]}`,
            `{"type":"submit","seq":1,"base":0,"ops":${nest(d, '[', ']')}}`,
            `{"type":"op","rev":1,"client":"c","seq":1,"user":"u","h":"h","ops":[{"t":"cells.set","sheet":"s","cells":{"0":{"0":{"custom":${nest(d)}}}}}]}`,
            `{"type":"welcome","rev":0,"h":"g","client":"c","seq":0,"forgot":0,"role":"writer","user":"u","peers":[],"caps":{"families":[],"exclusive":false},"snapshot":${nest(d)}}`,
            `{"type":"presence","client":"c","user":"u","state":${nest(d)}}`,
            nest(d),
            nest(d, '[', ']'),
        ];
        for (const raw of frames) {
            for (const parse of [parseClientMessage, parseServerMessage]) {
                const r = parse(raw, raw.length);
                expect(r.ok, raw.slice(0, 40)).toBe(false);
            }
        }
    });
});

describe('frames with an escape (REQ-P28) [R4T-F2]', () => {
    const ESCAPE = 'frame with an escape is not written as JSON.stringify writes it';

    it('a frame that is valid JSON and has a backslash, but is not what JSON.stringify writes, is refused by both parsers; the same message as JSON.stringify writes it is read', () => {
        const client = [
            // an escape JSON.stringify does not write: in a key, in a value, in the type
            '{"type":"presence","state":{"\\u0061":1}}',
            '{"type":"hello","v":4,"ot":2,"unit":"doc","key":"\\u006b1"}',
            '{"type":"pin\\u0067","t":12}',
            '{"type":"presence","state":{"a":"\\/"}}',
            // an escape it does write, with other spacing
            '{"type":"presence", "state":{"a":"\\n"}}',
        ];
        const canonical = [{ type: 'presence', state: { a: 1 } }, { type: 'hello', v: 4, ot: 2, unit: 'doc', key: 'k1' }, { type: 'ping', t: 12 }, { type: 'presence', state: { a: '/' } }, { type: 'presence', state: { a: '\n' } }];
        client.forEach((raw, i) => {
            expect(JSON.parse(raw), raw).toEqual(canonical[i]);
            expect(parseClientMessage(raw), raw).toEqual({ ok: false, error: ESCAPE });
            expect(parseClientMessage(JSON.stringify(canonical[i])), raw).toEqual({ ok: true, msg: canonical[i] });
        });
        const server = ['{"type":"pon\\u0067","t":1}', '{"type":"presence","client":"c","user":"\\u0075","state":null}', '{"type":"error","code":"PROTOCOL","msg":"a\\/b","fatal":false}'];
        const read = [{ type: 'pong', t: 1 }, { type: 'presence', client: 'c', user: 'u', state: null }, { type: 'error', code: 'PROTOCOL', msg: 'a/b', fatal: false }];
        server.forEach((raw, i) => {
            expect(parseServerMessage(raw), raw).toEqual({ ok: false, error: ESCAPE });
            expect(parseServerMessage(JSON.stringify(read[i])), raw).toEqual({ ok: true, msg: read[i] });
        });
    });

    it('what JSON.stringify writes is read whatever it holds: escapes of every kind, in keys and values, a lone surrogate, a backslash itself in a value', () => {
        // no key here has a backslash: a frame with such a key is refused before it is parsed (REQ-P29, keys.*.test.ts)
        const state = { ab: 'c\nd\te"f\\', '\n': '\u0001\u001f ', 'x\ud800': ['\udfff', { '"': '\\\\' }], 'é': '\u{1f600}' };
        const raw = JSON.stringify({ type: 'presence', state });
        expect(raw.includes('\\')).toBe(true);
        expect(parseClientMessage(raw)).toEqual({ ok: true, msg: { type: 'presence', state } });
        const server = JSON.stringify({ type: 'presence', client: 'c', user: 'u\\', state });
        expect(parseServerMessage(server)).toEqual({ ok: true, msg: { type: 'presence', client: 'c', user: 'u\\', state } });
        // the same kind of frame with a backslash in a key (built as text, as a first key, which does not seed the engine) is refused by both
        expect(parseClientMessage('{"type":"presence","state":{"a\\\\b":1}}')).toEqual({ ok: false, error: 'frame has a key with a backslash' });
        expect(parseServerMessage('{"type":"presence","client":"c","user":"u","state":{"a\\u005cb":1}}')).toEqual({ ok: false, error: 'frame has a key with a backslash' });
    });

    it('a frame without a backslash is read as before, in any spacing and key order (it has no escape to misread)', () => {
        const frames = ['{ "type" : "ping" , "t" : 12 }', '{"t":12,"type":"ping"}', '{"type":"presence","state":{"b":1.0,"a":[1e2, -0]}}'];
        for (const raw of frames) expect(parseClientMessage(raw).ok, raw).toBe(true);
        expect(parseServerMessage('{"t":1, "type":"pong"}')).toEqual({ ok: true, msg: { type: 'pong', t: 1 } });
    });
});

describe('chainHash (REQ-P6: one hash names one history)', () => {
    const ops = [{ t: 'rows.insert', sheet: 's', at: 0, n: 1 }] as never;
    it('depends on the previous hash, the author, the sequence number and the operations', () => {
        const h = chainHash('p', 'c', 1, ops);
        expect(chainHash('q', 'c', 1, ops)).not.toBe(h);
        expect(chainHash('p', 'd', 1, ops)).not.toBe(h);
        expect(chainHash('p', 'c', 2, ops)).not.toBe(h);
        expect(chainHash('p', 'c', 1, [{ t: 'rows.insert', sheet: 's', at: 0, n: 2 }] as never)).not.toBe(h);
        expect(chainHash('p', 'c', 1, [])).not.toBe(h);
    });

    it('INV-4: does not depend on the order of object keys, and fits the hash field of a message', () => {
        const h = chainHash('p', 'c', 1, ops);
        expect(chainHash('p', 'c', 1, [{ n: 1, at: 0, sheet: 's', t: 'rows.insert' }] as never)).toBe(h);
        expect(h.length).toBeGreaterThan(0);
        expect(h.length).toBeLessThanOrEqual(64);
    });
});

describe('limits are not negotiated (REQ-P21)', () => {
    it('REQ-P21: with the default limits, the largest changeset a client packs, sent with the largest seq and base, is a frame the server parses', () => {
        // client and server read the same LIMITS by default, so the counts agree; what is left to check is the room in a frame
        const n = LIMITS.MAX_OPS_PER_CHANGESET;
        const op = (pad: number) => ({ t: 'rows.insert', sheet: 'x'.repeat(pad), at: 0, n: 1 });
        const per = Math.floor(LIMITS.MAX_CHANGESET_CHARS / n);
        const pad = per - JSON.stringify(op(0)).length;
        const ops = Array.from({ length: n }, () => op(pad));
        ops[n - 1] = op(pad + LIMITS.MAX_CHANGESET_CHARS - per * n); // together exactly MAX_CHANGESET_CHARS characters
        expect(ops.reduce((sum, o) => sum + JSON.stringify(o).length, 0)).toBe(LIMITS.MAX_CHANGESET_CHARS);
        const raw = JSON.stringify({ type: 'submit', seq: Number.MAX_SAFE_INTEGER, base: Number.MAX_SAFE_INTEGER, ops });
        expect(raw.length).toBeLessThan(LIMITS.MAX_FRAME_CHARS);
        expect(parseClientMessage(raw).ok).toBe(true);
        // a single operation the session still sends alone is at most MAX_FRAME_CHARS - 1024 characters (07 REQ-C22)
        const envelope = JSON.stringify({ type: 'submit', seq: Number.MAX_SAFE_INTEGER, base: Number.MAX_SAFE_INTEGER, ops: [] }).length;
        expect(envelope + LIMITS.MAX_FRAME_CHARS - 1024).toBeLessThanOrEqual(LIMITS.MAX_FRAME_CHARS);
    });
});

