/**
 * Round 11 of the storage review (spec 06 REQ-S26, REQ-S30, REQ-S81, REQ-S111, REQ-S113, REQ-S114, REQ-S115,
 * REQ-S119; LIM-85, LIM-100; findings R11SA-2 (onNotice), R11SA-3, R11SA-4, R11SA-5, R11SB-3). What is at a
 * temporary name loses it without being followed; the text of a snapshot is read by one set of rules in both
 * storages; what a stored text holds is what JSON.parse makes of it.
 */
import type { Entry } from '@univer-collab/protocol';
import type { StoredSnapshot } from '../src/index';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { bookToJson } from '@univer-collab/ot';
import { chainHash } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { FileStorage, MemoryStorage, Room } from '../src/index';

const dirs: string[] = [];
afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'univer-collab-r11-')));
    dirs.push(dir);
    return dir;
}
const snap = (rev: number, tag = 'r1'): StoredSnapshot => ({ rev, h: `h${rev}`, g: 'h0', data: { at: rev, tag }, seqs: {} });
const entry = (rev: number): Entry => ({ rev, client: 'c', seq: rev, user: 'u', ops: [], h: `h${rev}` }) as Entry;
const outcome = (p: Promise<unknown>) => p.then(() => 'resolved', (e: Error) => e.message);

/** a document: created, appended to `head` */
async function build(root: string, head: number): Promise<void> {
    const s = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY });
    await s.create('doc', snap(0));
    for (let r = 1; r <= head; r++) await s.append('doc', entry(r));
    s.close();
}
/** what a new storage hands out of the document in `root`: `snapshot N | revs`, `null`, or the error */
async function opened(root: string): Promise<string> {
    return new FileStorage(root, { fsync: false }).load('doc').then(
        (l) => (l ? `snapshot ${l.snapshot.rev} | ${l.entries.map((e) => e.rev).join(',')}` : 'null'),
        (e: Error) => e.message.slice(0, 100),
    );
}

