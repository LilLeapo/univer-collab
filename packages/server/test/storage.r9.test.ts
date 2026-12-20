/**
 * Round 9 of the storage review (spec 06 REQ-S19, REQ-S21, REQ-S26, REQ-S27, REQ-S37, REQ-S51, REQ-S54, REQ-S66,
 * REQ-S90, REQ-S97; LIM-27; findings R9SA-1, R9SA-2, R9SA-3, R9SA-5, R9SB-5; doubts QA3, QA4, QA5). A root replaced by
 * another directory and put back again, at any two calls of a load, a create, an append or a snapshot: nothing a
 * storage does to a file may rest on what it read from another file (REQ-S97). The replacement is made at a chosen
 * call to node:fs (`mv data data.old; mv other data`, and back), as in storage.r8.test.ts.
 * Keys with a backslash (R9SA-4, MemoryStorage) are in `storage.r9.keys.test.ts`, a file of its own.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { book, setCell, v } from '../../ot/test/helpers';

const H = vi.hoisted(() => ({
    /** called before every call to node:fs the storage makes, with the call and its path (of a descriptor: the path it was opened by) */
    before: null as null | ((call: string, path: string) => void),
    /** called after such a call returned or threw */
    after: null as null | ((call: string, path: string) => void),
    paths: new Map<number, string>(),
    /** a look at this path answers this inode number (a bigint when bigints are asked for, else the nearest number) */
    ino: null as null | { path: string; value: bigint },
    /** the next fsync of this directory fails (EIO) and does nothing */
    failDirSync: null as null | string,
}));

vi.mock('node:fs', async (original) => {
    const fs = await original<typeof import('node:fs')>();
    const pathOf = (p: unknown) => (typeof p === 'number' ? (H.paths.get(p) ?? `fd:${p}`) : String(p));
    const hooked = <F>(call: string, f: F): F =>
        ((...a: unknown[]) => {
            const p = pathOf(a[0]);
            H.before?.(call, p);
            try {
                const r = (f as (...x: unknown[]) => unknown)(...a);
                if (call === 'open') H.paths.set(r as number, String(a[0]));
                return r;
            } finally {
                H.after?.(call, p);
            }
        }) as F;
    return {
        ...fs,
        openSync: hooked('open', fs.openSync),
        closeSync: hooked('close', fs.closeSync),
        statSync: hooked('stat', (p: string, ...rest: unknown[]) => {
            const got = (fs.statSync as (...a: unknown[]) => unknown)(p, ...rest) as { ino: number | bigint } | undefined;
            if (got && H.ino && String(p) === H.ino.path) {
                const big = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
                return Object.assign(Object.create(Object.getPrototypeOf(got) as object) as object, got, { ino: big ? H.ino.value : Number(H.ino.value) });
            }
            return got;
        }),
        fstatSync: hooked('fstat', fs.fstatSync),
        fsyncSync: hooked('fsync', (fd: number) => {
            if (H.failDirSync !== null && H.paths.get(fd) === H.failDirSync) {
                H.failDirSync = null;
                throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
            }
            return fs.fsyncSync(fd);
        }),
        ftruncateSync: hooked('ftruncate', fs.ftruncateSync),
        mkdirSync: hooked('mkdir', fs.mkdirSync),
        readFileSync: hooked('readFile', fs.readFileSync),
        readSync: hooked('read', fs.readSync),
        renameSync: hooked('rename', fs.renameSync),
        rmdirSync: hooked('rmdir', fs.rmdirSync),
        rmSync: hooked('rm', fs.rmSync),
        unlinkSync: hooked('unlink', fs.unlinkSync),
        writeSync: hooked('write', fs.writeSync),
        linkSync: hooked('link', fs.linkSync),
    };
});

const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
const { FileStorage, Hub } = await import('../src/index');
type S = InstanceType<typeof FileStorage>;
type Options = NonNullable<ConstructorParameters<typeof FileStorage>[1]>;

const dirs: string[] = [];
afterEach(() => {
    H.before = null;
    H.after = null;
    H.ino = null;
    H.failDirSync = null;
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
/** a new directory, by its real path; the roots of the tests are in it, never the system's temporary directory itself */
function tempDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'univer-collab-r9-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number, tag = 'r1'): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev, tag }, seqs: {} });
const entry = (rev: number, tag = 'r1'): Entry => ({ rev, client: 'c', seq: rev, user: `u-${tag}`, ops: [], h: `h${rev}` }) as Entry;
const REPLACED = /^the storage root .* is another directory than the one this storage was made on/;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error) => e.message);
const marked = (e: unknown) => Object.getOwnPropertyDescriptor(e, 'reload')?.value === true;
const breathe = () => new Promise((r) => setImmediate(r));

/** the revisions of the complete lines of a log, read as text (a line begins `{"rev":N`); null when there is no log */
function revsOf(file: string): number[] | null {
    if (!fs.existsSync(file)) return null;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    return lines.slice(0, -1).filter(Boolean).map((l) => Number(/^\{"rev":(\d+)/.exec(l)?.[1] ?? Number.NaN));
}
const snapshotIn = (file: string): { rev: number; tag: string } | null => (fs.existsSync(file) ? (({ rev, data }) => ({ rev, tag: (data as { tag: string }).tag }))(JSON.parse(fs.readFileSync(file, 'utf8')) as StoredSnapshot) : null);
/** what a directory tree holds: every name, and a hash of every file's bytes */
function manifest(dir: string): string {
    if (!fs.existsSync(dir)) return 'absent';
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
/** every name under `dir`, with a hash of each file's bytes and its inode number (`hash@ino`), directories as `name/` */
function files(dir: string): Map<string, string> {
    const m = new Map<string, string>();
    if (!fs.existsSync(dir)) return m;
    const walk = (d: string, rel: string) => {
        for (const n of fs.readdirSync(d).sort()) {
            const p = join(d, n);
            const st = fs.statSync(p, { bigint: true });
            if (st.isDirectory()) {
                m.set(`${rel}${n}/`, 'dir');
                walk(p, `${rel}${n}/`);
            } else m.set(`${rel}${n}`, `${createHash('sha1').update(fs.readFileSync(p)).digest('hex').slice(0, 8)}@${st.ino}`);
        }
    };
    walk(dir, '');
    return m;
}
/** what changed from `a` to `b`: `+name`, `-name`, `~name` (with "(same file, new bytes)" when the inode is the same) */
function delta(a: Map<string, string>, b: Map<string, string>): string[] {
    const d: string[] = [];
    for (const [k, v] of b) {
        if (!a.has(k)) d.push(`+${k}`);
        else if (a.get(k) !== v) d.push(`~${k}${a.get(k)!.split('@')[1] === v.split('@')[1] ? ' (same file, new bytes)' : ''}`);
    }
    for (const k of a.keys()) if (!b.has(k)) d.push(`-${k}`);
    return d.sort();
}
/**
 * R10SA-1 (REQ-S116): what a refused call (or a load that found nothing) may have changed in R1 from the moment R1 left
 * the root's path: its own temporary files only (one it made in R1 and could not take away, what a crash left that a
 * load took away). Not a snapshot, a log or a directory; except, through the descriptor of R1's own log, opened and
 * compared in R1 before (REQ-S97), the cut of a torn last line (what the next load in R1 does too).
 */
const TEMPORARY = /^[-+~]doc\/(snapshot\.json|log\.jsonl)\.tmp( \(same file, new bytes\))?$/;
const tornCut = (before: string | null, after: string) => before !== null && after === before.slice(0, before.lastIndexOf('\n') + 1);

/** a copy of `from` made of hard links (`cp -al`): new directories, the same files */
function linkCopy(from: string, to: string): void {
    fs.mkdirSync(to);
    for (const d of fs.readdirSync(from)) {
        fs.mkdirSync(join(to, d));
        for (const f of fs.readdirSync(join(from, d))) fs.linkSync(join(from, d, f), join(to, d, f));
    }
}
/** the directory at `root`'s path becomes `other`; the root goes to `root.old` */
function swap(root: string, other: string): void {
    fs.renameSync(root, `${root}.old`);
    fs.renameSync(other, root);
}
/** and back: the other directory goes to `other` again */
function swapBack(root: string, other: string): void {
    fs.renameSync(root, other);
    fs.renameSync(`${root}.old`, root);
}

/** a document written by a storage of its own (no hook): created, appended to `head`, a snapshot at `snapAt` */
async function build(root: string, head: number, snapAt: number, tag = 'r1', opts: Options = {}): Promise<void> {
    const s = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY, ...opts });
    await s.create('doc', snap(0, tag));
    for (let r = 1; r <= head; r++) await s.append('doc', entry(r, tag));
    if (snapAt > 0) await s.saveSnapshot('doc', snap(snapAt, tag));
    s.close();
}
/** what a crash left of a write that never finished: temporary files next to the document's files */
function leftovers(root: string): void {
    fs.writeFileSync(join(root, 'doc', 'snapshot.json.tmp'), JSON.stringify(snap(9, 'stale')));
    fs.writeFileSync(join(root, 'doc', 'log.jsonl.tmp'), '');
}

