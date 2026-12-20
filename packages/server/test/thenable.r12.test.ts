/**
 * Round 12 of the storage and transport review (06 REQ-S30, REQ-S111, REQ-S74, §7 `verify`, 10 LIM-113; findings
 * R12SB-2, R12SA-5, A's doubt QA2). REQ-S30's rule as a property: a table of thenable shapes × the places where the
 * deployment's code returns one (`onNotice`, `verify`, `clientId`, the hub's `onError`, the transport's `onError`,
 * the room's `onEvent`). Each cell runs in a child process of its own, where an unhandled rejection, or an exception
 * thrown in a timer or a microtask by the thenable's own code, ends the process: its exit code is the observation.
 * Every natural shape must leave the process running (exit 0) with the observer called. The shapes no code can
 * handle (LIM-113) are pinned as they are: they end the process with their own rejection.
 *
 * Round 12 of the protocol review (05 REQ-P57; R12P-B1, the storage review's R13SA-5): one rule for every thenable
 * from outside, in the protocol package, which `observe` and `handleRejection` are. The table grows by reviewer B's
 * shapes (`p1-shapes`: a promise whose `then` is a throwing getter, eight thenables deep, a thenable fulfilled with a
 * promise whose own `then` throws), storage reviewer A's seven (`t1-thenables`, all LIM-113) and B's nine thenables
 * deep (LIM-113: past THENABLE_DEPTH); and by the places of the protocol package's helpers (`whenRejected`, `settle`,
 * `unawaited`, `quietly`), of the session (a listener, what `editor.load` returns) and of the hub's `settle` (the four
 * storage methods, `authenticate`, the `create` option). With UC_SWAP_DIR holding `protocol.ts`, the protocol package
 * is taken from there too (the old code).
 *
 * Round 13 of the protocol review (05 REQ-P59, REQ-P60, 06 REQ-S155; R14SA-3, R13P-B3, R13P-B5; record
 * docs/reviews/2026-12-10-r13-triage-protocol.md): storage reviewer A's eight shapes (`p3-thenables`: three call back and
 * then call back again with a rejected promise, five reject with a rejected promise as the reason), all natural; and five
 * places that never applied the rule: an element of `flush`'s result and of a failure's `captured` (the session), the
 * `user` of `authenticate`'s result (the hub's identity check), and what the transport's `Sink.send` and `Sink.close`
 * return. With UC_SWAP_DIR holding `hub.ts`, `identity.ts` or `session.ts` too, those are taken from there.
 *
 * Round 14 of the protocol review (05 REQ-P62, REQ-P59; 10 LIM-113; R14P-A3, R15SA-2; record
 * docs/reviews/2026-12-10-r14-triage-protocol.md): reviewer A's eight places where code from outside THROWS (the
 * transport's `send` and `close`, the hub's and a room's `clientId`, the session's connection `send` and `close`, the
 * editor's `load` and `apply`), each caught by a plain `catch` that left a thrown rejected promise to end the process;
 * there a value is thrown, never awaited (REQ-P59), so the shapes are values (`THROWN`, `THROWN_LIMITED`). And storage
 * reviewer A's 24 shapes of R15SA-2: the values of LIM-113 (a) and (b) where REQ-P59 catches (the reason of a rejection,
 * a throw, a later callback, an `async` function's throw), in `LIMITED`. With UC_SWAP_DIR holding `room.ts` and the file
 * `room.whole` there, the whole of room.ts is taken from there; `client-ws.ts` there is the session's transport.
 *
 * Round 15 of the protocol review (05 REQ-P57, REQ-P50; 10 LIM-113 (d); storage reviewer A's R16SA-4, `p4-getters`;
 * record docs/reviews/2026-12-11-r15-triage-protocol.md): a getter of the caller's object makes a plain rejected promise
 * when the code reads the member, and the code drops what it read (a `then` that is no function, the `message` of a
 * reason written as text, a `reload` that is not `true`, a `user`, a `role`, a Wire's `send` and `close`, a refusal's
 * members, what an editor's failure `captured`, the host's `crypto`). Every member the code reads by name, at every
 * place it reads it: the getter shapes at the 23 places (`R16_NATURAL`), at the eight places that catch a throw
 * (`R16_THROWN`), and the members read at places of their own (`R16_MEMBERS`). Where the value is then walked as data
 * (an operation taken through `JSON.stringify`), the walk reads the getter again and drops what it makes: those cells are
 * LIM-113 (d), pinned at exit 1 (`R16_WALKED`). With UC_SWAP_DIR holding `protocol.ts` and `session.ts` (the old code),
 * the getter shapes end the process at most places.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';

/** the shapes REQ-S30 must handle: every one leaves the process running */
const NATURAL = [
    'resolve later (a timer)',
    'resolve in a microtask',
    'resolve at once',
    'reject later (a timer)',
    'resolve with a promise that rejects',
    'async then',
    'then returns a rejected promise',
    'then throws',
    'a getter for then that throws',
    'a rejected promise',
    'a rejected promise of another realm',
    'a rejected promise whose own then throws',
    'a rejected Promise subclass',
    'a Proxy of a rejected promise that binds then',
    'calls back twice',
    'never settles',
    'a rejected promise with a getter for then that throws',
    'eight thenables then a rejected promise',
    'a thenable fulfilled with a rejected promise whose own then throws',
    // R14SA-3 (storage reviewer A, round 14; protocol round 13's fix, 05 REQ-P59): a rejected promise handed over after
    // the first callback, or as the reason of a failure
    'fulfils, then fulfils again with a rejected promise',
    'rejects, then fulfils with a rejected promise',
    'fulfils, then (later) fulfils with a rejected promise',
    'rejects with a rejected promise as the reason',
    'an async function that throws a rejected promise',
    'then throws a rejected promise',
    'a getter for then that throws a rejected promise',
    'a native promise rejected with a rejected promise',
] as const;
/** LIM-113: a rejected promise nobody can reach, or whose `then` cannot run: no observer can handle it */
const LIMITED = [
    'a Proxy of a rejected promise',
    'a rejected Promise subclass whose constructor wants a label',
    'then returns a rejected promise of such a subclass',
    // R13SA-5 (storage reviewer A, round 13): the species constructor of a plain promise fails, or a Proxy hides one
    'a rejected promise whose own constructor is a number',
    'a rejected promise whose own constructor is a getter that throws',
    'a rejected promise whose constructor\'s species is a number',
    'a rejected promise whose constructor\'s species never calls its executor',
    'a thenable that fulfils with a Proxy of a rejected promise',
    'a thenable whose then returns a Proxy of a rejected promise',
    'a revoked Proxy of a rejected promise',
    // R12P-B1 (reviewer B): a rejected promise behind more thenables than THENABLE_DEPTH (8)
    'nine thenables then a rejected promise',
    // R15SA-2 (storage reviewer A, round 15): the values of (a) and (b) where REQ-P59 catches; LIM-113 names them by value
    ...(['a Proxy of a rejected promise', 'a rejected Task', 'a rejected promise whose own constructor is a number'] as const).flatMap((it) =>
        (['rejects with it', 'throws it', 'then throws it', 'a getter for then throws it', 'fulfils, then calls back with it', 'rejects, then rejects with it', 'an async function throws it', 'a native promise rejected with it'] as const).map((how) => `${how}: ${it}` as const)
    ),
] as const;
/** R14P-A3: what code from outside throws, where it throws: never awaited, a promise gets a handler (REQ-P59, REQ-P62) */
const THROWN = [
    'a rejected promise',
    'a rejected promise of another realm',
    'a rejected Promise subclass',
    'a rejected promise whose own then throws',
    'a rejected promise with a getter for then that throws',
    'a native promise rejected with a rejected promise',
    'an async function that throws a rejected promise',
    // thenables: thrown, they are not followed, and they reject nothing until their `then` is called
    'then throws a rejected promise',
    'resolve with a promise that rejects',
    'never settles',
] as const;
/** LIM-113 (a), (b) thrown: no handler can be given to them, there as anywhere */
const THROWN_LIMITED = [
    'a Proxy of a rejected promise',
    'a revoked Proxy of a rejected promise',
    'a Proxy of a rejected promise that binds then',
    'a rejected Promise subclass whose constructor wants a label',
    'a rejected promise whose own constructor is a number',
    'a rejected promise whose own constructor is a getter that throws',
    'a rejected promise whose constructor\'s species is a number',
    'a rejected promise whose constructor\'s species never calls its executor',
    'a native promise rejected with it: a Proxy of a rejected promise',
] as const;
const THROW_PLACES = ['Sink.send throws', 'Sink.close throws', 'clientId throws', 'a room\'s clientId throws', 'wire.send throws', 'wire.close throws', 'editor.load throws', 'editor.apply throws'] as const;
const PLACES = [
    'onNotice', 'verify', 'clientId', 'the hub\'s onError', 'the transport\'s onError', 'onEvent',
    'whenRejected', 'settle', 'unawaited', 'quietly',
    'a session listener', 'editor.load',
    'storage load', 'storage create', 'storage append', 'storage saveSnapshot', 'authenticate', 'the create option',
    // protocol round 13 (R13P-B3, R13P-B5; 05 REQ-P60, 06 REQ-S155): values the code reads and refuses, and what the transport returns
    'a flush element', 'a captured element', 'the user of authenticate\'s result', 'Sink.send', 'Sink.close',
] as const;
/** R16SA-4: a getter that makes a plain rejected promise, on the value each of the 23 places hands over or its reason */
const R16_NATURAL = [
    'a getter for then that returns a rejected promise',
    'rejects with a reason whose message is a getter that returns a rejected promise',
    'rejects with a reason whose reload is a getter that returns a rejected promise',
] as const;
/** R16SA-4: thrown at the eight places of R14P-A3, whose failure is written with `reasonOf` */
const R16_THROWN = ['an Error whose message is a getter that returns a rejected promise'] as const;
/** R16SA-4: the members read at places of their own, each with the getter on the member it reads */
const R16_MEMBERS = [
    ['authenticate', 'an identity whose user is a getter that returns a rejected promise'],
    ['authenticate', 'an identity whose role is a getter that returns a rejected promise'],
    ['connect', 'a Wire whose send is a getter that returns a rejected promise'],
    ['connect', 'a Wire whose close is a getter that returns a rejected promise'],
    ['onRefused', 'a refusal whose reason is a getter that returns a rejected promise'],
    ['onRefused', 'a refusal whose op is a getter that returns a rejected promise'],
    ['onRefused', 'a refusal whose mutation is a getter that returns a rejected promise'],
    ['onRefused', 'a refusal whose sheet is a getter that returns a rejected promise'],
    ['flush throws', 'an Error whose captured is a getter that returns a rejected promise'],
    ['flush throws', 'an Error whose message is a getter that returns a rejected promise'],
    ['the host\'s crypto', 'a globalThis whose crypto is a getter that returns a rejected promise'],
    ['the host\'s crypto', 'a crypto whose getRandomValues is a getter that returns a rejected promise'],
    ['the host\'s crypto', 'a crypto whose randomUUID is a getter that returns a rejected promise'],
] as const;
/**
 * LIM-113 (d): the cells of R16_NATURAL where the value, after the rule read its `then` once (and handled what it made),
 * is walked as data, which reads the getter again and drops what it makes: an operation an editor hands over is taken
 * through its JSON text (07 REQ-C71, `takeOp`), and `JSON.stringify` calls every getter. (`shownValue`, which names a
 * refused value in a message, read every getter too: since round 15 it names a getter without calling it.)
 */
