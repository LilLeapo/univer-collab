/**
 * Scenarios for the fault properties of `FileStorage` (06 §6, 09 §1 L6): a document put on the disk in a given state
 * (its log missing, ending before its snapshot, torn, or as written), things planted at the names the storage uses
 * (temporary names, the names a log is set aside to, the log's name), a storage that remembers the document or not, and
 * one call made under the fs world with one fault injected at the k-th point of the call (`at`: the system call is not
 * made; `after`: it is made and reports an error), optionally with every close after it failing too, or the next look
 * after it, or with a notice that throws. The run is first made without a fault, to count the points. Requires the
 * importing file to mock `node:fs` with `wrapFs`. Not collected (not `*.prop.test.ts`).
 */
import type { Seen } from './fsworld';
import { join } from 'node:path';
import fc from 'fast-check';
import { FileStorage } from '../../src/index';
import { entryOf, specLine } from './storage-shapes';
import { W } from './fsworld';
import { outcomeOf } from './spec-storage';

export type Kind = 'missing' | 'aside' | 'plain' | 'none';
export type Plant = 'tmp-file-snap' | 'tmp-file-log' | 'tmp-dir-snap' | 'tmp-dir-log' | 'tmp-link-snap' | 'tmp-link-log' | 'tmp-hardlink-snap' | 'aside-dir' | 'aside-dirs-all' | 'aside-hardlink' | 'log-link';
export type CallKind = 'load' | 'append' | 'save' | 'save-compact' | 'create' | 'create-other';

export interface Setup {
    kind: Kind;
    /** entries 1..n after the snapshot at 0 (the snapshot of `aside` is at n + 2) */
    n: number;
    torn: boolean;
    plants: Plant[];
    /** the storage loads the document before the call */
    remembered: boolean;
    call: CallKind;
}

export interface Fault {
    /** the point of the call (counted over its `at` and `after` points, modulo their number) */
    k: number;
    code: string;
    /** every close after the fault fails too (reported after the descriptor is let go of) */
    closes?: boolean;
    /** the next look (`stat`, `lstat`) after the fault fails too */
    look?: boolean;
    /** at the fault, a second name of the file at the rename's source is made at its target first (a hard link put there meanwhile) */
    linkAtRename?: boolean;
}

export const CODES = ['EIO', 'ENOSPC', 'EACCES', 'EPERM', 'EMFILE', 'EROFS', 'EDQUOT', 'EBUSY'];

export const setups = (o: { kinds?: Kind[]; calls?: CallKind[]; plants?: Plant[] } = {}): fc.Arbitrary<Setup> =>
    fc
        .record({
            kind: fc.constantFrom<Kind>(...(o.kinds ?? ['missing', 'aside', 'plain', 'none'])),
            n: fc.integer({ min: 1, max: 4 }),
            torn: fc.boolean(),
            // at most one thing per name
            plants: o.plants?.length ? fc.uniqueArray(fc.constantFrom<Plant>(...o.plants), { maxLength: 2, selector: (p) => (p.startsWith('tmp-') ? p.slice(p.lastIndexOf('-')) : p.startsWith('aside') ? 'aside' : p) }) : fc.constant<Plant[]>([]),
            remembered: fc.boolean(),
            call: fc.constantFrom<CallKind>(...(o.calls ?? ['load', 'append', 'save', 'save-compact', 'create', 'create-other'])),
        })
        .map((s) => ({ ...s, kind: s.call === 'create' ? 'none' : s.kind === 'none' && s.call !== 'create-other' ? 'plain' : s.kind }));

export const faults = (o: { codes?: string[]; closes?: boolean; look?: boolean } = {}): fc.Arbitrary<Fault> =>
    fc.record({ k: fc.nat(400), code: fc.constantFrom(...(o.codes ?? CODES)), closes: o.closes ? fc.boolean() : fc.constant(false), look: o.look ? fc.boolean() : fc.constant(false) });

export const snapOf = (rev: number, tag = 's'): string => JSON.stringify({ rev, h: `h${tag}`, g: 'g', data: { t: tag }, seqs: {} });
const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };

export interface Run {
    outcome: { value?: string; head?: string; reload?: boolean };
    notices: string[];
    /** notices that were not true of the disk when they were told */
    lies: string[];
    /** the points of the call, as `when call path` (the run without a fault) */
    points: string[];
    /** the fault's point, when it was reached */
    fired: string | null;
    /** descriptors under the root left open; closes of numbers not open */
    open: string[];
    twice: string[];
    top: string;
    root: string;
    dir: string;
    /** the log's bytes before the call (as the call finds them), null when missing */
    old: string | null;
    storage: FileStorage;
}

