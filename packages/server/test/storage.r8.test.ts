/**
 * Round 8 of the storage review (spec 06 REQ-S63, REQ-S64, REQ-S66, REQ-S90, LIM-27, LIM-77; findings R8SA-1,
 * R8SA-2, R8SA-3, R8SB-4 (A2, A14), doubt QA1): a root replaced while a load, a create or a write is under way, a
 * root replaced by a copy made of hard links, and what the reviewers' mutants showed untested. The replacement is
 * made at a chosen call to node:fs (`mv data data.old; mv copy data`), as storage.r7.test.ts does after a read.
 * Keys with a backslash are in `storage.r8.keys.test.ts`, a file of its own.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { book, setCell, v } from '../../ot/test/helpers';

const H = vi.hoisted(() => ({
    /** called before each of these calls, with the path (of a descriptor: the path it was opened by) */
    before: null as null | ((call: 'open' | 'stat' | 'mkdir' | 'rename' | 'read', path: string) => void),
    /** called right after a look (statSync) and after a file is read whole (readFileSync) */
    after: null as null | ((call: 'stat' | 'read', path: string) => void),
    paths: new Map<number, string>(),
    /** a look at this path answers another device number, the same inode number (the top directory of another volume) */
    otherDevice: null as null | string,
}));

vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    const pathOf = (p: unknown) => (typeof p === 'number' ? (H.paths.get(p) ?? `fd:${p}`) : String(p));
    return {
        ...fs,
        openSync: (p: string, ...rest: unknown[]) => {
            H.before?.('open', p);
            const fd = (fs.openSync as (...a: unknown[]) => number)(p, ...rest);
            H.paths.set(fd, p);
            return fd;
        },
        statSync: (p: string, ...rest: unknown[]) => {
            H.before?.('stat', p);
            const got = (fs.statSync as (...a: unknown[]) => unknown)(p, ...rest) as { dev: number | bigint } | undefined;
            H.after?.('stat', p);
            if (got && H.otherDevice === p) return Object.assign(Object.create(Object.getPrototypeOf(got) as object) as object, got, { dev: typeof got.dev === 'bigint' ? got.dev + 7n : got.dev + 7 });
            return got;
        },
        mkdirSync: (p: string, ...rest: unknown[]) => {
            H.before?.('mkdir', String(p));
            return (fs.mkdirSync as (...a: unknown[]) => unknown)(p, ...rest);
        },
        renameSync: (from: string, to: string) => {
            H.before?.('rename', from);
            return fs.renameSync(from, to);
        },
        readSync: (fd: number, ...rest: unknown[]) => {
            H.before?.('read', pathOf(fd));
            return (fs.readSync as (...a: unknown[]) => number)(fd, ...rest);
        },
        readFileSync: (p: unknown, ...rest: unknown[]) => {
            const got = (fs.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
            H.after?.('read', pathOf(p));
            return got;
        },
    };
});

const { FileStorage, Hub } = await import('../src/index');

const dirs: string[] = [];
afterEach(() => {
    H.before = null;
    H.after = null;
    H.otherDevice = null;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** a new directory, by its real path; the roots of the tests are in it, never the system's temporary directory itself */
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r8-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [], h: `h${rev}` }) as Entry;
const head = (l: { snapshot: StoredSnapshot; entries: Entry[] } | null) => (l ? l.snapshot.rev + l.entries.length : null);
const REPLACED = /^the storage root .* is another directory than the one this storage was made on/;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error) => e.message);
const marked = (e: unknown) => Object.getOwnPropertyDescriptor(e, 'reload')?.value === true;

/** the revisions of the lines of a log, read as text (a line begins `{"rev":N`) */
function revsIn(file: string): number[] {
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => Number(/^\{"rev":(\d+)/.exec(l)![1]));
}
/** what a directory holds: names and sizes, the inode of each file */
function contents(dir: string): string[] {
    return readdirSync(dir).sort().map((n) => `${n}:${statSync(join(dir, n)).size}:${statSync(join(dir, n)).ino}`);
}
/** the directory at `root`'s path becomes `other`; the root goes to `root.old` */
function swap(root: string, other: string): void {
    renameSync(root, `${root}.old`);
    renameSync(other, root);
}
/** a copy of `root` made of hard links (`cp -al`): new directories, the same files */
function linkCopy(root: string, to: string): void {
    mkdirSync(to);
    for (const d of readdirSync(root)) {
        mkdirSync(join(to, d));
        for (const f of readdirSync(join(root, d))) linkSync(join(root, d, f), join(to, d, f));
    }
}

