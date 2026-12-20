/**
 * FileStorage when the machine stops between any two of its file-system calls (spec 06 REQ-S19, REQ-S20, REQ-S21,
 * REQ-S26, REQ-S35, REQ-S37, REQ-S51, REQ-S61; review findings R4S-7, R5SA-1, R5SB-3, R5SB-7, R6SA-1, R6SA-2). `node:fs` is
 * wrapped: before every call that changes the disk, the tracked tree is copied as a crash at that moment may leave
 * it, under a model of what is lost:
 *
 *  - whole: every call before the crash is on the disk
 *  - data : every file holds what it held at its last fsync (a file never synced is empty; a truncation not synced
 *           is undone too); files that were there before the tree was tracked count as synced as they were
 *  - names: renames, new directories (every level a recursive mkdir made), new files, new links and removed files
 *           since the last fsync of their directory are undone
 *  - both : the two together
 *  - torn : whole, plus the first half of the write that was in progress
 *
 * The tracked tree is the parent of the parent of the storage root: the storage makes `var/data` itself, so the
 * names of the root and of the level above it are followed too (R6SA-2). Each copy is then opened by a new storage
 * and compared with what had been acknowledged by that moment. Acknowledged is what an `append`, `create` or
 * `saveSnapshot` resolved, and also everything a `load` handed out, from the moment it returned: a reader is
 * welcomed at it, the author of its last entry takes it for an ack (R6SA-1); every load is followed by a point of its
 * own. A copy in which the document is gone, and whose creation was never acknowledged, must take a new document of
 * the same id. Besides plain histories there are three kinds that end the same way: one in which a single fsync of
 * a directory fails and the storage is used on as the Hub and a room would; one in which an append's fsync and its
 * truncation fail and the next load hands the line out; and one in which the process dies before one of its calls,
 * the first one included (the making of the root), what it had not synced still only in the page cache, and a new
 * process loads the document (or creates it), hands it out and goes on. The model is what POSIX promises, not a
 * measurement: no power was cut (LIM-38), and what it does not cover is listed in spec 09 (L6).
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { appendFileSync, cpSync, existsSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { book, setCell, v } from '../../ot/test/helpers';

interface Point {
    k: number;
    call: string;
    variant: string;
    dir: string;
    /** what had been acknowledged when the call was made */
    acked: number;
    created: boolean;
    snapshot: number;
}

/**
 * What the wrapped node:fs follows: the state of the test (or the history) that runs now, `G.st`. Each test makes a
 * state of its own (`run`), and the helpers below are handed theirs: a test that timed out and goes on in the
 * background changes its own state only, never the next test's, and stops at its next turn of the event loop
 * (`breathe`), since its state is not the one followed any more (round 10: a timed-out "a short life" made the next
 * test fail through a state both used).
 */
const G = vi.hoisted(() => {
    const fresh = () => ({
        /** calls under the tracked tree are followed */
        on: false,
        /** a copy is made at every point */
        record: false,
        /** the tracked tree: the storage root is `var/data` in it */
        root: '',
        out: '',
        k: 0,
        /** the file each open descriptor is of */
        paths: new Map<number, string>(),
        /** what each file held at its last fsync (by its name now) */
        durable: new Map<string, Buffer>(),
        /**
         * changes of names (renames, new directories, new files, removed files) that no fsync of their directory has
         * covered yet; `before`: what was at `dest` before (as it is, and as it was at its last fsync)
         */
        pending: [] as { kind: 'rename' | 'mkdir' | 'create' | 'unlink'; src: string; dest: string; before: Buffer | null; beforeDurable: Buffer | null }[],
        points: [] as Point[],
        acked: 0,
        created: false,
        snapshot: -1,
        /** the `nth` fsync of this directory from now on fails (EIO) and does nothing */
        failDir: null as null | { path: string; nth: number },
        /** the `nth` fsync of a file whose name ends so fails (EIO) and does nothing; and every ftruncate fails while `failTruncate` */
        failFile: null as null | { end: string; nth: number },
        failTruncate: false,
        /** the process dies before its `dieAt`-th disk-changing call: that call and every later one fail */
        dieAt: 0,
        dead: false,
        /** a later state was begun, or the test ended: whoever still holds this one stops */
        stopped: false,
    });
    return {
        fresh,
        st: fresh(),
        /** a point that is no call (the end of a history, after a load), in the state followed now */
        mark: (_call: string): void => {},
    };
});
type State = ReturnType<typeof G.fresh>;

vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    const tracked = (p: unknown): p is string => G.st.on && typeof p === 'string' && (p === G.st.root || p.startsWith(`${G.st.root}/`));
    /** what a file held at its last fsync; one never seen before is taken to be on the disk as it is */
    const durableOf = (p: string): Buffer => G.st.durable.get(p) ?? (fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : Buffer.alloc(0));
    const lose = (dir: string, data: boolean, names: boolean) => {
        if (data) {
            for (const [path, bytes] of G.st.durable) {
                const file = join(dir, relative(G.st.root, path));
                if (fs.existsSync(file) && fs.statSync(file).isFile()) fs.writeFileSync(file, bytes);
            }
        }
        if (names) {
            for (const p of [...G.st.pending].reverse()) {
                const dest = join(dir, relative(G.st.root, p.dest));
                if (p.kind === 'mkdir' || p.kind === 'create') {
                    fs.rmSync(dest, { recursive: true, force: true });
                    continue;
                }
                if (p.kind === 'rename' && fs.existsSync(dest)) fs.renameSync(dest, join(dir, relative(G.st.root, p.src)));
                const before = data ? p.beforeDurable : p.before;
                if (before) fs.writeFileSync(dest, before);
            }
        }
    };
    const point = (call: string, torn?: { path: string; bytes: Buffer }) => {
        const k = ++G.st.k;
        if (k === G.st.dieAt) G.st.dead = true;
        if (G.st.dead) throw Object.assign(new Error('the process died'), { code: 'EDIED' });
        if (!G.st.record) return;
        const copy = (variant: string, data: boolean, names: boolean) => {
            const dir = join(G.st.out, `${k}-${variant}`);
            fs.cpSync(G.st.root, dir, { recursive: true });
            lose(dir, data, names);
            G.st.points.push({ k, call, variant, dir, acked: G.st.acked, created: G.st.created, snapshot: G.st.snapshot });
            return dir;
        };
        copy('whole', false, false);
        copy('data', true, false);
        copy('names', false, true);
        copy('both', true, true);
        if (torn) {
            const file = join(copy('torn', false, false), relative(G.st.root, torn.path));
            if (fs.existsSync(file)) fs.appendFileSync(file, torn.bytes.subarray(0, Math.max(1, Math.floor(torn.bytes.length / 2))));
        }
    };
    G.mark = (call) => point(call);
    const name = (p: string) => relative(G.st.root, p) || '.';
    return {
        ...fs,
        mkdirSync: (p: string, o?: unknown) => {
            if (!tracked(p)) return (fs.mkdirSync as (...a: unknown[]) => unknown)(p, o);
            // a recursive mkdir may make several levels: each is a new name in its parent
            const made: string[] = [];
            for (let q = p; tracked(q) && q !== G.st.root && !fs.existsSync(q); q = dirname(q)) made.unshift(q);
            point(`mkdir ${name(p)}`);
            const r = (fs.mkdirSync as (...a: unknown[]) => unknown)(p, o);
            for (const q of made) G.st.pending.push({ kind: 'mkdir', src: q, dest: q, before: null, beforeDurable: null });
            return r;
        },
        openSync: (p: string, flags?: string | number, mode?: unknown) => {
            if (!tracked(p)) return (fs.openSync as (...a: unknown[]) => number)(p, flags, mode);
            const existed = fs.existsSync(p);
            const isDir = existed && fs.statSync(p).isDirectory();
            const writing = typeof flags === 'string' ? /[wa+]/.test(flags) : ((flags ?? 0) & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0;
            if (writing) point(`open ${String(flags)} ${name(p)}`);
            // what was there before the test looked is taken to be on the disk; an open that empties it does not make that so
            if (existed && !isDir && !G.st.durable.has(p)) G.st.durable.set(p, fs.readFileSync(p));
            const fd = (fs.openSync as (...a: unknown[]) => number)(p, flags, mode);
            G.st.paths.set(fd, p);
            // a new file is a new name in its directory: it is not there after a crash until that directory was synced
            if (!existed) {
                G.st.pending.push({ kind: 'create', src: p, dest: p, before: null, beforeDurable: null });
                G.st.durable.set(p, Buffer.alloc(0));
            }
            return fd;
        },
        closeSync: (fd: number) => {
            G.st.paths.delete(fd);
            return fs.closeSync(fd);
        },
        writeSync: (fd: number, buf: Uint8Array, off = 0, len = buf.length - off) => {
            const p = G.st.on ? G.st.paths.get(fd) : undefined;
            if (p) point(`write ${name(p)} ${len}B`, { path: p, bytes: Buffer.from(buf.subarray(off, off + len)) });
            return fs.writeSync(fd, buf, off, len);
        },
        ftruncateSync: (fd: number, len = 0) => {
            const p = G.st.on ? G.st.paths.get(fd) : undefined;
            if (p) point(`truncate ${name(p)} to ${len}`);
            if (p && G.st.failTruncate) throw Object.assign(new Error('EIO: i/o error, ftruncate'), { code: 'EIO' });
            return fs.ftruncateSync(fd, len);
        },
        fsyncSync: (fd: number) => {
            const p = G.st.on ? G.st.paths.get(fd) : undefined;
            if (p) point(`fsync ${name(p)}`);
            const isDir = p !== undefined && fs.fstatSync(fd).isDirectory();
            if (p && isDir && G.st.failDir?.path === p && --G.st.failDir.nth === 0) {
                G.st.failDir = null;
                throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
            }
            if (p && !isDir && G.st.failFile && p.endsWith(G.st.failFile.end) && --G.st.failFile.nth === 0) {
                G.st.failFile = null;
                throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
            }
            const r = fs.fsyncSync(fd);
            if (p) {
                if (isDir) G.st.pending = G.st.pending.filter((x) => dirname(x.dest) !== p);
                else G.st.durable.set(p, fs.readFileSync(p));
            }
            return r;
        },
        renameSync: (a: string, b: string) => {
            if (!tracked(a)) return fs.renameSync(a, b);
            point(`rename ${name(a)} -> ${name(b)}`);
            const there = fs.existsSync(b);
            const before = there ? fs.readFileSync(b) : null;
            const beforeDurable = there ? durableOf(b) : null;
            const moving = durableOf(a);
            const r = fs.renameSync(a, b);
            G.st.pending.push({ kind: 'rename', src: a, dest: b, before, beforeDurable });
            G.st.durable.set(b, moving);
            G.st.durable.delete(a);
            for (const [fd, path] of G.st.paths) if (path === a) G.st.paths.set(fd, b);
            return r;
        },
        // a second name for a file (R9SA-1: the snapshot of a create is linked to its name, never renamed over one)
        linkSync: (a: string, b: string) => {
            if (!tracked(b)) return fs.linkSync(a, b);
            point(`link ${name(a)} -> ${name(b)}`);
            const holds = durableOf(a);
            const r = fs.linkSync(a, b);
            // a new name in its directory, not there after a crash until that directory was synced; the file holds what it held at its last fsync
            G.st.pending.push({ kind: 'create', src: b, dest: b, before: null, beforeDurable: null });
            G.st.durable.set(b, holds);
            return r;
        },
        unlinkSync: (p: string) => {
            if (!tracked(p) || !fs.existsSync(p)) return fs.unlinkSync(p);
            point(`unlink ${name(p)}`);
            const before = fs.readFileSync(p);
            const beforeDurable = durableOf(p);
            const r = fs.unlinkSync(p);
            G.st.pending.push({ kind: 'unlink', src: p, dest: p, before, beforeDurable });
            G.st.durable.delete(p);
            return r;
        },
    };
});

