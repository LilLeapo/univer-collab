/**
 * The wrap-up tidy of the storage and transport (docs/reviews/2026-12-14-wrapup-triage-server.md), `FileStorage`, point
 * tests:
 *
 * - R19SA-1 with R19SB-5 (06 REQ-S182, REQ-S39, REQ-S52, REQ-S25 step 5, REQ-S26, REQ-S149; 10 LIM-114 (6)): the index
 *   `snaps` lists, by file, every document whose snapshot it is (two documents the operator gave one snapshot file), and
 *   keeps a refused document's and one given up after a failure; a snapshot rename that reports an error is looked at once.
 *   In each case a document this storage knows has its snapshot hard-linked as another document's log (the operator's
 *   `ln`, as in `storage.r18.test.ts`): that load is refused and the snapshot left as it is (it was cut to 0 bytes as a
 *   torn line). Reviewer A's `p1-snaps-index` (7 cases) and reviewer B's `a4`, `a4b`, ported; the cases the fix added.
 * - R19SA-2, R19SB-4 (test gaps): reviewer A's `p5-snaps-killers` (a) to (d) and reviewer B's `kb8`, `kb9`, ported: the
 *   index's bound (REQ-S39 `maxRemembered`), `close()`, a snapshot gone from its name, and a forgotten document that
 *   shared its snapshot file.
 * - The numeric options (06 REQ-S55, 05 REQ-P50; as R20P-A2 in the hub): a value that is no number is named by
 *   `shownValue`, nothing of it called.
 *
 * The final tidy (docs/reviews/2026-12-14-final-tidy.md), wrap-up reviewer B's RW-B5: what is done with a record's
 * `snapMaybe` (the second file listed after a rename that reported an error and whose name could not be looked at, 06
 * REQ-S182) had no test: `giveUp` carries it, `refuse` carries it, `snapIs` clears it. B's mutants SB05, SB06, SB09
 * survived every storage test; B's `storage.maybe.test.ts` T1-T3 kill them, ported (the last group of this file).
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { copyFileSync, linkSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { FileStorage } from '../src/index';

/**
 * The file system's calls, each seen before it is made (`at`) and after (`after`), as in `storage.r18.test.ts`: `hook`
 * returns a code to throw then, or null. `after`: the call was made and reports an error all the same (a rename was made).
 */
const H = vi.hoisted(() => ({
    hook: null as null | ((when: 'at' | 'after', call: string, path: string) => string | null),
    paths: new Map<number, string>(),
}));
vi.mock('node:fs', async (importOriginal) => {
    const fs = await importOriginal<typeof import('node:fs')>();
    const fail = (code: string | null, when: string, call: string, p: string) => {
        if (code) throw Object.assign(new Error(`${code}: injected ${when} ${call} '${p}'`), { code });
    };
    const around = <T>(call: string, p: string, made: () => T): T => {
        fail(H.hook?.('at', call, p) ?? null, 'at', call, p);
        const x = made();
        fail(H.hook?.('after', call, p) ?? null, 'after', call, p);
        return x;
    };
    return {
        ...fs,
        openSync: ((p: string, f?: number, m?: unknown) => {
            const fd = (fs.openSync as (...a: unknown[]) => number)(p, f, m);
            H.paths.set(fd, String(p));
            return fd;
        }) as typeof fs.openSync,
        fsyncSync: ((fd: number) => around('fsync', H.paths.get(fd) ?? '', () => fs.fsyncSync(fd))) as typeof fs.fsyncSync,
        renameSync: ((from: string, to: string) => around('rename', String(to), () => fs.renameSync(from, to))) as typeof fs.renameSync,
        statSync: ((p: string, o?: unknown) => around('stat', String(p), () => (fs.statSync as (...a: unknown[]) => unknown)(p, o))) as typeof fs.statSync,
    };
});

const top = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-tidy-')));
afterAll(() => rmSync(top, { recursive: true, force: true }));
afterEach(() => {
    H.hook = null;
});
let n = 0;
const rootOf = () => join(top, `r${n++}`, 'data');

