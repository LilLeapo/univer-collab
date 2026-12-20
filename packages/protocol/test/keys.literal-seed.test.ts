/**
 * REQ-P28 [R4T-F2], in a file of its own because it seeds its worker on purpose: an object literal with a key that
 * holds a backslash makes, on Node 24 (V8 13.6), the shape that JSON.parse then follows when it reads a later escaped
 * key in that place. REQ-P29 keeps frames from making such shapes; it cannot keep the rest of the process from doing
 * so. The round-trip check of REQ-P28 is the net: a frame the engine misread is read again member by member (round 13,
 * R13P-B1, REQ-P58) and accepted with its own keys; it is never read with another key.
 */
import { describe, expect, it } from 'vitest';
import { parseClientMessage } from '../src/index';

describe('a shape made outside the frames: REQ-P28 is the net [R4T-F2]', () => {
    it('after an object literal {a, "\\\\"} was evaluated in this process, a frame with the key "\\n" after "a" is read with its own key, whether this engine misreads it (then it is read again) or not; never read with another key', () => {
        const shape = { a: 0, '\\': 1 };
        expect(Object.keys(shape)).toEqual(['a', '\\']);
        const k2 = '{"type":"presence","state":{"a":0,"\\n":1}}';
        // what the engine itself makes of it here
        const misread = Object.keys((JSON.parse(k2) as { state: object }).state)[1] !== '\n';
        console.log(`R4T-F2: this engine (${process.version}) ${misread ? 'misreads' : 'reads correctly'} the key after an object literal of that shape`);
        const r = parseClientMessage(k2);
        expect(r.ok ? Object.keys((r.msg as { state: object }).state) : r).toEqual(['a', '\n']);
    });
});
