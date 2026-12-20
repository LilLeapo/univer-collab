/**
 * Round 15 of the storage review (06 REQ-S24, REQ-S37, REQ-S39, REQ-S139, REQ-S140, REQ-S148, REQ-S157, REQ-S158, §5;
 * 10 LIM-100, LIM-101; findings R15SA-1, R15SA-3, R15SA-4, R15SA-5, R15SB-1, R15SB-3, R15SB-5; doubts QA1 and QA3 of
 * reviewer A). What the operator is told of a temporary snapshot that cannot be made whole, by the system's code and the
 * step; a directory at the name a log is set aside to; the close before that rename; every other close that fails; an
 * open that fails where a symbolic link is; the options read once; and the ids `MemoryStorage` takes. The killers of the
 * reviewers' mutants (A's MA1, MA12, MA17 to MA19; B's SM2, SM11, SM12, SM14, SMA1 to SMA5) are here too.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { spawn } from 'node:child_process';
import { fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage, MemoryStorage } from '../src/index';

/**
 * Faults of the file system, by call and path (`fail` returns the code to throw, or null): `open`, `write`, `fsync`,
 * `rename`, `stat`, `lstat` fail before the call; `renamed` after the rename was made; `close` after the descriptor was
 * let go (a write the system reports late), and `closed` is called between the two (a file opened by somebody else in
 * the process right then gets the number). `zeroWrite`: a write to that file takes nothing and reports no error.
 * `paths`: the descriptors open now, by the path they were opened at.
 */
const H = vi.hoisted(() => ({
    fail: null as null | ((call: string, path: string) => string | null),
    zeroWrite: null as null | ((path: string) => boolean),
    closed: null as null | ((fd: number, path: string) => void),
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
            maybe('open', String(p));
            const fd = (fs.openSync as (...a: unknown[]) => number)(p, f, m);
            H.paths.set(fd, String(p));
            return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
            const p = H.paths.get(fd) ?? '';
            H.paths.delete(fd);
            fs.closeSync(fd);
            H.closed?.(fd, p);
            maybe('close', p);
        }) as typeof fs.closeSync,
        writeSync: ((fd: number, ...rest: unknown[]) => {
            const p = H.paths.get(fd) ?? '';
            maybe('write', p);
            if (H.zeroWrite?.(p) === true) return 0;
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
        lstatSync: ((p: string, o?: unknown) => {
            maybe('lstat', String(p));
            return (fs.lstatSync as (...a: unknown[]) => unknown)(p, o);
        }) as typeof fs.lstatSync,
    };
});

