/**
 * Round 18 of the storage review (06 REQ-S182, REQ-S184, REQ-S27 step 3, REQ-S37, REQ-S119, REQ-S137, REQ-S139, REQ-S140,
 * REQ-S149, REQ-S174, §6 `onNotice`; 10 LIM-114, LIM-151, LIM-171; findings R18SB-1, R18SA-1 and R18SB-3 (one defect),
 * R18SB-5, R18SB-6; A's doubts QA1, QA2, QA4).
 *
 * - R18SB-1 (REQ-S182): a log that is a snapshot too, the document's own or another's this storage knows, made with real
 *   hard links: the load is refused and nothing is written (it was cut to 0 bytes as a torn line).
 * - R18SA-1, R18SB-3 (REQ-S184): the set-aside rename reports an error, and a look that judges whether it was made fails:
 *   the load says what it knows, never "it is where it was" for a log that was moved. Each single look fault.
 * - R18SB-5 (B's NB11, kb1): a rename that fails while another file is put at the log's name: not made.
 * - R18SB-6 (B's NB24, kb2): the causes told are not forgotten by a shortening that succeeded (REQ-S139).
 * - QA1, QA4 of round 18 (REQ-S119): what is said of a temporary name that cannot be taken away, when the look at it says
 *   "no such directory" (ENOTDIR), and when it fails.
 * - QA2 of round 18 (§6 `onNotice`): a notice whose promise rejects is not told again.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage } from '../src/index';

/**
 * The file system's calls, each seen before it is made (`at`) and after (`after`), as in `storage.r17.test.ts`: `hook`
 * returns a code to throw then, or null. `after`: the call was made and reports an error all the same (a rename was made).
 * `real`: the calls themselves, for the test's own changes.
 */
