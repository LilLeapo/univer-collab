/**
 * The wrap-up tidy of the protocol (docs/reviews/2026-12-14-wrapup-triage-server.md), the protocol package, point tests for
 * R24P-B2: four of reviewer B's one-line mutants of `protocol/src/index.ts` survived the project's tests although the code is
 * right; B's `b7`, `b8 36`, `b8 20b` and `b6` kill them, ported here.
 *
 * - `entryFault` (06 REQ-S73): a stored entry that is no object (null, undefined, a number, a string, an array, true) is a
 *   fault "it is …", not a throw out of the checker and not "rev is undefined".
 * - `shownValue` (05 REQ-P53): a string of exactly 40 characters is shown in full, one of 41 by its length.
 * - `nestsDeeperThan` with a budget (05 REQ-P30): an array pushes its elements, not one more; `[[[[1]]]]` is deeper than 3
 *   within a budget of 5 values.
 * - `readText` (05 REQ-P58 point 3): the second reading takes a plain space inside a string for what it is. It reads only a
 *   text the engine misread, so the test runs in a child process that builds LIM-46's shape first (as protocol.r13's does);
 *   the shape never exists in this process.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { entryFault, nestsDeeperThan, shownValue } from '../src/index';

describe('tidy, R24P-B2: entryFault on an entry that is no object (06 REQ-S73; reviewer B\'s b7)', () => {
    const rows: [string, unknown, string][] = [
        ['null', null, 'it is null'],
        ['undefined', undefined, 'it is undefined'],
        ['a number', 5, 'it is 5'],
        ['a string', 'x', 'it is "x"'],
        ['an array', [], 'it is []'],
        ['true', true, 'it is true'],
    ];
    for (const [name, e, want] of rows)
        it(`${name}: a fault, not a throw`, () => {
            expect(entryFault(e)).toBe(want);
        });
});

describe('tidy, R24P-B2: shownValue\'s 40 characters (05 REQ-P53; reviewer B\'s b8 36)', () => {
    it('40 characters in full, 41 by their length', () => {
        expect(shownValue('x'.repeat(40))).toBe(JSON.stringify('x'.repeat(40)));
        expect(shownValue('x'.repeat(41))).toBe('a string of 41 characters');
    });
});

describe('tidy, R24P-B2: nestsDeeperThan within a budget (05 REQ-P30; reviewer B\'s b8 20b)', () => {
    it('[[[[1]]]] (5 values) is deeper than 3 within a budget of 5; [[[1]]] is not', () => {
        expect(nestsDeeperThan([[[[1]]]], 3, 5)).toBe(true);
        expect(nestsDeeperThan([[[[1]]]], 3)).toBe(true);
        expect(nestsDeeperThan([[[1]]], 3, 4)).toBe(false);
    });
});

const dir = mkdtempSync(join(tmpdir(), 'univer-collab-protocol-tidy-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
/**
 * reviewer B's b6: a child process that builds LIM-46's shape first, then reads objects with an escaped key and a string value
 * holding spaces, at every position, by `parseWritten` and as presence frames
 */
const CHILD = `
const P = await import(${JSON.stringify(`${repo}packages/protocol/src/index.ts`)});
const host = JSON.parse('{"a":0,"\\\\\\\\":0}');
if (Object.keys(host).join() !== 'a,\\\\') throw new Error('not poisoned as expected');
const keys = ['\\n', '\\t', '"', '\\u0001'];
let tried = 0, misread = 0;
const wrong = [];
for (let size = 1; size <= 5; size++) for (let at = 0; at < size; at++) for (const k of keys) for (const v of ['x y', ' ', 'a b c d', 'café é']) {
    const o = {};
    for (let i = 0; i < size; i++) o[i === at ? k : String.fromCharCode(97 + i)] = i === (at + 1) % size ? v : i;
    const text = JSON.stringify({ cursor: o });
    tried++;
    if (JSON.stringify(JSON.parse(text)) !== text) misread++;
    const r = P.parseWritten(text);
    if (!('value' in r) || JSON.stringify(r.value) !== text) wrong.push('parseWritten ' + JSON.stringify(text) + ' ' + ('fault' in r ? r.fault : 'differs'));
    const m = P.parseClientMessage(JSON.stringify({ type: 'presence', state: { cursor: o } }), 1 << 20);
    if (!m.ok || JSON.stringify(m.msg.state) !== text) wrong.push('frame ' + JSON.stringify(text) + ' ' + (m.ok ? 'misread' : m.error));
}
console.log(JSON.stringify({ tried, misread, wrong: wrong.length, first: wrong.slice(0, 2), host: Object.keys(host).length }));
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

describe('tidy, R24P-B2 / REQ-P58 point 3: the second reading and a space in a string (reviewer B\'s b6, in a child process)', () => {
    it('every text the engine misread, with spaces in a string value, is read back as written by parseWritten and as a frame', async () => {
        const out = await new Promise<string>((resolve, reject) => {
            execFile(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import', join(dir, 'hooks.mjs'), join(dir, 'child.ts')], { timeout: 120_000 }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr).slice(0, 600))) : resolve(String(stdout))));
        });
        const r = JSON.parse(out.trim().split('\n').at(-1)!) as { tried: number; misread: number; wrong: number; first: string[] };
        expect(r.tried).toBe(240);
        // the texts that reached the second reading: without them the test would read nothing
        expect(r.misread).toBeGreaterThan(0);
        expect(r.first).toEqual([]);
        expect(r.wrong).toBe(0);
    }, 120_000);
});
