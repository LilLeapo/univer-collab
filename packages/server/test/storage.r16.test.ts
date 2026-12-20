/**
 * Round 16 of the storage review (06 REQ-S174, REQ-S26, REQ-S27, REQ-S37, REQ-S39, REQ-S52, REQ-S57,
 * REQ-S119, REQ-S137, REQ-S139, REQ-S140; 10 LIM-101, LIM-114, LIM-151; findings R16SA-1, R16SA-2, R16SA-3, R16SA-5,
 * R16SA-6, R16SB-1, R16SB-2, R16SB-4). The double-fault table: every close, unlink and rename `FileStorage` makes, with
 * the step before it failing or not, and the clean-up failing or not, judged by the one rule of REQ-S174 (the call ends
 * with the first failure, a refusal with its mark; the clean-up is done anyway, what it throws dropped; the operator is
 * told only what is true, once). Also the killers of A's MA8 (REQ-S137) and of B's SB17, SB18 (`MemoryStorage` looks at
 * the id first), and A's QA1 (a cause of a temporary snapshot that cannot be made is told again after a snapshot was stored).
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage, MemoryStorage } from '../src/index';

/**
 * Faults of the file system, by call and path (`fail` returns the code to throw, or null): `open`, `write`, `fsync`,
 * `fstat`, `rename` (by the new name), `unlink`, `link` (by the new name), `stat`, `lstat` fail before the call; `close`
 * after the descriptor was let go (a write the system reports late). `read`: what a read of that file at that position
 * gives (`corrupt`: its first byte is not what is on the disk; `short`: nothing, as at the end of the file). `paths`: the
 * descriptors open now, by the path they were opened at. `twice` (R17SB-3 of round 17): the numbers closed that were not
 * open through this layer, a second close of a number already closed (B's SA29, SA30); such a close is not made (it
 * could close a file somebody else in the process opened since) and fails with EBADF, as a close of a free number does.
 * Every test of this file ends with none (`afterEach`).
 */
const H = vi.hoisted(() => ({
    fail: null as null | ((call: string, path: string) => string | null),
    read: null as null | ((path: string, position: number) => 'corrupt' | 'short' | null),
    paths: new Map<number, string>(),
    twice: [] as number[],
}));
vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>();
    const maybe = (call: string, p: string) => {
        const code = H.fail?.(call, p);
        if (code) throw Object.assign(new Error(`${code}: injected, ${call} '${p}'`), { code });
    };
    const pathOf = (fd: number) => H.paths.get(fd) ?? '';
    return {
        ...fs,
        openSync: ((p: string, f?: unknown, m?: unknown) => {
            maybe('open', String(p));
            const fd = (fs.openSync as (...a: unknown[]) => number)(p, f, m);
            H.paths.set(fd, String(p));
            return fd;
        }) as typeof fs.openSync,
        closeSync: ((fd: number) => {
            if (!H.paths.has(fd)) {
                H.twice.push(fd);
                throw Object.assign(new Error(`EBADF: bad file descriptor, close (${fd}: closed already, the fault layer)`), { code: 'EBADF' });
            }
            const p = pathOf(fd);
            H.paths.delete(fd);
            fs.closeSync(fd);
            maybe('close', p);
        }) as typeof fs.closeSync,
        writeSync: ((fd: number, ...rest: unknown[]) => {
            maybe('write', pathOf(fd));
            return (fs.writeSync as (...a: unknown[]) => number)(fd, ...rest);
        }) as typeof fs.writeSync,
        fsyncSync: ((fd: number) => {
            maybe('fsync', pathOf(fd));
            fs.fsyncSync(fd);
        }) as typeof fs.fsyncSync,
        fstatSync: ((fd: number, o?: unknown) => {
            maybe('fstat', pathOf(fd));
            return (fs.fstatSync as (...a: unknown[]) => unknown)(fd, o);
        }) as typeof fs.fstatSync,
        readSync: ((fd: number, buf: Buffer, off: number, len: number, pos: number) => {
            const how = H.read?.(pathOf(fd), pos) ?? null;
            if (how === 'short') return 0;
            const n = fs.readSync(fd, buf, off, len, pos);
            if (how === 'corrupt' && n > 0) buf[off] = 0x58;
            return n;
        }) as typeof fs.readSync,
        renameSync: ((from: string, to: string) => {
            maybe('rename', String(to));
            fs.renameSync(from, to);
        }) as typeof fs.renameSync,
        unlinkSync: ((p: string) => {
            maybe('unlink', String(p));
            fs.unlinkSync(p);
        }) as typeof fs.unlinkSync,
        linkSync: ((from: string, to: string) => {
            maybe('link', String(to));
            fs.linkSync(from, to);
        }) as typeof fs.linkSync,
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
    H.read = null;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    // R17SB-3: no number is closed twice, whatever failed
    expect(H.twice.splice(0), 'numbers closed twice').toEqual([]);
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r16-')));
    dirs.push(dir);
    return dir;
}

