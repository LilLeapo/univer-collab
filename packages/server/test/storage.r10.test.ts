/**
 * Round 10 of the storage review (spec 06 REQ-S22, REQ-S26, REQ-S27, REQ-S35, REQ-S37, REQ-S57, REQ-S90, REQ-S97,
 * REQ-S111, REQ-S113 to REQ-S116; findings R10SA-1 to R10SA-5, R10SB-1, R10SB-3; doubts QB3, QB5; the coordinator's
 * handovers F132 and "plain data"). `node:fs` is wrapped as in storage.r9.test.ts: every call the storage makes is
 * reported with its path, and a look at one path may answer another device number.
 */
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../src/index';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
    /** called before every call to node:fs the storage makes: the call, its path (of a descriptor: the path it was opened by), its arguments */
    before: null as null | ((call: string, path: string, args: unknown[]) => void),
    /** called after such a call returned or threw */
    after: null as null | ((call: string, path: string, args: unknown[]) => void),
    paths: new Map<number, string>(),
    /** the descriptors the storage opened and has not closed */
    open: new Set<number>(),
    /** a look with bigints at this path answers a device number one more than the file's: a file of another file system */
    otherDev: null as null | string,
}));

vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    const pathOf = (p: unknown) => (typeof p === 'number' ? (H.paths.get(p) ?? `fd:${p}`) : String(p));
    const hooked = <F>(call: string, f: F): F =>
        ((...a: unknown[]) => {
            const p = pathOf(a[0]);
            H.before?.(call, p, a);
            try {
                const r = (f as (...x: unknown[]) => unknown)(...a);
                if (call === 'open') {
                    H.paths.set(r as number, String(a[0]));
                    H.open.add(r as number);
                }
                if (call === 'close') H.open.delete(a[0] as number);
                return r;
            } finally {
                H.after?.(call, p, a);
            }
        }) as F;
    return {
        ...fs,
        openSync: hooked('open', fs.openSync),
        closeSync: hooked('close', fs.closeSync),
        statSync: hooked('stat', (p: string, ...rest: unknown[]) => {
            const got = (fs.statSync as (...a: unknown[]) => unknown)(p, ...rest) as { dev: number | bigint } | undefined;
            if (got && H.otherDev === String(p) && (rest[0] as { bigint?: boolean } | undefined)?.bigint === true) {
                return Object.assign(Object.create(Object.getPrototypeOf(got) as object) as object, got, { dev: (got.dev as bigint) + 1n });
            }
            return got;
        }),
        fstatSync: hooked('fstat', fs.fstatSync),
        fsyncSync: hooked('fsync', fs.fsyncSync),
        ftruncateSync: hooked('ftruncate', fs.ftruncateSync),
        mkdirSync: hooked('mkdir', fs.mkdirSync),
        readFileSync: hooked('readFile', fs.readFileSync),
        readSync: hooked('read', fs.readSync),
        renameSync: hooked('rename', fs.renameSync),
        unlinkSync: hooked('unlink', fs.unlinkSync),
        writeSync: hooked('write', fs.writeSync),
        linkSync: hooked('link', fs.linkSync),
    };
});

const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
const { FileStorage, MemoryStorage } = await import('../src/index');
type Options = NonNullable<ConstructorParameters<typeof FileStorage>[1]>;

