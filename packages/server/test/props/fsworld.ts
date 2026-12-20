/**
 * The file system under the storage properties (06 §6, 09 §1 L6): `node:fs` wrapped, as `storage.r17.test.ts` wraps it,
 * so that a property can see every call of the storage before it is made (`at`) and after (`after`), make one fail with
 * a system code at either point (`at`: nothing was done; `after`: the call was made and reports an error all the same: a
 * rename or an unlink was made, a close let go of its descriptor, an open's descriptor is let go of first), run a step of
 * its own at a call (the root swapped, a line appended behind the storage), and keep books:
 *
 * - `paths`: the descriptors open now, by the path they were opened at; `twice`: closes of a number that is not open (a
 *   second close is not made: it could close a file somebody else opened since, REQ-S39 point 1);
 * - `dirty`: what is not durable (06 REQ-S21, REQ-S51, REQ-S61, REQ-S62, the model of 09 §1.3 kept as books): a file
 *   (by device and inode) written or cut since its last fsync, a directory (by real path) whose entries changed since its
 *   last fsync, and which names in it (`dirtyNames`). `fakeSync`: an fsync is booked and not made (nothing is at stake in a test's temporary directory).
 *
 * Every prop file that uses it mocks `node:fs` with `wrapFs` and imports `W`. The world is off (`W.on = false`) for the
 * test's own calls; the property switches it on around the storage's.
 */
import type * as FS from 'node:fs';
import { basename, dirname } from 'node:path';

export type Call = 'open' | 'close' | 'write' | 'fsync' | 'fstat' | 'read' | 'readFile' | 'ftruncate' | 'rename' | 'unlink' | 'link' | 'stat' | 'lstat' | 'mkdir' | 'realpath';
export type When = 'at' | 'after';
export interface Seen {
    readonly when: When;
    readonly call: Call;
    /** the path (of the descriptor, for calls on one); for rename and link, the target */
    readonly path: string;
    /** rename and link: the source */
    readonly from?: string;
    /** open: whether it may create; fstat and fsync: whether it is a directory (`dir`) */
    readonly creates?: boolean;
    readonly dir?: boolean;
    /** the open's flags */
    readonly flags?: number;
}

export interface World {
    real: typeof FS;
    /** the storage's calls are seen (and booked) only while this is on */
    on: boolean;
    /** a code to throw at this call (an injected failure), or nothing */
    hook: null | ((s: Seen) => string | null | undefined | void);
    paths: Map<number, string>;
    twice: string[];
    /** every call seen while `trace` is on */
    trace: boolean;
    calls: Seen[];
    /** files written since their fsync, `dev:ino`; directories changed since their fsync, by real path */
    dirtyFiles: Set<string>;
    dirtyDirs: Set<string>;
    /** names (a directory's real path, `/`, the name) made, renamed or removed since that directory's last fsync */
    dirtyNames: Set<string>;
    /** directories fsynced (real paths), in order, while `trace` is on */
    synced: string[];
    fakeSync: boolean;
    /** injected failures thrown, in order: the error objects */
    thrown: Error[];
    /** a write takes at most this many bytes (a short write, as a pipe, a full disk or a signal gives one) */
    writeAtMost: number;
    /** a write takes none and reports no error; after `zeroLimit` of them in a row the world stops it (`looped`) */
    zeroWrites: boolean;
    zeroLimit: number;
    zeroRun: number;
    looped: boolean;
    /** a directory taken for the top of another file system: `stat` of it and of every directory above it gives another device */
    mount: string | null;
}

const KEY = '__ucPropsFsWorld';
const g = globalThis as unknown as Record<string, World | undefined>;

/** The world (one per process: the mock factory and the test share it through the global object). */
export const W: World = (g[KEY] ??= {
    real: undefined as unknown as typeof FS,
    on: false,
    hook: null,
    paths: new Map(),
    twice: [],
    trace: false,
    calls: [],
    dirtyFiles: new Set(),
    dirtyDirs: new Set(),
    dirtyNames: new Set(),
    synced: [],
    fakeSync: true,
    thrown: [],
    writeAtMost: Number.POSITIVE_INFINITY,
    zeroWrites: false,
    zeroLimit: 1000,
    zeroRun: 0,
    looped: false,
    mount: null,
});
// a world made by an older copy of this module in the same process
W.dirtyNames ??= new Set();