const snap = (rev: number): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev }, seqs: {} });
const entry = (rev: number, who = 'c'): Entry => ({ rev, client: who, seq: rev, user: who, ops: [], h: `${who}${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error & { reload?: unknown }) => `${e.reload === true ? '(reload) ' : ''}${e.message}`);
/** white box: the sizes of the storage's books */
const sizes = (s: FileStorage) => {
    const x = s as unknown as { snaps: Map<string, unknown>; known: Map<string, unknown>; logs: Map<string, string> };
    return { snaps: x.snaps.size, known: x.known.size, logs: x.logs.size };
};
/** a hook that fails `call` on `path` once, `when`, after `arm` has seen its call (null: from the start) */
function once(when: 'at' | 'after', call: string, path: string, code: string, arm?: { when: 'at' | 'after'; call: string; path: string; code?: string }) {
    let armed = arm === undefined;
    let done = false;
    return (w: 'at' | 'after', c: string, p: string): string | null => {
        if (!armed && arm !== undefined && w === arm.when && c === arm.call && p === arm.path) {
            armed = true;
            return arm.code ?? null;
        }
        if (armed && !done && w === when && c === call && p === path) {
            done = true;
            return code;
        }
        return null;
    };
}
const SNAPSHOT_OF = (doc: string) => new RegExp(`is the snapshot of document ${doc} \\(.*\\) too: one file with two names`);

type Case =
    | 'control'
    | 'shared'
    | 'shared-drop'
    | 'despite'
    | 'despite-compacted'
    | 'refused'
    | 'dropped'
    | 'despite, not looked at'
    | 'not made, not looked at'
    | 'not made'
    | 'not known whether shortened'
    | 'shortened, not looked at';

/** reviewer A's `p1-snaps-index`, with the cases the fix added: what happens to b, then a's log made a name of b's snapshot */
async function play(kase: Case) {
    const root = rootOf();
    const compacted = kase === 'despite-compacted' || kase === 'not known whether shortened' || kase === 'shortened, not looked at';
    // despite-compacted: every snapshot shortens the log, and keeps no tail (what a long-lived document's log looks like)
    const s = new FileStorage(root, { fsync: true, maxRemembered: kase === 'shared-drop' ? 3 : 65_536, ...(compacted ? { compactAboveBytes: 0, keepTail: 0 } : {}) });
    const p = (u: string, f: string) => join(root, u, f);
    // a: a document with an empty log; b: at 2, its snapshot at 2
    await s.create('a', snap(0));
    await s.create('b', snap(0));
    for (let r = 1; r <= 2; r++) await s.append('b', entry(r));
    await s.saveSnapshot('b', snap(2));
    const steps: string[] = [];
    const target = p('b', 'snapshot.json');
    const log = p('b', 'log.jsonl');
    if (kase === 'shared' || kase === 'shared-drop') {
        // c: its snapshot is b's file (one more name of it), its own empty log
        await s.create('c', snap(0));
        unlinkSync(p('c', 'snapshot.json'));
        linkSync(p('b', 'snapshot.json'), p('c', 'snapshot.json'));
        steps.push(`load b: ${await outcome(s.load('b'))}`, `load c: ${await outcome(s.load('c'))}`);
        if (kase === 'shared') {
            steps.push(`append c 3: ${await outcome(s.append('c', entry(3)))}`, `snapshot c 3: ${await outcome(s.saveSnapshot('c', snap(3)))}`);
        } else {
            // b used last, then two more documents: c, the one used longest ago, is forgotten (maxRemembered 3)
            steps.push(`append b 3: ${await outcome(s.append('b', entry(3)))}`);
            for (const u of ['d', 'e']) steps.push(`create ${u}: ${await outcome(s.create(u, snap(0)))}`);
        }
    } else if (kase === 'despite' || kase === 'despite-compacted' || kase === 'despite, not looked at' || kase === 'not made, not looked at' || kase === 'not made') {
        await s.append('b', entry(3));
        if (kase === 'despite' || kase === 'despite-compacted') H.hook = once('after', 'rename', target, 'EIO');
        else if (kase === 'despite, not looked at') H.hook = once('at', 'stat', target, 'EIO', { when: 'after', call: 'rename', path: target, code: 'EIO' });
        else if (kase === 'not made, not looked at') H.hook = once('at', 'stat', target, 'EIO', { when: 'at', call: 'rename', path: target, code: 'EIO' });
        else H.hook = once('at', 'rename', target, 'EIO');
        steps.push(`snapshot b 3: ${await outcome(s.saveSnapshot('b', snap(3)))}`);
        H.hook = null;
        steps.push(`b's snapshot on disk at ${(JSON.parse(readFileSync(target, 'utf8')) as { rev: number }).rev}`);
        // b is still remembered: its next append is taken without a load
        steps.push(`append b 4: ${await outcome(s.append('b', entry(4)))}`);
    } else if (kase === 'not known whether shortened' || kase === 'shortened, not looked at') {
        await s.append('b', entry(3));
        // the shortening's rename of the copy over the log: reported failed and the look at the log fails; or made, and the
        // look after it fails (REQ-S140, REQ-S149 point 4): what is at the log's name is not known
        H.hook =
            kase === 'not known whether shortened'
                ? once('at', 'stat', log, 'EIO', { when: 'after', call: 'rename', path: log, code: 'EIO' })
                : once('at', 'stat', log, 'EIO', { when: 'after', call: 'rename', path: log });
        steps.push(`snapshot b 3: ${await outcome(s.saveSnapshot('b', snap(3)))}`);
        H.hook = null;
    } else if (kase === 'refused') {
        // somebody touches b's log (its time): b's next write is refused, with the mark, and b is remembered as refused
        const t = new Date(Date.now() - 3_600_000);
        utimesSync(p('b', 'log.jsonl'), t, t);
        steps.push(`append b 3: ${await outcome(s.append('b', entry(3)))}`);
    } else if (kase === 'dropped') {
        H.hook = once('at', 'fsync', log, 'EIO');
        steps.push(`append b 3 (fsync EIO): ${await outcome(s.append('b', entry(3)))}`);
        H.hook = null;
    }
    const books = sizes(s);
    // the operator links b's snapshot (the file at its name now) as a's log
    const before = readFileSync(target, 'utf8');
    unlinkSync(p('a', 'log.jsonl'));
    linkSync(target, p('a', 'log.jsonl'));
    const loadA = await outcome(s.load('a'));
    const after = readFileSync(target, 'utf8');
    const loadB = await outcome(new FileStorage(root, { fsync: false }).load('b'));
    return { kase, steps, books, loadA: loadA.replaceAll(root, '…'), bSnapshot: after === before ? 'as it was' : `${before.length} bytes -> ${after.length} bytes`, loadB: loadB.replaceAll(root, '…') };
}

