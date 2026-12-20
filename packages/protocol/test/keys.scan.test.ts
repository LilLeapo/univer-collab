/**
 * REQ-P29 [R4T-F2]: the scan for keys that hold a backslash, which runs before JSON.parse. It must answer exactly
 * what a walk over the value answers, on any text JSON can be written as, and take linear time on any text.
 *
 * The values are generated as pairs and written as text here, never built as objects and never parsed while they
 * have such a key: on Node 24 (V8 13.6) an object with a key that holds a backslash, however it was made, makes the
 * engine misread later escaped keys in the same place, in the whole worker.
 */
import type { Rng } from '../../testkit/src/rng';
import { describe, expect, it } from 'vitest';
import { pick, seeded } from '../../testkit/src/rng';
import { hasKeyWithBackslash, LIMITS, parseClientMessage } from '../src/index';

type V = { t: 'o'; entries: [string, V][] } | { t: 'a'; items: V[] } | { t: 's'; s: string } | { t: 'n'; n: number } | { t: 'l'; l: 'true' | 'false' | 'null' };

// pieces of keys and strings: backslashes, quotes, the text u005c without a backslash, colons, JSON whitespace,
// control characters, lone surrogates, and characters JSON writes as they are
const PIECES = ['\\', '"', 'u005c', 'u005C', '\\u005c', ':', ' ', '\t', '\n', '\r', '\u0000', '\u001f', '\ud800', '\udfff', '😀', 'a', 'é', '{', '}', '[', ']', ',', '/', ' '];

function text(rng: Rng): string {
    let s = '';
    for (let n = rng.int(0, 4); n > 0; n--) s += pick(rng, PIECES);
    return s;
}

function gen(rng: Rng, depth: number): V {
    const kind = depth > 3 ? rng.int(2, 4) : rng.int(0, 4);
    if (kind === 0) {
        // keys are distinct, as in an object
        const entries: [string, V][] = [];
        for (let n = rng.int(0, 4); n > 0; n--) {
            const k = text(rng);
            if (!entries.some(([e]) => e === k)) entries.push([k, gen(rng, depth + 1)]);
        }
        return { t: 'o', entries };
    }
    if (kind === 1) return { t: 'a', items: Array.from({ length: rng.int(0, 3) }, () => gen(rng, depth + 1)) };
    if (kind === 2) return { t: 's', s: text(rng) };
    if (kind === 3) return { t: 'n', n: pick(rng, [0, -1, 1.5, 1e21, 123]) };
    return { t: 'l', l: pick(rng, ['true', 'false', 'null'] as const) };
}

/** what REQ-P29 asks: some key, at any depth, holds a backslash */
const keyWithBackslash = (v: V): boolean =>
    v.t === 'o' ? v.entries.some(([k, x]) => k.includes('\\') || keyWithBackslash(x)) : v.t === 'a' ? v.items.some(keyWithBackslash) : false;

const hex4 = (c: number, rng: Rng) => {
    const h = c.toString(16).padStart(4, '0');
    return rng.int(0, 1) ? h.toUpperCase() : h;
};

/** a string token: as JSON.stringify writes it (`rng` null), or with escapes of every allowed kind chosen at random */
function token(s: string, rng: Rng | null): string {
    if (!rng) return JSON.stringify(s);
    let out = '"';
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        const short: Record<number, string> = { 0x22: '\\"', 0x5c: '\\\\', 0x2f: '\\/', 0x08: '\\b', 0x0c: '\\f', 0x0a: '\\n', 0x0d: '\\r', 0x09: '\\t' };
        const must = c === 0x22 || c === 0x5c || c < 0x20;
        const way = rng.int(0, 2);
        if (way === 0 && short[c] !== undefined) out += short[c];
        else if (way === 1 || must) out += `\\u${hex4(c, rng)}`;
        else out += s[i];
    }
    return `${out}"`;
}

const SPACE = [' ', '\t', '\n', '\r'];
const ws = (rng: Rng | null) => (rng && rng.int(0, 2) === 0 ? Array.from({ length: rng.int(1, 3) }, () => pick(rng, SPACE)).join('') : '');

