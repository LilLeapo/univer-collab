/**
 * Round 13 of the protocol review, R13P-B1 (05 REQ-P58; record docs/reviews/2026-12-10-r13-triage-protocol.md): every
 * text-to-object read of the code the protocol layer owns keeps LIM-46 out by one of the rules REQ-P28 and REQ-P29 hold for
 * frames: keys with a backslash are looked for before the text is read, and what was read is compared with its text (and
 * read again member by member when the engine misread it). Since round 12 the session's intake parsed every operation
 * the editor handed over by neither rule (R13P-B1); this counts the reads, as `purity.test.ts` counts catch blocks, so a
 * new one fails here until it goes through a sanctioned reader:
 *
 * - `parseJson` (frames: `parseClientMessage`, `parseServerMessage`) and `parseWritten` (texts this process wrote), in the
 *   protocol package, are the only places that call `JSON.parse`, and the only callers of `readText`, the reader that
 *   builds each object member by member;
 * - nothing else reads text into objects (`eval`, `Function`, `structuredClone`, a `.json()` body, a deserializer, or
 *   `JSON` itself taken apart: `JSON['parse']`, `const { parse } = JSON`).
 *
 * The reads in code the protocol layer does not own are listed in the record (the transform package, the storage, the
 * test kit's corpus and headless editor).
 *
 * Round 14 (B's doubt QB2, its mutant A1; 05 REQ-P58): the patterns did not see `JSON` handed on as a value
 * (`Reflect.get(JSON, 'parse')`, `f(JSON)`) or taken by name (`globalThis['JSON']`, `globalThis.JSON`). The files are now
 * also read as syntax: every `JSON` is the object of `.stringify`, or of `.parse` in the two readers; no property is named
 * `JSON`, and no string is `'JSON'`. A name computed at run time (`'JS' + 'ON'`) is still not seen: this is a review aid
 * that makes a new read visible, not a proof.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** PARSE_AUDIT_ROOT: another copy of the files to audit (the fix's `orig/`: the code before it) */
const ROOT = process.env.PARSE_AUDIT_ROOT ?? fileURLToPath(new URL('../../..', import.meta.url));

/** UC_MUTANT, as the vitest plugin applies it to a module, applied to the text audited here (this test reads no module) */
const MUTANT = process.env.UC_MUTANT ? (JSON.parse(process.env.UC_MUTANT) as { file: string; find: string; replace: string }) : null;
function source(file: string): string {
    const src = readFileSync(join(ROOT, file), 'utf8');
    if (!MUTANT || MUTANT.file !== file) return src;
    if (!src.includes(MUTANT.find)) throw new Error(`mutant: text not found in ${file}`);
    return src.replace(MUTANT.find, MUTANT.replace);
}

/** the files of the protocol layer (09 §5.2's scope of the protocol review), read as code */
const FILES = [
    'packages/protocol/src/index.ts',
    'packages/server/src/room.ts',
    'packages/server/src/hub.ts',
    'packages/server/src/identity.ts',
    'packages/client/src/session.ts',
    'packages/client/src/editor.ts',
    'packages/client/src/ws.ts',
    'packages/testkit/src/sim.ts',
    'packages/testkit/src/net.ts',
    'packages/testkit/src/check.ts',
    'packages/testkit/src/storages.ts',
];

