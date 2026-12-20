/**
 * Round 6 of the storage review (spec 06 REQ-S19, REQ-S36, REQ-S51, REQ-S52, REQ-S57, REQ-S61..REQ-S64; findings
 * R6SA-1..5, R6SB-4, R6SB-5, R4T-F2). `node:fs` is wrapped so that single calls can be made to fail or be watched.
 * What survives a crash is checked in `storage.crash.test.ts`; here: which calls are made, what is refused, and
 * what an error says.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../src/index';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { book, setCell, v } from '../../ot/test/helpers';

const F = vi.hoisted(() => ({
    /** the file each open descriptor is of */
    paths: new Map<number, string>(),
    /** what was synced, in order (directories end with `/`) */
    synced: [] as string[],
    /** the next open of a `log.jsonl` with these flags fails with this code */
    openFails: null as null | { flags: number | string | undefined; code: string },
    /** the next fstat of an open `log.jsonl` fails (EIO) */
    fstatFails: false,
    /** fstat of an open `log.jsonl` says another device */
    otherDevice: false,
    /** writes to a temporary file fail: the disk is full */
    tmpFull: false,
    /** runs once, before the fstat of the copy a rewrite of the log makes */
    onTmpFstat: null as null | (() => void),
    /** the next `times` looks (stat) at a path that ends so fail (EIO) */
    cannotLook: null as null | { end: string; times: number },
    /** the next fsync of a path that ends so fails (EIO) */
    syncFails: null as null | string,
    /** opening this directory fails with this code */
    dirOpenFails: null as null | { path: string; code: string },
    /** every ftruncate fails (EIO) */
    truncateFails: false,
    /** a file system is mounted here: every directory above it says another device */
    mountedAt: null as null | string,
}));

vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    const err = (code: string, what: string) => Object.assign(new Error(`${code}: injected, ${what}`), { code });
    return {
        ...fs,
        openSync: (p: string, flags?: number | string, mode?: unknown) => {
            if (F.openFails && typeof p === 'string' && p.endsWith('log.jsonl') && flags === F.openFails.flags) {
                const { code } = F.openFails;
                F.openFails = null;
                throw err(code, `open '${p}'`);
            }
            if (F.dirOpenFails && p === F.dirOpenFails.path) throw err(F.dirOpenFails.code, `open '${p}'`);
            const fd = (fs.openSync as (...a: unknown[]) => number)(p, flags, mode);
            F.paths.set(fd, String(p));
            return fd;
        },
        closeSync: (fd: number) => {
            F.paths.delete(fd);
            return fs.closeSync(fd);
        },
        writeSync: (fd: number, ...rest: unknown[]) => {
            if (F.tmpFull && (F.paths.get(fd) ?? '').endsWith('.tmp')) throw err('ENOSPC', 'write');
            return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
        },
        fstatSync: (fd: number, ...rest: unknown[]) => {
            const p = F.paths.get(fd) ?? '';
            if (F.onTmpFstat && p.endsWith('log.jsonl.tmp')) {
                const h = F.onTmpFstat;
                F.onTmpFstat = null;
                h();
            }
            if (F.fstatFails && p.endsWith('log.jsonl')) {
                F.fstatFails = false;
                throw err('EIO', 'fstat');
            }
            const s = (fs.fstatSync as (...a: unknown[]) => { dev: bigint | number })(fd, ...rest);
            if (F.otherDevice && p.endsWith('log.jsonl')) {
                const dev = typeof s.dev === 'bigint' ? s.dev + 1n : s.dev + 1;
                return Object.assign(Object.create(Object.getPrototypeOf(s) as object) as object, s, { dev });
            }
            return s;
        },
        statSync: (p: unknown, ...rest: unknown[]) => {
            const c = F.cannotLook;
            if (c && typeof p === 'string' && p.endsWith(c.end) && c.times > 0) {
                c.times--;
                throw err('EIO', `stat '${p}'`);
            }
            const s = (fs.statSync as (...a: unknown[]) => { dev: bigint | number })(p, ...rest);
            const m = F.mountedAt;
            if (m && typeof p === 'string' && p !== m && (p === '/' || m.startsWith(`${p}/`))) {
                const dev = typeof s.dev === 'bigint' ? s.dev + 1n : s.dev + 1;
                return Object.assign(Object.create(Object.getPrototypeOf(s) as object) as object, s, { dev });
            }
            return s;
        },
        ftruncateSync: (fd: number, len?: number) => {
            if (F.truncateFails) throw err('EIO', 'ftruncate');
            return fs.ftruncateSync(fd, len);
        },
        fsyncSync: (fd: number) => {
            const p = F.paths.get(fd) ?? '?';
            if (F.syncFails && p.endsWith(F.syncFails)) {
                F.syncFails = null;
                throw err('EIO', 'fsync');
            }
            fs.fsyncSync(fd);
            F.synced.push(fs.fstatSync(fd).isDirectory() ? `${p}/` : p);
        },
    };
});