describe('tidy, R19SA-1, R19SB-5 (06 REQ-S182, 10 LIM-114 (6)): a log that is the snapshot of a document this storage knows is not loaded, and that snapshot is not cut', () => {
    const cases: Case[] = [
        'control',
        'shared',
        'shared-drop',
        'despite',
        'despite-compacted',
        'refused',
        'dropped',
        'despite, not looked at',
        'not made, not looked at',
        'not made',
        'not known whether shortened',
        'shortened, not looked at',
    ];
    for (const kase of cases) {
        it(kase, async () => {
            const r = await play(kase);
            expect(r.loadA, `the load of a (${JSON.stringify(r.steps)})`).toMatch(SNAPSHOT_OF('b'));
            expect(r.bSnapshot, "b's snapshot").toBe('as it was');
            expect(r.loadB, 'b loads afterwards').toBe('resolved');
            // the index's bound (REQ-S39): at most two files per record
            expect(r.books.snaps).toBeLessThanOrEqual(2 * r.books.known);
        });
    }

    it('what each case went through (the faults were met where they were meant to be)', async () => {
        const steps = async (k: Case) => (await play(k)).steps;
        expect((await steps('despite, not looked at'))[0]).toMatch(/^snapshot b 3: EIO: injected after rename/);
        expect((await steps('despite, not looked at'))[1]).toBe("b's snapshot on disk at 3");
        expect((await steps('not made, not looked at'))[0]).toMatch(/^snapshot b 3: EIO: injected at rename/);
        expect((await steps('not made, not looked at'))[1]).toBe("b's snapshot on disk at 2");
        expect((await steps('not made'))[1]).toBe("b's snapshot on disk at 2");
        expect((await steps('not known whether shortened'))[0]).toBe('snapshot b 3: resolved');
        expect((await steps('dropped'))[0]).toMatch(/^append b 3 \(fsync EIO\): .*EIO: injected at fsync/);
    });

    it('a rename reported failed whose name cannot be looked at: both files are listed until the next snapshot is stored, then one (the bound)', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: true });
        await s.create('b', snap(0));
        await s.append('b', entry(1));
        const target = join(root, 'b', 'snapshot.json');
        H.hook = once('at', 'stat', target, 'EIO', { when: 'after', call: 'rename', path: target, code: 'EIO' });
        expect(await outcome(s.saveSnapshot('b', snap(1)))).toMatch(/^EIO: injected after rename/);
        H.hook = null;
        expect(sizes(s)).toEqual({ snaps: 2, known: 1, logs: 1 });
        // again: the one listed as maybe is replaced, not added to
        H.hook = once('at', 'stat', target, 'EIO', { when: 'after', call: 'rename', path: target, code: 'EIO' });
        expect(await outcome(s.saveSnapshot('b', snap(1)))).toMatch(/^EIO: injected after rename/);
        H.hook = null;
        expect(sizes(s)).toEqual({ snaps: 2, known: 1, logs: 1 });
        await s.append('b', entry(2));
        expect(await outcome(s.saveSnapshot('b', snap(2)))).toBe('resolved');
        expect(sizes(s)).toEqual({ snaps: 1, known: 1, logs: 1 });
    });

    it('a document given up after a failed fsync (REQ-S25 step 5) is read again before its next write, and its record then lists the snapshot read', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: true });
        await s.create('b', snap(0));
        await s.append('b', entry(1));
        await s.saveSnapshot('b', snap(1));
        H.hook = once('at', 'fsync', join(root, 'b', 'log.jsonl'), 'EIO');
        expect(await outcome(s.append('b', entry(2)))).toMatch(/EIO: injected at fsync/);
        H.hook = null;
        // given up: its snapshot stays listed, its log does not
        expect(sizes(s)).toEqual({ snaps: 1, known: 1, logs: 0 });
        // the next write reads the disk first, as for a forgotten one (what the failed append wrote was cut away again)
        expect(await outcome(s.append('b', entry(3)))).toBe('log gap for b: have 1, got 3');
        expect(await outcome(s.append('b', entry(2)))).toBe('resolved');
        expect(sizes(s)).toEqual({ snaps: 1, known: 1, logs: 1 });
        expect((await s.load('b'))?.entries.map((e) => e.rev)).toEqual([2]);
    });
});