describe('R11SA-3 / REQ-S113 / REQ-S119: what is at a temporary name loses it without being followed', () => {
    const things: Record<string, (path: string, top: string) => void> = {
        'a symbolic link that leads nowhere': (p, top) => symlinkSync(join(top, 'nowhere.json'), p),
        'a symbolic link to itself (a loop)': (p) => symlinkSync(p, p),
        'a symbolic link to a file of somebody else': (p, top) => {
            writeFileSync(join(top, 'theirs.json'), 'THEIRS\n');
            symlinkSync(join(top, 'theirs.json'), p);
        },
        'a symbolic link to a directory': (p, top) => {
            mkdirSync(join(top, 'theirs'));
            symlinkSync(join(top, 'theirs'), p);
        },
    };
    for (const [what, put] of Object.entries(things)) {
        it(`${what} at snapshot.json.tmp: the next saveSnapshot stores its snapshot at once; nothing is written where the link leads`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 2);
            const s = new FileStorage(root, { fsync: false, compactAboveBytes: Number.POSITIVE_INFINITY });
            await s.load('doc');
            put(join(root, 'doc', 'snapshot.json.tmp'), top);
            const before = readdirSync(top).sort();
            expect(await outcome(s.saveSnapshot('doc', snap(2)))).toBe('resolved');
            expect(await opened(root)).toBe('snapshot 2 | ');
            expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
            expect(readdirSync(top).sort()).toEqual(before);
            if (existsSync(join(top, 'theirs.json'))) expect(readFileSync(join(top, 'theirs.json'), 'utf8')).toBe('THEIRS\n');
            if (existsSync(join(top, 'theirs'))) expect(readdirSync(join(top, 'theirs'))).toEqual([]);
        });

        it(`${what} at log.jsonl.tmp: the rewrite of the log goes on (the snapshot stored, the log rewritten), nothing written where it leads`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 3);
            const s = new FileStorage(root, { fsync: false, compactAboveBytes: 0, keepTail: 1 });
            await s.load('doc');
            put(join(root, 'doc', 'log.jsonl.tmp'), top);
            const before = readdirSync(top).sort();
            expect(await outcome(s.saveSnapshot('doc', snap(3)))).toBe('resolved');
            // keepTail 1: the rewritten log holds the last entry only
            expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as Entry).rev)).toEqual([3]);
            expect(readdirSync(join(root, 'doc')).sort()).toEqual(['log.jsonl', 'snapshot.json']);
            expect(readdirSync(top).sort()).toEqual(before);
            expect(await s.append('doc', entry(4)).then(() => 'resolved')).toBe('resolved');
            expect(await opened(root)).toBe('snapshot 3 | 4');
        });
    }

    it('the same at create: a link left at the temporary name of a document that was never made is taken away, and the document is made', async () => {
        const top = tempDir();
        const root = join(top, 'data');
        mkdirSync(join(root, 'doc'), { recursive: true });
        symlinkSync(join(top, 'nowhere.json'), join(root, 'doc', 'snapshot.json.tmp'));
        const s = new FileStorage(root, { fsync: false });
        expect(await outcome(s.create('doc', snap(0)))).toBe('resolved');
        expect(existsSync(join(top, 'nowhere.json'))).toBe(false);
        expect(await opened(root)).toBe('snapshot 0 | ');
    });

    for (const name of ['snapshot.json.tmp', 'log.jsonl.tmp'] as const) {
        it(`LIM-101: a directory at ${name} is not taken away: the call fails and says so, nothing is changed, and a load does not change that either`, async () => {
            const top = tempDir();
            const root = join(top, 'data');
            await build(root, 3);
            const s = new FileStorage(root, { fsync: false, compactAboveBytes: name === 'log.jsonl.tmp' ? 0 : Number.POSITIVE_INFINITY, keepTail: 1 });
            await s.load('doc');
            const tmp = join(root, 'doc', name);
            mkdirSync(tmp);
            writeFileSync(join(tmp, 'kept'), 'KEPT\n');
            const log = readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8');
            const got = await outcome(s.saveSnapshot('doc', snap(3)));
            // R12SA-3 (REQ-S140): at log.jsonl.tmp only the rewrite fails; the snapshot is stored, and the call says so
            expect(got).toBe(name === 'log.jsonl.tmp' ? 'resolved' : `a directory is at ${tmp}, the name of a temporary file: it is not taken away, and nothing is changed (REQ-S119, LIM-101)`);
            expect(readFileSync(join(tmp, 'kept'), 'utf8')).toBe('KEPT\n');
            if (name === 'snapshot.json.tmp') {
                expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8')).toBe(log);
                expect(await opened(root)).toBe('snapshot 0 | 1,2,3');
            } else {
                // REQ-S35: the snapshot is stored before the log is rewritten; the log is as it was
                expect(readFileSync(join(root, 'doc', 'log.jsonl'), 'utf8')).toBe(log);
                expect(await opened(root)).toBe('snapshot 3 | ');
            }
            await new FileStorage(root, { fsync: false }).load('doc');
            expect(lstatSync(tmp).isDirectory()).toBe(true);
        });
    }
});