const { FileStorage, Hub, MemoryStorage } = await import('../src/index');
type Options = NonNullable<ConstructorParameters<typeof FileStorage>[1]>;
const { constants } = await import('node:fs');
// R13SA-2 (REQ-S148): a remembered document's log is opened without following a symbolic link at it; R14SA-2
// (REQ-S157): and without waiting (a FIFO put at its name)
const APPEND = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const dirs: string[] = [];
afterEach(() => {
    Object.assign(F, { synced: [], openFails: null, fstatFails: false, otherDevice: false, tmpFull: false, onTmpFstat: null, cannotLook: null, syncFails: null, dirOpenFails: null, truncateFails: false, mountedAt: null });
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** a new directory, by its real path (what the storage syncs) */
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r6-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, extra: Record<string, unknown> = {}): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [{ t: 'rows.insert', sheet: 's', at: 0, n: 1 }], h: `h${rev}`, ...extra }) as Entry;
const head = (l: { snapshot: StoredSnapshot; entries: Entry[] } | null) => (l ? l.snapshot.rev + l.entries.length : null);
/** a storage of a document with revisions 0..n, in a new root */
async function doc(n: number, opts: Options = { fsync: false }) {
    const root = tempDir();
    const s = new FileStorage(root, opts);
    await s.create('doc', snap(0));
    for (let r = 1; r <= n; r++) await s.append('doc', entry(r));
    return { root, s, log: join(root, 'doc', 'log.jsonl'), snapFile: join(root, 'doc', 'snapshot.json') };
}
/** what a file holds and when it was last changed */
const state = (file: string) => ({ bytes: readFileSync(file).toString('latin1'), mtimeNs: statSync(file, { bigint: true }).mtimeNs });

describe('R6SA-1 / REQ-S61: what a load hands out was made durable by this process', () => {
    it('REQ-S19 / REQ-S61: a load syncs the log and the snapshot before it returns, and the directories they are in; with fsync: false nothing', async () => {
        const { root, log, snapFile } = await doc(3);
        const s = new FileStorage(root);
        F.synced = [];
        expect(head(await s.load('doc'))).toBe(3);
        expect(F.synced).toEqual(expect.arrayContaining([log, snapFile, `${dirname(log)}/`, `${root}/`]));
        F.synced = [];
        expect(head(await new FileStorage(root, { fsync: false }).load('doc'))).toBe(3);
        expect(F.synced).toEqual([]);
    });

    it('R6SA-1 / REQ-S61: a load whose fsync of the log fails hands out nothing and remembers nothing; the next write reads the log again', async () => {
        const { root } = await doc(3);
        const s = new FileStorage(root);
        F.syncFails = 'log.jsonl';
        await expect(s.load('doc')).rejects.toThrow(/EIO/);
        // nothing was remembered: the append reads the log first, and syncs it
        F.synced = [];
        await s.append('doc', entry(4));
        expect(F.synced.filter((p) => p.endsWith('log.jsonl')).length).toBe(2);
        expect(head(await new FileStorage(root, { fsync: false }).load('doc'))).toBe(4);
    });

    it('R6SA-1 / REQ-S61: so does a load whose fsync of the snapshot fails', async () => {
        const { root } = await doc(2);
        const s = new FileStorage(root);
        F.syncFails = 'snapshot.json';
        await expect(s.load('doc')).rejects.toThrow(/EIO/);
        expect(head(await s.load('doc'))).toBe(2);
    });

    it('R6SA-1 / REQ-S61: the line an append left when its fsync and the truncation failed is synced by the load that hands it out', async () => {
        const root = tempDir();
        const s = new FileStorage(root);
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        F.syncFails = 'log.jsonl';
        F.truncateFails = true;
        await expect(s.append('doc', entry(2))).rejects.toThrow(/EIO/);
        F.truncateFails = false;
        F.synced = [];
        const l = await s.load('doc');
        // the line is there, and it is handed out only after an fsync of the log
        expect(head(l)).toBe(2);
        expect(F.synced.slice(0, 2)).toEqual([join(root, 'doc', 'snapshot.json'), join(root, 'doc', 'log.jsonl')]);
    });
});

