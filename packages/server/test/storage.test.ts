/**
 * The storage contract (spec 06): what `Room` relies on, checked for every implementation, plus what is
 * particular to files (crashes in the middle of a write, a damaged log, document ids as directory names).
 */
import type { Entry } from '@univer-collab/protocol';
import type { Storage, StoredSnapshot } from '../src/index';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { book, setCell, v } from '../../ot/test/helpers';
import { FileStorage, Hub, MemoryStorage } from '../src/index';

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const fn of cleanup.splice(0).reverse()) fn();
});

function tempDir(): string {
    // its real path: the storage names what it reads and writes under the real path of its root (REQ-S66)
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-st-')));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const snap = (rev: number, extra: Partial<StoredSnapshot> = {}): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {}, ...extra });
const entry = (rev: number): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [{ t: 'rows.insert', sheet: 's', at: 0, n: rev }], h: `h${rev}` });

const kinds: [string, () => { storage: Storage; reopen: () => Storage }][] = [
    ['MemoryStorage', () => {
        const storage = new MemoryStorage();
        return { storage, reopen: () => storage };
    }],
    ['FileStorage', () => {
        const dir = tempDir();
        const open = () => {
            const s = new FileStorage(dir, { fsync: false });
            cleanup.push(() => s.close());
            return s;
        };
        return { storage: open(), reopen: open };
    }],
];

for (const [name, make] of kinds) {
    describe(`storage contract: ${name}`, () => {
        it('REQ-S19: a document that was never created does not exist', async () => {
            expect(await make().storage.load('nope')).toBeNull();
        });

        it('REQ-S20: create stores the first snapshot; creating again fails and changes nothing', async () => {
            const { storage, reopen } = make();
            await storage.create('doc', snap(0));
            await expect(storage.create('doc', snap(0, { data: { other: true } }))).rejects.toThrow(/exists/);
            const loaded = (await reopen().load('doc'))!;
            expect(loaded.snapshot).toEqual(snap(0));
            expect(loaded.entries).toEqual([]);
        });

        it('REQ-S19: load gives the snapshot and every entry after it, in order (INV-8)', async () => {
            const { storage, reopen } = make();
            await storage.create('doc', snap(0));
            for (let r = 1; r <= 5; r++) await storage.append('doc', entry(r));
            const loaded = (await reopen().load('doc'))!;
            expect(loaded.snapshot.rev).toBe(0);
            expect(loaded.entries).toEqual([1, 2, 3, 4, 5].map(entry));
        });

        it('REQ-S19 / REQ-S22: after a snapshot: entries behind it are the tail, entries after it are still replayed', async () => {
            const { storage, reopen } = make();
            await storage.create('doc', snap(0));
            for (let r = 1; r <= 5; r++) await storage.append('doc', entry(r));
            await storage.saveSnapshot('doc', snap(3, { seqs: { c: [3, 3, 'h3'] } }));
            await storage.append('doc', entry(6));
            const loaded = (await reopen().load('doc'))!;
            expect(loaded.snapshot).toEqual(snap(3, { seqs: { c: [3, 3, 'h3'] } }));
            expect(loaded.entries.map((e) => e.rev)).toEqual([4, 5, 6]);
            expect(loaded.tail!.map((e) => e.rev)).toEqual([1, 2, 3]);
        });

        it('documents do not see each other', async () => {
            const { storage } = make();
            await storage.create('a', snap(0));
            await storage.create('b', snap(0, { data: { b: 1 } }));
            await storage.append('a', entry(1));
            expect((await storage.load('b'))!.entries).toEqual([]);
            expect((await storage.load('a'))!.entries).toHaveLength(1);
        });

        it('what load returns is a copy: changing it does not change what is stored', async () => {
            const { storage } = make();
            await storage.create('doc', snap(0));
            await storage.append('doc', entry(1));
            const first = (await storage.load('doc'))!;
            (first.snapshot.data as { at: number }).at = 99;
            (first.entries[0]!.ops as unknown[]).length = 0;
            const second = (await storage.load('doc'))!;
            expect(second.snapshot).toEqual(snap(0));
            expect(second.entries).toEqual([entry(1)]);
        });

        it('REQ-S36: a snapshot of a revision the log has not reached is refused, and the stored one stays', async () => {
            const { storage, reopen } = make();
            await storage.create('doc', snap(0));
            await storage.append('doc', entry(1));
            await expect(storage.saveSnapshot('doc', snap(2))).rejects.toThrow(/beyond the log/);
            await storage.saveSnapshot('doc', snap(1));
            await expect(storage.saveSnapshot('doc', snap(3))).rejects.toThrow(/beyond the log/);
            const loaded = (await reopen().load('doc'))!;
            expect(loaded.snapshot).toEqual(snap(1));
            expect(loaded.entries).toEqual([]);
        });

        it('R5SB-4 / REQ-S54: a revision that is not a whole number from 0 up is refused by create, append and saveSnapshot, and nothing is stored', async () => {
            const { storage, reopen } = make();
            const bad = [Number.NaN, 1.5, -1, '2', null, undefined, 2 ** 53, Number.POSITIVE_INFINITY] as unknown as number[];
            const shown = (x: unknown) => (typeof x === 'number' ? String(x) : typeof x);
            for (const rev of bad) await expect(storage.create('doc', { ...snap(0), rev }), String(rev)).rejects.toThrow(`snapshot of doc has no valid revision: ${shown(rev)}`);
            await expect(storage.create('doc', null as unknown as StoredSnapshot)).rejects.toThrow('snapshot of doc has no valid revision: undefined');
            expect(await reopen().load('doc')).toBeNull();
            await storage.create('doc', snap(0));
            await storage.append('doc', entry(1));
            for (const rev of bad) {
                await expect(storage.append('doc', { ...entry(1), rev }), String(rev)).rejects.toThrow(`entry for doc has no valid revision: ${shown(rev)}`);
                await expect(storage.saveSnapshot('doc', { ...snap(1), rev }), String(rev)).rejects.toThrow(`snapshot of doc has no valid revision: ${shown(rev)}`);
            }
            await expect(storage.append('doc', undefined as unknown as Entry)).rejects.toThrow('entry for doc has no valid revision: undefined');
            const loaded = (await reopen().load('doc'))!;
            expect(loaded.snapshot).toEqual(snap(0));
            expect(loaded.entries).toEqual([entry(1)]);
        });

        it('QB5 / REQ-S54: a snapshot older than the one stored is refused, and the stored one stays', async () => {
            const { storage, reopen } = make();
            await storage.create('doc', snap(0));
            for (let r = 1; r <= 3; r++) await storage.append('doc', entry(r));
            await storage.saveSnapshot('doc', snap(2));
            await expect(storage.saveSnapshot('doc', snap(1))).rejects.toThrow('snapshot of doc at 1 is older than the stored one at 2');
            await storage.saveSnapshot('doc', snap(2)); // the same revision again is not older
            await storage.saveSnapshot('doc', snap(3));
            await expect(storage.saveSnapshot('doc', snap(2))).rejects.toThrow('snapshot of doc at 2 is older than the stored one at 3');
            // also for a storage that has only read it
            await expect(reopen().saveSnapshot('doc', snap(0))).rejects.toThrow('snapshot of doc at 0 is older than the stored one at 3');
            const loaded = (await reopen().load('doc'))!;
            expect(loaded.snapshot).toEqual(snap(3));
            expect(loaded.entries).toEqual([]);
        });
    });
}

describe('MemoryStorage', () => {
    it('REQ-S34 / REQ-S21: refuses an entry that does not continue the log, and a failed append leaves nothing behind', async () => {
        const storage = new MemoryStorage();
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        await expect(storage.append('doc', entry(3))).rejects.toThrow(/log gap/);
        await expect(storage.append('doc', entry(1))).rejects.toThrow(/log gap/);
        storage.failNextAppend = true;
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/unavailable/);
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
        await storage.append('doc', entry(2));
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2]);
    });

    it('REQ-S22: a failed snapshot leaves the previous one and the log usable', async () => {
        const storage = new MemoryStorage();
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        storage.failNextSnapshot = true;
        await expect(storage.saveSnapshot('doc', snap(1))).rejects.toThrow(/unavailable/);
        const loaded = (await storage.load('doc'))!;
        expect(loaded.snapshot.rev).toBe(0);
        expect(loaded.entries.map((e) => e.rev)).toEqual([1]);
    });

    it('REQ-S23: keeps only the configured tail behind a snapshot', async () => {
        const storage = new MemoryStorage();
        storage.keepTail = 2;
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(5));
        const loaded = (await storage.load('doc'))!;
        expect(loaded.tail!.map((e) => e.rev)).toEqual([4, 5]);
        expect(loaded.entries.map((e) => e.rev)).toEqual([6]);
    });
});

