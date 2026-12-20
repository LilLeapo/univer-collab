/**
 * Round 13 of the protocol review, the protocol package (record docs/reviews/2026-12-10-r13-triage-protocol.md):
 * - R14SA-3 (05 REQ-P59): a promise handed over by a thenable's callback after the first, or as the reason of a failure,
 *   or thrown into `attempt`, gets a handler that does nothing; its own `then` is never read. The table of every shape at
 *   every place is `server/test/thenable.r12.test.ts`; here the rule's own properties, and the storage reviewer B's H14 and
 *   H16 of round 13 written against today's rule.
 * - R13P-B1 (05 REQ-P58): `parseWritten`, and what `parseJson` does with a frame the engine misread, in a child process of
 *   their own (LIM-46's defect poisons the process). Round 14 (R14P-B3, reviewer B's K-P13 and K-P14): there also numbers
 *   with an exponent and with a sign, read by the second reading.
 * - R13P-A4 (05 REQ-P61): what `shownValue` and `reasonOf` cost on built-in values: typed arrays, Buffers, objects with
 *   many keys, many non-enumerable ones, shared.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { attempt, parseClientMessage, parseWritten, reasonOf, SHOWN_VISITS, shownValue, whenRejected } from '../src/index';

const later = () => new Promise((r) => setTimeout(r, 5));
/** the rejections nobody handled while `run` ran (and a few turns after) */
async function unhandled(run: () => unknown): Promise<unknown[]> {
    const seen: unknown[] = [];
    const on = (e: unknown) => void seen.push(e);
    process.on('unhandledRejection', on);
    try {
        run();
        for (let i = 0; i < 4; i++) await later();
    } finally {
        process.off('unhandledRejection', on);
    }
    return seen;
}
const e = new Error('the logging service is down');

describe('R14SA-3 / REQ-P59: a promise nobody awaits gets a handler, its then never read', () => {
    it('attempt: a function that throws a rejected promise', async () => {
        let caught: unknown;
        expect(
            await unhandled(() => {
                const r = attempt(() => {
                    throw Promise.reject(e);
                });
                caught = 'error' in r ? r.error : null;
            })
        ).toEqual([]);
        expect(caught).toBeInstanceOf(Promise);
    });

    const shapes: [string, () => unknown][] = [
        ['fulfils, then fulfils again with a rejected promise', () => ({ then(ok: (v: unknown) => void) { ok('x'); ok(Promise.reject(e)); } })],
        ['rejects, then fulfils with a rejected promise', () => ({ then(ok: (v: unknown) => void, no: (r: unknown) => void) { no(e); ok(Promise.reject(e)); } })],
        ['rejects with a rejected promise as the reason', () => ({ then(_: unknown, no: (r: unknown) => void) { no(Promise.reject(e)); } })],
        ['an async function that throws a rejected promise', () => (async () => { throw Promise.reject(e); })()],
        ['then throws a rejected promise', () => ({ then() { throw Promise.reject(e); } })],
        ['a getter for then that throws a rejected promise', () => ({ get then() { throw Promise.reject(e); } })],
        ['a native promise rejected with a rejected promise', () => Promise.reject(Promise.reject(e))],
    ];
    for (const [name, make] of shapes) {
        it(`whenRejected: ${name}`, async () => {
            const told: unknown[] = [];
            expect(await unhandled(() => whenRejected(make(), (r) => void told.push(r)))).toEqual([]);
            // the first settlement counts (a reason, or none when it fulfilled first)
            expect(told.length).toBeLessThanOrEqual(1);
        });
    }

    it("H14 (storage reviewer B, round 13): a native promise's own then is never read, its rejection is told once", async () => {
        let reads = 0;
        const p = Promise.reject(e);
        Object.defineProperty(p, 'then', {
            get() {
                reads++;
                return Promise.prototype.then;
            },
        });
        const told: unknown[] = [];
        whenRejected(p, (r) => void told.push(r));
        await later();
        expect([reads, told]).toEqual([0, [e]]);
    });

    it('H16 (storage reviewer B, round 13): only the first callback counts: what a fulfil after a reject hands over is not followed (its then is never read)', async () => {
        let reads = 0;
        const after = {
            get then() {
                reads++;
                return (_: unknown, no: (r: unknown) => void) => no(new Error('second'));
            },
        };
        const told: unknown[] = [];
        whenRejected({ then: (ok: (v: unknown) => void, no: (r: unknown) => void) => { no('first'); ok(after); } }, (r) => void told.push(r));
        await later();
        expect([reads, told]).toEqual([0, ['first']]);
    });

    it('a promise handed over after the first callback is given a handler without its own then being read', async () => {
        let reads = 0;
        const p = Promise.reject(e);
        Object.defineProperty(p, 'then', {
            get() {
                reads++;
                return Promise.prototype.then;
            },
        });
        expect(await unhandled(() => whenRejected({ then: (ok: (v: unknown) => void) => { ok(1); ok(p); } }))).toEqual([]);
        expect(reads).toBe(0);
    });
});

