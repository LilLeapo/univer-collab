/**
 * Round 7 of the storage review (spec 06 REQ-S62, REQ-S63, REQ-S66, §5, §6; findings R7SA-1, R7SB-7, R7SB-8): the
 * root is the directory the storage was made on, not whatever is at its path later; both storages hand out the same
 * entries; what the reviewers' mutants showed untested. Keys with a backslash (REQ-S67) are in
 * `storage.r7.keys.test.ts`, a file of its own: those tests may leave the engine defect of LIM-46 behind them.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../src/index';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { book, setCell, v } from '../../ot/test/helpers';

const F = vi.hoisted(() => ({
    /** opening this directory fails with this code */
    dirOpenFails: null as null | { path: string; code: string },
    /** a look (stat) at this path fails with this code */
    statFails: null as null | { path: string; code: string },
    /** called once, right after the next read of an open file (the snapshot's, in a load) */
    afterFdRead: null as null | (() => void),
}));

vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    return {
        ...fs,
        openSync: (p: string, ...rest: unknown[]) => {
            if (F.dirOpenFails && p === F.dirOpenFails.path) throw Object.assign(new Error(`${F.dirOpenFails.code}: injected, open '${p}'`), { code: F.dirOpenFails.code });
            return (fs.openSync as (...a: unknown[]) => number)(p, ...rest);
        },
        statSync: (p: string, ...rest: unknown[]) => {
            if (F.statFails && p === F.statFails.path) throw Object.assign(new Error(`${F.statFails.code}: injected, stat '${p}'`), { code: F.statFails.code });
            return (fs.statSync as (...a: unknown[]) => unknown)(p, ...rest);
        },
        readFileSync: (p: unknown, ...rest: unknown[]) => {
            const got = (fs.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
            const then = typeof p === 'number' ? F.afterFdRead : null;
            if (then) {
                F.afterFdRead = null;
                then();
            }
            return got;
        },
    };
});

const { FileStorage, Hub, MemoryStorage } = await import('../src/index');

const dirs: string[] = [];
const cwd = process.cwd();
afterEach(() => {
    F.dirOpenFails = null;
    F.statFails = null;
    F.afterFdRead = null;
    process.chdir(cwd);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** a new directory, by its real path */
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r7-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number, data: StoredSnapshot['data'] = { at: rev }): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data, seqs: {} });
const entry = (rev: number): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [{ t: 'rows.insert', sheet: 's', at: 0, n: 1 }], h: `h${rev}` }) as Entry;
const head = (l: { snapshot: StoredSnapshot; entries: Entry[] } | null) => (l ? l.snapshot.rev + l.entries.length : null);
const REPLACED = /the storage root .* is another directory than the one this storage was made on/;
const GONE = /the storage root .* is not there any more/;