/** a root `top/data` with `doc` at revision 2 (snapshot 0, entries 1 and 2), and the storage that wrote it */
async function written(opts: ConstructorParameters<typeof FileStorage>[1] = {}) {
    const top = tempDir();
    const root = join(top, 'data');
    const s = new FileStorage(root, { fsync: false, ...opts });
    await s.create('doc', snap(0));
    await s.append('doc', entry(1));
    await s.append('doc', entry(2));
    return { top, root, s };
}

describe('R8SA-1 / REQ-S90: a root replaced while a load is under way is neither read nor changed nor remembered', () => {
    it('R8SA-1 (a) / REQ-S90: a copy that holds the document, put at the root\'s path right after the look that follows the look for snapshot.json: the load fails, nothing is remembered, the copy is not written', async () => {
        const { top, root, s } = await written();
        s.close();
        cpSync(root, join(top, 'copy'), { recursive: true });
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'open' && p === join(root, 'doc', 'snapshot.json')) {
                armed = false;
                swap(root, join(top, 'copy'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(REPLACED);
        H.before = null;
        // nothing was remembered: the next write reads the document again, and finds the root replaced
        expect(await outcome(s.append('doc', entry(3)))).toMatch(REPLACED);
        expect(revsIn(join(root, 'doc', 'log.jsonl'))).toEqual([1, 2]);
        expect(revsIn(join(`${root}.old`, 'doc', 'log.jsonl'))).toEqual([1, 2]);
    });

    it('R8SA-1 (b) / REQ-S90 / REQ-S37: a backup older than the snapshot, put at the root\'s path between the read of the snapshot and the look for the log: the load fails before anything is changed; the backup is as it was, nobody is told of a log set aside', async () => {
        const { top, root, s } = await written();
        cpSync(root, join(top, 'backup'), { recursive: true });
        for (const r of [3, 4, 5]) await s.append('doc', entry(r));
        await s.saveSnapshot('doc', snap(3));
        s.close();
        const backup = contents(join(top, 'backup', 'doc'));
        const notices: string[] = [];
        const t = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'stat' && p === join(root, 'doc', 'log.jsonl')) {
                armed = false;
                swap(root, join(top, 'backup'));
            }
        };
        expect(await outcome(t.load('doc'))).toMatch(REPLACED);
        H.before = null;
        expect(notices).toEqual([]);
        expect(contents(join(root, 'doc'))).toEqual(backup);
        // the operator's restore, finished by a restart, opens the backup as it was taken
        expect(head(await new FileStorage(root, { fsync: false }).load('doc'))).toBe(2);
        // and the root that was moved away still holds everything that was acknowledged
        expect(head(await new FileStorage(`${root}.old`, { fsync: false }).load('doc'))).toBe(5);
    });

    it('R8SA-1 / REQ-S90: a root replaced after both files were opened, while the log is read: the load fails (what was read may be right, but the root is not there any more) and neither directory is changed', async () => {
        const { top, root, s } = await written();
        // a torn last line: a load that went on would cut it
        writeFileSync(join(root, 'doc', 'log.jsonl'), `${readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8')}{"rev":3,"cl`);
        s.close();
        cpSync(root, join(top, 'copy'), { recursive: true });
        const before = [contents(join(root, 'doc')), contents(join(top, 'copy', 'doc'))];
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'read' && p === join(root, 'doc', 'log.jsonl')) {
                armed = false;
                swap(root, join(top, 'copy'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(REPLACED);
        H.before = null;
        expect([contents(join(`${root}.old`, 'doc')), contents(join(root, 'doc'))]).toEqual(before);
    });

    it('R8SA-1 / REQ-S90 / REQ-S37 (R16SA-2: told once it is done): a root replaced while the operator is told that a log is set aside: nothing is set aside in the directory put there; the root it was set aside in is as told; the load fails', async () => {
        const { top, root, s } = await written();
        for (const r of [3, 4]) await s.append('doc', entry(r));
        await s.saveSnapshot('doc', snap(4));
        s.close();
        // a log that ends before the snapshot (a backup whose snapshot is newer than its log)
        const log = readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean);
        writeFileSync(join(root, 'doc', 'log.jsonl'), `${log.slice(0, 2).join('\n')}\n`);
        cpSync(root, join(top, 'copy'), { recursive: true });
        const before = [contents(join(root, 'doc')), contents(join(top, 'copy', 'doc'))];
        const notices: string[] = [];
        const t = new FileStorage(root, {
            fsync: false,
            onNotice: (_u, m) => {
                notices.push(m);
                swap(root, join(top, 'copy'));
            },
        });
        expect(await outcome(t.load('doc'))).toMatch(REPLACED);
        expect(notices).toHaveLength(1);
        // the directory put there is as it was; in the root that was there when it was done, the log is set aside and a
        // new one begun, as the operator was told
        expect(contents(join(root, 'doc'))).toEqual(before[1]);
        const old = join(`${root}.old`, 'doc');
        expect(readdirSync(old).sort()).toEqual(['log.jsonl', 'log.jsonl.before-4', 'snapshot.json']);
        expect([readFileSync(join(old, 'log.jsonl'), 'utf8'), `${readFileSync(join(old, 'log.jsonl.before-4'), 'utf8')}`]).toEqual(['', `${log.slice(0, 2).join('\n')}\n`]);
        expect(notices[0]).toContain(`it is moved to ${join(root, 'doc', 'log.jsonl')}.before-4 and a new log starts`);
    });

    it('R8SA-1 / REQ-S90 / REQ-S27 (R16SA-2: told once it is done): a root replaced while the operator is told that the log is missing: no log is begun in the directory put there, not even its temporary file; the root it was begun in is as told', async () => {
        const { top, root, s } = await written();
        s.close();
        rmSync(join(root, 'doc', 'log.jsonl'));
        cpSync(root, join(top, 'copy'), { recursive: true });
        const calls: string[] = [];
        const t = new FileStorage(root, {
            fsync: false,
            onNotice: () => {
                swap(root, join(top, 'copy'));
                H.before = (call, p) => void calls.push(`${call} ${p.slice(root.length)}`);
            },
        });
        expect(await outcome(t.load('doc'))).toMatch(REPLACED);
        H.before = null;
        expect(calls.filter((c) => c.startsWith('open') || c.startsWith('rename'))).toEqual([]);
        expect(readdirSync(join(root, 'doc'))).toEqual(['snapshot.json']);
        expect(readdirSync(join(`${root}.old`, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(readFileSync(join(`${root}.old`, 'doc', 'log.jsonl'), 'utf8')).toBe('');
    });

    it('R8SA-1 / REQ-S90 / REQ-S97 / LIM-27: a root replaced right before the new empty log is made (R9SA-1: in place, no temporary file): the one change after the last look, an empty log where there was none, is in the directory put there; the load fails, the root is as it was', async () => {
        const { top, root, s } = await written();
        s.close();
        rmSync(join(root, 'doc', 'log.jsonl'));
        cpSync(root, join(top, 'copy'), { recursive: true });
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'open' && p === join(root, 'doc', 'log.jsonl')) {
                armed = false;
                swap(root, join(top, 'copy'));
            }
        };
        const t = new FileStorage(root, { fsync: false, onNotice: () => {} });
        expect(await outcome(t.load('doc'))).toMatch(REPLACED);
        H.before = null;
        expect(armed).toBe(false);
        expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8')).toBe('');
        expect(readdirSync(join(`${root}.old`, 'doc'))).toEqual(['snapshot.json']);
    });

    it('R8SA-1 / REQ-S90 / REQ-S51: a root replaced at the last step of a load (the sync of the root, with fsync on): the load fails and nothing is remembered', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root);
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        s.close();
        cpSync(root, join(top, 'copy'), { recursive: true });
        let armed = true;
        let seen = 0;
        H.before = (call, p) => {
            // the load opens the document directory, then the root, to sync them; the root is put in place before the second
            if (armed && call === 'open' && p === join(root, 'doc')) seen++;
            if (armed && seen === 1 && call === 'open' && p === root) {
                armed = false;
                swap(root, join(top, 'copy'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(REPLACED);
        H.before = null;
        expect(armed).toBe(false);
        expect(await outcome(s.append('doc', entry(2)))).toMatch(REPLACED);
        expect(revsIn(join(`${root}.old`, 'doc', 'log.jsonl'))).toEqual([1]);
    });

    it('R8SA-1 (e) / REQ-S90: through a Hub, a hello whose load straddles a restore (the backup put in place while the snapshot is read) is answered INTERNAL; the backup is left as it was taken and opens after a restart', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const reports: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage: new FileStorage(root, { fsync: false }), create: () => book(1, 4, 4), room: { clientId: (k) => k, limits: { SNAPSHOT_EVERY: 3 } }, onError: (_u, m) => void reports.push(m) });
        const connect = () => {
            const got: { type: string; code?: string; rev?: number }[] = [];
            const peer = hub.accept({ send: (raw) => void got.push(JSON.parse(raw) as { type: string }), close: () => {} });
            return { got, peer };
        };
        const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
        const submit = (seq: number) => JSON.stringify({ type: 'submit', seq, base: seq - 1, ops: [setCell(0, seq % 4, { c: v(seq) })] });
        const w = connect();
        await w.peer.message(hello('w'));
        for (const seq of [1, 2]) await w.peer.message(submit(seq));
        await hub.idle();
        cpSync(root, join(top, 'backup'), { recursive: true });
        for (const seq of [3, 4, 5]) await w.peer.message(submit(seq));
        await hub.idle();
        expect(w.got.filter((m) => m.type === 'ack').map((m) => m.rev)).toEqual([1, 2, 3, 4, 5]);
        await w.peer.closed();
        await hub.idle();
        const backup = contents(join(top, 'backup', 'doc'));
        let armed = true;
        H.after = (call, p) => {
            if (armed && call === 'read' && p === join(root, 'doc', 'snapshot.json')) {
                armed = false;
                swap(root, join(top, 'backup'));
            }
        };
        const r = connect();
        await r.peer.message(hello('w'));
        await hub.idle();
        H.after = null;
        expect(r.got.map((m) => `${m.type}:${m.code ?? m.rev}`)).toEqual(['error:INTERNAL']);
        expect(reports.at(-1)).toMatch(/another directory than the one this storage was made on/);
        expect(contents(join(root, 'doc'))).toEqual(backup);
        // the process dies here; the next one opens the backup at the revision it was taken at
        expect(head(await new FileStorage(root, { fsync: false }).load('doc'))).toBe(2);
        await hub.close();
    });
});

describe('R8SA-1 / REQ-S90: a root replaced while a document is made', () => {
    it('R8SA-1 (c) / R9SA-3 / REQ-S90: another directory put at the root\'s path between the look at the root and the making of the document directory: the create fails, and the directory it made there is left as it is (nothing tells which directory the mkdir reached)', async () => {
        const { top, root, s } = await written();
        mkdirSync(join(top, 'empty'));
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'mkdir' && p === join(root, 'new')) {
                armed = false;
                swap(root, join(top, 'empty'));
            }
        };
        expect(await outcome(s.create('new', snap(0)))).toMatch(REPLACED);
        H.before = null;
        expect(readdirSync(root)).toEqual(['new']);
        expect(readdirSync(join(root, 'new'))).toEqual([]);
        expect(readdirSync(`${root}.old`)).toEqual(['doc']);
    });

    it('R8SA-1 / REQ-S90: a root replaced after the document was written, before it is remembered: the create fails and nothing is remembered', async () => {
        const { top, root, s } = await written();
        mkdirSync(join(top, 'empty'));
        let armed = true;
        H.after = (call, p) => {
            // the create's look for snapshot.json finds none (and throws); the first look that finds one is its look at the snapshot it wrote (REQ-S97), the last step but one
            if (armed && call === 'stat' && p === join(root, 'new', 'snapshot.json')) {
                armed = false;
                swap(root, join(top, 'empty'));
            }
        };
        expect(await outcome(s.create('new', snap(0)))).toMatch(REPLACED);
        H.after = null;
        expect(await outcome(s.append('new', entry(1)))).toMatch(REPLACED);
        expect(readdirSync(root)).toEqual([]);
    });
});