describe('R13P-B1 / REQ-P58: parseWritten in a process nobody poisoned', () => {
    it('reads what JSON.stringify wrote, escapes in values and keys alike', () => {
        for (const v of [{ a: 'x\ny"z\\' }, { 'a\tb': [1, { '"': null }] }, [true, false, null, -1.5e-7, 'é\u0001'], 'just a string', 12]) {
            const text = JSON.stringify(v);
            expect(parseWritten(text)).toEqual({ value: v });
        }
    });

    it('refuses a text with an escape that JSON.stringify did not write, and what is no JSON', () => {
        for (const text of ['{"a": "\\n"}', '{"\\u0061":1}', '{"a":"\\u0041"}']) {
            const r = parseWritten(text);
            expect('fault' in r ? r.fault : r).toMatch(/^is not read back as written/);
        }
        expect('fault' in parseWritten('{"a":')).toBe(true);
        // without an escape, any JSON (REQ-P28 asks nothing of it)
        expect(parseWritten('{ "a" : 1 }')).toEqual({ value: { a: 1 } });
    });

    it('a key with a backslash is refused before the text is read (the scan of REQ-P29), wherever it is', () => {
        for (const text of ['{"\\\\":1}', '{"a":{"b\\\\c":1}}', '[{"\\u005c":0}]', '{"\\u005C":0}']) expect(parseWritten(text)).toEqual({ fault: 'has a key with a backslash (02 REQ-M41)' });
        // in a value it is no key
        expect(parseWritten('{"a":"\\\\"}')).toEqual({ value: { a: '\\' } });
    });
});

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-protocol-r13-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
/**
 * A child process that builds LIM-46's shape first (the host's own JSON.parse of a key that is a backslash), then reads
 * texts with escaped keys at every position of objects of every size up to 6 members, by `parseWritten` and, as frames,
 * by `parseClientMessage`, and with a member `__proto__` by `parseWritten`: what comes back must be what was written. With UC_SWAP_DIR holding `protocol.ts`, the old
 * code (no parseWritten: JSON.parse alone).
 */