describe('R7SA-1 / REQ-S66: the root is the directory the storage was made on', () => {
    /** a root `top/data` with a document at revision 2, and the storage that wrote it */
    async function written() {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        await s.append('doc', entry(2));
        return { top, root, s };
    }

    it('R7SA-1 / REQ-S66 / REQ-S63: a root replaced by another directory while the storage runs is not used: a load of the document, of one never made, and a create fail and say so; nothing is made in it', async () => {
        const { root, s } = await written();
        // a restore script, a deploy step's `mkdir -p`, or a volume that is not mounted any more
        renameSync(root, `${root}.old`);
        mkdirSync(root);
        await expect(s.load('doc')).rejects.toThrow(REPLACED);
        await expect(s.load('new')).rejects.toThrow(REPLACED);
        await expect(s.create('new', snap(0))).rejects.toThrow(REPLACED);
        expect(readdirSync(root)).toEqual([]);
        // the acknowledged document is where it was written
        expect(head(await new FileStorage(`${root}.old`, { fsync: false }).load('doc'))).toBe(2);
    });

    it('R7SA-1 / REQ-S66 / REQ-S90: a document the storage still remembers is refused at its next write, and the load that follows says the root was replaced', async () => {
        const { root, s } = await written();
        renameSync(root, `${root}.old`);
        mkdirSync(root);
        const e = await s.append('doc', entry(3)).catch((x: unknown) => x);
        // REQ-S90 (R8SA-2): the root is looked at before the log is opened, so the refusal says what was replaced
        expect((e as Error).message).toMatch(REPLACED);
        expect(Object.getOwnPropertyDescriptor(e, 'reload')?.value).toBe(true);
        await expect(s.load('doc')).rejects.toThrow(REPLACED);
        expect(readdirSync(root)).toEqual([]);
    });

    it('R7SA-1 / REQ-S66: a root replaced by a copy that holds the documents (a restore while the server runs) is not used either', async () => {
        const { top, root, s } = await written();
        cpSync(root, join(top, 'copy'), { recursive: true });
        renameSync(root, `${root}.old`);
        renameSync(join(top, 'copy'), root);
        s.close();
        await expect(s.load('doc')).rejects.toThrow(REPLACED);
        await expect(s.append('doc', entry(3))).rejects.toThrow(REPLACED);
        await expect(s.create('doc', snap(0))).rejects.toThrow(/exists|another directory/);
    });

    it('R7SA-1 / REQ-S66 / REQ-S50: a replaced root that holds the directory of a document without its snapshot (a creation never acknowledged) is still another directory: a load and a create fail', async () => {
        const { root, s } = await written();
        renameSync(root, `${root}.old`);
        mkdirSync(join(root, 'doc'), { recursive: true });
        mkdirSync(join(root, 'other'));
        await expect(s.load('doc')).rejects.toThrow(REPLACED);
        await expect(s.create('other', snap(0))).rejects.toThrow(REPLACED);
        expect(readdirSync(join(root, 'doc'))).toEqual([]);
        expect(readdirSync(join(root, 'other'))).toEqual([]);
    });

    it('QA4 / REQ-S63: a root moved away with nothing in its place still says it is not there any more', async () => {
        const { root, s } = await written();
        renameSync(root, `${root}.old`);
        await expect(s.load('doc')).rejects.toThrow(GONE);
        await expect(s.create('new', snap(0))).rejects.toThrow(GONE);
    });

    it('R7SA-1 / REQ-S66 / REQ-S27: a root replaced between the read of the snapshot and the look for the log is noticed there: no new log is begun in the other directory, nobody is told of a missing log', async () => {
        const { root, s } = await written();
        s.close();
        const notices: string[] = [];
        const t = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        // the replacement holds the snapshot of the document, not its log
        F.afterFdRead = () => {
            renameSync(root, `${root}.old`);
            mkdirSync(join(root, 'doc'), { recursive: true });
            cpSync(join(`${root}.old`, 'doc', 'snapshot.json'), join(root, 'doc', 'snapshot.json'));
        };
        await expect(t.load('doc')).rejects.toThrow(REPLACED);
        expect(notices).toEqual([]);
        expect(readdirSync(join(root, 'doc'))).toEqual(['snapshot.json']);
    });

    it('REQ-S50 / REQ-S66: a look at the root that fails for another reason than "it is not there" (EIO) is that error, not a root that is gone; once it works again, so does the storage', async () => {
        const { root, s } = await written();
        F.statFails = { path: root, code: 'EIO' };
        for (const call of [() => s.load('doc'), () => s.load('new'), () => s.create('new', snap(0))]) {
            const e = await call().catch((x: unknown) => x);
            expect((e as Error).message).toMatch(/^EIO: injected, stat /);
        }
        F.statFails = null;
        expect(head(await s.load('doc'))).toBe(2);
        expect(readdirSync(root)).toEqual(['doc']);
    });

    it('R7SA-1 / REQ-S66: a relative root is the directory it named when the storage was made: after the process changes its working directory, documents are read and written there, not in another directory of that name', async () => {
        const a = tempDir();
        const b = tempDir();
        mkdirSync(join(b, 'data'));
        process.chdir(a);
        const s = new FileStorage('data', { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        s.close();
        process.chdir(b);
        expect(head(await s.load('doc'))).toBe(1);
        await s.append('doc', entry(2));
        await s.create('new', snap(0));
        expect(head(await new FileStorage(join(a, 'data'), { fsync: false }).load('doc'))).toBe(2);
        expect(readdirSync(join(a, 'data')).sort()).toEqual(['doc', 'new']);
        expect(readdirSync(join(b, 'data'))).toEqual([]);
    });

    it('R7SA-1 / REQ-S66: a root that is a symbolic link is the directory it named when the storage was made: switching the link while it runs (ln -sfn) does not move the storage; a new storage follows the link', async () => {
        const top = tempDir();
        mkdirSync(join(top, 'blue'));
        mkdirSync(join(top, 'green'));
        symlinkSync(join(top, 'blue'), join(top, 'current'));
        const s = new FileStorage(join(top, 'current'), { fsync: false });
        await s.create('doc', snap(0));
        // the switch, as a deploy does it: a new link renamed over the old one
        symlinkSync(join(top, 'green'), join(top, 'next'));
        renameSync(join(top, 'next'), join(top, 'current'));
        s.close();
        await s.append('doc', entry(1));
        await s.create('other', snap(0));
        expect(readdirSync(join(top, 'blue')).sort()).toEqual(['doc', 'other']);
        expect(readdirSync(join(top, 'green'))).toEqual([]);
        expect(await new FileStorage(join(top, 'current'), { fsync: false }).load('doc')).toBeNull();
    });

    it('R7SA-1 / REQ-S66 / REQ-S63: through a Hub that creates documents, a root replaced while it runs does not make an acknowledged document a new one at revision 0: the hello is answered INTERNAL and the operator is told', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new FileStorage(root, { fsync: false }), create: () => book(1, 4, 4), room: { clientId: (k) => k }, onError: (_u, m) => void reports.push(m) });
        const connect = () => {
            const got: { type: string; code?: string; rev?: number }[] = [];
            const peer = hub.accept({ send: (raw) => void got.push(JSON.parse(raw) as { type: string }), close: () => {} });
            return { got, peer };
        };
        const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
        const w = connect();
        await w.peer.message(hello('w'));
        for (const seq of [1, 2]) await w.peer.message(JSON.stringify({ type: 'submit', seq, base: seq - 1, ops: [setCell(0, 0, { c: v(seq) })] }));
        await hub.idle();
        expect(w.got.filter((m) => m.type === 'ack').map((m) => m.rev)).toEqual([1, 2]);
        await w.peer.closed();
        await hub.idle();
        renameSync(root, `${root}.old`);
        mkdirSync(root);
        const again = connect();
        await again.peer.message(hello('w'));
        await hub.idle();
        expect(again.got.map((m) => `${m.type}:${m.code ?? m.rev}`)).toEqual(['error:INTERNAL']);
        expect(reports.at(-1)).toMatch(REPLACED);
        expect(readdirSync(root)).toEqual([]);
        await hub.close();
    });
});

