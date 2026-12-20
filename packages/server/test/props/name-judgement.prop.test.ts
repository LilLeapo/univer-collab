/**
 * Families error-classification, symlink-following, special-file-open, id-escaping (R4S-2, R5SB-1, R6S-QA4, R13SA-2,
 * R14SA-2, R15S-QA3): how `FileStorage` judges what is at a name, and the names it gives.
 *
 * - REQ-S113, REQ-S157, REQ-S148, REQ-S138: every open the storage makes is one of REQ-S113's table: a temporary file
 *   or a new log made exclusively, nothing else made or truncated by an open, a file of a document opened without
 *   following a symbolic link and without waiting, a directory opened read-only, without waiting, as a directory only.
 * - REQ-S148, REQ-S157, REQ-S113, REQ-S52: a symbolic link at a document's directory, snapshot or log (leading nowhere,
 *   to a file outside, to another document's file), a FIFO, a socket, a directory at a file's name, there before the
 *   call or put there between the look and the open: the call fails and its message names the thing (the link as not
 *   followed; the kind of what is no regular file); nothing is read or written through it; a remembered document's
 *   write that finds its log so is a refusal with the mark.
 * - REQ-S50, REQ-S63: a look at a name that fails otherwise than "no such file" is the call's failure (nothing taken for
 *   missing, nothing made); a root that is gone is an error for every call, and is not made again.
 * - REQ-S24: distinct ids give distinct directories, named as REQ-S24 writes them, on a file system that ignores case;
 *   a name over 255 characters is an invalid id.
 *
 * Generated: documents with their log missing, ending before the snapshot, torn, or as written, things left at the
 * temporary names, the storage remembering the document or not, every call; six kinds of thing at three names, before
 * the call or at the open, under five calls; failures of six codes at the looks of three names; pairs of ids of the
 * grammar with the characters its escape turns on.
 */
import { afterEach, describe, it, vi } from 'vitest';
import fc from 'fast-check';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { FileStorage } from '../../src/index';
import { checkAsync } from '../../../testkit/src/props/async';
import { holds, propsSeed, show } from '../../../testkit/src/props/harness';
import { coverage } from './coverage';
import { entryOf, fileIds } from './storage-shapes';
import type { Seen } from './fsworld';
import { resetWorld, W } from './fsworld';
import { dirNameOf, outcomeOf } from './spec-storage';
import { build, setups, snapOf } from './storage-world';
import { withDir } from './tmp';

vi.mock('node:fs', async (importOriginal) => (await import('./fsworld')).wrapFs(await importOriginal()));

const SEED = propsSeed(20270111);

afterEach(() => resetWorld());

const body = { client: 'c', seq: 1, user: 'u', ops: [], h: 'h' };
const failedOf = (o: object): boolean => !('value' in o && (o as { value?: unknown }).value !== undefined);
const headOf = (o: object): string => String((o as { head?: unknown }).head ?? '');

type Thing = 'link-nowhere' | 'link-outside' | 'link-other' | 'fifo' | 'socket' | 'dir';
const KIND: Record<string, string> = { fifo: 'a FIFO (named pipe)', socket: 'a socket', dir: 'a directory' };

/** Put `t` at `p` (what is there goes first); `top` holds what is outside the root, `other` another document's file of the same name. */
async function put(t: Thing, p: string, top: string, other: string): Promise<void> {
    const R = W.real;
    R.rmSync(p, { recursive: true, force: true });
    if (t === 'link-nowhere') R.symlinkSync(join(top, 'nowhere'), p);
    if (t === 'link-outside') R.symlinkSync(join(top, 'outside'), p);
    if (t === 'link-other') R.symlinkSync(other, p);
    if (t === 'fifo') execFileSync('mkfifo', [p]);
    if (t === 'dir') R.mkdirSync(p);
    if (t === 'socket') {
        // made at a short name of its own and linked into place (a socket's name is short), the server's name then taken away
        const sp = join(top, 's');
        const server = createServer();
        await new Promise<void>((r) => server.listen(sp, r));
        R.linkSync(sp, p);
        await new Promise<void>((r) => server.close(() => r()));
        R.rmSync(sp, { force: true });
    }
}