const CHILD = `
import { existsSync } from 'node:fs';
const swap = process.env.UC_SWAP_DIR;
const P = await import(swap && existsSync(swap + '/protocol.ts') ? swap + '/protocol.ts' : ${JSON.stringify(`${repo}packages/protocol/src/index.ts`)});
const host = JSON.parse('{"a":0,"\\\\\\\\":0}');
if (Object.keys(host).join() !== 'a,\\\\') throw new Error('not poisoned as expected');
const keys = ['\\n', '\\t', '"', '\\u0001', 'é\\n', '\\b\\f'];
let tried = 0;
const wrong: string[] = [];
for (let size = 1; size <= 6; size++) {
    for (let at = 0; at < size; at++) {
        for (const k of keys) {
            const o: Record<string, unknown> = {};
            for (let i = 0; i < size; i++) o[i === at ? k : String.fromCharCode(97 + i)] = i;
            const state = { cursor: o };
            const text = JSON.stringify(state);
            tried++;
            const read = P.parseWritten ? P.parseWritten(text) : { value: JSON.parse(text) };
            if (!('value' in read) || JSON.stringify(read.value) !== text) wrong.push('parseWritten ' + JSON.stringify(text));
            const frame = JSON.stringify({ type: 'presence', state });
            const m = P.parseClientMessage(frame, 1 << 20);
            if (!m.ok || JSON.stringify(m.msg.state) !== text) wrong.push('parseClientMessage ' + JSON.stringify(frame) + ' ' + (m.ok ? 'misread' : m.error));
        }
    }
}
// a member __proto__ (JSON.parse makes it an own member, and so must the second reading); in the value of the misread key
// and in a sibling, as the engine reads an object with a member __proto__ right (the text would not be read again)
for (const k of keys) {
    const p: Record<string, unknown> = {};
    Object.defineProperty(p, '__proto__', { value: { x: 1 }, writable: true, enumerable: true, configurable: true });
    const text = JSON.stringify({ cursor: { a: 0, [k]: p }, p });
    tried++;
    const read = P.parseWritten ? P.parseWritten(text) : { value: JSON.parse(text) };
    if (!('value' in read) || JSON.stringify(read.value) !== text) wrong.push('parseWritten ' + JSON.stringify(text));
}
// round 14 (reviewer B's K-P13, K-P14, R14P-B3): numbers with an exponent and with a sign, as JSON.stringify writes them,
// in texts the engine misreads here, so that the second reading (readText) is the one that reads them
let numbers = 0;
for (const k of keys) {
    const text = JSON.stringify({ a: 0, [k]: [1e21, 5e-7, -3, -0.5, -1e-7, 0, 12, 1.5e300, -2.5e-300] });
    if (JSON.stringify(JSON.parse(text)) === text) continue;
    numbers++;
    const read = P.parseWritten ? P.parseWritten(text) : { value: JSON.parse(text) };
    if (!('value' in read) || JSON.stringify(read.value) !== text) wrong.push('parseWritten ' + JSON.stringify(text));
}
// round 16 (the helper's G08 note): the host object is used to the end, so that no collection takes it, and the shape with
// it, before the texts are read (the engine would then read them right, and the test would quietly be weaker)
console.log(JSON.stringify({ tried, numbers, wrong: wrong.length, first: wrong.slice(0, 3), host: Object.keys(host).length }));
process.exit(0);
`;
const HOOKS = `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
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
    // UC_MUTANT, as the vitest plugin applies it
    load(url, ctx, next) {
        const r = next(url, ctx);
        const m = process.env.UC_MUTANT ? JSON.parse(process.env.UC_MUTANT) : null;
        if (!m || !url.endsWith(m.file)) return r;
        const code = String(r.source);
        if (!code.includes(m.find)) throw new Error('mutant: text not found in ' + m.file);
        return { ...r, source: code.replace(m.find, m.replace) };
    },
});
`;
writeFileSync(join(dir, 'hooks.mjs'), HOOKS);
writeFileSync(join(dir, 'child.ts'), CHILD);

describe('R13P-B1 / REQ-P58: in a process where something built LIM-46\'s shape', () => {
    it('parseWritten and the frame parser read every escaped key as written (both read again what the engine misread)', async () => {
        const out = await new Promise<string>((resolve, reject) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts')], { timeout: 120_000 }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr).slice(0, 600))) : resolve(String(stdout))));
        });
        const r = JSON.parse(out.trim().split('\n').at(-1)!) as { tried: number; numbers: number; wrong: number; first: string[] };
        expect(r.tried).toBe(132);
        // K-P13, K-P14: the texts with numbers that reached the second reading
        expect(r.numbers).toBeGreaterThan(0);
        expect(r.first).toEqual([]);
        expect(r.wrong).toBe(0);
    }, 120_000);
});

/** the least thread CPU of three runs, in ms */
const cpuMs = (f: () => unknown): number => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
        const u0 = process.threadCpuUsage();
        f();
        const u = process.threadCpuUsage(u0);
        best = Math.min(best, (u.user + u.system) / 1000);
    }
    return best;
};