describe('R9SA-1 / REQ-S97 / REQ-S90: a root replaced before one call and put back before a later one', () => {
    interface Scenario {
        name: string;
        /** make R1 (the root the storage is made on) and R2 (the directory put in its place) */
        prepare(r1: string, r2: string): Promise<void>;
        /** R2 is made of hard links to R1's files, for each run */
        links?: boolean;
        /** what R1 acknowledged before the call: its snapshot's revision and the last revision of its log */
        acked: { snap: number; head: number };
        opts?: Options;
        /** before the hook: a load, so that the document is remembered */
        remembered?: boolean;
        op(s: S): Promise<{ snap: number; head: number; what?: string } | 'appended' | null>;
    }
    /** what a load hands out, written `snapshot:tag | rev:tag …` */
    const described = (l: { snapshot: StoredSnapshot; entries: Entry[] }) => ({
        snap: l.snapshot.rev,
        head: l.snapshot.rev + l.entries.length,
        what: `${l.snapshot.rev}:${(l.snapshot.data as { tag: string }).tag} | ${l.entries.map((e) => `${e.rev}:${e.user.slice(2)}`).join(' ')}`,
    });
    const r1State = (snapAt: number, head: number) => `${snapAt}:r1 | ${Array.from({ length: head - snapAt }, (_, i) => `${snapAt + 1 + i}:r1`).join(' ')}`;
    const load = async (s: S) => {
        const l = await s.load('doc');
        return l && described(l);
    };

    const SCENARIOS: Scenario[] = [];
    // loads: R1 holds the document at revision 5, its snapshot at 3
    for (const [name, r2, links] of [
        ['an older backup (snapshot 0, log 1-2)', (r: string) => build(r, 2, 0, 'r2'), false],
        ['a backup with a snapshot and no log', async (r: string) => {
            await build(r, 0, 0, 'r2');
            fs.unlinkSync(join(r, 'doc', 'log.jsonl'));
        }, false],
        ['a copy of the same state', (r: string) => build(r, 5, 3, 'r2'), false],
        ['an empty directory', async (r: string) => void fs.mkdirSync(r), false],
        ['a copy made of hard links', async () => {}, true],
        ['an older backup with what a crash left in it (QA4)', async (r: string) => {
            await build(r, 2, 0, 'r2');
            leftovers(r);
        }, false],
    ] as const) {
        SCENARIOS.push({ name: `load / R2: ${name}`, prepare: async (r1, r2dir) => {
            await build(r1, 5, 3);
            await r2(r2dir);
        }, links, acked: { snap: 3, head: 5 }, op: load });
    }
    SCENARIOS.push({
        name: 'load of a log with a torn last line / R2: an older backup with a torn last line',
        prepare: async (r1, r2) => {
            await build(r1, 5, 3);
            fs.appendFileSync(join(r1, 'doc', 'log.jsonl'), '{"rev":6,"cl');
            await build(r2, 2, 0, 'r2');
            fs.appendFileSync(join(r2, 'doc', 'log.jsonl'), '{"rev":3,"cl');
        },
        acked: { snap: 3, head: 5 },
        op: load,
    });
    SCENARIOS.push({
        name: 'load of a document without a log / R2: an older backup',
        prepare: async (r1, r2) => {
            await build(r1, 3, 3);
            fs.unlinkSync(join(r1, 'doc', 'log.jsonl'));
            await build(r2, 2, 0, 'r2');
        },
        acked: { snap: 3, head: 3 },
        opts: { onNotice: () => {} },
        op: load,
    });
    for (const [name, r2] of [
        ['a copy at a later state', (r: string) => build(r, 5, 3, 'r2')],
        ['an empty directory', async (r: string) => void fs.mkdirSync(r)],
    ] as const) {
        SCENARIOS.push({
            name: `load of a log that ends before the snapshot / R2: ${name}`,
            prepare: async (r1, r2dir) => {
                await build(r1, 4, 4);
                const f = join(r1, 'doc', 'log.jsonl');
                fs.writeFileSync(f, `${fs.readFileSync(f, 'utf8').split('\n').slice(0, 2).join('\n')}\n`);
                await r2(r2dir);
            },
            acked: { snap: 4, head: 4 },
            opts: { onNotice: () => {} },
            op: load,
        });
    }
    // creates
    const create = async (s: S) => {
        await s.create('doc', snap(0));
        return { snap: 0, head: 0 };
    };
    for (const [name, r1, r2, acked] of [
        ['R1 without it, R2 holds it', async (r: string) => void fs.mkdirSync(r), (r: string) => build(r, 2, 0, 'r2'), { snap: -1, head: -1 }],
        ['R1 without it, R2 holds an empty directory of it', async (r: string) => void fs.mkdirSync(r), async (r: string) => {
            fs.mkdirSync(r);
            fs.mkdirSync(join(r, 'doc'));
        }, { snap: -1, head: -1 }],
        // R10SA-1: what a create that crashed left (an empty log, no snapshot, R5SB-7), and the same in R2
        ['R1 with what a create that crashed left (its directory, an empty log), R2 an empty directory of it', async (r: string) => {
            fs.mkdirSync(join(r, 'doc'), { recursive: true });
            fs.writeFileSync(join(r, 'doc', 'log.jsonl'), '');
        }, async (r: string) => {
            fs.mkdirSync(r);
            fs.mkdirSync(join(r, 'doc'));
        }, { snap: -1, head: -1 }],
        ['R1 holds it (snapshot 3, log 1-5), R2 without it', (r: string) => build(r, 5, 3), async (r: string) => void fs.mkdirSync(r), { snap: 3, head: 5 }],
        ['R1 holds it at its snapshot, with an empty log (snapshot 5), R2 without it', (r: string) => build(r, 5, 5, 'r1', { compactAboveBytes: 0, keepTail: 0 }), async (r: string) => void fs.mkdirSync(r), { snap: 5, head: 5 }],
    ] as const) {
        SCENARIOS.push({ name: `create / ${name}`, prepare: async (a, b) => {
            await r1(a);
            await r2(b);
        }, acked, op: create });
    }
    // writes of a document the storage remembers
    for (const [name, r2, links] of [
        ['a copy', (r: string) => build(r, 5, 3, 'r2'), false],
        ['a copy made of hard links', async () => {}, true],
        ['a copy with what a crash left in it (QA4)', async (r: string) => {
            await build(r, 5, 3, 'r2');
            leftovers(r);
        }, false],
    ] as const) {
        const prepare = async (r1: string, r2dir: string) => {
            await build(r1, 5, 3);
            await r2(r2dir);
        };
        SCENARIOS.push({ name: `append / R2: ${name}`, prepare, links, remembered: true, acked: { snap: 3, head: 5 }, op: async (s) => {
            await s.append('doc', entry(6));
            return 'appended';
        } });
        for (const compact of [false, true]) {
            SCENARIOS.push({
                name: `saveSnapshot${compact ? ' and a rewrite of the log' : ''} / R2: ${name}`,
                prepare,
                links,
                remembered: true,
                opts: compact ? { compactAboveBytes: 0, keepTail: 1 } : { compactAboveBytes: Number.POSITIVE_INFINITY },
                acked: { snap: 3, head: 5 },
                op: async (s) => {
                    await s.saveSnapshot('doc', snap(5));
                    return { snap: 5, head: 5 };
                },
            });
        }
    }

    interface Run {
        k1: number;
        k2: number | null;
        /** the k2-th call, as the run with R2 in place from k1 on made it */
        back?: string;
        outcome: string;
        /** what is wrong with R1 afterwards: an acknowledged revision gone from its live log, an older or foreign snapshot */
        damage: string[];
        /** a resolved load handed out something R1 does not hold */
        foreign: string;
        /**
         * what a refused call (or a load that found nothing) changed in R1 after it was back, other than its temporary files
         * (R10SA-1); R16SA-2: not what puts R1 as it was before the call (a set-aside undone)
         */
        changed: string[];
    }

    /**
     * Every call of the operation, and for every pair: R2 in place before the k1-th call, R1 back before the k2-th (or
     * never). k1 runs over the calls of the operation as it goes without a replacement; k2 over the calls the
     * operation makes with R2 in place from k1 on (it may take another way there: a log not found, a document found).
     */
    async function explore(sc: Scenario, fsync: boolean): Promise<{ calls: string[]; runs: Run[] }> {
        const tpl = join(tempDir(), 'tpl');
        fs.mkdirSync(tpl);
        await sc.prepare(join(tpl, 'data'), join(tpl, 'other'));
        let n = 0;
        const run = async (k1: number | null, k2: number | null, record?: string[]): Promise<Run> => {
            const top = join(dirname(tpl), `run-${n++}`);
            fs.cpSync(tpl, top, { recursive: true });
            const root = join(top, 'data');
            const other = join(top, 'other');
            if (sc.links) linkCopy(root, other);
            const s = new FileStorage(root, { fsync, ...sc.opts });
            if (sc.remembered) await s.load('doc');
            // R16SA-2 (REQ-S37, REQ-S174): R1 before the call; a load that undoes what it did in R1, with R1 back, puts it as it was
            const atStart = files(root);
            let k = 0;
            let at = 'r1' as 'r1' | 'r2' | 'back';
            let atSwap: Map<string, string> | null = null;
            let logAtSwap: string | null = null;
            H.before = (call, p) => {
                k++;
                record?.push(`${call} ${p.startsWith(root) ? p.slice(root.length) || '/' : p}`);
                if (k === k1 && at === 'r1') {
                    // R1 does not change while it is away: what changes in it afterwards rests on what was read in R2, or on nothing
                    atSwap = files(root);
                    logAtSwap = fs.existsSync(join(root, 'doc', 'log.jsonl')) ? fs.readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8') : null;
                    swap(root, other);
                    at = 'r2';
                } else if (k === k2 && at === 'r2') {
                    swapBack(root, other);
                    at = 'back';
                }
            };
            let result = 'resolved';
            let got: Awaited<ReturnType<Scenario['op']>> = null;
            try {
                got = await sc.op(s);
                if (got === null) result = 'null';
            } catch (e) {
                result = (e as Error).message.slice(0, 120);
            }
            H.before = null;
            if (at === 'r2') swapBack(root, other);
            const logNow = () => fs.readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8');
            const nowFiles = files(root);
            const fromStart = new Set(delta(atStart, nowFiles).map((c) => c.slice(1).split(' ')[0]));
            const changed = result !== 'resolved' && atSwap ? delta(atSwap, nowFiles).filter((c) => !TEMPORARY.test(c) && !(c === '~doc/log.jsonl (same file, new bytes)' && tornCut(logAtSwap, logNow())) && fromStart.has(c.slice(1).split(' ')[0])) : [];
            const damage: string[] = [];
            let ack = { ...sc.acked };
            if (result === 'resolved' && got !== null) {
                if (got === 'appended') ack.head++;
                else ack = { snap: Math.max(ack.snap, got.snap), head: Math.max(ack.head, got.head) };
            }
            const check = (when: string) => {
                if (ack.head < 0) return;
                const stored = snapshotIn(join(root, 'doc', 'snapshot.json'));
                const log = revsOf(join(root, 'doc', 'log.jsonl')) ?? [];
                if (!stored) damage.push(`${when}: R1 has no snapshot`);
                else {
                    if (stored.rev < ack.snap) damage.push(`${when}: R1's snapshot went back to ${stored.rev} from ${ack.snap}`);
                    if (stored.tag !== 'r1') damage.push(`${when}: R1's snapshot is ${stored.tag}'s`);
                    for (let r = stored.rev + 1; r <= ack.head; r++) if (!log.includes(r)) damage.push(`${when}: revision ${r}, acknowledged, is not in R1's live log`);
                }
                for (let i = 1; i < log.length; i++) if (log[i] !== log[i - 1]! + 1) damage.push(`${when}: R1's log ${log.join(',')} has a gap or a repetition`);
            };
            check('after the call');
            let foreign = '';
            if (result === 'resolved' && got !== null && got !== 'appended' && got.what !== undefined && got.what !== r1State(ack.snap, ack.head)) foreign = got.what;
            // the next append of the same storage, R1 in place, at the revision it believes comes next
            if (result === 'resolved' && got !== null) {
                const next = got === 'appended' ? ack.head + 1 : got.head + 1;
                if (await s.append('doc', entry(next)).then(() => true, () => false)) ack.head = Math.max(ack.head, next);
                check('after the next append');
            }
            s.close();
            fs.rmSync(top, { recursive: true, force: true });
            return { k1: k1 ?? 0, k2, outcome: result, damage, foreign, changed };
        };
        const calls: string[] = [];
        const plain = await run(null, null, calls);
        expect(plain.outcome).toBe(sc.name.startsWith('create / R1 holds') ? `document doc exists` : 'resolved');
        expect(plain.damage).toEqual([]);
        const runs: Run[] = [];
        for (let k1 = 1; k1 <= calls.length; k1++) {
            const away: string[] = [];
            runs.push(await run(k1, null, away));
            for (let k2 = k1 + 1; k2 <= away.length; k2++) {
                runs.push({ ...(await run(k1, k2)), back: away[k2 - 1] });
                if (runs.length % 40 === 0) await breathe();
            }
        }
        return { calls, runs };
    }

    for (const fsync of [false, true]) {
        for (const sc of SCENARIOS) {
            it(`R9SA-1 / R10SA-1 / REQ-S97 / REQ-S116 / REQ-S19 / REQ-S21${fsync ? ' (fsync on)' : ''}: ${sc.name}: no acknowledged revision leaves R1's live log, a load hands out only what R1 holds, and a refused call changes nothing in R1 but its temporary files`, async () => {
                const { calls, runs } = await explore(sc, fsync);
                const at = (r: Run) => `${r.k1} ${calls[r.k1 - 1]} -> ${r.k2 === null ? 'never' : `${r.k2} ${r.back}`}`;
                expect(runs.filter((r) => r.damage.length).map((r) => `${at(r)}: ${r.outcome.slice(0, 40)}: ${r.damage[0]}`)).toEqual([]);
                expect(runs.filter((r) => r.foreign).map((r) => `${at(r)}: handed out ${r.foreign}`)).toEqual([]);
                // R10SA-1 (REQ-S116): a refused call, a create included, changed nothing in R1 but its own temporary files
                expect(runs.filter((r) => r.changed.length).map((r) => `${at(r)}: ${r.outcome.slice(0, 40)}: R1 ${r.changed.join(' ')}`)).toEqual([]);
                // LIM-27: "there is no such document" is read in R2 only in the instant between the look for snapshot.json and the look at the root after it
                expect(runs.filter((r) => r.outcome === 'null' && !(calls[r.k1 - 1] === 'stat /doc/snapshot.json' && r.k2 === r.k1 + 1)).map(at)).toEqual([]);
            });
        }
    }
});