const dirs: string[] = [];
afterEach(() => {
    H.fail = null;
    H.zeroWrite = null;
    H.closed = null;
    // the FIFOs made here go with their directories
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r15-')));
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
/** the descriptors under `root` that are open now */
const openUnder = (root: string): string[] => [...H.paths.values()].filter((p) => p.startsWith(root)).map((p) => p.slice(root.length));
const lines = (p: string): number => readFileSync(p, 'utf8').split('\n').filter((l) => l !== '').length;
const LASTING = (tmp: string, reason: string) =>
    `the temporary file ${tmp} could not be made (${reason}): the snapshot of doc is not stored, and every snapshot of it fails so until the operator lets this process make files in its directory again (its permissions, a file system mounted read-only, one that is full or over its quota) (REQ-S139, LIM-101)`;

describe('R15SA-1, R15SB-1 / REQ-S139, LIM-101: a temporary snapshot that cannot be made whole (opened, written, synced, closed)', () => {
    // the codes that last until the operator acts, and some that do not (A's p4, B's b12)
    const codes = ['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT', 'EMFILE', 'ENFILE', 'EIO', 'ENOMEM'] as const;
    const lasting = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT']);
    const steps = ['open', 'write', 'fsync', 'close'] as const;
    for (const code of codes) {
        it(`${code} at each step, one at a time, a load between them: ${lasting.has(code) ? 'told at each step, with what failed' : 'not told (the room\'s error event says it)'}; the next snapshot is stored`, async () => {
            const root = join(tempDir(), 'data');
            const told: string[] = [];
            const s = new FileStorage(root, { fsync: true, onNotice: (_u, m) => void told.push(m) });
            await s.create('doc', snap(0));
            for (let r = 1; r <= steps.length; r++) await s.append('doc', entry(r));
            const tmp = join(root, 'doc', 'snapshot.json.tmp');
            const rows: string[] = [];
            for (const [i, step] of steps.entries()) {
                let armed = true;
                H.fail = (call, p) => (armed && call === step && p === tmp ? ((armed = false), code) : null);
                const failed = await outcome(s.saveSnapshot('doc', snap(i + 1)));
                H.fail = null;
                const next = await outcome(s.saveSnapshot('doc', snap(i + 1)));
                rows.push(`${step}: ${failed} | then ${next} | told ${told.length}`);
                // the caller's load begins the notices again (REQ-S139): the next step's cause is told if it is one
                await s.load('doc');
            }
            expect(rows).toEqual(steps.map((step, i) => `${step}: ${code}: injected, ${step} '${tmp}' | then resolved | told ${lasting.has(code) ? i + 1 : 0}`));
            expect(told).toEqual(lasting.has(code) ? steps.map((step) => LASTING(tmp, `${code}: injected, ${step} '${tmp}'`)) : []);
            // nothing of the temporary file is left behind, and every descriptor is closed
            expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
            expect(openUnder(root)).toEqual([]);
        });
    }

    it('a full file system that fails the write and not the open (A\'s p4 (a)): the operator is told, once for every snapshot that fails so', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        H.fail = (call, p) => (call === 'write' && p === tmp ? 'ENOSPC' : null);
        const results = [await outcome(s.saveSnapshot('doc', snap(1))), await outcome(s.saveSnapshot('doc', snap(2))), await outcome(s.saveSnapshot('doc', snap(3)))];
        H.fail = null;
        expect(results).toEqual([1, 2, 3].map(() => `ENOSPC: injected, write '${tmp}'`));
        expect(told).toEqual([LASTING(tmp, `ENOSPC: injected, write '${tmp}'`)]);
        // the caller's load begins the notices again (REQ-S139)
        await s.load('doc');
        H.fail = (call, p) => (call === 'write' && p === tmp ? 'ENOSPC' : null);
        expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe(`ENOSPC: injected, write '${tmp}'`);
        expect(told).toHaveLength(2);
    });

    it('a write that takes nothing and says nothing: no code, not told; the call fails with what happened', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        H.zeroWrite = (p) => p === tmp;
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toMatch(/^a write of \d+ bytes took none of them$/);
        H.zeroWrite = null;
        expect(told).toEqual([]);
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toBe('resolved');
    });

    it('a temporary snapshot made whole whose rename into place fails with a lasting code: not told as one that could not be made (it was)', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        const snapFile = join(root, 'doc', 'snapshot.json');
        H.fail = (call, p) => (call === 'rename' && p === snapFile ? 'ENOSPC' : null);
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toBe(`ENOSPC: injected, rename '${snapFile}'`);
        H.fail = null;
        expect(told).toEqual([]);
        expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toBe('resolved');
    });

    it('the temporary snapshot of a create that cannot be made: the create fails, nobody else is told (the caller is)', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        H.fail = (call, p) => (call === 'write' && p === tmp ? 'ENOSPC' : null);
        expect(await outcome(s.create('doc', snap(0)))).toBe(`ENOSPC: injected, write '${tmp}'`);
        H.fail = null;
        expect(told).toEqual([]);
    });
});

/** a document whose log ends at 3 and whose snapshot (put back by hand, from a backup) is at 5 (REQ-S37) */
async function restored(): Promise<{ root: string; dir: string }> {
    const root = join(tempDir(), 'data');
    const s = new FileStorage(root, { fsync: false });
    await s.create('doc', snap(0));
    for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
    const dir = join(root, 'doc');
    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snap(5)));
    return { root, dir };
}
const ASIDE = (dir: string, name: string) => `the log ends at revision 3 and does not reach the snapshot at 5; it is moved to ${join(dir, name)} and a new log starts at the snapshot`;