describe('R13P-A4 / REQ-P61: the work of naming a value is bounded, not only the visits', () => {
    const typed = new Uint8Array(10_000_000);
    const buf = Buffer.alloc(50_000_000, 0x61);
    const hidden: Record<string, number> = {};
    for (let i = 0; i < 100_000; i++) Object.defineProperty(hidden, `k${i}`, { value: 0, enumerable: false });
    const hiddenRefs = new Array<unknown>(200).fill(hidden);
    const rows: [string, () => unknown, string | RegExp][] = [
        ['shownValue(Uint8Array(10^7))', () => shownValue(typed), 'a Uint8Array of 10000000 elements'],
        ['shownValue(Buffer of 5*10^7 bytes)', () => shownValue(buf), 'a Uint8Array of 50000000 elements'],
        ['shownValue({ a: Uint8Array(10^7) })', () => shownValue({ a: typed }), '{"a":"a Uint8Array of 10000000 elements"}'],
        ['shownValue(DataView)', () => shownValue(new DataView(new ArrayBuffer(8))), 'a DataView'],
        ['reasonOf(Uint8Array(10^7))', () => reasonOf(typed), 'a Uint8Array of 10000000 elements'],
        ['reasonOf(Buffer of 5*10^7 bytes)', () => reasonOf(buf), 'a Uint8Array of 50000000 elements'],
        ['reasonOf(Error whose message is a Uint8Array(10^7))', () => reasonOf(Object.assign(new Error('x'), { message: typed })), 'a Uint8Array of 10000000 elements'],
        ['shownValue(object with 10^5 non-enumerable own keys)', () => shownValue(hidden), '{}'],
        ['shownValue(array of 200 references to that object)', () => shownValue(hiddenRefs), /^\[\{\},\{\},.*…$/],
        ['reasonOf(the same array)', () => reasonOf(hiddenRefs), /^\[\{\},\{\},.*…$/],
        ['shownValue(1 000 references to one object of 3 members)', () => shownValue(new Array(1000).fill({ a: 1, b: 2, c: 3 })), 'an array'],
    ];
    for (const [name, f, want] of rows) {
        it(`${name}: ${typeof want === 'string' ? want : 'its first 80 characters'}, under 5 ms of this thread's CPU`, () => {
            const got = f();
            if (typeof want === 'string') expect(got).toBe(want);
            else expect(got).toMatch(want);
            expect(cpuMs(f)).toBeLessThan(5);
        });
    }

    it('an object of many own keys costs one listing of its keys (10 LIM-115), not more, whatever refers to it how often', () => {
        const many: Record<string, number> = {};
        for (let i = 0; i < 1_000_000; i++) many[i] = 0;
        const listing = cpuMs(() => Object.getOwnPropertyNames(many));
        expect(shownValue(many)).toBe('an object');
        expect(shownValue(new Array(200).fill(many))).toBe('an array');
        expect(cpuMs(() => shownValue(new Array(200).fill(many)))).toBeLessThan(2 * listing + 5);
    });

    it('what is written is what it was: members, toJSON, cycles, getters read once, SHOWN_VISITS', () => {
        expect(shownValue({ a: 1, b: [1, 'x'] })).toBe('{"a":1,"b":[1,"x"]}');
        expect(shownValue({ d: new Date(0) })).toBe('{"d":"1970-01-01T00:00:00.000Z"}');
        const cyc: Record<string, unknown> = { a: 1 };
        cyc.self = cyc;
        expect(shownValue(cyc)).toBe('an object');
        const shared = { x: 1 };
        expect(shownValue([shared, shared])).toBe('[{"x":1},{"x":1}]');
        let reads = 0;
        // round 15 (R16SA-4, 05 REQ-P57): a getter is named, not called (it was read once, and what it made was dropped)
        expect(shownValue({ get g() { return ++reads; } })).toBe('{"g":"a getter"}');
        expect(reads).toBe(0);
        expect(shownValue(Object.fromEntries(Array.from({ length: SHOWN_VISITS + 1 }, (_, i) => [`k${i}`, 0])))).toBe('an object');
        expect(shownValue({ ['__proto__']: 1 } as unknown)).toBe('{"__proto__":1}');
        expect(shownValue(JSON.parse('{"__proto__":1}'))).toBe('{"__proto__":1}');
    });

    it('of an object or an array with more members than SHOWN_VISITS, no member is read (the listing counts first)', () => {
        let reads = 0;
        const getters: Record<string, unknown> = {};
        for (let i = 0; i <= SHOWN_VISITS; i++) Object.defineProperty(getters, `k${i}`, { get: () => ++reads, enumerable: true });
        expect(shownValue(getters)).toBe('an object');
        expect(shownValue({ a: getters })).toBe('an object');
        const elements = new Array<unknown>(SHOWN_VISITS + 1).fill(0);
        for (let i = 0; i <= SHOWN_VISITS; i++) Object.defineProperty(elements, i, { get: () => ++reads });
        expect(shownValue(elements)).toBe('an array');
        expect(reads).toBe(0);
    });

    it('every reference is a visit (05 REQ-P56): a value of few objects that refer to each other 2 047 times in all is named by its kind', () => {
        // ten levels of [x, x]: 20 elements listed, keys of one character (2 046 written), 2 047 visits
        let dag: unknown = 0;
        for (let i = 0; i < 10; i++) dag = [dag, dag];
        expect(shownValue(dag)).toBe('an array');
        expect(shownValue([[0, 0], [0, 0]])).toBe('[[0,0],[0,0]]');
    });
});