const dirs: string[] = [];
afterEach(() => {
    H.before = null;
    H.after = null;
    H.otherDev = null;
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'univer-collab-r10-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number, tag = 'r1'): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev, tag }, seqs: {} });
const entry = (rev: number, tag = 'r1'): Entry => ({ rev, client: 'c', seq: rev, user: `u-${tag}`, ops: [], h: `h${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error) => e.message);
const breathe = () => new Promise((r) => setImmediate(r));
const ino = (p: string) => (fs.existsSync(p) ? fs.statSync(p, { bigint: true }).ino : null);
const big = (a: unknown[]) => (a[1] as { bigint?: boolean } | undefined)?.bigint === true;
const NOT_THE_FILE = /is not the file at .* any more \(the storage root replaced and put back meanwhile\?\)/;
const REPLACED = /^the storage root .* is another directory than the one this storage was made on/;
const AFTER_ALL = /is at .* after all/;

/** a document written by a storage of its own (no hook): created, appended to `head`, a snapshot at `snapAt` */
async function build(root: string, head: number, snapAt: number, tag = 'r1', opts: Options = {}): Promise<void> {
    const s = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY, ...opts });
    await s.create('doc', snap(0, tag));
    for (let r = 1; r <= head; r++) await s.append('doc', entry(r, tag));
    if (snapAt > 0) await s.saveSnapshot('doc', snap(snapAt, tag));
    s.close();
}
/** the directory at `root`'s path becomes `other`; the root goes to `root.old` */
function swap(root: string, other: string): void {
    fs.renameSync(root, `${root}.old`);
    fs.renameSync(other, root);
}
function swapBack(root: string, other: string): void {
    fs.renameSync(root, other);
    fs.renameSync(`${root}.old`, root);
}
/** every name under `dir` and a hash of every file's bytes */
function manifest(dir: string): string {
    const out: string[] = [];
    const walk = (d: string, rel: string) => {
        for (const n of fs.readdirSync(d).sort()) {
            const p = join(d, n);
            if (fs.statSync(p).isDirectory()) {
                out.push(`${rel}${n}/`);
                walk(p, `${rel}${n}/`);
            } else out.push(`${rel}${n}:${createHash('sha1').update(fs.readFileSync(p)).digest('hex').slice(0, 8)}`);
        }
    };
    walk(dir, '');
    return out.join(' ');
}
/** what a new storage hands out of the document in `root`: `snapshot N:tag | revs`, `null`, or the error */
async function opened(root: string): Promise<string> {
    return new FileStorage(root, { fsync: false }).load('doc').then(
        (l) => (l ? `snapshot ${l.snapshot.rev}:${(l.snapshot.data as { tag: string }).tag} | ${l.entries.map((e) => e.rev).join(',')}` : 'null'),
        (e: Error) => e.message.slice(0, 100),
    );
}

describe('R10SA-2 / R10SA-3 / REQ-S113 / REQ-S26 / REQ-S35: a temporary file is always new', () => {
    /**
     * R1 holds the document (snapshot 0, entries 1-3), remembered by the storage; its temporary name is a second name
     * of the snapshot (what a create leaves when it cannot take the name away, REQ-S26), and, with the rewrite of the
     * log, `log.jsonl.tmp` is a second name of a copy of the log an operator keeps. The root is replaced by R2 before
     * any call of a saveSnapshot and put back before any later one (or never). Before every call that changes a disk
     * while R1 is in place, R1 is copied as a power cut would leave it with every call so far on the disk (`whole` of
     * 09 §1.3): every such copy, and R1 at the end, must hold the old snapshot or the new one (REQ-S22), and the
     * operator's copy must be as it was.
     */
    const CHANGES = new Set(['open', 'write', 'ftruncate', 'rename', 'link', 'unlink', 'mkdir']);
    for (const compact of [false, true]) {
        for (const [r2name, r2] of [
            ['an older backup without a temporary file', (r: string) => build(r, 2, 0, 'r2')],
            ['an empty directory', async (r: string) => void fs.mkdirSync(r)],
        ] as const) {
            it(`R10SA-2${compact ? ' / R10SA-3' : ''} / REQ-S113 / REQ-S22: a saveSnapshot${compact ? ' and a rewrite of the log' : ''}, the root replaced by ${r2name} around any two calls: a power cut anywhere leaves the old snapshot or the new one, and the files at the temporary names are not written into`, async () => {
                const top = tempDir();
                const tpl = join(top, 'tpl');
                fs.mkdirSync(tpl);
                await build(join(tpl, 'data'), 3, 0);
                await r2(join(tpl, 'other'));
                const opts: Options = { fsync: true, ...(compact ? { compactAboveBytes: 0, keepTail: 1 } : { compactAboveBytes: Number.POSITIVE_INFINITY }) };
                const seen = new Map<string, string>();
                let n = 0;
                const run = async (k1: number | null, k2: number | null, record?: string[]) => {
                    const dir = join(top, `run-${n++}`);
                    fs.cpSync(tpl, dir, { recursive: true });
                    const root = join(dir, 'data');
                    const other = join(dir, 'other');
                    const s = new FileStorage(root, opts);
                    await s.load('doc');
                    const snapFile = join(root, 'doc', 'snapshot.json');
                    fs.linkSync(snapFile, `${snapFile}.tmp`);
                    const keep = join(dir, 'keep');
                    fs.copyFileSync(join(root, 'doc', 'log.jsonl'), keep);
                    fs.linkSync(keep, join(root, 'doc', 'log.jsonl.tmp'));
                    const kept = fs.readFileSync(keep, 'utf8');
                    let k = 0;
                    let at = 'r1' as 'r1' | 'r2' | 'back';
                    const states: string[] = [];
                    /** R1 as a power cut now would leave it, every call so far on the disk; each state is opened once */
                    const image = () => {
                        const state = manifest(root);
                        states.push(state);
                        if (seen.has(state)) return;
                        const copy = join(dir, `image-${states.length}`);
                        fs.cpSync(root, copy, { recursive: true });
                        seen.set(state, copy);
                    };
                    H.before = (call, p) => {
                        k++;
                        record?.push(`${call} ${p.startsWith(root) ? p.slice(root.length) : p}`);
                        if (k === k1 && at === 'r1') {
                            // R1 away does not change: its state is the one it has now
                            image();
                            swap(root, other);
                            at = 'r2';
                        } else if (k === k2 && at === 'r2') {
                            swapBack(root, other);
                            at = 'back';
                        }
                        if (at !== 'r2' && CHANGES.has(call)) image();
                    };
                    const got = await outcome(s.saveSnapshot('doc', snap(3)));
                    H.before = null;
                    if (at === 'r2') swapBack(root, other);
                    for (const [state, copy] of seen) {
                        if (!copy.startsWith(dir)) continue;
                        seen.set(state, await opened(copy));
                    }
                    const bad: string[] = [];
                    for (const state of states) {
                        const loads = seen.get(state)!;
                        if (!/^snapshot (0|3):r1 \| /.test(loads)) bad.push(`a power cut before a call: ${loads}`);
                    }
                    const end = await opened(root);
                    if (!/^snapshot (0|3):r1 \| /.test(end)) bad.push(`R1 afterwards: ${end}`);
                    if (fs.readFileSync(keep, 'utf8') !== kept) bad.push('the operator\'s copy of the log, at log.jsonl.tmp, was written into');
                    s.close();
                    fs.rmSync(dir, { recursive: true, force: true });
                    return { got, bad };
                };
                const calls: string[] = [];
                const plain = await run(null, null, calls);
                expect(plain).toEqual({ got: 'resolved', bad: [] });
                const failures: string[] = [];
                for (let k1 = 1; k1 <= calls.length; k1++) {
                    const away: string[] = [];
                    const single = await run(k1, null, away);
                    for (const b of single.bad) failures.push(`${k1} ${calls[k1 - 1]} -> never: ${single.got.slice(0, 40)}: ${b}`);
                    for (let k2 = k1 + 1; k2 <= away.length; k2++) {
                        const pair = await run(k1, k2);
                        for (const b of pair.bad) failures.push(`${k1} ${calls[k1 - 1]} -> ${k2} ${away[k2 - 1]}: ${pair.got.slice(0, 40)}: ${b}`);
                        if (k2 % 8 === 0) await breathe();
                    }
                }
                expect(failures).toEqual([]);
            });
        }
    }

    it('R10SA-3 / REQ-S113 / REQ-S35: the rewrite of the log does not write into a file that is at log.jsonl.tmp already (a second name of an operator\'s copy)', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 5, 0);
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.load('doc');
        const keep = join(top, 'keep');
        fs.copyFileSync(join(root, 'doc', 'log.jsonl'), keep);
        fs.linkSync(keep, join(root, 'doc', 'log.jsonl.tmp'));
        const before = fs.readFileSync(keep, 'utf8');
        await s.saveSnapshot('doc', snap(5));
        expect(fs.readFileSync(keep, 'utf8'), 'the operator\'s copy was opened and written into').toBe(before);
        expect(await opened(root)).toBe('snapshot 5:r1 | ');
    });

    for (const [what, file] of [
        ['saveSnapshot', 'snapshot.json.tmp'],
        ['the rewrite of the log', 'log.jsonl.tmp'],
        ['create', 'snapshot.json.tmp'],
    ] as const) {
        it(`R10SA-2 / REQ-S113: ${what}: a file that is at ${file} when the storage opens it (put there after the name was taken away) is not written into; the call fails and the document is as it was`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
            const tmp = join(root, 'doc', file);
            if (what !== 'create') {
                await build(root, 3, 0);
                await s.load('doc');
            }
            const log = join(root, 'doc', 'log.jsonl');
            const before = what === 'create' ? null : { log: fs.readFileSync(log, 'utf8'), snapshot: fs.readFileSync(join(root, 'doc', 'snapshot.json'), 'utf8') };
            let planted = false;
            H.before = (call, p) => {
                if (call === 'open' && p === tmp && !planted) {
                    planted = true;
                    fs.writeFileSync(tmp, 'PLANTED\n');
                }
            };
            const got = await outcome(what === 'create' ? s.create('doc', snap(0)) : s.saveSnapshot('doc', snap(3)));
            H.before = null;
            expect(planted).toBe(true);
            // R12SA-3 (REQ-S140): when only the rewrite after it failed, the snapshot is stored and the call says so
            if (what === 'the rewrite of the log') expect(got).toBe('resolved');
            else expect(got).toMatch(AFTER_ALL);
            expect(fs.readFileSync(tmp, 'utf8')).toBe('PLANTED\n');
            if (!before) {
                expect(fs.existsSync(join(root, 'doc', 'snapshot.json'))).toBe(false);
                return;
            }
            // the log as it was; the snapshot too, unless it was the rewrite after it that failed
            expect(fs.readFileSync(log, 'utf8')).toBe(before.log);
            if (what === 'saveSnapshot') expect(fs.readFileSync(join(root, 'doc', 'snapshot.json'), 'utf8')).toBe(before.snapshot);
            expect(await opened(root)).toBe(what === 'saveSnapshot' ? 'snapshot 0:r1 | 1,2,3' : 'snapshot 3:r1 | ');
        });
    }

    it('QB5 / REQ-S113 / REQ-S119: a symbolic link at the temporary name that leads nowhere is not followed: nothing is written where it leads; the link loses the name and the snapshot is stored (R11SA-3: no load needed first)', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 2, 0);
        const s = new FileStorage(root, { fsync: false });
        await s.load('doc');
        const target = join(top, 'elsewhere.json');
        fs.symlinkSync(target, join(root, 'doc', 'snapshot.json.tmp'));
        expect(await outcome(s.saveSnapshot('doc', snap(2)))).toBe('resolved');
        expect(fs.existsSync(target)).toBe(false);
        expect(await opened(root)).toBe('snapshot 2:r1 | ');
    });
});

describe('R10SA-1 / R10SA-5 / REQ-S116 / REQ-S97: create links its snapshot only after comparing the files it rests on', () => {
    async function createWith(prepare: (r1: string, r2: string) => void, swaps: { on: (call: string, p: string, args: unknown[]) => boolean; back: (call: string, p: string, args: unknown[]) => boolean }[]) {
        const top = tempDir();
        const root = join(top, 'data');
        const other = join(top, 'other');
        prepare(root, other);
        const s = new FileStorage(root, { fsync: false });
        // each replacement once: R2 put in place before the first call `on` takes, R1 back before the first call `back` takes after it
        const left = [...swaps];
        let away: (typeof swaps)[number] | null = null;
        H.before = (call, p, a) => {
            if (away) {
                if (away.back(call, p, a)) {
                    swapBack(root, other);
                    away = null;
                }
                return;
            }
            const i = left.findIndex((w) => w.on(call, p, a));
            if (i < 0) return;
            away = left.splice(i, 1)[0]!;
            swap(root, other);
        };
        const got = await outcome(s.create('doc', snap(0, 'new')));
        H.before = null;
        if (away) swapBack(root, other);
        return { got, root, r1: fs.existsSync(join(root, 'doc')) ? fs.readdirSync(join(root, 'doc')).sort() : null };
    }
    const LOG = '/doc/log.jsonl';
    const is = (call: string, end: string) => (c: string, p: string) => c === call && p.endsWith(end);
    /** the call after the first one that is `call` on a path that ends so */
    const after = (call: string, end: string) => {
        let seen = false;
        return (c: string, p: string) => {
            if (seen) return true;
            if (c === call && p.endsWith(end)) seen = true;
            return false;
        };
    };

    it('R10SA-1 (p1 a): R2 is at the root\'s path for the open of the log only; the create fails and R1 gets no snapshot made on the strength of a log in R2', async () => {
        const r = await createWith((r1, r2) => {
            fs.mkdirSync(r1);
            fs.mkdirSync(join(r2, 'doc'), { recursive: true });
        }, [{ on: is('open', LOG), back: () => true }]);
        expect(r.got).toMatch(NOT_THE_FILE);
        expect(r.r1, 'R1 got a snapshot linked on the strength of the log opened in R2').toEqual([]);
        expect(await opened(r.root)).toBe('null');
    });

    it('R10SA-1 (p1 b): R1 holds the rest of a damaged document (a log, no snapshot); R2 is in place for the look for the log and for its open: no snapshot is put beside that log', async () => {
        const r = await createWith((r1, r2) => {
            fs.mkdirSync(join(r1, 'doc'), { recursive: true });
            fs.writeFileSync(join(r1, 'doc', 'log.jsonl'), `${JSON.stringify(entry(1, 'old'))}\n`);
            fs.mkdirSync(join(r2, 'doc'), { recursive: true });
            // the look for the log by path, made before round 10 (the log there is not this document's), and the open of the log
        }, [{ on: (c, p, a) => c === 'stat' && p.endsWith(LOG) && !big(a), back: () => true }, { on: is('open', LOG), back: () => true }]);
        expect(r.got).not.toBe('resolved');
        expect(r.r1, 'R1\'s damaged document got a snapshot next to its log').toEqual(['log.jsonl']);
        expect(fs.readFileSync(join(r.root, 'doc', 'log.jsonl'), 'utf8')).toBe(`${JSON.stringify(entry(1, 'old'))}\n`);
    });

    it('R10SA-5 (C1, p8): what a crash left at the temporary name in R1 is not linked to the snapshot\'s name when the snapshot written went to R2', async () => {
        const r = await createWith((r1, r2) => {
            fs.mkdirSync(join(r1, 'doc'), { recursive: true });
            fs.writeFileSync(join(r1, 'doc', 'log.jsonl'), '');
            fs.writeFileSync(join(r1, 'doc', 'snapshot.json.tmp'), JSON.stringify(snap(9, 'stale')));
            fs.mkdirSync(join(r2, 'doc'), { recursive: true });
            // R11SA-3: what is at the temporary name is taken away without a look first (REQ-S119): R2 comes in at that removal
        }, [{ on: (c, p) => c === 'unlink' && p.endsWith('/doc/snapshot.json.tmp'), back: after('close', '/doc/snapshot.json.tmp') }]);
        expect(r.got).toMatch(NOT_THE_FILE);
        expect(r.r1).not.toContain('snapshot.json');
        expect(await opened(r.root)).not.toMatch(/stale/);
    });
});

describe('R10SB-3 / R10SA-5: the comparisons of REQ-S97, one at a time (the reviewers\' surviving mutants)', () => {
    for (const which of ['snapshot.json', 'log.jsonl'] as const) {
        it(`C14 / S2 / REQ-S97: a load whose ${which} answers its inode number on another device fails: it is not the file read`, async () => {
            const root = join(tempDir(), 'data');
            await build(root, 1, 0);
            const s = new FileStorage(root, { fsync: false });
            expect(await opened(root)).toBe('snapshot 0:r1 | 1');
            H.otherDev = join(root, 'doc', which);
            expect(await outcome(s.load('doc'))).toMatch(NOT_THE_FILE);
            H.otherDev = null;
            expect(await opened(root)).toBe('snapshot 0:r1 | 1');
        });
    }

    it('S5 / REQ-S90 / REQ-S57: a load that finds the snapshot it read replaced (from the notice of a missing log) fails without the mark of REQ-S57', async () => {
        const root = join(tempDir(), 'data');
        await build(root, 0, 0);
        fs.unlinkSync(join(root, 'doc', 'log.jsonl'));
        const snapFile = join(root, 'doc', 'snapshot.json');
        const s = new FileStorage(root, {
            fsync: false,
            onNotice: () => {
                fs.copyFileSync(snapFile, `${snapFile}.copy`);
                fs.renameSync(`${snapFile}.copy`, snapFile);
            },
        });
        const e = await s.load('doc').then(() => null, (x: unknown) => x);
        expect((e as Error).message).toMatch(NOT_THE_FILE);
        expect(Object.prototype.hasOwnProperty.call(e, 'reload')).toBe(false);
    });

    // F204: one byte is something too (what a crash in the first append leaves can be that short)
    for (const held of ['{"rev":1}\n{"rev":2}\n', '{']) {
        it(`S8 / F204 / REQ-S97 / REQ-S26: a log that holds ${JSON.stringify(held)} when create opens it (it appeared after the directory was looked at) is the rest of a document: create fails, the log is kept, no snapshot is made`, async () => {
            const root = join(tempDir(), 'data');
            const s = new FileStorage(root, { fsync: false });
            const log = join(root, 'doc', 'log.jsonl');
            let planted = false;
            H.before = (call, p) => {
                if (call === 'open' && p === log && !planted) {
                    planted = true;
                    fs.writeFileSync(log, held);
                }
            };
            expect(await outcome(s.create('doc', snap(0)))).toBe('document doc has a log but no snapshot; refusing to overwrite it');
            H.before = null;
            expect(fs.readFileSync(log, 'utf8')).toBe(held);
            expect(fs.existsSync(join(root, 'doc', 'snapshot.json'))).toBe(false);
        });
    }

    /** the snapshot at its path is replaced by a copy of itself (the same text, another file) */
    const another = (file: string) => {
        fs.copyFileSync(file, `${file}.copy`);
        fs.renameSync(`${file}.copy`, file);
    };

    it('S14 / REQ-S97 / REQ-S27: no log, and the snapshot replaced while the log is looked for: no notice, no new log; the load fails', async () => {
        const root = join(tempDir(), 'data');
        await build(root, 0, 0);
        const log = join(root, 'doc', 'log.jsonl');
        fs.unlinkSync(log);
        const notices: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        let done = false;
        H.before = (call, p) => {
            if (!done && call === 'stat' && p === log) {
                done = true;
                another(join(root, 'doc', 'snapshot.json'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(NOT_THE_FILE);
        expect(notices).toEqual([]);
        expect(fs.existsSync(log)).toBe(false);
    });

    it('S15 / REQ-S97: a torn last line, and the snapshot replaced after the log was read: the torn line is not cut; the load fails', async () => {
        const root = join(tempDir(), 'data');
        await build(root, 2, 0);
        const log = join(root, 'doc', 'log.jsonl');
        fs.appendFileSync(log, '{"rev":3,"cl');
        const before = fs.readFileSync(log, 'utf8');
        let done = false;
        // the size of the log, read right after the scan (an fstat without bigints)
        H.before = (call, p, a) => {
            if (!done && call === 'fstat' && p === log && !big(a)) {
                done = true;
                another(join(root, 'doc', 'snapshot.json'));
            }
        };
        expect(await outcome(new FileStorage(root, { fsync: false }).load('doc'))).toMatch(NOT_THE_FILE);
        expect(done).toBe(true);
        expect(fs.readFileSync(log, 'utf8')).toBe(before);
    });

    it('S21 / REQ-S97 / REQ-S37: a log that ends before the snapshot, and the snapshot replaced right before the log is set aside (R16SA-2: as the log is closed for it, before anything is told): the log is not set aside, nobody is told; the load fails', async () => {
        const root = join(tempDir(), 'data');
        await build(root, 2, 2);
        const log = join(root, 'doc', 'log.jsonl');
        const first = `${fs.readFileSync(log, 'utf8').split('\n')[0]!}\n`;
        fs.writeFileSync(log, first);
        const notices: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        let done = false;
        H.before = (call, p) => {
            if (!done && call === 'close' && p === log) {
                done = true;
                another(join(root, 'doc', 'snapshot.json'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(NOT_THE_FILE);
        expect(done).toBe(true);
        expect(notices).toEqual([]);
        expect(fs.readdirSync(join(root, 'doc')).filter((f) => f.startsWith('log.jsonl.before'))).toEqual([]);
        expect(fs.readFileSync(log, 'utf8')).toBe(first);
    });

    for (const which of ['log.jsonl', 'snapshot.json'] as const) {
        it(`S19 / S20 / REQ-S97: ${which} replaced by a copy of itself right before the load remembers the document: the load fails`, async () => {
            const root = join(tempDir(), 'data');
            await build(root, 1, 0);
            let done = false;
            // the last thing a load does by path before its last comparisons: it takes away what a crash left at log.jsonl.tmp
            H.before = (call, p) => {
                if (!done && call === 'unlink' && p.endsWith('/doc/log.jsonl.tmp')) {
                    done = true;
                    another(join(root, 'doc', which));
                }
            };
            expect(await outcome(new FileStorage(root, { fsync: false }).load('doc'))).toMatch(NOT_THE_FILE);
            expect(done).toBe(true);
        });
    }

    /** a file of another directory put at `path` (the root replaced and put back, done here by putting another file there) */
    const foreign = (path: string) => {
        fs.writeFileSync(`${path}.foreign`, 'FOREIGN\n');
        fs.renameSync(`${path}.foreign`, path);
    };
    for (const variant of ['the copy', 'the log', 'after the rename'] as const) {
        it(`S23 / S24 / S25 / REQ-S97 / REQ-S35: the rewrite of the log, with another file at the path of ${variant}: nothing is renamed over the log, and the rewrite is not taken for done`, async () => {
            const root = join(tempDir(), 'data');
            await build(root, 5, 0);
            const s = new FileStorage(root, { fsync: false, compactAboveBytes: 1, keepTail: 1 });
            await s.load('doc');
            const log = join(root, 'doc', 'log.jsonl');
            const before = fs.readFileSync(log, 'utf8');
            let armed = false;
            let done = false;
            H.before = (call, p) => {
                if (call === 'open' && p === `${log}.tmp`) armed = true;
                else if (armed && !done && call === 'read' && variant !== 'after the rename') {
                    done = true;
                    if (variant === 'the copy') {
                        fs.unlinkSync(`${log}.tmp`);
                        fs.writeFileSync(`${log}.tmp`, 'FOREIGN\n');
                    } else foreign(log);
                }
            };
            H.after = (call, p) => {
                if (variant === 'after the rename' && !done && call === 'rename' && p === `${log}.tmp`) {
                    done = true;
                    foreign(log);
                }
            };
            expect(await outcome(s.saveSnapshot('doc', snap(4)))).toMatch(NOT_THE_FILE);
            expect(done).toBe(true);
            if (variant === 'the copy') expect(fs.readFileSync(log, 'utf8')).toBe(before);
            if (variant === 'the log') expect(fs.readFileSync(log, 'utf8')).toBe('FOREIGN\n');
            // a document whose rewrite was not done is refused until it is loaded again (REQ-S52)
            expect(await outcome(s.append('doc', entry(6)))).not.toBe('resolved');
        });
    }

    it('M2 / M3 / 06 §5: a backup of MemoryStorage does not move with the document, and a restore does not share with the backup', async () => {
        const s = new MemoryStorage();
        await s.create('d', snap(0));
        await s.append('d', entry(1));
        const backup = s.backup('d');
        await s.append('d', entry(2));
        s.restore('d', backup);
        expect((await s.load('d'))!.entries.map((e) => e.rev)).toEqual([1]);
        await s.append('d', entry(2));
        s.restore('d', backup);
        expect((await s.load('d'))!.entries.map((e) => e.rev)).toEqual([1]);
    });
});

describe('F132 / REQ-S90: the root is looked at after the look for the log', () => {
    it('a root replaced right before the log is looked for, by a directory whose log is damaged: the load fails because the root is another, not with that directory\'s damage', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const other = join(top, 'other');
        await build(root, 3, 0);
        await build(other, 3, 0, 'r2');
        fs.writeFileSync(join(other, 'doc', 'log.jsonl'), 'not an entry\n');
        let done = false;
        H.before = (call, p) => {
            if (!done && call === 'stat' && p === join(root, 'doc', 'log.jsonl')) {
                done = true;
                swap(root, other);
            }
        };
        expect(await outcome(new FileStorage(root, { fsync: false }).load('doc'))).toMatch(REPLACED);
        expect(done).toBe(true);
    });
});

describe('R10SA-4 / REQ-S115 / 06 §5: both storages read a line the storage never writes the same way', () => {
    const odd = [
        ['a second "rev"', '{"rev":1,"client":"c","seq":1,"user":"u","ops":[],"h":"h1","rev":2}'],
        ['"rev" not first', '{"client":"c","rev":1,"seq":1,"user":"u","ops":[],"h":"h1"}'],
        ['a revision that is an exponent', '{"rev":1e0,"client":"c","seq":1,"user":"u","ops":[],"h":"h1"}'],
        ['no JSON', '{"rev":1,"client":'],
        ['a revision that is none', '{"rev":01,"client":"c","seq":1,"user":"u","ops":[],"h":"h1"}'],
    ] as const;
    for (const [what, line] of odd) {
        it(`${what}: FileStorage and MemoryStorage both refuse the load as a corrupt log, and MemoryStorage's saveSnapshot changes nothing`, async () => {
            const root = join(tempDir(), 'data');
            await build(root, 0, 0);
            fs.writeFileSync(join(root, 'doc', 'log.jsonl'), `${line}\n${JSON.stringify(entry(2))}\n`);
            const file = await outcome(new FileStorage(root, { fsync: false }).load('doc'));
            const m = new MemoryStorage();
            m.keepTail = 0;
            m.restore('doc', { snapshot: JSON.stringify(snap(0)), at: 0, entries: [line, JSON.stringify(entry(2))], last: 2 });
            const memory = await outcome(m.load('doc'));
            expect(file).toMatch(/^corrupt log for doc at byte 0$/);
            expect(memory).toMatch(/^corrupt log for doc at entry 0$/);
            if (what !== '"rev" not first') return;
            // the revision is not guessed by parsing the line (REQ-S53): the snapshot that would drop it is refused
            const before = JSON.stringify(m.backup('doc'));
            expect(await outcome(m.saveSnapshot('doc', snap(2)))).toMatch(/^corrupt log for doc at entry 0$/);
            expect(JSON.stringify(m.backup('doc'))).toBe(before);
        });
    }
});