/** the source without its comments (a `//` inside a string or a regular expression literal of these files is not one) */
function code(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** `JSON` used for anything but writing; `readText` called (not declared) */
const JSON_READS = /\bJSON\s*\??\.\s*(?!stringify\b)\w+|\bJSON\s*\??\.?\s*\[|=\s*JSON\b(?!\s*\??\.)|(?<!function\s+)\breadText\s*\(/g;
/** other ways to make objects of text */
const OTHER_READS = /\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\bstructuredClone\s*\(|\.json\s*\(|\bdeserialize\s*\(|\bv8\b/g;

/** where in `src` the body of `function name(` is: from its declaration to the first line that is only `}` */
function body(src: string, name: string): [number, number] {
    const from = src.search(new RegExp(`\\bfunction ${name}\\(`));
    expect(from, `function ${name} is there`).toBeGreaterThanOrEqual(0);
    const to = src.indexOf('\n}\n', from);
    return [from, to];
}

describe('R13P-B1 / 05 REQ-P58: every text-to-object read keeps LIM-46 out', () => {
    it('the patterns find what they are for (and only that)', () => {
        const found = (s: string) => [...code(s).matchAll(JSON_READS)].map((m) => m[0].replace(/\s+/g, ''));
        expect(found('const a = JSON.parse(t); const b = JSON . parse(t); const c = JSON["parse"](t); const d = JSON?.parse(t); f(JSON[\'parse\'](t));')).toEqual(['JSON.parse', 'JSON.parse', '=JSON', 'JSON?.parse', 'JSON[']);
        expect(found('const { parse } = JSON; const p = JSON; JSON.rawJSON(x);')).toEqual(['=JSON', '=JSON', 'JSON.rawJSON']);
        expect(found('const t = JSON.stringify(x); // JSON.parse(t)\n/* JSON.parse */ const m = "not JSON"; readText(t);')).toEqual(['readText(']);
        expect(found('function readText(text: string) {}')).toEqual([]);
        expect([...code('eval(s); new Function(s); structuredClone(v); await r.json(); v8.deserialize(b);').matchAll(OTHER_READS)].length).toBe(6);
    });

    it('JSON.parse and readText are called only in parseJson and parseWritten', () => {
        for (const file of FILES) {
            const src = code(source(file));
            const at = [...src.matchAll(JSON_READS)];
            if (file !== 'packages/protocol/src/index.ts') {
                expect(
                    at.map((m) => m[0]),
                    `${file}: a text-to-object read; read texts through parseWritten (05 REQ-P58) or frames through the parsers`
                ).toEqual([]);
                continue;
            }
            const allowed = [body(src, 'parseJson'), body(src, 'parseWritten')];
            const outside = at.filter((m) => !allowed.some(([from, to]) => m.index! > from && m.index! < to)).map((m) => m[0]);
            expect(outside, `${file}: a text-to-object read outside parseJson and parseWritten`).toEqual([]);
            // one JSON.parse and one readText in each
            for (const [from, to] of allowed) expect(at.filter((m) => m.index! > from && m.index! < to).map((m) => m[0].replace(/\s+/g, ''))).toEqual(['JSON.parse', 'readText(']);
        }
    });

    it('nothing else makes objects of text in these files', () => {
        for (const file of FILES) {
            const src = code(source(file));
            expect([...src.matchAll(OTHER_READS)].map((m) => m[0]), file).toEqual([]);
        }
    });

    it('the readers keep their rules: keys looked for first, the result compared with its text, read again when misread', () => {
        const src = code(source('packages/protocol/src/index.ts'));
        for (const name of ['parseJson', 'parseWritten']) {
            const [from, to] = body(src, name);
            const b = src.slice(from, to);
            const keys = b.indexOf('hasKeyWithBackslash(');
            const parse = b.indexOf('JSON.parse(');
            expect(keys, `${name}: keys are looked for (REQ-P29)`).toBeGreaterThan(0);
            expect(keys, `${name}: before the text is read`).toBeLessThan(parse);
            expect(b.indexOf('JSON.stringify(', parse), `${name}: what was read is compared with its text (REQ-P28)`).toBeGreaterThan(parse);
            expect(b.indexOf('readText(', parse), `${name}: and read again when the engine misread it`).toBeGreaterThan(parse);
        }
    });
});

describe('QB2 (round 14) / 05 REQ-P58, 10 LIM-137: JSON is never handed on or taken by name (a name computed at run time is not seen)', () => {
    /** each use of `JSON` that is not `JSON.stringify` (or `JSON.parse` inside one of `allowed`), by syntax */
    const uses = (file: string, text: string, allowed: string[] = []): string[] => {
        const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const out: string[] = [];
        const inside = (n: ts.Node): string | undefined => {
            for (let p: ts.Node | undefined = n.parent; p; p = p.parent) if (ts.isFunctionDeclaration(p) && p.name) return p.name.text;
            return undefined;
        };
        const visit = (n: ts.Node): void => {
            const at = () => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${n.parent.getText().slice(0, 60)}`;
            if (ts.isIdentifier(n) && n.text === 'JSON') {
                const p = n.parent;
                const member = ts.isPropertyAccessExpression(p) && p.expression === n ? p.name.text : null;
                const ok = member === 'stringify' || (member === 'parse' && allowed.includes(inside(n) ?? ''));
                if (!ok) out.push(at());
            } else if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text === 'JSON') out.push(at());
            ts.forEachChild(n, visit);
        };
        visit(sf);
        return out;
    };

    it('the check sees the shapes the patterns did not', () => {
        const found = (t: string) => uses('x.ts', t).length;
        expect([found("Reflect.get(JSON, 'parse')(t);"), found('f(JSON);'), found("globalThis['JSON'].parse(t);"), found('globalThis.JSON.parse(t);'), found('const { parse } = JSON;'), found('JSON.stringify(x);'), found('const m = "not JSON";')]).toEqual([1, 1, 1, 1, 1, 0, 0]);
        expect(uses('x.ts', 'function parseJson(t) { return JSON.parse(t); }\nfunction other(t) { return JSON.parse(t); }', ['parseJson'])).toHaveLength(1);
    });

    it('in the files of the protocol layer', () => {
        const all = FILES.flatMap((file) => uses(file, source(file), file === 'packages/protocol/src/index.ts' ? ['parseJson', 'parseWritten'] : []));
        expect(all).toEqual([]);
    });
});
