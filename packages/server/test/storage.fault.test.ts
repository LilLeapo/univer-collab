/**
 * FileStorage when the file system itself misbehaves (spec 06 REQ-S21, REQ-S25, REQ-S50, REQ-S51): a write that
 * only takes part of the data, a sync that fails, a disk that is full, a look at a file that fails. `node:fs` is
 * wrapped so that a test can make single calls go wrong.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { book, setCell, v } from '../../ot/test/helpers';

const fault = vi.hoisted(() => ({
    shortWrites: false,
    failSync: 0,
    syncs: 0,
    failTruncate: false,
    failWriteAt: 0,
    noWholeLog: false,
    largestRead: 0,
    reads: 0,
    zeroWrites: 0,
    open: new Set<number>(),
    /** the file each open descriptor is of */
    paths: new Map<number, string>(),
    /** the next `times` looks at a path that ends so fail (EIO); `existsSync` makes that "not there" */
    cannotLook: null as null | { end: string; times: number },
    /** the `n`-th fsync of a directory from now on fails (EIO); and how many there were */
    failDirSyncAt: 0,
    dirSyncs: 0,
    /** a disk of this many bytes under `root`: a write takes what fits, then fails with ENOSPC */
    disk: { root: '', capacity: Number.POSITIVE_INFINITY },
    /** runs once, before the first write to a `log.jsonl.tmp` (the copy a rewrite of the log makes) */
    onTmpWrite: null as null | (() => void),
}));

vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    const looking = (p: unknown): boolean => {
        const c = fault.cannotLook;
        if (!c || typeof p !== 'string' || !p.endsWith(c.end) || c.times <= 0) return false;
        c.times--;
        return true;
    };
    const used = (dir: string): number => {
        let n = 0;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = join(dir, e.name);
            n += e.isDirectory() ? used(p) : fs.statSync(p).size;
        }
        return n;
    };
    return {
        ...fs,
        // which descriptors are open: none may be left behind (REQ-S39)
        openSync: (...args: unknown[]) => {
            const fd = (fs.openSync as (...a: unknown[]) => number)(...args);
            fault.open.add(fd);
            fault.paths.set(fd, String(args[0]));
            return fd;
        },
        closeSync: (fd: number) => {
            fault.open.delete(fd);
            fault.paths.delete(fd);
            return fs.closeSync(fd);
        },
        existsSync: (p: unknown) => {
            if (looking(p)) return false;
            return fs.existsSync(p as string);
        },
        statSync: (p: unknown, ...rest: unknown[]) => {
            if (looking(p)) throw Object.assign(new Error(`EIO: i/o error, stat '${String(p)}'`), { code: 'EIO' });
            return (fs.statSync as (...a: unknown[]) => unknown)(p, ...rest);
        },
        // a log beyond 2 GiB cannot be read in one piece (R3P-8); here no log can
        readFileSync: (file: unknown, ...rest: unknown[]) => {
            if (fault.noWholeLog && typeof file === 'string' && file.endsWith('log.jsonl')) throw new RangeError('File size (2275196782) is greater than 2 GiB');
            return (fs.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
        },
        readSync: (fd: number, buf: Uint8Array, ...rest: unknown[]) => {
            const n = (fs.readSync as (...a: unknown[]) => number)(fd, buf, ...rest);
            fault.reads++;
            fault.largestRead = Math.max(fault.largestRead, n);
            return n;
        },
        // at most 7 bytes per call, as a full pipe or a slow disk may do
        writeSync: (fd: number, buf: Uint8Array, off?: number, len?: number) => {
            if (fault.onTmpWrite && fault.paths.get(fd)?.endsWith('log.jsonl.tmp')) {
                const f = fault.onTmpWrite;
                fault.onTmpWrite = null;
                f();
            }
            const p = fault.paths.get(fd);
            if (fault.disk.root && p?.startsWith(fault.disk.root) && typeof buf !== 'string') {
                const free = fault.disk.capacity - used(fault.disk.root);
                if (free <= 0) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
                return fs.writeSync(fd, buf, off ?? 0, Math.min(len ?? buf.length - (off ?? 0), free));
            }
            // the n-th write from now on fails (the disk is full)
            if (fault.failWriteAt > 0 && --fault.failWriteAt === 0) throw new Error('ENOSPC: no space left on device, write');
            // a write that takes nothing and says nothing; whoever repeats it a thousand times is stopped
            if (fault.zeroWrites > 0) {
                if (--fault.zeroWrites === 0) throw new Error('test: a thousand writes in a row took nothing');
                return 0;
            }
            if (!fault.shortWrites || typeof buf === 'string') return (fs.writeSync as (...a: unknown[]) => number)(fd, buf, off, len);
            return fs.writeSync(fd, buf, off ?? 0, Math.min(len ?? buf.length, 7));
        },
        ftruncateSync: (fd: number, len?: number) => {
            if (fault.failTruncate) throw new Error('EIO: i/o error, ftruncate');
            return fs.ftruncateSync(fd, len);
        },
        fsyncSync: (fd: number) => {
            fault.syncs++;
            if (fs.fstatSync(fd).isDirectory()) {
                fault.dirSyncs++;
                if (fault.failDirSyncAt > 0 && --fault.failDirSyncAt === 0) throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
            }
            if (fault.failSync > 0) {
                fault.failSync--;
                throw new Error('EIO: i/o error, fsync');
            }
            return fs.fsyncSync(fd);
        },
    };
});