const R16_WALKED: Record<string, string> = {
    'a flush element / a getter for then that returns a rejected promise': 'takeOp: JSON.stringify',
    'a captured element / a getter for then that returns a rejected promise': 'takeOp: JSON.stringify',
};

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-thenable-r12-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Node runs the sources itself (types taken out). The hooks resolve the workspace's names and paths without
 * extensions, apply a mutant (UC_MUTANT, as the vitest plugin does) and, with UC_SWAP_DIR, take storage.ts and ws.ts
 * from that directory and, of room.ts, only the functions `observe` and `handleRejection` (the rest of room.ts is
 * the live one): how a fix is shown to fail first on the old code.
 */
const HOOKS = `
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
const OBSERVERS = /export function observe\\([\\s\\S]*?(?=export type RoomEvent)/;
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
        if (swap) {
            for (const f of ['storage.ts', 'ws.ts', 'hub.ts', 'identity.ts']) if (url.endsWith('/packages/server/src/' + f) && existsSync(swap + '/' + f)) code = readFileSync(swap + '/' + f, 'utf8');
            if (url.endsWith('/packages/client/src/session.ts') && existsSync(swap + '/session.ts')) code = readFileSync(swap + '/session.ts', 'utf8');
            if (url.endsWith('/packages/client/src/ws.ts') && existsSync(swap + '/client-ws.ts')) code = readFileSync(swap + '/client-ws.ts', 'utf8');
            if (url.endsWith('/packages/protocol/src/index.ts') && existsSync(swap + '/protocol.ts')) code = readFileSync(swap + '/protocol.ts', 'utf8');
            if (url.endsWith('/packages/server/src/room.ts') && existsSync(swap + '/room.whole')) code = readFileSync(swap + '/room.ts', 'utf8');
            else if (url.endsWith('/packages/server/src/room.ts')) {
                const old = OBSERVERS.exec(readFileSync(swap + '/room.ts', 'utf8'))[0];
                code = code.replace(OBSERVERS, () => old);
            }
        }
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (m && url.endsWith(m.file)) {
            if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
            code = code.replace(m.find, m.replace);
        }
        return { ...r, source: code };
    },
});
`;

