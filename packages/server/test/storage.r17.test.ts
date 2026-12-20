/**
 * Round 17 of the storage review (06 REQ-S174, REQ-S27 step 3, REQ-S37, REQ-S113, REQ-S137, REQ-S157; 10 LIM-151, LIM-171;
 * findings R17SA-1, R17SA-2, R17SB-1, R17SB-2, R17SB-3; A's doubt QA2).
 *
 * - R17SA-1 (REQ-S174 point 3, LIM-151, LIM-171): what the operator is promised about the two notices a load makes after
 *   it did something (a missing log made again; a log that ends before its snapshot set aside). As properties: one fault
 *   at any call of such a load (before the call, or after a call that was made), and then the loads a room makes with no
 *   fault, tell the operator, except the one single event LIM-171 names; a process that dies after any call of it (the
 *   tree copied at that instant, 09 §1.3 `whole`, as A's probe did) loses the notice only at the cuts LIM-171 names.
 * - R17SA-2 (REQ-S37): a second name of the log itself (a real hard link) at the name it is set aside to.
 * - R17SB-1 (REQ-S174 point 1): an open that fails, and the look at its name after it that fails too.
 * - R17SB-2 (REQ-S174 point 2): the undo goes by path in the root, looked at first, and by which file it is (the killers
 *   of B's SA19 to SA24, as B's k17, k17b, k17c did them).
 * - R17SB-3 (REQ-S39 point 1, REQ-S174 point 2): no descriptor number is closed twice; the fault layer here (and the one of
 *   `storage.r16.test.ts`) notes a close of a number that is not open.
 * - QA2 of round 17: an onNotice that calls the storage (which §6 forbids) is named as that.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage } from '../src/index';

/**
 * The file system's calls, each seen before it is made (`at`) and after (`after`): `hook` returns a code to throw then,
 * or null. `at`: nothing was done. `after`: the call was made and reports an error all the same (an open that made a file
 * lets go of its descriptor first; a close let go of it; a rename or an unlink was made). `paths`: the descriptors open
 * now, by the path they were opened at. `twice`: a close of a number that is not open (closed already: R17SB-3). `real`:
 * the calls themselves, for the test's own looks.
 */
