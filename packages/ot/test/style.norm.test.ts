/**
 * R11T-A1 / REQ-M35 / REQ-M5: the style rules made in one walk give what 02 §2.3's pseudo-code gives, run as written
 * (sanitise into copies, copy the text colour into each decoration, compact; `canon` texts to compare): the same JSON
 * text, the order of the keys included, and the same prototypes, on wild styles (values that are not plain JSON, NaN,
 * -0, nulls, empty objects, nests about the room of a style field, keys in any order, an own "__proto__").
 */
import type { Json, JsonObject, Props } from '../src/index';
import { describe, expect, it } from 'vitest';
import { pick, seeded, type Rng } from '../../testkit/src/rng';
import {
    BORDER_SIDES, canon, cleanJson, cloneJson, compact, flattenStyle, isFlatStyleEntryNormal, isObject, isStyleValue, normStyle, normTextGroup, STYLE_FIELD_ROOM, STYLE_KEYS, TEXT_GROUP_KEY, TEXT_GROUP_MEMBERS,
    unflattenStyle,
} from '../src/index';

// ---------------------------------------------------------------------------------------------------------------
// 02 §2.3 as written, step by step (what style.ts did before round 11)
type Sanitiser = (v: Json) => Json | undefined;
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
function fixedShape(v: Json, fields: readonly string[], nested?: Record<string, Sanitiser>): Json | undefined {
    if (v === null) return null;
    if (!isObject(v)) return undefined;
    const out: JsonObject = {};
    let has = false;
    for (const k of fields) {
        if (!own(v, k)) continue;
        const f = cleanJson(v[k], STYLE_FIELD_ROOM);
        if (f === undefined) continue;
        out[k] = f;
        has = true;
    }
    for (const k of Object.keys(nested ?? {})) {
        if (!own(v, k)) continue;
        const r = nested![k]!(v[k]!);
        if (r !== undefined) {
            out[k] = r;
            has = true;
        }
    }
    return has ? out : undefined;
}
const color: Sanitiser = (v) => fixedShape(v, ['rgb', 'th']);
const decoration: Sanitiser = (v) => fixedShape(v, ['s', 'c', 'cl', 't'], { cl: color });
function sanitize(k: string, v: Json): Json | undefined {
    switch (k) {
        case 'ul': case 'bbl': case 'st': case 'ol': return decoration(v);
        case 'bg': case 'cl': return color(v);
        case 'bd': {
            if (v === null) return null;
            if (!isObject(v)) return undefined;
            const out: JsonObject = {};
            let has = false;
            for (const side of BORDER_SIDES) {
                if (!own(v, side)) continue;
                const b = fixedShape(v[side]!, ['s', 'cl'], { cl: color });
                if (b !== undefined) {
                    out[side] = b;
                    has = true;
                }
            }
            return has ? out : undefined;
        }
        case 'tr': return fixedShape(v, ['a', 'v']);
        case 'pd': return fixedShape(v, ['t', 'r', 'b', 'l']);
        case 'n': return v === null ? null : isObject(v) && own(v, 'pattern') && typeof v.pattern === 'string' ? { pattern: v.pattern } : undefined;
        default: return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : undefined;
    }
}
function specNormStyle(style: Json | undefined): JsonObject | undefined {
    if (!isObject(style)) return undefined;
    const out: JsonObject = {};
    for (const k of STYLE_KEYS) {
        if (!own(style, k)) continue;
        const v = sanitize(k, style[k]!);
        if (v !== undefined) out[k] = v;
    }
    if (own(out, 'cl')) for (const d of ['ul', 'ol', 'st']) if (isObject(out[d])) out[d] = { ...(out[d] as JsonObject), cl: cloneJson(out.cl!) };
    const c = compact(out);
    return isObject(c) ? c : undefined;
}
function specNormTextGroup(v: Json): Json {
    if (!isObject(v) || v.cl === undefined || v.cl === null) return v;
    let out: JsonObject | undefined;
    for (const k of ['ul', 'ol', 'st']) {
        const d = v[k];
        if (isObject(d) && canon(d.cl) !== canon(v.cl)) {
            out ??= { ...v };
            out[k] = { ...d, cl: cloneJson(v.cl) };
        }
    }
    return out ?? v;
}
function specFlattenStyle(style: Json | undefined): Props | undefined {
    const st = specNormStyle(style);
    if (!st) return undefined;
    const out: Props = {};
    let group: JsonObject | undefined;
    for (const k of Object.keys(st)) {
        const v = st[k]!;
        if (k === 'bd') {
            if (isObject(v)) for (const side of Object.keys(v)) out[`bd.${side}`] = v[side]!;
        } else if ((TEXT_GROUP_MEMBERS as readonly string[]).includes(k)) {
            (group ??= {})[k] = v;
        } else {
            out[k] = v;
        }
    }
    if (group) out[TEXT_GROUP_KEY] = specNormTextGroup(group);
    return Object.keys(out).length ? out : undefined;
}
function specEntryNormal(key: string, value: Json): boolean {
    const one: Props = {};
    Object.defineProperty(one, key, { value, enumerable: true, writable: true, configurable: true });
    return canon(specFlattenStyle(unflattenStyle(one)) ?? null) === canon(one);
}