function write(v: V, rng: Rng | null): string {
    switch (v.t) {
        case 'o':
            return `{${v.entries.map(([k, x]) => `${ws(rng)}${token(k, rng)}${ws(rng)}:${ws(rng)}${write(x, rng)}${ws(rng)}`).join(',')}}`;
        case 'a':
            return `[${v.items.map((x) => `${ws(rng)}${write(x, rng)}${ws(rng)}`).join(',')}]`;
        case 's':
            return token(v.s, rng);
        case 'n':
            return String(v.n);
        case 'l':
            return v.l;
    }
}

const cpuMs = (f: () => unknown) => {
    const t = process.threadCpuUsage();
    f();
    const d = process.threadCpuUsage(t);
    return (d.user + d.system) / 1000;
};

describe('the scan for keys that hold a backslash (REQ-P29) [R4T-F2]', () => {
    it('answers what a walk over the value answers, for values written as JSON.stringify writes them and written with escapes of every kind and whitespace around the colon', () => {
        const rng = seeded(29);
        let withKey = 0;
        for (let i = 0; i < 20_000; i++) {
            const v = gen(rng, 0);
            const want = keyWithBackslash(v);
            if (want) withKey++;
            const canonical = write(v, null);
            const escaped = write(v, rng);
            expect(hasKeyWithBackslash(canonical), canonical).toBe(want);
            expect(hasKeyWithBackslash(escaped), escaped).toBe(want);
            // the texts are JSON, and the first is what JSON.stringify writes (parsed only when that builds no such key)
            if (!want) {
                expect(JSON.stringify(JSON.parse(canonical)), canonical).toBe(canonical);
                expect(JSON.parse(escaped), escaped).toEqual(JSON.parse(canonical));
            }
        }
        expect(withKey).toBeGreaterThan(1000);
        expect(withKey).toBeLessThan(18_000);
    });

    it('takes linear time on hostile texts of the largest frame: CPU time of the scan and of the whole parse', () => {
        const n = LIMITS.MAX_FRAME_CHARS;
        const fit = (unit: string) => unit.repeat(Math.floor(n / unit.length));
        const valid = JSON.stringify({ type: 'submit', seq: 1, base: 0, ops: [{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: '\\\n"\t'.repeat(Math.floor((n - 200) / 8)), t: 1 } } } } }] });
        const texts: Record<string, string> = {
            quotes: fit('"'),
            escapedQuotes: fit('\\"'),
            backslashes: fit('\\\\'),
            quoteBackslash: fit('"\\'),
            unterminated: `"${'a\\\\'.repeat(Math.floor((n - 1) / 3))}`,
            keyThenSpace: `{"\\\\"${' '.repeat(n - 10)}:1}`,
            stringsWithBackslash: fit('"\\\\" '),
            validMostlyEscapes: valid,
        };
        const out: Record<string, { chars: number; scanMs: number; parseMs: number; answer: string }> = {};
        for (const [name, t] of Object.entries(texts)) {
            expect(t.length, name).toBeLessThanOrEqual(n);
            let r: ReturnType<typeof parseClientMessage> | undefined;
            const scanMs = cpuMs(() => hasKeyWithBackslash(t));
            const parseMs = cpuMs(() => (r = parseClientMessage(t)));
            out[name] = { chars: t.length, scanMs: Math.round(scanMs * 10) / 10, parseMs: Math.round(parseMs * 10) / 10, answer: r!.ok ? 'ok' : r!.error };
            // linear: a few tens of milliseconds for 4 Mi characters; a quadratic scan would take hours
            expect(scanMs, name).toBeLessThan(2000);
        }
        console.log('REQ-P29 scan', JSON.stringify(out));
        expect(out.keyThenSpace!.answer).toBe('frame has a key with a backslash');
        expect(out.validMostlyEscapes!.answer).toBe('ok');
    });

    it('REQ-P8 point 5: on a text that is not JSON, the reason is REQ-P29\'s when the scan finds such a key, and "frame is not JSON" otherwise', () => {
        const key = 'frame has a key with a backslash';
        const notJson = 'frame is not JSON';
        // texts, never parsed with such a key: the scan comes first
        for (const raw of ['{"\\\\":}', '{"\\u005C" :', '"\\\\":', '{"a":1,"b\\\\c" :2,']) expect(parseClientMessage(raw), raw).toEqual({ ok: false, error: key });
        // a string that is not closed, a backslash string that is a value, no backslash at all
        for (const raw of ['{"\\\\', '{"a":"\\\\"', '{"a":"\\\\" ]', '{"a":}']) expect(parseClientMessage(raw), raw).toEqual({ ok: false, error: notJson });
    });
});