const CHILD = `
import { mkdtempSync, rmSync, unlinkSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { FileStorage, Hub, MemoryStorage, serveWebSocket } from ${JSON.stringify(`${repo}packages/server/src/index.ts`)};
import { book, setCell, v } from ${JSON.stringify(`${repo}packages/ot/test/helpers.ts`)};
const { WebSocket } = createRequire(${JSON.stringify(`${repo}package.json`)})('ws');
const [shape, place] = process.argv.slice(2);
const e = new Error('the logging service is down');
class Task extends Promise<unknown> {
    constructor(executor: any, label?: string) {
        if (typeof label !== 'string') throw new TypeError('a task needs a label');
        super(executor);
    }
}
let calls = 0;
/** R16SA-4: \`o\` with a getter for \`key\` that makes a plain rejected promise each time it is read */
const made = <T extends object>(o: T, key: string): T => Object.defineProperty(o, key, { get() { return Promise.reject(e); }, enumerable: true, configurable: true });
/** n thenables, each fulfilled with the next, then a rejected promise (reviewer B's p1-shapes) */
const chain = (n: number): any => {
    let x: any = Promise.reject(e);
    for (let i = 0; i < n; i++) {
        const inner = x;
        x = { then(resolve: any) { resolve(inner); } };
    }
    return x;
};
const value = (): any => {
    calls++;
    switch (shape) {
        case 'resolve later (a timer)': return { then(resolve: any) { setTimeout(() => resolve('x'), 5); } };
        case 'resolve in a microtask': return { then(resolve: any) { queueMicrotask(() => resolve('x')); } };
        case 'resolve at once': return { then(resolve: any) { resolve('x'); } };
        case 'reject later (a timer)': return { then(_: any, reject: any) { setTimeout(() => reject(e), 5); } };
        case 'resolve with a promise that rejects': return { then(resolve: any) { resolve(Promise.reject(e)); } };
        case 'async then': return { async then() { throw e; } };
        case 'then returns a rejected promise': return { then() { return Promise.reject(e); } };
        case 'then throws': return { then() { throw e; } };
        case 'a getter for then that throws': return { get then() { throw e; } };
        case 'a rejected promise': return Promise.reject(e);
        case 'a rejected promise of another realm': return runInNewContext('Promise.reject(new Error("another realm"))');
        case 'a rejected promise whose own then throws': { const p: any = Promise.reject(e); p.then = () => { throw new Error('then is broken'); }; return p; }
        case 'a rejected Promise subclass': { class Sub extends Promise<unknown> {} return Sub.reject(e); }
        case 'a Proxy of a rejected promise that binds then': return new Proxy(Promise.reject(e), { get(t, k) { const f = Reflect.get(t, k, t); return typeof f === 'function' ? f.bind(t) : f; } });
        case 'calls back twice': return { then(_: any, reject: any) { reject(e); reject(e); } };
        case 'never settles': return { then() {} };
        case 'a rejected promise with a getter for then that throws': { const p: any = Promise.reject(e); Object.defineProperty(p, 'then', { get() { throw new Error('then is broken'); } }); return p; }
        case 'eight thenables then a rejected promise': return chain(8);
        case 'nine thenables then a rejected promise': return chain(9);
        case 'a thenable fulfilled with a rejected promise whose own then throws': return { then(resolve: any) { const p: any = Promise.reject(e); p.then = () => { throw new Error('then is broken'); }; resolve(p); } };
        case 'a rejected promise whose own constructor is a number': { const p: any = Promise.reject(e); p.constructor = 1; return p; }
        case 'a rejected promise whose own constructor is a getter that throws': { const p: any = Promise.reject(e); Object.defineProperty(p, 'constructor', { get() { throw new Error('no constructor'); } }); return p; }
        case 'a rejected promise whose constructor\\'s species is a number': { const p: any = Promise.reject(e); p.constructor = { [Symbol.species]: 1 }; return p; }
        case 'a rejected promise whose constructor\\'s species never calls its executor': { const p: any = Promise.reject(e); p.constructor = { [Symbol.species]: function () {} }; return p; }
        case 'a thenable that fulfils with a Proxy of a rejected promise': return { then(resolve: any) { resolve(new Proxy(Promise.reject(e), {})); } };
        case 'a thenable whose then returns a Proxy of a rejected promise': return { then() { return new Proxy(Promise.reject(e), {}); } };
        case 'a revoked Proxy of a rejected promise': { const r = Proxy.revocable(Promise.reject(e), {}); r.revoke(); return r.proxy; }
        case 'a Proxy of a rejected promise': return new Proxy(Promise.reject(e), {});
        case 'a rejected Promise subclass whose constructor wants a label': return new Task((_: any, reject: any) => reject(e), 'log');
        case 'then returns a rejected promise of such a subclass': return { then() { return new Task((_: any, reject: any) => reject(e), 'log'); } };
        case 'fulfils, then fulfils again with a rejected promise': return { then(resolve: any) { resolve('x'); resolve(Promise.reject(e)); } };
        case 'rejects, then fulfils with a rejected promise': return { then(resolve: any, reject: any) { reject(e); resolve(Promise.reject(e)); } };
        case 'fulfils, then (later) fulfils with a rejected promise': return { then(resolve: any) { resolve('x'); setTimeout(() => resolve(Promise.reject(e)), 5); } };
        case 'rejects with a rejected promise as the reason': return { then(_: any, reject: any) { reject(Promise.reject(e)); } };
        case 'an async function that throws a rejected promise': return (async () => { throw Promise.reject(e); })();
        case 'then throws a rejected promise': return { then() { throw Promise.reject(e); } };
        case 'a getter for then that throws a rejected promise': return { get then() { throw Promise.reject(e); } };
        case 'a native promise rejected with a rejected promise': return Promise.reject(Promise.reject(e));
        // round 15 (R16SA-4): a getter makes a plain rejected promise each time the member is read
        case 'a getter for then that returns a rejected promise': return { get then() { return Promise.reject(e); } };
        case 'rejects with a reason whose message is a getter that returns a rejected promise': return Promise.reject(made(new Error('the storage is down'), 'message'));
        case 'rejects with a reason whose reload is a getter that returns a rejected promise': return Promise.reject(made(new Error('the storage is down'), 'reload'));
        case 'an Error whose message is a getter that returns a rejected promise': return made(new Error('it failed'), 'message');
        case 'an Error whose captured is a getter that returns a rejected promise': return made(new Error('the editor failed'), 'captured');
        case 'an identity whose user is a getter that returns a rejected promise': return made({ role: 'writer' }, 'user');
        case 'an identity whose role is a getter that returns a rejected promise': return made({ user: 'u' }, 'role');
        case 'a Wire whose send is a getter that returns a rejected promise': return made({ close() {} }, 'send');
        case 'a Wire whose close is a getter that returns a rejected promise': return made({ send() {} }, 'close');
        case 'a refusal whose reason is a getter that returns a rejected promise': return made({ op: setCell(0, 0, { c: v('x') }) }, 'reason');
        case 'a refusal whose op is a getter that returns a rejected promise': return made({ reason: 'locked' }, 'op');
        case 'a refusal whose mutation is a getter that returns a rejected promise': return made({ reason: 'locked' }, 'mutation');
        case 'a refusal whose sheet is a getter that returns a rejected promise': return made({ reason: 'locked' }, 'sheet');
        case 'a globalThis whose crypto is a getter that returns a rejected promise': return Promise.reject(e);
        case 'a crypto whose getRandomValues is a getter that returns a rejected promise': return made({ randomUUID: () => 'u' }, 'getRandomValues');
        case 'a crypto whose randomUUID is a getter that returns a rejected promise': return made({}, 'randomUUID');
    }
    // R15SA-2: '<where>: <value>', the value of LIM-113 (a) or (b) at a place REQ-P59 catches
    const r15 = /^(.*): (a Proxy of a rejected promise|a rejected Task|a rejected promise whose own constructor is a number)$/.exec(shape);
    if (r15) {
        const it = (): any => {
            if (r15[2] === 'a Proxy of a rejected promise') return new Proxy(Promise.reject(e), {});
            if (r15[2] === 'a rejected Task') return new Task((_: any, reject: any) => reject(e), 'log');
            const p: any = Promise.reject(e);
            p.constructor = 1;
            return p;
        };
        switch (r15[1]) {
            case 'rejects with it': return { then(_: any, reject: any) { reject(it()); } };
            case 'throws it': throw it();
            case 'then throws it': return { then() { throw it(); } };
            case 'a getter for then throws it': return { get then() { throw it(); } };
            case 'fulfils, then calls back with it': return { then(resolve: any) { resolve('x'); resolve(it()); } };
            case 'rejects, then rejects with it': return { then(_: any, reject: any) { reject(e); reject(it()); } };
            case 'an async function throws it': return (async () => { throw it(); })();
            case 'a native promise rejected with it': return Promise.reject(it());
        }
    }
    throw new Error('no such shape: ' + shape);
};
/** R14P-A3: a place where code from outside throws the value */
const thrown = (): never => {
    throw value();
};
const hello = ${JSON.stringify(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: 'k' }))};
const sink = (got: string[]) => ({ send: (raw: string) => void got.push(JSON.parse(raw).type), close: () => {} });
let result = '';
if (place === 'onNotice') {
    // under the parent's directory: a child that ends with code 1 (LIM-113) cannot take its own away, the parent does
    const top = realpathSync(mkdtempSync(join(${JSON.stringify(dir)}, 'child-')));
    const root = join(top, 'data');
    await new FileStorage(root, { fsync: false }).create('doc', { rev: 0, h: 'h0', g: 'h0', data: {}, seqs: {} });
    unlinkSync(join(root, 'doc', 'log.jsonl'));
    const l = await new FileStorage(root, { fsync: false, onNotice: () => value() }).load('doc');
    rmSync(top, { recursive: true, force: true });
    result = 'loaded at ' + l!.snapshot.rev;
} else if (place === 'verify' || place === 'the transport\\'s onError') {
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2) });
    if (place === 'verify') {
        const t = await serveWebSocket(hub, { verify: () => value() });
        const ws = new WebSocket('ws://127.0.0.1:' + t.port + '/');
        ws.on('error', () => {});
        result = await new Promise<string>((done) => {
            ws.on('open', () => done('open'));
            ws.on('unexpected-response', (_q: unknown, res: { statusCode: number }) => done('refused ' + res.statusCode));
        });
        await t.close();
    } else {
        const http = createServer();
        await serveWebSocket(hub, { server: http, path: '/ws', onError: () => value() });
        http.emit('upgrade', { url: '/ws', headers: {} }, null, Buffer.alloc(0));
        result = 'told';
    }
} else if (place === 'whenRejected' || place === 'settle' || place === 'unawaited' || place === 'quietly') {
    const P = await import(${JSON.stringify(`${repo}packages/protocol/src/index.ts`)});
    if (place === 'whenRejected') P.whenRejected(value(), () => {});
    if (place === 'settle') void P.settle(() => value());
    if (place === 'unawaited') P.unawaited(() => value());
    if (place === 'quietly') P.quietly(() => value());
    result = 'went on';
} else if (place === 'a session listener' || place === 'editor.load') {
    const { ModelEditor, Session } = await import(${JSON.stringify(`${repo}packages/client/src/index.ts`)});
    const { FakeClock, Net } = await import(${JSON.stringify(`${repo}packages/testkit/src/net.ts`)});
    const { emptyBook } = await import(${JSON.stringify(`${repo}packages/ot/src/index.ts`)});
    class Editor extends ModelEditor {
        load(b: any): any {
            super.load(b);
            if (place === 'editor.load') return value();
        }
    }
    const net = new Net(new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2) }));
    const s = new Session({ unit: 'doc', editor: new Editor(emptyBook()), connect: net.connector('a'), clock: new FakeClock(), random: () => 0.5, newKey: () => 'k1', firstSeq: () => 0 });
    if (place === 'a session listener') s.on('ready', () => value());
    s.start();
    await net.settle();
    result = s.phase;
} else if (place === 'a flush element' || place === 'a captured element') {
    // R13P-B3: the editor hands the value over as an element of what flush returns, or of the captured of what it throws
    const { ModelEditor, Session } = await import(${JSON.stringify(`${repo}packages/client/src/index.ts`)});
    const { FakeClock, Net } = await import(${JSON.stringify(`${repo}packages/testkit/src/net.ts`)});
    const { emptyBook } = await import(${JSON.stringify(`${repo}packages/ot/src/index.ts`)});
    let armed = false;
    class Editor extends ModelEditor {
        flush(final?: boolean): any {
            const out = super.flush(final);
            if (!armed) return out;
            armed = false;
            if (place === 'a flush element') return [value()];
            throw Object.assign(new Error('the editor failed'), { captured: [value()] });
        }
    }
    const net = new Net(new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2) }));
    const s = new Session({ unit: 'doc', editor: new Editor(emptyBook()), connect: net.connector('a'), clock: new FakeClock(), random: () => 0.5, newKey: () => 'k1', firstSeq: () => 0 });
    s.start();
    await net.settle();
    armed = true;
    s.pump();
    await net.settle();
    result = s.phase;
} else if (place === 'the user of authenticate\\'s result') {
    // R13P-B3: the hub reads the member, refuses it (no string), and nothing else ever looks at it
    const got: string[] = [];
    const hub = new Hub({ storage: new MemoryStorage(), create: () => book(1, 2, 2), authenticate: () => ({ user: value(), role: 'writer' }) });
    const peer = hub.accept(sink(got));
    await peer.message(hello);
    result = got.join(',');
} else if (place === 'Sink.send' || place === 'Sink.close') {
    // R13P-B5: what the transport's send and close return
    const got: string[] = [];
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2) });
    const peer = hub.accept({
        send: (raw: string) => {
            got.push(JSON.parse(raw).type);
            return place === 'Sink.send' ? value() : undefined;
        },
        close: () => (place === 'Sink.close' ? value() : undefined),
    } as any);
    await peer.message(place === 'Sink.send' ? hello : 'this is not a frame');
    result = got.join(',');
} else if (place === 'Sink.send throws' || place === 'Sink.close throws') {
    // R14P-A3: the transport throws
    const got: string[] = [];
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2), onError: () => {} });
    const peer = hub.accept({
        send: (raw: string) => {
            got.push(JSON.parse(raw).type);
            if (place === 'Sink.send throws') thrown();
        },
        close: () => (place === 'Sink.close throws' ? thrown() : undefined),
    } as any);
    await peer.message(place === 'Sink.send throws' ? hello : 'this is not a frame');
    result = got.join(',');
} else if (place === 'clientId throws') {
    const got: string[] = [];
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2), onError: () => {}, room: { clientId: () => thrown() } });
    await hub.accept(sink(got)).message(hello);
    result = got.join(',');
} else if (place === 'a room\\'s clientId throws') {
    const { Room } = await import(${JSON.stringify(`${repo}packages/server/src/index.ts`)});
    const got: string[] = [];
    const room = await Room.create('doc', new MemoryStorage(), book(1, 2, 2), { clientId: () => thrown() });
    await room.join({ send: (m: any) => void got.push(m.type), close: () => {} }, JSON.parse(hello), { user: 'u', role: 'writer' });
    result = got.join(',');
} else if (place === 'wire.send throws' || place === 'wire.close throws' || place === 'editor.load throws' || place === 'editor.apply throws') {
    // R14P-A3: the session's connection, or its editor, throws
    const { ModelEditor, Session } = await import(${JSON.stringify(`${repo}packages/client/src/index.ts`)});
    const { FakeClock, Net } = await import(${JSON.stringify(`${repo}packages/testkit/src/net.ts`)});
    const { emptyBook } = await import(${JSON.stringify(`${repo}packages/ot/src/index.ts`)});
    let armed = place !== 'editor.load throws' ? false : true;
    class Editor extends ModelEditor {
        load(b: any): any {
            if (place === 'editor.load throws' && armed) { armed = false; thrown(); }
            return super.load(b);
        }
        apply(ops: any): any {
            if (place === 'editor.apply throws' && armed) { armed = false; thrown(); }
            return super.apply(ops);
        }
    }
    const net = new Net(new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2) }));
    const base = net.connector('a');
    const connect = (h: any) => {
        const w = base(h);
        return {
            send: (raw: string) => {
                if (place === 'wire.send throws' && armed && raw.includes('"submit"')) { armed = false; thrown(); }
                w.send(raw);
            },
            close: () => {
                w.close();
                if (place === 'wire.close throws' && armed) { armed = false; thrown(); }
            },
        };
    };
    const clock = new FakeClock();
    const ed = new Editor(emptyBook());
    const s = new Session({ unit: 'doc', editor: ed, connect: connect as any, clock, random: () => 0.5, newKey: () => 'k1', firstSeq: () => 0 });
    s.start();
    await net.settle();
    armed = true;
    if (place === 'editor.apply throws') {
        const ed2 = new ModelEditor(emptyBook());
        const s2 = new Session({ unit: 'doc', editor: ed2, connect: net.connector('b'), clock, random: () => 0.5, newKey: () => 'k2', firstSeq: () => 0 });
        s2.start();
        await net.settle();
        ed2.local(setCell(0, 0, { c: v('x') }));
        await net.settle();
    } else if (place === 'editor.load throws') {
        // a reload: the welcome after it loads the document again
        armed = true;
    } else {
        ed.local(setCell(0, 0, { c: v('x') }));
        s.pump();
        await net.settle();
        if (place === 'wire.close throws') s.close();
        await net.settle();
    }
    result = s.phase;
} else if (place === 'connect' || place === 'onRefused' || place === 'flush throws' || place === 'the host\\'s crypto') {
    // R16SA-4: the members the session reads by name (05 REQ-P50's memberOf, and what a failure captured)
    const { ModelEditor, Session } = await import(${JSON.stringify(`${repo}packages/client/src/index.ts`)});
    const { FakeClock, Net } = await import(${JSON.stringify(`${repo}packages/testkit/src/net.ts`)});
    const { emptyBook } = await import(${JSON.stringify(`${repo}packages/ot/src/index.ts`)});
    if (place === 'the host\\'s crypto') {
        if (shape.startsWith('a globalThis')) Object.defineProperty(globalThis, 'crypto', { get: () => value(), configurable: true });
        else Object.defineProperty(globalThis, 'crypto', { value: value(), configurable: true });
    }
    let refused: ((r: any) => void) | null = null;
    let armed = false;
    class Editor extends ModelEditor {
        onRefused(cb: (r: any) => void): () => void {
            refused = cb;
            return () => {};
        }
        flush(final?: boolean): any {
            const out = super.flush(final);
            if (!armed) return out;
            armed = false;
            throw value();
        }
    }
    const net = new Net(new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 2, 2) }));
    const connect = place === 'connect' ? () => value() : net.connector('a');
    const s = new Session({ unit: 'doc', editor: new Editor(emptyBook()), connect, clock: new FakeClock(), random: () => 0.5, ...(place === 'the host\\'s crypto' ? {} : { newKey: () => 'k1' }), firstSeq: () => 0 });
    try {
        s.start();
    } catch {
        result = 'start threw';
    }
    if (!result) {
        await net.settle();
        if (place === 'onRefused') refused!(value());
        if (place === 'flush throws') {
            armed = true;
            s.pump();
        }
        await net.settle();
        result = s.phase;
    }
} else if (place.startsWith('storage ') || place === 'authenticate' || place === 'the create option') {
    const mem = new MemoryStorage();
    const storage = {
        load: (u: string) => (place === 'storage load' ? value() : mem.load(u)),
        create: (u: string, x: any) => (place === 'storage create' ? value() : mem.create(u, x)),
        append: (u: string, x: any) => (place === 'storage append' ? value() : mem.append(u, x)),
        saveSnapshot: (u: string, x: any) => (place === 'storage saveSnapshot' ? value() : mem.saveSnapshot(u, x)),
    };
    const got: string[] = [];
    const hub = new Hub({
        anonymousWriters: true,
        storage,
        create: () => (place === 'the create option' ? value() : book(1, 2, 2)),
        ...(place === 'authenticate' ? { authenticate: () => value() } : {}),
        room: { limits: { SNAPSHOT_EVERY: 1 } },
    });
    const peer = hub.accept(sink(got));
    // not awaited: a value that never settles leaves the hello waiting, which is that shape's outcome (LIM-107)
    void peer.message(hello);
    await new Promise((r) => setTimeout(r, 30));
    void peer.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] }));
    result = 'went on';
} else {
    const got: string[] = [];
    const hub = new Hub({
        anonymousWriters: true,
        storage: new MemoryStorage(),
        create: () => book(1, 2, 2),
        ...(place === 'the hub\\'s onError' ? { authenticate: () => { throw new Error('no authentication'); }, onError: () => value() } : {}),
        ...(place === 'clientId' ? { room: { clientId: () => value() } } : {}),
        ...(place === 'onEvent' ? { room: { onEvent: () => value() } } : {}),
    });
    const peer = hub.accept(sink(got));
    await peer.message(hello);
    if (place === 'onEvent') await peer.message(JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [setCell(0, 0, { c: v('x') })] }));
    result = got.join(',');
}
await new Promise((r) => setTimeout(r, 150));
console.log(JSON.stringify({ result, calls }));
process.exit(0);
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.ts'), CHILD);

interface Cell { code: number | null; out: string; err: string }
const run = (shape: string, place: string) => new Promise<Cell>((resolve) => {
    execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts'), shape, place], { timeout: 60_000 }, (e, out, err) => {
        resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out: String(out).trim().split('\n').at(-1) ?? '', err: String(err).split('\n').filter((l) => /Error|rejection/i.test(l)).slice(0, 2).join(' | ').slice(0, 160) });
    });
});
/** every cell, at most three child processes at a time */
async function table(shapes: readonly string[], places: readonly string[] = PLACES): Promise<Map<string, Cell>> {
    const cells = shapes.flatMap((s) => places.map((p) => [s, p] as const));
    const out = new Map<string, Cell>();
    let next = 0;
    const worker = async () => {
        while (next < cells.length) {
            const [s, p] = cells[next++]!;
            out.set(`${p} / ${s}`, await run(s, p));
        }
    };
    await Promise.all([worker(), worker(), worker()]);
    return out;
}
/** what each place's observer leads to when the process goes on */
const EXPECTED: Record<(typeof PLACES)[number] | (typeof THROW_PLACES)[number] | (typeof R16_MEMBERS)[number][0], string> = {
    'connect': 'start threw',
    'onRefused': 'live',
    'flush throws': 'live',
    'the host\'s crypto': 'live',
    'Sink.send throws': 'welcome',
    'Sink.close throws': 'error',
    'clientId throws': 'error',
    'a room\'s clientId throws': 'error',
    'wire.send throws': 'offline',
    'wire.close throws': 'closed',
    'editor.load throws': 'closed',
    'editor.apply throws': 'live',
    'onNotice': 'loaded at 0',
    'verify': 'refused 401',
    'clientId': 'error',
    'the hub\'s onError': 'error',
    'the transport\'s onError': 'told',
    'onEvent': 'welcome,ack',
    'whenRejected': 'went on',
    'settle': 'went on',
    'unawaited': 'went on',
    'quietly': 'went on',
    'a session listener': 'live',
    'editor.load': 'live',
    'storage load': 'went on',
    'storage create': 'went on',
    'storage append': 'went on',
    'storage saveSnapshot': 'went on',
    'authenticate': 'went on',
    'the create option': 'went on',
    'a flush element': 'live',
    'a captured element': 'live',
    'the user of authenticate\'s result': 'error',
    'Sink.send': 'welcome',
    'Sink.close': 'error',
};
const row = (key: string, c: Cell): string => {
    if (c.code !== 0) return `${key}: exit ${c.code}: ${c.err}`;
    const seen = JSON.parse(c.out) as { result: string; calls: number };
    return `${key}: exit 0, ${seen.result}, called ${seen.calls > 0}`;
};
/** THENABLE_OUT: every row of a table, to that file */
const keep = (rows: string[]): void => {
    if (process.env.THENABLE_OUT) appendFileSync(process.env.THENABLE_OUT, `${rows.join('\n')}\n`);
};

describe('R12SB-2 / R12SA-5 / QA2 / REQ-S30: every thenable shape at every observer place, in a child process', () => {
    it('the natural shapes: the process goes on (exit 0) and the observer was called', async () => {
        const got = await table(NATURAL);
        const rows = [...got].map(([k, c]) => row(k, c)).sort();
        keep(rows);
        const want = NATURAL.flatMap((s) => PLACES.map((p) => `${p} / ${s}: exit 0, ${EXPECTED[p]}, called true`)).sort();
        expect(rows.filter((r) => !want.includes(r))).toEqual([]);
        expect(rows).toEqual(want);
    }, 1_800_000);

    it('LIM-113: a Proxy of a rejected promise, and a rejected promise whose species constructor throws (as the value, or made by its then), end the process with their own rejection', async () => {
        const got = await table(LIMITED);
        const rows = [...got].map(([k, c]) => `${k}: exit ${c.code}${c.code === 0 ? '' : /the logging service is down/.test(c.err) ? ', its own rejection' : `: ${c.err}`}`).sort();
        keep(rows);
        const want = LIMITED.flatMap((s) => PLACES.map((p) => `${p} / ${s}: exit 1, its own rejection`)).sort();
        expect(rows.filter((r) => !want.includes(r))).toEqual([]);
        expect(rows).toEqual(want);
    }, 1_800_000);
});

describe('R14P-A3 / 05 REQ-P62, REQ-P59: what code from outside throws, where it throws, in a child process', () => {
    it('a thrown rejected promise (and any thrown thenable) leaves the process running (exit 0) at each of the eight places', async () => {
        const got = await table(THROWN, THROW_PLACES);
        const rows = [...got].map(([k, c]) => row(k, c)).sort();
        keep(rows);
        const want = THROWN.flatMap((s) => THROW_PLACES.map((p) => `${p} / ${s}: exit 0, ${EXPECTED[p]}, called true`)).sort();
        expect(rows.filter((r) => !want.includes(r))).toEqual([]);
        expect(rows).toEqual(want);
    }, 1_800_000);

    it('LIM-113: the values of (a) and (b) thrown end the process with their own rejection, there as anywhere', async () => {
        const got = await table(THROWN_LIMITED, THROW_PLACES);
        const rows = [...got].map(([k, c]) => `${k}: exit ${c.code}${c.code === 0 ? '' : /the logging service is down/.test(c.err) ? ', its own rejection' : `: ${c.err}`}`).sort();
        keep(rows);
        const want = THROWN_LIMITED.flatMap((s) => THROW_PLACES.map((p) => `${p} / ${s}: exit 1, its own rejection`)).sort();
        expect(rows.filter((r) => !want.includes(r))).toEqual([]);
        expect(rows).toEqual(want);
    }, 1_800_000);
});

describe('R16SA-4 / 05 REQ-P57, REQ-P50: a member the code reads by name and drops, made by a getter, in a child process', () => {
    const outcome = (k: string, c: Cell): string => (k in R16_WALKED ? `${k}: exit ${c.code}${c.code === 0 ? '' : /the logging service is down/.test(c.err) ? ', its own rejection' : `: ${c.err}`}` : row(k, c));
    const wanted = (k: string, p: keyof typeof EXPECTED): string => (k in R16_WALKED ? `${k}: exit 1, its own rejection` : `${k}: exit 0, ${EXPECTED[p]}, called true`);

    it('at the 23 places: the getter for then, and for a reason\'s message and reload; the process goes on, except where the value is walked (LIM-113 (d))', async () => {
        const got = await table(R16_NATURAL);
        const rows = [...got].map(([k, c]) => outcome(k, c)).sort();
        keep(rows);
        const want = R16_NATURAL.flatMap((s) => PLACES.map((p) => wanted(`${p} / ${s}`, p))).sort();
        expect(rows.filter((r) => !want.includes(r))).toEqual([]);
        expect(rows).toEqual(want);
    }, 1_800_000);

    it('at the eight places that catch a throw: an Error whose message is such a getter; the process goes on', async () => {
        const got = await table(R16_THROWN, THROW_PLACES);
        const rows = [...got].map(([k, c]) => row(k, c)).sort();
        keep(rows);
        const want = R16_THROWN.flatMap((s) => THROW_PLACES.map((p) => `${p} / ${s}: exit 0, ${EXPECTED[p]}, called true`)).sort();
        expect(rows.filter((r) => !want.includes(r))).toEqual([]);
        expect(rows).toEqual(want);
    }, 1_800_000);

    it('every other member read by name (an identity, a Wire, a refusal, a failure\'s captured, the host\'s crypto): the process goes on', async () => {
        const rows: string[] = [];
        let next = 0;
        const worker = async () => {
            while (next < R16_MEMBERS.length) {
                const [p, s] = R16_MEMBERS[next++]!;
                rows.push(row(`${p} / ${s}`, await run(s, p)));
            }
        };
        await Promise.all([worker(), worker(), worker()]);
        rows.sort();
        keep(rows);
        const want = R16_MEMBERS.map(([p, s]) => `${p} / ${s}: exit 0, ${EXPECTED[p]}, called true`).sort();
        expect(rows.filter((r) => !want.includes(r))).toEqual([]);
        expect(rows).toEqual(want);
    }, 1_800_000);
});

describe('R12SB-6 (H6) / REQ-S30: a thenable\'s then is read once and called once', () => {
    it('a then that is a getter is read once, and what it gave is called once, with two functions', async () => {
        const { handleRejection } = await import('../src/room');
        let reads = 0;
        const seen: unknown[][] = [];
        const x = {
            get then() {
                reads++;
                return function (this: unknown, ...a: unknown[]) {
                    seen.push(a);
                };
            },
        };
        handleRejection(x, () => {});
        expect([reads, seen.length, typeof seen[0]?.[0], typeof seen[0]?.[1]]).toEqual([1, 1, 'function', 'function']);
    });

    it('a getter that gives a function the first time and something else after is not read again, and what it gave is called once', async () => {
        const { handleRejection } = await import('../src/room');
        let reads = 0;
        let calls = 0;
        const x = {
            get then() {
                reads++;
                return reads === 1 ? () => void calls++ : 5;
            },
        };
        expect(() => handleRejection(x, () => {})).not.toThrow();
        expect([reads, calls]).toEqual([1, 1]);
    });

    it('a then that calls back twice, or rejects after it fulfilled, reports at most once (the first settlement counts)', async () => {
        const { handleRejection } = await import('../src/room');
        const reported: unknown[] = [];
        handleRejection({ then: (ok: (v: unknown) => void, no: (e: unknown) => void) => { no('first'); no('second'); ok(1); } }, (e) => void reported.push(e));
        handleRejection({ then: (ok: (v: unknown) => void, no: (e: unknown) => void) => { ok(1); no('after'); } }, (e) => void reported.push(e));
        await new Promise((r) => setTimeout(r, 20));
        expect(reported).toEqual(['first']);
    });
});