describe('R7SB-7 / §5: both storages hand out the same entries', () => {
    it('R7SB-7 / REQ-S53: an entry comes back from both storages with its keys in the same order, the revision first, whatever the order of the object it was appended from; so does the tail', async () => {
        const root = tempDir();
        const storages: [string, Storage, () => Storage][] = [];
        const m = new MemoryStorage();
        storages.push(['MemoryStorage', m, () => m]);
        storages.push(['FileStorage', new FileStorage(root, { fsync: false }), () => new FileStorage(root, { fsync: false })]);
        const out: Record<string, string[]> = {};
        for (const [name, s, again] of storages) {
            await s.create('doc', snap(0));
            // the revision in the middle of the object
            for (const rev of [1, 2]) await s.append('doc', { client: 'c', seq: rev, rev, user: 'u', ops: [], h: `h${rev}` } as unknown as Entry);
            await s.saveSnapshot('doc', snap(1));
            const l = (await again().load('doc'))!;
            out[name] = [...(l.tail ?? []), ...l.entries].map((e) => JSON.stringify(e));
        }
        expect(out.MemoryStorage).toEqual(out.FileStorage);
        expect(out.FileStorage).toEqual(['{"rev":1,"client":"c","seq":1,"user":"u","ops":[],"h":"h1"}', '{"rev":2,"client":"c","seq":2,"user":"u","ops":[],"h":"h2"}']);
    });
});

describe('R7SB-8: what the reviewers\' mutants showed untested', () => {
    it('R7SB-8 (S3, S5) / REQ-S26 / REQ-S27: a snapshot with text beyond ASCII (Chinese, an emoji, an accent) comes back as it was written, from create and from saveSnapshot, read by a new storage', async () => {
        const root = tempDir();
        const data = { name: '表格 😀 é', cells: { a: '漢字' } };
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0, data));
        expect((await new FileStorage(root, { fsync: false }).load('doc'))!.snapshot.data).toEqual(data);
        await s.append('doc', entry(1));
        const later = { ...data, more: 'ünïcödé' };
        await s.saveSnapshot('doc', snap(1, later));
        expect((await new FileStorage(root, { fsync: false }).load('doc'))!.snapshot.data).toEqual(later);
        // what is on the disk is UTF-8
        expect(readFileSync(join(root, 'doc', 'snapshot.json'), 'utf8')).toContain('ünïcödé');
    });

    it('R7SB-8 (S10) / REQ-S38 / REQ-S55: chunkBytes is at most 2^30: 2^30 is taken, 2^30 + 1 is refused when the storage is made', () => {
        const root = tempDir();
        expect(() => new FileStorage(root, { fsync: false, chunkBytes: 2 ** 30 }).close()).not.toThrow();
        expect(() => new FileStorage(root, { fsync: false, chunkBytes: 2 ** 30 + 1 })).toThrow(/^FileStorage: chunkBytes must be a whole number from 1 to 2\^30, got 1073741825$/);
    });

    it('R7SB-8 (S26) / REQ-S62 / LIM-48: a level above the root that this process may not open because of EPERM ends the walk, as one answering EACCES does', () => {
        for (const code of ['EPERM', 'EACCES']) {
            const top = tempDir();
            F.dirOpenFails = { path: top, code };
            expect(() => new FileStorage(join(top, 'var', 'data')).close(), code).not.toThrow();
            F.dirOpenFails = { path: top, code: 'EIO' };
            expect(() => new FileStorage(join(top, 'var', 'data')), 'another error').toThrow(/EIO/);
            F.dirOpenFails = null;
        }
    });
});
