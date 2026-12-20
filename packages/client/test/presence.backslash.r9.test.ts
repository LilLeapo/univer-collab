/**
 * R9P-B3 (07 REQ-C60, 05 REQ-P29, 10 LIM-46), in a file of its own: the only objects with a key that holds a backslash
 * in this worker are the ones built here, by assignment (an object literal would make the shape by itself, see
 * packages/protocol/test/keys.literal-seed.test.ts). `setPresence` looked for keys with a backslash AFTER it had read
 * the state's text with `JSON.parse`; on Node 24 (V8 13.6) that parse makes the shape a later `JSON.parse` of an escaped
 * key in that place follows (R4T-F2), so a state it refused had made, in the client's process, what REQ-P29 exists to
 * keep from being made. The scan of the text now comes first, as in the server's parser.
 */
import { describe, expect, it, vi } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { parseServerMessage } from '@univer-collab/protocol';
import { ModelEditor } from '../src/editor';
import { Session } from '../src/session';

const frame = '{"type":"presence","client":"x","user":"u","state":{"a":0,"\\n":1}}';
const read = () => {
    const r = parseServerMessage(frame);
    return r.ok ? { ok: true, keys: Object.keys((r.msg as { state: object }).state) } : { ok: false, error: r.error };
};
const session = () => new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => { throw new Error('not started'); } });

describe('R9P-B3 / REQ-C60: setPresence scans for a backslash before it parses', () => {
    it('REQ-C60 / REQ-P29: a state with a key that holds a backslash is refused without any JSON.parse of its text', () => {
        const s = session();
        const st: Record<string, unknown> = {};
        st.a = 0;
        st['x\\y'] = 1;
        const parse = vi.spyOn(JSON, 'parse');
        try {
            expect(() => s.setPresence(st as never)).toThrow(/key with a backslash/);
            expect(parse.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('\\\\'))).toEqual([]);
        } finally {
            parse.mockRestore();
        }
        s.close();
    });

    it('REQ-C60 / LIM-46 (reviewer B\'s g1): after a refused state with the key "\\\\" after "a", the client\'s parser still reads a presence frame with the key "\\n" in that place (it was: the refused state had made the shape, and the frame was refused)', () => {
        expect(read()).toEqual({ ok: true, keys: ['a', '\n'] });
        const s = session();
        const st: Record<string, unknown> = {};
        st.a = 0;
        st['\\'] = 1;
        expect(() => s.setPresence(st as never)).toThrow(/key with a backslash/);
        expect(read()).toEqual({ ok: true, keys: ['a', '\n'] });
        s.close();
    });
});