const H = vi.hoisted(() => ({
    hook: null as null | ((when: 'at' | 'after', call: string, path: string) => string | null),
    paths: new Map<number, string>(),
    real: null as null | typeof import('node:fs'),
}));
vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>();
    H.real = fs;
    const fail = (code: string | null, when: string, call: string, p: string) => {
        if (code) throw Object.assign(new Error(`${code}: injected ${when} ${call} '${p}'`), { code });
    };
    const around = <T>(call: string, p: string, made: () => T, undo?: (x: T) => void): T => {
        fail(H.hook?.('at', call, p) ?? null, 'at', call, p);
        const x = made();
        const code = H.hook?.('after', call, p) ?? null;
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
            const fd = around('open', String(p), () => (fs.openSync as (...a: unknown[]) => number)(p, f, m), (x) => fs.closeSync(x));
            H.paths.set(fd, String(p));
            return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
            const p = pathOf(fd);
            H.paths.delete(fd);
            around('close', p, () => fs.closeSync(fd));
        }) as typeof fs.closeSync,
        renameSync: ((from: string, to: string) => around('rename', String(to), () => fs.renameSync(from, to))) as typeof fs.renameSync,
        unlinkSync: ((p: string) => around('unlink', String(p), () => fs.unlinkSync(p))) as typeof fs.unlinkSync,
        statSync: ((p: string, o?: unknown) => around('stat', String(p), () => (fs.statSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.statSync,
        lstatSync: ((p: string, o?: unknown) => around('lstat', String(p), () => (fs.lstatSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.lstatSync,
    };
});

const dirs: string[] = [];
afterEach(() => {
    H.hook = null;
    // the hard links made here go with their directories
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r18-')));
    dirs.push(dir);
    return dir;
}

const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, who = 'c'): Entry => ({ rev, client: who, seq: rev, user: who, ops: [], h: `${who}${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error & { reload?: unknown }) => `${e.reload === true ? '(reload) ' : ''}${e.message}`);
/** every name in a directory with what it holds */
const tree = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n), 'utf8')]));

const MISSING = /^no log next to the snapshot at revision (\d+); a new one starts at the snapshot/;
const MOVED = /it is moved to (\S+) and a new log starts at the snapshot$/;

/** a document `unit` made by `s`, appended up to `rev`, with its snapshot at `rev` stored (0: as made) */
async function docAt(s: FileStorage, unit: string, rev: number): Promise<void> {
    await s.create(unit, snap(0));
    for (let r = 1; r <= rev; r++) await s.append(unit, entry(r));
    if (rev > 0) await s.saveSnapshot(unit, snap(rev));
}

describe('R18SB-1 / REQ-S182, REQ-S27 step 3, REQ-S137, LIM-114: a log that is a snapshot too (real hard links)', () => {
    const OWN = (log: string, snapFile: string) =>
        `the log of doc (${log}) is its snapshot (${snapFile}) too: one file with two names (a hard link made by hand?), which a load would cut as a line torn by a crash and append to: nothing is changed, and the document is not loaded until its log is a file of its own (REQ-S182, LIM-114)`;
    const OTHER = (log: string, snapFile: string) =>
        `the log of a (${log}) is the snapshot of document b (${snapFile}) too: one file with two names (a hard link made by hand?), which a load would cut as a line torn by a crash and append to: nothing is changed, and the document is not loaded while that document is in use here (REQ-S182, LIM-114)`;

    it('its own snapshot (ln snapshot.json log.jsonl, B\'s a1): a fresh storage, the one that wrote it, and an append through it are refused, name both files, change nothing, tell nobody; once the link is taken away the document loads', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await docAt(s, 'doc', 3);
        const dir = join(root, 'doc');
        const log = join(dir, 'log.jsonl');
        const snapFile = join(dir, 'snapshot.json');
        unlinkSync(log);
        linkSync(snapFile, log);
        const before = tree(dir);
        const fresh = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        expect([await outcome(fresh.load('doc')), await outcome(s.load('doc')), await outcome(s.append('doc', entry(4)))]).toEqual([OWN(log, snapFile), OWN(log, snapFile), OWN(log, snapFile)]);
        expect(tree(dir)).toEqual(before);
        expect(JSON.parse(readFileSync(snapFile, 'utf8')).rev).toBe(3);
        expect(told).toEqual([]);
        // the operator takes the second name away: no log, a new one, told (REQ-S27 step 3)
        unlinkSync(log);
        expect(await outcome(fresh.load('doc'))).toBe('resolved');
        expect([told.length, MISSING.exec(told[0] ?? '')?.[1]]).toEqual([1, '3']);
    });

    for (const how of ['loaded here', 'created here (its first snapshot)', 'stored here (saveSnapshot: a new file)'] as const) {
        it(`another document's snapshot, that document ${how} (B's a1b): the load is refused, names both files, and that snapshot is left as it is; the other document loads`, async () => {
            const root = join(tempDir(), 'data');
            const told: string[] = [];
            const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
            await docAt(s, 'a', 0);
            await docAt(s, 'b', how.startsWith('created') ? 0 : 2);
            const aLog = join(root, 'a', 'log.jsonl');
            const bSnap = join(root, 'b', 'snapshot.json');
            unlinkSync(aLog);
            linkSync(bSnap, aLog);
            if (how === 'loaded here') expect(await outcome(s.load('b'))).toBe('resolved');
            const before = { a: tree(join(root, 'a')), b: tree(join(root, 'b')) };
            expect(await outcome(s.load('a'))).toBe(OTHER(aLog, bSnap));
            expect({ a: tree(join(root, 'a')), b: tree(join(root, 'b')) }).toEqual(before);
            expect(told).toEqual([]);
            expect(await outcome(new FileStorage(root, { fsync: false }).load('b'))).toBe('resolved');
        });
    }

    it('LIM-114: another document\'s snapshot, that document not known here (a fresh storage) or forgotten (maxRemembered): the load cannot tell, cuts it as a torn line, and that document no longer loads', async () => {
        const rows: Record<string, string[]> = {};
        for (const how of ['not known', 'forgotten'] as const) {
            const root = join(tempDir(), 'data');
            const s = new FileStorage(root, { fsync: false, maxRemembered: 1 });
            await docAt(s, 'a', 0);
            await docAt(s, 'c', 0);
            await docAt(s, 'b', 2);
            const aLog = join(root, 'a', 'log.jsonl');
            const bSnap = join(root, 'b', 'snapshot.json');
            unlinkSync(aLog);
            linkSync(bSnap, aLog);
            let by = new FileStorage(root, { fsync: false, maxRemembered: 1 });
            if (how === 'forgotten') {
                by = s;
                expect([await outcome(s.load('b')), await outcome(s.load('c'))]).toEqual(['resolved', 'resolved']);
            }
            rows[how] = [await outcome(by.load('a')), String(readFileSync(bSnap).length), await outcome(new FileStorage(root, { fsync: false }).load('b'))];
        }
        expect(rows).toEqual({ 'not known': ['resolved', '0', 'corrupt snapshot for b'], forgotten: ['resolved', '0', 'corrupt snapshot for b'] });
    });

    it('a snapshot replaced behind the storage, its old file now the log of another document (mv): that file is no snapshot any more, and the load goes on (the name is looked at, as REQ-S137 looks at a log\'s)', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false });
        await docAt(s, 'a', 0);
        await docAt(s, 'b', 2);
        expect(await outcome(s.load('b'))).toBe('resolved');
        const aLog = join(root, 'a', 'log.jsonl');
        const bSnap = join(root, 'b', 'snapshot.json');
        const text = readFileSync(bSnap, 'utf8');
        renameSync(bSnap, aLog);
        writeFileSync(bSnap, text);
        expect(await outcome(s.load('a'))).toBe('resolved');
        expect([readFileSync(aLog, 'utf8'), readFileSync(bSnap, 'utf8')]).toEqual(['', text]);
        expect(await outcome(new FileStorage(root, { fsync: false }).load('b'))).toBe('resolved');
    });
});

/**
 * A document `doc` at 0, appended 1 to 3, its log cut to 1..2 and the snapshot at 3 put back (REQ-S37), under a root of its
 * own. `old`: the bytes of the log as the load finds it.
 */
async function aside() {
    const root = join(tempDir(), 'data');
    const s = new FileStorage(root, { fsync: false });
    await s.create('doc', snap(0));
    for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
    const dir = join(root, 'doc');
    const log = join(dir, 'log.jsonl');
    writeFileSync(log, readFileSync(log, 'utf8').split('\n').slice(0, 2).map((l) => `${l}\n`).join(''));
    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snap(3)));
    return { root, dir, log, aside: `${log}.before-3`, old: readFileSync(log, 'utf8') };
}
type Aside = Awaited<ReturnType<typeof aside>>;

/** what is at the log's name and at the name it is set aside to: the log that was read, nothing, or something else */
function where(m: Aside): string {
    const at = (p: string) => (!existsSync(p) ? 'nothing' : readFileSync(p, 'utf8') === m.old ? 'the log' : `${readFileSync(p).length} bytes`);
    return `log.jsonl: ${at(m.log)}, log.jsonl.before-3: ${at(m.aside)}`;
}

/** a load of `m` with `hook`, then two loads by storages with no fault (a room's next hellos): what each said, and what the operator was told */
async function history(m: Aside, hook: (when: 'at' | 'after', call: string, path: string) => string | null) {
    const told: string[] = [];
    const s = new FileStorage(m.root, { fsync: false, onNotice: (_u, msg) => void told.push(msg) });
    H.hook = hook;
    const first = await outcome(s.load('doc'));
    H.hook = null;
    const after = where(m);
    const toldFirst = told.length;
    const then: string[] = [];
    for (let i = 0; i < 2; i++) then.push(await outcome(new FileStorage(m.root, { fsync: false, onNotice: (_u, msg) => void told.push(msg) }).load('doc')));
    return { first, after, toldFirst, then, told };
}

describe('R18SA-1, R18SB-3 / REQ-S184, REQ-S37, REQ-S174 point 3, LIM-151: the set-aside rename reports an error, and a look that judges whether it was made fails', () => {
    const UNTOLD = (m: Aside, rename: string) =>
        `the log of doc ends at revision 2, before its snapshot at 3; the rename to ${m.aside} reported an error (${rename}), and whether it was made cannot be told (a look at the two names failed): the log is at ${m.log} or at ${m.aside}, nothing else is changed or told, and the document is not loaded (REQ-S184, LIM-151)`;
    const WHERE_IT_WAS = (m: Aside, rename: string) =>
        `the log of doc ends at revision 2, before its snapshot at 3, and could not be moved to ${m.aside} (${rename}): it is where it was, nothing is changed or told, and the document is not loaded (REQ-S37, LIM-114)`;

    /** the rename to the aside name fails `when`; then the `nth` look (lstat) at `target` after it fails (`aside` or `log`), once */
    const faults = (m: Aside, when: 'at' | 'after', target: 'aside' | 'log', nth: number) => {
        let renamed = false;
        let looks = 0;
        return (w: 'at' | 'after', call: string, p: string): string | null => {
            if (!renamed && call === 'rename' && p === m.aside && w === when) {
                renamed = true;
                return 'EIO';
            }
            if (renamed && w === 'at' && call === 'lstat' && p === (target === 'aside' ? m.aside : m.log) && ++looks === nth) return 'EIO';
            return null;
        };
    };

    it('made, and the look at the name it went to fails (B\'s a2, A\'s p1): the load says it cannot tell and names both; the log is at the aside name; the next load makes a new log and tells of that (LIM-151 (5))', async () => {
        const m = await aside();
        const r = await history(m, faults(m, 'after', 'aside', 1));
        expect(r).toEqual({
            first: UNTOLD(m, `EIO: injected after rename '${m.aside}'`),
            after: 'log.jsonl: nothing, log.jsonl.before-3: the log',
            toldFirst: 0,
            then: ['resolved', 'resolved'],
            told: [expect.stringMatching(MISSING)],
        });
    });

    it('made, and the look at the log\'s own name fails (A\'s p1): the same', async () => {
        const m = await aside();
        const r = await history(m, faults(m, 'after', 'log', 1));
        expect(r).toEqual({
            first: UNTOLD(m, `EIO: injected after rename '${m.aside}'`),
            after: 'log.jsonl: nothing, log.jsonl.before-3: the log',
            toldFirst: 0,
            then: ['resolved', 'resolved'],
            told: [expect.stringMatching(MISSING)],
        });
    });

    it('not made, and the look at the name it was to go to fails: the load cannot tell either, and says so (the log is at its own name); the next load sets it aside and tells where', async () => {
        const m = await aside();
        const r = await history(m, faults(m, 'at', 'aside', 1));
        expect(r).toEqual({
            first: UNTOLD(m, `EIO: injected at rename '${m.aside}'`),
            after: 'log.jsonl: the log, log.jsonl.before-3: nothing',
            toldFirst: 0,
            then: ['resolved', 'resolved'],
            told: [expect.stringMatching(MOVED)],
        });
        expect(MOVED.exec(r.told[0]!)?.[1]).toBe(m.aside);
    });

    it('not made, told so, and the look after it (is anything at that name?) fails: "it is where it was" is true, and is said', async () => {
        const m = await aside();
        const r = await history(m, faults(m, 'at', 'aside', 2));
        expect(r).toEqual({
            first: WHERE_IT_WAS(m, `EIO: injected at rename '${m.aside}'`),
            after: 'log.jsonl: the log, log.jsonl.before-3: nothing',
            toldFirst: 0,
            then: ['resolved', 'resolved'],
            told: [expect.stringMatching(MOVED)],
        });
    });

    it('as a property: the rename made or not, each single look at either name after it failing: a load that says "it is where it was" has the log there; one that cannot tell names both names, and the log is at one of them', async () => {
        const bad: string[] = [];
        for (const when of ['at', 'after'] as const) {
            for (const target of ['aside', 'log'] as const) {
                for (let nth = 1; nth <= 3; nth++) {
                    const m = await aside();
                    const r = await history(m, faults(m, when, target, nth));
                    const name = `${when} ${target} #${nth}: ${r.first.slice(0, 80)} / ${r.after}`;
                    if (/it is where it was/.test(r.first) && r.after !== 'log.jsonl: the log, log.jsonl.before-3: nothing') bad.push(name);
                    if (/cannot be told/.test(r.first) && !(r.first.includes(` ${m.log} or at ${m.aside},`) && /the log/.test(r.after))) bad.push(name);
                    if (r.first !== 'resolved' && !/it is where it was|cannot be told/.test(r.first)) bad.push(`${name}: neither`);
                    if (r.then[1] !== 'resolved') bad.push(`${name}: then ${r.then.join(' | ')}`);
                }
            }
        }
        expect(bad).toEqual([]);
    });
});

