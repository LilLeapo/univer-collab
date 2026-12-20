/**
 * Round 12 of the storage review (06 REQ-S35, REQ-S113, REQ-S115, REQ-S119, REQ-S137 to REQ-S140; 10 LIM-100, LIM-101,
 * LIM-114; findings R12SA-1, R12SA-2, R12SA-3, R12SA-6, R12SB-3, R12SB-6 (T3); doubts QA3, QA4 of reviewer A).
 * Something at the name of a temporary file that cannot be taken away: what a snapshot costs then, what it reports,
 * who is told and how often. A document directory copied with hard links; a symbolic link at the log of a document
 * being made. A document put back into a MemoryStorage and written before it is loaded.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage, MemoryStorage } from '../src/index';

/** every readSync of the storage, counted: a scan of the log reads it (R12SA-1); everything else is node:fs itself */
const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>();
    return {
        ...fs,
        readSync: (...a: Parameters<typeof fs.readSync>) => {
            reads.n++;
            return fs.readSync(...a);
        },
    };
});

const dirs: string[] = [];
const locked: string[] = [];
const fixed: string[] = [];
afterEach(() => {
    for (const d of locked.splice(0)) chmodSync(d, 0o700);
    for (const f of fixed.splice(0)) execFileSync('chflags', ['nouchg', f]);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r12-')));
    dirs.push(dir);
    return dir;
}
/** a directory this process may not change for the rest of the test (made writable again after it) */
function lock(dir: string): void {
    chmodSync(dir, 0o500);
    locked.push(dir);
}
const root0 = process.getuid?.() === 0;
/** a file the system will not let anybody take away (macOS: the user immutable flag; made mutable again after the test) */
function immutable(file: string): void {
    execFileSync('chflags', ['uchg', file]);
    fixed.push(file);
}
const canFix = process.platform === 'darwin' && !root0;

const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, who = 'c'): Entry => ({ rev, client: who, seq: rev, user: who, ops: [], h: `${who}${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error) => e.message);

/** a document with `head` entries, made by a storage that is then put away */
async function build(root: string, head: number): Promise<void> {
    const s = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY });
    await s.create('doc', snap(0));
    for (let r = 1; r <= head; r++) await s.append('doc', entry(r));
    s.close();
}
/** what a new storage hands out of `doc`: `snapshot N | revs`, or the error */
async function opened(root: string): Promise<string> {
    return new FileStorage(root, { fsync: false }).load('doc').then(
        (l) => (l ? `snapshot ${l.snapshot.rev} | ${l.entries.map((e) => e.rev).join(',')}` : 'null'),
        (e: Error) => e.message,
    );
}

describe('R12SA-1 / REQ-S140: a log that cannot be shortened costs a snapshot no scan of it', () => {
    it('a directory at log.jsonl.tmp: the snapshot is stored without the log being read; the log is not tried again before it has grown by compactAboveBytes', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 40);
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 1000, keepTail: 1 });
        await s.load('doc');
        const tmp = join(root, 'doc', 'log.jsonl.tmp');
        mkdirSync(tmp);
        const size = statSync(join(root, 'doc', 'log.jsonl')).size;
        expect(size).toBeGreaterThan(1000);
        reads.n = 0;
        expect(await outcome(s.saveSnapshot('doc', snap(40)))).toBe('resolved');
        // the copy could not be made, so the log was not scanned for it
        expect(reads.n).toBe(0);
        expect(statSync(join(root, 'doc', 'log.jsonl')).size).toBe(size);
        // taken away by the operator now: the log is not tried again before it has grown by 1000 bytes more
        rmSync(tmp, { recursive: true });
        for (let r = 41; r <= 45; r++) await s.append('doc', entry(r));
        expect(await outcome(s.saveSnapshot('doc', snap(45)))).toBe('resolved');
        expect(existsSync(tmp)).toBe(false);
        expect(statSync(join(root, 'doc', 'log.jsonl')).size).toBeGreaterThan(size);
        for (let r = 46; r <= 70; r++) await s.append('doc', entry(r));
        expect(await outcome(s.saveSnapshot('doc', snap(70)))).toBe('resolved');
        expect(await opened(root)).toBe('snapshot 70 | ');
        // shortened: one entry is kept behind the snapshot
        expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
        // and once shortened, the log is shortened again as soon as it is above compactAboveBytes once more (the bar
        // of the failure is gone with it): 25 entries are more than 1000 bytes, and far below the bar of the failure
        for (let r = 71; r <= 95; r++) await s.append('doc', entry(r));
        expect(statSync(join(root, 'doc', 'log.jsonl')).size).toBeGreaterThan(1000);
        expect(statSync(join(root, 'doc', 'log.jsonl')).size).toBeLessThan(size);
        expect(await outcome(s.saveSnapshot('doc', snap(95)))).toBe('resolved');
        expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    });

    it('a snapshot whose shortening has nothing to leave out after all takes the copy it made away again', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 3);
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 100 });
        await s.load('doc');
        expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
        expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').trim().split('\n')).toHaveLength(3);
    });
});

describe('R12SA-3 / REQ-S140: saveSnapshot says what happened to the snapshot', () => {
    for (const name of ['a directory', 'a file the system will not let go of'] as const) {
        it(`${name} at log.jsonl.tmp: the snapshot is stored and saveSnapshot resolves; the operator is told once per load, with the reason`, async () => {
            if (name !== 'a directory' && !canFix) return;
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 3);
            const told: [string, string][] = [];
            const options = { fsync: false, compactAboveBytes: 0, keepTail: 1, onNotice: (u: string, m: string) => void told.push([u, m]) };
            const s = new FileStorage(root, options);
            await s.load('doc');
            const tmp = join(root, 'doc', 'log.jsonl.tmp');
            if (name === 'a directory') mkdirSync(tmp);
            else {
                writeFileSync(tmp, 'OPERATOR\n');
                immutable(tmp);
            }
            const log = readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8');
            for (let r = 3; r <= 5; r++) {
                if (r > 3) await s.append('doc', entry(r));
                expect(await outcome(s.saveSnapshot('doc', snap(r)))).toBe('resolved');
            }
            const reason = name === 'a directory' ? `a directory is at ${tmp}, the name of a temporary file: it is not taken away` : `a file is at ${tmp}, the name of a temporary file, and cannot be taken away (EPERM`;
            expect(told).toHaveLength(1);
            expect(told[0]![0]).toBe('doc');
            expect(told[0]![1]).toContain('the log of doc could not be shortened after the snapshot at revision 3 was stored');
            expect(told[0]![1]).toContain(reason);
            // the snapshots are stored; the log has the entries appended, and none taken out
            expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').startsWith(log)).toBe(true);
            expect(await opened(root)).toBe('snapshot 5 | ');
            // a new load: told again, once, at the load itself
            const again = new FileStorage(root, options);
            await again.load('doc');
            expect(told).toHaveLength(2);
            expect(told[1]![1]).toContain(reason);
            await again.append('doc', entry(6));
            expect(await outcome(again.saveSnapshot('doc', snap(6)))).toBe('resolved');
            expect(told).toHaveLength(2);
        });
    }

    it('a refusal of the document while the log is shortened (REQ-S52) is still thrown, with its mark', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 3);
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.load('doc');
        // a second storage on the same root (LIM-10) appends behind this one's back
        const other = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY });
        await other.append('doc', entry(4));
        const got = await s.saveSnapshot('doc', snap(3)).then(() => null, (e: Error & { reload?: boolean }) => e);
        expect(got?.reload).toBe(true);
    });
});

describe('R12SA-2 / R12SA-6 / REQ-S139 / REQ-S119: what cannot be taken away at snapshot.json.tmp is said, and told once per load', () => {
    it('a directory: every snapshot fails with the directory message; onNotice is told once until the document is loaded again, and then at the load', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 3);
        const told: string[] = [];
        const options = { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY, onNotice: (_u: string, m: string) => void told.push(m) };
        const s = new FileStorage(root, options);
        await s.load('doc');
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        mkdirSync(tmp);
        const message = `a directory is at ${tmp}, the name of a temporary file: it is not taken away, and nothing is changed (REQ-S119, LIM-101)`;
        for (const r of [1, 2, 3]) expect(await outcome(s.saveSnapshot('doc', snap(r)))).toBe(message);
        expect(told).toEqual([message]);
        await new FileStorage(root, options).load('doc');
        expect(told).toEqual([message, `${message} (found when the document was loaded: until it is taken away, every snapshot of the document, or every shortening of its log, fails)`]);
        expect(lstatSync(tmp).isDirectory()).toBe(true);
    });

    it('a file in a document directory this process may not change: the message names it and the system\'s reason (R12SA-6)', async () => {
        if (root0) return;
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 3);
        const told: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void told.push(m) });
        await s.load('doc');
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        writeFileSync(tmp, 'OPERATOR\n');
        lock(join(root, 'doc'));
        const got = await outcome(s.saveSnapshot('doc', snap(3)));
        expect(got).toMatch(new RegExp(`^a file is at ${tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, the name of a temporary file, and cannot be taken away \\(EACCES: permission denied, unlink .*\\): nothing is changed, and so it is until the operator takes it away \\(REQ-S119, LIM-101\\)$`));
        expect(told).toEqual([got]);
        expect(readFileSync(tmp, 'utf8')).toBe('OPERATOR\n');
    });

    it('T3 (R12SB-6): a symbolic link to a directory there is no directory: when it cannot be taken away, the message says what it is and why', async () => {
        if (root0) return;
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 0);
        const s = new FileStorage(root, { fsync: false });
        await s.load('doc');
        mkdirSync(join(top, 'elsewhere'));
        const tmp = join(root, 'doc', 'snapshot.json.tmp');
        symlinkSync(join(top, 'elsewhere'), tmp);
        lock(join(root, 'doc'));
        const got = await outcome(s.saveSnapshot('doc', snap(0)));
        expect(got).not.toMatch(/a directory is at/);
        expect(got).toMatch(/^a symbolic link is at .*snapshot\.json\.tmp, the name of a temporary file, and cannot be taken away \(EACCES/);
    });
});

describe('QA3 / REQ-S137: one file that is the log of two documents', () => {
    it('a document directory copied with hard links: the copy is not loaded while the document is in use, and the document\'s appends do not reach it', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s0 = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY });
        await s0.create('a', snap(0));
        for (let r = 1; r <= 3; r++) await s0.append('a', entry(r, 'A'));
        s0.close();
        // cp -al data/a data/b
        mkdirSync(join(root, 'b'));
        for (const f of readdirSync(join(root, 'a'))) linkSync(join(root, 'a', f), join(root, 'b', f));
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        expect((await s.load('a'))?.entries.map((e) => e.rev)).toEqual([1, 2, 3]);
        expect(await outcome(s.load('b'))).toBe('the log of b is the log of document a too (one file with two names: a document directory copied with hard links, cp -al?): it is not loaded while that document is in use here; a copy made without links has a log of its own (REQ-S137, LIM-114)');
        expect(await outcome(s.append('b', entry(4, 'B')))).toMatch(/^the log of b is the log of document a too/);
        await s.append('a', entry(4, 'A'));
        // a's shortened log is a file of its own: the two are apart from then on
        await s.saveSnapshot('a', snap(4));
        const b = await s.load('b');
        expect(b?.entries.map((e) => `${e.rev}${e.client}`)).toEqual(['1A', '2A', '3A', '4A']);
        await s.append('b', entry(5, 'B'));
        expect((await s.load('a'))?.entries.map((e) => e.rev)).toEqual([]);
        expect(statSync(join(root, 'a', 'log.jsonl')).nlink).toBe(1);
    });
});

describe('QA4 / REQ-S138: create does not follow a symbolic link at log.jsonl', () => {
    for (const kind of ['one that leads nowhere', 'one to an empty file outside the root'] as const) {
        it(`${kind}: create fails and says so; nothing is made where it leads, no snapshot is made`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            mkdirSync(join(root, 'doc'), { recursive: true });
            const target = join(top, 'elsewhere.jsonl');
            if (kind !== 'one that leads nowhere') writeFileSync(target, '');
            const log = join(root, 'doc', 'log.jsonl');
            symlinkSync(target, log);
            const s = new FileStorage(root, { fsync: false });
            expect(await outcome(s.create('doc', snap(0)))).toBe(`a symbolic link is at ${log}, where the log of doc is made: it is not followed, and nothing is made (REQ-S138, LIM-114)`);
            expect(existsSync(target)).toBe(kind !== 'one that leads nowhere');
            if (existsSync(target)) expect(readFileSync(target, 'utf8')).toBe('');
            expect(existsSync(join(root, 'doc', 'snapshot.json'))).toBe(false);
            expect(lstatSync(log).isSymbolicLink()).toBe(true);
        });
    }
});

describe('R12SB-3 / REQ-S115: a document put back into a MemoryStorage is judged before the first write to it, as FileStorage judges its files', () => {
    const good = (rev: number) => `{"rev":${rev},"h":"h${rev}","g":"h0","data":{},"seqs":{}}`;
    const SNAPSHOTS: Record<string, string> = { null: 'null', 'not json': '{', empty: '', 'rev -1': '{"rev":-1}', 'rev 1.5': '{"rev":1.5}', 'no rev': '{}' };
    const LOGS: Record<string, string[]> = { 'not json': ['not json'], 'rev not first': ['{"client":"c","rev":1}'], 'a second rev': ['{"rev":1,"rev":2}'], 'a leading zero': ['{"rev":01}'], blank: [''] };
    /** the same document in both storages, and a write to it without a load: how each answers, and what each holds after */
    async function both(snapshot: string, lines: string[], write: (s: FileStorage | MemoryStorage) => Promise<unknown>) {
        const root = join(tempDir(), 'data');
        mkdirSync(join(root, 'doc'), { recursive: true });
        writeFileSync(join(root, 'doc', 'snapshot.json'), snapshot);
        writeFileSync(join(root, 'doc', 'log.jsonl'), lines.map((l) => `${l}\n`).join(''));
        const m = new MemoryStorage();
        m.restore('doc', { snapshot, entries: lines, last: lines.length });
        const before = JSON.stringify(m.backup('doc'));
        const file = await outcome(write(new FileStorage(root, { fsync: false })));
        const memory = await outcome(write(m));
        return { file, memory, changed: JSON.stringify(m.backup('doc')) !== before, fileSnapshot: readFileSync(join(root, 'doc', 'snapshot.json'), 'utf8') };
    }
    for (const [name, text] of Object.entries(SNAPSHOTS)) {
        for (const call of ['append', 'saveSnapshot'] as const) {
            it(`a snapshot that is ${name}: ${call} fails in both, and changes nothing`, async () => {
                const got = await both(text, [], (s) => (call === 'append' ? s.append('doc', entry(1)) : s.saveSnapshot('doc', JSON.parse(good(0)) as StoredSnapshot)));
                expect(got).toEqual({ file: 'corrupt snapshot for doc', memory: 'corrupt snapshot for doc', changed: false, fileSnapshot: text });
            });
        }
    }
    for (const [name, lines] of Object.entries(LOGS)) {
        for (const call of ['append', 'saveSnapshot'] as const) {
            it(`a log line that is ${name}: ${call} fails in both (the place counted in bytes in a file, in entries in memory), and changes nothing`, async () => {
                const got = await both(good(0), lines, (s) => (call === 'append' ? s.append('doc', entry(2)) : s.saveSnapshot('doc', JSON.parse(good(1)) as StoredSnapshot)));
                expect({ ...got, file: got.file.replace(/byte \d+/, 'byte N'), memory: got.memory.replace(/entry \d+/, 'entry N') }).toEqual({ file: 'corrupt log for doc at byte N', memory: 'corrupt log for doc at entry N', changed: false, fileSnapshot: good(0) });
            });
        }
    }
    it('a good document put back takes writes at once, and is judged once', async () => {
        const m = new MemoryStorage();
        m.restore('doc', { snapshot: good(0), entries: [], last: 0 });
        await m.append('doc', entry(1));
        await m.saveSnapshot('doc', snap(1));
        expect((await m.load('doc'))?.snapshot.rev).toBe(1);
    });
});
