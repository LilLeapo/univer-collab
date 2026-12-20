/**
 * Round 13 of the storage review (06 REQ-S35, REQ-S55, REQ-S137, REQ-S139, REQ-S140, REQ-S148, REQ-S149, §5's table;
 * 10 LIM-100, LIM-101, LIM-114; findings R13SA-1 to R13SA-4, R13SA-6, R13SB-3 to R13SB-5; doubts QA1 to QA3 of reviewer
 * A, QB1 and QB4 of reviewer B). Symbolic links and hard links in the root; one look-up for the document a log belongs
 * to; what the operator is told, and how often; what a shortening of the log that fails half-way leaves, on the disk
 * and in what is remembered; the two storages' messages and the order of their checks; the options.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage, MemoryStorage } from '../src/index';

/**
 * Faults of the file system, by call and path (`fail` returns the code to throw, or null): `rename` fails before the
 * rename, `renamed` after it was made (as a network file system that sent it again reports); `close` after the
 * descriptor was closed (a write the system reports late). `oneName`: the descriptors of that file report one name (a
 * second path the link count does not show, as a bind mount gives). `afterUnlink`: something done right after an
 * `unlink` took a name away.
 */
const H = vi.hoisted(() => ({
    fail: null as null | ((call: string, path: string) => string | null),
    afterUnlink: null as null | ((path: string) => void),
    oneName: null as null | string,
    paths: new Map<number, string>(),
}));
vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>();
    const maybe = (call: string, p: string) => {
        const code = H.fail?.(call, p);
        if (code) throw Object.assign(new Error(`${code}: injected, ${call} '${p}'`), { code });
    };
    return {
        ...fs,
        openSync: ((p: string, f?: unknown, m?: unknown) => {
            const fd = (fs.openSync as (...a: unknown[]) => number)(p, f, m);
            H.paths.set(fd, String(p));
            return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
            const p = H.paths.get(fd) ?? '';
            H.paths.delete(fd);
            fs.closeSync(fd);
            maybe('close', p);
        }) as typeof fs.closeSync,
        writeSync: ((fd: number, ...rest: unknown[]) => {
            maybe('write', H.paths.get(fd) ?? '');
            return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
        }) as typeof fs.writeSync,
        fsyncSync: ((fd: number) => {
            maybe('fsync', H.paths.get(fd) ?? '');
            fs.fsyncSync(fd);
        }) as typeof fs.fsyncSync,
        renameSync: ((from: string, to: string) => {
            maybe('rename', String(to));
            fs.renameSync(from, to);
            maybe('renamed', String(to));
        }) as typeof fs.renameSync,
        statSync: ((p: string, o?: unknown) => {
            maybe('stat', String(p));
            return (fs.statSync as (...a: unknown[]) => unknown)(p, o);
        }) as typeof fs.statSync,
        fstatSync: ((fd: number, o?: unknown) => {
            const st = (fs.fstatSync as (...a: unknown[]) => { nlink: number | bigint })(fd, o);
            if (H.oneName === null || H.paths.get(fd) !== H.oneName) return st;
            return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as object, st, { nlink: typeof st.nlink === 'bigint' ? 1n : 1 });
        }) as typeof fs.fstatSync,
        unlinkSync: ((p: string) => {
            fs.unlinkSync(p);
            H.afterUnlink?.(String(p));
        }) as typeof fs.unlinkSync,
    };
});