describe('tidy, R19SA-1 (06 REQ-S182, REQ-S39): every document listed with a file is looked at, and a refused or given-up record leaves the index when forgotten', () => {
    it('b and c have one snapshot file, c listed first and its snapshot then replaced behind the storage: a, whose log is b’s snapshot, is refused as b’s', async () => {
        const root = rootOf();
        const s0 = new FileStorage(root, { fsync: false });
        for (const u of ['a', 'b', 'c']) await s0.create(u, snap(0));
        const bs = join(root, 'b', 'snapshot.json');
        const cs = join(root, 'c', 'snapshot.json');
        unlinkSync(cs);
        linkSync(bs, cs);
        const s = new FileStorage(root, { fsync: false });
        await s.load('c');
        await s.load('b');
        // c's snapshot is another file now (a copy put at its name): the file is b's snapshot only
        copyFileSync(cs, `${cs}.copy`);
        renameSync(`${cs}.copy`, cs);
        const before = readFileSync(bs, 'utf8');
        unlinkSync(join(root, 'a', 'log.jsonl'));
        linkSync(bs, join(root, 'a', 'log.jsonl'));
        expect(await outcome(s.load('a'))).toMatch(SNAPSHOT_OF('b'));
        expect(readFileSync(bs, 'utf8')).toBe(before);
    });

    for (const how of ['refused', 'given up'] as const) {
        it(`a ${how} record forgotten (maxRemembered 1) takes its snapshot out of the index (the bound)`, async () => {
            const root = rootOf();
            const s = new FileStorage(root, { fsync: true, maxRemembered: 1 });
            await s.create('b', snap(0));
            if (how === 'refused') {
                const t = new Date(Date.now() - 3_600_000);
                utimesSync(join(root, 'b', 'log.jsonl'), t, t);
            } else H.hook = once('at', 'fsync', join(root, 'b', 'log.jsonl'), 'EIO');
            expect(await outcome(s.append('b', entry(1)))).not.toBe('resolved');
            H.hook = null;
            expect(sizes(s)).toEqual({ snaps: 1, known: 1, logs: 0 });
            await s.create('c', snap(0));
            expect(sizes(s)).toEqual({ snaps: 1, known: 1, logs: 1 });
        });
    }
});