describe('R6SA-2 / REQ-S62 / REQ-S63: the root and the levels above it', () => {
    it('R6SA-2 / REQ-S62: a storage that makes its root two levels deep syncs the directory each new level is in, and every one above it on the same file system', async () => {
        const top = tempDir();
        const root = join(top, 'var', 'data');
        F.synced = [];
        new FileStorage(root).close();
        const dirsSynced = F.synced.filter((p) => p.endsWith('/'));
        // the name of `data` is in `var`, the name of `var` is in `top`, the name of `top` in the temporary directory
        expect(dirsSynced.slice(0, 3)).toEqual([`${join(top, 'var')}/`, `${top}/`, `${dirname(top)}/`]);
        // up to the top of the file system the root is on, not beyond it
        const dev = statSync(root).dev;
        for (const d of dirsSynced) expect(statSync(d).dev).toBe(dev);
        const last = dirsSynced.at(-1)!.slice(0, -1);
        expect(dirname(last) === last || statSync(dirname(last)).dev !== dev).toBe(true);
    });

    it('R6SA-2 / REQ-S62: so does one whose root is there already (an earlier process may have made it and died before it synced it); with fsync: false nothing', async () => {
        const top = tempDir();
        const root = join(top, 'var', 'data');
        mkdirSync(root, { recursive: true });
        F.synced = [];
        new FileStorage(root).close();
        expect(F.synced.slice(0, 2)).toEqual([`${join(top, 'var')}/`, `${top}/`]);
        F.synced = [];
        new FileStorage(join(top, 'other', 'data'), { fsync: false }).close();
        expect(F.synced).toEqual([]);
    });

    it('R6SA-2 / REQ-S62: a parent that cannot be synced fails the making of the storage; one this process may not read ends the walk (LIM-48)', async () => {
        const top = tempDir();
        const root = join(top, 'var', 'data');
        F.syncFails = join(top, 'var');
        expect(() => new FileStorage(root)).toThrow(/EIO/);
        F.dirOpenFails = { path: top, code: 'EACCES' };
        F.synced = [];
        expect(() => new FileStorage(root).close()).not.toThrow();
        expect(F.synced).toEqual([`${join(top, 'var')}/`]);
    });

    it('R6SA-2 / REQ-S62: the walk follows the directories the root is really in, past a symbolic link, and ends at the top of its file system', async () => {
        const top = tempDir();
        mkdirSync(join(top, 'real'));
        symlinkSync(join(top, 'real'), join(top, 'link'));
        // `top` is where the root's file system is mounted: the directories above it belong to another one
        F.mountedAt = top;
        F.synced = [];
        new FileStorage(join(top, 'link', 'data')).close();
        // the name of `data` is in `real`, not in the link; the name of `real` is in `top`; the name of `top` is the
        // mount point, which was there before the file system was mounted
        expect(F.synced).toEqual([`${join(top, 'real')}/`, `${top}/`]);
    });

    it('QA4 / REQ-S63: a root moved away while running is not made again: a load and a create fail, a remembered document is refused until it is loaded again', async () => {
        const { root, s } = await doc(1);
        await s.create('other', snap(0));
        renameSync(root, `${root}.moved`);
        dirs.push(`${root}.moved`);
        await expect(s.load('new')).rejects.toThrow(/root .* is not there any more/);
        await expect(s.create('new', snap(0))).rejects.toThrow(/root .* is not there any more/);
        expect(() => statSync(root)).toThrow();
        const e = await s.append('doc', entry(2)).catch((x: unknown) => x);
        // REQ-S90: the root is looked at before the log is opened, so the refusal says the root is gone
        expect((e as Error).message).toMatch(/root .* is not there any more/);
        expect(Object.getOwnPropertyDescriptor(e, 'reload')?.value).toBe(true);
        await expect(s.load('doc')).rejects.toThrow(/is not there any more/);
    });

    it('REQ-S63 / R5SB-7: a document directory left by a creation that was never acknowledged is used as it is', async () => {
        const root = tempDir();
        mkdirSync(join(root, 'doc'));
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        expect(head(await new FileStorage(root, { fsync: false }).load('doc'))).toBe(1);
    });
});