const { FileStorage, Hub } = await import('../src/index');

const dirs: string[] = [];
afterEach(() => {
    fault.shortWrites = false;
    fault.failSync = 0;
    fault.failTruncate = false;
    fault.failWriteAt = 0;
    fault.noWholeLog = false;
    fault.largestRead = 0;
    fault.zeroWrites = 0;
    fault.cannotLook = null;
    fault.failDirSyncAt = 0;
    fault.disk = { root: '', capacity: Number.POSITIVE_INFINITY };
    fault.onTmpWrite = null;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    // its real path: the storage names what it reads and writes under the real path of its root (REQ-S66)
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-sf-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev, text: 'snapshot '.repeat(20) }, seqs: {} });
const entry = (rev: number): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [{ t: 'rows.insert', sheet: 's', at: 0, n: rev }], h: `h${rev}` });

describe('FileStorage under a misbehaving file system', () => {
    it('REQ-S25: a write that takes only part of the data is continued until the line is whole', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        fault.shortWrites = true;
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(2));
        storage.close();
        fault.shortWrites = false;
        const loaded = (await new FileStorage(dir).load('doc'))!;
        expect(loaded.snapshot).toEqual(snap(2));
        expect(loaded.tail!.map((e) => e)).toEqual([entry(1), entry(2)]);
        expect(loaded.entries).toEqual([entry(3)]);
    });

    it('REQ-S21: an append whose sync fails is rejected and leaves no trace; the next one continues cleanly', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        const log = join(dir, 'doc', 'log.jsonl');
        const before = readFileSync(log, 'utf8');
        fault.failSync = 1;
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/EIO/);
        // the line was written in full before the sync failed; it must not be found by a later load
        expect(readFileSync(log, 'utf8')).toBe(before);
        const other = new FileStorage(dir);
        expect((await other.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
        other.close();
        // the same object can go on: it reads the file again before it trusts its position
        await storage.append('doc', entry(2));
        expect(readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev)).toEqual([1, 2]);
        storage.close();
    });

    it('REQ-S21: when the failed line cannot even be taken back, the next append finds it there instead of writing the revision twice', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        fault.failSync = 1;
        fault.failTruncate = true;
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/EIO/);
        fault.failTruncate = false;
        // The line is whole in the file. That is the same as a crash right after a successful append: the
        // entry counts as stored, and whoever appends next must find that out.
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/log gap for doc: have 2, got 2/);
        await storage.append('doc', entry(3));
        storage.close();
        const lines = readFileSync(join(dir, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev);
        expect(lines).toEqual([1, 2, 3]);
        expect((await new FileStorage(dir).load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3]);
    });

    it('REQ-S26: a snapshot that cannot be written completely leaves the previous one in place', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(1));
        fault.shortWrites = true;
        fault.failWriteAt = 4; // a few bytes get out, then the disk is full
        await expect(storage.saveSnapshot('doc', snap(3))).rejects.toThrow(/ENOSPC/);
        fault.shortWrites = false;
        storage.close();
        const loaded = (await new FileStorage(dir).load('doc'))!;
        expect(loaded.snapshot).toEqual(snap(1));
        expect(loaded.entries.map((e) => e.rev)).toEqual([2, 3]);
    });

    it('R2P-9: rewriting the log survives short writes, and a rewrite that fails leaves the log as it was', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { compactAboveBytes: 0, keepTail: 2 });
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 8; r++) await storage.append('doc', entry(r));
        const log = join(dir, 'doc', 'log.jsonl');
        const revs = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev);
        fault.shortWrites = true;
        await storage.saveSnapshot('doc', snap(6));
        fault.shortWrites = false;
        expect(revs()).toEqual([5, 6, 7, 8]);
        await storage.append('doc', entry(9));
        await storage.append('doc', entry(10));
        // the snapshot is written (one write), then the disk is full when the log is rewritten (the second write):
        // the snapshot is stored, and the call says so (R12SA-3, REQ-S140)
        fault.failWriteAt = 2;
        await expect(storage.saveSnapshot('doc', snap(9))).resolves.toBeUndefined();
        expect(revs()).toEqual([5, 6, 7, 8, 9, 10]);
        // appends go on in the same file, and the next snapshot rewrites it
        await storage.append('doc', entry(11));
        await storage.saveSnapshot('doc', snap(11));
        expect(revs()).toEqual([10, 11]);
        await storage.append('doc', entry(12));
        storage.close();
        const loaded = (await new FileStorage(dir, { keepTail: 2 }).load('doc'))!;
        expect(loaded.snapshot.rev).toBe(11);
        expect(loaded.tail!.map((e) => e.rev)).toEqual([10, 11]);
        expect(loaded.entries.map((e) => e.rev)).toEqual([12]);
    });

    it('with fsync on, every append and every snapshot reaches the disk before it resolves; with fsync off none does', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        await storage.create('doc', snap(0));
        let n = fault.syncs;
        await storage.append('doc', entry(1));
        expect(fault.syncs - n).toBe(1);
        n = fault.syncs;
        await storage.saveSnapshot('doc', snap(1));
        expect(fault.syncs - n).toBeGreaterThanOrEqual(2); // the file, and the directory that now names it
        storage.close();
        const loose = new FileStorage(tempDir(), { fsync: false });
        n = fault.syncs;
        await loose.create('doc', snap(0));
        await loose.append('doc', entry(1));
        await loose.saveSnapshot('doc', snap(1));
        expect(fault.syncs - n).toBe(0);
        loose.close();
    });

    it('R3P-8 / REQ-S38: a log of any size is read and rewritten piece by piece, never as one buffer', async () => {
        const dir = tempDir();
        // characters of two, three and four bytes, so that pieces end inside a character
        const wide = (rev: number): Entry => ({ ...entry(rev), user: `u\u00E9\u8868\u{1F600}${'\u683C'.repeat(rev % 7)}` });
        const opts = { fsync: false, compactAboveBytes: 2000, keepTail: 3, chunkBytes: 64 };
        const storage = new FileStorage(dir, opts);
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 40; r++) await storage.append('doc', wide(r));
        fault.noWholeLog = true;
        await storage.saveSnapshot('doc', snap(38)); // the log is beyond 2000 bytes: it is rewritten here
        await storage.append('doc', wide(41));
        storage.close();
        const loaded = (await new FileStorage(dir, opts).load('doc'))!;
        expect(loaded.snapshot).toEqual(snap(38));
        expect(loaded.tail).toEqual([36, 37, 38].map(wide));
        expect(loaded.entries).toEqual([39, 40, 41].map(wide));
        expect(fault.largestRead).toBeGreaterThan(0);
        expect(fault.largestRead).toBeLessThanOrEqual(64);
    });

    it('R3P-8 / REQ-S38: a line cut short by a crash is still dropped when the log is read piece by piece', async () => {
        const dir = tempDir();
        const opts = { fsync: false, chunkBytes: 64 };
        const storage = new FileStorage(dir, opts);
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 5; r++) await storage.append('doc', entry(r));
        storage.close();
        const log = join(dir, 'doc', 'log.jsonl');
        const whole = readFileSync(log, 'utf8');
        const { appendFileSync, statSync } = await import('node:fs');
        appendFileSync(log, JSON.stringify(entry(6)).slice(0, 40));
        fault.noWholeLog = true;
        const again = new FileStorage(dir, opts);
        expect((await again.load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3, 4, 5]);
        expect(statSync(log).size).toBe(Buffer.byteLength(whole));
        await again.append('doc', entry(6));
        again.close();
        expect((await new FileStorage(dir, opts).load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('REQ-S39: between two calls a storage has no file open, whatever the call did: loads, new lives of a document, rewrites, failures, a directory that was replaced, a log put aside or damaged', async () => {
        fault.open.clear();
        const idle = () => expect([...fault.open]).toEqual([]);
        const dir = tempDir();
        const storage = new FileStorage(dir, { compactAboveBytes: 0, keepTail: 1, maxRemembered: 2 });
        await storage.create('doc', snap(0));
        idle();
        for (let r = 1; r <= 4; r++) {
            await storage.append('doc', entry(r));
            idle();
        }
        for (let i = 0; i < 3; i++) await storage.load('doc');
        idle();
        // a new life of the document under the same id
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        await storage.create('doc', snap(0));
        idle();
        for (let r = 1; r <= 4; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(3)); // rewrites the log
        idle();
        // a snapshot that is refused, an entry that is refused
        await expect(storage.saveSnapshot('doc', snap(9))).rejects.toThrow(/beyond the log/);
        idle();
        await expect(storage.append('doc', entry(9))).rejects.toThrow(/log gap/);
        idle();
        // an append that fails, a rewrite that fails
        fault.failSync = 1;
        await expect(storage.append('doc', entry(5))).rejects.toThrow(/fsync/);
        idle();
        await storage.append('doc', entry(5));
        fault.failWriteAt = 2;
        // R12SA-3 (REQ-S140): the snapshot is stored; only the rewrite after it failed
        await expect(storage.saveSnapshot('doc', snap(5))).resolves.toBeUndefined();
        idle();
        await storage.append('doc', entry(6));
        // more documents than are remembered
        for (const unit of ['b', 'c', 'd']) {
            await storage.create(unit, snap(0));
            await storage.append(unit, entry(1));
        }
        await storage.append('doc', entry(7));
        idle();
        // the directory is replaced, and a log that does not reach its snapshot is put aside
        const backup = tempDir();
        cpSync(join(dir, 'doc'), join(backup, 'doc'), { recursive: true });
        await storage.append('doc', entry(8));
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        cpSync(join(backup, 'doc'), join(dir, 'doc'), { recursive: true });
        await expect(storage.append('doc', entry(9))).rejects.toThrow(/replaced/);
        idle();
        await storage.load('doc');
        await storage.append('doc', entry(8));
        await storage.append('doc', entry(9));
        cpSync(join(backup, 'doc'), join(dir, 'doc'), { recursive: true }); // over the files that are there
        await expect(storage.saveSnapshot('doc', snap(9))).rejects.toThrow(/replaced|changed by somebody else/);
        idle();
        writeFileSync(join(dir, 'doc', 'snapshot.json'), JSON.stringify(snap(20)));
        expect((await storage.load('doc'))!.entries).toEqual([]);
        idle();
        // a directory that is gone
        rmSync(join(dir, 'c'), { recursive: true, force: true });
        await expect(storage.append('c', entry(2))).rejects.toThrow(/replaced|not found/);
        idle();
        // a log that cannot be read
        writeFileSync(join(dir, 'b', 'log.jsonl'), 'not json\n');
        await expect(storage.load('b')).rejects.toThrow(/corrupt log/);
        idle();
        await expect(storage.append('b', entry(2))).rejects.toThrow(/corrupt log/);
        idle();
        storage.close();
        idle();
    });

    it('R4S-1 / REQ-S39: a document that is written again and again is not read again in between, however many others are in use', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { fsync: false });
        const units = Array.from({ length: 300 }, (_, i) => `doc-${i}`);
        for (const unit of units) await storage.create(unit, snap(0));
        for (const unit of units) await storage.append(unit, entry(1));
        fault.reads = 0;
        for (let r = 2; r <= 3; r++) for (const unit of units) await storage.append(unit, entry(r));
        for (const unit of units) await storage.saveSnapshot(unit, snap(3));
        // (a log held open for each used to be the limit: 256 of them, and whoever was beyond it read its whole log before every write)
        expect(fault.reads).toBe(0);
        // a storage told to remember fewer than are in use does read: once per write of a document it forgot, and writes what it should
        const few = new FileStorage(dir, { fsync: false, maxRemembered: 2 });
        for (const unit of ['doc-0', 'doc-1', 'doc-2', 'doc-0', 'doc-1', 'doc-2']) {
            const next = (await storage.load(unit))!.entries.length + 4;
            const before = fault.reads;
            await few.append(unit, entry(next));
            expect(fault.reads, unit).toBeGreaterThan(before);
        }
        fault.reads = 0;
        await few.append('doc-2', entry(6));
        await few.append('doc-1', entry(6));
        expect(fault.reads).toBe(0);
        for (const unit of ['doc-0', 'doc-1', 'doc-2']) expect((await new FileStorage(dir, { fsync: false }).load(unit))!.entries.map((e) => e.rev)).toEqual(unit === 'doc-0' ? [4, 5] : [4, 5, 6]);
    });

    it('REQ-S25: a write that takes nothing and reports no error is a failure like any other, not something to repeat for ever', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        fault.zeroWrites = 1000;
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/a write of \d+ bytes took none of them/);
        fault.zeroWrites = 1000;
        await expect(storage.saveSnapshot('doc', snap(1))).rejects.toThrow(/a write of \d+ bytes took none of them/);
        fault.zeroWrites = 0;
        await storage.append('doc', entry(2));
        const loaded = (await new FileStorage(dir).load('doc'))!;
        expect(loaded.snapshot.rev).toBe(0);
        expect(loaded.entries.map((e) => e.rev)).toEqual([1, 2]);
    });
});

