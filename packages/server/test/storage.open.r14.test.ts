/**
 * Round 14 of the storage review (spec 06 REQ-S157, REQ-S113, REQ-S26, REQ-S51, REQ-S62; LIM-114; finding R14SA-2 and A's QA3):
 * what the storage opens by name, as a property. Every name a `FileStorage` opens, reads or syncs (the root and the
 * directories above it, a document's directory, `snapshot.json`, `log.jsonl` and their temporary names) × every kind
 * of thing an operator can put there without privileges (a FIFO, a socket, a directory or a file, a symbolic link to a
 * FIFO) × every call that reaches it. `open(2)` of a FIFO waits for the other end; `FileStorage` is synchronous inside
 * (06 §6), so one such open stops the whole process: every room, connection and timer.
 *
 * Each case runs in a child process (Node runs the sources, types taken out; the hooks of `storage.r11.test.ts`,
 * which also take a mutant, UC_MUTANT, or the old sources, UC_SWAP_DIR). One child runs the cases one after the other;
 * it writes a heartbeat every 20 ms. A case that has not ended 3 s after it began is looked at: no heartbeat since it
 * began means the thread stopped (`hung`), a heartbeat means the call never settled (`pending`); either way the child
 * is stopped by its own pid and a new one goes on with the next case. A child that exits during a case is `exited`.
 * The expected result of every case is one call that ends: it resolves, fails, or refuses the document.
 *
 * The windows (A's QA3): the thing is put at the name inside the call, right before the storage opens it (a wrapper
 * round `openSync`, put in place with `syncBuiltinESMExports`), where no look before the open can see it.
 *
 * A character device cannot be made without privileges (`mknod`), and is not in the table; the storage's check after
 * the open is the same for every kind that is no regular file (no directory, for the directories it syncs).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
// short: a socket's path must fit in some 100 bytes
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'uc14o-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HOOKS = `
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
        for (const f of ['storage.ts', 'ws.ts']) if (swap && url.endsWith('/packages/server/src/' + f)) code = readFileSync(swap + '/' + f, 'utf8');
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (m && url.endsWith(m.file)) {
            if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
            code = code.replace(m.find, m.replace);
        }
        return { ...r, source: code };
    },
});
`;

/**
 * The child: `base` and the cases, `name:kind:call`. Every line goes out with a synchronous write to fd 1, so that a
 * thread that stops right after `start` has written it.
 */
