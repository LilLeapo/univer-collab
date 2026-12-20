/**
 * Round 14 of the storage review (06 REQ-S39, REQ-S137, REQ-S139, REQ-S140, REQ-S149, REQ-S158, §6's options; 10
 * LIM-101; findings R14SA-1, R14SA-4, R14SA-5, R14SB-3, R14SB-4; doubts QA1 of reviewer A, QB5 of reviewer B). What the
 * storage remembers and tells when the look after the rename of a shortened log fails; a document directory this
 * process may not write; the close of the descriptor a snapshot reads the log through; the options read once; and the
 * tests the reviewers' mutants (A's MB1, MB3 to MB5; B's C31, C35, C36, C43, C46, C47, C60, C80) showed missing. What
 * the storage opens by name, as a property (R14SA-2), is `storage.open.r14.test.ts`.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage, MemoryStorage } from '../src/index';

/**
 * Faults of the file system, by call and path (`fail` returns the code to throw, or null; it may do something first):
 * `open` fails before the open, `rename` before the rename, `renamed` after it was made; `close` after the descriptor was closed (a write the
 * system reports late); `fsync` before the sync (counted by `syncs`). `zeroWrite`: a write to that file takes nothing
 * and reports no error. `oneName`: the descriptors of that file report one name (a second path the link count does not
 * show, as a bind mount gives).
 */
const H = vi.hoisted(() => ({
    fail: null as null | ((call: string, path: string) => string | null),
    zeroWrite: null as null | ((path: string) => boolean),
    oneName: null as null | string,
    syncs: 0,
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
            maybe('close', p);
        }) as typeof fs.closeSync,
        writeSync: ((fd: number, ...rest: unknown[]) => {
            if (H.zeroWrite?.(H.paths.get(fd) ?? '') === true) return 0;
            return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
        }) as typeof fs.writeSync,
        fsyncSync: ((fd: number) => {
            H.syncs++;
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
    };
});

const dirs: string[] = [];
afterEach(() => {
    H.fail = null;
    H.zeroWrite = null;
    H.oneName = null;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r14-')));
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
const bytes = (p: string): number => statSync(p).size;

describe('R14SA-1 / REQ-S149 point 4: the rename of the shortened log was made, and the look after it fails', () => {
    // A's c2 matrix, points 38, 39 (remembered) and 72, 73 (read first): the stat of the root, or of the log, right after the rename
    for (const variant of ['remembered', 'read first'] as const) {
        for (const target of ['the root', 'the log'] as const) {
            it(`${variant}, ${target}: told "was shortened"; nothing remembered, no bound; the next append is taken; the disk holds 1 to 7`, async () => {
                const root = join(tempDir(), 'data');
                const told: string[] = [];
                let s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
                await s.create('doc', snap(0));
                for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
                if (variant === 'read first') s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
                const log = join(root, 'doc', 'log.jsonl');
                const before = bytes(log);
                let state = 'armed';
                H.fail = (call, p) => {
                    if (state === 'armed' && call === 'renamed' && p === log) state = 'renamed';
                    else if (state === 'renamed' && call === 'stat' && p === (target === 'the root' ? root : log)) return (state = 'done'), 'EIO';
                    return null;
                };
                expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
                H.fail = null;
                expect(state).toBe('done');
                expect(bytes(log)).toBeLessThan(before);
                expect(told).toHaveLength(1);
                expect(told[0]).toMatch(new RegExp(`^the log of doc was shortened after the snapshot at revision 6 was stored, but what is at ${log} could not be looked at afterwards \\(EIO: injected, stat '${target === 'the root' ? root : log}'\\); it is read from the disk again before the document is written \\(REQ-S140, REQ-S149\\)$`));
                expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
                expect(await opened(root)).toBe('snapshot 6 | 6 | 7');
            });
        }
    }

    it('the look fails after a rename that reported an error and was made: still "was shortened", once', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        const log = join(root, 'doc', 'log.jsonl');
        let state = 'armed';
        H.fail = (call, p) => {
            if (state === 'armed' && call === 'renamed' && p === log) return (state = 'renamed'), 'EIO';
            // the first look (which file is at the name) works; the one after it fails
            if (state === 'renamed' && call === 'stat' && p === log) return (state = 'looked'), null;
            if (state === 'looked' && call === 'stat' && p === log) return (state = 'done'), 'EIO';
            return null;
        };
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        H.fail = null;
        expect(state).toBe('done');
        expect(told).toEqual([expect.stringMatching(/^the log of doc was shortened after the snapshot at revision 6 was stored, but what is at .* could not be looked at afterwards/)]);
        expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 6 | 6 | 7');
    });

    it('a refusal after the rename stays one: another directory at the root\'s path (REQ-S52, REQ-S90)', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        const log = join(root, 'doc', 'log.jsonl');
        let once = true;
        H.fail = (call, p) => {
            if (once && call === 'renamed' && p === log) {
                once = false;
                renameSync(root, join(top, 'away'));
                mkdirSync(root);
            }
            return null;
        };
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toMatch(/^\(reload\) the storage root .* is another directory than the one this storage was made on/);
    });
});