describe('R8SA-2 / REQ-S90: a root replaced by a copy made of hard links', () => {
    it('R8SA-2 / REQ-S90 / REQ-S57: a document the storage remembers is refused at its next write, with the mark, although its log is the same file in the copy; nothing is written into the copy', async () => {
        const { top, root, s } = await written();
        await s.create('other', snap(0));
        linkCopy(root, join(top, 'copy'));
        swap(root, join(top, 'copy'));
        const before = contents(join(root, 'doc'));
        const e = await s.append('doc', entry(3)).catch((x: unknown) => x);
        expect((e as Error).message).toMatch(REPLACED);
        expect(marked(e)).toBe(true);
        // refused until it is loaded again, which fails while the root is another directory
        const again = await s.saveSnapshot('doc', snap(2)).catch((x: unknown) => x);
        expect((again as Error).message).toMatch(/another directory .* \(no write is taken before the document is loaded again\)$/);
        expect(marked(again)).toBe(true);
        expect(await outcome(s.load('other'))).toMatch(REPLACED);
        expect(contents(join(root, 'doc'))).toEqual(before);
        expect(revsIn(join(`${root}.old`, 'doc', 'log.jsonl'))).toEqual([1, 2]);
    });

    it('R8SA-2 / REQ-S90: such a copy put in place while a snapshot is being saved (after the look at the root, before the snapshot is written): the snapshot is not written into it', async () => {
        const { top, root, s } = await written();
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'open' && p === join(root, 'doc', 'snapshot.json.tmp')) {
                armed = false;
                linkCopy(root, join(top, 'copy'));
                swap(root, join(top, 'copy'));
            }
        };
        // the swap comes when the snapshot's temporary file would be opened: it must not be opened in the copy
        const e = await s.saveSnapshot('doc', snap(2)).catch((x: unknown) => x);
        H.before = null;
        expect((e as Error).message).toMatch(REPLACED);
        expect(marked(e)).toBe(true);
        expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(JSON.parse(readFileSync(join(root, 'doc', 'snapshot.json'), 'utf8'))).toMatchObject({ rev: 0 });
    });

    it('R8SA-2 / REQ-S90 / REQ-S35: such a copy put in place while the log is rewritten after a snapshot: the new log is not renamed into it', async () => {
        const { top, root, s } = await written({ compactAboveBytes: 0, keepTail: 0 });
        const log = statSync(join(root, 'doc', 'log.jsonl')).ino;
        let armed = true;
        H.before = (call, p) => {
            // when the new log's temporary file is opened: it must not be renamed over the log in the copy
            if (armed && call === 'open' && p === join(root, 'doc', 'log.jsonl.tmp')) {
                armed = false;
                linkCopy(root, join(top, 'copy'));
                swap(root, join(top, 'copy'));
            }
        };
        const e = await s.saveSnapshot('doc', snap(2)).catch((x: unknown) => x);
        H.before = null;
        expect((e as Error).message).toMatch(REPLACED);
        expect(marked(e)).toBe(true);
        expect(statSync(join(root, 'doc', 'log.jsonl')).ino).toBe(log);
        expect(revsIn(join(root, 'doc', 'log.jsonl'))).toEqual([1, 2]);
        expect(existsSync(join(root, 'doc', 'log.jsonl.tmp'))).toBe(false);
    });
});