// ---------------------------------------------------------------------------------------------------------------
// wild styles
const float = (rng: Rng): number => rng.int(0, 1_000_000) / 1_000_000;
class Holder {
    rgb = '#1';
}
function deep(rng: Rng, d: number, leaf: unknown): unknown {
    let x = leaf;
    for (let i = 0; i < d; i++) x = float(rng) < 0.8 ? { [pick(rng, ['k', 'rgb', '0', 'cl'])]: x } : [x, null];
    return float(rng) < 0.5 ? [x] : x;
}
const scalar = (rng: Rng): unknown => pick(rng, [null, 0, -0, 1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '', 'x', '#123', true, false, undefined]);
const field = (rng: Rng): unknown => (float(rng) < 0.2 ? deep(rng, rng.int(50, 59), pick(rng, [1, {}, [], { a: 1 }, null])) : pick(rng, [0, 1, -0, null, Number.NaN, 'x', {}, { a: null }, [null], '#1', true]));
function wild(rng: Rng, depth: number): unknown {
    const r = float(rng);
    if (depth <= 0 || r < 0.3) return scalar(rng);
    if (r < 0.35) return pick(rng, [new Date(0), new Holder(), Object.create({ rgb: 'inherited' }) as unknown, Object.assign(Object.create({}) as object, { rgb: 'x' }), () => 1]);
    if (r < 0.4) return deep(rng, rng.int(48, 63), pick(rng, [1, null, {}, [], { a: null }, 'x']));
    if (r < 0.5) return Array.from({ length: rng.int(0, 2) }, () => wild(rng, depth - 1));
    const o: Record<string, unknown> = float(rng) < 0.1 ? (Object.create(null) as Record<string, unknown>) : {};
    for (let i = rng.int(0, 4); i > 0; i--) {
        const k = pick(rng, ['rgb', 'th', 's', 'c', 'cl', 't', 'a', 'v', 'pattern', 'r', 'b', 'l', 'tl_br', 'bc_tr', 'zz', '0', '1', '__proto__', 'a\\b']);
        Object.defineProperty(o, k, { value: wild(rng, depth - 1), enumerable: true, writable: true, configurable: true });
    }
    return o;
}
const shuffled = <T>(rng: Rng, xs: readonly T[]): T[] => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
};
function colour(rng: Rng): unknown {
    const r = float(rng);
    if (r < 0.15) return null;
    if (r < 0.25) return wild(rng, 2);
    const o: Record<string, unknown> = {};
    for (const k of shuffled(rng, ['th', 'rgb', 'zz'])) if (float(rng) < 0.6) o[k] = float(rng) < 0.5 ? pick(rng, ['#1', '#2', 'x', null, 0, -0, Number.NaN]) : float(rng) < 0.5 ? field(rng) : wild(rng, 2);
    return o;
}
function value(rng: Rng, k: string): unknown {
    if (float(rng) < 0.15) return wild(rng, 3);
    switch (k) {
        case 'cl': case 'bg': return colour(rng);
        case 'ul': case 'ol': case 'st': case 'bbl': {
            if (float(rng) < 0.1) return null;
            const o: Record<string, unknown> = {};
            for (const f of shuffled(rng, ['s', 'c', 'cl', 't', 'zz'])) if (float(rng) < 0.5) o[f] = f === 'cl' ? (float(rng) < 0.8 ? colour(rng) : wild(rng, 2)) : field(rng);
            return float(rng) < 0.05 ? Object.assign(Object.create({}) as object, o) : o;
        }
        case 'bd': {
            if (float(rng) < 0.1) return null;
            const o: Record<string, unknown> = {};
            for (const f of shuffled(rng, ['t', 'r', 'b', 'tl_br', 'zz', 'bc_tr'])) if (float(rng) < 0.5) o[f] = float(rng) < 0.2 ? wild(rng, 2) : { s: field(rng), cl: colour(rng) };
            return o;
        }
        case 'tr': return float(rng) < 0.1 ? null : { v: field(rng), a: field(rng), zz: 1 };
        case 'pd': return float(rng) < 0.1 ? null : { l: field(rng), t: field(rng), b: field(rng) };
        case 'n': return pick(rng, [{ pattern: 'x' }, { pattern: 1 }, null, { pattern: 'x', z: 1 }, 'x']);
        default: return scalar(rng);
    }
}
const KEYS = [...STYLE_KEYS, 'zz', '$tx', 'bd.t'];
function style(rng: Rng): Record<string, unknown> {
    const o: Record<string, unknown> = {};
    for (const k of shuffled(rng, KEYS)) if (float(rng) < 0.3) o[k] = value(rng, k);
    return o;
}
/** the JSON text (NaN, -0, the infinities, what JSON cannot write, named) and the prototype of every object */
function text(x: unknown): string {
    const protos: string[] = [];
    const walk = (v: unknown): void => {
        if (v === null || typeof v !== 'object') return;
        const p = Object.getPrototypeOf(v) as unknown;
        protos.push(p === null ? 'N' : p === Object.prototype ? 'O' : p === Array.prototype ? 'A' : '?');
        for (const k of Object.keys(v)) walk((v as Record<string, unknown>)[k]);
    };
    walk(x);
    const t = JSON.stringify(x, (_k, v: unknown) => (typeof v === 'function' ? '<fn>' : Object.is(v, -0) ? '<-0>' : typeof v === 'number' && !Number.isFinite(v) ? `<${v}>` : v));
    return `${t ?? 'undefined'}|${protos.join('')}`;
}
/** what validateOp passes on: parsed JSON text */
const parsed = (x: unknown): Json | undefined => {
    const t = JSON.stringify(x, (_k, v: unknown) => (typeof v === 'function' ? undefined : v));
    return t === undefined ? undefined : (JSON.parse(t) as Json);
};

