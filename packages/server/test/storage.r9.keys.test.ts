/**
 * Round 9 of the storage review, keys with a backslash (spec 06 §5, REQ-S67, LIM-46, LIM-50; finding R9SA-4):
 * `MemoryStorage` looks for such a key before every `JSON.parse` of a text it keeps, the texts a copy put back by
 * `restore` brought included. In a file of its own: a text with such a key, parsed, makes this process misread later
 * keys (LIM-46); every test here reads that last.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { hasKeyWithBackslash } from '@univer-collab/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStorage } from '../src/index';

const parse = JSON.parse;
/** the texts with such a key that JSON.parse is handed during `f` */
async function keyedParsed(f: () => unknown): Promise<{ keyed: string[]; error: unknown }> {
    const seen: string[] = [];
    vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: (this: unknown, k: string, v: unknown) => unknown) => {
        seen.push(String(text));
        return parse(text, reviver);
    }) as typeof JSON.parse);
    let error: unknown = null;
    try {
        await f();
    } catch (e) {
        error = e;
    }
    vi.restoreAllMocks();
    return { keyed: seen.filter((t) => hasKeyWithBackslash(t)), error };
}
/** LIM-46: how this process reads the second key of `{"<first>":0,"\n":1}` */
const second = (first: string): string => Object.keys(parse(`{"${first}":0,"\\n":1}`) as object)[1]!;
afterEach(() => void vi.restoreAllMocks());

const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: {}, seqs: {} });
const KEYED = /has a key with a backslash, which no document of this version holds \(02 REQ-M41\): it is not parsed \(REQ-S67, LIM-50\); nothing is handed out$/;

describe('R9SA-4 / REQ-S67: MemoryStorage parses no text with a key that holds a backslash', () => {
    it('R9SA-4 / REQ-S67 / LIM-46: restore of a copy without `at` whose snapshot has such a key: it is not parsed for its revision; restore throws, and nothing is put back', async () => {
        expect(second('rev')).toBe('\n');
        const m = new MemoryStorage();
        const snapshot = '{"rev":0,"\\\\":1}';
        expect(hasKeyWithBackslash(snapshot)).toBe(true);
        const { keyed, error } = await keyedParsed(() => m.restore('doc', { snapshot, entries: [], last: 0 }));
        expect(keyed).toEqual([]);
        expect((error as Error)?.message).toMatch(KEYED);
        expect(await m.load('doc')).toBe(null);
        expect(second('rev')).toBe('\n');
    });

    it('R9SA-4 / R10SA-4 / REQ-S67 / REQ-S115 / LIM-46: saveSnapshot over a copy put back whose kept entry has such a key and does not begin with {"rev":N: it is not parsed for its revision (no entry, R10SA-4); the snapshot is refused and nothing is changed', async () => {
        expect(second('a')).toBe('\n');
        const m = new MemoryStorage();
        m.keepTail = 0;
        const odd = '{"a":0,"\\\\":1,"rev":1,"client":"c","seq":1,"user":"u","ops":[],"h":"h1"}';
        expect(hasKeyWithBackslash(odd)).toBe(true);
        m.restore('doc', { snapshot: JSON.stringify(snap(0)), at: 0, entries: [odd], last: 1 });
        const before = JSON.stringify(m.backup('doc'));
        const { keyed, error } = await keyedParsed(() => m.saveSnapshot('doc', snap(1)));
        expect(keyed).toEqual([]);
        // round 10 (R10SA-4): a line that does not begin as the storage writes one is no entry, as in FileStorage's log
        expect((error as Error)?.message).toBe('corrupt log for doc at entry 0');
        expect(JSON.stringify(m.backup('doc'))).toBe(before);
        expect(second('a')).toBe('\n');
    });

    it('R10SA-4 / REQ-S53 / REQ-S115: an entry put back that does not begin with {"rev":N and has no such key is no entry either: its revision is not guessed, the snapshot is refused, nothing is changed, and a load says what FileStorage says of such a line', async () => {
        const m = new MemoryStorage();
        m.keepTail = 0;
        const odd = JSON.stringify({ client: 'c', rev: 1, seq: 1, user: 'u', ops: [], h: 'h1' } satisfies Partial<Entry>);
        m.restore('doc', { snapshot: JSON.stringify(snap(0)), entries: [odd], last: 1 });
        const before = JSON.stringify(m.backup('doc'));
        await expect(m.saveSnapshot('doc', snap(1))).rejects.toThrow(/^corrupt log for doc at entry 0$/);
        expect(JSON.stringify(m.backup('doc'))).toBe(before);
        await expect(m.load('doc')).rejects.toThrow(/^corrupt log for doc at entry 0$/);
    });
});