describe("tidy, reviewer B's a4, a4b (R19SB-5): the index keeps a file listed for each document whose snapshot it is", () => {
    it('a4: x and y have one snapshot file, y forgotten (maxRemembered 2): z, whose log is that file, is refused as x’s', async () => {
        const root = rootOf();
        const s0 = new FileStorage(root, { fsync: false });
        for (const u of ['x', 'y', 'z', 'w']) await s0.create(u, snap(0));
        await s0.append('x', entry(1));
        await s0.saveSnapshot('x', snap(1));
        const xs = join(root, 'x', 'snapshot.json');
        const before = readFileSync(xs, 'utf8');
        unlinkSync(join(root, 'y', 'snapshot.json'));
        linkSync(xs, join(root, 'y', 'snapshot.json'));
        unlinkSync(join(root, 'z', 'log.jsonl'));
        linkSync(xs, join(root, 'z', 'log.jsonl'));
        const s = new FileStorage(root, { fsync: false, maxRemembered: 2 });
        await s.load('x');
        await s.load('y');
        await s.append('x', entry(2));
        await s.load('w'); // y, the oldest, is forgotten
        expect(await outcome(s.load('z'))).toMatch(SNAPSHOT_OF('x'));
        expect(readFileSync(xs, 'utf8')).toBe(before);
    });

    it('a4b: x refused (its log replaced behind the storage, REQ-S52): z, whose log is x’s snapshot, is refused, and x loads again', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: false });
        for (const u of ['x', 'z']) await s.create(u, snap(0));
        await s.append('x', entry(1));
        await s.saveSnapshot('x', snap(1));
        await s.load('x');
        const xl = join(root, 'x', 'log.jsonl');
        copyFileSync(xl, `${xl}.copy`);
        unlinkSync(xl);
        renameSync(`${xl}.copy`, xl);
        expect(await outcome(s.append('x', entry(2)))).toMatch(/^\(reload\) /);
        const xs = join(root, 'x', 'snapshot.json');
        const before = readFileSync(xs, 'utf8');
        unlinkSync(join(root, 'z', 'log.jsonl'));
        linkSync(xs, join(root, 'z', 'log.jsonl'));
        expect(await outcome(s.load('z'))).toMatch(SNAPSHOT_OF('x'));
        expect(readFileSync(xs, 'utf8')).toBe(before);
        expect(await outcome(s.load('x'))).toBe('resolved');
    });
});