const CHILD = `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { FileStorage } from ${JSON.stringify(`${repo}packages/server/src/index.ts`)};
const [base, ...cases] = process.argv.slice(2);
const say = (line) => fs.writeSync(1, line + '\\n');
// the windows: a wrapper round openSync that puts the thing at the name right before the storage opens it
const realOpen = fs.openSync;
let trap = null;
fs.openSync = function (p, ...rest) {
    if (trap && p === trap.path && --trap.nth === 0) {
        const act = trap.act;
        trap = null;
        act();
    }
    return realOpen.call(this, p, ...rest);
};
syncBuiltinESMExports();
const snap = (rev) => ({ rev, h: 'h' + rev, g: 'h0', data: {}, seqs: {} });
const entry = (rev) => ({ rev, client: 'c', seq: rev, user: 'u', ops: [], h: 'h' + rev });
const fifo = (p) => execFileSync('mkfifo', [p]);
async function socketAt(p) {
    // made at a short path of its own, and linked into place: a hard link of a socket is a socket, and stays when the
    // server takes its own name away
    const d = fs.mkdtempSync(join(base, 's-'));
    const sp = join(d, 's');
    const server = createServer();
    await new Promise((r) => server.listen(sp, r));
    fs.linkSync(sp, p);
    await new Promise((r) => server.close(r));
    fs.rmSync(d, { recursive: true, force: true });
}
async function put(p, kind, top) {
    fs.rmSync(p, { recursive: true, force: true });
    if (kind === 'fifo') fifo(p);
    else if (kind === 'socket') await socketAt(p);
    else if (kind === 'dir') fs.mkdirSync(p);
    else if (kind === 'file') fs.writeFileSync(p, 'not a directory\\n');
    else if (kind === 'link-fifo') {
        const other = join(top, 'a-fifo-elsewhere');
        if (!fs.existsSync(other)) fifo(other);
        fs.symlinkSync(other, p);
    } else if (kind !== 'none') throw new Error('kind ' + kind);
}
/** what the case does: its setup, then the call whose outcome counts */
async function setUp(id) {
    const [name, kind, call] = id.split(':');
    const top = fs.mkdtempSync(join(base, 'c-'));
    const root = join(top, 'data');
    const doc = join(root, 'doc');
    const at = name === 'top' ? top : name === 'root' ? root : name === 'dir' ? doc : join(doc, name);
    const opts = { fsync: true, compactAboveBytes: call.startsWith('compact') ? 0 : Number.POSITIVE_INFINITY, keepTail: 0, keepTailBytes: 0 };
    const away = () => fs.renameSync(at, at + '.away');
    // a window: the thing is put at the name right before the storage opens it (the first open of that name in the
    // call; the second of the document directory in a snapshot that shortens the log: the one after the rename)
    const swap = () => {
        if (fs.lstatSync(at, { throwIfNoEntry: false })) away();
        fifo(at);
    };
    const windowed = call.endsWith('-window') ? call.slice(0, -7) : null;
    const arm = () => {
        trap = { path: at, nth: name === 'dir' && windowed === 'compact' ? 2 : 1, act: swap };
    };
    if (call === 'construct') {
        fs.mkdirSync(top, { recursive: true });
        await put(at, kind, top);
        return () => new FileStorage(root, opts);
    }
    if (call === 'construct-window') {
        // a directory above the root, swapped for the thing when the storage syncs it (REQ-S62)
        fs.mkdirSync(root, { recursive: true });
        return () => {
            arm();
            return new FileStorage(root, opts);
        };
    }
    if (call === 'create' || call === 'create-window') {
        new FileStorage(root, opts).close();
        if (name !== 'dir' && name !== 'root') fs.mkdirSync(doc);
        if (call === 'create') await put(at, kind, top);
        const s = new FileStorage(root, opts);
        return async () => {
            if (windowed) arm();
            await s.create('doc', snap(0));
            await s.append('doc', entry(1));
        };
    }
    const s = new FileStorage(root, opts);
    await s.create('doc', snap(0));
    await s.append('doc', entry(1));
    await s.append('doc', entry(2));
    if (call === 'load' || call === 'write-new' || call === 'load-window') {
        s.close();
        if (!windowed) await put(at, kind, top);
        const t = new FileStorage(root, opts);
        if (call === 'write-new') return () => t.append('doc', entry(3));
        return () => {
            if (windowed) arm();
            return t.load('doc');
        };
    }
    if (call === 'unsynced-window') {
        // a sync of the document directory that failed (REQ-S51): the next write syncs it first; by then the thing is there
        trap = { path: at, nth: 1, act: () => { throw Object.assign(new Error('EIO: i/o error, open (put there by the test)'), { code: 'EIO' }); } };
        await s.saveSnapshot('doc', snap(1)).catch(() => {});
        swap();
        return () => s.append('doc', entry(3));
    }
    if (!windowed) await put(at, kind, top);
    return () => {
        if (windowed) arm();
        return windowed === 'append' || call === 'append' ? s.append('doc', entry(3)) : s.saveSnapshot('doc', snap(2));
    };
}
setInterval(() => say('tick'), 20);
for (const id of cases) {
    let out;
    try {
        const call = await setUp(id);
        say('start ' + id);
        try {
            const value = await call();
            out = { r: value === null ? 'ok null' : 'ok' };
        } catch (e) {
            out = { r: 'failed', m: String(e && e.message).slice(0, 400).replace(/\\n/g, ' '), reload: e && e.reload === true };
        }
    } catch (e) {
        say('start ' + id);
        out = { r: 'setup failed', m: String(e && e.message).slice(0, 400).replace(/\\n/g, ' ') };
    }
    trap = null;
    say('done ' + id + ' ' + JSON.stringify(out));
}
process.exit(0);
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.mjs'), CHILD);

interface Row {
    id: string;
    how: string;
    r?: string;
    m?: string;
    reload?: boolean;
}

/** run the cases in children, one after the other; a child that stops is stopped by its pid, and the next goes on */
function runChild(ids: string[]): Promise<Row[]> {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.mjs'), dir, ...ids], { stdio: ['ignore', 'pipe', 'pipe'] });
        const rows: Row[] = [];
        let current: string | null = null;
        let ticks = 0;
        let stopped: string | null = null;
        let timer: NodeJS.Timeout | undefined;
        let buf = '';
        let err = '';
        child.stderr.on('data', (d) => (err += String(d)));
        child.stdout.on('data', (d) => {
            buf += String(d);
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                if (line === 'tick') {
                    ticks++;
                } else if (line.startsWith('start ')) {
                    current = line.slice(6);
                    ticks = 0;
                    clearTimeout(timer);
                    // a guard only: what tells a stopped thread is the heartbeat since the call began
                    timer = setTimeout(() => {
                        if (child.exitCode !== null) return;
                        stopped = ticks > 10 ? 'pending' : 'hung';
                        child.kill('SIGKILL'); // the child this test started, by its pid
                    }, 3000);
                } else if (line.startsWith('done ')) {
                    clearTimeout(timer);
                    const rest = line.slice(5);
                    const sp = rest.indexOf(' ');
                    rows.push({ id: rest.slice(0, sp), how: 'ended', ...JSON.parse(rest.slice(sp + 1)) });
                    current = null;
                }
            }
        });
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            if (current !== null) rows.push({ id: current, how: stopped ?? `exited ${code ?? signal}`, m: err.split('\n').filter((l) => /Error/.test(l)).slice(0, 1).join('').slice(0, 200) });
            else if (rows.length < ids.length) rows.push({ id: ids[rows.length]!, how: `exited ${code ?? signal} before it began`, m: err.slice(0, 200) });
            resolve(rows);
        });
    });
}
async function table(ids: string[]): Promise<Row[]> {
    const rows: Row[] = [];
    while (rows.length < ids.length) rows.push(...(await runChild(ids.slice(rows.length))));
    return rows;
}

const NAMES = ['dir', 'snapshot.json', 'log.jsonl', 'snapshot.json.tmp', 'log.jsonl.tmp'];
const CALLS = ['load', 'create', 'append', 'snapshot', 'compact', 'write-new'];
const kindsOf = (name: string): string[] => ['fifo', 'socket', name === 'dir' ? 'file' : 'dir', 'link-fifo'];
const CASES = [
    ...CALLS.map((c) => `none:none:${c}`),
    ...NAMES.flatMap((n) => kindsOf(n).flatMap((k) => CALLS.map((c) => `${n}:${k}:${c}`))),
    ...['fifo', 'socket', 'file', 'link-fifo'].map((k) => `root:${k}:construct`),
    // the windows (QA3): put there by the open's wrapper, right before the storage opens the name
    'top:fifo:construct-window',
    'root:fifo:load-window',
    'dir:fifo:load-window',
    'snapshot.json:fifo:load-window',
    'log.jsonl:fifo:load-window',
    'root:fifo:create-window',
    'dir:fifo:create-window',
    'log.jsonl:fifo:create-window',
    'log.jsonl:fifo:append-window',
    'dir:fifo:snapshot-window',
    'log.jsonl:fifo:snapshot-window',
    'snapshot.json.tmp:fifo:snapshot-window',
    'dir:fifo:compact-window',
    'log.jsonl.tmp:fifo:compact-window',
    'dir:fifo:unsynced-window',
];

/**
 * What each case ends with (06 REQ-S113's table, REQ-S157): `ok`, `ok null` (no such document, REQ-S50), `failed` with
 * the message, `failed reload` (the document refused, REQ-S52, with the mark of REQ-S57).
 */
function expected(id: string): RegExp {
    const [name, kind, call] = id.split(':') as [string, string, string];
    const what = ({ fifo: 'a FIFO \\(named pipe\\)', socket: 'a socket', dir: 'a directory', file: 'a file' } as Record<string, string>)[kind];
    const REPLACED = /^failed reload: the log of doc was replaced or removed since this storage last wrote it$/;
    if (name === 'none') return /^ok$/;
    if (call.endsWith('-window')) {
        if (name === 'snapshot.json') return /^failed: a FIFO \(named pipe\) is at \S*\/doc\/snapshot\.json, the snapshot of doc: it is no regular file, and is neither read nor written; the document is not loaded \(REQ-S113, LIM-114\)$/;
        if (name === 'log.jsonl' && call === 'load-window') return /^failed: a FIFO \(named pipe\) is at \S*\/doc\/log\.jsonl, the log of doc: it is no regular file, and is neither read nor written; the document is not loaded \(REQ-S113, LIM-114\)$/;
        if (name === 'log.jsonl' && call === 'create-window') return /^failed: a FIFO \(named pipe\) is at \S*\/doc\/log\.jsonl, where the log of doc is made: it is no regular file, and is neither read nor written; nothing is made \(REQ-S113, LIM-114\)$/;
        if (name === 'log.jsonl') return REPLACED;
        if (name === 'snapshot.json.tmp') return /^failed: a file is at \S*\/doc\/snapshot\.json\.tmp after all/;
        // the snapshot is stored; what became of the shortening is told (REQ-S140, REQ-S149)
        if (name === 'log.jsonl.tmp' || call === 'compact-window') return /^ok$/;
        return /^failed: ENOTDIR: not a directory, open /;
    }
    if (name === 'root') return /^failed: EEXIST: file already exists, mkdir /;
    if (name === 'dir') {
        if (call === 'append' || call === 'snapshot' || call === 'compact') return REPLACED;
        if (kind === 'link-fifo') return /^failed: a symbolic link is at \S*\/data\/doc, the directory of doc: it is not followed/;
        // REQ-S50: a part of the path that is no directory is no such file
        return ({ load: /^ok null$/, create: /^failed: ENOTDIR: not a directory, open \S*\/doc\/log\.jsonl'$/, 'write-new': /^failed: document doc not found$/ } as Record<string, RegExp>)[call]!;
    }
    if (name === 'snapshot.json') {
        if (call === 'create') return /^failed: document doc exists$/;
        if (call === 'load' || call === 'write-new') {
            if (kind === 'link-fifo') return /^failed: a symbolic link is at \S*\/doc\/snapshot\.json, the snapshot of doc: it is not followed, and the document is not loaded/;
            return new RegExp(`^failed: ${what} is at \\S*/doc/snapshot\\.json, the snapshot of doc: it is no regular file, and is neither read nor written; the document is not loaded \\(REQ-S113, LIM-114\\)$`);
        }
        // a snapshot is renamed over what is there; over a directory the rename fails (EISDIR), and so does every snapshot
        return kind === 'dir' && call !== 'append' ? /^failed: EISDIR: illegal operation on a directory, rename / : /^ok$/;
    }
    if (name === 'log.jsonl') {
        if (call === 'create') {
            if (kind === 'link-fifo') return /^failed: a symbolic link is at \S*\/doc\/log\.jsonl, where the log of doc is made: it is not followed, and nothing is made/;
            return new RegExp(`^failed: ${what} is at \\S*/doc/log\\.jsonl, where the log of doc is made: it is no regular file, and is neither read nor written; nothing is made \\(REQ-S113, LIM-114\\)$`);
        }
        if (call === 'load' || call === 'write-new') {
            if (kind === 'link-fifo') return /^failed: a symbolic link is at \S*\/doc\/log\.jsonl, the log of doc: it is not followed, and the document is not loaded/;
            return new RegExp(`^failed: ${what} is at \\S*/doc/log\\.jsonl, the log of doc: it is no regular file, and is neither read nor written; the document is not loaded \\(REQ-S113, LIM-114\\)$`);
        }
        return REPLACED;
    }
    // the temporary names: what is there loses the name; a directory there is not taken away (REQ-S119), and a
    // shortening of the log that fails is told, the snapshot stored (REQ-S140)
    if (name === 'snapshot.json.tmp' && kind === 'dir' && call !== 'load' && call !== 'append' && call !== 'write-new') return /^failed: a directory is at \S*\/doc\/snapshot\.json\.tmp, the name of a temporary file: it is not taken away/;
    return /^ok$/;
}
const summary = (r: Row): string => `${r.r ?? r.how}${r.reload === true ? ' reload' : ''}${r.m !== undefined && r.m !== '' ? `: ${r.m}` : ''}`;

describe('R14SA-2, QA3 / REQ-S157, REQ-S113, REQ-S26, LIM-114: what the storage opens by name, as a property', () => {
    it('no case stops the process or ends it: each ends with one call that resolves, fails, or refuses the document, as REQ-S113\'s table says', async () => {
        const rows = await table(CASES);
        for (const r of rows) console.log(`R14OPEN ${JSON.stringify(r)}`);
        expect(rows.map((r) => r.id)).toEqual(CASES);
        expect(rows.filter((r) => r.how !== 'ended').map((r) => `${r.id}: ${r.how}`)).toEqual([]);
        expect(rows.filter((r) => !expected(r.id).test(summary(r))).map((r) => `${r.id}: ${summary(r)}`)).toEqual([]);
    }, 900_000);
});
