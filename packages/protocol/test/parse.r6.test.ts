/**
 * Round 6 of the protocol review: what the parsers take decides what the server may send and what a hello may hold
 * (05 REQ-P30, REQ-P31), and the bounds of a presence state (05 §4.1, REQ-P20).
 */
import { describe, expect, it } from 'vitest';
import * as protocol from '../src/index';
import { LIMITS, nestsDeeperThan, parseClientMessage, parseServerMessage } from '../src/index';

/** An object nested `depth` levels (the object itself is level 1). */
function nest(depth: number): object {
    let v: object = {};
    for (let i = 1; i < depth; i++) v = { a: v };
    return v;
}

/** A presence state whose JSON is exactly `n` characters. */
const sized = (n: number) => ({ x: 'a'.repeat(n - '{"x":""}'.length) });

/** A welcome carrying one peer with the given presence state. */
const welcomeWith = (state: unknown) =>
    JSON.stringify({ type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, snapshot: {}, role: 'writer', user: 'u', peers: [{ client: 'p', user: 'x', state }], caps: { families: [], exclusive: false } });

describe('REQ-P30 / R6P-A1: a presence state is bounded in depth by where it sits deepest, in the peers of a welcome', () => {
    it('REQ-P30: MAX_PRESENCE_DEPTH is MAX_FRAME_DEPTH less the three levels above a peer\'s state (welcome, peers, the peer)', () => {
        expect(protocol.MAX_PRESENCE_DEPTH).toBe(LIMITS.MAX_FRAME_DEPTH - 3);
        expect(nestsDeeperThan(nest(protocol.MAX_PRESENCE_DEPTH), protocol.MAX_PRESENCE_DEPTH)).toBe(false);
        expect(nestsDeeperThan(nest(protocol.MAX_PRESENCE_DEPTH + 1), protocol.MAX_PRESENCE_DEPTH)).toBe(true);
    });

    it('REQ-P30: a welcome whose peer has a state of MAX_PRESENCE_DEPTH levels passes the client parser; one level more does not', () => {
        expect(parseServerMessage(welcomeWith(nest(LIMITS.MAX_FRAME_DEPTH - 3))).ok).toBe(true);
        expect(parseServerMessage(welcomeWith(nest(LIMITS.MAX_FRAME_DEPTH - 2)))).toEqual({ ok: false, error: 'frame is nested too deeply' });
    });

    it('REQ-P30 / R6P-A1: the server parser refuses a presence state deeper than that (it would lock every later member out of its welcome) and takes one exactly that deep', () => {
        const at = (depth: number) => parseClientMessage(JSON.stringify({ type: 'presence', state: nest(depth) }));
        expect(at(LIMITS.MAX_FRAME_DEPTH - 3).ok).toBe(true);
        expect(at(LIMITS.MAX_FRAME_DEPTH - 2)).toEqual({ ok: false, error: 'presence: too deep' });
        // a state the frame bound already refuses is refused as before
        expect(at(LIMITS.MAX_FRAME_DEPTH)).toEqual({ ok: false, error: 'frame is nested too deeply' });
        // and arrays count as objects do
        let arr: unknown = [];
        for (let i = 1; i < LIMITS.MAX_FRAME_DEPTH - 3; i++) arr = [arr];
        expect(parseClientMessage(JSON.stringify({ type: 'presence', state: { a: arr } }))).toEqual({ ok: false, error: 'presence: too deep' });
    });

    it('REQ-P20 / §4.1 [R6P-B7, B-P8]: the server parser takes a presence state of exactly MAX_PRESENCE_CHARS characters and refuses one more', () => {
        expect(JSON.stringify(sized(LIMITS.MAX_PRESENCE_CHARS)).length).toBe(LIMITS.MAX_PRESENCE_CHARS);
        expect(parseClientMessage(JSON.stringify({ type: 'presence', state: sized(LIMITS.MAX_PRESENCE_CHARS) })).ok).toBe(true);
        expect(parseClientMessage(JSON.stringify({ type: 'presence', state: sized(LIMITS.MAX_PRESENCE_CHARS + 1) }))).toEqual({ ok: false, error: 'presence: too large' });
    });
});