const { FileStorage, Hub } = await import('../src/index');
type Options = NonNullable<ConstructorParameters<typeof FileStorage>[1]>;
type S = InstanceType<typeof FileStorage>;

const dirs: string[] = [];
/** what each test costs in thread CPU (the time of this worker's thread, not of the machine), printed with CRASH_COUNTS */
let cpuAtStart = process.threadCpuUsage();
beforeEach(() => {
    cpuAtStart = process.threadCpuUsage();
});
afterEach(() => {
    if (process.env.CRASH_COUNTS) {
        const used = process.threadCpuUsage(cpuAtStart);
        console.log(`CRASH_CPU ${Math.round((used.user + used.system) / 1000)} ms: ${expect.getState().currentTestName}`);
    }
});
afterEach(() => {
    // whatever of the test goes on (one that timed out) stops at its next turn, and is followed no more
    Object.assign(G.st, { stopped: true, on: false, record: false });
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
/** A state of its own for a test or a history: the one the wrapped node:fs follows from now on; the one before stops. */
function run(): State {
    Object.assign(G.st, { stopped: true, on: false, record: false });
    G.st = G.fresh();
    return G.st;
}
/** a point that is no call, if `rec` is the state followed now */
function mark(rec: State, call: string): void {
    if (rec === G.st) G.mark(call);
}
/** A new directory, named by its real path: the storage syncs the directories its root is really in (REQ-S62). */
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-sc-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
// lines of three different lengths, so that pieces and lines do not line up
const entry = (rev: number): Entry => ({ rev, client: 'c', seq: rev, user: 'u'.repeat(20 + (rev % 3) * 40), ops: [{ t: 'rows.insert', sheet: 's', at: 0, n: rev }], h: `h${rev}` });

/** Where the storage root is in the tracked tree: two levels that the storage makes itself (R6SA-2). */
const ROOT = ['var', 'data'];
/** A new tracked tree and nothing followed yet; returns the storage root in it, which does not exist yet. */
function begin(rec: State): string {
    stopped(rec);
    const top = tempDir();
    Object.assign(rec, { on: false, record: false, root: top, out: tempDir(), k: 0, points: [], pending: [], durable: new Map(), paths: new Map(), acked: 0, created: false, snapshot: -1, failDir: null, failFile: null, failTruncate: false, dieAt: 0, dead: false });
    return join(top, ...ROOT);
}
const append = async (rec: State, s: S, rev: number) => {
    await s.append('doc', entry(rev));
    rec.acked = rev;
};
/**
 * A load whose result is handed out: from now on a crash must leave all of it (R6SA-1), and a point right after it
 * says so even when no call that changes the disk follows.
 */
const load = async (rec: State, s: S) => {
    const loaded = await s.load('doc');
    if (loaded) {
        rec.created = true;
        rec.acked = Math.max(rec.acked, loaded.snapshot.rev + loaded.entries.length);
        rec.snapshot = Math.max(rec.snapshot, loaded.snapshot.rev);
    }
    mark(rec, 'after a load');
    return loaded;
};
const save = async (rec: State, s: S, rev: number) => {
    await s.saveSnapshot('doc', snap(rev));
    rec.snapshot = rev;
};
/** A backup put back, outside what is followed: a log of revisions 1..3 next to a snapshot of revision 5 (REQ-S37). */
async function putBack(rec: State, root: string): Promise<void> {
    const before = new FileStorage(root, { fsync: false });
    await before.create('doc', snap(0));
    for (let r = 1; r <= 3; r++) await before.append('doc', entry(r));
    before.close();
    writeFileSync(join(root, 'doc', 'snapshot.json'), JSON.stringify(snap(5)));
    rec.created = true;
    rec.snapshot = 5;
    rec.acked = 5;
}
/** The end of a history: a point after its last call, and nothing followed any more. */
function end(rec: State, s: S): void {
    s.close();
    mark(rec, 'end');
    rec.on = false;
}

/**
 * Open every copy that was made, and compare it with what had been acknowledged when it was made. `exact`: the
 * snapshots and entries are the ones of `snap` and `entry`, and their content is compared too.
 */
/**
 * Let the event loop turn: the storage's calls here are synchronous file-system work, and a worker that does not
 * answer vitest's RPC for 60 s fails the whole run although every test passed (OT triage record of round 5, §5).
 */
const breathe = async (rec: State): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
    stopped(rec);
};
/** A state that is not followed any more (its test ended, or timed out) goes no further. */
function stopped(rec: State): void {
    if (rec.stopped || rec !== G.st) throw new Error('stopped: the test this history belongs to has ended (timed out?), and its state is not followed any more');
}

async function check(rec: State, opts: Options, exact = true): Promise<string[]> {
    rec.on = false;
    const bad: string[] = [];
    // whoever looks at a copy need not wait for the disk
    const looking = { ...opts, fsync: false };
    for (const p of rec.points) {
        await breathe(rec);
        const where = `${p.k} ${p.call} / ${p.variant}`;
        // a copy whose root is gone is a root made again, as the next start would make it
        const t = new FileStorage(join(p.dir, ...ROOT), looking);
        try {
            const loaded = await t.load('doc');
            if (!loaded) {
                if (p.created || p.acked > 0) {
                    bad.push(`${where}: the document is gone although its creation was acknowledged`);
                    continue;
                }
                // what a crash during a creation that was never acknowledged leaves takes a new document of that id (R5SB-7)
                await t.create('doc', snap(0));
                await t.append('doc', entry(1));
                const made = await new FileStorage(join(p.dir, ...ROOT), looking).load('doc');
                if (made?.entries.length !== 1) bad.push(`${where}: the document created again does not hold what was written to it`);
                continue;
            }
            const head = loaded.snapshot.rev + loaded.entries.length;
            if (head < p.acked) bad.push(`${where}: acknowledged revision ${p.acked} is lost, the document ends at ${head}`);
            if (loaded.snapshot.rev < p.snapshot) bad.push(`${where}: acknowledged snapshot ${p.snapshot} is lost, the document has ${loaded.snapshot.rev}`);
            if (exact) {
                if (JSON.stringify(loaded.snapshot) !== JSON.stringify(snap(loaded.snapshot.rev))) bad.push(`${where}: the snapshot is not what was stored`);
                loaded.entries.forEach((e, i) => {
                    if (JSON.stringify(e) !== JSON.stringify(entry(loaded.snapshot.rev + 1 + i))) bad.push(`${where}: entry ${i} is ${JSON.stringify(e).slice(0, 60)}`);
                });
                const tail = loaded.tail ?? [];
                tail.forEach((e, i) => {
                    if (JSON.stringify(e) !== JSON.stringify(entry(loaded.snapshot.rev - tail.length + 1 + i))) bad.push(`${where}: tail entry ${i} is ${JSON.stringify(e).slice(0, 60)}`);
                });
            }
            // and it can be continued
            await t.append('doc', entry(head + 1));
            const again = await new FileStorage(join(p.dir, ...ROOT), looking).load('doc');
            const reached = again ? again.snapshot.rev + again.entries.length : -1;
            if (reached !== head + 1) bad.push(`${where}: after one more append the document ends at ${reached}, not ${head + 1}`);
        } catch (e) {
            bad.push(`${where}: ${(e as Error).message}`);
        } finally {
            t.close();
        }
    }
    return bad;
}

/** Run a history with every disk-changing call recorded, then check every state a crash could have left. */
async function crashes(opts: Options, history: 'life of a document' | 'a log put aside' | 'a missing log'): Promise<{ states: number; calls: number; bad: string[] }> {
    const rec = run();
    const root = begin(rec);
    let s: S;
    if (history === 'life of a document') {
        rec.on = true;
        rec.record = true;
        s = new FileStorage(root, opts);
        await s.create('doc', snap(0));
        rec.created = true;
        for (let r = 1; r <= 4; r++) await append(rec, s, r);
        await save(rec, s, 2);
        await append(rec, s, 5);
        await append(rec, s, 6);
        await save(rec, s, 5);
        // a restart, with the half of an append left over from a crash
        s.close();
        appendFileSync(join(root, 'doc', 'log.jsonl'), JSON.stringify(entry(7)).slice(0, 25));
        s = new FileStorage(root, opts);
        await load(rec, s);
        await append(rec, s, 7);
        await append(rec, s, 8);
        await save(rec, s, 8);
        await append(rec, s, 9);
        await save(rec, s, 9);
        await save(rec, s, 9);
    } else if (history === 'a log put aside') {
        await putBack(rec, root);
        rec.on = true;
        rec.record = true;
        s = new FileStorage(root, opts);
        await load(rec, s);
        await append(rec, s, 6);
        await append(rec, s, 7);
        await save(rec, s, 7);
        await append(rec, s, 8);
        await save(rec, s, 8);
    } else {
        // a log that is gone (removed by hand, lost): the load begins a new one, and what is appended to it must stay
        const before = new FileStorage(root, { fsync: false });
        await before.create('doc', snap(0));
        before.close();
        rmSync(join(root, 'doc', 'log.jsonl'));
        rec.created = true;
        rec.snapshot = 0;
        rec.on = true;
        rec.record = true;
        s = new FileStorage(root, opts);
        await load(rec, s);
        await append(rec, s, 1);
        await append(rec, s, 2);
    }
    end(rec, s);
    return { states: rec.points.length, calls: rec.k, bad: await check(rec, opts) };
}

/**
 * The first life of a document in a death history, up to the call before which the process dies (`rec.dieAt`;
 * 0: the whole of it). Rejects with "the process died" when it did.
 */
async function firstLife(rec: State, base: 'a short life' | 'a log put aside', root: string, opts: Options): Promise<void> {
    if (base === 'a short life') {
        rec.on = true;
        const s = new FileStorage(root, opts);
        await s.create('doc', snap(0));
        rec.created = true;
        for (let r = 1; r <= 4; r++) await append(rec, s, r);
        await save(rec, s, 2);
        await append(rec, s, 5);
        await save(rec, s, 5);
        await append(rec, s, 6);
    } else {
        await putBack(rec, root);
        rec.on = true;
        const s = new FileStorage(root, opts);
        await load(rec, s);
        await append(rec, s, 6);
        await save(rec, s, 6);
    }
}

/**
 * For every disk-changing call of a first life (from the `from`-th to the `to`-th: a death history is run in pieces,
 * each a test of its own): the process dies right before it; what it had not synced is still only in the page cache.
 * A new process loads the document (creates it when it is not there) and has one more entry acknowledged; then every
 * state a crash of the machine could leave is checked.
 */
async function deaths(opts: Options, base: 'a short life' | 'a log put aside', from = 1, to = Number.POSITIVE_INFINITY): Promise<{ lives: number; died: number; states: number; bad: string[]; cpuMs: number }> {
    const cpu = process.threadCpuUsage();
    const rec = run();
    await firstLife(rec, base, begin(rec), opts);
    const calls = rec.k;
    const bad: string[] = [];
    let states = 0;
    let died = 0;
    for (let d = from; d <= Math.min(calls, to); d++) {
        await breathe(rec);
        died++;
        const root = begin(rec);
        rec.dieAt = d;
        await firstLife(rec, base, root, opts).catch((e: Error) => {
            if (!rec.dead) throw e;
        });
        if (!rec.dead) bad.push(`call ${d} was never made`);
        // the next process
        Object.assign(rec, { dead: false, dieAt: 0, record: true, on: true });
        const s = new FileStorage(root, opts);
        try {
            const loaded = await load(rec, s);
            let head = 0;
            if (loaded) head = loaded.snapshot.rev + loaded.entries.length;
            else {
                await s.create('doc', snap(0));
                rec.created = true;
            }
            await append(rec, s, head + 1);
        } catch (e) {
            bad.push(`died before call ${d}: the next process failed: ${(e as Error).message}`);
        }
        end(rec, s);
        for (const b of await check(rec, opts)) bad.push(`died before call ${d}: ${b}`);
        states += rec.points.length;
        rmSync(rec.out, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
    }
    const used = process.threadCpuUsage(cpu);
    return { lives: calls, died, states, bad, cpuMs: Math.round((used.user + used.system) / 1000) };
}

describe('FileStorage: a crash between any two file-system calls (R4S-7)', () => {
    it('REQ-S20 / REQ-S21 / REQ-S26 / REQ-S35: creating, appending, snapshots, a restart after half a line, and a rewrite of the log at every snapshot that keeps three entries', async () => {
        const { states, bad } = await crashes({ compactAboveBytes: 0, keepTail: 3, keepTailBytes: 1e9, chunkBytes: 50 }, 'life of a document');
        expect(bad).toEqual([]);
        expect(states).toBeGreaterThan(300);
    });

    it('REQ-S35: the same with a rewrite that keeps nothing behind the snapshot', async () => {
        const { states, bad } = await crashes({ compactAboveBytes: 0, keepTail: 0, chunkBytes: 64 }, 'life of a document');
        expect(bad).toEqual([]);
        expect(states).toBeGreaterThan(200);
    });

    it('REQ-S22 / REQ-S26: the same without any rewrite', async () => {
        const { states, bad } = await crashes({ compactAboveBytes: Number.POSITIVE_INFINITY, chunkBytes: 1 }, 'life of a document');
        expect(bad).toEqual([]);
        expect(states).toBeGreaterThan(100);
    });

    it('REQ-S37: a log that ends before the snapshot is put aside and a new one begun, with and without rewrites afterwards', async () => {
        const rewriting = await crashes({ compactAboveBytes: 0, keepTail: 3, keepTailBytes: 1e9, chunkBytes: 50 }, 'a log put aside');
        expect(rewriting.bad).toEqual([]);
        const plain = await crashes({ compactAboveBytes: Number.POSITIVE_INFINITY, chunkBytes: 1 }, 'a log put aside');
        expect(plain.bad).toEqual([]);
        expect(rewriting.states + plain.states).toBeGreaterThan(100);
    });

    it('R5SA-9 / REQ-S27: a log that is missing next to its snapshot is begun again so that what is appended to it survives a crash', async () => {
        const { states, bad } = await crashes({}, 'a missing log');
        expect(bad).toEqual([]);
        expect(states).toBeGreaterThan(30);
    });

    it('the model can tell: without the fsync of an append, an acknowledged revision is lost in some crash', async () => {
        const { bad } = await crashes({ fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY }, 'life of a document');
        expect(bad.some((b) => /acknowledged revision \d+ is lost|is gone although its creation was acknowledged/.test(b))).toBe(true);
    });
});

describe('FileStorage: a directory fsync that fails once, and the storage used on (R5SA-1, R5SB-3)', () => {
    it('R5SA-1 / REQ-S51: a creation whose fsync of the root fails; the next hello loads the document, and its appends survive every crash', async () => {
        const rec = run();
        const root = begin(rec);
        Object.assign(rec, { on: true, record: true });
        const s = new FileStorage(root);
        rec.failDir = { path: root, nth: 1 };
        await expect(s.create('doc', snap(0))).rejects.toThrow(/EIO/);
        // the Hub answers INTERNAL; the next hello finds the document
        expect((await load(rec, s))!.snapshot.rev).toBe(0);
        for (let r = 1; r <= 3; r++) await append(rec, s, r);
        end(rec, s);
        expect(await check(rec, {})).toEqual([]);
    });

    it('R5SB-3 / REQ-S51 / REQ-S35: a rewrite of the log whose directory fsync fails; the room goes on (a failed snapshot is not fatal), and its appends survive every crash', async () => {
        const rec = run();
        const root = begin(rec);
        const opts = { compactAboveBytes: 0, keepTail: 1 };
        Object.assign(rec, { on: true, record: true });
        const s = new FileStorage(root, opts);
        await s.create('doc', snap(0));
        rec.created = true;
        for (let r = 1; r <= 4; r++) await append(rec, s, r);
        // the first fsync of the directory is the snapshot's, the second the rewritten log's: the snapshot is stored
        // and durable, and the call says so (R12SA-3, REQ-S140); every crash from here on must find it
        rec.failDir = { path: join(root, 'doc'), nth: 2 };
        await save(rec, s, 4);
        await append(rec, s, 5);
        await append(rec, s, 6);
        end(rec, s);
        expect(await check(rec, opts)).toEqual([]);
    });

    it('R5SA-1 / REQ-S51 / REQ-S26: a snapshot whose directory fsync fails; the room goes on, its appends and its next snapshot survive every crash', async () => {
        const rec = run();
        const root = begin(rec);
        const opts = { compactAboveBytes: 0, keepTail: 1 };
        Object.assign(rec, { on: true, record: true });
        const s = new FileStorage(root, opts);
        await s.create('doc', snap(0));
        rec.created = true;
        for (let r = 1; r <= 4; r++) await append(rec, s, r);
        rec.failDir = { path: join(root, 'doc'), nth: 1 };
        await expect(s.saveSnapshot('doc', snap(4))).rejects.toThrow(/EIO/);
        await append(rec, s, 5);
        await save(rec, s, 5);
        await append(rec, s, 6);
        end(rec, s);
        expect(await check(rec, opts)).toEqual([]);
    });

    it('R5SA-1 / REQ-S51 / REQ-S37: a log put aside whose new log is not made durable; the next load goes on, and its appends survive every crash', async () => {
        const rec = run();
        const root = begin(rec);
        await putBack(rec, root);
        Object.assign(rec, { on: true, record: true });
        const s = new FileStorage(root);
        rec.failDir = { path: join(root, 'doc'), nth: 1 };
        await expect(s.load('doc')).rejects.toThrow(/EIO/);
        expect((await load(rec, s))!.snapshot.rev).toBe(5);
        await append(rec, s, 6);
        await append(rec, s, 7);
        end(rec, s);
        expect(await check(rec, {})).toEqual([]);
    });

    it('R5SA-1 / REQ-S51: the same creation through a Hub: the first hello is refused, the second is welcomed, and what it has acknowledged survives every crash', async () => {
        const rec = run();
        const root = begin(rec);
        Object.assign(rec, { on: true, record: true });
        const storage = new FileStorage(root);
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 4, 4), room: { clientId: (k) => k } });
        const connect = () => {
            const got: string[] = [];
            const peer = hub.accept({
                send: (raw) => {
                    const m = JSON.parse(raw) as { type: string; code?: string; rev?: number };
                    got.push(m.type + (m.code ? `:${m.code}` : ''));
                    if (m.type === 'welcome') rec.created = true;
                    if (m.type === 'ack') rec.acked = m.rev!;
                },
                close: () => {},
            });
            return { got, peer };
        };
        rec.failDir = { path: root, nth: 1 };
        const one = connect();
        await one.peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k1' }));
        expect(one.got).toEqual(['error:INTERNAL']);
        const two = connect();
        await two.peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k2' }));
        for (let seq = 1; seq <= 3; seq++) await two.peer.message(JSON.stringify({ type: 'submit', seq, base: seq - 1, ops: [setCell(0, 0, { c: v(`x${seq}`) })] }));
        expect(two.got).toEqual(['welcome', 'ack', 'ack', 'ack']);
        await hub.close();
        end(rec, storage);
        expect(await check(rec, {}, false)).toEqual([]);
    });
});