const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, who = 'c'): Entry => ({ rev, client: who, seq: rev, user: who, ops: [], h: `${who}${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error & { reload?: unknown }) => `${e.reload === true ? '(reload) ' : ''}${e.message}`);
const lines = (p: string): number => readFileSync(p, 'utf8').split('\n').filter((l) => l !== '').length;

/**
 * A document `doc` made by a storage (`s`) of its own: created at 0, appended 1 to 3. `again()`: another storage on the
 * same root, with the same options, which has not read it. `aside()`: its log made to end before its snapshot (the
 * snapshot at 3, the log 1 to 2), as a backup put back (REQ-S37).
 */
async function made(o: { fsync?: boolean; compact?: boolean; keepTail?: number; notice?: () => void } = {}) {
    const root = join(tempDir(), 'data');
    const notices: string[] = [];
    const opts = {
        fsync: o.fsync ?? false,
        onNotice: (_u: string, m: string) => {
            notices.push(m);
            o.notice?.();
        },
        ...(o.compact === true ? { compactAboveBytes: 0, keepTail: o.keepTail ?? 1 } : {}),
    };
    const s = new FileStorage(root, opts);
    await s.create('doc', snap(0));
    for (let r = 1; r <= 3; r++) await s.append('doc', entry(r));
    const dir = join(root, 'doc');
    const log = join(dir, 'log.jsonl');
    return {
        root,
        dir,
        log,
        snapshot: join(dir, 'snapshot.json'),
        s,
        notices,
        again: () => new FileStorage(root, opts),
        aside: () => {
            writeFileSync(log, readFileSync(log, 'utf8').split('\n').slice(0, 2).map((l) => `${l}\n`).join(''));
            writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snap(3)));
        },
    };
}
type Made = Awaited<ReturnType<typeof made>>;

/** what a call left: how it ended, the descriptors under the root still open, the names in the document's directory, what the operator was told */
interface Got {
    result: string;
    open: string[];
    names: string[];
    told: string[];
}
async function after(m: Made, call: Promise<unknown>, dir = m.dir): Promise<Got> {
    const result = await outcome(call);
    H.fail = null;
    H.read = null;
    return { result, open: [...H.paths.values()].filter((p) => p.startsWith(m.root)), names: readdirSync(dir).sort(), told: [...m.notices] };
}
/** what a row expects: `result` and each of `told` as patterns (or the very text) */
function want(result: string | RegExp, names: string[], told: (string | RegExp)[] = []): unknown {
    const as = (x: string | RegExp) => (typeof x === 'string' ? x : expect.stringMatching(x));
    return { result: as(result), open: [], names: [...names].sort(), told: told.map(as) };
}
/** a fault at one call of one path, the `nth` of them from now (0: the first) */
function at(call: string, path: string, code: string, nth = 0): (c: string, p: string) => string | null {
    let n = 0;
    return (c, p) => (c === call && p === path && n++ === nth ? code : null);
}
/** the first fault that applies */
const both = (...fs: ((c: string, p: string) => string | null)[]) => (c: string, p: string) => fs.reduce<string | null>((x, f) => x ?? f(c, p), null);
const NONE = () => null;
const DOC = ['log.jsonl', 'snapshot.json'];

describe('R16 / REQ-S174: the double-fault table (every close, unlink and rename × the step before it failing or not × its clean-up failing or not)', () => {
    // the clean-up of each row works, or fails too (EIO)
    for (const cleanup of ['works', 'fails'] as const) {
        const too = (call: string, path: string) => (cleanup === 'fails' ? at(call, path, 'EIO') : NONE);

        describe(`the clean-up ${cleanup}`, () => {
            // ---- closes ----
            it('close in openHere (load, the snapshot): its fstat fails: the load fails with the fstat\'s error', async () => {
                const m = await made();
                H.fail = both(at('fstat', m.snapshot, 'EIO'), too('close', m.snapshot));
                expect(await after(m, m.again().load('doc'))).toEqual(want(`EIO: injected, fstat '${m.snapshot}'`, DOC));
            });

            it('close of the snapshot read (load): its fsync fails: the load fails with the fsync\'s error', async () => {
                const m = await made({ fsync: true });
                H.fail = both(at('fsync', m.snapshot, 'EIO'), too('close', m.snapshot));
                expect(await after(m, m.again().load('doc'))).toEqual(want(`EIO: injected, fsync '${m.snapshot}'`, DOC));
            });

            it('close of the log read (load): its fsync fails: the load fails with the fsync\'s error', async () => {
                const m = await made({ fsync: true });
                H.fail = both(at('fsync', m.log, 'EIO'), too('close', m.log));
                expect(await after(m, m.again().load('doc'))).toEqual(want(`EIO: injected, fsync '${m.log}'`, DOC));
            });

            it('close of a directory synced (load): its fsync fails: the load fails with the fsync\'s error', async () => {
                const m = await made({ fsync: true });
                H.fail = both(at('fsync', m.dir, 'EIO'), too('close', m.dir));
                expect(await after(m, m.again().load('doc'))).toEqual(want(`EIO: injected, fsync '${m.dir}'`, DOC));
            });

            it('R16SB-1: close of a temporary snapshot (saveSnapshot): its write fails: the call fails with the write\'s error, and the file is taken away', async () => {
                const m = await made();
                const tmp = `${m.snapshot}.tmp`;
                H.fail = both(at('write', tmp, 'EIO'), too('close', tmp));
                expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want(`EIO: injected, write '${tmp}'`, DOC));
            });

            it('R16SB-1: close of a temporary snapshot (saveSnapshot): its write fails with ENOSPC: the call fails with it, and the operator is told so once (REQ-S139)', async () => {
                const m = await made();
                const tmp = `${m.snapshot}.tmp`;
                H.fail = both(at('write', tmp, 'ENOSPC'), too('close', tmp));
                const first = await after(m, m.s.saveSnapshot('doc', snap(3)));
                H.fail = both(at('write', tmp, 'ENOSPC'), too('close', tmp));
                const second = await after(m, m.s.saveSnapshot('doc', snap(3)));
                const told = [new RegExp(`^the temporary file ${tmp} could not be made \\(ENOSPC: injected, write '${tmp}'\\): the snapshot of doc is not stored`)];
                expect([first, second]).toEqual([want(`ENOSPC: injected, write '${tmp}'`, DOC, told), want(`ENOSPC: injected, write '${tmp}'`, DOC, told)]);
            });

            it('close of the log in an append: the fstat after its open fails: the append fails with the fstat\'s error', async () => {
                const m = await made();
                H.fail = both(at('fstat', m.log, 'EIO'), too('close', m.log));
                expect(await after(m, m.s.append('doc', entry(4)))).toEqual(want(`EIO: injected, fstat '${m.log}'`, DOC));
                expect(await outcome(m.s.append('doc', entry(4)))).toBe('resolved');
            });

            for (const call of ['append', 'saveSnapshot'] as const) {
                it(`R16SA-3, R16SB-2: close of a log changed behind the storage (${call}): the call fails with the refusal, with its mark (REQ-S52, REQ-S57), and the refusal is kept`, async () => {
                    const m = await made();
                    appendFileSync(m.log, `${JSON.stringify({ rev: 4 })}\n`);
                    H.fail = too('close', m.log);
                    const run = () => (call === 'append' ? m.s.append('doc', entry(4)) : m.s.saveSnapshot('doc', snap(3)));
                    expect(await after(m, run())).toEqual(want(/^\(reload\) the log of doc was changed by somebody else: /, DOC));
                    expect(await outcome(run())).toMatch(/^\(reload\) the log of doc was changed by somebody else: .*\(no write is taken before the document is loaded again\)$/);
                });
            }

            it('close of a new log (create): its fsync fails: the create fails with the fsync\'s error', async () => {
                const m = await made({ fsync: true });
                const log = join(m.root, 'other', 'log.jsonl');
                H.fail = both(at('fsync', log, 'EIO'), too('close', log));
                expect(await after(m, m.s.create('other', snap(0)), join(m.root, 'other'))).toEqual(want(`EIO: injected, fsync '${log}'`, ['log.jsonl']));
            });

            it('R16SB-1: close of the log in an append: its write fails: the append fails with the write\'s error', async () => {
                const m = await made();
                H.fail = both(at('write', m.log, 'EIO'), too('close', m.log));
                expect(await after(m, m.s.append('doc', entry(4)))).toEqual(want(`EIO: injected, write '${m.log}'`, DOC));
                expect([await outcome(m.s.append('doc', entry(4))), lines(m.log)]).toEqual(['resolved', 4]);
            });

            it('close of the log a snapshot reads (REQ-S140): the snapshot is refused: the call fails with that, and nobody is told of the close', async () => {
                const m = await made();
                H.fail = too('close', m.log);
                expect(await after(m, m.s.saveSnapshot('doc', snap(9)))).toEqual(want('snapshot of doc at 9 is beyond the log, which ends at 3', DOC));
            });

            it('R16SA-5: close of the shortened copy (saveSnapshot): a line of the log is not an entry when it is copied: the snapshot is refused with its mark, and the copy taken away', async () => {
                const m = await made({ compact: true });
                H.read = (p) => (p === m.log ? 'corrupt' : null);
                H.fail = too('close', `${m.log}.tmp`);
                expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want('(reload) corrupt log for doc at byte 0', DOC));
            });

            it('R16SA-5: close of the shortened copy (saveSnapshot): the log is cut short while it is copied: the snapshot is refused with its mark, and the copy taken away', async () => {
                const m = await made({ compact: true });
                const size = readFileSync(m.log).length;
                H.read = (p, pos) => (p === m.log && pos > 0 && pos < size ? 'short' : null);
                H.fail = too('close', `${m.log}.tmp`);
                expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want(new RegExp(`^\\(reload\\) the log ${m.log} ends at byte \\d+, before the ${size} bytes left in it$`), DOC));
            });

            // ---- unlinks ----
            it('unlink of a temporary snapshot that cannot be written (saveSnapshot): the call fails with the write\'s error; what is left is taken away by the next one', async () => {
                const m = await made();
                const tmp = `${m.snapshot}.tmp`;
                let wrote = false;
                H.fail = (c, p) => {
                    if (c === 'write' && p === tmp) {
                        wrote = true;
                        return 'EIO';
                    }
                    return wrote && c === 'unlink' && p === tmp && cleanup === 'fails' ? 'EIO' : null;
                };
                expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want(`EIO: injected, write '${tmp}'`, cleanup === 'fails' ? [...DOC, 'snapshot.json.tmp'] : DOC));
                expect([await outcome(m.s.saveSnapshot('doc', snap(3))), readdirSync(m.dir).sort()]).toEqual(['resolved', DOC]);
            });

            it('R16SA-2 (REQ-S27 step 3): unlink of a new log the operator could not be told of: the load fails with what the notice threw; the next load tells, unless the log could not be taken away (LIM-151)', async () => {
                let down = true;
                const m = await made({
                    notice: () => {
                        if (down) throw new Error('the logger is down');
                    },
                });
                unlinkSync(m.log);
                H.fail = too('unlink', m.log);
                const got = await after(m, m.again().load('doc'));
                down = false;
                const next = await outcome(m.again().load('doc'));
                const told = /^no log next to the snapshot at revision 0; a new one starts at the snapshot/;
                expect([got, next, m.notices.length]).toEqual(
                    cleanup === 'fails'
                        ? [want('the logger is down', DOC, [told]), 'resolved', 1]
                        : [want('the logger is down', ['snapshot.json'], [told]), 'resolved', 2],
                );
            });

            // ---- renames ----
            it('R16SA-2 (REQ-S37): rename of a log set aside back to its name, after the notice threw: the load fails with what the notice threw; the log is back, unless the rename failed (LIM-151)', async () => {
                let down = true;
                const m = await made({
                    notice: () => {
                        if (down) throw new Error('the logger is down');
                    },
                });
                m.aside();
                const before = readFileSync(m.log, 'utf8');
                H.fail = too('rename', m.log);
                const got = await after(m, m.again().load('doc'));
                down = false;
                const told = new RegExp(`it is moved to ${m.log}\\.before-3 and a new log starts at the snapshot$`);
                if (cleanup === 'works') {
                    expect([got, readFileSync(m.log, 'utf8')]).toEqual([want('the logger is down', DOC, [told]), before]);
                    // the next load finds it as this one did, and tells again
                    expect([await outcome(m.again().load('doc')), m.notices.length, readFileSync(`${m.log}.before-3`, 'utf8')]).toEqual(['resolved', 2, before]);
                } else {
                    // the new log is taken away, the old one is left where it was set aside: the next load makes a new one and says so
                    expect([got, readFileSync(`${m.log}.before-3`, 'utf8')]).toEqual([want('the logger is down', ['log.jsonl.before-3', 'snapshot.json'], [told]), before]);
                    expect(await outcome(m.again().load('doc'))).toBe('resolved');
                    expect(m.notices[1]).toMatch(/^no log next to the snapshot at revision 3; a new one starts at the snapshot/);
                }
            });

            it('R16SA-2 (REQ-S37): the new log cannot be made after the old one was set aside: the load fails with the open\'s error, the old log is put back (unless that rename fails, LIM-151), nobody is told', async () => {
                const m = await made();
                m.aside();
                // the first open of the log is the load's, the second the new log's
                H.fail = both(at('open', m.log, 'EIO', 1), too('rename', m.log));
                expect(await after(m, m.again().load('doc'))).toEqual(want(`EIO: injected, open '${m.log}'`, cleanup === 'works' ? DOC : ['log.jsonl.before-3', 'snapshot.json']));
            });

            it('rename of a temporary snapshot (saveSnapshot) fails: the call fails with the rename\'s error; the temporary file is taken away, unless that fails', async () => {
                const m = await made();
                let renamed = false;
                H.fail = (c, p) => {
                    if (c === 'rename' && p === m.snapshot) {
                        renamed = true;
                        return 'EIO';
                    }
                    return renamed && cleanup === 'fails' && c === 'unlink' && p === `${m.snapshot}.tmp` ? 'EIO' : null;
                };
                expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want(`EIO: injected, rename '${m.snapshot}'`, cleanup === 'fails' ? [...DOC, 'snapshot.json.tmp'] : DOC));
            });

            it('link of a temporary snapshot (create) fails: the create fails with the link\'s error; the temporary file is taken away, unless that fails', async () => {
                const m = await made();
                const snapshot = join(m.root, 'other', 'snapshot.json');
                let linked = false;
                H.fail = (c, p) => {
                    if (c === 'link' && p === snapshot) {
                        linked = true;
                        return 'EIO';
                    }
                    return linked && cleanup === 'fails' && c === 'unlink' && p === `${snapshot}.tmp` ? 'EIO' : null;
                };
                expect(await after(m, m.s.create('other', snap(0)), join(m.root, 'other'))).toEqual(want(`EIO: injected, link '${snapshot}'`, cleanup === 'fails' ? ['log.jsonl', 'snapshot.json.tmp'] : ['log.jsonl']));
            });

            it('rename of the shortened copy (saveSnapshot) fails: the snapshot is stored, the operator told (REQ-S140); the copy is taken away, unless that fails', async () => {
                const m = await made({ compact: true });
                const copy = `${m.log}.tmp`;
                let renamed = false;
                H.fail = (c, p) => {
                    if (c === 'rename' && p === m.log) {
                        renamed = true;
                        return 'EIO';
                    }
                    return renamed && cleanup === 'fails' && c === 'unlink' && p === copy ? 'EIO' : null;
                };
                const got = await after(m, m.s.saveSnapshot('doc', snap(3)));
                expect(got).toEqual(want('resolved', cleanup === 'fails' ? [...DOC, 'log.jsonl.tmp'] : DOC, [new RegExp(`^the log of doc could not be shortened after the snapshot at revision 3 was stored.*: EIO: injected, rename '${m.log}' \\(REQ-S140\\)$`)]));
                expect(lines(m.log)).toBe(3);
            });
        });
    }

    describe('the step before works, and the close fails: the call fails with the close\'s error (REQ-S39 point 1), but a snapshot stored (REQ-S140)', () => {
        for (const [what, prepare] of [
            ['the snapshot read (load)', (m: Made) => [m.snapshot, () => m.again().load('doc')]],
            ['the log read (load)', (m: Made) => [m.log, () => m.again().load('doc')]],
            ['a directory synced (load)', (m: Made) => [m.dir, () => m.again().load('doc')]],
            ['a temporary snapshot (saveSnapshot)', (m: Made) => [`${m.snapshot}.tmp`, () => m.s.saveSnapshot('doc', snap(3))]],
            ['the log in an append', (m: Made) => [m.log, () => m.s.append('doc', entry(4))]],
            ['R15SA-4: the log set aside (load), before anything is changed or told', (m: Made) => {
                m.aside();
                return [m.log, () => m.again().load('doc')];
            }],
        ] as const) {
            it(`close of ${what}`, async () => {
                const m = await made({ fsync: true });
                const [path, run] = (prepare as (m: Made) => [string, () => Promise<unknown>])(m);
                H.fail = at('close', path, 'EIO');
                expect(await after(m, run())).toEqual(want(`EIO: injected, close '${path}'`, DOC));
            });
        }

        it('close of a new log (create)', async () => {
            const m = await made();
            const log = join(m.root, 'other', 'log.jsonl');
            H.fail = at('close', log, 'EIO');
            expect(await after(m, m.s.create('other', snap(0)), join(m.root, 'other'))).toEqual(want(`EIO: injected, close '${log}'`, ['log.jsonl']));
        });

        it('close of the log a snapshot reads: the snapshot is stored, and the operator is told of the close once', async () => {
            const m = await made();
            H.fail = at('close', m.log, 'EIO');
            expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want('resolved', DOC, [new RegExp(`^the log of doc could not be closed after the snapshot at revision 3 was stored: EIO: injected, close '${m.log}'`)]));
        });

        for (const keepTail of [1, 100]) {
            it(`close of the shortened copy (${keepTail === 1 ? 'before its rename' : 'nothing to leave out'}): the snapshot is stored, the operator told (REQ-S140), the copy taken away`, async () => {
                const m = await made({ compact: true, keepTail });
                H.fail = at('close', `${m.log}.tmp`, 'EIO');
                expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want('resolved', DOC, [/^the log of doc could not be shortened after the snapshot at revision 3 was stored.*: EIO: injected, close /]));
                expect(lines(m.log)).toBe(3);
            });
        }
    });

    describe('R16SA-1 / REQ-S119, REQ-S139: unlink of what is at the name of a temporary file, by what is there and the system\'s code', () => {
        it('nothing there, on a file system mounted read-only (Linux answers EROFS to the unlink too): the call fails with the create\'s error, and the operator is told the true cause once (the temporary file cannot be made), never that something is there', async () => {
            const m = await made();
            const tmp = `${m.snapshot}.tmp`;
            const ro = (c: string, p: string) => ((c === 'unlink' || c === 'open') && p === tmp ? 'EROFS' : null);
            H.fail = ro;
            const first = await after(m, m.s.saveSnapshot('doc', snap(3)));
            H.fail = ro;
            const second = await after(m, m.s.saveSnapshot('doc', snap(3)));
            const told = [new RegExp(`^the temporary file ${tmp} could not be made \\(EROFS: injected, open '${tmp}'\\): the snapshot of doc is not stored, and every snapshot of it fails so until the operator lets this process make files in its directory again`)];
            expect([first, second]).toEqual([want(`EROFS: injected, open '${tmp}'`, DOC, told), want(`EROFS: injected, open '${tmp}'`, DOC, told)]);
            expect(await outcome(m.s.saveSnapshot('doc', snap(3)))).toBe('resolved');
        });

        it('nothing there, and the unlink fails all the same (EIO): the name is free, the snapshot is stored, nobody is told', async () => {
            const m = await made();
            H.fail = at('unlink', `${m.snapshot}.tmp`, 'EIO');
            expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want('resolved', DOC));
        });

        it('a file there that the unlink fails to take away with EIO (it may pass): the call fails with that error, nobody is told; the next snapshot takes it away', async () => {
            const m = await made();
            const tmp = `${m.snapshot}.tmp`;
            writeFileSync(tmp, 'left');
            H.fail = at('unlink', tmp, 'EIO');
            expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want(`EIO: injected, unlink '${tmp}'`, [...DOC, 'snapshot.json.tmp']));
            expect([await outcome(m.s.saveSnapshot('doc', snap(3))), readdirSync(m.dir).sort()]).toEqual(['resolved', DOC]);
        });

        it('a file there the system will not let go of (EPERM: an immutable file): the call fails, the operator is told once what is there', async () => {
            const m = await made();
            const tmp = `${m.snapshot}.tmp`;
            writeFileSync(tmp, 'left');
            const told = new RegExp(`^a file is at ${tmp}, the name of a temporary file, and cannot be taken away \\(EPERM: injected, unlink '${tmp}'\\): nothing is changed, and so it is until the operator takes it away`);
            H.fail = at('unlink', tmp, 'EPERM');
            expect(await after(m, m.s.saveSnapshot('doc', snap(3)))).toEqual(want(told, [...DOC, 'snapshot.json.tmp'], [told]));
        });

        for (const [what, code, left, told] of [
            ['a file there, EIO', 'EIO', true, false],
            ['a file there, EPERM', 'EPERM', true, true],
            ['nothing there, EROFS', 'EROFS', false, false],
        ] as const) {
            it(`what a crash left, looked at by a load (${what}): the load goes on; the operator is told only of what is there and lasts`, async () => {
                const m = await made();
                const tmp = `${m.snapshot}.tmp`;
                if (left) writeFileSync(tmp, 'left');
                H.fail = at('unlink', tmp, code);
                expect(await after(m, m.again().load('doc'))).toEqual(
                    want('resolved', left ? [...DOC, 'snapshot.json.tmp'] : DOC, told ? [new RegExp(`^a file is at ${tmp}, the name of a temporary file, and cannot be taken away \\(EPERM: .*\\(found when the document was loaded`)] : []),
                );
            });
        }
    });

    describe('R16SA-2 / REQ-S37: the rename that sets a log aside, by what is at the name it goes to; the operator is told once it is done', () => {
        it('a file the system will not rename over (EPERM: an immutable file) at the first name: the log goes to the next one, and the operator is told where it is', async () => {
            const m = await made();
            m.aside();
            const before = readFileSync(m.log, 'utf8');
            writeFileSync(`${m.log}.before-3`, 'kept');
            H.fail = (c, p) => (c === 'rename' && p === `${m.log}.before-3` ? 'EPERM' : null);
            expect(await after(m, m.again().load('doc'))).toEqual(
                want('resolved', [...DOC, 'log.jsonl.before-3', 'log.jsonl.before-3.1'], [`the log ends at revision 2 and does not reach the snapshot at 3; it is moved to ${m.log}.before-3.1 and a new log starts at the snapshot`]),
            );
            expect([readFileSync(`${m.log}.before-3.1`, 'utf8'), readFileSync(`${m.log}.before-3`, 'utf8'), readFileSync(m.log, 'utf8')]).toEqual([before, 'kept', '']);
        });

        it('nothing at the name, and the rename fails (EACCES: a document directory this process may not write): the load fails and says why; the log is where it was, nobody is told', async () => {
            const m = await made();
            m.aside();
            const before = readFileSync(m.log, 'utf8');
            H.fail = (c, p) => (c === 'rename' && p.startsWith(`${m.log}.before-3`) ? 'EACCES' : null);
            expect(await after(m, m.again().load('doc'))).toEqual(
                want(new RegExp(`^the log of doc ends at revision 2, before its snapshot at 3, and could not be moved to ${m.log}\\.before-3 \\(EACCES: injected, rename '${m.log}\\.before-3'\\): it is where it was, nothing is changed or told, and the document is not loaded \\(REQ-S37, LIM-114\\)$`), DOC),
            );
            expect(readFileSync(m.log, 'utf8')).toBe(before);
            // once the operator lets it, the next load sets it aside and tells
            expect([await outcome(m.again().load('doc')), m.notices.length]).toEqual(['resolved', 1]);
        });

        it('every name with something there the system will not rename over: the load fails and says so, nobody is told', async () => {
            const m = await made();
            m.aside();
            writeFileSync(`${m.log}.before-3`, 'kept');
            for (let i = 1; i < 16; i++) writeFileSync(`${m.log}.before-3.${i}`, 'kept');
            H.fail = (c, p) => (c === 'rename' && p.startsWith(`${m.log}.before-3`) ? 'EPERM' : null);
            const got = await after(m, m.again().load('doc'));
            expect([got.result, got.told, got.open, got.names.includes('log.jsonl')]).toEqual([expect.stringMatching(new RegExp(`could not be moved to ${m.log}\\.before-3\\.15 \\(EPERM`)), [], [], true]);
        });
    });
});

describe('QA1 of round 16 / REQ-S139: a cause of a temporary snapshot that cannot be made, gone and come back before the next load', () => {
    it('ENOSPC at its write, then a snapshot stored, then ENOSPC twice more (no load between): told once each time it came, not once a load', async () => {
        const m = await made();
        const tmp = `${m.snapshot}.tmp`;
        const rows: string[] = [];
        let rev = 3;
        for (const code of ['ENOSPC', null, 'ENOSPC', 'ENOSPC', null, 'EPERM'] as const) {
            rev++;
            await m.s.append('doc', entry(rev));
            H.fail = code === null ? NONE : at('write', tmp, code);
            rows.push((await outcome(m.s.saveSnapshot('doc', snap(rev)))).slice(0, 6));
            H.fail = null;
        }
        expect({ rows, told: m.notices.map((t) => /could not be made \((\w+)/.exec(t)?.[1] ?? t) }).toEqual({
            rows: ['ENOSPC', 'resolv', 'ENOSPC', 'ENOSPC', 'resolv', 'EPERM:'],
            told: ['ENOSPC', 'ENOSPC', 'EPERM'],
        });
    });

    it('what is at the name of a temporary snapshot (a directory) is forgotten only by a load: it goes only when the operator takes it away', async () => {
        const m = await made();
        const tmp = `${m.snapshot}.tmp`;
        const rows: string[] = [];
        let rev = 3;
        for (const step of ['dir', 'free', 'dir'] as const) {
            rev++;
            await m.s.append('doc', entry(rev));
            if (step === 'dir') mkdirSync(tmp);
            rows.push((await outcome(m.s.saveSnapshot('doc', snap(rev)))).slice(0, 14));
            if (step === 'dir') rmdirSync(tmp);
        }
        expect({ rows, told: m.notices.length }).toEqual({ rows: ['a directory is', 'resolved', 'a directory is'], told: 1 });
    });
});

describe('R16SA-6 / REQ-S137: the log of another document is looked at with lstat (A\'s MA8)', () => {
    it('the log of a moved behind the storage to be the log of b, a symbolic link to it put at a\'s log: b loads with that log, and the next write of a is refused with the mark', async () => {
        const root = join(tempDir(), 'data');
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        await s.append('a', entry(1));
        await s.create('b', snap(0));
        const a = join(root, 'a', 'log.jsonl');
        const b = join(root, 'b', 'log.jsonl');
        renameSync(a, b);
        symlinkSync(b, a);
        const l = await s.load('b');
        expect(l?.entries.map((e) => e.rev)).toEqual([1]);
        expect(await outcome(s.append('a', entry(2)))).toMatch(/^\(reload\) the log of a was replaced or removed since this storage last wrote it/);
    });
});

describe('R16SB-4 / REQ-S24, LIM-100: MemoryStorage looks at the id before anything else, as FileStorage does (B\'s SB17, SB18)', () => {
    // none is an id of the protocol's (05 isId), which MemoryStorage takes (R15SB-3)
    const ids = ['', 'x'.repeat(129)];
    for (const id of ids) {
        it(`id ${JSON.stringify(id.length > 20 ? `${id.slice(0, 8)}… (${id.length})` : id)}: an append without a revision, a snapshot with a revision that is none: both storages say the id is none`, async () => {
            const root = join(tempDir(), 'data');
            const got: string[] = [];
            for (const s of [new MemoryStorage(), new FileStorage(root, { fsync: false })]) {
                got.push(await outcome(s.append(id, { client: 'c', seq: 1, user: 'c', ops: [], h: 'x' } as unknown as Entry)));
                got.push(await outcome(s.saveSnapshot(id, { ...snap(0), rev: 1.5 })));
            }
            expect(got).toEqual(Array(4).fill('invalid document id'));
        });
    }
});