describe('FileStorage', () => {
    async function filled(n = 3) {
        const dir = tempDir();
        const storage = new FileStorage(dir, { fsync: false });
        await storage.create('doc', snap(0));
        for (let r = 1; r <= n; r++) await storage.append('doc', entry(r));
        storage.close();
        const reopen = () => {
            const s = new FileStorage(dir, { fsync: false });
            cleanup.push(() => s.close());
            return s;
        };
        return { dir, log: join(dir, 'doc', 'log.jsonl'), snapshot: join(dir, 'doc', 'snapshot.json'), reopen };
    }

    it('REQ-S24: a document id cannot name anything outside its own directory', async () => {
        // the root has a parent of its own, so that anything that got out of it would be found there (and nowhere else)
        const outside = tempDir();
        const dir = join(outside, 'root');
        const storage = new FileStorage(dir, { fsync: false });
        cleanup.push(() => storage.close());
        for (const unit of ['../x', 'a/b', 'a\\b', '/', '', 'x'.repeat(129), 'a b', 'ü', 'a\0b', 'a\n', 'a:b', 'a*', undefined as unknown as string, 7 as unknown as string]) {
            await expect(storage.load(unit), JSON.stringify(unit)).rejects.toThrow(/invalid document id/);
            await expect(storage.create(unit, snap(0)), JSON.stringify(unit)).rejects.toThrow(/invalid document id/);
            await expect(storage.append(unit, entry(1)), JSON.stringify(unit)).rejects.toThrow(/invalid document id/);
            await expect(storage.saveSnapshot(unit, snap(0)), JSON.stringify(unit)).rejects.toThrow(/invalid document id/);
        }
        await storage.create('ok-1.2_x', snap(0));
        expect(await storage.load('ok-1.2_x')).toBeTruthy();
        // `.` and `..` are ids like any other: their directories are called something else (R4S-2)
        for (const unit of ['.', '..']) {
            await storage.create(unit, snap(0));
            await storage.append(unit, entry(1));
            expect((await storage.load(unit))!.entries).toEqual([entry(1)]);
        }
        expect(readdirSync(dir).sort()).toEqual(['_-', '_-_-', 'ok-1_-2__x']);
        expect(readdirSync(outside)).toEqual(['root']);
    });

    it('LIM-16: below the compaction threshold the log file is never shortened by a snapshot', async () => {
        const { reopen, log } = await filled(5);
        const before = readFileSync(log, 'utf8');
        const s = reopen();
        await s.saveSnapshot('doc', snap(5));
        await s.append('doc', entry(6));
        expect(readFileSync(log, 'utf8').startsWith(before)).toBe(true);
        expect(readFileSync(log, 'utf8').split('\n').filter(Boolean)).toHaveLength(6);
    });

    it('R2P-9 / REQ-S35 / REQ-S23: a log beyond the threshold is rewritten at a snapshot, keeping the tail and everything after', async () => {
        const dir = tempDir();
        const open = () => {
            const s = new FileStorage(dir, { fsync: false, compactAboveBytes: 0, keepTail: 3 });
            cleanup.push(() => s.close());
            return s;
        };
        const storage = open();
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 12; r++) await storage.append('doc', entry(r));
        const log = join(dir, 'doc', 'log.jsonl');
        const size = readFileSync(log).length;
        await storage.saveSnapshot('doc', snap(10));
        const revs = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev);
        expect(revs()).toEqual([8, 9, 10, 11, 12]);
        expect(readFileSync(log).length).toBeLessThan(size);
        expect(existsSync(`${log}.tmp`)).toBe(false);
        // the same object goes on appending to the new file, not to the one it had open
        await storage.append('doc', entry(13));
        expect(revs()).toEqual([8, 9, 10, 11, 12, 13]);
        const loaded = (await open().load('doc'))!;
        expect(loaded.tail!.map((e) => e.rev)).toEqual([8, 9, 10]);
        expect(loaded.entries.map((e) => e.rev)).toEqual([11, 12, 13]);
        // a snapshot that does not let anything go leaves the file alone
        const before = readFileSync(log, 'utf8');
        await storage.saveSnapshot('doc', snap(10));
        expect(readFileSync(log, 'utf8')).toBe(before);
    });

    it('R2P-9 / REQ-S35: with compactAboveBytes Infinity the whole history is kept (LIM-16)', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { fsync: false, compactAboveBytes: Infinity, keepTail: 1 });
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(6));
        expect(readFileSync(join(dir, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean)).toHaveLength(6);
    });

    it('INV-8 / REQ-S34 / REQ-S25 [R2P-1]: an entry that does not continue the log is refused, also by an object that has not loaded the document', async () => {
        const { reopen, log } = await filled(3);
        const s = reopen();
        const before = readFileSync(log, 'utf8');
        await expect(s.append('doc', entry(3))).rejects.toThrow(/log gap for doc: have 3, got 3/);
        await expect(s.append('doc', entry(5))).rejects.toThrow(/log gap/);
        expect(readFileSync(log, 'utf8')).toBe(before);
        await s.append('doc', entry(4));
        await expect(s.append('doc', entry(4))).rejects.toThrow(/log gap for doc: have 4, got 4/);
        expect(readFileSync(log, 'utf8').split('\n').filter(Boolean)).toHaveLength(4);
        await expect(reopen().append('nope', entry(1))).rejects.toThrow(/not found/);
    });

    it('R2P-11 / REQ-S27: a document that was removed and created again gets its appends, not the file of its former self', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1)); // the log is open now
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        expect(await storage.load('doc')).toBeNull();
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        expect(readFileSync(join(dir, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
        const again = new FileStorage(dir);
        cleanup.push(() => again.close());
        expect((await again.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
    });

    it('R2P-11: the same when it is created again without having been looked for first', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        const again = new FileStorage(dir);
        cleanup.push(() => again.close());
        expect((await again.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
    });

    it('R2P-11 / REQ-S27: a document put back from a backup under a running server is appended to where it now is', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        const backup = tempDir();
        cpSync(join(dir, 'doc'), join(backup, 'doc'), { recursive: true });
        await storage.append('doc', entry(2));
        // the operator restores the backup: the directory is replaced, the old files are gone
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        cpSync(join(backup, 'doc'), join(dir, 'doc'), { recursive: true });
        // the room that held the document has stopped; the next one loads it, and goes on from revision 1
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
        await storage.append('doc', entry(2));
        const again = new FileStorage(dir);
        cleanup.push(() => again.close());
        expect((await again.load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2]);
    });

    it('REQ-S26: create does not overwrite a log that has lost its snapshot', async () => {
        const { reopen, log, snapshot } = await filled(2);
        rmSync(snapshot);
        const s = reopen();
        expect(await s.load('doc')).toBeNull();
        await expect(s.create('doc', snap(0))).rejects.toThrow(/log but no snapshot/);
        expect(readFileSync(log, 'utf8').split('\n').filter(Boolean)).toHaveLength(2);
    });

    it('with fsync on (the default) the same contract holds', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        await storage.saveSnapshot('doc', snap(1));
        storage.close();
        const again = new FileStorage(dir);
        cleanup.push(() => again.close());
        const loaded = (await again.load('doc'))!;
        expect(loaded.snapshot.rev).toBe(1);
        expect(loaded.tail!.map((e) => e.rev)).toEqual([1]);
    });

    it('REQ-S26: a snapshot that was being written when the process died is ignored: the previous one stands', async () => {
        const { reopen, snapshot } = await filled();
        writeFileSync(`${snapshot}.tmp`, '{"rev":3,"h":"h3","g":"h0","da'); // died before the rename
        const loaded = (await reopen().load('doc'))!;
        expect(loaded.snapshot.rev).toBe(0);
        expect(loaded.entries.map((e) => e.rev)).toEqual([1, 2, 3]);
        // and the next snapshot replaces the leftover
        const s = reopen();
        await s.saveSnapshot('doc', snap(3));
        expect((await s.load('doc'))!.snapshot.rev).toBe(3);
        expect(JSON.parse(readFileSync(snapshot, 'utf8'))).toEqual(snap(3));
    });

    it('REQ-S27: a line cut short at the end is dropped once, and appends continue on a clean line (R1P-28)', async () => {
        const { reopen, log } = await filled();
        const whole = readFileSync(log, 'utf8');
        appendFileSync(log, JSON.stringify(entry(4)).slice(0, 20));
        const s = reopen();
        expect((await s.load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3]);
        expect(readFileSync(log, 'utf8')).toBe(whole);
        await s.append('doc', entry(4));
        expect((await reopen().load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3, 4]);
    });

    it('REQ-S27: a complete line that is not an entry means the log is damaged: loading fails instead of guessing', async () => {
        const { reopen, log } = await filled();
        const lines = readFileSync(log, 'utf8').split('\n');
        writeFileSync(log, [lines[0], '{"rev":2,"client', lines[2], ''].join('\n'));
        await expect(reopen().load('doc')).rejects.toThrow(/corrupt log/);
    });

    it('REQ-S27: a missing or repeated revision means the log is damaged', async () => {
        const { reopen, log } = await filled(4);
        const lines = readFileSync(log, 'utf8').split('\n');
        writeFileSync(log, [lines[0], lines[2], lines[3], ''].join('\n'));
        await expect(reopen().load('doc')).rejects.toThrow(/log gap/);
        writeFileSync(log, [lines[0], lines[1], lines[1], ''].join('\n'));
        await expect(reopen().load('doc')).rejects.toThrow(/log gap/);
    });

    it('REQ-S27: a log that starts after the snapshot ends cannot be continued from it', async () => {
        const { reopen, log } = await filled(4);
        const lines = readFileSync(log, 'utf8').split('\n');
        writeFileSync(log, [lines[2], lines[3], ''].join('\n'));
        await expect(reopen().load('doc')).rejects.toThrow(/does not continue the snapshot/);
    });

    it('REQ-S27: a log directory without a snapshot is not a document', async () => {
        const { reopen, snapshot } = await filled();
        rmSync(snapshot);
        expect(await reopen().load('doc')).toBeNull();
        expect(existsSync(snapshot)).toBe(false);
    });

    it('REQ-S24: text outside ASCII survives: lines are cut at bytes, not characters', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { fsync: false });
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        const e: Entry = { ...entry(1), user: '用户\n  😀', ops: [{ t: 'book.set', props: { name: '表格 ✓ \u0000' } }] };
        await storage.append('doc', e);
        await storage.append('doc', entry(2));
        expect((await storage.load('doc'))!.entries).toEqual([e, entry(2)]);
    });

    const revsIn = (dir: string): number[] => readFileSync(join(dir, 'doc', 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev);
    const snapshotRev = (dir: string): number => (JSON.parse(readFileSync(join(dir, 'doc', 'snapshot.json'), 'utf8')) as StoredSnapshot).rev;

    it('R3P-6 / REQ-S36 / LIM-27: when the directory is replaced under a storage that goes on writing, the append is refused instead of going to a file that is gone', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        const backup = tempDir();
        cpSync(join(dir, 'doc'), join(backup, 'doc'), { recursive: true });
        await storage.append('doc', entry(2));
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        cpSync(join(backup, 'doc'), join(dir, 'doc'), { recursive: true });
        // no load in between: the room that holds the document knows nothing of the restore
        await expect(storage.append('doc', entry(3))).rejects.toThrow(/replaced/);
        expect(revsIn(dir)).toEqual([1]);
        // whoever loads it next goes on from what was put back
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
        await storage.append('doc', entry(2));
        expect(revsIn(dir)).toEqual([1, 2]);
    });

    it('R3P-6 / REQ-S36: nor does the snapshot of a room that knows nothing of the restore replace the one that was put back', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        const backup = tempDir();
        cpSync(join(dir, 'doc'), join(backup, 'doc'), { recursive: true });
        await storage.append('doc', entry(2));
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        cpSync(join(backup, 'doc'), join(dir, 'doc'), { recursive: true });
        await expect(storage.saveSnapshot('doc', snap(2))).rejects.toThrow(/replaced/);
        expect(snapshotRev(dir)).toBe(0);
        expect(revsIn(dir)).toEqual([1]);
    });

    it('R3P-6 / REQ-S36: a directory that is gone refuses the append as well', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        rmSync(join(dir, 'doc'), { recursive: true, force: true });
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/replaced|not found/);
        expect(existsSync(join(dir, 'doc', 'log.jsonl'))).toBe(false);
        expect(await storage.load('doc')).toBeNull();
    });

    it('R3P-7 / REQ-S36: a snapshot beyond the end of the log is refused', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        await expect(storage.saveSnapshot('doc', snap(5))).rejects.toThrow(/beyond the log/);
        expect(snapshotRev(dir)).toBe(0);
        await storage.saveSnapshot('doc', snap(1));
        expect(snapshotRev(dir)).toBe(1);
    });

    it('R3P-7 / REQ-S37: a log that ends before the snapshot (a backup whose snapshot is newer than its log) is started afresh at the snapshot', async () => {
        const dir = tempDir();
        const first = new FileStorage(dir);
        await first.create('doc', snap(0));
        for (let r = 1; r <= 5; r++) await first.append('doc', entry(r));
        await first.saveSnapshot('doc', snap(5));
        first.close();
        // what was restored: the snapshot of revision 5, the log as it was at revision 2
        const log = join(dir, 'doc', 'log.jsonl');
        writeFileSync(log, `${readFileSync(log, 'utf8').split('\n').slice(0, 2).join('\n')}\n`);
        const notices: string[] = [];
        const storage = new FileStorage(dir, { onNotice: (unit, what) => notices.push(`${unit}: ${what}`) });
        cleanup.push(() => storage.close());
        const loaded = (await storage.load('doc'))!;
        expect(loaded.snapshot.rev).toBe(5);
        expect(loaded.entries).toEqual([]);
        expect(loaded.tail).toEqual([]);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatch(/^doc: .*does not reach the snapshot/);
        await storage.append('doc', entry(6));
        // before, the next load found revision 6 after revision 2 and refused the document for good
        const again = new FileStorage(dir);
        cleanup.push(() => again.close());
        const reloaded = (await again.load('doc'))!;
        expect(reloaded.entries.map((e) => e.rev)).toEqual([6]);
        expect(reloaded.tail).toEqual([]);
        expect(revsIn(dir)).toEqual([6]);
    });

    it('R3P-7 / REQ-S37: a log that ends exactly at the snapshot is left alone', async () => {
        const dir = tempDir();
        const notices: string[] = [];
        const storage = new FileStorage(dir, { onNotice: (unit, what) => notices.push(`${unit}: ${what}`) });
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(3));
        const loaded = (await storage.load('doc'))!;
        expect(loaded.tail!.map((e) => e.rev)).toEqual([1, 2, 3]);
        expect(notices).toEqual([]);
        expect(revsIn(dir)).toEqual([1, 2, 3]);
    });

    /** about 1 kB in UTF-8, 340 characters */
    const wide = (rev: number): Entry => ({ ...entry(rev), ops: [{ t: 'cells.set', sheet: 's', cells: { 0: { 0: { c: { v: '\u8868'.repeat(300), t: 1 } } } } }] as never });
    const bytesOf = (e: Entry): number => Buffer.byteLength(`${JSON.stringify(e)}\n`);

    it('R3P-8 / REQ-S35: what is kept behind a snapshot is bounded in bytes, not only in entries', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { compactAboveBytes: 20_000, keepTail: 1000, keepTailBytes: 5000 });
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 100; r++) await storage.append('doc', wide(r));
        expect(bytesOf(wide(1))).toBeGreaterThan(900);
        expect(statSync(join(dir, 'doc', 'log.jsonl')).size).toBeGreaterThan(90_000);
        await storage.saveSnapshot('doc', snap(100));
        const kept = revsIn(dir);
        const fits = Math.floor(5000 / bytesOf(wide(100)));
        expect(fits).toBeGreaterThanOrEqual(3);
        expect(kept).toEqual(Array.from({ length: fits }, (_, i) => 100 - fits + 1 + i)); // as many of the last ones as fit
        expect(statSync(join(dir, 'doc', 'log.jsonl')).size).toBeLessThanOrEqual(5000);
        const loaded = (await storage.load('doc'))!;
        expect(loaded.tail).toEqual(kept.map(wide));
        await storage.append('doc', wide(101));
        expect((await storage.load('doc'))!.entries).toEqual([wide(101)]);
    });

    it('R3P-8 / REQ-S35: the tail a load hands out is bounded in bytes too, also when the log was never rewritten', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { compactAboveBytes: Number.POSITIVE_INFINITY, keepTail: 1000, keepTailBytes: 5000 });
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 60; r++) await storage.append('doc', wide(r));
        await storage.saveSnapshot('doc', snap(50));
        expect(revsIn(dir)).toHaveLength(60); // nothing was dropped from the file
        const loaded = (await storage.load('doc'))!;
        const fits = Math.floor(5000 / bytesOf(wide(50)));
        expect(loaded.tail!.map((e) => e.rev)).toEqual(Array.from({ length: fits }, (_, i) => 50 - fits + 1 + i));
        expect(loaded.entries.map((e) => e.rev)).toEqual(Array.from({ length: 10 }, (_, i) => 51 + i));
    });

    it('R3P-6 / REQ-S36: a log that was overwritten in place (same file, other content) is not appended to either', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        const log = join(dir, 'doc', 'log.jsonl');
        const backup = readFileSync(log);
        await storage.append('doc', entry(2));
        writeFileSync(log, backup); // what `cp backup/log.jsonl doc/` does: the file stays, its content goes
        await expect(storage.append('doc', entry(3))).rejects.toThrow(/changed by somebody else/);
        expect(revsIn(dir)).toEqual([1]);
        // nothing more is taken before the document is loaded again (REQ-S52); then the storage goes by the disk
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/no write is taken before the document is loaded again/);
        await storage.load('doc');
        await expect(storage.append('doc', entry(3))).rejects.toThrow(/log gap for doc: have 1, got 3/);
        await storage.append('doc', entry(2));
        expect(revsIn(dir)).toEqual([1, 2]);
    });

    it('R3P-6 / REQ-S36 / LIM-10: what a second storage wrote is noticed before anything is put after it', async () => {
        const dir = tempDir();
        const one = new FileStorage(dir);
        const two = new FileStorage(dir);
        cleanup.push(() => one.close(), () => two.close());
        await one.create('doc', snap(0));
        await one.append('doc', entry(1));
        expect((await two.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
        await two.append('doc', entry(2));
        await two.append('doc', entry(3));
        // `one` believes the log ends at 1: its snapshot and its entry are both refused, and nothing is damaged
        await expect(one.saveSnapshot('doc', snap(1))).rejects.toThrow(/changed by somebody else/);
        await expect(one.append('doc', entry(2))).rejects.toThrow(/changed by somebody else.*no write is taken before the document is loaded again/);
        // loaded again, it goes by the disk (REQ-S52)
        await one.load('doc');
        await expect(one.append('doc', entry(2))).rejects.toThrow(/log gap for doc: have 3, got 2/);
        expect(revsIn(dir)).toEqual([1, 2, 3]);
        expect(snapshotRev(dir)).toBe(0);
    });

    it('REQ-S36: a snapshot from before the beginning of the log is refused: the log could not be continued from it', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { compactAboveBytes: 0, keepTail: 2 });
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 8; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(6));
        expect(revsIn(dir)).toEqual([5, 6, 7, 8]);
        await storage.saveSnapshot('doc', snap(8));
        expect(revsIn(dir)).toEqual([7, 8]);
        await expect(storage.saveSnapshot('doc', snap(5))).rejects.toThrow('snapshot of doc at 5 is before the log, which starts after 6');
        expect(snapshotRev(dir)).toBe(8);
        // the log starts right after 6: a snapshot of 6 is not before it, only older than the one stored (REQ-S54)
        await expect(storage.saveSnapshot('doc', snap(6))).rejects.toThrow('snapshot of doc at 6 is older than the stored one at 8');
        expect((await storage.load('doc'))!.tail!.map((e) => e.rev)).toEqual([7, 8]);
        // the same after a load, and with a log that is empty
        await expect(storage.saveSnapshot('doc', snap(5))).rejects.toThrow('snapshot of doc at 5 is before the log, which starts after 6');
        await storage.saveSnapshot('doc', snap(8));
        const empty = new FileStorage(tempDir(), { compactAboveBytes: 0, keepTail: 0 });
        cleanup.push(() => empty.close());
        await empty.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await empty.append('doc', entry(r));
        await empty.saveSnapshot('doc', snap(3));
        await expect(empty.saveSnapshot('doc', snap(2))).rejects.toThrow(/before the log/);
        await empty.append('doc', entry(4));
        expect((await empty.load('doc'))!.entries.map((e) => e.rev)).toEqual([4]);
    });

    it('REQ-S39: the storage remembers no more documents than allowed, and a document it forgot is written as before', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { maxRemembered: 2 });
        cleanup.push(() => storage.close());
        const known = () => [...(storage as unknown as { known: Map<string, unknown> }).known.keys()];
        for (const unit of ['a', 'b', 'c', 'd']) await storage.create(unit, snap(0));
        expect(known()).toEqual(['c', 'd']);
        for (let r = 1; r <= 3; r++) {
            for (const unit of ['a', 'b', 'c', 'd']) {
                await storage.append(unit, entry(r));
                expect(known().length).toBeLessThanOrEqual(2);
            }
        }
        await storage.append('c', entry(4)); // `c` is in use: `d` is the one to go when `a` comes back
        await storage.append('a', entry(4));
        expect(known()).toEqual(['c', 'a']);
        await storage.saveSnapshot('b', snap(3));
        expect(known()).toEqual(['a', 'b']);
        await storage.saveSnapshot('a', snap(1)); // a snapshot is a use as well
        await storage.append('c', entry(5));
        expect(known()).toEqual(['a', 'c']);
        const again = new FileStorage(dir);
        cleanup.push(() => again.close());
        expect((await again.load('a'))!.entries.map((e) => e.rev)).toEqual([2, 3, 4]);
        expect((await again.load('c'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3, 4, 5]);
        expect((await again.load('d'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3]);
        expect((await again.load('b'))!.tail!.map((e) => e.rev)).toEqual([1, 2, 3]);
        // closing forgets everything; the storage can be used again afterwards
        storage.close();
        expect(known()).toEqual([]);
        await storage.append('d', entry(4));
        expect((await again.load('d'))!.entries.map((e) => e.rev)).toEqual([1, 2, 3, 4]);
    });

    it('REQ-S35: what an earlier, interrupted rewrite left in the temporary file does not end up in the log', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir, { compactAboveBytes: 0, keepTail: 2 });
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 6; r++) await storage.append('doc', entry(r));
        writeFileSync(join(dir, 'doc', 'log.jsonl.tmp'), `${JSON.stringify(entry(99))}\nhalf a li`);
        await storage.saveSnapshot('doc', snap(6));
        expect(revsIn(dir)).toEqual([5, 6]);
        await storage.append('doc', entry(7));
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([7]);
    });

    it('REQ-S36: a log that was overwritten in place with other content of exactly the same length is noticed by the time of its last change', async () => {
        // what `cp -p backup/log.jsonl doc/` leaves (the time of the backup), and what a plain `cp` leaves (now, here: a minute ahead)
        for (const minutes of [-1, 1]) {
            const dir = tempDir();
            const storage = new FileStorage(dir);
            cleanup.push(() => storage.close());
            await storage.create('doc', snap(0));
            await storage.append('doc', entry(1));
            await storage.append('doc', entry(2));
            const log = join(dir, 'doc', 'log.jsonl');
            const mine = readFileSync(log, 'utf8');
            const other = mine.replace('"user":"u"', '"user":"x"');
            expect(other).not.toBe(mine);
            expect(other.length).toBe(mine.length);
            writeFileSync(log, other);
            const when = new Date(Date.now() + minutes * 60_000);
            utimesSync(log, when, when);
            await expect(storage.append('doc', entry(3))).rejects.toThrow(/the log of doc was changed by somebody else/);
            expect(readFileSync(log, 'utf8')).toBe(other);
            // once it has loaded the document again, the storage goes by what is on the disk (REQ-S52)
            await storage.load('doc');
            await storage.append('doc', entry(3));
            expect(revsIn(dir)).toEqual([1, 2, 3]);
            // the same before a snapshot
            writeFileSync(log, readFileSync(log, 'utf8').replace('"user":"x"', '"user":"y"'));
            utimesSync(log, when, when);
            await expect(storage.saveSnapshot('doc', snap(3))).rejects.toThrow(/the log of doc was changed by somebody else/);
            expect(snapshotRev(dir)).toBe(0);
        }
    });

    it('REQ-S36: a time of last change that differs is enough, also when nothing else does', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        await storage.append('doc', entry(1));
        const log = join(dir, 'doc', 'log.jsonl');
        const when = new Date(Date.now() - 3_600_000);
        utimesSync(log, when, when);
        await expect(storage.append('doc', entry(2))).rejects.toThrow(/changed by somebody else/);
        await storage.load('doc');
        await storage.append('doc', entry(2));
        // what the storage itself does to the log is not taken for somebody else's doing: appends, a torn line cut off, a rewrite
        const rewriting = new FileStorage(dir, { compactAboveBytes: 0, keepTail: 1 });
        cleanup.push(() => rewriting.close());
        appendFileSync(log, '{"rev":3,"cl');
        expect((await rewriting.load('doc'))!.entries.map((e) => e.rev)).toEqual([1, 2]);
        await rewriting.append('doc', entry(3));
        await rewriting.saveSnapshot('doc', snap(3));
        await rewriting.append('doc', entry(4));
        await rewriting.saveSnapshot('doc', snap(4));
        await rewriting.append('doc', entry(5));
        expect(revsIn(dir)).toEqual([4, 5]);
    });

    // The time of a log's last change is set to a whole second before the storage reads it, so that a test can put exactly that time back.
    const when = new Date(1_700_000_000_000);
    async function knownAt() {
        const dir = tempDir();
        const first = new FileStorage(dir);
        await first.create('doc', snap(0));
        await first.append('doc', entry(1));
        first.close();
        const log = join(dir, 'doc', 'log.jsonl');
        utimesSync(log, when, when);
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        expect((await storage.load('doc'))!.entries.map((e) => e.rev)).toEqual([1]);
        return { dir, log, storage };
    }

    it('REQ-S36: each of the things compared is enough by itself: another file, another length, another time of last change', async () => {
        // another file with the same bytes and the same time: a copy that keeps the time, moved into place
        const copied = await knownAt();
        writeFileSync(`${copied.log}.copy`, readFileSync(copied.log));
        utimesSync(`${copied.log}.copy`, when, when);
        renameSync(`${copied.log}.copy`, copied.log);
        await expect(copied.storage.append('doc', entry(2))).rejects.toThrow(/the log of doc was replaced or removed/);
        expect(revsIn(copied.dir)).toEqual([1]);
        await copied.storage.load('doc');
        await copied.storage.append('doc', entry(2));
        // the same file, longer, with the time put back
        const longer = await knownAt();
        appendFileSync(longer.log, `${JSON.stringify(entry(2))}\n`);
        utimesSync(longer.log, when, when);
        await expect(longer.storage.append('doc', entry(2))).rejects.toThrow(/the log of doc was changed by somebody else/);
        expect(revsIn(longer.dir)).toEqual([1, 2]);
        await longer.storage.load('doc');
        await longer.storage.append('doc', entry(3));
        // the same file, the same bytes, a second later
        const touched = await knownAt();
        const later = new Date(when.getTime() + 1000);
        utimesSync(touched.log, later, later);
        await expect(touched.storage.saveSnapshot('doc', snap(1))).rejects.toThrow(/the log of doc was changed by somebody else/);
        expect(snapshotRev(touched.dir)).toBe(0);
        await touched.storage.load('doc');
        await touched.storage.saveSnapshot('doc', snap(1));
    });

    it('LIM-27: other content of the same length written over the same file, with the time of its last change put back exactly, goes unnoticed', async () => {
        const { log, storage } = await knownAt();
        const other = readFileSync(log, 'utf8').replace('"user":"u"', '"user":"x"');
        writeFileSync(log, other);
        utimesSync(log, when, when);
        await storage.append('doc', entry(2));
        expect(readFileSync(log, 'utf8')).toBe(`${other}${JSON.stringify(entry(2))}\n`);
    });

    it('LIM-27: a snapshot put back alone under a running server goes unnoticed: the storage goes on, and its next snapshot replaces the one put back', async () => {
        const dir = tempDir();
        const storage = new FileStorage(dir);
        cleanup.push(() => storage.close());
        await storage.create('doc', snap(0));
        for (let r = 1; r <= 3; r++) await storage.append('doc', entry(r));
        await storage.saveSnapshot('doc', snap(3));
        writeFileSync(join(dir, 'doc', 'snapshot.json'), JSON.stringify(snap(0)));
        await storage.append('doc', entry(4));
        expect(snapshotRev(dir)).toBe(0);
        await storage.saveSnapshot('doc', snap(4));
        expect(snapshotRev(dir)).toBe(4);
        expect((await storage.load('doc'))!.tail!.map((e) => e.rev)).toEqual([1, 2, 3, 4]);
    });

    it('REQ-S19 / REQ-S23 / REQ-S35 / REQ-S38 / INV-8: on random histories a file storage gives back exactly what was stored, whatever the piece size, the tail kept and the moments of rewriting', async () => {
        const runs = Number(process.env.STORAGE_RUNS ?? 150);
        for (let seed = 1; seed <= runs; seed++) {
            let x = seed * 2654435761 >>> 0;
            const rnd = (n: number) => {
                x = (Math.imul(x ^ (x >>> 15), x | 1) + 0x6D2B79F5) >>> 0;
                return x % n;
            };
            const dir = tempDir();
            const keepTail = [0, 1, 3, 1000][rnd(4)]!;
            const keepTailBytes = [0, 300, 2000, 1e9][rnd(4)]!;
            const compactAboveBytes = [0, 500, 4000, Number.POSITIVE_INFINITY][rnd(4)]!;
            const open = () => {
                const st = new FileStorage(dir, { fsync: false, keepTail, keepTailBytes, compactAboveBytes, chunkBytes: [1, 7, 64, 4096][rnd(4)]! });
                cleanup.push(() => st.close());
                return st;
            };
            // entries of very different sizes, with characters of one to four bytes
            const make = (rev: number): Entry => ({ ...entry(rev), user: ['u', 'u\u00E9', '\u8868'.repeat(rnd(40)), '\u{1F600}'.repeat(rnd(120))][rnd(4)]! });
            const bytes = (e: Entry) => Buffer.byteLength(`${JSON.stringify(e)}\n`);
            let storage = open();
            await storage.create('doc', snap(0));
            const all: Entry[] = []; // every entry that was appended: all[i].rev === i + 1
            let at = 0; // the revision of the stored snapshot
            let rewritten = false;
            const where = `seed ${seed}`;
            for (let step = 0; step < 40; step++) {
                const what = rnd(10);
                if (what < 5) {
                    const e = make(all.length + 1);
                    await storage.append('doc', e);
                    all.push(e);
                } else if (what === 5) {
                    await expect(storage.append('doc', make(all.length + 2 + rnd(3))), where).rejects.toThrow(/log gap/);
                    await expect(storage.saveSnapshot('doc', snap(all.length + 1 + rnd(3))), where).rejects.toThrow(/beyond the log/);
                } else if (what === 6 && all.length > at) {
                    // the whole lines in the file; half a line from a crash is dropped when the document is read again
                    const sizeBefore = readFileSync(join(dir, 'doc', 'log.jsonl')).lastIndexOf(10) + 1;
                    at += 1 + rnd(all.length - at);
                    await storage.saveSnapshot('doc', snap(at));
                    const sizeAfter = statSync(join(dir, 'doc', 'log.jsonl')).size;
                    if (sizeAfter < sizeBefore) {
                        rewritten = true;
                        // what is left: a tail within its bounds, and everything after the snapshot
                        const after = all.slice(at).reduce((n, e) => n + bytes(e), 0);
                        expect(sizeAfter - after, where).toBeLessThanOrEqual(keepTailBytes);
                        expect(sizeBefore, where).toBeGreaterThan(compactAboveBytes);
                    }
                } else if (what === 7) {
                    storage.close();
                    if (rnd(2)) appendFileSync(join(dir, 'doc', 'log.jsonl'), JSON.stringify(make(all.length + 1)).slice(0, 1 + rnd(30))); // a crash in the middle of an append
                    storage = open();
                } else {
                    const loaded = (await storage.load('doc'))!;
                    expect(loaded.snapshot, where).toEqual(snap(at));
                    expect(loaded.entries, where).toEqual(all.slice(at));
                    const tail = loaded.tail!;
                    // the most recent entries up to the snapshot, without a gap, within both bounds
                    expect(tail, where).toEqual(all.slice(at - tail.length, at));
                    expect(tail.length, where).toBeLessThanOrEqual(keepTail);
                    const tailBytes = tail.reduce((n, e) => n + bytes(e), 0);
                    expect(tailBytes, where).toBeLessThanOrEqual(keepTailBytes);
                    // and as many as the bounds allow, as long as the file was never shortened
                    if (!rewritten && tail.length < Math.min(keepTail, at)) expect(tailBytes + bytes(all[at - tail.length - 1]!), where).toBeGreaterThan(keepTailBytes);
                }
            }
            const final = (await open().load('doc'))!;
            expect(final.snapshot, where).toEqual(snap(at));
            expect(final.entries, where).toEqual(all.slice(at));
            storage.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('FileStorage, round 4', () => {
    type Options = NonNullable<ConstructorParameters<typeof FileStorage>[1]>;
    function fresh(opts: Options = {}) {
        // a root with a parent of its own: what a wrong directory name writes next to the root stays in there
        const outside = tempDir();
        const dir = join(outside, 'root');
        const open = (more: Options = {}) => {
            const s = new FileStorage(dir, { fsync: false, ...opts, ...more });
            cleanup.push(() => s.close());
            return s;
        };
        return { dir, outside, storage: open(), open };
    }
    const revs = (loaded: { entries: Entry[] } | null) => loaded!.entries.map((e) => e.rev);
    const outcome = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? 'ok' : `${(r.reason as Error).constructor.name}: ${(r.reason as Error).message}`);

    it('R4S-1 / REQ-S39: a write to a document the storage does not remember is not upset by another document being read in the same tick', async () => {
        const { storage, open } = fresh({ maxRemembered: 1 });
        await storage.create('a', snap(0));
        await storage.create('b', snap(0));
        // both are started in the same tick, as the rooms of two documents do
        expect((await Promise.allSettled([storage.append('a', entry(1)), storage.load('b')])).map(outcome)).toEqual(['ok', 'ok']);
        expect((await Promise.allSettled([storage.saveSnapshot('a', snap(1)), storage.append('b', entry(1)), storage.load('a'), storage.saveSnapshot('b', snap(1))])).map(outcome)).toEqual(['ok', 'ok', 'ok', 'ok']);
        await storage.append('a', entry(2));
        await storage.append('b', entry(2));
        expect(() => storage.close()).not.toThrow();
        for (const unit of ['a', 'b']) {
            const loaded = (await open().load(unit))!;
            expect(loaded.snapshot.rev).toBe(1);
            expect(revs(loaded)).toEqual([2]);
        }
    });

    it('R4S-1 / REQ-S39: two documents whose changesets arrive in the same tick are both committed, however few documents the storage remembers', async () => {
        const { storage } = fresh({ maxRemembered: 1 });
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4) });
        const peers = ['a', 'b'].map((unit) => {
            const sent: { type: string; code?: string }[] = [];
            let closed = false;
            const peer = hub.accept({ send: (raw) => sent.push(JSON.parse(raw) as { type: string; code?: string }), close: () => { closed = true; } });
            return { unit, peer, sent, closed: () => closed };
        });
        for (const p of peers) await p.peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: p.unit, key: `k-${p.unit}` }));
        for (let round = 1; round <= 3; round++) {
            await Promise.all(peers.map((p) => p.peer.message(JSON.stringify({ type: 'submit', seq: round, base: round - 1, ops: [setCell(0, 0, { c: v(`x${round}`) })] }))));
        }
        for (const p of peers) {
            expect(p.sent.map((m) => m.type + (m.code ? `:${m.code}` : '')), p.unit).toEqual(['welcome', 'ack', 'ack', 'ack']);
            expect(p.closed(), p.unit).toBe(false);
        }
        await hub.close();
        expect(() => storage.close()).not.toThrow();
    });

    it('R4S-2 / REQ-S24: documents whose ids differ only in the case of their letters are different documents, on every file system', async () => {
        const { dir, storage, open } = fresh();
        await storage.create('Secret-Doc', snap(0, { data: { owner: 'alice' } }));
        await storage.append('Secret-Doc', entry(1));
        expect(await storage.load('secret-doc')).toBeNull();
        expect(await storage.load('SECRET-DOC')).toBeNull();
        await expect(storage.append('secret-doc', entry(1))).rejects.toThrow(/document secret-doc not found/);
        await expect(storage.saveSnapshot('SECRET-DOC', snap(0))).rejects.toThrow(/document SECRET-DOC not found/);
        await storage.create('SECRET-DOC', snap(0, { data: { owner: 'mallory' } }));
        await storage.create('secret-doc', snap(0, { data: { owner: 'bob' } }));
        await storage.append('secret-doc', entry(1));
        await storage.append('secret-doc', entry(2));
        const again = open();
        expect((await again.load('Secret-Doc'))!.snapshot.data).toEqual({ owner: 'alice' });
        expect(revs(await again.load('Secret-Doc'))).toEqual([1]);
        expect((await again.load('SECRET-DOC'))!.snapshot.data).toEqual({ owner: 'mallory' });
        expect(revs(await again.load('SECRET-DOC'))).toEqual([]);
        expect((await again.load('secret-doc'))!.snapshot.data).toEqual({ owner: 'bob' });
        expect(revs(await again.load('secret-doc'))).toEqual([1, 2]);
        // three directories, and no two names that a file system which ignores case would take for one
        const names = readdirSync(dir);
        expect(names.length).toBe(3);
        expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(3);
    });

    it('R4S-2 / REQ-S24: every id has a directory of its own, directly under the root, whose name has no capital letter and no dot', async () => {
        const { dir, outside, storage, open } = fresh();
        const ids = ['a', 'A', '_a', '__a', '_A', 'a_', 'a.', 'a-', '_-', '-', '--', '.', '..', '...', '_', '__', '_.', '._', 'aB', 'a_b', 'Ab', 'AB', 'ab', 'a.b', 'a_-b', 'a-b', 'A.B', 'con', 'x'.repeat(128), 'X'.repeat(127), `${'X'.repeat(127)}x`, '0', 'snapshot.json', 'log.jsonl'];
        expect(new Set(ids).size).toBe(ids.length);
        for (const [i, unit] of ids.entries()) {
            expect(await storage.load(unit), unit).toBeNull();
            await storage.create(unit, snap(0, { data: { i } }));
            await storage.append(unit, entry(1));
        }
        const names = readdirSync(dir);
        expect(names.length).toBe(ids.length);
        expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(ids.length);
        for (const name of names) {
            expect(name).toMatch(/^[a-z0-9_-]{1,255}$/);
            expect(statSync(join(dir, name)).isDirectory()).toBe(true);
        }
        // what a simple id is called does not change: lower-case letters, digits and hyphens stand for themselves
        for (const plain of ['a', 'ab', 'a-b', '0', 'con', '-', '--']) expect(names).toContain(plain);
        const again = open();
        for (const [i, unit] of ids.entries()) {
            const loaded = (await again.load(unit))!;
            expect(loaded.snapshot.data, unit).toEqual({ i });
            expect(revs(loaded), unit).toEqual([1]);
        }
        // nothing appeared next to the root
        expect(readdirSync(outside)).toEqual(['root']);
        // the one kind of id whose name would not fit in 255 bytes: 128 characters, none of which stands for itself
        for (const unit of ['X'.repeat(128), '_'.repeat(128), '.'.repeat(128), `${'A_.'.repeat(42)}ZZ`]) {
            await expect(storage.create(unit, snap(0)), unit).rejects.toThrow(/invalid document id/);
            await expect(storage.load(unit), unit).rejects.toThrow(/invalid document id/);
        }
        expect(readdirSync(dir).length).toBe(ids.length);
    });

    it('R4S-3 / REQ-S27: a line that is JSON but not an entry means the log is damaged; nothing of it is handed out, and nothing is written after it', async () => {
        for (const line of ['{}', '[]', '42', '"x"', 'true', 'null', '{"rev":"3"}', '{"rev":null}', '{"foo":1}', '{"rev":3.5}', '{"rev":-1}', '{"rev":1e400}', '[3]']) {
            for (const [where, before] of [['first', ''], ['after an entry', `${JSON.stringify(entry(3))}\n`]] as const) {
                const { dir, storage, open } = fresh();
                await storage.create('d', snap(3));
                storage.close();
                const content = `${before}${line}\n`;
                writeFileSync(join(dir, 'd', 'log.jsonl'), content);
                const what = `${line} ${where}`;
                const opened = open();
                await expect(opened.load('d'), what).rejects.toThrow(`corrupt log for d at byte ${Buffer.byteLength(before)}`);
                await expect(opened.append('d', entry(4)), what).rejects.toThrow(/corrupt log for d/);
                await expect(opened.saveSnapshot('d', snap(3)), what).rejects.toThrow(/corrupt log for d/);
                expect(readFileSync(join(dir, 'd', 'log.jsonl'), 'utf8'), what).toBe(content);
            }
        }
    });

    it('R4S-3 / REQ-S27: a snapshot file that does not hold a snapshot is an error with a name, not a TypeError', async () => {
        for (const text of ['null', '42', '"x"', '[]', '{}', '{"rev":"3"}', '{"rev":1.5}', '{"rev":-1}', 'not json', '']) {
            const { dir, storage, open } = fresh();
            await storage.create('d', snap(0));
            await storage.append('d', entry(1));
            storage.close();
            writeFileSync(join(dir, 'd', 'snapshot.json'), text);
            const opened = open();
            await expect(opened.load('d'), text).rejects.toThrow(/corrupt snapshot for d/);
            await expect(opened.append('d', entry(2)), text).rejects.toThrow(/corrupt snapshot for d/);
            expect(readFileSync(join(dir, 'd', 'log.jsonl'), 'utf8'), text).toBe(`${JSON.stringify(entry(1))}\n`);
        }
        // REQ-S27: a storage that knew the document knows nothing of it after a load that failed
        const { dir, storage } = fresh();
        await storage.create('d', snap(0));
        await storage.append('d', entry(1));
        writeFileSync(join(dir, 'd', 'snapshot.json'), 'null');
        await expect(storage.load('d')).rejects.toThrow(/corrupt snapshot for d/);
        await expect(storage.append('d', entry(2))).rejects.toThrow(/corrupt snapshot for d/);
        await expect(storage.saveSnapshot('d', snap(1))).rejects.toThrow(/corrupt snapshot for d/);
        expect(readFileSync(join(dir, 'd', 'snapshot.json'), 'utf8')).toBe('null');
    });

    it('R4S-4 / REQ-S35: `keepTail: Infinity` keeps every entry the bytes allow; a rewrite needs no memory in proportion to it', async () => {
        for (const keepTail of [Number.POSITIVE_INFINITY, 1e15, 2 ** 31]) {
            const all = fresh({ keepTail, keepTailBytes: Number.POSITIVE_INFINITY, compactAboveBytes: 0 });
            await all.storage.create('d', snap(0));
            for (let r = 1; r <= 5; r++) await all.storage.append('d', entry(r));
            await all.storage.saveSnapshot('d', snap(5));
            const kept = (await all.open().load('d'))!;
            expect(kept.snapshot.rev, String(keepTail)).toBe(5);
            expect(kept.tail!.map((e) => e.rev), String(keepTail)).toEqual([1, 2, 3, 4, 5]);
            // bounded in bytes only: the two most recent ones fit
            const line = Buffer.byteLength(`${JSON.stringify(entry(1))}\n`);
            const some = fresh({ keepTail, keepTailBytes: 2 * line, compactAboveBytes: 0 });
            await some.storage.create('d', snap(0));
            for (let r = 1; r <= 5; r++) await some.storage.append('d', entry(r));
            await some.storage.saveSnapshot('d', snap(5));
            expect(readFileSync(join(some.dir, 'd', 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev), String(keepTail)).toEqual([4, 5]);
            await some.storage.append('d', entry(6));
            expect(revs(await some.open().load('d'))).toEqual([6]);
        }
    });

    it('R4S-4: an option that is not a number the storage can work with is refused when the storage is made, not at the first write', () => {
        const dir = tempDir();
        const bad: [keyof Options, unknown][] = [
            ['keepTail', Number.NaN], ['keepTail', -1], ['keepTail', 1.5], ['keepTail', '3'],
            ['keepTailBytes', Number.NaN], ['keepTailBytes', -1], ['keepTailBytes', '3'],
            ['compactAboveBytes', Number.NaN], ['compactAboveBytes', -1], ['compactAboveBytes', null],
            ['chunkBytes', 0], ['chunkBytes', Number.NaN], ['chunkBytes', 1.5], ['chunkBytes', Number.POSITIVE_INFINITY], ['chunkBytes', -4096], ['chunkBytes', 2 ** 31],
            ['maxRemembered', 0], ['maxRemembered', Number.NaN], ['maxRemembered', -1], ['maxRemembered', 2.5],
        ];
        for (const [name, value] of bad) expect(() => new FileStorage(dir, { [name]: value } as Options), `${name}: ${String(value)}`).toThrow(new RegExp(`FileStorage: ${name} `));
        // the values that mean "no bound" are fine, and so is leaving an option out
        expect(() => new FileStorage(dir, { keepTail: Number.POSITIVE_INFINITY, keepTailBytes: Number.POSITIVE_INFINITY, compactAboveBytes: Number.POSITIVE_INFINITY, maxRemembered: Number.POSITIVE_INFINITY, chunkBytes: 1 }).close()).not.toThrow();
        expect(() => new FileStorage(dir, { keepTail: 0, keepTailBytes: 0, compactAboveBytes: 0, maxRemembered: 1, fsync: undefined, keepTail_: undefined } as Options).close()).not.toThrow();
        expect(() => new FileStorage(dir, { keepTail: undefined, chunkBytes: undefined }).close()).not.toThrow();
    });

    it('R4S-9 / REQ-S35 / REQ-S23: a tail of exactly as many bytes as allowed is kept whole, by a rewrite and by a load', async () => {
        const line = Buffer.byteLength(`${JSON.stringify(entry(1))}\n`);
        for (let r = 2; r <= 8; r++) expect(Buffer.byteLength(`${JSON.stringify(entry(r))}\n`)).toBe(line);
        for (const rewrite of [false, true]) {
            for (const [allowed, kept] of [[3 * line, [6, 7, 8]], [3 * line - 1, [7, 8]], [3 * line + 1, [6, 7, 8]], [line, [8]], [line - 1, []], [0, []]] as const) {
                const { dir, storage, open } = fresh({ keepTail: 100, keepTailBytes: allowed, compactAboveBytes: rewrite ? 0 : Number.POSITIVE_INFINITY });
                await storage.create('d', snap(0));
                for (let r = 1; r <= 8; r++) await storage.append('d', entry(r));
                await storage.saveSnapshot('d', snap(8));
                const what = `${rewrite ? 'rewrite' : 'load'}, ${allowed} bytes`;
                expect((await open({ compactAboveBytes: Number.POSITIVE_INFINITY }).load('d'))!.tail!.map((e) => e.rev), what).toEqual(kept);
                if (rewrite) expect(statSync(join(dir, 'd', 'log.jsonl')).size, what).toBe(kept.length * line);
            }
        }
    });

    it('R4S-9 / REQ-S36: after a rewrite that keeps nothing behind the snapshot, a snapshot of that same revision is still accepted, and an older one is not', async () => {
        for (const reload of [false, true]) {
            const { storage, open } = fresh({ keepTail: 0, compactAboveBytes: 0 });
            await storage.create('d', snap(0));
            for (let r = 1; r <= 4; r++) await storage.append('d', entry(r));
            await storage.saveSnapshot('d', snap(2));
            const s = reload ? open() : storage;
            await s.saveSnapshot('d', snap(2));
            await expect(s.saveSnapshot('d', snap(1))).rejects.toThrow(/snapshot of d at 1 is before the log, which starts after 2/);
            await s.saveSnapshot('d', snap(4));
            await s.saveSnapshot('d', snap(4));
            await expect(s.saveSnapshot('d', snap(3))).rejects.toThrow(/snapshot of d at 3 is before the log, which starts after 4/);
            await s.append('d', entry(5));
            const loaded = (await open().load('d'))!;
            expect(loaded.snapshot.rev).toBe(4);
            expect(revs(loaded)).toEqual([5]);
            expect(loaded.tail).toEqual([]);
        }
    });
});

