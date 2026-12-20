/**
 * Keys with a backslash in what a storage keeps (spec 06 REQ-S67, REQ-S64; 10 LIM-46, LIM-49, LIM-50; 02 REQ-M41).
 *
 * A file of its own, run in a worker of its own: on Node 24 (V8 13.6) once an object exists (parsed, or written
 * as an object literal) in which a key that holds a backslash follows some keys, JSON.parse may give a later
 * escaped key in that place as that key, in the whole process (LIM-46). The first test needs an engine without
 * such an object, so stored texts are written here as text, never built from objects; only the tests at the end
 * build such objects, on purpose, and nothing after them needs a clean engine.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../src/index';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage, MemoryStorage } from '../src/index';

const dirs: string[] = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r7k-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, extra: Record<string, unknown> = {}): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [], h: `h${rev}`, ...extra }) as Entry;
const head = (l: { snapshot: StoredSnapshot; entries: Entry[] } | null) => (l ? l.snapshot.rev + l.entries.length : null);
/** what a directory holds: names, bytes and times of its files */
const state = (dir: string) => readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f)).toString('latin1'), statSync(join(dir, f), { bigint: true }).mtimeNs]);
/** every text JSON.parse is given from now on */
function watchParse(): string[] {
    const seen: string[] = [];
    const parse = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
        seen.push(String(text));
        return parse(text, reviver);
    });
    return seen;
}
/** the keys JSON.parse gives for an object whose second key is written `\n` after the key `first` */
const witness = (first: string): string[] => Object.keys(JSON.parse(`{"${first}":0,"\\n":1}`) as object);
const KEYED = /has a key with a backslash, which no document of this version holds \(02 REQ-M41\): it is not parsed \(REQ-S67, LIM-50\); nothing is handed out/;

describe('REQ-S67: a stored text with a key that holds a backslash is not parsed', () => {
    it('REQ-S67 / LIM-46: a snapshot with such a key fails the load before it is parsed, and so leaves no object behind that makes JSON.parse misread a later key in that place', async () => {
        const root = tempDir();
        const dir = join(root, 'doc');
        mkdirSync(dir);
        // `data` is {r7witness: 0, "\": 1}: the key after `r7witness` is one backslash
        writeFileSync(join(dir, 'snapshot.json'), '{"rev":0,"h":"h0","g":"h0","data":{"r7witness":0,"\\\\":1},"seqs":{}}');
        writeFileSync(join(dir, 'log.jsonl'), '');
        const seen = watchParse();
        const e = await new FileStorage(root, { fsync: false }).load('doc').catch((x: unknown) => x);
        vi.restoreAllMocks();
        expect((e as Error).message).toMatch(new RegExp(`^the snapshot of doc ${KEYED.source}`));
        expect(Object.getOwnPropertyDescriptor(e, 'reload')).toBe(undefined);
        expect(seen.filter((t) => t.includes('r7witness'))).toEqual([]);
        // the engine is as clean as before: the key written `\n` in that place is a line break
        expect(witness('r7witness')).toEqual(['r7witness', '\n']);
    });

    for (const spelling of ['\\\\', '\\u005c', '\\u005C']) {
        it(`REQ-S67: a log line with such a key (written ${spelling}) fails the load, and the load an append or a snapshot implies, with its own message at its byte; nothing is cut, set aside or changed, nobody is told, no mark`, async () => {
            const root = tempDir();
            const s = new FileStorage(root, { fsync: false });
            await s.create('doc', snap(0));
            await s.append('doc', entry(1));
            s.close();
            const log = join(root, 'doc', 'log.jsonl');
            const at = statSync(log).size;
            appendFileSync(log, `{"rev":2,"client":"c","seq":2,"user":"u","ops":[],"h":"h2","x":{"a${spelling}b":0}}\n{"rev":3,"cl`);
            const before = state(join(root, 'doc'));
            const notices: string[] = [];
            const t = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
            const seen = watchParse();
            for (const call of [() => t.load('doc'), () => t.append('doc', entry(3)), () => t.saveSnapshot('doc', snap(1))]) {
                const e = await call().catch((x: unknown) => x);
                expect((e as Error).message).toMatch(new RegExp(`^the line of the log of doc at byte ${at} ${KEYED.source}`));
                expect(Object.getOwnPropertyDescriptor(e, 'reload')).toBe(undefined);
            }
            vi.restoreAllMocks();
            expect(seen.filter((t) => t.includes('"x":{"a'))).toEqual([]);
            expect(state(join(root, 'doc'))).toEqual(before);
            expect(notices).toEqual([]);
        });
    }

    it('REQ-S67 / REQ-S64: a key with another escape (a line break, a quote, a tab) is no such key: it is parsed, checked as REQ-S64 says, and handed out', async () => {
        const root = tempDir();
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1, { x: { 'a\nb': 1, 'q"': 2, 't\tt': 3 }, y: 'back\\slash' }));
        const l = await new FileStorage(root, { fsync: false }).load('doc');
        expect((l!.entries[0] as unknown as { x: unknown; y: unknown }).x).toEqual({ 'a\nb': 1, 'q"': 2, 't\tt': 3 });
        expect((l!.entries[0] as unknown as { y: unknown }).y).toBe('back\\slash');
    });
});