describe('R11SA-5 / R11SB-3 / REQ-S115: the text of a snapshot is read by the same rules in both storages', () => {
    // B's p3: every text that is no snapshot, and two that are
    const texts = ['', 'null', '[]', '1', '"x"', '{}', '{"rev":-1}', '{"rev":1.5}', '{"rev":"1"}', '{"rev":1e400}', '{"rev":null}', '{"rev":9007199254740992}', 'not json', '{"rev":0}garbage', '﻿{"rev":0}', '{"rev":0}', '[{"rev":0}]', '{"rev":0,"rev":1}'];
    async function read(kind: 'file' | 'memory, revision given' | 'memory, revision read', text: string): Promise<string> {
        const got = async () => {
            if (kind === 'file') {
                const root = join(tempDir(), 'data');
                mkdirSync(join(root, 'doc'), { recursive: true });
                writeFileSync(join(root, 'doc', 'snapshot.json'), text);
                writeFileSync(join(root, 'doc', 'log.jsonl'), '');
                return new FileStorage(root, { fsync: false }).load('doc');
            }
            const m = new MemoryStorage();
            // REQ-S115: restore puts back whatever it is given; it is judged when it is loaded
            m.restore('doc', { snapshot: text, ...(kind === 'memory, revision given' ? { at: 0 } : {}), entries: [], last: 0 });
            return m.load('doc');
        };
        return got().then((l) => `snapshot ${JSON.stringify(l?.snapshot)}`, (e: Error) => `${e.name}: ${e.message}`);
    }
    for (const text of texts) {
        it(`${JSON.stringify(text)}: both storages answer the same`, async () => {
            const file = await read('file', text);
            expect({ given: await read('memory, revision given', text), read: await read('memory, revision read', text) }).toEqual({ given: file, read: file });
            const valid = text === '{"rev":0}' || text === '{"rev":0,"rev":1}';
            expect(file).toBe(valid ? `snapshot ${JSON.stringify(JSON.parse(text))}` : 'Error: corrupt snapshot for doc');
        });
    }

    it('a copy put back without the revision of its snapshot, whose text is none: restore takes it, load refuses it', async () => {
        for (const text of ['not json', 'null', '{"rev":-1}']) {
            const m = new MemoryStorage();
            expect(() => m.restore('doc', { snapshot: text, entries: [], last: 0 })).not.toThrow();
            expect(await outcome(m.load('doc'))).toBe('corrupt snapshot for doc');
        }
    });
});

describe('R11SA-4 / REQ-S114 / LIM-85: what a stored text holds is what JSON.parse makes of it, and the room refuses what is no number of a document', () => {
    const g = 'h0';
    const data = JSON.stringify(bookToJson(book(1, 2, 2))).replace(/}$/, ',"x":1e999}');
    const snapText = `{"rev":0,"h":"${g}","g":"${g}","data":${data},"seqs":{}}`;
    const lineText = '{"rev":1,"client":"c","seq":1,"user":"u","ops":[{"t":"x","v":-1e999,"w":-1e-400}],"h":"h1"}';
    function onDisk(snapshot: string, lines: string[]): string {
        const root = join(tempDir(), 'data');
        mkdirSync(join(root, 'doc'), { recursive: true });
        writeFileSync(join(root, 'doc', 'snapshot.json'), snapshot);
        writeFileSync(join(root, 'doc', 'log.jsonl'), lines.map((l) => `${l}\n`).join(''));
        return root;
    }

    it('both storages hand out Infinity, -Infinity and -0 for 1e999, -1e999 and -1e-400, as JSON.parse does', async () => {
        const file = await new FileStorage(onDisk(snapText, [lineText]), { fsync: false }).load('doc');
        const m = new MemoryStorage();
        m.restore('doc', { snapshot: snapText, at: 0, entries: [lineText], last: 1 });
        const memory = await m.load('doc');
        for (const l of [file!, memory!]) {
            expect((l.snapshot.data as { x: number }).x).toBe(Number.POSITIVE_INFINITY);
            const op = (l.entries[0]!.ops as unknown as { v: number; w: number }[])[0]!;
            expect(op.v).toBe(Number.NEGATIVE_INFINITY);
            expect(Object.is(op.w, -0)).toBe(true);
        }
    });

    it('the room opens neither: the snapshot is not read back as it is stored (REQ-S81), the entry\'s ops are not plain JSON with finite numbers', async () => {
        const one = await Room.open('doc', new FileStorage(onDisk(snapText, []), { fsync: false })).then(() => 'opened', (e: Error) => e.message);
        expect(one).toMatch(/the stored snapshot at revision 0 is not valid .*REQ-S81/);
        const good = JSON.stringify({ rev: 0, h: g, g, data: bookToJson(book(1, 2, 2)), seqs: {} });
        const opsText = '[{"t":"cells.set","sheet":"s1","cells":{"0":{"0":{"v":1e999,"t":2}}}}]';
        const h1 = chainHash(g, 'c', 1, JSON.parse(opsText) as never[]);
        const two = await Room.open('doc', new FileStorage(onDisk(good, [`{"rev":1,"client":"c","seq":1,"user":"u","ops":${opsText},"h":"${h1}"}`]), { fsync: false })).then(() => 'opened', (e: Error) => e.message);
        expect(two).toMatch(/stored revision 1 is not valid .*finite numbers/);
    });
});