describe('R9SA-1 / REQ-S97: through a Hub (the reviewer\'s p2)', () => {
    type Msg = { type: string; code?: string; rev?: number; seq?: number; h?: string };
    function connect(hub: InstanceType<typeof Hub>) {
        const got: Msg[] = [];
        const peer = hub.accept({ send: (raw) => void got.push(JSON.parse(raw) as Msg), close: () => {} });
        return { got, peer };
    }
    const hello = (key: string, conn = 0, have?: { rev: number; h: string }) => JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key, conn, ...(have ? { have } : {}) });
    const submit = (seq: number, base: number, col: number) => JSON.stringify({ type: 'submit', seq, base, ops: [setCell(0, col, { c: v(seq * 10 + col) })] });
    /** the committed changesets as a new process finds them */
    async function committed(root: string): Promise<string> {
        const l = await new FileStorage(root, { fsync: false }).load('doc');
        if (!l) return 'no document';
        return [`snapshot ${l.snapshot.rev} (${Object.entries(l.snapshot.seqs).map(([c, [seq, rev]]) => `${rev}<=${c}/${seq}`).join(' ')})`, ...l.entries.map((e) => `${e.rev}:${e.client}/${e.seq}`)].join(' ');
    }

    for (const variant of ['set aside', 'written over'] as const) {
        it(`R9SA-1 / REQ-S97 / REQ-S19: a writer acknowledged at 1-5 reconnects while a backup taken at 2 is put at the root's path and taken away again during the load (the original's log ${variant === 'set aside' ? 'would be set aside on the strength of the backup\'s log' : 'would be written over because the backup has none'}): it is not welcomed below 5, and the next changeset is revision 6`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            const opts = { room: { clientId: (k: string) => k, limits: { SNAPSHOT_EVERY: 3 } } };
            const hub1 = new Hub({ anonymousWriters: true, storage: new FileStorage(root, { fsync: false }), create: () => book(1, 4, 4), ...opts });
            const a = connect(hub1);
            await a.peer.message(hello('a'));
            for (const seq of [1, 2]) await a.peer.message(submit(seq, seq - 1, 0));
            await hub1.idle();
            fs.cpSync(root, join(top, 'backup'), { recursive: true });
            if (variant === 'written over') fs.unlinkSync(join(top, 'backup', 'doc', 'log.jsonl'));
            for (const seq of [3, 4, 5]) await a.peer.message(submit(seq, seq - 1, 0));
            await hub1.idle();
            const acks = a.got.filter((m) => m.type === 'ack');
            expect(acks.map((m) => m.rev)).toEqual([1, 2, 3, 4, 5]);
            // the process dies (no flush); a new one starts on the same root
            const notices: string[] = [];
            const hub2 = new Hub({ anonymousWriters: true, storage: new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) }), create: () => book(1, 4, 4), onError: () => {}, ...opts });
            const log = join(root, 'doc', 'log.jsonl');
            let state = 'armed';
            H.before = (call, p) => {
                if (variant === 'set aside') {
                    // in place from right after the look that follows the look for the log until its scan has begun
                    if (state === 'armed' && call === 'open' && p === log) {
                        state = 'swapped';
                        swap(root, join(top, 'backup'));
                    } else if (state === 'swapped' && call === 'read' && p === log) {
                        state = 'back';
                        swapBack(root, join(top, 'backup'));
                    }
                } else if (state === 'armed' && call === 'readFile' && p === join(root, 'doc', 'snapshot.json')) {
                    // in place from the read of the snapshot until right after the look for the log
                    state = 'swapped';
                    swap(root, join(top, 'backup'));
                } else if (state === 'swapped' && call === 'stat' && p === log) state = 'looked';
                else if (state === 'looked') {
                    state = 'back';
                    swapBack(root, join(top, 'backup'));
                }
            };
            const a2 = connect(hub2);
            await a2.peer.message(hello('a', 1, { rev: 5, h: acks[4]!.h! }));
            await hub2.idle();
            H.before = null;
            expect(state).toBe('back');
            const welcome = a2.got.find((m) => m.type === 'welcome');
            // a load that fails is answered INTERNAL (the client tries again); a welcome that is given is at 5
            if (welcome) expect([welcome.rev, welcome.seq]).toEqual([5, 5]);
            const b = connect(hub2);
            await b.peer.message(hello('b'));
            const bw = b.got.find((m) => m.type === 'welcome');
            expect(bw?.rev).toBe(5);
            await b.peer.message(submit(1, 5, 1));
            await hub2.idle();
            expect(b.got.find((m) => m.type === 'ack')?.rev).toBe(6);
            const after = await committed(root);
            expect(after).toMatch(/4:a\/4 5:a\/5|<=a\/5/);
            expect(after).toMatch(/6:b\/1|6<=b\/1/);
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
            await hub2.close();
        });
    }
});