describe('REQ-P31 / R6P-B5: a hello the server cannot read for a reason that a retry does not change is refused with a code that stops the session', () => {
    const base = { type: 'hello', v: 5, ot: 4, unit: 'doc', key: 'k' };
    const hello = (fields: Record<string, unknown>) => JSON.stringify({ ...base, ...fields });

    it('REQ-P31: the version fields, the unit, the connection number, `have` and the families: VERSION (the client does not keep 05 §5); the token: AUTH', () => {
        const cases: [Record<string, unknown>, string, string][] = [
            [{ v: -1 }, 'hello: bad version', 'VERSION'],
            [{ ot: 1.5 }, 'hello: bad version', 'VERSION'],
            [{ unit: '' }, 'hello: bad unit or key', 'VERSION'],
            [{ unit: 'u'.repeat(LIMITS.MAX_ID_LENGTH + 1) }, 'hello: bad unit or key', 'VERSION'],
            [{ token: 't'.repeat(8193) }, 'hello: bad token', 'AUTH'],
            [{ token: 7 }, 'hello: bad token', 'AUTH'],
            [{ conn: -1 }, 'hello: bad conn', 'VERSION'],
            [{ have: { rev: 1, h: 'h'.repeat(65) } }, 'hello: bad have', 'VERSION'],
            [{ families: Array.from({ length: LIMITS.MAX_FAMILIES + 1 }, (_, i) => `f${i}`) }, 'hello: bad families', 'VERSION'],
            [{ families: ['f'.repeat(LIMITS.MAX_ID_LENGTH + 1)] }, 'hello: bad families', 'VERSION'],
        ];
        for (const [fields, error, code] of cases) expect(parseClientMessage(hello(fields)), JSON.stringify(fields).slice(0, 60)).toEqual({ ok: false, error, code });
        // the bounds themselves are taken
        expect(parseClientMessage(hello({ token: 't'.repeat(8192), unit: 'u'.repeat(LIMITS.MAX_ID_LENGTH), families: Array.from({ length: LIMITS.MAX_FAMILIES }, () => 'f'.repeat(LIMITS.MAX_ID_LENGTH)) })).ok).toBe(true);
    });

    it('REQ-P31: a key the server cannot read keeps PROTOCOL (no code): a session makes its key itself, and a conforming one never sends such a key', () => {
        expect(parseClientMessage(hello({ key: '' }))).toEqual({ ok: false, error: 'hello: bad unit or key' });
        expect(parseClientMessage(hello({ key: 'k'.repeat(LIMITS.MAX_ID_LENGTH + 1) }))).toEqual({ ok: false, error: 'hello: bad unit or key' });
    });

    it('REQ-P31: what is wrong with the frame itself, or with a frame other than a hello, carries no code (PROTOCOL)', () => {
        expect(parseClientMessage('not json')).toEqual({ ok: false, error: 'frame is not JSON' });
        expect(parseClientMessage(JSON.stringify({ type: 'presence', state: 1 }))).toEqual({ ok: false, error: 'presence: bad state' });
        expect(parseClientMessage(JSON.stringify({ type: 'submit', seq: 0, base: 0, ops: [] }))).toEqual({ ok: false, error: 'submit: bad shape' });
    });
});

describe('REQ-P30: the predicates the parsers use are the ones the server checks what it sends against', () => {
    it('REQ-P30 / REQ-S73: isCount, isId, isHash and isEntry are exported, and say what the parsers say', () => {
        const { isCount, isId, isHash, isEntry, entryFault } = protocol;
        expect([0, 1, 2 ** 53 - 1].map(isCount)).toEqual([true, true, true]);
        expect([-1, 1.5, 2 ** 53, '1', NaN].map(isCount)).toEqual([false, false, false, false, false]);
        expect(['a', 'x'.repeat(LIMITS.MAX_ID_LENGTH)].map(isId)).toEqual([true, true]);
        expect(['', 'x'.repeat(LIMITS.MAX_ID_LENGTH + 1), 7].map(isId)).toEqual([false, false, false]);
        expect(['', 'h'.repeat(64)].map(isHash)).toEqual([true, true]);
        expect(['h'.repeat(65), 1].map(isHash)).toEqual([false, false]);
        const e = { rev: 1, client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
        expect(isEntry(e)).toBe(true);
        for (const odd of [{ seq: 1.5 }, { client: '' }, { user: 7 }, { h: 'h'.repeat(65) }, { ops: {} }]) {
            const x = { ...e, ...odd };
            expect(isEntry(x), JSON.stringify(odd)).toBe(false);
            expect(entryFault(x), JSON.stringify(odd)).toBe(`${Object.keys(odd)[0]} is ${JSON.stringify(Object.values(odd)[0]).length > 40 ? 'a string of 65 characters' : JSON.stringify(Object.values(odd)[0])}`);
            expect(parseServerMessage(JSON.stringify({ type: 'op', ...x })).ok, JSON.stringify(odd)).toBe(false);
        }
    });
});