describe('FileStorage when it cannot tell whether a file is there, has no room, or cannot make a name durable (round 5)', () => {
    type Frame = { type: string; code?: string; fatal?: boolean; rev?: number };
    function peer(hub: InstanceType<typeof Hub>) {
        const frames: Frame[] = [];
        const p = hub.accept({ send: (raw) => void frames.push(JSON.parse(raw) as Frame), close: () => {} });
        return { p, frames };
    }
    const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key });
    const submit = (seq: number) => JSON.stringify({ type: 'submit', seq, base: seq - 1, ops: [setCell(seq, 0, { c: v(`x${seq}`) })] });
    const revs = (log: string) => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev);
    const known = (s: InstanceType<typeof FileStorage>) => [...(s as unknown as { known: Map<string, unknown> }).known.keys()];

    it('R5SB-1 / REQ-S50: a log that cannot be looked at is not taken for a missing one: the load fails, and the log keeps every entry', async () => {
        const dir = tempDir();
        const s = new FileStorage(dir);
        await s.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
        s.close();
        const log = join(dir, 'doc', 'log.jsonl');
        const before = readFileSync(log);
        fault.cannotLook = { end: 'log.jsonl', times: 1 };
        const t = new FileStorage(dir);
        await expect(t.load('doc')).rejects.toThrow(/EIO/);
        expect(readFileSync(log)).toEqual(before);
        expect(known(t)).toEqual([]);
        // the next look works: everything is there
        expect((await t.load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3]);
    });

    it('R5SB-1 / REQ-S50 / LIM-26: a snapshot that cannot be looked at twice in a row: the hub answers INTERNAL instead of making a new document over it', async () => {
        const dir = tempDir();
        const opts = { fsync: false, keepTail: 0, compactAboveBytes: 0 };
        // five commits, then a snapshot of revision 5 that leaves the log empty
        const s1 = new FileStorage(dir, opts);
        const hub1 = new Hub({ anonymousWriters: true, storage: s1, create: () => book(1, 8, 4), room: { clientId: (k: string) => k, limits: { SNAPSHOT_EVERY: 5 } } });
        const a = peer(hub1);
        await a.p.message(hello('A'));
        for (let seq = 1; seq <= 5; seq++) await a.p.message(submit(seq));
        await hub1.close();
        s1.close();
        const snapshotRev = () => (JSON.parse(readFileSync(join(dir, 'doc', 'snapshot.json'), 'utf8')) as StoredSnapshot).rev;
        expect(snapshotRev()).toBe(5);
        expect(revs(join(dir, 'doc', 'log.jsonl'))).toEqual([]);
        // a restart; the hub may create documents
        const s2 = new FileStorage(dir, opts);
        const hub2 = new Hub({ storage: s2, create: () => book(1, 8, 4), room: { clientId: (k: string) => k } });
        fault.cannotLook = { end: 'snapshot.json', times: 2 };
        const b = peer(hub2);
        await b.p.message(hello('B'));
        expect(b.frames).toMatchObject([{ type: 'error', code: 'INTERNAL', fatal: false }]);
        expect(snapshotRev()).toBe(5);
        fault.cannotLook = null;
        const c = peer(hub2);
        await c.p.message(hello('C'));
        expect(c.frames[0]).toMatchObject({ type: 'welcome', rev: 5 });
        await hub2.close();
    });

    it('R5SA-2 / REQ-S26 / REQ-S35: a rewrite of the log that runs out of space takes its temporary file away, and with it the space it took', async () => {
        const outside = tempDir();
        const root = join(outside, 'root');
        const big = (rev: number): Entry => ({ ...entry(rev), user: 'u'.repeat(150) });
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 4000, keepTail: 1000, keepTailBytes: 3000 });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 40; r++) await s.append('doc', big(r));
        const line = Buffer.byteLength(`${JSON.stringify(big(1))}\n`);
        const usage = () => readdirSync(join(root, 'doc')).reduce((n, f) => n + statSync(join(root, 'doc', f)).size, 0);
        // room for the new snapshot and for five more entries, not for a rewritten log of about 3000 bytes
        fault.disk = { root, capacity: usage() + 300 + 5 * line };
        // R12SA-3 (REQ-S140): the snapshot is stored, and the call says so; the rewrite that ran out of space is gone
        await expect(s.saveSnapshot('doc', snap(40))).resolves.toBeUndefined();
        expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        // so the document goes on
        for (let r = 41; r <= 44; r++) await s.append('doc', big(r));
        fault.disk = { root: '', capacity: Number.POSITIVE_INFINITY };
        const loaded = (await new FileStorage(root, { fsync: false }).load('doc'))!;
        expect(loaded.snapshot.rev).toBe(40);
        expect(loaded.entries.map((e) => e.rev)).toEqual([41, 42, 43, 44]);
    });

    it('R5SA-2 / REQ-S26: a snapshot that cannot be written, or not synced, leaves no temporary file behind', async () => {
        const dir = tempDir();
        const s = new FileStorage(dir);
        await s.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
        fault.failWriteAt = 1;
        await expect(s.saveSnapshot('doc', snap(3))).rejects.toThrow(/ENOSPC/);
        expect(readdirSync(join(dir, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        fault.failSync = 1;
        await expect(s.saveSnapshot('doc', snap(3))).rejects.toThrow(/EIO/);
        expect(readdirSync(join(dir, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        await s.saveSnapshot('doc', snap(3));
        expect((await new FileStorage(dir).load('doc'))!.snapshot.rev).toBe(3);
    });

    it('R5SA-8 / REQ-S35 / REQ-S52 / LIM-10: a second writer that appends while the log is being rewritten: the rewrite gives up instead of dropping that entry', async () => {
        const dir = tempDir();
        const a = new FileStorage(dir, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await a.create('d', snap(0));
        for (let r = 1; r <= 4; r++) await a.append('d', entry(r));
        const b = new FileStorage(dir, { fsync: false });
        await b.load('d');
        let second: Promise<void> | undefined;
        // while `a` copies the log for its rewrite, `b` appends revision 5 (it is synchronous inside: written at once)
        fault.onTmpWrite = () => {
            second = b.append('d', entry(5));
        };
        await expect(a.saveSnapshot('d', snap(4))).rejects.toThrow(/the log of d was changed by somebody else/);
        await second;
        const log = join(dir, 'd', 'log.jsonl');
        expect(revs(log)).toEqual([1, 2, 3, 4, 5]);
        expect(existsSync(`${log}.tmp`)).toBe(false);
        // `a` takes nothing more before it has loaded the document again
        await expect(a.append('d', entry(5))).rejects.toThrow(/changed by somebody else.*\(no write is taken before the document is loaded again\)/);
        const loaded = (await a.load('d'))!;
        expect(loaded.snapshot.rev).toBe(4);
        expect(loaded.entries.map((e) => e.rev)).toEqual([5]);
        await a.append('d', entry(6));
        expect(revs(log)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('R5SA-1 / R5SB-3 / REQ-S51 / LIM-38: after a directory fsync that failed, the next write syncs the directory first, and takes nothing while that fails', async () => {
        const dir = tempDir();
        const s = new FileStorage(dir, { compactAboveBytes: 0, keepTail: 1 });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 4; r++) await s.append('doc', entry(r));
        const log = join(dir, 'doc', 'log.jsonl');
        // the rewrite's directory fsync fails (the snapshot's own is the first): the snapshot is stored and durable,
        // and the call says so (R12SA-3, REQ-S140); the rename of the log is not durable yet
        fault.failDirSyncAt = 2;
        await expect(s.saveSnapshot('doc', snap(4))).resolves.toBeUndefined();
        expect(revs(log)).toEqual([4]);
        fault.failDirSyncAt = 1;
        await expect(s.append('doc', entry(5))).rejects.toThrow(/EIO/);
        expect(revs(log)).toEqual([4]);
        // a fsync that succeeds after one that failed is taken at its word (LIM-38)
        let n = fault.dirSyncs;
        await s.append('doc', entry(5));
        expect(fault.dirSyncs - n).toBe(1);
        n = fault.dirSyncs;
        await s.append('doc', entry(6));
        expect(fault.dirSyncs - n).toBe(0);
        // the same when the snapshot's own directory fsync fails
        fault.failDirSyncAt = 1;
        await expect(s.saveSnapshot('doc', snap(6))).rejects.toThrow(/EIO/);
        n = fault.dirSyncs;
        await s.append('doc', entry(7));
        expect(fault.dirSyncs - n).toBe(1);
        const loaded = (await new FileStorage(dir).load('doc'))!;
        expect(loaded.snapshot.rev).toBe(6);
        expect(loaded.entries.map((e) => e.rev)).toEqual([7]);
    });

    it('REQ-S51: a load syncs the directory of the document and the root before it remembers anything', async () => {
        const dir = tempDir();
        const s = new FileStorage(dir);
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        s.close();
        const t = new FileStorage(dir);
        let n = fault.dirSyncs;
        await t.load('doc');
        expect(fault.dirSyncs - n).toBe(2);
        // and the load an append implies
        const u = new FileStorage(dir);
        n = fault.dirSyncs;
        await u.append('doc', entry(2));
        expect(fault.dirSyncs - n).toBe(2);
        // when either fails, so does the load, and nothing is remembered
        for (const at of [1, 2]) {
            fault.failDirSyncAt = at;
            await expect(t.load('doc'), String(at)).rejects.toThrow(/EIO/);
            expect(known(t), String(at)).toEqual([]);
        }
        // with fsync off there is none
        const loose = new FileStorage(dir, { fsync: false });
        n = fault.dirSyncs;
        await loose.load('doc');
        expect(fault.dirSyncs - n).toBe(0);
    });

    it('R5SA-3 / REQ-S52 / REQ-S26: a create that fails half-way leaves nothing remembered, not even the refusal of the document of that name before it; the next call reads the disk', async () => {
        const dir = tempDir();
        const s = new FileStorage(dir);
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        await expect(s.append('doc', entry(2))).rejects.toThrow(/the log of doc was replaced or removed/);
        expect(known(s)).toEqual(['doc']);
        // made again; its last step, the fsync of the root, fails (the one before it is of the document directory)
        fault.failDirSyncAt = 2;
        await expect(s.create('doc', snap(0))).rejects.toThrow(/EIO/);
        expect(known(s)).toEqual([]);
        // the document is on the disk: the next append reads it (syncing the root again, REQ-S51) and takes the entry
        await s.append('doc', entry(1));
        expect((await new FileStorage(dir).load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
    });

    it('REQ-S39 / REQ-S52: no descriptor is left open by a refused document, a rewrite that gives up, a load whose directory fsync fails, or a notice that throws', async () => {
        fault.open.clear();
        const idle = () => expect([...fault.open]).toEqual([]);
        const dir = tempDir();
        const s = new FileStorage(dir, { compactAboveBytes: 0, keepTail: 1 });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 4; r++) await s.append('doc', entry(r));
        fault.failDirSyncAt = 1;
        await expect(s.load('doc')).rejects.toThrow(/EIO/);
        idle();
        await s.load('doc');
        const b = new FileStorage(dir, { fsync: false });
        await b.load('doc');
        fault.onTmpWrite = () => void b.append('doc', entry(5));
        await expect(s.saveSnapshot('doc', snap(4))).rejects.toThrow(/changed by somebody else/);
        idle();
        await expect(s.append('doc', entry(5))).rejects.toThrow(/no write is taken/);
        idle();
        await expect(s.saveSnapshot('doc', snap(4))).rejects.toThrow(/no write is taken/);
        idle();
        await s.create('other', snap(0));
        rmSync(join(dir, 'other', 'log.jsonl'));
        const t = new FileStorage(dir, { onNotice: () => { throw new Error('logger down'); } });
        await expect(t.load('other')).rejects.toThrow(/logger down/);
        idle();
        await expect(t.append('other', entry(1))).rejects.toThrow(/logger down/);
        idle();
        expect(existsSync(join(dir, 'other', 'log.jsonl'))).toBe(false);
    });
});
