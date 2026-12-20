/**
 * Round 8 of the storage review, keys with a backslash (spec 06 REQ-S25, REQ-S27, REQ-S67; finding R8SB-4, its
 * mutants A7 and A8): `append` and `saveSnapshot` refuse such a key before anything is written, and that is also
 * before the load they imply for a document they do not remember, which may cut a torn line, begin a missing log and
 * tell the operator. A file of its own (LIM-46): the values here are made with keys that hold a backslash. They are
 * built with `Object.defineProperty`, only ever written out by the storage's own `JSON.stringify`, and refused
 * before they are written; nothing here parses such a key.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileStorage } from '../src/index';

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const snap = (rev: number, data: StoredSnapshot['data'] = { at: rev }): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data, seqs: {} });
const entry = (rev: number, more: Record<string, unknown> = {}): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [], h: `h${rev}`, ...more }) as Entry;
/** an object with one key, `a\b`, that holds a backslash */
function keyed(): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    Object.defineProperty(o, 'a\\b', { value: 1, enumerable: true });
    return o;
}
/** names and bytes of what a directory holds */
const listing = (dir: string) => readdirSync(dir).sort().map((n) => `${n}:${readFileSync(join(dir, n)).length}`);

/** a document at revision 1, written by a storage that is then gone; its directory is damaged as `how` says */
async function damaged(how: 'log removed' | 'torn last line') {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r8k-')));
    dirs.push(root);
    const first = new FileStorage(root, { fsync: false });
    await first.create('doc', snap(0));
    await first.append('doc', entry(1));
    const dir = join(root, 'doc');
    if (how === 'log removed') rmSync(join(dir, 'log.jsonl'));
    else appendFileSync(join(dir, 'log.jsonl'), '{"rev":2,"cli');
    return { root, dir };
}

describe('R8SB-4 (A7, A8) / REQ-S67 / REQ-S25: a key with a backslash is refused before the load a write implies', () => {
    for (const how of ['log removed', 'torn last line'] as const) {
        for (const call of ['append', 'saveSnapshot'] as const) {
            it(`R8SB-4 (${call === 'append' ? 'A7' : 'A8'}) / REQ-S67: ${call} of such a value, on a document the storage does not remember (${how}), is refused and leaves the directory as it was; the operator is told nothing`, async () => {
                const { root, dir } = await damaged(how);
                const before = listing(dir);
                const notices: string[] = [];
                const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
                const e = await (call === 'append' ? s.append('doc', entry(2, { x: keyed() })) : s.saveSnapshot('doc', snap(1, keyed() as StoredSnapshot['data']))).catch((x: unknown) => x);
                expect((e as Error).message).toMatch(/has a key with a backslash, which this storage would not read back \(REQ-S67, LIM-50\); nothing is written$/);
                expect(listing(dir)).toEqual(before);
                expect(notices).toEqual([]);
            });
        }
    }

    for (const how of ['log removed', 'torn last line'] as const) {
        it(`REQ-S27: control: a load of the same document (${how}) does change the directory and tells the operator when the log is missing, so a refusal that came after the load would show`, async () => {
            const { root, dir } = await damaged(how);
            const before = listing(dir);
            const notices: string[] = [];
            await new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) }).load('doc');
            expect(listing(dir)).not.toEqual(before);
            expect(notices).toHaveLength(how === 'log removed' ? 1 : 0);
        });
    }
});