describe('the style rules in one walk (R11T-A1, 02 §2.3)', () => {
    it('R11T-A1 / REQ-M35 / REQ-M5: normStyle, flattenStyle, isFlatStyleEntryNormal, isStyleValue and normTextGroup give what 02 §2.3 as written gives, the order of keys and the prototypes included, on wild styles', () => {
        const rng = seeded(20261212);
        const wrong: string[] = [];
        let entries = 0;
        let normalEntries = 0;
        for (let i = 0; i < 20_000 && wrong.length < 5; i++) {
            const s = style(rng) as Json;
            const a = text(specNormStyle(s));
            const b = text(normStyle(s));
            if (a !== b) wrong.push(`normStyle ${text(s)}\n  02: ${a}\n  is: ${b}`);
            if (text(specFlattenStyle(s)) !== text(flattenStyle(s))) wrong.push(`flattenStyle ${text(s)}`);
            const n = normStyle(s);
            // idempotent as `≡` compares: what normStyle gives is a style value by the rule (extraction takes it as it is)
            if (n !== undefined && !isStyleValue(n)) wrong.push(`normStyle(normStyle(s)) ≢ normStyle(s): ${text(s)}`);
            for (const v of [s, n ?? {}]) {
                const want = isObject(v) && canon(specNormStyle(v) ?? null) === canon(v);
                if (isStyleValue(v) !== want) wrong.push(`isStyleValue ${text(v)}: ${!want}`);
            }
            const pairs: [string, unknown][] = [...Object.entries(specFlattenStyle(s) ?? {}), ...Object.entries(s as object)];
            if (float(rng) < 0.5) pairs.push([TEXT_GROUP_KEY, { cl: colour(rng), ul: value(rng, 'ul'), st: value(rng, 'st'), ol: value(rng, 'ol') }]);
            for (const [k, w] of pairs) {
                const v = parsed(w);
                if (v === undefined || v === null) continue;
                entries++;
                const want = specEntryNormal(k, v);
                if (want) normalEntries++;
                if (isFlatStyleEntryNormal(k, v) !== want) wrong.push(`isFlatStyleEntryNormal ${k} ${text(v)}: ${!want}`);
            }
            const g = parsed({ cl: colour(rng), ul: value(rng, 'ul'), ol: value(rng, 'ol'), st: value(rng, 'st') })!;
            if (text(specNormTextGroup(g)) !== text(normTextGroup(g))) wrong.push(`normTextGroup ${text(g)}`);
        }
        expect(wrong).toEqual([]);
        // both answers occur often
        expect(normalEntries).toBeGreaterThan(entries / 5);
        expect(normalEntries).toBeLessThan((entries * 4) / 5);
    });

    it('R11T-A1 / REQ-M35: the text colour is one object in the group and in each decoration; a decoration\'s own colour is not read, only whether it makes the decoration an object; where it goes is where 02 §2.3 puts it', () => {
        const st = normStyle({ ul: { s: 1, cl: { rgb: '#2' }, t: 1 }, st: {}, ol: { cl: Object.assign(Object.create({}) as object, { rgb: 'x' }) as Json }, cl: { th: 1, rgb: '#1', x: 2 } } as Json)!;
        expect(JSON.stringify(st)).toBe('{"ul":{"s":1,"cl":{"rgb":"#1","th":1},"t":1},"ol":{"cl":{"rgb":"#1","th":1}},"cl":{"rgb":"#1","th":1}}');
        expect(text(st)).toBe(text(specNormStyle(st)));
        expect(st.ul).not.toBe(st.ol);
        expect((st.ul as JsonObject).cl).toBe(st.cl);
        expect((st.ol as JsonObject).cl).toBe(st.cl);
        // a colour that is not plain JSON goes after the other fields, as fixedShape's nested sanitiser puts it
        const odd = normStyle({ bbl: { cl: Object.assign(Object.create({}) as object, { rgb: 'x' }) as Json, s: 1, t: 2 } } as Json)!;
        expect(JSON.stringify(odd)).toBe('{"bbl":{"s":1,"t":2,"cl":{"rgb":"x"}}}');
        // a null text colour takes the decorations' away, and goes itself
        expect(normStyle({ cl: null, ul: { s: 1, cl: { rgb: '#2' } } })).toEqual({ ul: { s: 1 } });
        // and the room of a style field (55 levels below the field), where 02 cuts a nest
        for (const d of [53, 54, 55, 56, 57]) {
            const rgb = JSON.parse(`[${'{"k":'.repeat(d)}1${'}'.repeat(d)}]`) as Json;
            const s = { cl: { rgb }, ul: { s: 1 }, bd: { t: { cl: { rgb } } } } as Json;
            expect(text(normStyle(s)), String(d)).toBe(text(specNormStyle(s)));
        }
    });
});