describe('R14SA-5 / REQ-S139 / LIM-101: a document directory this process may not write', () => {
    // A's p5 (b) and (c); an ordinary user (not root) cannot make a file in a directory made read-only
    for (const kase of ['a leftover there, taken away by the operator', 'nothing there from the start'] as const) {
        it.skipIf(process.getuid?.() === 0)(`${kase}: the operator is told why the snapshots fail, once`, async () => {
            const root = join(tempDir(), 'data');
            const told: string[] = [];
            const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
            await s.create('doc', snap(0));
            const dir = join(root, 'doc');
            const tmp = join(dir, 'snapshot.json.tmp');
            if (kase !== 'nothing there from the start') appendFileSync(tmp, 'left by a crash');
            chmodSync(dir, 0o555);
            try {
                const results: string[] = [];
                for (let r = 1; r <= 3; r++) {
                    results.push(await outcome(s.append('doc', entry(r))));
                    results.push(await outcome(s.saveSnapshot('doc', snap(r))));
                    if (r === 1 && kase !== 'nothing there from the start') {
                        // the operator takes the leftover away; the directory stays as it is
                        chmodSync(dir, 0o755);
                        unlinkSync(tmp);
                        chmodSync(dir, 0o555);
                    }
                }
                expect(results.filter((_, i) => i % 2 === 0)).toEqual(['resolved', 'resolved', 'resolved']);
                expect(results.filter((_, i) => i % 2 === 1).slice(-2)).toEqual([expect.stringMatching(/^EACCES: permission denied, open /), expect.stringMatching(/^EACCES: permission denied, open /)]);
                const made = told.filter((m) => /could not be made/.test(m));
                expect(made).toEqual([`the temporary file ${tmp} could not be made (EACCES: permission denied, open '${tmp}'): the snapshot of doc is not stored, and every snapshot of it fails so until the operator lets this process make files in its directory again (its permissions, a file system mounted read-only, one that is full or over its quota) (REQ-S139, LIM-101)`]);
                expect(told).toHaveLength(kase === 'nothing there from the start' ? 1 : 2);
            } finally {
                chmodSync(dir, 0o755);
            }
        });
    }

    it('a file system mounted read-only (EROFS), then a full one (ENOSPC), injected: a cause each, each told once', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        for (const code of ['EROFS', 'EROFS', 'ENOSPC', 'ENOSPC']) {
            H.fail = (call, p) => (call === 'open' && p === tmp ? code : null);
            expect(await outcome(s.saveSnapshot('doc', snap(1)))).toBe(`${code}: injected, open '${tmp}'`);
        }
        H.fail = null;
        expect(told).toEqual(['EROFS', 'ENOSPC'].map((code) => `the temporary file ${tmp} could not be made (${code}: injected, open '${tmp}'): the snapshot of doc is not stored, and every snapshot of it fails so until the operator lets this process make files in its directory again (its permissions, a file system mounted read-only, one that is full or over its quota) (REQ-S139, LIM-101)`));
        // a load begins the notices again (REQ-S139); the snapshot goes through once the directory takes files again
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toBe('resolved');
    });
});