describe('R15SA-3 / REQ-S37, REQ-S157 point 5: a directory at the name a log that ends before its snapshot is set aside to', () => {
    for (const kind of ['an empty directory', 'a directory with a file in it'] as const) {
        it(`${kind} at log.jsonl.before-5: left as it is; the log goes to log.jsonl.before-5.1, and the operator is told so, once`, async () => {
            const { root, dir } = await restored();
            mkdirSync(join(dir, 'log.jsonl.before-5'));
            if (kind !== 'an empty directory') writeFileSync(join(dir, 'log.jsonl.before-5', 'notes.txt'), 'the operator\'s\n');
            const told: string[] = [];
            const loads: string[] = [];
            for (let i = 0; i < 3; i++) loads.push(await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc')));
            expect(loads).toEqual(['resolved', 'resolved', 'resolved']);
            expect(told).toEqual([ASIDE(dir, 'log.jsonl.before-5.1')]);
            expect(readdirSync(join(dir, 'log.jsonl.before-5'))).toEqual(kind === 'an empty directory' ? [] : ['notes.txt']);
            expect(lines(join(dir, 'log.jsonl.before-5.1'))).toBe(3);
            expect(await opened(root)).toBe('snapshot 5 |  | ');
        });
    }

    it('directories at log.jsonl.before-5 and at .1: the log goes to .2', async () => {
        const { root, dir } = await restored();
        mkdirSync(join(dir, 'log.jsonl.before-5'));
        mkdirSync(join(dir, 'log.jsonl.before-5.1'));
        const told: string[] = [];
        expect(await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc'))).toBe('resolved');
        expect(told).toEqual([ASIDE(dir, 'log.jsonl.before-5.2')]);
        expect(lines(join(dir, 'log.jsonl.before-5.2'))).toBe(3);
    });

    it('directories at every name it may go to: the load fails and says so, before the operator is told anything; nothing is changed', async () => {
        const { root, dir } = await restored();
        mkdirSync(join(dir, 'log.jsonl.before-5'));
        for (let i = 1; i <= 15; i++) mkdirSync(join(dir, `log.jsonl.before-5.${i}`));
        const told: string[] = [];
        // R17SA-2 of round 17: the message names the other kind of name passed over too (a second name of the log itself)
        expect(await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc'))).toBe(
            `a directory, or another name of this very log (a hard link), is at ${join(dir, 'log.jsonl.before-5')} and at each of .1 to .15 after it, the names the log of doc, which ends before its snapshot, is set aside to: none is taken away, the log is not set aside, and the document is not loaded (REQ-S37, REQ-S157)`,
        );
        expect(told).toEqual([]);
        expect(lines(join(dir, 'log.jsonl'))).toBe(3);
        // the operator takes one away: the next load sets the log aside there
        rmSync(join(dir, 'log.jsonl.before-5.7'), { recursive: true });
        expect(await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc'))).toBe('resolved');
        expect(told).toEqual([ASIDE(dir, 'log.jsonl.before-5.7')]);
    });

    it('a file at log.jsonl.before-5 (control): renamed over, as REQ-S37 says', async () => {
        const { root, dir } = await restored();
        writeFileSync(join(dir, 'log.jsonl.before-5'), 'an older log set aside\n');
        const told: string[] = [];
        expect(await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc'))).toBe('resolved');
        expect(told).toEqual([ASIDE(dir, 'log.jsonl.before-5')]);
        expect(lines(join(dir, 'log.jsonl.before-5'))).toBe(3);
    });

    it('the look at the name fails (EIO): the load fails with it, nobody is told, nothing is changed', async () => {
        const { root, dir } = await restored();
        const aside = join(dir, 'log.jsonl.before-5');
        const told: string[] = [];
        H.fail = (call, p) => (call === 'lstat' && p === aside ? 'EIO' : null);
        expect(await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc'))).toBe(`EIO: injected, lstat '${aside}'`);
        H.fail = null;
        expect(told).toEqual([]);
        expect(lines(join(dir, 'log.jsonl'))).toBe(3);
    });
});

describe('R15SA-4 / REQ-S39 point 1, REQ-S37: the close of the log before it is set aside reports an error', () => {
    for (const decoy of [true, false]) {
        it(`${decoy ? 'a file opened by somebody else right then gets the number: it stays open' : 'nobody opens anything meanwhile'}; the load fails with the close's error, before the operator is told; the next load sets the log aside`, async () => {
            const { root, dir } = await restored();
            const logFile = join(dir, 'log.jsonl');
            const other = join(tempDir(), 'other');
            writeFileSync(other, 'somebody else\'s');
            let decoyFd = -1;
            let armed = true;
            H.closed = (fd, p) => {
                if (decoy && armed && p === logFile) decoyFd = openSync(other, 'r');
            };
            H.fail = (call, p) => (armed && call === 'close' && p === logFile ? ((armed = false), 'EIO') : null);
            const told: string[] = [];
            const result = await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc'));
            H.fail = null;
            H.closed = null;
            expect(result).toBe(`EIO: injected, close '${logFile}'`);
            expect(told).toEqual([]);
            if (decoy) {
                expect(decoyFd).toBeGreaterThanOrEqual(0);
                // still open: the storage did not close a number it had let go of
                expect(fstatSync(decoyFd).size).toBe(15);
                expect(openUnder(root)).toEqual([]);
                H.paths.delete(decoyFd);
                const real = await vi.importActual<typeof import('node:fs')>('node:fs');
                real.closeSync(decoyFd);
            }
            expect(lines(logFile)).toBe(3);
            expect(await outcome(new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) }).load('doc'))).toBe('resolved');
            expect(told).toEqual([ASIDE(dir, 'log.jsonl.before-5')]);
        });
    }
});

/**
 * R17SB-5 of round 17: the FIFO cases of "every close" in a child process (Node runs the sources, types taken out; the
 * hooks of `storage.open.r14.test.ts`, which take a mutant, UC_MUTANT, or the old sources, UC_SWAP_DIR). The child
 * tracks the descriptors it opens (a wrapper round `openSync` and `closeSync`, put in place with
 * `syncBuiltinESMExports`) and writes a heartbeat every 20 ms. A case that has not ended 3 s after it began is stopped
 * by the child's own pid: `hung` when no heartbeat came since it began (the thread waits in `open(2)`), `pending` when
 * one did; a child that exits during it is `exited`.
 */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const CHILD_HOOKS = `
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
registerHooks({
    resolve(spec, ctx, next) {
        const m = /^@univer-collab\\/(\\w+)$/.exec(spec);
        if (m) return { url: pathToFileURL(${JSON.stringify(REPO)} + 'packages/' + m[1] + '/src/index.ts').href, shortCircuit: true };
        if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.endsWith('.ts') && !/\\.[cm]?[jt]s$/.test(spec)) {
            const p = fileURLToPath(new URL(spec, ctx.parentURL));
            for (const c of [p + '.ts', p + '/index.ts']) if (existsSync(c)) return { url: pathToFileURL(c).href, shortCircuit: true };
        }
        return next(spec, ctx);
    },
    load(url, ctx, next) {
        const r = next(url, ctx);
        let code = String(r.source);
        const swap = process.env.UC_SWAP_DIR;
        for (const f of ['storage.ts', 'ws.ts']) if (swap && url.endsWith('/packages/server/src/' + f)) code = readFileSync(swap + '/' + f, 'utf8');
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (m && url.endsWith(m.file)) {
            if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
            code = code.replace(m.find, m.replace);
        }
        return { ...r, source: code };
    },
});
`;
const FIFO_CHILD = `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { FileStorage } from ${JSON.stringify(`${REPO}packages/server/src/index.ts`)};
const [base, name] = process.argv.slice(2);
const say = (line) => fs.writeSync(1, line + '\\n');
const open = new Map();
const realOpen = fs.openSync;
const realClose = fs.closeSync;
fs.openSync = function (p, ...rest) {
    const fd = realOpen.call(this, p, ...rest);
    open.set(fd, String(p));
    return fd;
};
fs.closeSync = function (fd) {
    open.delete(fd);
    return realClose.call(this, fd);
};
syncBuiltinESMExports();
const snap = (rev) => ({ rev, h: 'h' + rev, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev) => ({ rev, client: 'c', seq: rev, user: 'c', ops: [], h: 'c' + rev });
const root = join(base, 'data');
const s = new FileStorage(root, { fsync: false });
await s.create('doc', snap(0));
for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
const p = join(root, 'doc', name);
fs.unlinkSync(p);
execFileSync('mkfifo', [p]);
setInterval(() => say('tick'), 20);
say('start ' + JSON.stringify(p));
const results = [];
for (let i = 0; i < 3; i++) {
    results.push(await new FileStorage(root, { fsync: false }).load('doc').then((l) => (l ? 'loaded' : 'null'), (e) => String(e && e.message)));
}
const left = [...open.values()].filter((q) => q.startsWith(root)).map((q) => q.slice(root.length));
say('done ' + JSON.stringify({ results, open: left }));
process.exit(0);
`;
interface FifoRow {
    how: string;
    p?: string;
    results?: string[];
    open?: string[];
    err?: string;
}
async function fifoChild(name: string): Promise<FifoRow> {
    const base = tempDir();
    const code = join(base, 'code');
    mkdirSync(code);
    writeFileSync(join(code, 'hooks.mjs'), CHILD_HOOKS);
    writeFileSync(join(code, 'child.mjs'), FIFO_CHILD);
    const work = join(base, 'work');
    mkdirSync(work);
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', join(code, 'hooks.mjs'), join(code, 'child.mjs'), work, name], { stdio: ['ignore', 'pipe', 'pipe'] });
        const row: FifoRow = { how: '' };
        let ticks = 0;
        let started = false;
        let stopped: string | null = null;
        let buf = '';
        let err = '';
        const stop = (how: string) => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            stopped = how;
            child.kill('SIGKILL'); // the child this test started, by its pid
        };
        // a guard for the child's start (the sources taken in, the document made): no case begins in a minute
        const start = setTimeout(() => stop('no start'), 60_000);
        let guard: NodeJS.Timeout | undefined;
        child.stderr.on('data', (d) => (err += String(d)));
        child.stdout.on('data', (d) => {
            buf += String(d);
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                if (line === 'tick') ticks++;
                else if (line.startsWith('start ')) {
                    started = true;
                    row.p = JSON.parse(line.slice(6)) as string;
                    ticks = 0;
                    clearTimeout(start);
                    // what tells a stopped thread is the heartbeat since the loads began
                    guard = setTimeout(() => stop(ticks > 10 ? 'pending' : 'hung'), 3000);
                } else if (line.startsWith('done ')) {
                    clearTimeout(guard);
                    Object.assign(row, { how: 'ended' }, JSON.parse(line.slice(5)) as FifoRow);
                }
            }
        });
        child.on('exit', (code, signal) => {
            clearTimeout(start);
            clearTimeout(guard);
            if (row.how === '') {
                row.how = stopped ?? `exited ${code ?? signal}${started ? '' : ' before it began'}`;
                row.err = err.split('\n').filter((l) => /Error/.test(l)).slice(0, 1).join('').slice(0, 300);
            }
            resolve(row);
        });
    });
}