describe("tidy, R19SA-2, R19SB-4: reviewer A's p5 and reviewer B's kb8, kb9 (the index's bound, close(), a snapshot gone, a forgotten sharer)", () => {
    it('p5 (a), kb9: one listing per remembered document after many snapshots; none after close()', async () => {
        const s = new FileStorage(rootOf(), { fsync: false });
        await s.create('a', snap(0));
        await s.create('b', snap(0));
        for (let r = 1; r <= 40; r++) {
            await s.append('b', entry(r));
            await s.saveSnapshot('b', snap(r));
        }
        await s.load('a');
        expect(sizes(s)).toEqual({ snaps: 2, known: 2, logs: 2 });
        s.close();
        expect(sizes(s)).toEqual({ snaps: 0, known: 0, logs: 0 });
    });

    it('p5 (b): after close(), the snapshot of a document known before is one of a document not known (LIM-114 (6))', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        await s.create('b', snap(0));
        await s.append('b', entry(1));
        await s.saveSnapshot('b', snap(1));
        s.close();
        unlinkSync(join(root, 'a', 'log.jsonl'));
        linkSync(join(root, 'b', 'snapshot.json'), join(root, 'a', 'log.jsonl'));
        expect(await outcome(s.load('a'))).toBe('resolved');
    });

    it('p5 (c): a remembered document whose snapshot.json is gone: the look by name finds nothing, and the load goes on', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: false });
        await s.create('a', snap(0));
        await s.create('b', snap(0));
        await s.append('b', entry(1));
        await s.saveSnapshot('b', snap(1));
        unlinkSync(join(root, 'a', 'log.jsonl'));
        renameSync(join(root, 'b', 'snapshot.json'), join(root, 'a', 'log.jsonl'));
        expect(await outcome(s.load('a'))).toBe('resolved');
    });

    it('p5 (d): b and c have one snapshot file, b forgotten (maxRemembered 3): a, whose log is that file, is refused as c’s', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: false, maxRemembered: 3 });
        for (const u of ['a', 'b', 'c']) await s.create(u, snap(0));
        unlinkSync(join(root, 'c', 'snapshot.json'));
        linkSync(join(root, 'b', 'snapshot.json'), join(root, 'c', 'snapshot.json'));
        await s.load('b');
        await s.load('c');
        await s.create('d', snap(0));
        await s.create('e', snap(0));
        unlinkSync(join(root, 'a', 'log.jsonl'));
        linkSync(join(root, 'c', 'snapshot.json'), join(root, 'a', 'log.jsonl'));
        expect(await outcome(s.load('a'))).toMatch(SNAPSHOT_OF('c'));
    });

    it('kb8: x and y have one snapshot file, x forgotten (maxRemembered 1): z, whose log is that file, is refused as y’s', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: false, maxRemembered: 1 });
        for (const u of ['x', 'y', 'z']) await s.create(u, snap(0));
        await s.append('x', entry(1));
        await s.saveSnapshot('x', snap(1));
        const xs = join(root, 'x', 'snapshot.json');
        const before = readFileSync(xs, 'utf8');
        unlinkSync(join(root, 'y', 'snapshot.json'));
        linkSync(xs, join(root, 'y', 'snapshot.json'));
        unlinkSync(join(root, 'z', 'log.jsonl'));
        linkSync(xs, join(root, 'z', 'log.jsonl'));
        const s2 = new FileStorage(root, { fsync: false, maxRemembered: 1 });
        await s2.load('x');
        await s2.load('y');
        expect(await outcome(s2.load('z'))).toMatch(SNAPSHOT_OF('y'));
        expect(readFileSync(xs, 'utf8')).toBe(before);
    });
});

describe('tidy, 06 REQ-S55, 05 REQ-P50: the numeric options name a value that is no number by shownValue (as R20P-A2)', () => {
    const revoked = () => {
        const r = Proxy.revocable({}, {});
        r.revoke();
        return r.proxy;
    };
    const odd: [string, () => unknown][] = [
        ['a revoked proxy', () => revoked()],
        ['an object without a prototype', () => Object.create(null)],
        [
            'an object whose toString throws',
            () => ({
                toString() {
                    throw new Error('toString was called');
                },
            }),
        ],
        [
            'an object whose Symbol.toPrimitive throws',
            () => ({
                [Symbol.toPrimitive]() {
                    throw new Error('toPrimitive was called');
                },
            }),
        ],
        ['a symbol', () => Symbol('s')],
        ['a plain object (control)', () => ({})],
        ['a string', () => '12'],
    ];
    for (const option of ['keepTail', 'keepTailBytes', 'compactAboveBytes', 'chunkBytes', 'maxRemembered'] as const) {
        it(`${option}: each is refused with RangeError "FileStorage: ${option} must be …", nothing of it called`, () => {
            const got = odd.map(([what, value]) => {
                try {
                    new FileStorage(join(top, 'never'), { [option]: value() } as never);
                    return `${what}: accepted`;
                } catch (e) {
                    const m = String((e as Error)?.message ?? e);
                    return `${what}: ${(e as Error)?.constructor?.name}${m.startsWith(`FileStorage: ${option} must be`) ? '' : ` ${m}`}`;
                }
            });
            expect(got).toEqual(odd.map(([what]) => `${what}: RangeError`));
        });
    }
    it('the message names the value as shownValue does: a string quoted, a symbol by its kind', () => {
        const message = (v: unknown) => {
            try {
                new FileStorage(join(top, 'never'), { chunkBytes: v } as never);
                return 'accepted';
            } catch (e) {
                return String((e as Error).message);
            }
        };
        expect(message('12')).toBe('FileStorage: chunkBytes must be a whole number from 1 to 2^30, got "12"');
        expect(message(Symbol('s'))).toBe('FileStorage: chunkBytes must be a whole number from 1 to 2^30, got symbol');
        expect(message(0)).toBe('FileStorage: chunkBytes must be a whole number from 1 to 2^30, got 0');
    });
});

