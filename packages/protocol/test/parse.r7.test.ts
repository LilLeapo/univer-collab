/**
 * Round 7 of the protocol review, reviewer B (record docs/reviews/2026-12-08-r7-triage-protocol.md): the predicates the
 * server and the session share with the parsers (05 REQ-P39, REQ-P40), and what the parse tests did not pin (R7P-B9:
 * reviewer B's surviving mutants P12, P18).
 */
import { describe, expect, it } from 'vitest';
import { familiesOf, LIMITS, MAX_HELLO_CHARS, MAX_PRESENCE_FRAME_CHARS, parseClientMessage, parseServerMessage, unshrinkable } from '../src/index';

describe('REQ-P39 (R7P-B4): one predicate for a list of families, the one both parsers use', () => {
    it('REQ-P39: an array of at most MAX_FAMILIES ids; a hole is no id (JSON writes it as null), nor is anything else', () => {
        const holey = ['cf', 'dv', 'x'];
        delete holey[1];
        for (const bad of [holey, new Array(2), [null], [''], ['x'.repeat(LIMITS.MAX_ID_LENGTH + 1)], Array.from({ length: LIMITS.MAX_FAMILIES + 1 }, (_, i) => `f${i}`), 'cf', null, undefined, { 0: 'cf', length: 1 }]) {
            expect(familiesOf(bad), JSON.stringify(bad) ?? String(bad)).toBeNull();
        }
        for (const good of [[], ['cf'], Array.from({ length: LIMITS.MAX_FAMILIES }, (_, i) => `f${i}`), ['x'.repeat(LIMITS.MAX_ID_LENGTH)]]) expect(familiesOf(good)).toEqual(good);
    });

    it('REQ-P39: what it returns is a copy, made from one read of each element (an element that changes between reads is taken as first read)', () => {
        let reads = 0;
        const odd = ['cf'];
        Object.defineProperty(odd, 0, { get: () => (++reads === 1 ? 'cf' : 7), enumerable: true });
        const copy = familiesOf(odd)!;
        expect(copy).toEqual(['cf']);
        expect(reads).toBe(1);
        const given = ['a', 'b'];
        const taken = familiesOf(given)!;
        given[0] = '';
        expect(taken).toEqual(['a', 'b']);
    });

    it('REQ-P39: the parsers read families with it: a hello and a welcome\'s caps', () => {
        const hello = (families: unknown) => parseClientMessage(JSON.stringify({ type: 'hello', v: 6, ot: 1, unit: 'doc', key: 'k', families }));
        expect(hello(['cf'])).toMatchObject({ ok: true, msg: { families: ['cf'] } });
        expect(hello([null])).toEqual({ ok: false, error: 'hello: bad families', code: 'VERSION' });
        const welcome = (caps: unknown) => parseServerMessage(JSON.stringify({ type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, role: 'writer', user: 'u', peers: [], caps, snapshot: {} }));
        expect(welcome({ families: ['cf'], exclusive: false })).toMatchObject({ ok: true, msg: { caps: { families: ['cf'], exclusive: false } } });
        expect(welcome({ families: [null], exclusive: false })).toEqual({ ok: false, error: 'welcome: bad caps' });
    });
});

describe('REQ-P40 (R7P-B8): the frames a session sends again on every attempt, and their longest', () => {
    it('REQ-P40: a hello or a presence, as a session writes them, up to their longest; nothing else', () => {
        const hello = JSON.stringify({ type: 'hello', v: 6, ot: 1, unit: 'doc', key: 'k' });
        const presence = JSON.stringify({ type: 'presence', state: { at: 1 } });
        expect(unshrinkable(hello)).toBe('hello');
        expect(unshrinkable(presence)).toBe('presence');
        expect(unshrinkable(`{"type":"presence","state":null}`)).toBe('presence');
        expect(unshrinkable(`{"type":"hello",${' '.repeat(MAX_HELLO_CHARS - 17)}}`)).toBe('hello');
        expect(unshrinkable(`{"type":"hello",${' '.repeat(MAX_HELLO_CHARS - 16)}}`)).toBeNull();
        expect(unshrinkable(`{"type":"presence","state":${' '.repeat(MAX_PRESENCE_FRAME_CHARS - 28)}}`)).toBe('presence');
        expect(unshrinkable(`{"type":"presence","state":${' '.repeat(MAX_PRESENCE_FRAME_CHARS - 27)}}`)).toBeNull();
        for (const other of [JSON.stringify({ type: 'ping', t: 1 }), JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [] }), ` ${hello}`, JSON.stringify({ v: 6, type: 'hello' }), '{"type":"hellos",', 'x']) {
            expect(unshrinkable(other), other).toBeNull();
        }
    });
});

describe('R7P-B9: what the parse tests did not pin', () => {
    it('REQ-P8 (P12): a ping whose t is a number JSON.parse makes infinite (1e400) is refused', () => {
        expect(parseClientMessage('{"type":"ping","t":1e400}')).toEqual({ ok: false, error: 'ping: bad t' });
        expect(parseClientMessage('{"type":"ping","t":-1e400}')).toEqual({ ok: false, error: 'ping: bad t' });
        expect(parseClientMessage('{"type":"ping","t":1e300}')).toEqual({ ok: true, msg: { type: 'ping', t: 1e300 } });
    });

    it('§4.2 (P18): a welcome whose caps.exclusive is not a boolean is refused', () => {
        const welcome = (exclusive: unknown) => parseServerMessage(JSON.stringify({ type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, role: 'writer', user: 'u', peers: [], caps: { families: [], exclusive }, snapshot: {} }));
        for (const bad of ['true', 1, null, {}]) expect(welcome(bad), JSON.stringify(bad)).toEqual({ ok: false, error: 'welcome: bad caps' });
        expect(welcome(true)).toMatchObject({ ok: true });
        expect(parseServerMessage(JSON.stringify({ type: 'welcome', rev: 0, h: 'g', client: 'c', seq: 0, forgot: 0, role: 'writer', user: 'u', peers: [], caps: { families: [] }, snapshot: {} }))).toEqual({ ok: false, error: 'welcome: bad caps' });
    });
});