describe('R6SA-3 / REQ-S57 / REQ-S52: the mark of a refusal, and failures that refuse nothing', () => {
    const reloadOf = (e: unknown) => Object.getOwnPropertyDescriptor(e, 'reload')?.value as unknown;

    it('REQ-S57: the rejection that refuses a document, and every refusal after it, carry an own `reload: true`; other rejections do not', async () => {
        const { s, log } = await doc(2);
        // not a refusal: a gap
        const gap = await s.append('doc', entry(9)).catch((x: unknown) => x);
        expect((gap as Error).message).toMatch(/log gap/);
        expect(reloadOf(gap)).toBe(undefined);
        const t = statSync(log);
        utimesSync(log, t.atime, new Date(t.mtimeMs + 1000));
        const first = await s.saveSnapshot('doc', snap(2)).catch((x: unknown) => x);
        expect((first as Error).message).toMatch(/changed by somebody else/);
        expect(reloadOf(first)).toBe(true);
        for (const again of [s.append('doc', entry(3)), s.saveSnapshot('doc', snap(2))]) {
            const e = await again.catch((x: unknown) => x);
            expect((e as Error).message).toMatch(/no write is taken before the document is loaded again/);
            expect(reloadOf(e)).toBe(true);
        }
        expect(head(await s.load('doc'))).toBe(2);
        await s.append('doc', entry(3));
    });

    it('REQ-S57 / M20: a log on another device (the same inode number) is not the log that was left: refused, with the mark', async () => {
        const { s } = await doc(1);
        F.otherDevice = true;
        const e = await s.append('doc', entry(2)).catch((x: unknown) => x);
        F.otherDevice = false;
        expect((e as Error).message).toMatch(/replaced or removed/);
        expect(reloadOf(e)).toBe(true);
    });

    for (const code of ['EMFILE', 'ENFILE', 'ENOMEM', 'EINTR', 'EAGAIN']) {
        it(`R6SA-3 / REQ-S36 / M21 / MA2: an open of the log that fails with ${code} fails that one call and refuses nothing`, async () => {
            const { s } = await doc(1);
            for (const [flags, call] of [[APPEND, () => s.append('doc', entry(2))], [READ, () => s.saveSnapshot('doc', snap(1))]] as const) {
                F.openFails = { flags, code };
                const e = await call().catch((x: unknown) => x);
                expect((e as { code?: string }).code).toBe(code);
                expect(reloadOf(e)).toBe(undefined);
                // no load in between: what is remembered is as good as before
                await call();
            }
        });
    }

    it('R6SA-3 / REQ-S36: an fstat of the open log that fails refuses nothing either, and leaves no descriptor open', async () => {
        const { s } = await doc(1);
        const open = F.paths.size;
        F.fstatFails = true;
        const e = await s.append('doc', entry(2)).catch((x: unknown) => x);
        expect((e as { code?: string }).code).toBe('EIO');
        expect(reloadOf(e)).toBe(undefined);
        expect(F.paths.size).toBe(open);
        await s.append('doc', entry(2));
    });

    it('R6SA-3 / REQ-S57 / REQ-S44: through a Hub, a changeset at the probe stage while the document is refused (the log touched, or one EMFILE) is acknowledged at the next try', async () => {
        for (const how of ['touch', 'emfile', 'none'] as const) {
            const root = tempDir();
            let clock = 0;
            /** the first append fails: any storage failure */
            class Flaky extends FileStorage {
                failLeft = 1;
                override async append(unit: string, e: Entry): Promise<void> {
                    if (this.failLeft-- > 0) throw new Error('EIO: injected, write');
                    return super.append(unit, e);
                }
            }
            const storage = new Flaky(root, { fsync: false });
            const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 4, 4), now: () => clock, room: { clientId: (k) => k } });
            const connect = () => {
                const got: { type: string; code?: string }[] = [];
                let closed = false;
                const peer = hub.accept({ send: (raw) => void got.push(JSON.parse(raw) as { type: string }), close: () => void (closed = true) });
                return { got, peer, isClosed: () => closed };
            };
            const hello = (key: string, conn: number) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn });
            // a reader keeps the room loaded
            let reader = connect();
            await reader.peer.message(hello('reader', 1));
            let conn = 0;
            const trySubmit = async () => {
                const c = connect();
                await c.peer.message(hello('author', ++conn));
                await c.peer.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('mine') })] }));
                await hub.idle();
                const last = c.got.at(-1)!;
                await c.peer.closed();
                if (reader.isClosed()) {
                    await reader.peer.closed();
                    reader = connect();
                    await reader.peer.message(hello('reader', ++conn));
                }
                return last.type === 'ack' ? 'ack' : `${last.type}:${last.code ?? ''}`;
            };
            const tries = [await trySubmit()];
            clock += 10_000;
            const log = join(root, 'doc', 'log.jsonl');
            if (how === 'touch') {
                const t = statSync(log);
                utimesSync(log, t.atime, new Date(t.mtimeMs + 1000));
            }
            if (how === 'emfile') F.openFails = { flags: READ, code: 'EMFILE' };
            for (let i = 0; i < 4; i++) {
                tries.push(await trySubmit());
                clock += 10_000;
            }
            await hub.close();
            expect(tries[0], how).toBe('error:UNAVAILABLE');
            expect(tries.slice(1), `${how}: ${tries.join(', ')}`).toContain('ack');
        }
    });
});