describe('LIM-100 / REQ-S115: what a history put back as a whole holds, MemoryStorage leaves to the room', () => {
    const cases = [
        { what: 'a gap between two entries', at: 0, revs: [1, 2, 4], file: /^log gap for doc: expected 3, found 4$/, memory: '1,2,4 | ' },
        { what: 'entries that do not continue the snapshot', at: 0, revs: [2, 3], file: /^log for doc does not continue the snapshot$/, memory: '2,3 | ' },
        { what: 'a log that ends before the snapshot', at: 3, revs: [1, 2], file: /^ \| $/, memory: ' | 1,2' },
    ];
    for (const c of cases) {
        it(`${c.what}: FileStorage ${c.at ? 'puts the log aside' : 'refuses the load'}, MemoryStorage hands it out as it is`, async () => {
            const root = join(tempDir(), 'data');
            await build(root, 0, 0);
            const lines = c.revs.map((r) => JSON.stringify(entry(r)));
            fs.writeFileSync(join(root, 'doc', 'snapshot.json'), JSON.stringify(snap(c.at)));
            fs.writeFileSync(join(root, 'doc', 'log.jsonl'), lines.map((l) => `${l}\n`).join(''));
            const shown = (l: Awaited<ReturnType<Storage['load']>>) => `${l!.entries.map((e) => e.rev).join(',')} | ${(l!.tail ?? []).map((e) => e.rev).join(',')}`;
            const notices: string[] = [];
            const file = await new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) }).load('doc').then(shown, (e: Error) => e.message);
            const m = new MemoryStorage();
            m.restore('doc', { snapshot: JSON.stringify(snap(c.at)), at: c.at, entries: lines, last: c.revs.at(-1) });
            expect(file).toMatch(c.file);
            expect(notices.length).toBe(c.at ? 1 : 0);
            expect(await m.load('doc').then(shown)).toBe(c.memory);
        });
    }
});