describe('R9SA-1 / REQ-S97 / REQ-S37 / REQ-S61: a log opened in the directory put there, and read after the root was put back', () => {
    for (const what of ['ends before the snapshot', 'ends in a torn line'] as const) {
        it(`R9SA-1 / REQ-S97: the log opened ${what}: the operator is told nothing, nothing is ${what === 'ends before the snapshot' ? 'set aside' : 'cut'}, the load fails and the next one reads the root's log`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 5, 3);
            const other = join(top, 'other');
            if (what === 'ends before the snapshot') await build(other, 2, 0, 'r2');
            else {
                await build(other, 5, 3, 'r2');
                fs.appendFileSync(join(other, 'doc', 'log.jsonl'), '{"rev":6,"cli');
            }
            const before = [manifest(root), manifest(other)];
            const notices: string[] = [];
            const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
            const log = join(root, 'doc', 'log.jsonl');
            H.before = (call, p) => {
                if (call === 'open' && p === log) {
                    H.before = null;
                    swap(root, other);
                }
            };
            H.after = (call, p) => {
                if (call === 'open' && p === log) {
                    H.after = null;
                    swapBack(root, other);
                }
            };
            expect(await outcome(s.load('doc'))).toMatch(/^the log of doc that was read is not the file at .* any more/);
            expect(notices).toEqual([]);
            expect([manifest(root), manifest(other)]).toEqual(before);
            expect((await s.load('doc'))?.entries.map((e) => `${e.rev}:${e.user}`)).toEqual(['4:u-r1', '5:u-r1']);
        });
    }
});