describe('FileStorage, round 5', () => {
    type Options = NonNullable<ConstructorParameters<typeof FileStorage>[1]>;
    function fresh(opts: Options = {}) {
        // a root with a parent of its own: what a wrong directory name writes next to the root stays in there
        const outside = tempDir();
        const dir = join(outside, 'root');
        const open = (more: Options = {}) => {
            const s = new FileStorage(dir, { fsync: false, ...opts, ...more });
            cleanup.push(() => s.close());
            return s;
        };
        return { dir, outside, storage: open(), open, log: join(dir, 'd', 'log.jsonl'), snapshot: join(dir, 'd', 'snapshot.json') };
    }
    const revsIn = (log: string): number[] => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).rev);
    const known = (s: FileStorage) => [...(s as unknown as { known: Map<string, unknown> }).known.keys()];
    // two histories of the same length: this storage's, and somebody else's
    const mine = (rev: number): Entry => ({ ...entry(rev), client: 'mine', h: `mine${rev}` });
    const theirs = (rev: number): Entry => ({ ...entry(rev), client: 'theirs', h: `theirs${rev}` });
    /** `d` of history "mine" at revision 3 in a storage; and a directory `d` of history "theirs" at revision 3 next to it */
    async function twoHistories(opts: Options = {}) {
        const f = fresh(opts);
        await f.storage.create('d', snap(0, { data: { who: 'mine' } }));
        for (let r = 1; r <= 3; r++) await f.storage.append('d', mine(r));
        const elsewhere = new FileStorage(join(f.outside, 'elsewhere'), { fsync: false });
        await elsewhere.create('d', snap(0, { data: { who: 'theirs' } }));
        for (let r = 1; r <= 3; r++) await elsewhere.append('d', theirs(r));
        elsewhere.close();
        const replace = () => {
            rmSync(join(f.dir, 'd'), { recursive: true, force: true });
            cpSync(join(f.outside, 'elsewhere', 'd'), join(f.dir, 'd'), { recursive: true });
        };
        return { ...f, replace };
    }
    const clients = (log: string) => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as Entry).client);

    it.skipIf(process.getuid?.() === 0)('R5SB-1 / REQ-S50 / LIM-26: a document directory that cannot be searched is not "no such document": load and create fail, and the hub answers INTERNAL, not NOT_FOUND', async () => {
        const { dir, storage, open, log } = fresh();
        await storage.create('d', snap(0));
        await storage.append('d', entry(1));
        storage.close();
        chmodSync(join(dir, 'd'), 0o000);
        cleanup.push(() => chmodSync(join(dir, 'd'), 0o755));
        const s = open();
        await expect(s.load('d')).rejects.toThrow(/EACCES/);
        await expect(s.create('d', snap(0))).rejects.toThrow(/EACCES/);
        const hub = new Hub({ storage: s, room: { clientId: (k) => k } });
        const frames: { type: string; code?: string; fatal?: boolean }[] = [];
        const peer = hub.accept({ send: (raw) => void frames.push(JSON.parse(raw) as { type: string }), close: () => {} });
        await peer.message(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'd', key: 'k' }));
        expect(frames).toMatchObject([{ type: 'error', code: 'INTERNAL', fatal: false }]);
        await hub.close();
        chmodSync(join(dir, 'd'), 0o755);
        expect((await s.load('d'))!.entries).toEqual([entry(1)]);
        expect(revsIn(log)).toEqual([1]);
    });

    it('R5SA-3 / R5SB-2 / REQ-S52: after a snapshot refused because the directory was replaced, appends and snapshots are refused too, until the document is loaded again', async () => {
        const { storage, replace, log, snapshot } = await twoHistories();
        replace();
        const before = readFileSync(log, 'utf8');
        await expect(storage.saveSnapshot('d', snap(3))).rejects.toThrow('the log of d was replaced or removed since this storage last wrote it');
        await expect(storage.append('d', mine(4))).rejects.toThrow('the log of d was replaced or removed since this storage last wrote it (no write is taken before the document is loaded again)');
        await expect(storage.saveSnapshot('d', snap(3))).rejects.toThrow(/no write is taken before the document is loaded again/);
        expect(readFileSync(log, 'utf8')).toBe(before);
        expect((JSON.parse(readFileSync(snapshot, 'utf8')) as StoredSnapshot).data).toEqual({ who: 'theirs' });
        // whoever loads it goes by what is on the disk now
        expect((await storage.load('d'))!.entries).toEqual([1, 2, 3].map(theirs));
        await storage.append('d', theirs(4));
        expect(clients(log)).toEqual(['theirs', 'theirs', 'theirs', 'theirs']);
    });

    it('R5SA-9 / R5SB-10 / REQ-S52: a directory that is gone and then put back is not written to before it is loaded again', async () => {
        const { dir, outside, storage, log } = fresh();
        await storage.create('d', snap(0));
        await storage.append('d', entry(1));
        cpSync(join(dir, 'd'), join(outside, 'backup'), { recursive: true });
        await storage.append('d', entry(2));
        rmSync(join(dir, 'd'), { recursive: true });
        await expect(storage.append('d', entry(3))).rejects.toThrow('the log of d was replaced or removed since this storage last wrote it');
        cpSync(join(outside, 'backup'), join(dir, 'd'), { recursive: true });
        await expect(storage.append('d', entry(2))).rejects.toThrow('the log of d was replaced or removed since this storage last wrote it (no write is taken before the document is loaded again)');
        expect(revsIn(log)).toEqual([1]);
        expect((await storage.load('d'))!.entries).toEqual([entry(1)]);
        await storage.append('d', entry(2));
        expect(revsIn(log)).toEqual([1, 2]);
    });

    it('R5SA-3 / LIM-27 / REQ-S39: a document the storage forgot (too many in use) is written by what is on the disk then: a directory replaced meanwhile by another history of the same length goes unnoticed; a refusal is forgotten the same way', async () => {
        const { storage, replace, log } = await twoHistories({ maxRemembered: 1 });
        await storage.create('other', snap(0)); // `d` is forgotten
        expect(known(storage)).toEqual(['other']);
        replace();
        await storage.append('d', mine(4));
        expect(clients(log)).toEqual(['theirs', 'theirs', 'theirs', 'mine']);
        // a refused document takes a place like any other, and is forgotten like any other
        const second = await twoHistories({ maxRemembered: 1 });
        second.replace();
        await expect(second.storage.saveSnapshot('d', snap(3))).rejects.toThrow(/replaced/);
        expect(known(second.storage)).toEqual(['d']);
        await second.storage.create('other', snap(0));
        await second.storage.append('d', mine(4));
        expect(clients(second.log)).toEqual(['theirs', 'theirs', 'theirs', 'mine']);
    });

    it('R5SB-2 / REQ-S52 / REQ-S10: through a hub: the directory is replaced while a snapshot is stored; the room goes on, but its next commit is refused and the room stops, and the document opens as it is on the disk', async () => {
        const f = fresh();
        // the other history: three commits by somebody else, in a directory next to the root
        const otherRoot = join(f.outside, 'elsewhere');
        const otherStorage = new FileStorage(otherRoot, { fsync: false });
        const otherHub = new Hub({ anonymousWriters: true, storage: otherStorage, create: () => book(1, 8, 4), room: { clientId: (k) => k } });
        const hello = (key: string) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'd', key });
        const submit = (seq: number, text: string) => JSON.stringify({ type: 'submit', seq, base: seq - 1, ops: [setCell(seq, 0, { c: v(text) })] });
        const connect = (hub: Hub) => {
            const frames: { type: string; code?: string; rev?: number }[] = [];
            const peer = hub.accept({ send: (raw) => void frames.push(JSON.parse(raw) as { type: string }), close: () => {} });
            return { peer, frames, seen: () => frames.filter((m) => m.type !== 'check').map((m) => m.type + (m.code ? `:${m.code}` : '')) };
        };
        const o = connect(otherHub);
        await o.peer.message(hello('O'));
        for (let seq = 1; seq <= 3; seq++) await o.peer.message(submit(seq, `other ${seq}`));
        await otherHub.close();
        otherStorage.close();
        // this one: a storage that replaces the directory just before the third snapshot reaches the disk
        let swap = false;
        const storage: Storage = {
            load: (unit) => f.storage.load(unit),
            create: (unit, s) => f.storage.create(unit, s),
            append: (unit, e) => f.storage.append(unit, e),
            saveSnapshot: (unit, s) => {
                if (swap) {
                    swap = false;
                    rmSync(join(f.dir, 'd'), { recursive: true, force: true });
                    cpSync(join(otherRoot, 'd'), join(f.dir, 'd'), { recursive: true });
                }
                return f.storage.saveSnapshot(unit, s);
            },
        };
        const errors: string[] = [];
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 8, 4), room: { clientId: (k) => k, limits: { SNAPSHOT_EVERY: 3 }, onEvent: (e) => void (e.type === 'error' && errors.push(e.msg)) } });
        const a = connect(hub);
        await a.peer.message(hello('A'));
        await a.peer.message(submit(1, 'mine 1'));
        await a.peer.message(submit(2, 'mine 2'));
        swap = true;
        await a.peer.message(submit(3, 'mine 3'));
        const onDisk = readFileSync(f.log, 'utf8');
        await a.peer.message(submit(4, 'mine 4'));
        expect(a.seen()).toEqual(['welcome', 'ack', 'ack', 'ack', 'error:UNAVAILABLE']);
        expect(errors.some((m) => /snapshot failed: the log of d was replaced/.test(m))).toBe(true);
        expect(readFileSync(f.log, 'utf8')).toBe(onDisk);
        expect(clients(f.log)).toEqual(['O', 'O', 'O']);
        // the next hello opens what is on the disk
        const b = connect(hub);
        await b.peer.message(hello('B'));
        expect(b.frames[0]).toMatchObject({ type: 'welcome', rev: 3 });
        await hub.close();
    });

    it('R5SA-4 / REQ-S53: a line with two "rev" keys is not an entry: the log is damaged, whichever key comes first', async () => {
        for (const [first, second] of [[1, 3], [3, 1]]) {
            const { storage, open, log } = fresh();
            await storage.create('d', snap(0));
            storage.close();
            const lines = [1, 2, 3, 4].map((r) => JSON.stringify(entry(r)));
            lines[2] = lines[2]!.replace('{"rev":3', `{"rev":${first}`).replace(/}$/, `,"rev":${second}}`);
            writeFileSync(log, `${lines.join('\n')}\n`);
            const at = Buffer.byteLength(`${lines[0]}\n${lines[1]}\n`);
            await expect(open({ compactAboveBytes: 0, keepTail: 0 }).load('d'), `${first}, ${second}`).rejects.toThrow(`corrupt log for d at byte ${at}`);
        }
    });

    it('R5SA-4 / REQ-S53: an entry whose revision is not its first key is written with the revision first, and read back the same', async () => {
        const { storage, open, log } = fresh({ compactAboveBytes: 0, keepTail: 1 });
        await storage.create('d', snap(0));
        const late = (rev: number): Entry => {
            const { rev: _, ...rest } = entry(rev);
            return { ...rest, rev } as Entry;
        };
        expect(JSON.stringify(late(1)).startsWith('{"client"')).toBe(true);
        for (let r = 1; r <= 3; r++) await storage.append('d', late(r));
        const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
        lines.forEach((l, i) => expect(l.startsWith(`{"rev":${i + 1},"client":"c",`)).toBe(true));
        expect(lines.map((l) => JSON.parse(l) as Entry)).toEqual([1, 2, 3].map(entry));
        expect((await open().load('d'))!.entries).toEqual([1, 2, 3].map(entry));
        await storage.saveSnapshot('d', snap(2));
        expect(revsIn(log)).toEqual([2, 3]);
        // an entry of nothing but its revision is a line as well
        await storage.append('d', { rev: 4 } as Entry);
        expect(readFileSync(log, 'utf8').endsWith('\n{"rev":4}\n')).toBe(true);
        expect((await open().load('d'))!.entries.map((e) => e.rev)).toEqual([3, 4]);
    });

    it('R5SA-4 / REQ-S53 / LIM-27: a rewrite that finds a line not written by a storage (changed behind its back, length and time put back) refuses instead of guessing its revision', async () => {
        const { storage, open, log, snapshot } = fresh();
        await storage.create('d', snap(0));
        for (let r = 1; r <= 4; r++) await storage.append('d', entry(r));
        storage.close();
        const when = new Date(1_700_000_000_000);
        utimesSync(log, when, when);
        const s = open({ compactAboveBytes: 0, keepTail: 0 });
        await s.load('d');
        const lines = readFileSync(log, 'utf8').split('\n');
        // the same entry with its keys in another order: as long as before, valid JSON with the same revision
        lines[1] = JSON.stringify(late2());
        function late2() {
            const { rev, ...rest } = entry(2);
            return { ...rest, rev };
        }
        const other = lines.join('\n');
        expect(Buffer.byteLength(other)).toBe(statSync(log).size);
        writeFileSync(log, other);
        utimesSync(log, when, when);
        const at = Buffer.byteLength(`${lines[0]}\n`);
        await expect(s.saveSnapshot('d', snap(3))).rejects.toThrow(`corrupt log for d at byte ${at}`);
        // R12SA-3 (REQ-S140, REQ-S52): the log was changed behind the storage: the document is refused until it is
        // loaded again, and the rejection says so (REQ-S57)
        await expect(s.append('d', entry(5))).rejects.toMatchObject({ reload: true });
        expect(readFileSync(log, 'utf8')).toBe(other);
        expect(existsSync(`${log}.tmp`)).toBe(false);
        // the snapshot itself was stored before the rewrite was tried (REQ-S35)
        expect((JSON.parse(readFileSync(snapshot, 'utf8')) as StoredSnapshot).rev).toBe(3);
    });

    it('R5SA-7 / R5SB-9 / REQ-S37: the notice comes before the log is put aside: when it throws, nothing was moved, and the next load tells again; the log put aside keeps its bytes under the name the notice gives', async () => {
        const { storage, open, log } = fresh();
        await storage.create('d', snap(0));
        for (let r = 1; r <= 3; r++) await storage.append('d', entry(r));
        storage.close();
        writeFileSync(join(log, '..', 'snapshot.json'), JSON.stringify(snap(5)));
        const old = readFileSync(log, 'utf8');
        const notices: string[] = [];
        let fail = true;
        const s = open({
            onNotice: (unit, what) => {
                notices.push(`${unit}: ${what}`);
                if (fail) throw new Error('logger down');
            },
        });
        await expect(s.load('d')).rejects.toThrow('logger down');
        expect(readFileSync(log, 'utf8')).toBe(old);
        expect(readdirSync(join(log, '..')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        // the load that an append implies does the same
        await expect(s.append('d', entry(6))).rejects.toThrow('logger down');
        expect(readFileSync(log, 'utf8')).toBe(old);
        expect(notices).toHaveLength(2);
        fail = false;
        const loaded = (await s.load('d'))!;
        expect(loaded.snapshot.rev).toBe(5);
        expect(loaded.entries).toEqual([]);
        expect(notices).toHaveLength(3);
        const aside = `${log}.before-5`;
        expect(notices[2]).toBe(`d: the log ends at revision 3 and does not reach the snapshot at 5; it is moved to ${aside} and a new log starts at the snapshot`);
        expect(readFileSync(aside, 'utf8')).toBe(old);
        expect(readFileSync(log, 'utf8')).toBe('');
        await s.append('d', entry(6));
        expect(revsIn(log)).toEqual([6]);
    });

    it('REQ-S27: a log missing next to its snapshot is told about before a new one is begun', async () => {
        const { storage, open, log } = fresh();
        await storage.create('d', snap(2));
        storage.close();
        rmSync(log);
        let fail = true;
        const notices: string[] = [];
        const s = open({
            onNotice: (unit, what) => {
                notices.push(`${unit}: ${what}`);
                if (fail) throw new Error('logger down');
            },
        });
        await expect(s.load('d')).rejects.toThrow('logger down');
        expect(existsSync(log)).toBe(false);
        fail = false;
        expect((await s.load('d'))!.entries).toEqual([]);
        expect(notices).toEqual([
            'd: no log next to the snapshot at revision 2; a new one starts at the snapshot (entries acknowledged after the snapshot, if there were any, are not in it)',
            'd: no log next to the snapshot at revision 2; a new one starts at the snapshot (entries acknowledged after the snapshot, if there were any, are not in it)',
        ]);
        expect(readFileSync(log, 'utf8')).toBe('');
        await s.append('d', entry(3));
        expect(revsIn(log)).toEqual([3]);
    });

    it('R5SA-7 / REQ-S37: an onNotice that is not a function is refused when the storage is made', () => {
        const dir = tempDir();
        for (const onNotice of ['log', 42, null, {}]) expect(() => new FileStorage(dir, { onNotice } as unknown as Options), String(onNotice)).toThrow(new TypeError(`FileStorage: onNotice must be a function, got ${typeof onNotice}`));
        expect(() => new FileStorage(dir, { onNotice: undefined }).close()).not.toThrow();
    });

    it('R5SA-2 / REQ-S26 / REQ-S27: a load takes away the temporary files a crash left', async () => {
        const { storage, open, log, snapshot } = fresh();
        await storage.create('d', snap(0));
        await storage.append('d', entry(1));
        storage.close();
        writeFileSync(`${snapshot}.tmp`, '{"rev":1,"h":"h1","g":"h0","da');
        writeFileSync(`${log}.tmp`, `${JSON.stringify(entry(1))}\nhalf a li`);
        const loaded = (await open().load('d'))!;
        expect(loaded.snapshot).toEqual(snap(0));
        expect(loaded.entries).toEqual([entry(1)]);
        expect(readdirSync(join(log, '..')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
    });

    it('R5SA-9 / REQ-S24: no two ids share a directory, also where case is ignored: every id of up to four characters of an alphabet with each kind of character', () => {
        const { storage } = fresh();
        const dirOf = (id: string) => basename((storage as unknown as { dir(u: string): string }).dir(id));
        const alphabet = ['a', 'z', 'A', 'Z', '0', '_', '.', '-'];
        let ids = [''];
        const all: string[] = [];
        for (let n = 1; n <= 4; n++) {
            ids = ids.flatMap((id) => alphabet.map((c) => id + c));
            all.push(...ids);
        }
        expect(all).toHaveLength(4680);
        const seen = new Map<string, string>();
        const clashes: string[] = [];
        for (const id of all) {
            const name = dirOf(id).toLowerCase();
            const other = seen.get(name);
            if (other !== undefined) clashes.push(`${other} and ${id} are both ${name}`);
            else seen.set(name, id);
        }
        expect(clashes.slice(0, 5)).toEqual([]);
    });

    it('R5SA-9 / R5SB-10 / REQ-S35: a log of exactly compactAboveBytes is not rewritten ("larger than"); one byte more is', async () => {
        const line = Buffer.byteLength(`${JSON.stringify(entry(1))}\n`);
        for (const [above, kept] of [[4 * line, [1, 2, 3, 4]], [4 * line - 1, []]] as const) {
            const { storage, log } = fresh({ compactAboveBytes: above, keepTail: 0 });
            await storage.create('d', snap(0));
            for (let r = 1; r <= 4; r++) await storage.append('d', entry(r));
            expect(statSync(log).size).toBe(4 * line);
            await storage.saveSnapshot('d', snap(4));
            expect(revsIn(log), String(above)).toEqual(kept);
        }
    });

    it('R5SA-9 / REQ-S27: a revision beyond 2^53 makes the line not an entry', async () => {
        const { storage, open, log } = fresh();
        await storage.create('d', snap(0));
        storage.close();
        writeFileSync(log, `${JSON.stringify(entry(1)).replace('{"rev":1', '{"rev":9007199254740993')}\n`);
        await expect(open().load('d')).rejects.toThrow('corrupt log for d at byte 0');
    });

    it('R5SA-9 / REQ-S36 / REQ-S37: after a log was put aside, the log starts after the snapshot: an older snapshot is refused as before the log', async () => {
        const { storage, open, log } = fresh();
        await storage.create('d', snap(0));
        for (let r = 1; r <= 3; r++) await storage.append('d', entry(r));
        storage.close();
        writeFileSync(join(log, '..', 'snapshot.json'), JSON.stringify(snap(5)));
        const s = open();
        await s.load('d');
        await s.append('d', entry(6));
        await expect(s.saveSnapshot('d', snap(3))).rejects.toThrow('snapshot of d at 3 is before the log, which starts after 5');
        expect((await open().load('d'))!.entries.map((e) => e.rev)).toEqual([6]);
    });

    it('R5SA-9 / R5SB-7 / REQ-S26: a log of a single byte without a snapshot is not overwritten; an empty one is', async () => {
        const { storage, open, log, snapshot } = fresh();
        await storage.create('d', snap(0));
        storage.close();
        rmSync(snapshot);
        writeFileSync(log, '{');
        await expect(open().create('d', snap(0))).rejects.toThrow('document d has a log but no snapshot; refusing to overwrite it');
        // what a crash while a document was being made leaves: it can be made again
        const states: Record<string, (dir: string) => void> = {
            'an empty log, no snapshot': (d) => writeFileSync(join(d, 'log.jsonl'), ''),
            'an empty log and half a snapshot.json.tmp': (d) => {
                writeFileSync(join(d, 'log.jsonl'), '');
                writeFileSync(join(d, 'snapshot.json.tmp'), '{"rev":0,"h"');
            },
            'only log.jsonl.tmp': (d) => writeFileSync(join(d, 'log.jsonl.tmp'), ''),
            'only the directory': () => {},
        };
        for (const [what, make] of Object.entries(states)) {
            const f = fresh();
            mkdirSync(join(f.dir, 'd'));
            make(join(f.dir, 'd'));
            expect(await f.storage.load('d'), what).toBeNull();
            await f.storage.create('d', snap(0));
            await f.storage.append('d', entry(1));
            expect((await f.open().load('d'))!.entries, what).toEqual([entry(1)]);
        }
    });

    it('R5SB-10 / REQ-S36: a document directory replaced by a plain file is a log that was replaced or removed', async () => {
        const { dir, storage } = fresh();
        await storage.create('d', snap(0));
        await storage.append('d', entry(1));
        rmSync(join(dir, 'd'), { recursive: true });
        writeFileSync(join(dir, 'd'), 'not a directory');
        await expect(storage.append('d', entry(2))).rejects.toThrow('the log of d was replaced or removed since this storage last wrote it');
    });

    it('R5SB-8 / REQ-S23 / REQ-S38: a load whose tail window lets go of more than 1024 entries still bounds the tail in bytes', async () => {
        const pad = (r: number) => (r % 7) * 30 + (r % 2) * 100;
        const padded = (r: number): Entry => ({ ...entry(r), user: 'u'.repeat(pad(r)) });
        const n = 3000;
        const { storage, open } = fresh({ compactAboveBytes: Number.POSITIVE_INFINITY });
        await storage.create('d', snap(0));
        for (let r = 1; r <= n; r++) await storage.append('d', padded(r));
        await storage.saveSnapshot('d', snap(n));
        const size = (r: number) => Buffer.byteLength(`${JSON.stringify(padded(r))}\n`);
        const bound = 40 * 200;
        // the longest run of the last ones whose bytes are within the bound
        let total = 0;
        let first = n + 1;
        while (first > 1 && total + size(first - 1) <= bound) total += size(--first);
        const tail = (await open({ keepTail: Number.POSITIVE_INFINITY, keepTailBytes: bound }).load('d'))!.tail!;
        expect(tail.map((e) => e.rev)).toEqual(Array.from({ length: n - first + 1 }, (_, i) => first + i));
    });

    it('R5SB-10 / REQ-S36: when the log was replaced and the entry also leaves a gap, the refusal is for the replaced log', async () => {
        const { storage, log } = fresh();
        await storage.create('d', snap(0));
        await storage.append('d', entry(1));
        writeFileSync(`${log}.copy`, readFileSync(log));
        renameSync(`${log}.copy`, log);
        await expect(storage.append('d', entry(5))).rejects.toThrow('the log of d was replaced or removed since this storage last wrote it');
        await expect(storage.append('d', entry(2))).rejects.toThrow(/no write is taken before the document is loaded again/);
        await storage.load('d');
        await storage.append('d', entry(2));
        expect(revsIn(log)).toEqual([1, 2]);
    });

    it('R5SB-10 / REQ-S39: creating a document again is a use: when there are too many, the one used longest ago goes', async () => {
        const { dir, storage } = fresh({ maxRemembered: 2 });
        await storage.create('a', snap(0));
        await storage.create('b', snap(0));
        rmSync(join(dir, 'a'), { recursive: true });
        await storage.create('a', snap(0));
        await storage.create('c', snap(0));
        expect(known(storage)).toEqual(['a', 'c']);
    });

    it('LIM-39 / REQ-S24: an id made of lower-case letters is its own directory name, also when Windows keeps that name for a device', async () => {
        const { dir, storage } = fresh();
        for (const unit of ['con', 'nul', 'aux', 'prn', 'com1', 'lpt1']) {
            await storage.create(unit, snap(0));
            expect(statSync(join(dir, unit)).isDirectory()).toBe(true);
        }
    });
});