describe('FileStorage: an append whose fsync and truncation fail, and the next load (R6SA-1)', () => {
    it('R6SA-1 / REQ-S61 / REQ-S20: the line that stayed in the log is handed out by the next load only once it is durable, and survives every crash', async () => {
        const rec = run();
        const root = begin(rec);
        Object.assign(rec, { on: true, record: true });
        const s = new FileStorage(root);
        await s.create('doc', snap(0));
        rec.created = true;
        for (let r = 1; r <= 3; r++) await append(rec, s, r);
        // the append's fsync fails and so does the truncation that would take its line back
        Object.assign(rec, { failFile: { end: 'log.jsonl', nth: 1 }, failTruncate: true });
        await expect(s.append('doc', entry(4))).rejects.toThrow(/EIO/);
        rec.failTruncate = false;
        const loaded = await load(rec, s);
        expect(loaded!.snapshot.rev + loaded!.entries.length).toBe(4);
        await append(rec, s, 5);
        end(rec, s);
        expect(await check(rec, {})).toEqual([]);
    });
});

describe('FileStorage: the process dies before any one of its calls, and the next one goes on (REQ-S51)', () => {
    // the life of the reviewer's enumeration (R6SA-1: 69 deaths, 138 states), with the making of the root in it;
    // one call fewer since R9SA-1 (the create makes its log in place: open, fsync, instead of open, fsync, rename
    // and a directory fsync of a temporary file; its snapshot is linked to its name and the temporary name removed).
    // Round 10: in four pieces, each a test of its own (some 2 s of thread CPU each; the whole was some 8 s, which
    // under a busy file system went past the 120 s a test may take); the last piece goes to the end of the life,
    // however long it is.
    for (const [from, to] of [[1, 17], [18, 34], [35, 51], [52, Number.POSITIVE_INFINITY]] as const) {
        it(`R5SA-1 / REQ-S51 / REQ-S20 / REQ-S35: a short life with creation, appends and rewrites, the process dying before its call ${from} to ${to === Number.POSITIVE_INFINITY ? 'the last' : to}; the next process loads (or creates) and appends; every crash after that`, async () => {
            const { lives, died, states, bad, cpuMs } = await deaths({ compactAboveBytes: 0, keepTail: 1, chunkBytes: 40 }, 'a short life', from, to);
            if (process.env.CRASH_COUNTS) console.log('CRASH_COUNTS a short life', JSON.stringify({ from, to, lives, died, states, bad: bad.length, cpuMs }));
            expect(bad).toEqual([]);
            expect(lives).toBeGreaterThanOrEqual(68);
            expect(died).toBe(Math.min(lives, to) - from + 1);
            expect(states).toBeGreaterThan(died * 20);
        });
    }

    it('R5SA-1 / REQ-S51 / REQ-S37: a load that puts a log aside, an append and a rewrite; the same', async () => {
        const { lives, died, states, bad, cpuMs } = await deaths({ compactAboveBytes: 0, keepTail: 1, chunkBytes: 50 }, 'a log put aside');
        if (process.env.CRASH_COUNTS) console.log('CRASH_COUNTS a log put aside', JSON.stringify({ lives, died, states, bad: bad.length, cpuMs }));
        expect(bad).toEqual([]);
        expect(lives).toBeGreaterThan(10);
        expect(died).toBe(lives);
    });
});

// keep the imports that only the mock's twin functions use from being reported as unused
void [cpSync, existsSync, renameSync, statSync, truncateSync];