// From here on the tests build objects with such keys on purpose: nothing after them needs a clean engine.
describe('REQ-S67: what the storage would not read, it does not write', () => {
    /** {a\b: 1}, built without an object literal or a parse */
    const keyed = () => Object.fromEntries([['a\\b', 1]]) as Record<string, number>;

    it('REQ-S67 / REQ-S54 / LIM-51: create, saveSnapshot and append refuse a snapshot (one whose `seqs` has a client id with a backslash among them) or an entry with such a key before anything is written; the document goes on as before', async () => {
        const root = tempDir();
        const s = new FileStorage(root, { fsync: false });
        await expect(s.create('doc', { ...snap(0), seqs: Object.fromEntries([['a\\b', [1, 1, 'h1']]]) as StoredSnapshot['seqs'] })).rejects.toThrow(/^the snapshot of doc has a key with a backslash, which this storage would not read back \(REQ-S67, LIM-50\); nothing is written$/);
        expect(readdirSync(root)).toEqual([]);
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        const before = state(join(root, 'doc'));
        await expect(s.append('doc', entry(2, { x: keyed() }))).rejects.toThrow(/^the entry of doc at revision 2 has a key with a backslash, which this storage would not read back \(REQ-S67, LIM-50\); nothing is written$/);
        await expect(s.saveSnapshot('doc', { ...snap(1), data: { at: 1, x: keyed() } })).rejects.toThrow(/^the snapshot of doc has a key with a backslash/);
        expect(state(join(root, 'doc'))).toEqual(before);
        await s.append('doc', entry(2));
        await s.saveSnapshot('doc', snap(2));
        expect(head(await new FileStorage(root, { fsync: false }).load('doc'))).toBe(2);
    });

    it('REQ-S67 / §5: MemoryStorage refuses such a key as FileStorage does (since the round-6 protocol fix; its own tests are in storage.memory.r6.test.ts)', async () => {
        const m: Storage = new MemoryStorage();
        await expect(m.create('doc', { ...snap(0), data: { x: keyed() } })).rejects.toThrow(/^the snapshot of doc has a key with a backslash/);
        await m.create('doc', snap(0));
        await expect(m.append('doc', entry(1, { x: keyed() }))).rejects.toThrow(/^the entry of doc at revision 1 has a key with a backslash/);
        expect((await m.load('doc'))!.entries).toEqual([]);
    });

    it('R4T-F2 / REQ-S64 / LIM-49: once this process holds an object with a backslash key in some place, a document whose entry has an escaped key in that place loads with the right key or fails; it never loads with the other key', async () => {
        // the object that leaves the defect behind, as something else in the process may build it (LIM-46)
        const seed = JSON.parse('{"r7seed":0,"\\\\":0}') as object;
        expect(Object.keys(seed)).toEqual(['r7seed', '\\']);
        for (const kind of ['FileStorage', 'MemoryStorage'] as const) {
            const root = tempDir();
            const s: Storage = kind === 'FileStorage' ? new FileStorage(root, { fsync: false }) : new MemoryStorage();
            await s.create('two', snap(0));
            await s.append('two', entry(1, { r7seed: 0, '\n': 0 }));
            const reader: Storage = kind === 'FileStorage' ? new FileStorage(root, { fsync: false }) : s;
            const got = await reader.load('two').then((l) => Object.keys(l!.entries[0]!), (e: Error) => e.message);
            if (typeof got === 'string') expect(got, kind).toMatch(/cannot be read back/);
            else {
                expect(got, kind).toContain('\n');
                expect(got, kind).not.toContain('\\');
            }
        }
    });
});