describe('R9SA-1 / REQ-S97: a file of the document put in place of the one read, in the root itself (by hand), while a load or a rewrite acts on what it read', () => {
    /** R1 holds a backup put back whose snapshot (at 3) is newer than its log (1-2): a load sets the log aside (REQ-S37) */
    async function snapshotAhead(root: string): Promise<void> {
        await build(root, 2, 0);
        fs.writeFileSync(join(root, 'doc', 'snapshot.json'), JSON.stringify(snap(3)));
    }

    it('R9SA-1 / REQ-S97 / REQ-S37: another log put at the log\'s path right before the log read is set aside (R16SA-2: as it is closed for it, before anything is told): it is not set aside, nobody is told, the load fails, the next one reads it', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await snapshotAhead(root);
        await build(join(top, 'other'), 5, 3, 'r2');
        const notices: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        H.before = (call, p) => {
            if (call === 'close' && p === join(root, 'doc', 'log.jsonl')) {
                H.before = null;
                fs.renameSync(join(top, 'other', 'doc', 'log.jsonl'), join(root, 'doc', 'log.jsonl'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(/^the log of doc that was read is not the file at .* any more/);
        expect(notices).toEqual([]);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect((await s.load('doc'))?.entries.map((e) => `${e.rev}:${e.user}`)).toEqual(['4:u-r2', '5:u-r2']);
    });

    it('R9SA-1 / REQ-S97 / REQ-S35: an older snapshot put back by hand while the log is copied for a rewrite: the shortened log does not replace the log, the snapshot is refused with the mark, nothing is lost', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 5, 3);
        const older = fs.readFileSync(join(root, 'doc', 'snapshot.json'));
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.load('doc');
        H.before = (call, p) => {
            if (call === 'open' && p === join(root, 'doc', 'log.jsonl.tmp')) {
                H.before = null;
                fs.writeFileSync(join(root, 'doc', 'put-back'), older);
                fs.renameSync(join(root, 'doc', 'put-back'), join(root, 'doc', 'snapshot.json'));
            }
        };
        const e = await s.saveSnapshot('doc', snap(5)).catch((x: unknown) => x);
        expect((e as Error).message).toMatch(/^the snapshot of doc that was written is not the file at .* any more/);
        expect(marked(e)).toBe(true);
        expect(revsOf(join(root, 'doc', 'log.jsonl'))).toEqual([1, 2, 3, 4, 5]);
        // the copy at the temporary name is the one written: it is taken away (REQ-S26)
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        expect((await s.load('doc'))?.entries.map((x) => x.rev)).toEqual([4, 5]);
    });
});

describe('R9SA-3 / REQ-S90: a create in a root replaced after the document directory was made', () => {
    for (const [what, fill] of [
        ['an empty directory of the same name', (_d: string) => {}],
        ['a whole document of the same name (a restored backup)', (d: string) => {
            fs.writeFileSync(join(d, 'snapshot.json'), JSON.stringify(snap(0, 'r2')));
            fs.writeFileSync(join(d, 'log.jsonl'), '');
        }],
    ] as const) {
        it(`R9SA-3 / R9SB-5 (S1, S2) / REQ-S66: the directory put there holds ${what}: the create fails and leaves it as it was (nothing tells which of the two directories the mkdir reached)`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            const s = new FileStorage(root, { fsync: false });
            fs.mkdirSync(join(top, 'other'));
            fs.mkdirSync(join(top, 'other', 'doc'));
            fill(join(top, 'other', 'doc'));
            const before = manifest(join(top, 'other'));
            // the root is replaced right after the document directory is made in it
            H.after = (call, p) => {
                if (call === 'mkdir' && p === join(root, 'doc')) {
                    H.after = null;
                    swap(root, join(top, 'other'));
                }
            };
            expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
            expect(manifest(root)).toBe(before);
            // the empty directory made in the original root stays; a later create uses it (R5SB-7)
            expect(fs.readdirSync(`${root}.old`)).toEqual(['doc']);
            swapBack(root, join(top, 'other'));
            await s.create('doc', snap(0));
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        });
    }

    it('R9SA-3 / R9SB-5 (S2) / REQ-S66: a directory of the document that the directory put there held before the create looked is left too', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        fs.mkdirSync(join(top, 'other'));
        fs.mkdirSync(join(top, 'other', 'doc'));
        H.before = (call, p) => {
            if (call === 'stat' && p === join(root, 'doc')) {
                H.before = null;
                swap(root, join(top, 'other'));
            }
        };
        expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
        expect(fs.readdirSync(root)).toEqual(['doc']);
        expect(fs.readdirSync(join(root, 'doc'))).toEqual([]);
    });
});

describe('R9SA-5 / R9SB-5: what the reviewers\' mutants of the looks at the root showed untested', () => {
    for (const op of ['append', 'saveSnapshot'] as const) {
        it(`R9SA-5 (B16) / R9SB-5 (S8) / REQ-S90 / REQ-S51: a document that owes a directory fsync, under a root replaced by an empty directory: the next ${op} is refused as a replaced root, with the mark, before that directory is synced`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            const s = new FileStorage(root);
            await s.create('doc', snap(0));
            await s.append('doc', entry(1));
            H.failDirSync = join(root, 'doc');
            expect(await outcome(s.saveSnapshot('doc', snap(1)))).toMatch(/EIO/);
            fs.renameSync(root, `${root}.old`);
            fs.mkdirSync(root);
            const synced: string[] = [];
            H.before = (call, p) => void (call === 'fsync' && synced.push(p));
            const e = await (op === 'append' ? s.append('doc', entry(2)) : s.saveSnapshot('doc', snap(1))).catch((x: unknown) => x);
            expect((e as Error).message).toMatch(REPLACED);
            expect(marked(e)).toBe(true);
            expect(synced).toEqual([]);
        });
    }

    it('R9SB-5 (S17) / REQ-S54 / REQ-S51: once a snapshot is renamed into place, its revision is the stored one even when the directory fsync after it fails: an older snapshot is refused and the file is left as it is', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root);
        await s.create('doc', snap(0));
        for (const r of [1, 2]) await s.append('doc', entry(r));
        H.failDirSync = join(root, 'doc');
        expect(await outcome(s.saveSnapshot('doc', snap(2)))).toMatch(/EIO/);
        expect(snapshotIn(join(root, 'doc', 'snapshot.json'))?.rev).toBe(2);
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toMatch(/older than the stored one at 2/);
        expect(snapshotIn(join(root, 'doc', 'snapshot.json'))?.rev).toBe(2);
    });

    it('R9SB-5 (S4) / REQ-S66: the root\'s identity is compared as bigints: two inode numbers above 2^53 that differ in their last bits are two directories', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        H.ino = { path: root, value: 2n ** 60n + 1n };
        const s = new FileStorage(root, { fsync: false });
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        H.ino = { path: root, value: 2n ** 60n + 2n };
        expect(await outcome(s.append('doc', entry(2)))).toMatch(REPLACED);
        expect(await outcome(s.create('other', snap(0)))).toMatch(REPLACED);
        expect(await outcome(s.load('doc'))).toMatch(REPLACED);
        H.ino = { path: root, value: 2n ** 60n + 1n };
        expect((await s.load('doc'))?.entries.map((e) => e.rev)).toEqual([1]);
    });
});