describe('LIM-27 / REQ-S90: what the looks at the root do not cover', () => {
    it('LIM-27 / REQ-S90: a root replaced in the instant between the last look and a change made by its path (here: the rename that sets a log aside) gets that change; the load fails at the look that follows (before the new log is renamed in), and nothing is remembered or handed out', async () => {
        const { top, root, s } = await written();
        for (const r of [3, 4]) await s.append('doc', entry(r));
        await s.saveSnapshot('doc', snap(4));
        s.close();
        const log = readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean);
        writeFileSync(join(root, 'doc', 'log.jsonl'), `${log.slice(0, 2).join('\n')}\n`);
        cpSync(root, join(top, 'copy'), { recursive: true });
        const t = new FileStorage(root, { fsync: false, onNotice: () => {} });
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'rename' && p === join(root, 'doc', 'log.jsonl')) {
                armed = false;
                swap(root, join(top, 'copy'));
            }
        };
        expect(await outcome(t.load('doc'))).toMatch(REPLACED);
        H.before = null;
        // the change that came after the last look is in the directory put there: its log is set aside, no new one is begun
        expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl.before-4', 'snapshot.json']);
        expect(readdirSync(join(`${root}.old`, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(await outcome(t.append('doc', entry(5)))).toMatch(REPLACED);
    });

    it('LIM-27 / REQ-S90 / REQ-S97: a root replaced after one look and put back before the next (here: while the snapshot is read) is not seen by the looks at the root, but the snapshot read is not the one at its path in the root (R9SA-1): the load fails, nothing of the other directory is handed out', async () => {
        const { top, root, s } = await written();
        s.close();
        cpSync(root, join(top, 'copy'), { recursive: true });
        writeFileSync(join(top, 'copy', 'doc', 'snapshot.json'), JSON.stringify({ ...snap(0), data: { copy: true } }));
        let state = 'armed';
        H.before = (call, p) => {
            if (state === 'armed' && call === 'open' && p === join(root, 'doc', 'snapshot.json')) {
                state = 'swapped';
                swap(root, join(top, 'copy'));
            }
        };
        H.after = (call, p) => {
            if (state === 'swapped' && call === 'read' && p === join(root, 'doc', 'snapshot.json')) {
                state = 'back';
                renameSync(root, join(top, 'copy'));
                renameSync(`${root}.old`, root);
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(/^the snapshot of doc that was read is not the file at .*snapshot\.json any more \(the storage root replaced and put back meanwhile\?\); nothing is done on the strength of it \(REQ-S97, LIM-27\)$/);
        H.before = null;
        H.after = null;
        expect(state).toBe('back');
        expect((await s.load('doc'))?.snapshot.data).not.toEqual({ copy: true });
    });
});

describe('R8SA-3 / R8SB-4 / QA1: what the reviewers\' mutants of the look at the root showed untested', () => {
    it('R8SA-3 (A4b) / REQ-S66 / REQ-S63: the root is looked at after the look for snapshot.json: a root replaced by an empty directory at that look is another directory, not a document that does not exist', async () => {
        const { top, root, s } = await written();
        s.close();
        mkdirSync(join(top, 'empty'));
        let armed = true;
        H.before = (call, p) => {
            if (armed && call === 'stat' && p === join(root, 'doc', 'snapshot.json')) {
                armed = false;
                swap(root, join(top, 'empty'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(REPLACED);
    });

    it('R8SA-3 (A1) / R8SB-4 (A2) / QA1 / LIM-77 / REQ-S66: a directory at the root\'s path with the root\'s inode number on another device (another volume\'s top directory, or the same volume mounted again with another device number) is another directory: loads and creates fail without the mark, a remembered document\'s write with it', async () => {
        const { root, s } = await written();
        H.otherDevice = root;
        const load = await s.load('doc').catch((x: unknown) => x);
        expect((load as Error).message).toMatch(REPLACED);
        expect(Object.prototype.hasOwnProperty.call(load, 'reload')).toBe(false);
        const created = await s.create('new', snap(0)).catch((x: unknown) => x);
        expect((created as Error).message).toMatch(REPLACED);
        expect(Object.prototype.hasOwnProperty.call(created, 'reload')).toBe(false);
        H.otherDevice = null;
        expect(head(await s.load('doc'))).toBe(2);
        H.otherDevice = root;
        const append = await s.append('doc', entry(3)).catch((x: unknown) => x);
        expect((append as Error).message).toMatch(REPLACED);
        expect(marked(append)).toBe(true);
        H.otherDevice = null;
        expect(readdirSync(root)).toEqual(['doc']);
        expect(head(await s.load('doc'))).toBe(2);
    });

    it('R8SB-4 (A14) / REQ-S64: a text without a backslash is taken whatever its white space: an indented snapshot and log lines with spaces after their colons, as an operator may put them back, are loaded', async () => {
        const { root, s } = await written();
        s.close();
        writeFileSync(join(root, 'doc', 'snapshot.json'), JSON.stringify(snap(0), null, 2));
        const lines = readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean);
        // the revision stays where a line of the log has it (REQ-S53); the rest is spaced out
        writeFileSync(join(root, 'doc', 'log.jsonl'), `${lines.map((l) => l.replace(/,"/g, ', "').replace(/":(?!\d)/g, '": ')).join('\n')}\n`);
        expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8')).toContain('"client": "c"');
        const l = await new FileStorage(root, { fsync: false }).load('doc');
        expect([l?.snapshot.rev, l?.entries.map((e) => e.rev)]).toEqual([0, [1, 2]]);
    });
});