const dirs: string[] = [];
afterEach(() => {
    H.fail = null;
    H.afterUnlink = null;
    H.oneName = null;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r13-')));
    dirs.push(dir);
    return dir;
}

const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, who = 'c'): Entry => ({ rev, client: who, seq: rev, user: who, ops: [], h: `${who}${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error & { reload?: unknown }) => `${e.reload === true ? '(reload) ' : ''}${e.message}`);
/** what a new storage hands out of `unit`: `snapshot N | tail | entries`, or the error */
async function opened(root: string, unit = 'doc'): Promise<string> {
    return new FileStorage(root, { fsync: false }).load(unit).then(
        (l) => (l ? `snapshot ${l.snapshot.rev} | ${l.tail.map((e) => e.rev).join(',')} | ${l.entries.map((e) => e.rev).join(',')}` : 'null'),
        (e: Error) => e.message,
    );
}
/** a second name of every file of document `from`, in a new directory `to` (`cp -al`) */
function copyWithLinks(root: string, from: string, to: string): void {
    mkdirSync(join(root, to));
    for (const f of readdirSync(join(root, from))) linkSync(join(root, from, f), join(root, to, f));
}
const LINKED = (path: string, what: string, outcome: string) => `a symbolic link is at ${path}, ${what}: it is not followed, and ${outcome} (REQ-S148, LIM-114)`;

describe('R13SA-2 / REQ-S148 / LIM-114: a symbolic link at a document directory, or at one of its files, is not followed', () => {
    it('(a) at the directory of a document being made, to a directory out of the root: nothing is made there; the create and a load fail and say so', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        mkdirSync(join(top, 'elsewhere'));
        symlinkSync(join(top, 'elsewhere'), join(root, 'doc'));
        expect(await outcome(s.create('doc', snap(0)))).toBe(LINKED(join(root, 'doc'), 'the directory of doc', 'nothing is made'));
        expect(readdirSync(join(top, 'elsewhere'))).toEqual([]);
        expect(await outcome(s.load('doc'))).toBe(LINKED(join(root, 'doc'), 'the directory of doc', 'the document is not loaded'));
    });

    it('(b) the same link leading nowhere: nothing is made where it leads; a load does not take it for no document', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        symlinkSync(join(top, 'nowhere'), join(root, 'doc'));
        expect(await outcome(s.create('doc', snap(0)))).toBe(LINKED(join(root, 'doc'), 'the directory of doc', 'nothing is made'));
        expect(existsSync(join(top, 'nowhere'))).toBe(false);
        expect(await outcome(s.load('doc'))).toBe(LINKED(join(root, 'doc'), 'the directory of doc', 'the document is not loaded'));
    });

    it('(c) a document directory that is a link to another document\'s (ln -s a data/b): b is neither loaded nor made, with a in use or not; a goes on', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        await s.append('a', entry(1, 'a'));
        symlinkSync('a', join(root, 'b'));
        expect(await outcome(s.load('a'))).toBe('resolved');
        expect(await outcome(s.load('b'))).toBe(LINKED(join(root, 'b'), 'the directory of b', 'the document is not loaded'));
        expect(await outcome(s.create('b', snap(0)))).toBe(LINKED(join(root, 'b'), 'the directory of b', 'nothing is made'));
        expect(await outcome(s.append('a', entry(2, 'a')))).toBe('resolved');
        // a storage that has not loaded a: b is not loaded either
        expect(await opened(root, 'b')).toBe(LINKED(join(root, 'b'), 'the directory of b', 'the document is not loaded'));
        expect(await opened(root, 'a')).toBe('snapshot 0 |  | 1,2');
    });

    it('(d) a copy whose log is a symbolic link to the original\'s: the copy is not loaded, before or after the original', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        for (let r = 1; r <= 4; r++) await s.append('a', entry(r, 'a'));
        s.close();
        cpSync(join(root, 'a'), join(root, 'b'), { recursive: true });
        unlinkSync(join(root, 'b', 'log.jsonl'));
        symlinkSync('../a/log.jsonl', join(root, 'b', 'log.jsonl'));
        const refused = LINKED(join(root, 'b', 'log.jsonl'), 'the log of b', 'the document is not loaded');
        expect(await outcome(s.load('b'))).toBe(refused);
        expect(await outcome(s.load('a'))).toBe('resolved');
        expect(await outcome(s.load('b'))).toBe(refused);
        expect(await outcome(s.append('a', entry(5, 'a')))).toBe('resolved');
        expect(await opened(root, 'a')).toBe('snapshot 0 |  | 1,2,3,4,5');
    });

    it('a symbolic link that leads nowhere at snapshot.json: a load says so (not "no document"), a create makes nothing', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        mkdirSync(join(root, 'doc'), { recursive: true });
        symlinkSync(join(top, 'nowhere.json'), join(root, 'doc', 'snapshot.json'));
        const s = new FileStorage(root, { fsync: false });
        expect(await outcome(s.load('doc'))).toBe(LINKED(join(root, 'doc', 'snapshot.json'), 'the snapshot of doc', 'the document is not loaded'));
        expect(await outcome(s.create('doc', snap(0)))).toBe(LINKED(join(root, 'doc', 'snapshot.json'), 'the snapshot of doc', 'nothing is made'));
        expect(readdirSync(join(root, 'doc'))).toEqual(['snapshot.json']);
        expect(existsSync(join(top, 'nowhere.json'))).toBe(false);
    });

    it('a symbolic link to a file out of the root at snapshot.json: it is not read', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s0 = new FileStorage(root, { fsync: false });
        await s0.create('doc', snap(0));
        s0.close();
        writeFileSync(join(top, 'theirs.json'), JSON.stringify(snap(7)));
        unlinkSync(join(root, 'doc', 'snapshot.json'));
        symlinkSync(join(top, 'theirs.json'), join(root, 'doc', 'snapshot.json'));
        expect(await opened(root)).toBe(LINKED(join(root, 'doc', 'snapshot.json'), 'the snapshot of doc', 'the document is not loaded'));
    });

    it('a symbolic link that leads nowhere at log.jsonl: the load fails and says so; nobody is told of a missing log, and nothing is made', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s0 = new FileStorage(root, { fsync: false });
        await s0.create('doc', snap(0));
        s0.close();
        unlinkSync(join(root, 'doc', 'log.jsonl'));
        symlinkSync(join(top, 'nowhere.jsonl'), join(root, 'doc', 'log.jsonl'));
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        expect(await outcome(s.load('doc'))).toBe(LINKED(join(root, 'doc', 'log.jsonl'), 'the log of doc', 'the document is not loaded'));
        expect(told).toEqual([]);
        expect(existsSync(join(top, 'nowhere.jsonl'))).toBe(false);
        expect(lstatSync(join(root, 'doc', 'log.jsonl')).isSymbolicLink()).toBe(true);
    });

    it('the log of a document in use moved out of the root and a link to it put in its place: the next write is refused with the mark (the very same file), and a load does not follow it', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        renameSync(join(root, 'doc', 'log.jsonl'), join(top, 'log.jsonl'));
        symlinkSync(join(top, 'log.jsonl'), join(root, 'doc', 'log.jsonl'));
        expect(await outcome(s.append('doc', entry(2)))).toBe('(reload) the log of doc was replaced or removed since this storage last wrote it');
        expect(await outcome(s.load('doc'))).toBe(LINKED(join(root, 'doc', 'log.jsonl'), 'the log of doc', 'the document is not loaded'));
    });

    it('LIM-114: the directory of a document in use moved out of the root and a link to it put in its place: the writes go on there (the same files, REQ-S36) until the next load, which refuses it', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        renameSync(join(root, 'doc'), join(top, 'moved'));
        symlinkSync(join(top, 'moved'), join(root, 'doc'));
        expect(await outcome(s.append('doc', entry(2)))).toBe('resolved');
        expect(await outcome(s.saveSnapshot('doc', snap(2)))).toBe('resolved');
        expect(readdirSync(join(top, 'moved')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(await outcome(s.load('doc'))).toBe(LINKED(join(root, 'doc'), 'the directory of doc', 'the document is not loaded'));
    });
});

describe('R13SA-1 / R13SA-2 / REQ-S137: the document a log belongs to, by one look-up, whatever links the operator made', () => {
    it('a log shortened (a new file) and then copied with hard links: the copy is not loaded while the document is in use', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.create('a', snap(0));
        for (let r = 1; r <= 4; r++) await s.append('a', entry(r, 'a'));
        const before = statSync(join(root, 'a', 'log.jsonl')).ino;
        await s.saveSnapshot('a', snap(4));
        expect(statSync(join(root, 'a', 'log.jsonl')).ino).not.toBe(before);
        copyWithLinks(root, 'a', 'b');
        expect(await outcome(s.load('b'))).toMatch(/^the log of b is the log of document a too /);
        expect(await outcome(s.append('a', entry(5, 'a')))).toBe('resolved');
    });

    it('QA3 of round 13: a document remembered with a file that is no longer its log (moved behind the storage into another document) does not keep that document from loading', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        await s.append('a', entry(1, 'a'));
        await s.append('a', entry(2, 'a'));
        // a second name of a's log out of the root (a backup): the log has two names, as when an inode number is used again
        linkSync(join(root, 'a', 'log.jsonl'), join(top, 'backup'));
        // behind the storage: a's log becomes b's, and a gets a log of its own (another file)
        mkdirSync(join(root, 'b'));
        cpSync(join(root, 'a', 'snapshot.json'), join(root, 'b', 'snapshot.json'));
        renameSync(join(root, 'a', 'log.jsonl'), join(root, 'b', 'log.jsonl'));
        cpSync(join(root, 'b', 'log.jsonl'), join(root, 'a', 'log.jsonl'));
        expect(await outcome(s.load('b'))).toBe('resolved');
        // a's log changed behind the storage: its next write is refused (REQ-S36), and a load of it takes the file there now
        expect(await outcome(s.append('a', entry(3, 'a')))).toBe('(reload) the log of a was replaced or removed since this storage last wrote it');
        expect(await outcome(s.load('a'))).toBe('resolved');
        expect(await outcome(s.append('a', entry(3, 'a')))).toBe('resolved');
        expect(await outcome(s.append('b', entry(3, 'b')))).toBe('resolved');
    });

    it('a document forgotten past maxRemembered does not keep its copy from loading; it is refused itself when it is read again', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false, maxRemembered: 1 });
        await s.create('a', snap(0));
        await s.append('a', entry(1, 'a'));
        copyWithLinks(root, 'a', 'b');
        await s.create('c', snap(0));
        expect(await outcome(s.load('b'))).toBe('resolved');
        expect(await outcome(s.append('a', entry(2, 'a')))).toMatch(/^the log of a is the log of document b too /);
    });

    it('an append that fails leaves nothing behind it: the next one reads the log again and is taken', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        let once = true;
        H.fail = (call, p) => (call === 'write' && p.endsWith('/doc/log.jsonl') && once ? ((once = false), 'ENOSPC') : null);
        expect(await outcome(s.append('doc', entry(2)))).toBe(`ENOSPC: injected, write '${join(root, 'doc', 'log.jsonl')}'`);
        expect(await outcome(s.append('doc', entry(2)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 0 |  | 1,2');
    });

    it('R13SA-2: a second path of a log that its link count does not show (a bind mount): the copy is not loaded while the document is in use', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        await s.append('a', entry(1, 'a'));
        copyWithLinks(root, 'a', 'b');
        H.oneName = join(root, 'b', 'log.jsonl');
        expect(await outcome(s.load('b'))).toMatch(/^the log of b is the log of document a too /);
    });

    it('an empty log put in a document directory as a second name of the log of a document in use: no document is made on it', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        mkdirSync(join(root, 'b'));
        linkSync(join(root, 'a', 'log.jsonl'), join(root, 'b', 'log.jsonl'));
        expect(await outcome(s.create('b', snap(0)))).toBe('the log of b is the log of document a too (one file with two names: a hard link put in the document directory?): nothing is made while that document is in use here (REQ-S137, LIM-114)');
        expect(readdirSync(join(root, 'b'))).toEqual(['log.jsonl']);
        expect(await outcome(s.append('a', entry(1, 'a')))).toBe('resolved');
    });

    it('R13SA-1: a load of a log with a second name costs about the same with 16 384 documents remembered as with one (thread CPU)', async () => {
        const top = tempDir();
        try {
            const root = join(top, 'data');
            const N = 16_384;
            // the documents made by hand (an empty log each), and all loaded by one storage
            mkdirSync(root);
            const text = JSON.stringify(snap(0));
            for (let i = 0; i < N; i++) {
                mkdirSync(join(root, `d${i}`));
                writeFileSync(join(root, `d${i}`, 'snapshot.json'), text);
                writeFileSync(join(root, `d${i}`, 'log.jsonl'), '');
                // the worker answers vitest now and then (a busy machine makes a long synchronous stretch a timeout of its own)
                if (i % 1024 === 1023) await new Promise((r) => setImmediate(r));
            }
            const many = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY });
            for (let i = 0; i < N; i++) await many.load(`d${i}`);
            await many.create('doc', snap(0));
            await many.append('doc', entry(1));
            // a backup's name of the log out of the root: the log has two names, and is nobody else's
            linkSync(join(root, 'doc', 'log.jsonl'), join(top, 'backup'));
            const few = new FileStorage(root, { fsync: false });
            const cost = async (s: FileStorage): Promise<number> => {
                const t0 = process.threadCpuUsage();
                for (let i = 0; i < 100; i++) await s.load('doc');
                const t = process.threadCpuUsage(t0);
                return t.user + t.system;
            };
            // once each first (the code compiled, the caches warm), then in turn
            await cost(many);
            await cost(few);
            let withMany = 0;
            let withFew = 0;
            for (let round = 0; round < 6; round++) {
                if (round % 2 === 0) withMany += await cost(many);
                withFew += await cost(few);
                if (round % 2 === 1) withMany += await cost(many);
            }
            expect(withMany / withFew, `${withMany} µs with ${N + 1} remembered, ${withFew} µs with one`).toBeLessThan(2);
        } finally {
            // 16 384 directories are taken away within the test's own time, and without holding the worker up: in
            // afterEach they took longer than a hook may when the machine was busy ("Hook timed out in 10000ms")
            await rm(top, { recursive: true, force: true });
        }
    }, 300_000);
});

describe('R13SA-3 / R13SB-5 / QA2 / REQ-S139: each cause once from one load of a document by the caller to the next', () => {
    it('R13SA-3: a shortening that failed once does not silence a directory at snapshot.json.tmp met afterwards', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
        let once = true;
        H.fail = (call, p) => (call === 'write' && p.endsWith('/doc/log.jsonl.tmp') && once ? ((once = false), 'ENOSPC') : null);
        expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/^the log of doc could not be shortened after the snapshot at revision 3 was stored, .*: ENOSPC: injected, write/);
        mkdirSync(join(root, 'doc', 'snapshot.json.tmp'));
        for (let r = 4; r <= 5; r++) {
            await s.append('doc', entry(r));
            expect(await outcome(s.saveSnapshot('doc', snap(r)))).toMatch(/^a directory is at .*snapshot\.json\.tmp, the name of a temporary file/);
            expect(told).toHaveLength(2);
        }
        expect(told[1]).toBe(`a directory is at ${join(root, 'doc', 'snapshot.json.tmp')}, the name of a temporary file: it is not taken away, and nothing is changed (REQ-S119, LIM-101)`);
    });

    it('R13SB-5: a document forgotten (maxRemembered) and read again by a write is not told again of what its load found; a load by the caller tells again', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, maxRemembered: 2, onNotice: (u, m) => void told.push(`${u}: ${m}`) });
        await s.create('a', snap(0));
        for (let i = 0; i < 3; i++) await s.create(`o${i}`, snap(0));
        mkdirSync(join(root, 'a', 'snapshot.json.tmp'));
        await s.load('a');
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/^a: a directory is at .*\/a\/snapshot\.json\.tmp, .*\(found when the document was loaded/);
        for (let i = 0; i < 3; i++) await s.append(`o${i}`, entry(1));
        expect(await outcome(s.saveSnapshot('a', snap(0)))).toMatch(/^a directory is at /);
        expect(told).toHaveLength(1);
        await s.load('a');
        expect(told).toHaveLength(2);
    });

    it('a document made again (create) is told again of what it meets', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        mkdirSync(join(root, 'doc', 'snapshot.json.tmp'));
        expect(await outcome(s.saveSnapshot('doc', snap(0)))).toMatch(/^a directory is at /);
        expect(told).toHaveLength(1);
        // the operator takes the document away, and it is made again
        rmSync(join(root, 'doc'), { recursive: true });
        await s.create('doc', snap(0));
        mkdirSync(join(root, 'doc', 'snapshot.json.tmp'));
        expect(await outcome(s.saveSnapshot('doc', snap(0)))).toMatch(/^a directory is at /);
        expect(told).toHaveLength(2);
    });

    it('QA2 of round 13: something put at snapshot.json.tmp again after every unlink is told, once', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        writeFileSync(tmp, 'first');
        H.afterUnlink = (p) => {
            if (p === tmp) writeFileSync(p, 'again');
        };
        for (let r = 1; r <= 3; r++) {
            await s.append('doc', entry(r));
            expect(await outcome(s.saveSnapshot('doc', snap(r)))).toBe(`a file is at ${tmp} after all (the storage root replaced while it was looked for, and put back?); nothing is changed (REQ-S97, REQ-S113, LIM-27)`);
        }
        expect(told).toEqual([`a file is at ${tmp} after all (the storage root replaced while it was looked for, and put back?); nothing is changed (REQ-S97, REQ-S113, LIM-27)`]);
    });

    it('what a load found at log.jsonl.tmp, and the shortenings it makes fail afterwards, are one cause: told once', async () => {
        const root = join(tempDir(), 'data');
        const s0 = new FileStorage(root, { fsync: false });
        await s0.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await s0.append('doc', entry(r));
        mkdirSync(join(root, 'doc', 'log.jsonl.tmp'));
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.load('doc');
        expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
        await s.append('doc', entry(4));
        expect(await outcome(s.saveSnapshot('doc', snap(4)))).toBe('resolved');
        expect(told).toEqual([`a directory is at ${join(root, 'doc', 'log.jsonl.tmp')}, the name of a temporary file: it is not taken away, and nothing is changed (REQ-S119, LIM-101) (found when the document was loaded: until it is taken away, every snapshot of the document, or every shortening of its log, fails)`]);
    });

    it('shortenings that fail for different reasons are told once each; the same reason again is not', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        await s.append('doc', entry(2));
        for (const [r, code] of [[2, 'ENOSPC'], [3, 'EIO'], [4, 'ENOSPC'], [5, 'EIO']] as const) {
            if (r > 2) await s.append('doc', entry(r));
            let once = true;
            H.fail = (call, p) => (call === 'write' && p.endsWith('/doc/log.jsonl.tmp') && once ? ((once = false), code) : null);
            expect(await outcome(s.saveSnapshot('doc', snap(r)))).toBe('resolved');
        }
        expect(told.map((m) => /: (E[A-Z]+): injected/.exec(m)?.[1])).toEqual(['ENOSPC', 'EIO']);
    });

    it('at most 16 causes of one document are told from one load to the next', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        for (let r = 1; r <= 20; r++) {
            await s.append('doc', entry(r + 1));
            let once = true;
            H.fail = (call, p) => (call === 'write' && p.endsWith('/doc/log.jsonl.tmp') && once ? ((once = false), `EX${r}`) : null);
            expect(await outcome(s.saveSnapshot('doc', snap(r + 1)))).toBe('resolved');
        }
        expect(told).toHaveLength(16);
    });

    it('past maxRemembered documents told of something, the one told longest ago is told again', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, maxRemembered: 1, onNotice: (u) => void told.push(u) });
        for (const u of ['a', 'b']) {
            await s.create(u, snap(0));
            mkdirSync(join(root, u, 'snapshot.json.tmp'));
        }
        for (const u of ['a', 'b', 'a', 'a']) expect(await outcome(s.saveSnapshot(u, snap(0)))).toMatch(/^a directory is at /);
        expect(told).toEqual(['a', 'b', 'a']);
    });

    describe('R13SA-6 / MA17: what onNotice throws changes nothing where these notices are told (REQ-S30)', () => {
        const throwing = (calls: { n: number }) => () => {
            calls.n++;
            throw new Error('the operator\'s handler broke');
        };
        it('a directory at snapshot.json.tmp: the snapshot is refused with the REQ-S119 message', async () => {
            const root = join(tempDir(), 'data');
            const calls = { n: 0 };
            const s = new FileStorage(root, { fsync: false, onNotice: throwing(calls) });
            await s.create('doc', snap(0));
            mkdirSync(join(root, 'doc', 'snapshot.json.tmp'));
            expect(await outcome(s.saveSnapshot('doc', snap(0)))).toMatch(/^a directory is at .*snapshot\.json\.tmp, the name of a temporary file/);
            expect(calls.n).toBe(1);
        });
        it('something there again after every unlink: the snapshot is refused with what is there', async () => {
            const root = join(tempDir(), 'data');
            const calls = { n: 0 };
            const s = new FileStorage(root, { fsync: false, onNotice: throwing(calls) });
            await s.create('doc', snap(0));
            const tmp = join(root, 'doc', 'snapshot.json.tmp');
            H.afterUnlink = (p) => {
                if (p === tmp) writeFileSync(p, 'again');
            };
            writeFileSync(tmp, 'first');
            expect(await outcome(s.saveSnapshot('doc', snap(0)))).toMatch(/^a file is at .* after all/);
            expect(calls.n).toBe(1);
        });
        it('a shortening that fails: the snapshot is stored all the same', async () => {
            const root = join(tempDir(), 'data');
            const calls = { n: 0 };
            const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: throwing(calls) });
            await s.create('doc', snap(0));
            for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
            mkdirSync(join(root, 'doc', 'log.jsonl.tmp'));
            expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
            expect(calls.n).toBe(1);
        });
        it('found at a load: the load goes on', async () => {
            const root = join(tempDir(), 'data');
            const s0 = new FileStorage(root, { fsync: false });
            await s0.create('doc', snap(0));
            mkdirSync(join(root, 'doc', 'snapshot.json.tmp'));
            const calls = { n: 0 };
            expect(await outcome(new FileStorage(root, { fsync: false, onNotice: throwing(calls) }).load('doc'))).toBe('resolved');
            expect(calls.n).toBe(1);
        });
        it('a shortening made whose directory could not be synced: the snapshot is stored, and the next write is taken', async () => {
            const root = join(tempDir(), 'data');
            const calls = { n: 0 };
            const s = new FileStorage(root, { compactAboveBytes: 0, keepTail: 1, onNotice: throwing(calls) });
            await s.create('doc', snap(0));
            for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
            let syncs = 0;
            H.fail = (call, p) => (call === 'fsync' && p === join(root, 'doc') && ++syncs === 2 ? 'EIO' : null);
            expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
            H.fail = null;
            expect(calls.n).toBe(1);
            expect(await outcome(s.append('doc', entry(4)))).toBe('resolved');
        });
    });
});

describe('R13SA-4 / QA1 / QB1 / REQ-S149 / REQ-S140: a shortening of the log that fails half-way: what is on the disk is what is remembered and told', () => {
    async function made(opts: { fsync?: boolean } = {}) {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: opts.fsync ?? false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        const log = join(root, 'doc', 'log.jsonl');
        return { root, told, s, log, dir: join(root, 'doc') };
    }

    it('the rename made, the fsync of the directory after it fails: told so (not "could not be shortened"); the next write syncs the directory first and is taken (QA1)', async () => {
        const { root, told, s, dir } = await made({ fsync: true });
        let syncs = 0;
        H.fail = (call, p) => (call === 'fsync' && p === dir && ++syncs === 2 ? 'EIO' : null);
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        expect(told).toEqual([`the log of doc was shortened after the snapshot at revision 6 was stored, but its directory could not be synced: EIO: injected, fsync '${dir}' (the next write to the document syncs it first, REQ-S51, REQ-S140)`]);
        let dirSyncs = 0;
        H.fail = (call, p) => {
            if (call === 'fsync' && p === dir) dirSyncs++;
            return null;
        };
        expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
        expect(dirSyncs).toBe(1);
        H.fail = null;
        expect(await opened(root)).toBe('snapshot 6 | 6 | 7');
    });

    it('a rename that reports an error after it was made: the log is the shortened one, remembered as such; told so; the next snapshot shortens again', async () => {
        const { root, told, s, log } = await made();
        let once = true;
        H.fail = (call, p) => (call === 'renamed' && p === log && once ? ((once = false), 'EIO') : null);
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        expect(told).toEqual([`the log of doc was shortened after the snapshot at revision 6 was stored, although the rename reported an error: EIO: injected, renamed '${log}' (REQ-S140)`]);
        expect(existsSync(`${log}.tmp`)).toBe(false);
        expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
        await s.append('doc', entry(8));
        expect(await outcome(s.saveSnapshot('doc', snap(8)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 8 | 8 | ');
    });

    it('a rename that fails and was not made: the log is as it was, the copy is taken away, told "could not be shortened"; the next write is taken', async () => {
        const { root, told, s, log } = await made();
        let once = true;
        H.fail = (call, p) => (call === 'rename' && p === log && once ? ((once = false), 'EIO') : null);
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/^the log of doc could not be shortened after the snapshot at revision 6 was stored, .*: EIO: injected, rename /);
        expect(existsSync(`${log}.tmp`)).toBe(false);
        expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 6 | 1,2,3,4,5,6 | 7');
    });

    it('a rename that reports an error, and what is at the log\'s name cannot be looked at: nothing is remembered of it, told so; the next write reads the disk and is taken', async () => {
        const { root, told, s, log } = await made();
        let state = 'armed';
        H.fail = (call, p) => {
            if (state === 'armed' && call === 'renamed' && p === log) {
                state = 'look';
                return 'EIO';
            }
            if (state === 'look' && call === 'stat' && p === log) {
                state = 'done';
                return 'EACCES';
            }
            return null;
        };
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        expect(told).toEqual([`the log of doc may or may not have been shortened after the snapshot at revision 6 was stored: the rename failed (EIO: injected, renamed '${log}'), and what is at ${log} could not be looked at (EACCES: injected, stat '${log}'); it is read from the disk again before the document is written (REQ-S140)`]);
        expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 6 | 6 | 7');
    });

    it('a rename that fails, and something else is at the log\'s name: the document is refused with the mark (REQ-S52)', async () => {
        const { told, s, log } = await made();
        let once = true;
        H.fail = (call, p) => {
            if (call !== 'rename' || p !== log || !once) return null;
            once = false;
            unlinkSync(log);
            writeFileSync(log, '');
            return 'EIO';
        };
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe(`(reload) the log of doc is neither the log that was copied nor its shortened copy, after the rename of the copy failed (EIO: injected, rename '${log}'): it was changed behind the storage`);
        expect(told).toEqual([]);
        expect(existsSync(`${log}.tmp`)).toBe(false);
        expect(await outcome(s.append('doc', entry(7)))).toBe(`(reload) the log of doc is neither the log that was copied nor its shortened copy, after the rename of the copy failed (EIO: injected, rename '${log}'): it was changed behind the storage (no write is taken before the document is loaded again)`);
    });

    it('QB1: the copy cannot be closed (a write reported late): it is not renamed; the log is as it was; told "could not be shortened"; the next write is taken', async () => {
        const { root, told, s, log } = await made();
        let once = true;
        H.fail = (call, p) => (call === 'close' && p === `${log}.tmp` && once ? ((once = false), 'EIO') : null);
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        expect(told).toHaveLength(1);
        expect(told[0]).toMatch(/^the log of doc could not be shortened after the snapshot at revision 6 was stored, .*: EIO: injected, close /);
        expect(existsSync(`${log}.tmp`)).toBe(false);
        expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 6 | 1,2,3,4,5,6 | 7');
    });
});

describe('R13SB-3 / LIM-100 / REQ-S64 / REQ-S67: the two storages check in the same order and say the same, but for the unit of a position', () => {
    /** an object with the key `\`, which is stringified here and never parsed */
    const keyed = (): Record<string, unknown> => {
        const o: Record<string, unknown> = {};
        Object.defineProperty(o, '\\', { value: 1, enumerable: true, configurable: true, writable: true });
        return o;
    };
    const snapWith = (rev: number, data: unknown) => ({ rev, h: 'h', g: 'g', data, seqs: {} }) as unknown as StoredSnapshot;
    const entryWith = (rev: number, ops: unknown) => ({ rev, client: 'c', seq: rev, ops, h: 'h' }) as unknown as Entry;
    const cases: [string, (s: MemoryStorage | FileStorage) => Promise<string>][] = [
        ['an entry with a key with a backslash, for a document that does not exist', (s) => outcome(s.append('nodoc', entryWith(1, keyed())))],
        ['an entry with a key with a backslash and a revision that leaves a gap', async (s) => (await s.create('d', snap(0)), outcome(s.append('d', entryWith(5, keyed()))))],
        ['a snapshot with a key with a backslash, for a document that does not exist', (s) => outcome(s.saveSnapshot('nodoc', snapWith(0, keyed())))],
        ['a snapshot with a key with a backslash beyond the log', async (s) => (await s.create('d', snap(0)), outcome(s.saveSnapshot('d', snapWith(3, keyed()))))],
        ['a snapshot with a key with a backslash older than the stored one', async (s) => (await s.create('d', snap(2)), outcome(s.saveSnapshot('d', snapWith(1, keyed()))))],
        ['an entry that leaves a gap', async (s) => (await s.create('d', snap(0)), outcome(s.append('d', entry(5))))],
        ['a good entry for a document that does not exist', (s) => outcome(s.append('nodoc', entry(1)))],
        ['a snapshot whose revision is no revision, for a document that does not exist', (s) => outcome(s.saveSnapshot('nodoc', snap(-1)))],
    ];
    for (const [name, run] of cases) {
        it(`${name}: both refuse it with the same message`, async () => {
            const m = await run(new MemoryStorage());
            const f = await run(new FileStorage(join(tempDir(), 'data'), { fsync: false }));
            expect(m).not.toBe('resolved');
            expect(m).toBe(f);
        });
    }
    it('a document put back with a damaged log, and an entry with a key with a backslash: both refuse the entry first', async () => {
        const root = join(tempDir(), 'data');
        const mem = new MemoryStorage();
        const file = new FileStorage(root, { fsync: false });
        await mem.create('d', snap(0));
        await file.create('d', snap(0));
        mem.restore('d', { snapshot: JSON.stringify(snap(0)), at: 0, entries: ['not json'], last: 1 });
        file.close();
        writeFileSync(join(root, 'd', 'log.jsonl'), 'not json\n');
        const m = await outcome(mem.append('d', entryWith(2, keyed())));
        expect(m).toBe('the entry of d at revision 2 has a key with a backslash, which this storage would not read back (REQ-S67, LIM-50); nothing is written');
        expect(await outcome(file.append('d', entryWith(2, keyed())))).toBe(m);
    });
    for (const [name, line] of [
        ['a key with a backslash (REQ-S67)', '{"rev":1,"client":"c","seq":1,"ops":[{"\\\\":1}],"h":"h"}'],
        ['a line that does not give itself back (REQ-S64)', '{"rev":1,"client":"c","seq":1,"ops":["a\\\\b"],"h":"h"}\r'],
        ['no entry (REQ-S53)', 'not json'],
    ] as const) {
        it(`${name}: the same message but for "at byte <n>" against "at entry <i>"`, async () => {
            const root = join(tempDir(), 'data');
            const mem = new MemoryStorage();
            await mem.create('d', snap(0));
            mem.restore('d', { snapshot: JSON.stringify(snap(0)), at: 0, entries: [line], last: 1 });
            const s0 = new FileStorage(root, { fsync: false });
            await s0.create('d', snap(0));
            s0.close();
            writeFileSync(join(root, 'd', 'log.jsonl'), `${line}\n`);
            const m = await outcome(mem.load('d'));
            const f = await outcome(new FileStorage(root, { fsync: false }).load('d'));
            expect(m).toMatch(/ at entry 0\b/);
            expect(f).toMatch(/ at byte 0\b/);
            expect(m.replace(' at entry 0', ' at POSITION')).toBe(f.replace(' at byte 0', ' at POSITION'));
        });
    }
});

describe('QB4 / REQ-S55: FileStorage\'s options are an object', () => {
    for (const [label, value, shown] of [['null', null, 'null'], ['a number', 5, 'number'], ['a string', 'x', 'string'], ['true', true, 'boolean'], ['a function', () => ({}), 'function']] as const) {
        it(`${label} is refused with a TypeError, and no root is made`, () => {
            const root = join(tempDir(), 'data');
            let got = 'accepted';
            try {
                new FileStorage(root, value as never);
            } catch (e) {
                got = `${(e as Error).name}: ${(e as Error).message}`;
            }
            expect(got).toBe(`TypeError: FileStorage: the options must be an object, got ${shown}`);
            expect(existsSync(root)).toBe(false);
        });
    }
    it('none (undefined) is the defaults', () => {
        const root = join(tempDir(), 'data');
        new FileStorage(root, undefined).close();
        expect(existsSync(root)).toBe(true);
    });
});

describe('R13SB-4 (B47) / REQ-S119 / LIM-101: what is at a temporary name, and cannot be taken away, is named as what it is', () => {
    // an ordinary user (not root) cannot take a name away from a directory made read-only
    it.skipIf(process.getuid?.() === 0)('something that is no file, no directory and no link (a FIFO): "something that is no file is at …"', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        execFileSync('mkfifo', [tmp]);
        chmodSync(join(root, 'doc'), 0o500);
        try {
            expect(await outcome(s.saveSnapshot('doc', snap(1)))).toMatch(new RegExp(`^something that is no file is at ${tmp}, the name of a temporary file, and cannot be taken away \\(`));
        } finally {
            chmodSync(join(root, 'doc'), 0o700);
        }
    });
});