describe('R9SA-2 / LIM-27 / REQ-S90: what the looks at the root and the comparisons of REQ-S97 still leave', () => {
    it('LIM-27 (QA3) / REQ-S90: a root replaced by a directory without the document right before the look for snapshot.json, and put back right after it: the load says there is no such document', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 2, 0);
        fs.mkdirSync(join(top, 'other'));
        const s = new FileStorage(root, { fsync: false });
        H.before = (call, p) => {
            if (call === 'stat' && p === join(root, 'doc', 'snapshot.json')) {
                H.before = null;
                swap(root, join(top, 'other'));
            }
        };
        H.after = (call, p) => {
            if (call === 'stat' && p === join(root, 'doc', 'snapshot.json')) {
                H.after = null;
                swapBack(root, join(top, 'other'));
            }
        };
        expect(await s.load('doc')).toBe(null);
        // nothing was changed; the next load finds it, a create does not take its place
        expect(await outcome(s.create('doc', snap(0)))).toBe('document doc exists');
        expect((await s.load('doc'))?.entries.map((e) => e.rev)).toEqual([1, 2]);
    });

    it('LIM-27 / REQ-S97 / REQ-S27 (R16SA-2: told once a new log is made): a root replaced by a directory without the log right before the look for log.jsonl, and put back right after it: the load fails without writing over the log that is there, and nobody is told of a missing log', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 5, 3);
        fs.mkdirSync(join(top, 'other'));
        fs.mkdirSync(join(top, 'other', 'doc'));
        const before = manifest(root);
        const notices: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        const log = join(root, 'doc', 'log.jsonl');
        H.before = (call, p) => {
            if (call === 'stat' && p === log) {
                H.before = null;
                swap(root, join(top, 'other'));
            }
        };
        H.after = (call, p) => {
            if (call === 'stat' && p === log) {
                H.after = null;
                swapBack(root, join(top, 'other'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(/^the log of doc is at .* after all/);
        expect(notices).toEqual([]);
        expect(manifest(root)).toBe(before);
        expect((await s.load('doc'))?.entries.map((e) => e.rev)).toEqual([4, 5]);
    });

    it('LIM-27 / REQ-S90 / REQ-S35: a root replaced while the log is scanned for a rewrite: the root is looked at again before the copy is opened, nothing of it is written into the directory put there, and the snapshot is refused with the mark', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 5, 3);
        await build(join(top, 'other'), 5, 3, 'r2');
        const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
        await s.load('doc');
        const calls: string[] = [];
        let looks = -1;
        H.before = (call, p) => {
            calls.push(`${call} ${p.slice(root.length)}`);
            if (call === 'rename' && p === join(root, 'doc', 'snapshot.json.tmp')) looks = 0;
            // after the rename of the snapshot: one look for the snapshot written, then the look before the copy
            else if (looks >= 0 && call === 'stat' && p === root && ++looks === 2) {
                H.before = null;
                swap(root, join(top, 'other'));
            }
        };
        const e = await s.saveSnapshot('doc', snap(5)).catch((x: unknown) => x);
        expect((e as Error).message).toMatch(REPLACED);
        expect(marked(e)).toBe(true);
        expect(calls.filter((c) => c.includes('log.jsonl.tmp'))).toEqual([]);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        // the snapshot was written in the root; its log is whole
        expect(snapshotIn(join(`${root}.old`, 'doc', 'snapshot.json'))).toEqual({ rev: 5, tag: 'r1' });
        expect(revsOf(join(`${root}.old`, 'doc', 'log.jsonl'))).toEqual([1, 2, 3, 4, 5]);
    });

    for (const what of ['saveSnapshot', 'rewrite'] as const) {
        it(`LIM-27 (b) (QA4) / REQ-S97 / REQ-S26: a root replaced right before the rename of ${what === 'saveSnapshot' ? 'a snapshot' : 'the rewritten log'}, by a copy with what a crash left there: the rename is the one change in that copy (its own temporary file takes the place of its ${what === 'saveSnapshot' ? 'snapshot' : 'log'}); the root is as it was, the write is refused with the mark`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 5, 3);
            await build(join(top, 'other'), 5, 3, 'r2');
            leftovers(join(top, 'other'));
            const s = new FileStorage(root, { fsync: false, ...(what === 'rewrite' ? { compactAboveBytes: 0, keepTail: 1 } : {}) });
            await s.load('doc');
            const tmp = join(root, 'doc', what === 'saveSnapshot' ? 'snapshot.json.tmp' : 'log.jsonl.tmp');
            H.before = (call, p) => {
                if (call === 'rename' && p === tmp) {
                    H.before = null;
                    swap(root, join(top, 'other'));
                }
            };
            const e = await s.saveSnapshot('doc', snap(5)).catch((x: unknown) => x);
            expect((e as Error).message).toMatch(REPLACED);
            expect(marked(e)).toBe(true);
            if (what === 'saveSnapshot') expect(snapshotIn(join(root, 'doc', 'snapshot.json'))).toEqual({ rev: 9, tag: 'stale' });
            else expect(revsOf(join(root, 'doc', 'log.jsonl'))).toEqual([]);
            // the root: its log whole, its snapshot the stored one or the one written
            swapBack(root, join(top, 'other'));
            expect(revsOf(join(root, 'doc', 'log.jsonl'))).toEqual([1, 2, 3, 4, 5]);
            expect(snapshotIn(join(root, 'doc', 'snapshot.json'))).toEqual({ rev: what === 'saveSnapshot' ? 3 : 5, tag: 'r1' });
            expect((await s.load('doc'))?.entries.map((x) => x.rev)).toEqual(what === 'saveSnapshot' ? [4, 5] : []);
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        });
    }

    it('LIM-27 (b) / REQ-S97 / REQ-S37: a root replaced right before a load sets its log aside, by a copy with a document of its own: that rename is the one change in the copy (no new log is begun there); the load fails, the root is as it was and the next load sets its log aside', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        // a backup put back whose snapshot (at 3) is newer than its log (1-2)
        await build(root, 2, 0);
        fs.writeFileSync(join(root, 'doc', 'snapshot.json'), JSON.stringify(snap(3)));
        await build(join(top, 'other'), 5, 3, 'r2');
        const notices: string[] = [];
        const s = new FileStorage(root, { fsync: false, onNotice: (_u, m) => void notices.push(m) });
        H.before = (call, p) => {
            if (call === 'rename' && p === join(root, 'doc', 'log.jsonl')) {
                H.before = null;
                swap(root, join(top, 'other'));
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(REPLACED);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl.before-3', 'snapshot.json']);
        swapBack(root, join(top, 'other'));
        expect(revsOf(join(root, 'doc', 'log.jsonl'))).toEqual([1, 2]);
        expect((await s.load('doc'))?.entries).toEqual([]);
        // R16SA-2 (REQ-S37): the load that failed set nothing aside in the root, and told nothing; the next one tells once
        expect(notices).toHaveLength(1);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'log.jsonl.before-3', 'snapshot.json']);
        expect(revsOf(join(root, 'doc', 'log.jsonl.before-3'))).toEqual([1, 2]);
    });

    for (const at of ['log', 'link'] as const) {
        it(`LIM-27 (b) / REQ-S97 / LIM-89: a root replaced right before a create ${at === 'log' ? 'makes the log' : 'links its snapshot to its name'}, by a directory with ${at === 'log' ? 'an empty directory of the document' : 'what a crash left of a document (a temporary snapshot)'}: that is the one change in it (${at === 'log' ? 'an empty log' : 'its temporary snapshot gets the name'}); the create fails, the root is as it was`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            const s = new FileStorage(root, { fsync: false });
            fs.mkdirSync(join(top, 'other'));
            fs.mkdirSync(join(top, 'other', 'doc'));
            if (at === 'link') fs.writeFileSync(join(top, 'other', 'doc', 'snapshot.json.tmp'), JSON.stringify(snap(9, 'stale')));
            H.before = (call, p) => {
                if ((at === 'log' && call === 'open' && p === join(root, 'doc', 'log.jsonl')) || (at === 'link' && call === 'link')) {
                    H.before = null;
                    swap(root, join(top, 'other'));
                }
            };
            expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
            if (at === 'log') expect([fs.readdirSync(join(root, 'doc')), revsOf(join(root, 'doc', 'log.jsonl'))]).toEqual([['log.jsonl'], []]);
            // its temporary snapshot has a second name; the temporary name is not removed in it (QA5: the root is looked at first)
            else expect([fs.readdirSync(join(root, 'doc')).sort(), snapshotIn(join(root, 'doc', 'snapshot.json'))]).toEqual([['snapshot.json', 'snapshot.json.tmp'], { rev: 9, tag: 'stale' }]);
            swapBack(root, join(top, 'other'));
            // what the create left in the root is used by the next one (R5SB-7)
            await s.create('doc', snap(0));
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
            expect((await s.load('doc'))?.snapshot.rev).toBe(0);
        });
    }

    it('LIM-27 (QA4) / REQ-S27: a root replaced right before a load takes away what a crash left (a temporary file) and put back right after: the load goes on, the temporary file in the directory put there is gone', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 2, 0);
        await build(join(top, 'other'), 1, 0, 'r2');
        leftovers(join(top, 'other'));
        const s = new FileStorage(root, { fsync: false });
        H.before = (call, p) => {
            if (call === 'unlink' && p === join(root, 'doc', 'snapshot.json.tmp')) {
                H.before = null;
                swap(root, join(top, 'other'));
            }
        };
        H.after = (call, p) => {
            if (call === 'unlink' && p === join(root, 'doc', 'snapshot.json.tmp')) {
                H.after = null;
                swapBack(root, join(top, 'other'));
            }
        };
        expect((await s.load('doc'))?.entries.map((e) => `${e.rev}:${e.user}`)).toEqual(['1:u-r1', '2:u-r1']);
        expect(fs.readdirSync(join(top, 'other', 'doc')).sort()).toEqual(['log.jsonl', 'log.jsonl.tmp', 'snapshot.json']);
    });
});