describe('R6SA-4 / REQ-S37 (R16SA-2 / REQ-S174: told once it is done): nothing is cut, and a notice that throws undoes the set-aside', () => {
    it('R6SA-4: a log that ends before the snapshot and with half a line: a notice that throws leaves the file as it was; the next one sets it aside whole', async () => {
        const { root, s, log } = await doc(3);
        s.close();
        appendFileSync(log, '{"rev":4,"cli');
        writeFileSync(join(root, 'doc', 'snapshot.json'), JSON.stringify(snap(5)));
        const before = state(log);
        const seen: number[] = [];
        let down = true;
        const t = new FileStorage(root, {
            fsync: false,
            onNotice: () => {
                // what the file the operator is told of holds then (R16SA-2, REQ-S37: told once it is set aside, whole)
                seen.push(statSync(`${log}.before-5`).size);
                if (down) throw new Error('the logger is down');
            },
        });
        await expect(t.load('doc')).rejects.toThrow(/the logger is down/);
        // the notice that threw undid the set-aside: the log is back at its name, as it was
        expect(state(log)).toEqual(before);
        expect(existsSync(`${log}.before-5`)).toBe(false);
        down = false;
        const l = await t.load('doc');
        expect(l!.snapshot.rev).toBe(5);
        expect(seen).toEqual([before.bytes.length, before.bytes.length]);
        expect(readFileSync(`${log}.before-5`).toString('latin1')).toBe(before.bytes);
        expect(readFileSync(log, 'utf8')).toBe('');
    });
});