/** Reset the books between cases (not `real`). */
export function resetWorld(): void {
    W.on = false;
    W.hook = null;
    W.paths.clear();
    W.twice = [];
    W.trace = false;
    W.calls = [];
    W.dirtyFiles.clear();
    W.dirtyDirs.clear();
    W.dirtyNames.clear();
    W.synced = [];
    W.fakeSync = true;
    W.thrown = [];
    W.writeAtMost = Number.POSITIVE_INFINITY;
    W.zeroWrites = false;
    W.zeroLimit = 1000;
    W.zeroRun = 0;
    W.looped = false;
    W.mount = null;
}

/** An injected failure: the system's form (`code`, a message that starts with it), marked as injected. */
export function injected(code: string, when: When, call: Call, path: string): Error {
    return Object.assign(new Error(`${code}: injected ${when} ${call} '${path}'`), { code, injected: true });
}

export function wrapFs(fs: typeof FS): typeof FS {
    W.real = fs;
    const realDir = (p: string): string => {
        try {
            return fs.realpathSync(p);
        } catch {
            return p;
        }
    };
    const keyOf = (fd: number): string | undefined => {
        try {
            const st = fs.fstatSync(fd, { bigint: true });
            return `${st.dev}:${st.ino}`;
        } catch {
            return undefined;
        }
    };
    const fail = (s: Seen): void => {
        if (!W.on || !W.hook) return;
        const code = W.hook(s);
        if (code) {
            const e = injected(code, s.when, s.call, s.path);
            W.thrown.push(e);
            throw e;
        }
    };
    const seen = (s: Seen): void => {
        if (W.on && W.trace) W.calls.push(s);
    };
    /** `made` runs between the `at` and the `after` looks; `undo` lets go of what an open made when `after` throws */
    function around<T>(s: Omit<Seen, 'when'>, made: () => T, undo?: (x: T) => void): T {
        const at = { ...s, when: 'at' as const };
        seen(at);
        fail(at);
        const x = made();
        const after = { ...s, when: 'after' as const };
        try {
            fail(after);
        } catch (e) {
            undo?.(x);
            throw e;
        }
        return x;
    }
    const pathOf = (fd: number): string => W.paths.get(fd) ?? `(fd ${fd})`;
    const exists = (p: string): boolean => {
        try {
            return fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
        } catch {
            return false;
        }
    };
    const isDirFd = (fd: number): boolean => {
        try {
            return fs.fstatSync(fd).isDirectory();
        } catch {
            return false;
        }
    };
    /** the name `p` changed in its directory (made, renamed to or from, removed) */
    const dirtyName = (p: string): void => {
        if (!W.on) return;
        const d = realDir(dirname(p));
        W.dirtyDirs.add(d);
        W.dirtyNames.add(`${d}/${basename(p)}`);
    };
    return {
        ...fs,
        openSync: ((p: string, f?: number | string, m?: unknown) => {
            const creates = typeof f === 'number' ? (f & fs.constants.O_CREAT) !== 0 : typeof f === 'string' && /[wa]/.test(f);
            const existed = creates ? exists(String(p)) : true;
            const fd = around({ call: 'open', path: String(p), creates, flags: typeof f === 'number' ? f : undefined }, () => (fs.openSync as (...a: unknown[]) => number)(p, f, m), (x) => fs.closeSync(x));
            W.paths.set(fd, String(p));
            if (!existed) dirtyName(String(p));
            if (W.on && typeof f === 'number' && (f & fs.constants.O_TRUNC) !== 0) {
                const k = keyOf(fd);
                if (k) W.dirtyFiles.add(k);
            }
            return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
            if (!W.on) {
                W.paths.delete(fd);
                return fs.closeSync(fd);
            }
            if (!W.paths.has(fd)) {
                W.twice.push(`${fd}`);
                throw Object.assign(new Error(`EBADF: bad file descriptor, close (${fd}: closed already, the fs world)`), { code: 'EBADF' });
            }
            const p = pathOf(fd);
            W.paths.delete(fd);
            around({ call: 'close', path: p }, () => fs.closeSync(fd));
        }) as typeof fs.closeSync,
        writeSync: ((fd: number, ...rest: unknown[]) => {
            const n = around({ call: 'write', path: pathOf(fd) }, () => {
                if (W.on && W.zeroWrites && typeof rest[0] === 'object') {
                    // a write that takes nothing: repeated for ever by a loop that does not stop at it (R4S-Q2); the world stops it
                    if (++W.zeroRun >= W.zeroLimit) {
                        W.looped = true;
                        throw Object.assign(new Error(`the fs world: ${W.zeroLimit} writes in a row took nothing, stopped`), { code: 'ELOOPED' });
                    }
                    return 0;
                }
                W.zeroRun = 0;
                if (W.on && W.writeAtMost < Number.POSITIVE_INFINITY && typeof rest[0] === 'object') {
                    const [buf, off, len, pos] = rest as [Uint8Array, number | undefined, number | undefined, number | null | undefined];
                    const o = off ?? 0;
                    const l = Math.min(len ?? buf.byteLength - o, W.writeAtMost);
                    return fs.writeSync(fd, buf, o, l, pos);
                }
                return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
            });
            if (W.on) {
                const k = keyOf(fd);
                if (k) W.dirtyFiles.add(k);
            }
            return n;
        }) as typeof fs.writeSync,
        fsyncSync: ((fd: number) => {
            const dir = isDirFd(fd);
            around({ call: 'fsync', path: pathOf(fd), dir }, () => (W.fakeSync && W.on ? undefined : fs.fsyncSync(fd)));
            if (W.on) {
                if (dir) {
                    const p = realDir(pathOf(fd));
                    W.dirtyDirs.delete(p);
                    for (const n of W.dirtyNames) if (dirname(n) === p) W.dirtyNames.delete(n);
                    if (W.trace) W.synced.push(p);
                } else {
                    const k = keyOf(fd);
                    if (k) W.dirtyFiles.delete(k);
                }
            }
        }) as typeof fs.fsyncSync,
        fstatSync: ((fd: number, o?: unknown) => around({ call: 'fstat', path: pathOf(fd) }, () => (fs.fstatSync as (...a: unknown[]) => unknown)(fd, o))) as typeof fs.fstatSync,
        readSync: ((fd: number, ...rest: unknown[]) => around({ call: 'read', path: pathOf(fd) }, () => (fs.readSync as (...a: unknown[]) => number)(fd, ...rest))) as typeof fs.readSync,
        readFileSync: ((p: unknown, o?: unknown) => around({ call: 'readFile', path: typeof p === 'number' ? pathOf(p) : String(p) }, () => (fs.readFileSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.readFileSync,
        ftruncateSync: ((fd: number, n?: number) => {
            around({ call: 'ftruncate', path: pathOf(fd) }, () => fs.ftruncateSync(fd, n));
            if (W.on) {
                const k = keyOf(fd);
                if (k) W.dirtyFiles.add(k);
            }
        }) as typeof fs.ftruncateSync,
        renameSync: ((from: string, to: string) => {
            around({ call: 'rename', path: String(to), from: String(from) }, () => fs.renameSync(from, to));
            dirtyName(String(from));
            dirtyName(String(to));
        }) as typeof fs.renameSync,
        unlinkSync: ((p: string) => {
            around({ call: 'unlink', path: String(p) }, () => fs.unlinkSync(p));
            dirtyName(String(p));
        }) as typeof fs.unlinkSync,
        linkSync: ((from: string, to: string) => {
            around({ call: 'link', path: String(to), from: String(from) }, () => fs.linkSync(from, to));
            dirtyName(String(to));
        }) as typeof fs.linkSync,
        statSync: ((p: string, o?: unknown) => {
            const st = around({ call: 'stat', path: String(p) }, () => (fs.statSync as (...a: unknown[]) => unknown)(p, o)) as FS.Stats | FS.BigIntStats | undefined;
            const m = W.mount;
            if (!W.on || m === null || st === undefined || !(m === String(p) || m.startsWith(String(p).endsWith('/') ? String(p) : `${String(p)}/`))) return st;
            // another device at and above the mount point
            const copy = Object.assign(Object.create(Object.getPrototypeOf(st) as object) as object, st) as { dev: number | bigint };
            copy.dev = typeof st.dev === 'bigint' ? st.dev + 1000n : st.dev + 1000;
            return copy;
        }) as typeof fs.statSync,
        lstatSync: ((p: string, o?: unknown) => around({ call: 'lstat', path: String(p) }, () => (fs.lstatSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.lstatSync,
        mkdirSync: ((p: string, o?: unknown) => {
            // the levels a recursive mkdir makes are each a new name in the level above it
            const made: string[] = [];
            for (let d = String(p); !exists(d); d = dirname(d)) {
                made.push(d);
                if (dirname(d) === d) break;
            }
            const r = around({ call: 'mkdir', path: String(p) }, () => (fs.mkdirSync as (...a: unknown[]) => unknown)(p, o));
            for (const d of made) if (exists(d)) dirtyName(d);
            return r;
        }) as typeof fs.mkdirSync,
        realpathSync: Object.assign(((p: string, o?: unknown) => around({ call: 'realpath', path: String(p) }, () => (fs.realpathSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.realpathSync, { native: fs.realpathSync.native }),
    } as typeof FS;
}