describe('QA5 / REQ-S90 / REQ-S66: with fsync on, no fsync lies between a look at the root and the change by path after it, and nothing is taken away in a directory found at the root\'s path', () => {
    /** a directory to put at the root's path: a document directory with what a crash left in it */
    function otherWithLeftovers(top: string): string {
        const other = join(top, 'other');
        fs.mkdirSync(other);
        fs.mkdirSync(join(other, 'doc'));
        leftovers(other);
        return other;
    }

    it('QA5 / REQ-S90 / REQ-S26: a root replaced while a create syncs its new log: the root is looked at before the temporary snapshot is written by path; nothing is opened in the directory put there, what a crash left there is as it was', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root);
        const other = otherWithLeftovers(top);
        const before = manifest(other);
        const calls: string[] = [];
        let away = false;
        H.before = (call, p) => {
            if (away) calls.push(`${call} ${p.slice(root.length)}`);
            else if (call === 'fsync' && p === join(root, 'doc', 'log.jsonl')) {
                away = true;
                swap(root, other);
            }
        };
        expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
        expect(calls.filter((c) => c.includes('.tmp'))).toEqual([]);
        expect(manifest(root)).toBe(before);
        swapBack(root, other);
        // what the create made in the root (a document directory with an empty log) is used by the next one (R5SB-7)
        await s.create('doc', snap(0));
        expect((await s.load('doc'))?.snapshot.rev).toBe(0);
    });

    it('QA5 / REQ-S90 / REQ-S26: a root replaced while a create syncs its temporary snapshot: the look before the link finds the root replaced; nothing is linked in the directory put there, what a crash left there is as it was, and the next create in the root works', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root);
        const other = otherWithLeftovers(top);
        const before = manifest(other);
        H.before = (call, p) => {
            if (call === 'fsync' && p === join(root, 'doc', 'snapshot.json.tmp')) {
                H.before = null;
                swap(root, other);
            }
        };
        expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
        expect(manifest(root)).toBe(before);
        swapBack(root, other);
        await s.create('doc', snap(0));
        expect((await s.load('doc'))?.snapshot.rev).toBe(0);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
    });

    it('QA5 / REQ-S66 / REQ-S26: a root replaced right after the look that follows the link of a create, by a directory with what a crash left in it: the temporary name is removed only if it is the snapshot this create wrote; the temporary snapshot of the directory put there stays, and the create fails', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        const other = otherWithLeftovers(top);
        const before = manifest(other);
        let linked = false;
        H.after = (call) => {
            if (call === 'link') linked = true;
        };
        H.before = (call, p) => {
            if (linked && (call === 'stat' || call === 'unlink') && p === join(root, 'doc', 'snapshot.json.tmp')) {
                H.before = null;
                swap(root, other);
            }
        };
        expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
        expect(manifest(root)).toBe(before);
        swapBack(root, other);
        // the snapshot is in the root under both names; the next load takes the temporary name away (REQ-S27)
        expect((await s.load('doc'))?.snapshot.rev).toBe(0);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
    });

    for (const what of ['snapshot', 'rewrite'] as const) {
        it(`QA5 / REQ-S66 / REQ-S26: a root replaced while ${what === 'snapshot' ? 'a snapshot' : 'the shortened copy of the log'} is synced at its temporary name, and the fsync fails: the temporary file is taken away only if it is the one this storage made, not the one a crash left in the directory put there`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 5, 3);
            const other = join(top, 'other');
            await build(other, 5, 3, 'r2');
            leftovers(other);
            const before = manifest(other);
            const s = new FileStorage(root, what === 'rewrite' ? { compactAboveBytes: 0, keepTail: 1 } : {});
            await s.load('doc');
            const tmp = join(root, 'doc', what === 'snapshot' ? 'snapshot.json.tmp' : 'log.jsonl.tmp');
            H.before = (call, p) => {
                if (call === 'fsync' && p === tmp) {
                    H.before = null;
                    swap(root, other);
                    H.failDirSync = tmp;
                }
            };
            // R12SA-3 (REQ-S140): the snapshot was stored in the root before; only the rewrite after it failed
            if (what === 'rewrite') expect(await outcome(s.saveSnapshot('doc', snap(5)))).toBe('resolved');
            else expect(await outcome(s.saveSnapshot('doc', snap(5)))).toMatch(/EIO/);
            expect(manifest(root)).toBe(before);
            // the temporary file made in the root is left there; the next load in the root takes it away
            swapBack(root, other);
            expect(fs.existsSync(tmp)).toBe(true);
            await s.load('doc');
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        });
    }

    it('QA5 / REQ-S90 / REQ-S26: a root replaced right after a create linked its snapshot to its name: the root is looked at before the temporary name is removed by path; what a crash left in the directory put there is as it was, and the document made in the root is there for the next load', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        const other = otherWithLeftovers(top);
        const before = manifest(other);
        H.after = (call) => {
            if (call === 'link') {
                H.after = null;
                swap(root, other);
            }
        };
        expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
        expect(manifest(root)).toBe(before);
        swapBack(root, other);
        expect((await s.load('doc'))?.snapshot.rev).toBe(0);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
    });

    it('QA5 / REQ-S90 / R8SA-2: a root replaced right after a create linked its snapshot, by a copy made of hard links (its temporary name is the same file as the snapshot written): the root is looked at before that name is removed; the copy is as it was', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root, { fsync: false });
        const other = join(top, 'other');
        let before = '';
        H.after = (call) => {
            if (call === 'link') {
                H.after = null;
                linkCopy(root, other);
                before = manifest(other);
                swap(root, other);
            }
        };
        expect(await outcome(s.create('doc', snap(0)))).toMatch(REPLACED);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json', 'snapshot.json.tmp']);
        expect(manifest(root)).toBe(before);
        swapBack(root, other);
        expect((await s.load('doc'))?.snapshot.rev).toBe(0);
        expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
    });

    it('QA5 / REQ-S90 / REQ-S27: a root replaced while a load syncs the log it read: the root is looked at before what a crash left is taken away by path; what a crash left in the directory put there is as it was', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        await build(root, 2, 0);
        const other = join(top, 'other');
        await build(other, 1, 0, 'r2');
        leftovers(other);
        const before = manifest(other);
        const s = new FileStorage(root);
        H.before = (call, p) => {
            if (call === 'fsync' && p === join(root, 'doc', 'log.jsonl')) {
                H.before = null;
                swap(root, other);
            }
        };
        expect(await outcome(s.load('doc'))).toMatch(REPLACED);
        expect(manifest(root)).toBe(before);
        swapBack(root, other);
        expect((await s.load('doc'))?.entries.map((e) => e.rev)).toEqual([1, 2]);
    });

    it('QA5 / REQ-S90 / REQ-S51: a root replaced, by a copy made of hard links with what a crash left in it, while a snapshot syncs the directory it owes: the root is looked at before the temporary snapshot is written by path; the copy is as it was, the snapshot is refused with the mark', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        const s = new FileStorage(root);
        await s.create('doc', snap(0));
        await s.append('doc', entry(1));
        await s.append('doc', entry(2));
        H.failDirSync = join(root, 'doc');
        expect(await outcome(s.saveSnapshot('doc', snap(1)))).toMatch(/EIO/);
        const other = join(top, 'other');
        linkCopy(root, other);
        leftovers(other);
        const before = manifest(other);
        H.before = (call, p) => {
            if (call === 'fsync' && p === join(root, 'doc')) {
                H.before = null;
                swap(root, other);
            }
        };
        const e = await s.saveSnapshot('doc', snap(2)).catch((x: unknown) => x);
        expect((e as Error).message).toMatch(REPLACED);
        expect(marked(e)).toBe(true);
        expect(manifest(root)).toBe(before);
    });

    for (const what of ['snapshot', 'rewrite'] as const) {
        it(`QA5 / REQ-S66 / REQ-S26: a root replaced while ${what === 'snapshot' ? 'a snapshot' : 'the shortened copy of the log'} is synced at its temporary name, by a copy with what a crash left in it: the look before the rename finds the root replaced, and the temporary file in the copy is not taken away`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 5, 3);
            const other = join(top, 'other');
            await build(other, 5, 3, 'r2');
            leftovers(other);
            const before = manifest(other);
            const s = new FileStorage(root, what === 'rewrite' ? { compactAboveBytes: 0, keepTail: 1 } : {});
            await s.load('doc');
            const tmp = join(root, 'doc', what === 'snapshot' ? 'snapshot.json.tmp' : 'log.jsonl.tmp');
            H.before = (call, p) => {
                if (call === 'fsync' && p === tmp) {
                    H.before = null;
                    swap(root, other);
                }
            };
            const e = await s.saveSnapshot('doc', snap(5)).catch((x: unknown) => x);
            expect((e as Error).message).toMatch(REPLACED);
            expect(marked(e)).toBe(true);
            expect(manifest(root)).toBe(before);
            // the temporary file written in the root is left there; the next load in the root takes it away
            swapBack(root, other);
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(what === 'snapshot' ? ['log.jsonl', 'snapshot.json', 'snapshot.json.tmp'] : ['log.jsonl', 'log.jsonl.tmp', 'snapshot.json']);
            expect((await s.load('doc'))?.entries.map((x) => x.rev)).toEqual(what === 'snapshot' ? [4, 5] : []);
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
        });
    }
});