describe('R15SA-5, R15SB-5 / REQ-S39 point 1, REQ-S157, REQ-S140: every close (mutants MA1, SM2, MA17 to MA19, SM11, SM12, SM14)', () => {
    async function made(): Promise<{ root: string; dir: string; s: FileStorage }> {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
        return { root, dir: join(root, 'doc'), s };
    }

    for (const name of ['snapshot.json', 'log.jsonl'] as const) {
        it(`a directory at ${name}: every load fails and says so, and leaves no descriptor open (MA1, SM2)`, async () => {
            const { root, dir } = await made();
            const p = join(dir, name);
            unlinkSync(p);
            mkdirSync(p);
            const results: string[] = [];
            for (let i = 0; i < 3; i++) results.push(await opened(root));
            expect(results.every((r) => r.startsWith(`a directory is at ${p}`))).toBe(true);
            expect(openUnder(root)).toEqual([]);
        });
        // R17SB-5 of round 17: an open of a FIFO that waits for its other end stops this thread, and vitest with it (B's
        // SA37, SA40 hung the run); so the FIFO cases run in a child process, stopped by its pid when it does not end
        it(`a FIFO (named pipe) at ${name}, in a child process: every load fails and says so, and leaves no descriptor open; a load that never ends fails the test within some seconds (MA1, SM2, R17SB-5)`, async () => {
            const row = await fifoChild(name);
            expect(row.how).toBe('ended');
            expect(row.results).toHaveLength(3);
            expect(row.results!.every((r) => r.startsWith(`a FIFO (named pipe) is at ${row.p}`))).toBe(true);
            expect(row.open).toEqual([]);
        });
    }

    it('the close of the log at the end of a load fails: the load fails with it (MA17)', async () => {
        const { root, dir } = await made();
        const logFile = join(dir, 'log.jsonl');
        H.fail = (call, p) => (call === 'close' && p === logFile ? 'EIO' : null);
        expect(await opened(root)).toBe(`EIO: injected, close '${logFile}'`);
    });

    it('the close of the log after an append fails: the append fails with it; the line is on the disk and the next append follows it (MA18, SM11)', async () => {
        const { dir, s } = await made();
        const logFile = join(dir, 'log.jsonl');
        H.fail = (call, p) => (call === 'close' && p === logFile ? 'EIO' : null);
        expect(await outcome(s.append('doc', entry(4)))).toBe(`EIO: injected, close '${logFile}'`);
        H.fail = null;
        expect(lines(logFile)).toBe(4);
        expect(await outcome(s.append('doc', entry(5)))).toBe('resolved');
    });

    it('the close of the new log in a create fails: the create fails with it, and nothing is made beside it (MA19, SM12)', async () => {
        const { root, s } = await made();
        const logFile = join(root, 'doc2', 'log.jsonl');
        H.fail = (call, p) => (call === 'close' && p === logFile ? 'EIO' : null);
        expect(await outcome(s.create('doc2', snap(0)))).toBe(`EIO: injected, close '${logFile}'`);
        H.fail = null;
        expect(await opened(root, 'doc2')).toBe('null');
        expect(await outcome(s.create('doc2', snap(0)))).toBe('resolved');
    });

    it('a snapshot refused after its rename (the look fails), whose close of the log fails too: refused, and nobody is told of the close (SM14)', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        const snapFile = join(root, 'doc', 'snapshot.json');
        const logFile = join(root, 'doc', 'log.jsonl');
        let renamed = false;
        H.fail = (call, p) => {
            if (call === 'renamed' && p === snapFile) renamed = true;
            else if (renamed && call === 'stat' && p === snapFile) return 'EIO';
            else if (call === 'close' && p === logFile) return 'EIO';
            return null;
        };
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toBe(`EIO: injected, stat '${snapFile}'`);
        H.fail = null;
        expect(told).toEqual([]);
    });

    it('found while checking every close: a log changed behind the storage, whose close then fails: the append fails with the refusal, with its mark (R16SA-3, R16SB-2, REQ-S174: the close\'s error was thrown before), and the refusal is kept (REQ-S52)', async () => {
        const { dir, s } = await made();
        const logFile = join(dir, 'log.jsonl');
        writeFileSync(logFile, `${readFileSync(logFile, 'utf8')}{"rev":4}\n`);
        H.fail = (call, p) => (call === 'close' && p === logFile ? 'EIO' : null);
        expect(await outcome(s.append('doc', entry(4)))).toMatch(/^\(reload\) the log of doc was changed by somebody else: it has \d+ bytes/);
        H.fail = null;
        expect(await outcome(s.append('doc', entry(4)))).toMatch(/^\(reload\) the log of doc was changed .*\(no write is taken before the document is loaded again\)$/);
    });
});