describe('R10SB-1 / REQ-S111: what onNotice returns is observed', () => {
    for (const [what, notice] of [
        ['an async function that rejects', async () => {
            throw new Error('the logging service is down');
        }],
        ['a thenable whose then throws', () => ({
            then() {
                throw new Error('then throws');
            },
        })],
    ] as const) {
        it(`${what}: the load goes on, and no rejection is left unhandled (it would end the process)`, async () => {
            const root = join(tempDir(), 'data');
            await build(root, 0, 0);
            fs.unlinkSync(join(root, 'doc', 'log.jsonl'));
            const unhandled: unknown[] = [];
            const record = (r: unknown) => void unhandled.push(r);
            process.on('unhandledRejection', record);
            try {
                const s = new FileStorage(root, { fsync: false, onNotice: notice as never });
                expect((await s.load('doc'))!.snapshot.rev).toBe(0);
                await new Promise((r) => setTimeout(r, 30));
            } finally {
                process.off('unhandledRejection', record);
            }
            expect(unhandled).toEqual([]);
        });
    }
});

describe('QB3: a load whose look at the log it opened fails closes the log', () => {
    it('an fstat of the log that fails (EIO) leaves no descriptor open', async () => {
        const root = join(tempDir(), 'data');
        await build(root, 1, 0);
        const log = join(root, 'doc', 'log.jsonl');
        let failed = false;
        H.before = (call, p, a) => {
            if (!failed && call === 'fstat' && p === log && big(a)) {
                failed = true;
                throw Object.assign(new Error('EIO: i/o error, fstat'), { code: 'EIO' });
            }
        };
        H.open.clear();
        expect(await outcome(new FileStorage(root, { fsync: false }).load('doc'))).toMatch(/EIO/);
        H.before = null;
        expect(failed).toBe(true);
        expect([...H.open].map((fd) => H.paths.get(fd))).toEqual([]);
    });
});