describe('R9SA-1 / REQ-S26 / LIM-89 (reviewer A\'s p4 on the fix): a create whose temporary name could not be taken away after the link leaves a second name of the snapshot; nothing is ever written through it', () => {
    for (const fails of ['stat', 'unlink'] as const) {
        it(`R9SA-1 / REQ-S26: the ${fails === 'stat' ? 'look at which file the temporary name is' : 'removal of the temporary name'} fails after the link; the next snapshot, whose write fails, leaves the snapshot of the create as it was`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            const s = new FileStorage(root, { fsync: false });
            const tmp = join(root, 'doc', 'snapshot.json.tmp');
            let linked = false;
            H.after = (call) => {
                if (call === 'link') linked = true;
            };
            H.before = (call, p) => {
                if (linked && call === fails && p === tmp) {
                    H.before = null;
                    throw Object.assign(new Error(`EIO: i/o error, ${fails}`), { code: 'EIO' });
                }
            };
            await s.create('doc', snap(0));
            H.after = null;
            // the create is acknowledged; its temporary name is a second name of its snapshot
            expect(fs.readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json', 'snapshot.json.tmp']);
            await s.append('doc', entry(1));
            H.before = (call, p) => {
                if (call === 'write' && p === tmp) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
            };
            expect(await outcome(s.saveSnapshot('doc', snap(1)))).toMatch(/ENOSPC/);
            H.before = null;
            expect(snapshotIn(join(root, 'doc', 'snapshot.json'))).toEqual({ rev: 0, tag: 'r1' });
            const again = await new FileStorage(root, { fsync: false }).load('doc');
            expect([again?.snapshot.rev, again?.entries.map((e) => e.rev)]).toEqual([0, [1]]);
        });
    }
});