describe('QA1 of round 14 / REQ-S140, REQ-S39: the close of the descriptor a snapshot read the log through', () => {
    it('fails after the snapshot was stored (and the log shortened): the call says stored, the operator is told, once', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        const log = join(root, 'doc', 'log.jsonl');
        const before = bytes(log);
        H.fail = (call, p) => (call === 'close' && p === log ? 'EIO' : null);
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        H.fail = null;
        expect(bytes(log)).toBeLessThan(before);
        expect(told).toEqual([`the log of doc could not be closed after the snapshot at revision 6 was stored: EIO: injected, close '${log}' (it was only read; the snapshot is stored, REQ-S140)`]);
        expect(await outcome(s.append('doc', entry(7)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 6 | 6 | 7');
    });

    it('fails after the call failed: the call\'s own failure is what it says, nothing is told', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        const log = join(root, 'doc', 'log.jsonl');
        H.fail = (call, p) => (call === 'close' && p === log ? 'EIO' : null);
        expect(await outcome(s.saveSnapshot('doc', snap(5)))).toBe('snapshot of doc at 5 is beyond the log, which ends at 1');
        expect(told).toEqual([]);
    });

    it('fails after the document was refused: the refusal keeps its mark (REQ-S57)', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        const log = join(root, 'doc', 'log.jsonl');
        let once = true;
        H.fail = (call, p) => {
            // a second writer appends while the log is copied (LIM-10): the document is refused
            if (once && call === 'rename' && p === join(root, 'doc', 'snapshot.json')) {
                once = false;
                appendFileSync(log, '{"rev":7}\n');
            }
            return call === 'close' && p === log ? 'EIO' : null;
        };
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toMatch(/^\(reload\) the log of doc was changed by somebody else: /);
    });
});

describe('R14SB-3, QB5 / REQ-S158: the options are read once, when the storage is made', () => {
    it('fsync set to false afterwards, or a shared option literal changed: the storage still syncs', async () => {
        const root = join(tempDir(), 'data');
        const opts = { fsync: true };
        const s = new FileStorage(root, opts);
        opts.fsync = false;
        H.syncs = 0;
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        await s.saveSnapshot('doc', snap(1));
        expect(H.syncs).toBeGreaterThanOrEqual(5);
    });

    it('a getter is read once; what it answers later changes nothing', async () => {
        const root = join(tempDir(), 'data');
        const reads: Record<string, number> = {};
        const told: string[] = [];
        const opts = new Proxy({ fsync: false, onNotice: (_u: string, m: string) => void told.push(m) } as Record<string, unknown>, {
            get(t, k: string) {
                reads[k] = (reads[k] ?? 0) + 1;
                // a later read would turn the syncs on, and the notices into something that is no function
                if (reads[k]! > 1) return k === 'fsync' ? true : k === 'onNotice' ? 'not a function' : t[k];
                return t[k];
            },
        });
        const s = new FileStorage(root, opts);
        H.syncs = 0;
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        unlinkSync(join(root, 'doc', 'log.jsonl'));
        expect(await outcome(s.load('doc'))).toBe('resolved');
        expect(told).toEqual([expect.stringMatching(/^no log next to the snapshot at revision 0/)]);
        expect(H.syncs).toBe(0);
        expect({ fsync: reads.fsync, onNotice: reads.onNotice }).toEqual({ fsync: 1, onNotice: 1 });
    });

    it('onNotice changed to something that is no function afterwards: a load that tells is not failed by it', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const opts: { fsync: boolean; onNotice?: unknown } = { fsync: false, onNotice: (_u: string, m: string) => void told.push(m) };
        const s = new FileStorage(root, opts as never);
        await s.create('doc', snap(0));
        opts.onNotice = 'a string';
        unlinkSync(join(root, 'doc', 'log.jsonl'));
        expect(await outcome(s.load('doc'))).toBe('resolved');
        expect(told).toHaveLength(1);
    });

    it('onNotice is called as a function, as the Hub\'s onError: not with the options as `this`', async () => {
        const root = join(tempDir(), 'data');
        const seen: unknown[] = [];
        const opts = {
            fsync: false,
            onNotice(this: unknown) {
                seen.push(this);
            },
        };
        const s = new FileStorage(root, opts);
        await s.create('doc', snap(0));
        unlinkSync(join(root, 'doc', 'log.jsonl'));
        await s.load('doc');
        expect(seen).toEqual([undefined]);
    });

    it('QB5: fsync is off only when it is false; anything else is not checked, and means on', async () => {
        for (const fsync of [0, '', null, 'no', undefined] as unknown[]) {
            const root = join(tempDir(), 'data');
            H.syncs = 0;
            const s = new FileStorage(root, { fsync } as never);
            await s.create('doc', snap(0));
            expect(H.syncs, String(fsync)).toBeGreaterThan(0);
        }
        const root = join(tempDir(), 'data');
        H.syncs = 0;
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        expect(H.syncs).toBe(0);
    });
});