describe('R6SA-5 / R6SB-5: what the reviewers\' mutants showed untested', () => {
    it('MA3 / REQ-S54: an append with a revision that is none is refused before the implicit load changes anything', async () => {
        const { root, log } = await doc(1);
        appendFileSync(log, '{"rev":2,"cli');
        const before = state(log);
        await expect(new FileStorage(root, { fsync: false }).append('doc', { ...entry(2), rev: Number.NaN })).rejects.toThrow(/no valid revision/);
        expect(state(log)).toEqual(before);
    });

    it('MA4 / REQ-S54: a snapshot with a revision that is none is refused before the implicit load changes anything', async () => {
        const { root, log } = await doc(1);
        appendFileSync(log, '{"rev":2,"cli');
        const before = state(log);
        await expect(new FileStorage(root, { fsync: false }).saveSnapshot('doc', { ...snap(1), rev: 1.5 })).rejects.toThrow(/no valid revision/);
        expect(state(log)).toEqual(before);
    });

    it('MA10 / REQ-S53: a revision not followed by , or } (an exponent, a fraction) is not an entry', async () => {
        for (const odd of ['{"rev":1e0,"h":"h1"}', '{"rev":1.0,"h":"h1"}']) {
            const { root, log } = await doc(0);
            writeFileSync(log, `${odd}\n`);
            await expect(new FileStorage(root, { fsync: false }).load('doc')).rejects.toThrow(/corrupt log/);
        }
    });

    it('MA15 / REQ-S50: create does not take a snapshot.json it cannot look at for one that is not there', async () => {
        const root = tempDir();
        const s = new FileStorage(root, { fsync: false, keepTail: 0, compactAboveBytes: 0 });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        // a snapshot that covers the whole log, and a rewrite that leaves the log empty: only the snapshot is in the way
        await s.saveSnapshot('doc', snap(1));
        F.cannotLook = { end: 'snapshot.json', times: 1 };
        await expect(s.create('doc', snap(0))).rejects.toThrow(/EIO/);
        expect((await new FileStorage(root, { fsync: false }).load('doc'))!.snapshot.rev).toBe(1);
    });

    it('M14 / REQ-S53: revisions of six and seven digits are read from the log, also through a rewrite', async () => {
        const root = tempDir();
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 3, chunkBytes: 64 });
        const base = 999_995;
        await s.create('big', snap(base));
        for (let r = base + 1; r <= base + 12; r++) await s.append('big', entry(r));
        await s.saveSnapshot('big', snap(base + 10));
        const l = await new FileStorage(root, { fsync: false }).load('big');
        expect(l!.snapshot.rev).toBe(base + 10);
        expect(l!.tail.map((e) => e.rev)).toEqual([base + 8, base + 9, base + 10]);
        expect(l!.entries.map((e) => e.rev)).toEqual([base + 11, base + 12]);
        // and the largest revision there is
        const max = Number.MAX_SAFE_INTEGER;
        await s.create('max', snap(max - 1));
        await s.append('max', entry(max));
        expect(head(await new FileStorage(root, { fsync: false }).load('max'))).toBe(max);
    });

    it('M17 / REQ-S26 / REQ-S39: a write that fails while a file is being replaced leaves no descriptor open and no temporary file', async () => {
        const root = tempDir();
        const s = new FileStorage(root, { fsync: false });
        const open = F.paths.size;
        F.tmpFull = true;
        for (let i = 0; i < 5; i++) await expect(s.create(`d${i}`, snap(0))).rejects.toThrow(/ENOSPC/);
        F.tmpFull = false;
        expect(F.paths.size).toBe(open);
        expect(readdirSync(join(root, 'd0')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('M29 / REQ-S35 / REQ-S52: a rewrite that finds the old log touched while it was copied (the same size, another time) gives up and refuses the document', async () => {
        const { s, log, root } = await doc(20, { fsync: false, compactAboveBytes: 0, keepTail: 3 });
        F.onTmpFstat = () => {
            const st = statSync(log);
            utimesSync(log, st.atime, new Date(st.mtimeMs + 5000));
        };
        const e = await s.saveSnapshot('doc', snap(20)).catch((x: unknown) => x);
        expect((e as Error).message).toMatch(/changed by somebody else/);
        expect(Object.getOwnPropertyDescriptor(e, 'reload')?.value).toBe(true);
        await expect(s.append('doc', entry(21))).rejects.toThrow(/no write is taken/);
        expect(readdirSync(join(root, 'doc')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    const both: [string, () => { storage: Storage; again: () => Storage }][] = [
        ['FileStorage (M27)', () => {
            const root = tempDir();
            return { storage: new FileStorage(root, { fsync: false }), again: () => new FileStorage(root, { fsync: false }) };
        }],
        ['MemoryStorage (M47)', () => {
            const storage = new MemoryStorage();
            return { storage, again: () => storage };
        }],
    ];
    for (const [name, make] of both) {
        it(`${name} / REQ-S20: after a create at a revision above 0 the next entry is that revision plus one`, async () => {
            const { storage, again } = make();
            await storage.create('doc', snap(7));
            await expect(storage.append('doc', entry(1))).rejects.toThrow(/gap/);
            await storage.append('doc', entry(8));
            expect((await again().load('doc'))!.entries.map((e) => e.rev)).toEqual([8]);
        });
    }
});

describe('R6SB-4 / REQ-S55: counts and numbers of bytes are safe integers, or Infinity', () => {
    it('R6SB-4: 2^53, 1e300 and fractions are refused for every count and number of bytes; 2^53 - 1 and Infinity are taken', () => {
        const root = tempDir();
        for (const name of ['keepTail', 'keepTailBytes', 'compactAboveBytes', 'maxRemembered'] as const) {
            for (const bad of [2 ** 53, 1e300, 1.5]) expect(() => new FileStorage(root, { fsync: false, [name]: bad }), `${name}: ${bad}`).toThrow(new RegExp(`^FileStorage: ${name} must be a whole number from [01] to 2\\^53 - 1, or Infinity, got`));
            for (const good of [Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY]) expect(() => new FileStorage(root, { fsync: false, [name]: good }).close(), `${name}: ${good}`).not.toThrow();
        }
    });
});

describe('R4T-F2 / REQ-S64: a text the storage parses must give itself back', () => {
    /** a line whose key is written `\u0061` (not as JSON.stringify writes it) is valid JSON, and is the right `a` */
    const odd = String.raw`{"rev":1,"client":"c","seq":1,"user":"u","ops":[],"h":"h1","\u0061":0}`;

    it('REQ-S64: a log line with a backslash that is not as JSON.stringify writes it fails the load; nothing is changed, cut or set aside', async () => {
        const { root, log } = await doc(0);
        writeFileSync(log, `${odd}\n{"rev":2,"cl`);
        const before = state(log);
        const notices: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        await expect(s.load('doc')).rejects.toThrow(/the line of the log of doc at byte 0 cannot be read back/);
        // an append and a snapshot load it first, and fail the same way
        await expect(s.append('doc', entry(2))).rejects.toThrow(/cannot be read back/);
        await expect(s.saveSnapshot('doc', snap(1))).rejects.toThrow(/cannot be read back/);
        expect(state(log)).toEqual(before);
        expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(notices).toEqual([]);
    });

    it('REQ-S64: so does a snapshot with such a backslash; lines and snapshots with backslashes as JSON.stringify writes them load', async () => {
        const { root, s, snapFile } = await doc(0);
        // an escaped key that holds no backslash (one with a backslash is not stored at all, REQ-S67), escapes in values
        const value = 'line\nbreak \\ "quoted" \ud800';
        await s.append('doc', entry(1, { x: { 'a\tb': 1 } }));
        await s.saveSnapshot('doc', { ...snap(1), data: { at: 1, 'q"': value } });
        await s.append('doc', entry(2, { y: value }));
        const l = await new FileStorage(root, { fsync: false }).load('doc');
        expect(l!.snapshot.data).toEqual({ at: 1, 'q"': value });
        expect((l!.tail[0] as unknown as { x: unknown }).x).toEqual({ 'a\tb': 1 });
        expect((l!.entries[0] as unknown as { y: unknown }).y).toBe(value);
        const text = readFileSync(snapFile, 'utf8');
        writeFileSync(snapFile, text.replace('"at":1', String.raw`"\u0061t":1`));
        await expect(new FileStorage(root, { fsync: false }).load('doc')).rejects.toThrow(/the snapshot of doc cannot be read back/);
    });

    it('REQ-S64: MemoryStorage takes no such text either (a copy put back)', async () => {
        const m = new MemoryStorage();
        await m.create('doc', snap(0));
        m.restore('doc', { snapshot: JSON.stringify(snap(0)), entries: [odd], last: 1 });
        await expect(m.load('doc')).rejects.toThrow(/^the line of the log of doc at entry 0 cannot be read back/);
        m.restore('doc', { snapshot: JSON.stringify(snap(0)).replace('"at"', String.raw`"\u0061t"`), entries: [], last: 0 });
        await expect(m.load('doc')).rejects.toThrow(/the snapshot of doc cannot be read back/);
    });

    it('REQ-S64 / REQ-S21: an entry with a key that is an index and a value with a backslash, once appended, loads: a line is written out again as `append` writes it, the revision first', async () => {
        for (const kind of ['FileStorage', 'MemoryStorage'] as const) {
            const root = tempDir();
            const s: Storage = kind === 'FileStorage' ? new FileStorage(root, { fsync: false }) : new MemoryStorage();
            await s.create('doc', snap(0));
            await s.append('doc', entry(1, { 0: 'back\\slash' }));
            const reader: Storage = kind === 'FileStorage' ? new FileStorage(root, { fsync: false }) : s;
            const l = await reader.load('doc');
            expect((l!.entries[0] as unknown as Record<string, unknown>)['0'], kind).toBe('back\\slash');
        }
    });

    // R4T-F2 / LIM-49, the witness that a document read after the process holds an object with a key with a
    // backslash in the same place loads with the right key or fails: since round 7 in `storage.r7.keys.test.ts`,
    // a file of its own, because it leaves that object behind in the engine; and the storage no longer writes or
    // parses such a key itself (REQ-S67), so the object is made there by the test.
});