describe('REQ-S114: load hands over plain data (the premise of LIM-85)', () => {
    /** what is not plain data in `x`: an accessor, a Proxy, a prototype other than Object.prototype or Array.prototype */
    function notPlain(x: unknown, at = '$', out: string[] = []): string[] {
        if (typeof x !== 'object' || x === null) return out;
        if (types.isProxy(x)) out.push(`${at}: a Proxy`);
        const proto = Object.getPrototypeOf(x);
        if (proto !== (Array.isArray(x) ? Array.prototype : Object.prototype)) out.push(`${at}: prototype ${String(proto?.constructor?.name)}`);
        for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(x))) {
            if (d.get || d.set) out.push(`${at}.${k}: an accessor`);
            else notPlain(d.value, `${at}.${k}`, out);
        }
        return out;
    }
    for (const kind of ['FileStorage', 'MemoryStorage'] as const) {
        it(`${kind}: the snapshot, the entries and the tail a load hands over are parsed JSON, nothing else`, async () => {
            const s: Storage = kind === 'FileStorage' ? new FileStorage(join(tempDir(), 'data'), { fsync: false, compactAboveBytes: 0, keepTail: 2 }) : Object.assign(new MemoryStorage(), { keepTail: 2 });
            await s.create('doc', { ...snap(0), data: { sheets: [{ id: 's', cells: { 0: { 0: { v: 1 } } } }], nested: [[1, { a: null }]] } });
            for (let r = 1; r <= 4; r++) await s.append('doc', { ...entry(r), ops: [{ t: 'rows.insert', sheet: 's', at: 0, n: r }] } as Entry);
            await s.saveSnapshot('doc', snap(3));
            const loaded = (await s.load('doc'))!;
            expect(loaded.tail!.length).toBe(2);
            expect(loaded.entries.length).toBe(1);
            expect(notPlain(loaded)).toEqual([]);
            // made by this load, shared with nothing: a change to it is no change to what the storage holds
            const before = JSON.stringify(loaded);
            (loaded.snapshot.data as { tag: string }).tag = 'changed';
            loaded.entries[0]!.ops.length = 0;
            loaded.tail!.pop();
            expect(JSON.stringify(await s.load('doc'))).toBe(before);
        });
    }
});