describe('QA3 / REQ-S157 point 3, REQ-S148: an open that fails with another error than ELOOP where a symbolic link is', () => {
    for (const name of ['snapshot.json', 'log.jsonl'] as const) {
        it(`EMFILE on the open of ${name}, a link to a regular file there: the message of a link (it is not followed)`, async () => {
            const root = join(tempDir(), 'data');
            const s = new FileStorage(root, { fsync: false });
            await s.create('doc', snap(0));
            await s.append('doc', entry(1));
            const p = join(root, 'doc', name);
            renameSync(p, `${p}.real`);
            symlinkSync(`${name}.real`, p);
            H.fail = (call, at) => (call === 'open' && at === p ? 'EMFILE' : null);
            const what = name === 'snapshot.json' ? 'the snapshot of doc' : 'the log of doc';
            expect(await opened(root)).toBe(`a symbolic link is at ${p}, ${what}: it is not followed, and the document is not loaded (REQ-S148, LIM-114)`);
        });
    }
});

describe('MA12 / REQ-S139, REQ-S140, REQ-S149 point 4: "could not be shortened" and "was shortened, but not looked at" are two causes', () => {
    it('both are told between two loads', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
        const dir = join(root, 'doc');
        const logFile = join(dir, 'log.jsonl');
        H.fail = (call, p) => (call === 'open' && p === `${logFile}.tmp` ? 'EIO' : null);
        expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
        H.fail = null;
        for (let r = 4; r <= 6; r++) await s.append('doc', entry(r));
        let renamed = false;
        H.fail = (call, p) => {
            if (call === 'renamed' && p === logFile) renamed = true;
            else if (renamed && call === 'stat' && p === logFile) return 'EIO';
            return null;
        };
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        H.fail = null;
        expect(told.map((m) => (/could not be shortened/.test(m) ? 'not shortened' : /was shortened .*could not be looked at/.test(m) ? 'shortened, not looked at' : m))).toEqual(['not shortened', 'shortened, not looked at']);
    });
});