describe('tidy, RW-B5 (06 REQ-S182, REQ-S39, REQ-S52): the record that names a maybe is given up with it, cleared of it, refused with it (reviewer B\'s storage.maybe T1-T3)', () => {
    /** b has a log at 1; its snapshot rename at 1 reports an error after it was made, and the look at the name fails: `snapMaybe` is set (two files listed) */
    async function toMaybe(s: FileStorage, root: string, others = 0) {
        await s.create('b', snap(0));
        await s.append('b', entry(1));
        const target = join(root, 'b', 'snapshot.json');
        H.hook = once('at', 'stat', target, 'EIO', { when: 'after', call: 'rename', path: target, code: 'EIO' });
        expect(await outcome(s.saveSnapshot('b', snap(1)))).toMatch(/^EIO: injected after rename/);
        H.hook = null;
        expect(sizes(s)).toEqual({ snaps: 2 + others, known: 1 + others, logs: 1 + others });
        return target;
    }

    it('T1 (SB05): given up with the maybe (a failed fsync, REQ-S25 step 5), then forgotten (maxRemembered 1): nothing of b stays listed', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: true, maxRemembered: 1 });
        await toMaybe(s, root);
        H.hook = once('at', 'fsync', join(root, 'b', 'log.jsonl'), 'EIO');
        expect(await outcome(s.append('b', entry(2)))).toMatch(/EIO: injected at fsync/);
        H.hook = null;
        // given up: the log is unlisted, the two snapshot files stay (the record names both)
        expect(sizes(s)).toEqual({ snaps: 2, known: 1, logs: 0 });
        // c is created: b, the one used longest ago, is forgotten, and only c's files are listed
        await s.create('c', snap(0));
        expect(sizes(s)).toEqual({ snaps: 1, known: 1, logs: 1 });
    });

    it('T2 (SB09): the next snapshot clears the maybe: a refused record after it (REQ-S52) lists one file', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: true });
        await toMaybe(s, root);
        await s.append('b', entry(2));
        expect(await outcome(s.saveSnapshot('b', snap(2)))).toBe('resolved');
        expect(sizes(s)).toEqual({ snaps: 1, known: 1, logs: 1 });
        // somebody touches b's log (its time): b's next write is refused, and b is remembered as refused
        const t = new Date(Date.now() - 3_600_000);
        utimesSync(join(root, 'b', 'log.jsonl'), t, t);
        expect(await outcome(s.append('b', entry(3)))).not.toBe('resolved');
        const z = sizes(s);
        expect({ snaps: z.snaps, known: z.known }).toEqual({ snaps: 1, known: 1 });
    });

    it('T3 (SB06): refused with the maybe: the file the rename made is still b\'s snapshot, and a log that is that file is refused, the file left as it is', async () => {
        const root = rootOf();
        const s = new FileStorage(root, { fsync: true });
        const p = (u: string, f: string) => join(root, u, f);
        await s.create('a', snap(0));
        const target = await toMaybe(s, root, 1);
        // somebody touches b's log: its next write is refused (REQ-S52)
        const t = new Date(Date.now() - 3_600_000);
        utimesSync(p('b', 'log.jsonl'), t, t);
        expect(await outcome(s.append('b', entry(2)))).not.toBe('resolved');
        // the operator makes a's log one more name of the file at b's snapshot name (the one the rename made)
        const before = readFileSync(target, 'utf8');
        unlinkSync(p('a', 'log.jsonl'));
        linkSync(target, p('a', 'log.jsonl'));
        expect(await outcome(s.load('a'))).toMatch(SNAPSHOT_OF('b'));
        expect(readFileSync(target, 'utf8')).toBe(before);
    });
});