describe('R18SB-5 / REQ-S37 (B\'s NB11, kb1): the rename fails, and meanwhile another file is put at the log\'s name', () => {
    it('the log is at neither name it was judged by: no rename made; the load fails with the rename\'s own error, and the other file is left alone', async () => {
        const m = await aside();
        let done = false;
        const r = await history(m, (w, c, p) => {
            if (done || w !== 'at' || c !== 'rename' || p !== m.aside) return null;
            done = true;
            H.real!.unlinkSync(m.log);
            H.real!.writeFileSync(m.log, 'somebody else\'s file\n');
            return 'EIO';
        });
        expect(r.first.startsWith(`the log of doc ends at revision 2, before its snapshot at 3, and could not be moved to ${m.aside} (EIO: injected at rename '${m.aside}')`)).toBe(true);
        expect([r.after, r.toldFirst]).toEqual(['log.jsonl: 21 bytes, log.jsonl.before-3: nothing', 0]);
    });
});

describe('R18SB-6 / REQ-S139, REQ-S140, REQ-S149 (B\'s NB24, kb2): a cause told is told once from one load to the next, a shortening that succeeded between them', () => {
    it('two shortenings in one load period, each made although its rename reported an error: told once', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 300, keepTail: 2, chunkBytes: 64, maxRemembered: 4, onNotice: (_u, m) => void told.push(m) });
        const log = join(root, 'd', 'log.jsonl');
        await s.create('d', snap(0));
        let renames = 0;
        H.hook = (w, c, p) => {
            if (w === 'after' && c === 'rename' && p === log) {
                renames++;
                return 'EIO';
            }
            return null;
        };
        let rev = 0;
        for (let round = 0; round < 2; round++) {
            for (let k = 0; k < 8; k++) await s.append('d', { rev: ++rev, client: 'c', seq: rev, user: 'c', ops: [{ pad: 'x'.repeat(40), rev }], h: `h${rev}` } as unknown as Entry);
            await s.saveSnapshot('d', snap(rev));
        }
        H.hook = null;
        expect([renames, told.filter((t) => /was shortened after the snapshot at revision \d+ was stored, although the rename reported an error/.test(t)).length]).toEqual([2, 1]);
    });
});