describe('QA1 of round 15 / REQ-S140, REQ-S139: the bound a failed shortening sets goes with the record', () => {
    it('a document forgotten (maxRemembered) and read again before its next snapshot: the shortening is tried again, and its cause is not told again', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        // a line of the log is 60 bytes: four of them are above 150, and the bound after a failure is 240 + 150
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 150, keepTail: 1, maxRemembered: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 4; r++) await s.append('doc', entry(r));
        const copy = join(root, 'doc', 'log.jsonl.tmp');
        let tries = 0;
        H.fail = (call, p) => (call === 'open' && p === copy ? (tries++, 'EIO') : null);
        expect(await outcome(s.saveSnapshot('doc', snap(2)))).toBe('resolved');
        expect(tries).toBe(1);
        // within the bound (300 bytes): not tried
        await s.append('doc', entry(5));
        expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
        expect(tries).toBe(1);
        // forgotten, and read again by the next write: no bound
        await s.create('other', snap(0));
        await s.append('doc', entry(6));
        expect(await outcome(s.saveSnapshot('doc', snap(4)))).toBe('resolved');
        H.fail = null;
        expect(tries).toBe(2);
        expect(told).toHaveLength(1);
    });
});

describe('R15SB-5 (SMA1 to SMA5) / REQ-S158: each option is read once, when the storage is made', () => {
    it('a storage that shortens its log, reads it in pieces and forgets documents: no option is read after it was made', async () => {
        const root = join(tempDir(), 'data');
        const reads = new Map<string, number>();
        const given = { fsync: false, compactAboveBytes: 0, keepTail: 1, keepTailBytes: 1 << 20, chunkBytes: 7, maxRemembered: 1, onNotice: () => {} };
        const opts = new Proxy(given, {
            get(t, k, r) {
                if (typeof k === 'string') reads.set(k, (reads.get(k) ?? 0) + 1);
                return Reflect.get(t, k, r) as unknown;
            },
        });
        const s = new FileStorage(root, opts);
        const once = Object.fromEntries([...reads].sort());
        await s.create('doc', snap(0));
        for (let r = 1; r <= 4; r++) await s.append('doc', entry(r));
        await s.saveSnapshot('doc', snap(3));
        await s.load('doc');
        await s.create('other', snap(0));
        await s.append('doc', entry(5));
        expect(await opened(root)).toBe('snapshot 3 | 3 | 4,5');
        expect(Object.fromEntries([...reads].sort())).toEqual(once);
        expect(once).toEqual({ chunkBytes: 1, compactAboveBytes: 1, fsync: 1, keepTail: 1, keepTailBytes: 1, maxRemembered: 1, onNotice: 1 });
    });
});