const H = vi.hoisted(() => ({
    hook: null as null | ((when: 'at' | 'after', call: string, path: string, creates: boolean) => string | null),
    paths: new Map<number, string>(),
    twice: [] as string[],
    real: null as null | typeof import('node:fs'),
}));
vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>();
    H.real = fs;
    const fail = (code: string | null, when: string, call: string, p: string) => {
        if (code) throw Object.assign(new Error(`${code}: injected ${when} ${call} '${p}'`), { code });
    };
    const around = <T>(call: string, p: string, made: () => T, creates = false, undo?: (x: T) => void): T => {
        fail(H.hook?.('at', call, p, creates) ?? null, 'at', call, p);
        const x = made();
        const code = H.hook?.('after', call, p, creates) ?? null;
        if (code) {
            undo?.(x);
            fail(code, 'after', call, p);
        }
        return x;
    };
    const pathOf = (fd: number) => H.paths.get(fd) ?? `(fd ${fd})`;
    return {
        ...fs,
        openSync: ((p: string, f?: number, m?: unknown) => {
            const creates = typeof f === 'number' && (f & fs.constants.O_CREAT) !== 0;
            const fd = around('open', String(p), () => (fs.openSync as (...a: unknown[]) => number)(p, f, m), creates, (x) => fs.closeSync(x));
            H.paths.set(fd, String(p));
            return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
            // a second close is not made (it could close a file somebody else in the process opened since): it fails as
            // a close of a free number does
            if (!H.paths.has(fd)) {
                H.twice.push(`${fd}`);
                throw Object.assign(new Error(`EBADF: bad file descriptor, close (${fd}: closed already, the fault layer)`), { code: 'EBADF' });
            }
            const p = pathOf(fd);
            H.paths.delete(fd);
            around('close', p, () => fs.closeSync(fd));
        }) as typeof fs.closeSync,
        writeSync: ((fd: number, ...rest: unknown[]) => around('write', pathOf(fd), () => (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest))) as typeof fs.writeSync,
        fsyncSync: ((fd: number) => around('fsync', pathOf(fd), () => fs.fsyncSync(fd))) as typeof fs.fsyncSync,
        fstatSync: ((fd: number, o?: unknown) => around('fstat', pathOf(fd), () => (fs.fstatSync as (...a: unknown[]) => unknown)(fd, o))) as typeof fs.fstatSync,
        readSync: ((fd: number, ...rest: unknown[]) => around('read', pathOf(fd), () => (fs.readSync as (...a: unknown[]) => number)(fd, ...rest))) as typeof fs.readSync,
        readFileSync: ((p: unknown, o?: unknown) => around('readFile', typeof p === 'number' ? pathOf(p) : String(p), () => (fs.readFileSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.readFileSync,
        ftruncateSync: ((fd: number, n?: number) => around('ftruncate', pathOf(fd), () => fs.ftruncateSync(fd, n))) as typeof fs.ftruncateSync,
        renameSync: ((from: string, to: string) => around('rename', String(to), () => fs.renameSync(from, to))) as typeof fs.renameSync,
        unlinkSync: ((p: string) => around('unlink', String(p), () => fs.unlinkSync(p))) as typeof fs.unlinkSync,
        linkSync: ((from: string, to: string) => around('link', String(to), () => fs.linkSync(from, to))) as typeof fs.linkSync,
        statSync: ((p: string, o?: unknown) => around('stat', String(p), () => (fs.statSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.statSync,
        lstatSync: ((p: string, o?: unknown) => around('lstat', String(p), () => (fs.lstatSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.lstatSync,
        mkdirSync: ((p: string, o?: unknown) => around('mkdir', String(p), () => (fs.mkdirSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.mkdirSync,
    };
});

const dirs: string[] = [];
afterEach(() => {
    H.hook = null;
    H.twice = [];
    // the hard links and the trees copied here go with their directories
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r17-')));
    dirs.push(dir);
    return dir;
}

const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, who = 'c'): Entry => ({ rev, client: who, seq: rev, user: who, ops: [], h: `${who}${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error & { reload?: unknown }) => `${e.reload === true ? '(reload) ' : ''}${e.message}`);
const openUnder = (root: string): string[] => [...H.paths.values()].filter((p) => p.startsWith(root));

/**
 * A document `doc` at 0, appended 1 to 3, under a root of its own; `kind`: its log removed (`missing`), or cut to 1..2 with
 * the snapshot at 3 put back (`aside`, REQ-S37), or as it is. `old`: the bytes of the log as the load finds it.
 */
async function made(kind: 'missing' | 'aside' | 'none', fsync = false) {
    const top = tempDir();
    const root = join(top, 'data');
    const s = new FileStorage(root, { fsync: false });
    await s.create('doc', snap(0));
    for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
    const dir = join(root, 'doc');
    const log = join(dir, 'log.jsonl');
    if (kind === 'missing') unlinkSync(log);
    if (kind === 'aside') {
        writeFileSync(log, readFileSync(log, 'utf8').split('\n').slice(0, 2).map((l) => `${l}\n`).join(''));
        writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snap(3)));
    }
    const old = kind === 'missing' ? '' : readFileSync(log, 'utf8');
    return { top, root, dir, log, aside: `${log}.before-3`, old, fsync };
}
type Made = Awaited<ReturnType<typeof made>>;

const MISSING = /^no log next to the snapshot at revision (\d+); a new one starts at the snapshot/;
const MOVED = /it is moved to (\S+) and a new log starts at the snapshot$/;

/**
 * A storage on `root` whose notices go to `told`; each notice is checked against the disk when it is told (`lies`): a log
 * said to be moved to a name holds the old bytes there and an empty log is at its own name; a new log said to start at the
 * snapshot is there, empty.
 */
function storage(m: Made, root: string, told: string[], lies: string[], notice?: () => void): FileStorage {
    return new FileStorage(root, {
        fsync: m.fsync,
        onNotice: (_u, msg) => {
            const fs = H.real!;
            told.push(msg);
            const log = join(root, 'doc', 'log.jsonl');
            const empty = fs.lstatSync(log, { throwIfNoEntry: false })?.size === 0;
            const moved = MOVED.exec(msg)?.[1];
            if (moved !== undefined && !(empty && fs.existsSync(moved) && fs.readFileSync(moved, 'utf8') === m.old)) lies.push(msg);
            if (MISSING.test(msg) && !empty) lies.push(msg);
            notice?.();
        },
    });
}

/** a path under the root of `m`, as the tables show it */
const shown = (m: Made, path: string): string => (path === m.root ? '(root)' : path.slice(m.root.length + 1));

/** the calls a load of `m` makes under its root, in order */
async function callsOf(m: Made): Promise<{ call: string; path: string; creates: boolean }[]> {
    const calls: { call: string; path: string; creates: boolean }[] = [];
    H.hook = null;
    const told: string[] = [];
    const lies: string[] = [];
    // made before the calls are counted: those of the load only
    const s = storage(m, m.root, told, lies);
    H.hook = (when, call, path, creates) => {
        if (when === 'at' && path.startsWith(m.root)) calls.push({ call, path: shown(m, path), creates });
        return null;
    };
    expect(await outcome(s.load('doc'))).toBe('resolved');
    H.hook = null;
    expect([told.length, lies]).toEqual([1, []]);
    return calls;
}

interface Run {
    first: string;
    then: string[];
    told: string[];
    lies: string[];
    open: string[];
    twice: string[];
}

/**
 * A load of `m` with `hook` (or, with `cut`, a load that runs whole while its tree is copied right after the `cut`th call
 * under the root: what a process killed then leaves, 09 §1.3 `whole`), then two loads by storages with no fault, as a
 * room's next hellos make them (on the copy, for a cut). What the operator was told over all of them.
 */
async function history(m: Made, hook: ((when: 'at' | 'after', call: string, path: string, creates: boolean) => string | null) | null, cut?: number): Promise<Run> {
    const told: string[] = [];
    const lies: string[] = [];
    const copy = join(m.top, 'copy');
    H.twice = [];
    // made before the calls are counted (as `callsOf` counts them): those of the load only
    const s = storage(m, m.root, told, lies);
    // a cut: the tree is copied right after the `cut`th call (at the next call when that one threw), and what was told by then
    let n = 0;
    let pending = false;
    let kept = -1;
    const copyNow = () => {
        pending = false;
        kept = told.length;
        H.real!.cpSync(m.root, copy, { recursive: true });
    };
    H.hook =
        cut === undefined
            ? hook
            : (when, _call, path) => {
                  if (!path.startsWith(m.root)) return null;
                  if (when === 'at') {
                      if (pending) copyNow();
                      if (n++ === cut) pending = true;
                  } else if (pending) copyNow();
                  return null;
              };
    const first = await outcome(s.load('doc'));
    H.hook = null;
    if (pending) copyNow();
    // a process that died at the cut told only what it told before it
    if (cut !== undefined) told.length = kept;
    const root = cut === undefined ? m.root : copy;
    const then: string[] = [];
    for (let i = 0; i < 2; i++) then.push(await outcome(storage(m, root, told, lies).load('doc')));
    return { first, then, told, lies, open: openUnder(m.top), twice: [...H.twice] };
}

/** one fault: the `k`th call under the root (counted as `callsOf` counts them), `when`, with `code` */
function the(m: Made, k: number, when: 'at' | 'after', code = 'EIO') {
    let n = 0;
    return (w: 'at' | 'after', _call: string, path: string): string | null => {
        if (!path.startsWith(m.root)) return null;
        if (w === 'at') n++;
        return w === when && n - 1 === k ? code : null;
    };
}

describe('R17SA-1 / REQ-S174 point 3, REQ-S27 step 3, REQ-S37, LIM-151, LIM-171: one fault between what a load does and the notice of it', () => {
    const once = (m: Made, when: 'at' | 'after', call: string, path: string, creates?: boolean) => {
        let done = false;
        return (w: 'at' | 'after', c: string, p: string, x: boolean): string | null => {
            if (done || w !== when || c !== call || p !== path || (creates !== undefined && x !== creates)) return null;
            done = true;
            return 'EIO';
        };
    };

    it('(a) a missing log made again, the fstat of the new log fails once: the operator is told, once, and the next load loads it', async () => {
        const m = await made('missing');
        const r = await history(m, once(m, 'at', 'fstat', m.log));
        expect(r).toEqual({ first: `EIO: injected at fstat '${m.log}'`, then: ['resolved', 'resolved'], told: [expect.stringMatching(MISSING)], lies: [], open: [], twice: [] });
    });

    it('(d) a log set aside, the look at its new name right after the rename fails once: the log is put back, and the next load sets it aside and tells', async () => {
        const m = await made('aside');
        const r = await history(m, once(m, 'at', 'stat', m.aside));
        expect(r).toEqual({ first: `EIO: injected at stat '${m.aside}'`, then: ['resolved', 'resolved'], told: [expect.stringMatching(MOVED)], lies: [], open: [], twice: [] });
        expect(MOVED.exec(r.told[0]!)?.[1]).toBe(m.aside);
    });

    it('(e) a log set aside, the rename reports an error after it was made (a file system that sent it again): the load goes on as after a rename (not REQ-S97\'s message), and the operator is told where the log is, and of the error', async () => {
        const m = await made('aside');
        const r = await history(m, once(m, 'after', 'rename', m.aside));
        expect(r).toEqual({
            first: 'resolved',
            then: ['resolved', 'resolved'],
            told: [`the log ends at revision 2 and does not reach the snapshot at 3 (it was moved although the rename reported an error: EIO: injected after rename '${m.aside}'); it is moved to ${m.aside} and a new log starts at the snapshot`],
            lies: [],
            open: [],
            twice: [],
        });
        expect(readFileSync(m.aside, 'utf8')).toBe(m.old);
    });

    it('(e) the same, and the rename really failed (the log still at its name, the name it was to go to free): the load fails with the rename\'s error and says so, nothing is told', async () => {
        const m = await made('aside');
        const r = await history(m, once(m, 'at', 'rename', m.aside));
        expect(r.first).toBe(`the log of doc ends at revision 2, before its snapshot at 3, and could not be moved to ${m.aside} (EIO: injected at rename '${m.aside}'): it is where it was, nothing is changed or told, and the document is not loaded (REQ-S37, LIM-114)`);
        expect([r.then, r.told.length, r.lies]).toEqual([['resolved', 'resolved'], 1, []]);
    });

    it('(e) the rename fails, and meanwhile a second name of the log was put at the name it was to go to (ln): no rename made all the same (the log is at its own name still); the log goes to the next name, and the operator is told where it is', async () => {
        const m = await made('aside');
        let done = false;
        const r = await history(m, (w, c, p) => {
            if (done || w !== 'at' || c !== 'rename' || p !== m.aside) return null;
            done = true;
            H.real!.linkSync(m.log, m.aside);
            return 'EIO';
        });
        expect(r).toEqual({
            first: 'resolved',
            then: ['resolved', 'resolved'],
            told: [`the log ends at revision 2 and does not reach the snapshot at 3; it is moved to ${m.aside}.1 and a new log starts at the snapshot`],
            lies: [],
            open: [],
            twice: [],
        });
        expect([readFileSync(`${m.aside}.1`, 'utf8'), readFileSync(m.aside, 'utf8'), readFileSync(m.log, 'utf8')]).toEqual([m.old, m.old, '']);
    });

    it('(f) a log set aside, the fstat of the new log fails once: there is none before the notice; the operator is told', async () => {
        const m = await made('aside');
        // the first fstat of a descriptor of the log's name after the old log was renamed away: the new log's
        let renamed = false;
        let done = false;
        const r = await history(m, (w, c, p) => {
            if (w === 'after' && c === 'rename' && p === m.aside) renamed = true;
            if (done || !renamed || w !== 'at' || c !== 'fstat' || p !== m.log) return null;
            done = true;
            return 'EIO';
        });
        expect({ ...r, told: r.told.filter((t) => MOVED.test(t)).length }).toEqual({ first: `EIO: injected at fstat '${m.log}'`, then: ['resolved', 'resolved'], told: 1, lies: [], open: [], twice: [] });
    });

    for (const kind of ['missing', 'aside'] as const) {
        it(`${kind}: one fault at any call of the load (before it, or after a call that was made), then two loads with no fault: the operator is told, every notice is true when told, the third load resolves; LIM-171 names the one exception (a create of the new log that reports an error after it was made)`, async () => {
            const m0 = await made(kind, true);
            const calls = await callsOf(m0);
            const lost: string[] = [];
            const bad: string[] = [];
            for (let k = 0; k < calls.length; k++) {
                const c = calls[k]!;
                const modes: ('at' | 'after')[] = ['at'];
                if ((c.call === 'open' && c.creates) || c.call === 'rename' || c.call === 'unlink' || c.call === 'link' || c.call === 'close') modes.push('after');
                for (const when of modes) {
                    const m = await made(kind, true);
                    const r = await history(m, the(m, k, when));
                    const name = `${k} ${when} ${c.call} ${c.path}`;
                    const tellsIt = r.told.some((t) => (kind === 'missing' ? MISSING.test(t) : MOVED.test(t)));
                    if (!tellsIt) lost.push(name);
                    if (r.lies.length > 0 || r.then[1] !== 'resolved' || r.open.length > 0 || r.twice.length > 0) bad.push(`${name}: ${JSON.stringify(r)}`);
                }
            }
            expect(bad).toEqual([]);
            const create = calls.findIndex((c) => c.call === 'open' && c.creates && c.path === 'doc/log.jsonl');
            expect(lost).toEqual([`${create} after open doc/log.jsonl`]);
        });

        it(`${kind}: a process that dies after any call of the load (its tree copied then, 09 §1.3 whole), and two loads of what it left: the operator is told, except at the cuts LIM-171 names`, async () => {
            const m0 = await made(kind, true);
            const calls = await callsOf(m0);
            const rows: string[] = [];
            for (let k = 0; k < calls.length; k++) {
                const m = await made(kind, true);
                const r = await history(m, null, k);
                expect([r.lies, r.then[1]]).toEqual([[], 'resolved']);
                const how = r.told.some((t) => (kind === 'missing' ? MISSING.test(t) : MOVED.test(t))) ? 'told' : r.told.some((t) => MISSING.test(t)) ? 'told no log, not where it is' : 'not told';
                if (how !== 'told') rows.push(`${calls[k]!.call} ${calls[k]!.path}: ${how}`);
            }
            // the cuts after the create of the new log: nothing between it and the notice; set aside, the cuts after the
            // rename and the looks at its name: the next load finds no log, and says so
            expect(rows).toEqual(
                kind === 'missing'
                    ? ['open doc/log.jsonl: not told']
                    : ['rename doc/log.jsonl.before-3: told no log, not where it is', 'stat (root): told no log, not where it is', 'stat doc/log.jsonl.before-3: told no log, not where it is', 'open doc/log.jsonl: not told'],
            );
        });
    }

    it('LIM-151 (3): a notice that throws, and the look at the new log (its fstat) in the undo that fails: the new log is not taken away (which file it is is not known), the old log is not put back over it (B\'s SA20 of round 17)', async () => {
        for (const kind of ['missing', 'aside'] as const) {
            const m = await made(kind);
            const told: string[] = [];
            const lies: string[] = [];
            let threw = false;
            H.hook = (w, c, p) => (threw && w === 'at' && c === 'fstat' && p === m.log ? 'EIO' : null);
            const s = storage(m, m.root, told, lies, () => {
                threw = true;
                throw new Error('the logger is down');
            });
            expect(await outcome(s.load('doc'))).toBe('the logger is down');
            H.hook = null;
            expect([readFileSync(m.log, 'utf8'), kind === 'aside' ? readFileSync(m.aside, 'utf8') : '', openUnder(m.top)]).toEqual(['', kind === 'aside' ? m.old : '', []]);
        }
    });
});

describe('R17SA-2 / REQ-S37: a second name of the log itself (a hard link) at the name it is set aside to', () => {
    for (const how of ['put back as a hard link (ln log.jsonl.before-3 log.jsonl)', 'a hard link made beforehand (ln log.jsonl log.jsonl.before-3)'] as const) {
        it(`${how}: the log goes to the next name, the operator is told where it is, and every load after resolves`, async () => {
            const m = await made('aside');
            const told: string[] = [];
            const lies: string[] = [];
            if (how.startsWith('put back')) {
                // as A's probe: set aside once, then the operator puts the old log back with ln, keeping the set-aside name
                expect(await outcome(storage(m, m.root, told, lies).load('doc'))).toBe('resolved');
                unlinkSync(m.log);
                linkSync(m.aside, m.log);
            } else linkSync(m.log, m.aside);
            const before = told.length;
            const s = storage(m, m.root, told, lies);
            const out = [await outcome(s.load('doc')), await outcome(s.load('doc')), await outcome(s.load('doc'))];
            expect({ out, told: told.slice(before), lies, names: readdirSync(m.dir).sort() }).toEqual({
                out: ['resolved', 'resolved', 'resolved'],
                told: [`the log ends at revision 2 and does not reach the snapshot at 3; it is moved to ${m.aside}.1 and a new log starts at the snapshot`],
                lies: [],
                names: ['log.jsonl', 'log.jsonl.before-3', 'log.jsonl.before-3.1', 'snapshot.json'],
            });
            // the operator's name is left as it is: both names hold the old log
            expect([readFileSync(m.aside, 'utf8'), readFileSync(`${m.aside}.1`, 'utf8'), readFileSync(m.log, 'utf8')]).toEqual([m.old, m.old, '']);
        });
    }

    it('a hard link to the log at every name, or a directory: the load fails and says so before anything is changed; nobody is told', async () => {
        const m = await made('aside');
        linkSync(m.log, m.aside);
        for (let i = 1; i < 16; i++) {
            if (i % 2 === 0) mkdirSync(`${m.aside}.${i}`);
            else linkSync(m.log, `${m.aside}.${i}`);
        }
        const told: string[] = [];
        const lies: string[] = [];
        expect(await outcome(storage(m, m.root, told, lies).load('doc'))).toBe(
            `a directory, or another name of this very log (a hard link), is at ${m.aside} and at each of .1 to .15 after it, the names the log of doc, which ends before its snapshot, is set aside to: none is taken away, the log is not set aside, and the document is not loaded (REQ-S37, REQ-S157)`,
        );
        expect([told, readFileSync(m.log, 'utf8')]).toEqual([[], m.old]);
    });
});

describe('R17SB-1 / REQ-S174 point 1: an open that fails, and the look at its name after it (lstat) that fails too: the call ends with the open\'s failure', () => {
    /** the first open of `path` fails with `open`, every lstat of it after that with `look` */
    const arm = (path: string, open: string, look: string) => {
        let failed = false;
        H.hook = (w, c, p) => {
            if (w !== 'at' || p !== path) return null;
            if (c === 'open' && !failed) {
                failed = true;
                return open;
            }
            return failed && c === 'lstat' ? look : null;
        };
    };

    it('a load (openHere, the snapshot): its open fails with EMFILE, the look with EIO: the load fails with EMFILE', async () => {
        const m = await made('none');
        const snapshot = join(m.dir, 'snapshot.json');
        arm(snapshot, 'EMFILE', 'EIO');
        expect(await outcome(new FileStorage(m.root, { fsync: false }).load('doc'))).toBe(`EMFILE: injected at open '${snapshot}'`);
    });

    it('an append (open(), the log): its open fails with EIO, the look with EACCES: the append fails with EIO, without the mark, and the next append is taken', async () => {
        const m = await made('none');
        const s = new FileStorage(m.root, { fsync: false });
        await s.load('doc');
        arm(m.log, 'EIO', 'EACCES');
        expect(await outcome(s.append('doc', entry(4)))).toBe(`EIO: injected at open '${m.log}'`);
        H.hook = null;
        expect(await outcome(s.append('doc', entry(4)))).toBe('resolved');
    });

    it('a create (the new log): its open fails with EMFILE, the look with EIO: the create fails with EMFILE', async () => {
        const m = await made('none');
        const log = join(m.root, 'other', 'log.jsonl');
        arm(log, 'EMFILE', 'EIO');
        expect(await outcome(new FileStorage(m.root, { fsync: false }).create('other', snap(0)))).toBe(`EMFILE: injected at open '${log}'`);
    });
});

describe('R17SB-2 / REQ-S174 point 2, REQ-S90, REQ-S97: the undo goes by path in the root, looked at first, and by which file it is (B\'s SA19 to SA24)', () => {
    const fails = (message: string) => () => {
        throw new Error(message);
    };

    it('A (SA19): set aside, and the new log cannot be made because a file was put at its name meanwhile: the load fails, that file is neither replaced nor taken away, the old log stays set aside, nobody is told', async () => {
        const m = await made('aside');
        H.hook = (w, c, p, creates) => {
            if (w === 'at' && c === 'open' && creates && p === m.log) H.real!.writeFileSync(m.log, 'FOREIGN\n');
            return null;
        };
        const told: string[] = [];
        const lies: string[] = [];
        expect(await outcome(storage(m, m.root, told, lies).load('doc'))).toMatch(/^the log of doc is at \S+ after all/);
        expect([readFileSync(m.log, 'utf8'), readFileSync(m.aside, 'utf8'), told]).toEqual(['FOREIGN\n', m.old, []]);
    });

    it('C0: the notice puts a symbolic link to the very root at its path, then throws: the root is the same directory, and the undo is whole', async () => {
        const m = await made('aside');
        const moved = join(m.top, 'moved');
        const s = storage(m, m.root, [], [], () => {
            renameSync(m.root, moved);
            symlinkSync(moved, m.root);
            throw new Error('the notice throws');
        });
        expect(await outcome(s.load('doc'))).toBe('the notice throws');
        expect([readFileSync(join(moved, 'doc', 'log.jsonl'), 'utf8'), existsSync(join(moved, 'doc', 'log.jsonl.before-3'))]).toEqual([m.old, false]);
    });

    for (const kind of ['aside', 'missing'] as const) {
        it(`${kind === 'aside' ? 'C (SA21)' : 'F (SA24)'}: the notice puts another directory at the root's path, whose log is a second name of the new log, then throws: nothing is taken away in it`, async () => {
            const m = await made(kind);
            const s = storage(m, m.root, [], [], () => {
                renameSync(m.root, join(m.top, 'moved'));
                mkdirSync(m.dir, { recursive: true });
                linkSync(join(m.top, 'moved', 'doc', 'log.jsonl'), m.log);
                throw new Error('the notice throws');
            });
            expect(await outcome(s.load('doc'))).toBe('the notice throws');
            expect(readdirSync(m.dir)).toEqual(['log.jsonl']);
        });
    }

    it('D (SA22): the notice puts another file at the name the log was set aside to, then throws: that file is not put at the log\'s name', async () => {
        const m = await made('aside');
        const s = storage(m, m.root, [], [], () => {
            unlinkSync(m.aside);
            writeFileSync(m.aside, 'FOREIGN\n');
            throw new Error('the notice throws');
        });
        expect(await outcome(s.load('doc'))).toBe('the notice throws');
        expect([existsSync(m.log), readFileSync(m.aside, 'utf8')]).toEqual([false, 'FOREIGN\n']);
    });

    it('E (SA23): a missing log made again; the notice puts another file at the log\'s name, then throws: that file is not taken away', async () => {
        const m = await made('missing');
        const s = storage(m, m.root, [], [], () => {
            unlinkSync(m.log);
            writeFileSync(m.log, 'ANOTHER\n');
            throw new Error('the notice throws');
        });
        expect(await outcome(s.load('doc'))).toBe('the notice throws');
        expect(readFileSync(m.log, 'utf8')).toBe('ANOTHER\n');
    });

    it('the notice throws with nothing changed: the undo is whole (the new log taken away; set aside, the old log back at its name), and the next load tells again', async () => {
        for (const kind of ['missing', 'aside'] as const) {
            const m = await made(kind);
            const told: string[] = [];
            const lies: string[] = [];
            let down = true;
            const s = storage(m, m.root, told, lies, () => {
                if (down) throw new Error('the logger is down');
            });
            expect(await outcome(s.load('doc'))).toBe('the logger is down');
            expect(readdirSync(m.dir).sort()).toEqual(kind === 'missing' ? ['snapshot.json'] : ['log.jsonl', 'snapshot.json']);
            down = false;
            expect([await outcome(s.load('doc')), told.length, lies, openUnder(m.top)]).toEqual(['resolved', 2, [], []]);
        }
    });

    it('the fault layer sees the undo\'s steps fail in turn: whatever fails, the load fails with what the notice threw, and no number is closed twice', async () => {
        for (const kind of ['missing', 'aside'] as const) {
            for (const call of ['stat', 'lstat', 'fstat', 'unlink', 'rename'] as const) {
                const m = await made(kind);
                let threw = false;
                H.twice = [];
                H.hook = (w, c, p) => (threw && w === 'at' && c === call && p.startsWith(m.root) ? 'EIO' : null);
                const s = storage(m, m.root, [], [], () => {
                    threw = true;
                    fails('the logger is down')();
                });
                expect([await outcome(s.load('doc')), openUnder(m.top), H.twice]).toEqual(['the logger is down', [], []]);
                H.hook = null;
            }
        }
    });
});

describe('R17SB-3 / REQ-S39 point 1, REQ-S174 point 2: the fault layer notes a number closed twice', () => {
    it('a close of a number that is not open through the layer is noted (the check the tables use)', () => {
        H.twice = [];
        // a number no descriptor of this process has: the close fails (EBADF), and the layer notes it first
        expect(() => closeSync(999_999)).toThrow();
        expect(H.twice).toEqual(['999999']);
    });

    for (const keepTail of [1, 100]) {
        it(`the close of the shortened copy reports an error (${keepTail === 1 ? 'before its rename' : 'nothing to leave out'}): it is closed once (B's SA29, SA30), the snapshot stored, the copy taken away`, async () => {
            const m = await made('none');
            const told: string[] = [];
            const s = new FileStorage(m.root, { fsync: false, compactAboveBytes: 0, keepTail, onNotice: (_u, msg) => void told.push(msg) });
            await s.load('doc');
            H.twice = [];
            H.hook = (w, c, p) => (w === 'after' && c === 'close' && p === `${m.log}.tmp` ? 'EIO' : null);
            expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
            H.hook = null;
            expect({ twice: H.twice, open: openUnder(m.top), names: readdirSync(m.dir).sort(), told: told.length }).toEqual({ twice: [], open: [], names: ['log.jsonl', 'snapshot.json'], told: 1 });
        });
    }
});

describe('QA2 of round 17 (§6 onNotice): an onNotice that calls the storage synchronously, which it must not', () => {
    it('a missing log made again, and the notice appends: the inner append is stored; the load that told fails and says what happened, not that another document shares the log', async () => {
        const m = await made('missing');
        let inner: Promise<string> | undefined;
        const s: FileStorage = new FileStorage(m.root, {
            fsync: false,
            onNotice: (u) => {
                inner ??= outcome(s.append(u, entry(1, 'n')));
            },
        });
        expect(await outcome(s.load('doc'))).toBe(
            'the log of doc was read or written by another call of this storage while this load told the operator (an onNotice that calls the storage, which it must not): it is not loaded by this call; load it again (REQ-S137, §6)',
        );
        expect(await inner).toBe('resolved');
        const l = await new FileStorage(m.root, { fsync: false }).load('doc');
        expect(l?.entries.map((e) => `${e.rev}/${e.client}`)).toEqual(['1/n']);
    });
});