const MISSING = /^no log next to the snapshot at revision (\d+); a new one starts at the snapshot/;
const MOVED = /it is moved to (\S+) and a new log starts at the snapshot$/;

/** The document on the disk, in the state `s` asks for, with its plants. Returns the log's bytes as the call finds them. */
export async function build(top: string, s: Setup): Promise<{ root: string; dir: string; old: string | null }> {
    const R = W.real;
    const root = join(top, 'data');
    const dir = join(root, 'doc');
    if (s.kind !== 'none') {
        const b = new FileStorage(root, { fsync: false });
        await b.create('doc', JSON.parse(snapOf(0)));
        for (let r = 1; r <= s.n; r++) await b.append('doc', entryOf(r, body));
        b.close();
        const log = join(dir, 'log.jsonl');
        if (s.kind === 'missing') R.unlinkSync(log);
        if (s.kind === 'aside') R.writeFileSync(join(dir, 'snapshot.json'), snapOf(s.n + 2, 'aside'));
        if (s.torn && s.kind !== 'missing') R.appendFileSync(log, specLine(entryOf(s.n + 1, body)).slice(0, 9));
    } else R.mkdirSync(root, { recursive: true });
    const d = s.call === 'create-other' ? join(root, 'other') : dir;
    R.mkdirSync(d, { recursive: true });
    const aside = join(d, `log.jsonl.before-${s.n + 2}`);
    for (const p of s.plants) {
        if (p === 'tmp-file-snap') R.writeFileSync(join(d, 'snapshot.json.tmp'), 'left by a crash');
        if (p === 'tmp-file-log') R.writeFileSync(join(d, 'log.jsonl.tmp'), 'left by a crash\n');
        if (p === 'tmp-dir-snap') R.mkdirSync(join(d, 'snapshot.json.tmp'));
        if (p === 'tmp-dir-log') R.mkdirSync(join(d, 'log.jsonl.tmp'));
        if (p === 'tmp-link-snap') R.symlinkSync(join(top, 'nowhere'), join(d, 'snapshot.json.tmp'));
        if (p === 'tmp-link-log') R.symlinkSync(join(top, 'outside'), join(d, 'log.jsonl.tmp'));
        if (p === 'tmp-hardlink-snap' && R.existsSync(join(d, 'snapshot.json'))) R.linkSync(join(d, 'snapshot.json'), join(d, 'snapshot.json.tmp'));
        if (p === 'aside-dir') R.mkdirSync(aside);
        if (p === 'aside-dirs-all') for (let i = 0; i < 16; i++) R.mkdirSync(i === 0 ? aside : `${aside}.${i}`);
        if (p === 'aside-hardlink' && R.existsSync(join(d, 'log.jsonl'))) R.linkSync(join(d, 'log.jsonl'), aside);
        if (p === 'log-link' && !R.existsSync(join(d, 'log.jsonl'))) R.symlinkSync(join(top, 'outside-log'), join(d, 'log.jsonl'));
    }
    const log = join(dir, 'log.jsonl');
    return { root, dir, old: R.existsSync(log) && R.lstatSync(log).isFile() ? R.readFileSync(log, 'utf8') : null };
}

export interface RunOptions {
    /** the call's notice throws */
    noticeThrows?: boolean;
    /** booked as not durable before the storage is made: everything the setup wrote */
    dirty?: boolean;
}