describe('R15SB-3 / REQ-S24, 06 §5, LIM-100: MemoryStorage takes the protocol\'s document ids, FileStorage those of its grammar', () => {
    const calls: [string, (s: FileStorage | MemoryStorage, unit: string) => Promise<unknown>][] = [
        ['load', (s, u) => s.load(u)],
        ['create', (s, u) => s.create(u, snap(0))],
        ['append', (s, u) => s.append(u, entry(1))],
        ['saveSnapshot', (s, u) => s.saveSnapshot(u, snap(0))],
        // the id is looked at before the arguments, in both
        ['create with no snapshot', (s, u) => s.create(u, null as unknown as StoredSnapshot)],
    ];
    // no id of the protocol (05 isId: a string of 1 to 128 characters), so none a hub hands a storage
    const notIds: [string, unknown][] = [
        ['empty', ''], ['129 characters', 'x'.repeat(129)],
        ['a number', 5], ['null', null], ['undefined', undefined], ['an object that says ok', { toString: () => 'ok' }],
    ];
    for (const [label, unit] of notIds) {
        it(`${label}, no id of the protocol: every method of both throws "invalid document id"`, async () => {
            const root = join(tempDir(), 'data');
            const both = { file: new FileStorage(root, { fsync: false }), memory: new MemoryStorage() };
            const rows: string[] = [];
            for (const [kind, s] of Object.entries(both)) for (const [name, call] of calls) rows.push(`${kind} ${name}: ${await outcome(call(s, unit as string))}`);
            expect(rows).toEqual(Object.keys(both).flatMap((kind) => calls.map(([name]) => `${kind} ${name}: invalid document id`)));
        });
    }

    // ids of the protocol outside REQ-S24's grammar: FileStorage has no directory name for them, MemoryStorage keeps them
    // as any other (LIM-100: the tests over it reach every id a session may send)
    const protocolOnly: [string, string][] = [
        ['a/b', 'a/b'], ['../x', '../x'], ['a space', 'sp ace'], ['é', 'é'],
        // in the grammar, but its directory's name would be 256 characters long
        ['128 capital letters', 'A'.repeat(128)],
        // the unit of the largest honest hello (hub.protocol.r8.test.ts, R8P-B7)
        ['128 control characters', '\u0001'.repeat(128)],
    ];
    for (const [label, unit] of protocolOnly) {
        it(`${label}, an id of the protocol outside the grammar: every method of FileStorage throws "invalid document id", MemoryStorage stores it`, async () => {
            const file = new FileStorage(join(tempDir(), 'data'), { fsync: false });
            const rows: string[] = [];
            for (const [name, call] of calls) rows.push(`${name}: ${await outcome(call(file, unit))}`);
            expect(rows).toEqual(calls.map(([name]) => `${name}: invalid document id`));
            const memory = new MemoryStorage();
            const life = [await memory.load(unit).then((l) => String(l))];
            life.push(await outcome(memory.create(unit, null as unknown as StoredSnapshot)));
            life.push(await outcome(memory.create(unit, snap(0))), await outcome(memory.create(unit, snap(0))));
            life.push(await outcome(memory.append(unit, entry(1))), await outcome(memory.saveSnapshot(unit, snap(1))));
            life.push(await memory.load(unit).then((l) => (l ? `snapshot ${l.snapshot.rev} | ${l.tail.map((e) => e.rev).join(',')} | ${l.entries.map((e) => e.rev).join(',')}` : 'null')));
            expect(life).toEqual(['null', `snapshot of ${unit} has no valid revision: undefined`, 'resolved', `document ${unit} exists`, 'resolved', 'resolved', 'snapshot 1 | 1 | ']);
            // another id of the protocol is another document
            expect(await memory.load(`${unit.slice(0, -1)}!`)).toBe(null);
        });
    }

    it('ids in the grammar, some of them special to an object or a file system: both hand out the same', async () => {
        const ids = ['__proto__', 'constructor', 'toString', '.', '..', '...', 'a'.repeat(128), `${'z'.repeat(127)}Z`, 'Doc_1.x-2', 'CON'];
        const root = join(tempDir(), 'data');
        const both = { file: new FileStorage(root, { fsync: false }), memory: new MemoryStorage() };
        const seen: Record<string, string[]> = { file: [], memory: [] };
        for (const [kind, s] of Object.entries(both)) {
            for (const id of ids) {
                const row = [await outcome(s.create(id, snap(0))), await outcome(s.create(id, snap(0)))];
                for (let r = 1; r <= 3; r++) row.push(await outcome(s.append(id, entry(r))));
                row.push(await outcome(s.saveSnapshot(id, snap(2))));
                row.push(await s.load(id).then((l) => (l ? `snapshot ${l.snapshot.rev} | ${l.tail.map((e) => e.rev).join(',')} | ${l.entries.map((e) => e.rev).join(',')}` : 'null')));
                seen[kind]!.push(`${id}: ${row.join(' ; ')}`);
            }
        }
        expect(seen.memory).toEqual(seen.file);
        expect(seen.file![0]).toBe('__proto__: resolved ; document __proto__ exists ; resolved ; resolved ; resolved ; resolved ; snapshot 2 | 1,2 | 3');
    });
});
