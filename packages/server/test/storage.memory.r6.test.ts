/**
 * 06 REQ-S67, §5 (the storage record's departure 1, `2026-12-07-r7-triage-storage.md` §3): `MemoryStorage` refuses a key with a backslash as `FileStorage` does. It used to keep and
 * hand out such a key, so that the tests of what a room does with one could only be written against it, and what a
 * room would see from a real storage (a refusal) went untested.
 *
 * A file of its own: the objects with such a key are built with `Object.fromEntries`, never parsed, and a text that
 * holds one is written as text; but a mutant that removes the check makes the storage parse it, which leaves the
 * defect of LIM-46 behind in the whole process. Nothing after it here needs a clean engine.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { MemoryStorage } from '../src/index';

const snap = (rev: number, data: Record<string, unknown> = { at: rev }): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: data as StoredSnapshot['data'], seqs: {} });
const entry = (rev: number, extra: Record<string, unknown> = {}): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [], h: `h${rev}`, ...extra }) as Entry;
/** an object with the key `a\b`, never parsed */
const keyed = (): Record<string, unknown> => Object.fromEntries([['a\\b', 1]]);

describe('REQ-S67 / §5 (the storage record\'s departure 1): MemoryStorage refuses a key with a backslash as FileStorage does', () => {
    it('REQ-S67: create, append and saveSnapshot refuse what would hold one, and write nothing', async () => {
        const m = new MemoryStorage();
        await expect(m.create('doc', snap(0, { x: keyed() }))).rejects.toThrow('the snapshot of doc has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written');
        expect(await m.load('doc')).toBeNull();
        await m.create('doc', snap(0));
        await expect(m.append('doc', entry(1, { x: keyed() }))).rejects.toThrow('the entry of doc at revision 1 has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written');
        await m.append('doc', entry(1));
        await expect(m.saveSnapshot('doc', snap(1, { x: keyed() }))).rejects.toThrow('the snapshot of doc has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written');
        const l = (await m.load('doc'))!;
        expect(l.snapshot).toEqual(snap(0));
        expect(l.entries).toEqual([entry(1)]);
        expect(m.appends).toBe(1);
    });

    it('REQ-S67: a text put back by restore that holds such a key is not parsed: load refuses it and names it', async () => {
        const m = new MemoryStorage();
        const parse = vi.spyOn(JSON, 'parse');
        m.restore('doc', { snapshot: '{"rev":0,"h":"h0","g":"h0","data":{"x":{"a\\\\b":1}},"seqs":{}}', at: 0, entries: [], last: 0 });
        await expect(m.load('doc')).rejects.toThrow('the snapshot of doc has a key with a backslash, which no document of this version holds (02 REQ-M41): it is not parsed (REQ-S67, LIM-50); nothing is handed out');
        m.restore('doc', { snapshot: JSON.stringify(snap(0)), at: 0, entries: ['{"rev":1,"client":"c","seq":1,"user":"u","ops":[],"h":"h1","x":{"a\\u005cb":1}}'], last: 1 });
        await expect(m.load('doc')).rejects.toThrow('the line of the log of doc at entry 0 has a key with a backslash, which no document of this version holds (02 REQ-M41): it is not parsed (REQ-S67, LIM-50); nothing is handed out');
        expect(parse.mock.calls.map((c) => String(c[0])).filter((t) => t.includes('\\'))).toEqual([]);
        parse.mockRestore();
    });
});