/** Run the setup's call in a new directory under `top`, with `fault` (or none). */
export async function runOnce(top: string, s: Setup, fault: Fault | null, ro: RunOptions = {}): Promise<Run> {
    const R = W.real;
    W.twice = [];
    W.dirtyFiles.clear();
    W.dirtyDirs.clear();
    R.mkdirSync(top, { recursive: true });
    const { root, dir, old } = await build(top, s);
    const notices: string[] = [];
    const lies: string[] = [];
    let telling = false;
    const onNotice = (_u: string, m: string): void => {
        notices.push(m);
        // each notice checked against the disk when it is told (R17SA-1): a log said to be moved holds the old bytes there, and
        // an empty log is at its own name; a new log said to start at the snapshot is there, empty
        const log = join(dir, 'log.jsonl');
        const empty = R.existsSync(log) && R.statSync(log).size === 0;
        const moved = MOVED.exec(m)?.[1];
        if (moved !== undefined && !(empty && R.existsSync(moved) && R.readFileSync(moved, 'utf8') === old)) lies.push(m);
        if (MISSING.test(m) && !empty) lies.push(m);
        if (telling && ro.noticeThrows) throw new Error('the notice threw');
    };
    if (ro.dirty) {
        for (const f of ['snapshot.json', 'log.jsonl']) {
            const st = R.statSync(join(dir, f), { bigint: true, throwIfNoEntry: false });
            if (st) W.dirtyFiles.add(`${st.dev}:${st.ino}`);
        }
        W.dirtyDirs.add(R.realpathSync(dir));
        W.dirtyDirs.add(R.realpathSync(root));
    }
    W.on = true;
    const storage = new FileStorage(root, { fsync: true, compactAboveBytes: s.call === 'save-compact' ? 0 : Number.POSITIVE_INFINITY, keepTail: 1, onNotice });
    if (s.remembered && s.kind !== 'none') await outcomeOf(() => storage.load('doc'));
    notices.length = 0;
    lies.length = 0;
    const points: string[] = [];
    let n = 0;
    let fired: string | null = null;
    let after = false;
    let lookDone = false;
    const rel = (p: string): string => (p.startsWith(top) ? p.slice(top.length) : p);
    W.hook = (x: Seen) => {
        const here = `${x.when} ${x.call} ${rel(x.path)}`;
        points.push(here);
        if (fault && !after && n === fault.k) {
            n++;
            after = true;
            fired = here;
            if (fault.linkAtRename && x.call === 'rename' && x.from && x.when === 'at') {
                try {
                    R.linkSync(x.from, x.path);
                } catch {
                    // something there already: the fault alone
                }
            }
            return fault.code;
        }
        n++;
        if (after && fault?.closes && x.call === 'close' && x.when === 'after') return 'EIO';
        if (after && fault?.look && !lookDone && (x.call === 'stat' || x.call === 'lstat') && x.when === 'at') {
            lookDone = true;
            return 'EIO';
        }
        return null;
    };
    const opened = new Set(W.paths.keys());
    telling = true;
    const c = s.call;
    const last = s.kind === 'aside' ? s.n + 2 : s.n;
    const outcome = await outcomeOf(() =>
        c === 'load' ? storage.load('doc') : c === 'append' ? storage.append('doc', entryOf(last + 1, body)) : c === 'save' || c === 'save-compact' ? storage.saveSnapshot('doc', JSON.parse(snapOf(last, 'new'))) : storage.create(c === 'create' ? 'doc' : 'other', JSON.parse(snapOf(0, 'c'))),
    );
    telling = false;
    W.hook = null;
    W.on = false;
    const open = [...W.paths.entries()].filter(([fd, p]) => !opened.has(fd) && p.startsWith(top)).map(([, p]) => rel(p));
    return { outcome, notices: [...notices], lies, points, fired, open, twice: [...W.twice], top, root, dir, old, storage };
}

/** The names under `dir` (recursively), with the bytes of each file: what is on the disk, for comparisons. */
export function treeOf(dir: string): Record<string, string> {
    const R = W.real;
    const out: Record<string, string> = {};
    const walk = (d: string, pre: string): void => {
        if (!R.existsSync(d)) return;
        for (const name of R.readdirSync(d).sort()) {
            const p = join(d, name);
            const st = R.lstatSync(p);
            if (st.isSymbolicLink()) out[pre + name] = `-> ${R.readlinkSync(p)}`;
            else if (st.isDirectory()) {
                out[`${pre}${name}/`] = 'dir';
                walk(p, `${pre}${name}/`);
            } else out[pre + name] = R.readFileSync(p, 'utf8');
        }
    };
    walk(dir, '');
    return out;
}

/** How a call ended, as text, its directory and long numbers (times, inodes) left out: for comparing two runs. */
export const ended = (r: Pick<Run, 'outcome' | 'top'>): string => {
    const o = r.outcome;
    const t = 'value' in o && o.value !== undefined ? 'resolved' : `${o.reload ? '(reload) ' : ''}${o.head}`;
    return t.split(r.top).join('<top>').replace(/\d{10,}/g, '#');
};

/** A load by a new storage, without a fault, its notices checked against the disk as the run's are (bytes of the log as first found: `old`). */
export async function freshLoad(r: Pick<Run, 'root' | 'dir' | 'old'>): Promise<{ outcome: Run['outcome']; notices: string[]; lies: string[] }> {
    const R = W.real;
    const notices: string[] = [];
    const lies: string[] = [];
    const s = new FileStorage(r.root, {
        fsync: false,
        onNotice: (_u, m) => {
            notices.push(m);
            const log = join(r.dir, 'log.jsonl');
            const empty = R.existsSync(log) && R.statSync(log).size === 0;
            const moved = MOVED.exec(m)?.[1];
            if (moved !== undefined && !(empty && R.existsSync(moved) && R.readFileSync(moved, 'utf8') === r.old)) lies.push(m);
            if (MISSING.test(m) && !empty) lies.push(m);
        },
    });
    const outcome = await outcomeOf(() => s.load('doc'));
    s.close();
    return { outcome, notices, lies };
}

export { MISSING, MOVED };