describe('QA1, QA4 of round 18 / REQ-S119, REQ-S139, REQ-S50: a temporary name a load cannot take away, and the look at it', () => {
    /** a document with a temporary snapshot left by a crash; its removal fails with EACCES (a directory this process may not write) */
    async function left() {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        const dir = join(root, 'doc');
        const tmp = join(dir, 'snapshot.json.tmp');
        writeFileSync(tmp, 'left by a crash');
        return { root, dir, tmp };
    }

    it('QA4: the look fails too (EIO): told as "something" at the name, by the removal\'s code', async () => {
        const m = await left();
        const told: string[] = [];
        let failed = false;
        H.hook = (w, c, p) => {
            if (w !== 'at' || p !== m.tmp) return null;
            if (c === 'unlink') {
                failed = true;
                return 'EACCES';
            }
            return failed && c === 'lstat' ? 'EIO' : null;
        };
        const first = await outcome(new FileStorage(m.root, { fsync: false, onNotice: (_u, msg) => void told.push(msg) }).load('doc'));
        H.hook = null;
        expect([first, told]).toEqual(['resolved', [`something is at ${m.tmp}, the name of a temporary file, and cannot be taken away (EACCES: injected at unlink '${m.tmp}'): nothing is changed, and so it is until the operator takes it away (REQ-S119, LIM-101) (found when the document was loaded: until it is taken away, every snapshot of the document, or every shortening of its log, fails)`]]);
    });

    it('QA1: the document directory is a file when the name is looked at (ENOTDIR, which Node 24 throws although no entry is to throw nothing): no such name, nothing is said to be there', async () => {
        const m = await left();
        const told: string[] = [];
        let failed = false;
        let swapped = false;
        H.hook = (w, c, p) => {
            if (w !== 'at') return null;
            // the directory comes back at the next call
            if (swapped) {
                swapped = false;
                H.real!.unlinkSync(m.dir);
                H.real!.renameSync(`${m.dir}.away`, m.dir);
            }
            if (p !== m.tmp) return null;
            if (c === 'unlink') {
                failed = true;
                return 'EACCES';
            }
            if (failed && c === 'lstat') {
                failed = false;
                swapped = true;
                H.real!.renameSync(m.dir, `${m.dir}.away`);
                H.real!.writeFileSync(m.dir, 'a file where the directory was');
            }
            return null;
        };
        const first = await outcome(new FileStorage(m.root, { fsync: false, onNotice: (_u, msg) => void told.push(msg) }).load('doc'));
        H.hook = null;
        expect([first, told]).toEqual(['resolved', []]);
        // the name is free at the next load, which takes the temporary file away
        expect(await outcome(new FileStorage(m.root, { fsync: false, onNotice: (_u, msg) => void told.push(msg) }).load('doc'))).toBe('resolved');
        expect([existsSync(m.tmp), told]).toEqual([false, []]);
    });
});

describe('QA2 of round 18 / §6 onNotice, REQ-S111, REQ-S174 point 3: a notice whose promise rejects', () => {
    it('is not waited for: the load resolves, nothing is undone, and the next load has nothing to tell', async () => {
        const root = join(tempDir(), 'data');
        await docAt(new FileStorage(root, { fsync: false }), 'doc', 0);
        unlinkSync(join(root, 'doc', 'log.jsonl'));
        const told: string[] = [];
        const notice = async (_u: string, m: string) => {
            told.push(m);
            throw new Error('the operator\'s log is down');
        };
        expect(await outcome(new FileStorage(root, { fsync: false, onNotice: notice }).load('doc'))).toBe('resolved');
        expect(await outcome(new FileStorage(root, { fsync: false, onNotice: notice }).load('doc'))).toBe('resolved');
        expect([told.length, MISSING.test(told[0]!), existsSync(join(root, 'doc', 'log.jsonl'))]).toEqual([1, true, true]);
    });
});