describe('name-judgement: what is at a name, judged; the names given', () => {
    it('REQ-S113 / REQ-S157 / REQ-S148 / REQ-S138: every open the storage makes is one of REQ-S113\'s table', async () => {
        const IDS = 'REQ-S113 / REQ-S157 / REQ-S148 / REQ-S138';
        const C = W.real.constants;
        const NOFOLLOW = C.O_NOFOLLOW ?? 0;
        const NONBLOCK = C.O_NONBLOCK ?? 0;
        const DIRECTORY = C.O_DIRECTORY ?? 0;
        const tally = { tmp: 0, made: 0, files: 0, dirs: 0 };
        await checkAsync(
            SEED,
            300,
            fc.asyncProperty(setups({ plants: ['tmp-file-snap', 'tmp-file-log'] }), async (s) =>
                withDir('opens', async (top) => {
                    const R = W.real;
                    const { root } = await build(top, s);
                    const storage = new FileStorage(root, { fsync: true, compactAboveBytes: s.call === 'save-compact' ? 0 : Number.POSITIVE_INFINITY, keepTail: 1, onNotice: () => {} });
                    if (s.remembered && s.kind !== 'none') await outcomeOf(() => storage.load('doc'));
                    const opens: Seen[] = [];
                    W.on = true;
                    W.hook = (x) => void (x.call === 'open' && x.when === 'at' && opens.push(x));
                    const last = s.kind === 'aside' ? s.n + 2 : s.n;
                    const c = s.call;
                    const o = await outcomeOf(() =>
                        c === 'load' ? storage.load('doc') : c === 'append' ? storage.append('doc', entryOf(last + 1, body)) : c === 'save' || c === 'save-compact' ? storage.saveSnapshot('doc', JSON.parse(snapOf(last, 'new'))) : storage.create(c === 'create' ? 'doc' : 'other', JSON.parse(snapOf(0, 'c'))),
                    );
                    W.on = false;
                    W.hook = null;
                    const dirs = new Set([root, join(root, 'doc'), join(root, 'other')]);
                    for (const x of opens) {
                        const f = x.flags;
                        const where = (): string => `${show(s)}: open of ${x.path.slice(top.length)} with ${typeof f === 'number' ? `flags 0x${f.toString(16)}` : show(f)} (the call ${show(o, 160)})`;
                        holds(typeof f === 'number', IDS, () => `${where()}; the spec: flags of the table`);
                        const n = f as number;
                        const has = (b: number): boolean => b !== 0 && (n & b) === b;
                        holds(!has(C.O_TRUNC), IDS, () => `${where()}: no open truncates`);
                        if (dirs.has(x.path) || (R.existsSync(x.path) && R.lstatSync(x.path).isDirectory())) {
                            tally.dirs++;
                            holds((n & 3) === C.O_RDONLY && has(NONBLOCK) && has(DIRECTORY) && !has(C.O_CREAT), IDS, () => `${where()}: a directory is opened read-only, without waiting, as a directory only`);
                        } else if (x.path.endsWith('.tmp')) {
                            tally.tmp++;
                            holds(has(C.O_CREAT) && has(C.O_EXCL), IDS, () => `${where()}: a temporary file is made exclusively`);
                        } else if (has(C.O_CREAT) && has(C.O_EXCL)) {
                            tally.made++;
                        } else {
                            tally.files++;
                            holds(has(NOFOLLOW) && has(NONBLOCK) && !has(C.O_EXCL), IDS, () => `${where()}: a file of a document is opened without following a link and without waiting`);
                        }
                    }
                }),
            ),
        );
        coverage(tally.tmp > 50 && tally.made > 20 && tally.files > 100 && tally.dirs > 50, 'generator', () => show(tally));
    });

    it('REQ-S148 / REQ-S157 / REQ-S113 / REQ-S52: a link, a FIFO, a socket or a directory at a document\'s names fails the call, named for what it is, and nothing goes through it', async () => {
        const IDS = 'REQ-S148 / REQ-S157 / REQ-S113 / REQ-S52';
        const tally = new Map<string, number>();
        await checkAsync(
            SEED + 1,
            300,
            fc.asyncProperty(
                fc.constantFrom<'dir' | 'snapshot.json' | 'log.jsonl'>('dir', 'snapshot.json', 'log.jsonl', 'log.jsonl'),
                fc.constantFrom<Thing>('link-nowhere', 'link-outside', 'link-other', 'fifo', 'socket', 'dir'),
                fc.constantFrom<'load' | 'create' | 'append' | 'save' | 'append-forgotten'>('load', 'create', 'append', 'save', 'append-forgotten'),
                fc.boolean(),
                fc.constantFrom('EMFILE', 'EACCES', 'ENXIO'),
                async (name, thing, call, meanwhile, openCode) =>
                    withDir('names', async (top) => {
                        const R = W.real;
                        // a remembered document's write does not look at its snapshot
                        if ((call === 'append' || call === 'save') && name === 'snapshot.json') return;
                        R.writeFileSync(join(top, 'outside'), 'outside\n');
                        const root = join(top, 'data');
                        const s0 = new FileStorage(root, { fsync: false });
                        await s0.create('doc', JSON.parse(snapOf(0)));
                        await s0.append('doc', entryOf(1, body));
                        await s0.create('b', JSON.parse(snapOf(0, 'b')));
                        await s0.append('b', entryOf(1, body));
                        const unit = call === 'create' ? 'c' : 'doc';
                        const dir = join(root, unit);
                        if (call === 'create') R.mkdirSync(dir);
                        // a directory there: only a link (a FIFO, a socket, a directory at a directory's name are other matters)
                        const t: Thing = name === 'dir' && !thing.startsWith('link') ? 'link-other' : thing;
                        const target = name === 'dir' ? dir : join(dir, name);
                        const otherOf = name === 'dir' ? join(root, 'b') : join(root, 'b', name);
                        const s = new FileStorage(root, { fsync: true, keepTail: 1, onNotice: () => {} });
                        if (call === 'append' || call === 'save') await s.load('doc');
                        const before = { outside: R.readFileSync(join(top, 'outside'), 'utf8'), b: R.readdirSync(join(root, 'b')).map((f) => `${f}:${R.readFileSync(join(root, 'b', f), 'utf8')}`).join('|') };
                        // a FIFO held open both ways here: an open of it that waited would not wait for ever
                        let holder = -1;
                        let placed = false;
                        const place = async (): Promise<void> => {
                            if (name === 'dir') R.renameSync(dir, `${dir}.away`);
                            await put(t, target, top, otherOf);
                            if (t === 'fifo') holder = R.openSync(target, R.constants.O_RDWR | R.constants.O_NONBLOCK);
                            placed = true;
                        };
                        const at = meanwhile && (call === 'load' || call === 'append-forgotten') && name !== 'dir' ? target : null;
                        if (at === null) await place();
                        let openFailed = false;
                        W.on = true;
                        W.hook = (x) => {
                            // put there between the look and the open (synchronously: a link or a directory)
                            if (at !== null && !placed && x.call === 'open' && x.when === 'at' && x.path === at && (t.startsWith('link') || t === 'dir')) {
                                if (t === 'dir') {
                                    R.rmSync(at, { force: true });
                                    R.mkdirSync(at);
                                } else {
                                    R.rmSync(at, { force: true });
                                    R.symlinkSync(t === 'link-other' ? otherOf : join(top, t === 'link-nowhere' ? 'nowhere' : 'outside'), at);
                                }
                                placed = true;
                            }
                            // an open of a link that fails otherwise than ELOOP (descriptors used up, say)
                            if (!openFailed && placed && t.startsWith('link') && t !== 'link-nowhere' && x.call === 'open' && x.when === 'at' && x.path === target && name !== 'dir' && openCode === 'EMFILE') {
                                openFailed = true;
                                return 'EMFILE';
                            }
                            return null;
                        };
                        const o = await outcomeOf(() => (call === 'create' ? s.create('c', JSON.parse(snapOf(0, 'c'))) : call === 'save' ? s.saveSnapshot('doc', JSON.parse(snapOf(1, 'n'))) : call === 'load' ? s.load('doc') : s.append('doc', entryOf(2, body))));
                        W.on = false;
                        W.hook = null;
                        if (holder >= 0) R.closeSync(holder);
                        const head = headOf(o);
                        const where = (): string => `${t} at ${target.slice(top.length)}${at !== null ? ' (put there at the open)' : ''}${openFailed ? ', its open failing with EMFILE' : ''}; ${call}: ${show(o, 300)}`;
                        if (!placed) return;
                        const k = `${call} ${name} ${t}`;
                        tally.set(k, (tally.get(k) ?? 0) + 1);
                        holds(failedOf(o), IDS, () => `${where()}; the spec: the call fails`);
                        holds(R.readFileSync(join(top, 'outside'), 'utf8') === before.outside && !R.existsSync(join(top, 'nowhere')), IDS, () => `${where()}; something was written through it outside the root`);
                        const b = R.readdirSync(join(root, 'b')).map((f) => `${f}:${R.readFileSync(join(root, 'b', f), 'utf8')}`).join('|');
                        holds(b === before.b, IDS, () => `${where()}; the other document changed: ${b}`);
                        const remembered = call === 'append' || call === 'save';
                        if (remembered && name === 'log.jsonl') {
                            holds((o as { reload?: unknown }).reload === true && /^the log of doc (was replaced or removed|was changed by somebody else)/.test(head), IDS, () => `${where()}; the spec: the document refused, with the mark`);
                            return;
                        }
                        if (remembered) return;
                        if (call === 'create' && name === 'snapshot.json' && t !== 'link-nowhere') {
                            holds(head === 'document c exists', IDS, () => `${where()}; the spec: something is at the snapshot's name: the document exists`);
                            return;
                        }
                        const p = target;
                        if (t.startsWith('link')) holds(head.startsWith(`a symbolic link is at ${p}, `) && /: it is not followed, and /.test(head), IDS, () => `${where()}; the spec: the link named, not followed`);
                        else holds(head.startsWith(`${KIND[t]} is at ${p}, `) && /: it is no regular file, and is neither read nor written; /.test(head), IDS, () => `${where()}; the spec: ${KIND[t]} named, no regular file`);
                    }),
            ),
        );
        coverage(tally.size > 40, 'generator', () => show([...tally]));
    });

    it('REQ-S50 / REQ-S63: a look that fails otherwise than "no such file" is the call\'s failure; a root that is gone is an error, and is not made again', async () => {
        const IDS = 'REQ-S50 / REQ-S63';
        await checkAsync(
            SEED + 2,
            200,
            fc.asyncProperty(
                fc.oneof(
                    // (a create looks for its directory and its snapshot before it makes anything; its log it opens)
                    fc.record({ t: fc.constant('look' as const), name: fc.constantFrom('snapshot.json', 'log.jsonl', 'dir'), call: fc.constantFrom<'load' | 'create' | 'append-forgotten'>('load', 'create', 'append-forgotten'), code: fc.constantFrom('EIO', 'EACCES', 'ESTALE', 'ELOOP', 'EPERM', 'EBUSY'), exists: fc.boolean() }).filter((c) => c.call !== 'create' || c.name !== 'log.jsonl'),
                    fc.record({ t: fc.constant('gone' as const), call: fc.constantFrom<'load' | 'load-none' | 'create'>('load', 'load-none', 'create') }),
                ),
                async (c) =>
                    withDir('looks', async (top) => {
                        const R = W.real;
                        const root = join(top, 'data');
                        const s0 = new FileStorage(root, { fsync: false });
                        await s0.create('doc', JSON.parse(snapOf(0)));
                        await s0.append('doc', entryOf(1, body));
                        const s = new FileStorage(root, { fsync: false, onNotice: () => {} });
                        if (c.t === 'gone') {
                            R.renameSync(root, `${root}.away`);
                            W.on = true;
                            const o = await outcomeOf(() => (c.call === 'create' ? s.create('c', JSON.parse(snapOf(0, 'c'))) : s.load(c.call === 'load' ? 'doc' : 'none')));
                            W.on = false;
                            holds(failedOf(o) && /^the storage root \S+ is not there any more \(moved or removed\?\); it is not made again/.test(headOf(o)) && !R.existsSync(root), IDS, () => `the root moved away; ${c.call}: ${show(o, 300)}, the root ${R.existsSync(root) ? 'made again' : 'not there'}; the spec: REQ-S63's error, nothing made`);
                            return;
                        }
                        const unit = c.call === 'create' ? (c.exists ? 'doc' : 'c') : c.exists ? 'doc' : 'none';
                        const dir = join(root, unit);
                        const path = c.name === 'dir' ? dir : join(dir, c.name);
                        const treeBefore = R.existsSync(dir) ? R.readdirSync(dir).sort().join(',') : null;
                        let fired = '';
                        W.on = true;
                        W.hook = (x) => {
                            if (fired || x.when !== 'at' || x.path !== path || (x.call !== 'stat' && x.call !== 'lstat')) return null;
                            fired = `${x.call} ${x.path.slice(top.length)}`;
                            return c.code;
                        };
                        const o = await outcomeOf(() => (c.call === 'create' ? s.create(unit, JSON.parse(snapOf(0, 'c'))) : c.call === 'load' ? s.load(unit) : s.append(unit, entryOf(2, body))));
                        W.on = false;
                        W.hook = null;
                        if (!fired) return;
                        const treeAfter = R.existsSync(dir) ? R.readdirSync(dir).sort().join(',') : null;
                        holds(failedOf(o) && headOf(o).startsWith(`${c.code}: injected`), IDS, () => `${c.call} of ${unit === 'doc' ? 'a document' : 'no document'}, the ${fired} failing with ${c.code}: ${show(o, 300)}; the spec: that failure`);
                        holds(treeAfter === treeBefore, IDS, () => `${c.call}, the ${fired} failing with ${c.code}: the directory held ${treeBefore}, holds ${treeAfter}`);
                    }),
            ),
        );
    });

    it('REQ-S24: distinct ids give distinct directories, named as REQ-S24 writes them, also where case is ignored; a name over 255 characters is no id', async () => {
        const IDS = 'REQ-S24';
        await checkAsync(
            SEED + 3,
            200,
            fc.asyncProperty(fc.uniqueArray(fc.oneof(fileIds, fc.constantFrom('A', 'a', '_a', '__a', '.a', '_-a', 'A.', 'a_', 'a__', 'Ab', 'aB', 'ab', 'AB', '_', '__', '.', '..', '_-')), { minLength: 2, maxLength: 5 }), async (ids) =>
                withDir('ids', async (top) => {
                    const R = W.real;
                    const root = join(top, 'data');
                    const s = new FileStorage(root, { fsync: false });
                    const made: string[] = [];
                    for (const [i, id] of ids.entries()) {
                        const o = await outcomeOf(() => s.create(id, JSON.parse(snapOf(0, `i${i}`))));
                        if (dirNameOf(id).length > 255) {
                            holds(failedOf(o) && headOf(o) === 'invalid document id', IDS, () => `id ${show(id)} (a directory name of ${dirNameOf(id).length} characters): ${show(o, 200)}; the spec: invalid document id`);
                            continue;
                        }
                        holds(!failedOf(o), IDS, () => `ids ${show(ids)}: the create of ${show(id)}, after ${show(made)}: ${show(o, 200)}`);
                        holds(R.existsSync(join(root, dirNameOf(id), 'snapshot.json')), IDS, () => `id ${show(id)}: no directory ${dirNameOf(id)} with its snapshot`);
                        made.push(id);
                    }
                    for (const [i, id] of ids.entries()) {
                        if (!made.includes(id)) continue;
                        const fresh = new FileStorage(root, { fsync: false });
                        const v = await outcomeOf(() => fresh.load(id));
                        holds('value' in v && (JSON.parse(v.value) as { snapshot: { h: string } }).snapshot.h === `hi${i}`, IDS, () => `ids ${show(ids)}: the load of ${show(id)} ${show(v, 200)}; the spec: its own snapshot`);
                    }
                }),
            ),
        );
        // a name over 255 characters: 128 characters, none a small letter, a digit or '-'
        await withDir('long', async (top) => {
            const s = new FileStorage(join(top, 'data'), { fsync: false });
            for (const id of ['A'.repeat(128), '_'.repeat(128), '.'.repeat(128), 'A_.'.repeat(42) + 'AB']) {
                const o = await outcomeOf(() => s.create(id, JSON.parse(snapOf(0))));
                holds(failedOf(o) && headOf(o) === 'invalid document id', IDS, () => `id of 128 characters escaping to ${dirNameOf(id).length}: ${show(o, 200)}; the spec: invalid document id`);
            }
        });
    });
});