describe('R11SA-2 / REQ-S111 / REQ-S30: an onNotice whose thenable makes a promise that rejects does not end the process', () => {
    it('in a child process (exit code 0): the load goes on', async () => {
        // the child's directories are made in this one, which is taken away after the test whatever its outcome (round 13's test hygiene)
        const dir = tempDir();
        const repo = fileURLToPath(new URL('../../../', import.meta.url));
        // the hooks of ws.r11.test.ts: the workspace's names and paths, a mutant (UC_MUTANT), the old sources (UC_SWAP_DIR)
        writeFileSync(join(dir, 'hooks.mjs'), `
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
registerHooks({
    resolve(spec, ctx, next) {
        const m = /^@univer-collab\\/(\\w+)$/.exec(spec);
        if (m) return { url: pathToFileURL(${JSON.stringify(repo)} + 'packages/' + m[1] + '/src/index.ts').href, shortCircuit: true };
        if ((spec.startsWith('./') || spec.startsWith('../')) && ctx.parentURL?.endsWith('.ts') && !/\\.[cm]?[jt]s$/.test(spec)) {
            const p = fileURLToPath(new URL(spec, ctx.parentURL));
            for (const c of [p + '.ts', p + '/index.ts']) if (existsSync(c)) return { url: pathToFileURL(c).href, shortCircuit: true };
        }
        return next(spec, ctx);
    },
    load(url, ctx, next) {
        const r = next(url, ctx);
        let code = String(r.source);
        const swap = process.env.UC_SWAP_DIR;
        for (const f of ['storage.ts', 'ws.ts', 'room.ts']) if (swap && url.endsWith('/packages/server/src/' + f)) code = readFileSync(swap + '/' + f, 'utf8');
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (m && url.endsWith(m.file)) {
            if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
            code = code.replace(m.find, m.replace);
        }
        return { ...r, source: code };
    },
});
`);
        writeFileSync(join(dir, 'child.ts'), `
import { mkdtempSync, rmSync, unlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { FileStorage } from ${JSON.stringify(`${repo}packages/server/src/index.ts`)};
const kind = process.argv[2];
let calls = 0;
const thenable = (): any => {
    calls++;
    if (kind === 'async then') return { async then() { throw new Error('async then threw'); } };
    if (kind === 'then returns a rejected promise') return { then() { return Promise.reject(new Error('then made a rejected promise')); } };
    if (kind === 'then throws') return { then() { throw new Error('then threw'); } };
    return Promise.reject(new Error('the logging service is down'));
};
const top = realpathSync(mkdtempSync(join(${JSON.stringify(dir)}, 'child-')));
const root = join(top, 'data');
const a = new FileStorage(root, { fsync: false });
await a.create('doc', { rev: 0, h: 'h0', g: 'h0', data: {}, seqs: {} });
unlinkSync(join(root, 'doc', 'log.jsonl'));
const s = new FileStorage(root, { fsync: false, onNotice: () => thenable() });
const l = await s.load('doc');
await new Promise((r) => setTimeout(r, 200));
rmSync(top, { recursive: true, force: true });
console.log(JSON.stringify({ result: 'loaded at ' + l!.snapshot.rev, calls }));
process.exit(0);
`);
        const run = (kind: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), kind], { timeout: 60_000 }, (e, out, err) => {
                resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out: String(out).trim().split('\n').at(-1) ?? '', err: String(err).split('\n').filter((l) => /Error|rejection/i.test(l)).slice(0, 2).join(' | ').slice(0, 200) });
            });
        });
        const kinds = ['async then', 'then returns a rejected promise', 'then throws', 'a promise that rejects'];
        const rows: string[] = [];
        for (const kind of kinds) {
            const r = await run(kind);
            rows.push(r.code === 0 ? `${kind}: exit 0, ${r.out}` : `${kind}: exit ${r.code}: ${r.err}`);
        }
        expect(rows).toEqual(kinds.map((k) => `${k}: exit 0, {"result":"loaded at 0","calls":1}`));
    }, 120_000);
});
