/**
 * REQ-P29 [R4T-F2] for frames from the server, in a file of its own (see keys.client-parser.test.ts): frames are
 * written as text, never as object literals with a key that holds a backslash.
 */
import { describe, expect, it } from 'vitest';
import { parseServerMessage } from '../src/index';

describe('a key with a backslash is refused before JSON.parse, in frames from the server too (REQ-P29) [R4T-F2]', () => {
    it('after a server frame with a key that holds a backslash was handed to the parser, a frame with an escaped key in that place is read with its own key', () => {
        // a presence of another client whose state has the key "\" after "a"
        const k1 = '{"type":"presence","client":"c","user":"u","state":{"a":0,"\\\\":1}}';
        const k2 = '{"type":"presence","client":"c","user":"u","state":{"a":0,"\\n":1}}';
        expect(parseServerMessage(k1)).toEqual({ ok: false, error: 'frame has a key with a backslash' });
        const r = parseServerMessage(k2);
        expect(r.ok ? Object.keys((r.msg as { state: object }).state) : r).toEqual(['a', '\n']);
    });
});