describe('R14SA-4, R14SB-4: what the reviewers\' mutants showed missing', () => {
    it('MB1, C46 / REQ-S39, REQ-S139: close() forgets the causes told: what keeps a snapshot from being made is told again', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (u) => void told.push(u) });
        await s.create('doc', snap(0));
        mkdirSync(join(root, 'doc', 'snapshot.json.tmp'));
        for (let i = 0; i < 2; i++) expect(await outcome(s.saveSnapshot('doc', snap(0)))).toMatch(/^a directory is at /);
        expect(told).toEqual(['doc']);
        s.close();
        expect(await outcome(s.saveSnapshot('doc', snap(0)))).toMatch(/^a directory is at /);
        expect(told).toEqual(['doc', 'doc']);
    });

    it('MB3, C35 / REQ-S137: a document refused, whose old file is listed as another\'s log now, does not take that listing away', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        for (let r = 1; r <= 3; r++) await s.append('a', entry(r, 'a'));
        await s.create('b', snap(0));
        // a's log becomes b's (renamed behind the storage); b is loaded: the file is listed as b's
        unlinkSync(join(root, 'b', 'log.jsonl'));
        renameSync(join(root, 'a', 'log.jsonl'), join(root, 'b', 'log.jsonl'));
        expect(await outcome(s.load('b'))).toBe('resolved');
        // a is refused, and forgotten as a: the listing of that file is b's, and stays
        expect(await outcome(s.append('a', entry(4, 'a')))).toMatch(/^\(reload\) the log of a was replaced or removed/);
        copyWithLinks(root, 'b', 'c');
        expect(await outcome(s.load('c'))).toMatch(/^the log of c is the log of document b too /);
        expect(await outcome(s.append('b', entry(4, 'a')))).toBe('resolved');
    });

    it('MB4, C47 / REQ-S139: a cause without a system code is its message without its numbers: told once', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        H.zeroWrite = (p) => p.endsWith('/doc/log.jsonl.tmp');
        expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
        for (let r = 7; r <= 12; r++) await s.append('doc', entry(r));
        expect(await outcome(s.saveSnapshot('doc', snap(12)))).toBe('resolved');
        H.zeroWrite = null;
        // two failures, of other lengths: one notice
        expect(told).toEqual([expect.stringMatching(/could not be shortened .*: a write of \d+ bytes took none of them/)]);
    });

    it('MB5 / REQ-S149: a rename that fails, and a look at the log that fails: the copy is taken away', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        const log = join(root, 'doc', 'log.jsonl');
        let state = 'armed';
        H.fail = (call, p) => {
            if (state === 'armed' && call === 'rename' && p === log) return (state = 'look'), 'EIO';
            if (state === 'look' && call === 'stat' && p === log) return (state = 'done'), 'EACCES';
            return null;
        };
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        expect(state).toBe('done');
        expect(existsSync(`${log}.tmp`)).toBe(false);
    });

    it('C31 / REQ-S137: the document listed with a file has no log any more: the document whose log it is now loads', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        await s.append('a', entry(1, 'a'));
        const other = new FileStorage(root, { fsync: false });
        await other.create('b', snap(0));
        renameSync(join(root, 'a', 'log.jsonl'), join(root, 'b', 'log.jsonl'));
        expect(await outcome(s.load('b'))).toBe('resolved');
    });

    it('C36 / REQ-S137: the index holds one file per document, however often its log is shortened', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 0, keepTailBytes: 0 });
        await s.create('a', snap(0));
        await s.create('b', snap(0));
        for (let r = 1; r <= 5; r++) {
            await s.append('a', entry(r, 'a'));
            await s.saveSnapshot('a', snap(r));
        }
        const logs = (s as unknown as { logs: Map<string, string> }).logs;
        expect([...logs.values()].sort()).toEqual(['a', 'b']);
        const a = statSync(join(root, 'a', 'log.jsonl'), { bigint: true });
        expect(logs.get(`${a.dev}:${a.ino}`)).toBe('a');
    });

    it('C43 / REQ-S139: past maxRemembered documents told of something, the one told longest ago is forgotten (telling again counts)', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, maxRemembered: 2, onNotice: (u) => void told.push(u) });
        for (const u of ['x', 'y', 'z']) {
            await s.create(u, snap(0));
            mkdirSync(join(root, u, 'snapshot.json.tmp'));
        }
        await s.load('x');
        await s.load('y');
        // x is told of again (the same cause: no notice), after y: y is now the one told longest ago
        await s.saveSnapshot('x', snap(0)).catch(() => {});
        await s.load('z');
        await s.saveSnapshot('x', snap(0)).catch(() => {});
        expect(told).toEqual(['x', 'y', 'z']);
    });

    it('C60 / REQ-S139, REQ-S149: "not shortened" and "shortened despite" are two causes, each told', async () => {
        const root = join(tempDir(), 'data');
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (_u, m) => void told.push(m) });
        await s.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await s.append('doc', entry(r));
        const log = join(root, 'doc', 'log.jsonl');
        let once = true;
        H.fail = (call, p) => (once && call === 'rename' && p === log ? ((once = false), 'EIO') : null);
        expect(await outcome(s.saveSnapshot('doc', snap(6)))).toBe('resolved');
        for (let r = 7; r <= 9; r++) await s.append('doc', entry(r));
        once = true;
        H.fail = (call, p) => (once && call === 'renamed' && p === log ? ((once = false), 'EIO') : null);
        expect(await outcome(s.saveSnapshot('doc', snap(9)))).toBe('resolved');
        expect(told).toEqual([
            expect.stringMatching(/^the log of doc could not be shortened after the snapshot at revision 6 was stored/),
            expect.stringMatching(/^the log of doc was shortened after the snapshot at revision 9 was stored, although the rename reported an error: EIO/),
        ]);
    });

    it('C80 / REQ-S36 point 1: both storages refuse a snapshot beyond the log with the same words', async () => {
        const file = new FileStorage(join(tempDir(), 'data'), { fsync: false });
        const memory = new MemoryStorage();
        const said: string[] = [];
        for (const s of [file, memory]) {
            await s.create('doc', snap(0));
            await s.append('doc', entry(1));
            said.push(await outcome(s.saveSnapshot('doc', snap(5))));
        }
        expect(said).toEqual(['snapshot of doc at 5 is beyond the log, which ends at 1', 'snapshot of doc at 5 is beyond the log, which ends at 1']);
    });
});
