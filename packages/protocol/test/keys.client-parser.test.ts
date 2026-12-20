/**
 * REQ-P29 [R4T-F2], in a file of its own: nothing else in this worker makes an object with a key that holds a
 * backslash. Frames are written as text, never as object literals: on Node 24 (V8 13.6) an object of the shape
 * {a, "\"} anywhere in the process, parsed or written as a literal, makes JSON.parse read a later escaped key in that
 * place ("\n") as "\" (the round-trip check of REQ-P28 then refuses the frame).
 */
import { describe, expect, it } from 'vitest';
import { parseClientMessage } from '../src/index';

describe('a key with a backslash is refused before JSON.parse (REQ-P29) [R4T-F2]', () => {
    it('after a client frame with a key that holds a backslash was handed to the parser, a frame with an escaped key in that place is read with its own key', () => {
        // {"type":"presence","state":{"a":0,"\\":1}}: the key after "a" is one backslash
        const k1 = '{"type":"presence","state":{"a":0,"\\\\":1}}';
        // the same place, the key a newline, written with an escape
        const k2 = '{"type":"presence","state":{"a":0,"\\n":1}}';
        expect(parseClientMessage(k1)).toEqual({ ok: false, error: 'frame has a key with a backslash' });
        const r = parseClientMessage(k2);
        expect(r.ok ? Object.keys((r.msg as { state: object }).state) : r).toEqual(['a', '\n']);
    });
});
