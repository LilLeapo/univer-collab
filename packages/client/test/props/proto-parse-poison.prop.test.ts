/**
 * Family parse-poison of the protocol batch (R5F-1, R13P-B1, R13-PARSEAUDIT), with parse-roundtrip (R4T-F2): on an engine
 * whose JSON.parse reads an escaped key wrong once the process holds an object with a key with a backslash (10 LIM-46,
 * LIM-43), no text with such a key is ever handed to JSON.parse, and every text this process wrote is read back as written.
 *
 * - PO1, 05 REQ-P29 / REQ-P58: texts with keys and values spelled with every escape (`\\`, `\`, `\`, `\"`, `\n`,
 *   `\/`, `A`, …), JSON whitespace before a colon, nested, sometimes cut short: `hasKeyWithBackslash` answers what a
 *   decoding reader says (a string followed by a colon whose decoded text holds a backslash; an unclosed string: no);
 *   both frame parsers refuse exactly those frames as "frame has a key with a backslash" (the others, cut short, as "frame
 *   is not JSON"), `parseWritten` with REQ-M41's words, and none of these texts reaches JSON.parse.
 * - PO2, 05 REQ-P28 / REQ-P58 point 2: frames and texts without such keys, written by JSON.stringify or respelled (an
 *   escape for a plain character, `\/`, whitespace): with a backslash in them they are taken exactly when they are what
 *   JSON.stringify writes of what they hold; without one, any spelling is taken.
 * - PO3, 05 REQ-P58 point 3 / 06 REQ-S81, 10 LIM-46: with a JSON.parse that reads texts with escapes wrong, `parseWritten`,
 *   both frame parsers and a room that opens a stored document still read what was written (`__proto__` an own member).
 * - PO4, 07 REQ-C73 / REQ-C60 / REQ-C71 / REQ-C27: the session's copy of an edit and its presence state: a value whose text
 *   has a key with a backslash (made by a Proxy: the test builds no object with such a key) is refused with the spec's
 *   words and its text never reaches JSON.parse; one with escaped values is sent as written though JSON.parse reads it
 *   wrong.
 * - PO5, 05 REQ-P58 / LIM-46: the simulation (wide vocabulary: rich text holds a carriage return and a newline) with a
 *   JSON.parse that reads those strings wrong everywhere but in the storages (which refuse such a text, 06 REQ-S64): no
 *   violation; the simulation's own copy of what was appended reads it as written (R13P-B1: testkit `copied`).
 *
 * Deviation (said so in the record): the properties replace `JSON.parse` for their run: it records every text it is given
 * and throws (instead of parsing) for a text with a key with a backslash, so that no run builds the shape LIM-46 is about;
 * PO3 and PO4 make it read wrong the texts with escapes that carry their mark (an engine with LIM-46's defect, simulated);
 * PO5 makes it read wrong every string with a line break, outside the storages (found by the call stack).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import { checkAsync } from '../../../testkit/src/props/async';
import { check, holds, propsSeed, rngOf, show } from '../../../testkit/src/props/harness';
import { hasKeyWithBackslash, parseClientMessage, parseServerMessage, parseWritten } from '@univer-collab/protocol';
import { emptyBook } from '@univer-collab/ot';
import { book, setCell, v } from '../../../ot/test/helpers';
import { MemoryStorage, Room } from '../../../server/src/index';
import { connOf, hello, submit } from '../../../server/test/props/room-world';
import { ModelEditor } from '../../src/index';
import { simulate } from '../../../testkit/src/sim';
import { Peer } from './proto-peer';

const SEED = propsSeed(20271309);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const MARK = 'MISREAD';
/** a key with a backslash (the JavaScript string x\y), never a key of an object the test makes */
const BK = 'x\\y';
const own = (o: object, k: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** 05 REQ-P29, read independently: whether a string token whose decoded text holds a backslash is followed by a colon */
function keyWithBackslash(text: string): boolean {
    const n = text.length;
    let i = 0;
    while (i < n) {
        if (text[i] !== '"') {
            i++;
            continue;
        }
        let j = i + 1;
        let decoded = '';
        let closed = false;
        while (j < n) {
            const c = text[j]!;
            if (c === '"') {
                closed = true;
                break;
            }
            if (c !== '\\') {
                decoded += c;
                j++;
                continue;
            }
            const e = text[j + 1];
            if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(j + 2, j + 6))) {
                decoded += String.fromCharCode(parseInt(text.slice(j + 2, j + 6), 16));
                j += 6;
            } else {
                decoded += e === '\\' ? '\\' : `<${e ?? ''}>`;
                j += 2;
            }
        }
        if (!closed) return false;
        i = j + 1;
        if (!decoded.includes('\\')) continue;
        let k = i;
        while (k < n && ' \t\n\r'.includes(text[k]!)) k++;
        if (text[k] === ':') return true;
    }
    return false;
}

/** JSON.parse for a run: records what it is given; never parses a text with a key with a backslash; may read marked texts wrong */
class ParseSpy {
    readonly real = JSON.parse;
    readonly keyed: string[] = [];
    misread = false;
    misreads = 0;
    on(): this {
        const spy = this;
        JSON.parse = function (text: string, ...rest: unknown[]): unknown {
            if (typeof text === 'string' && text.includes('\\') && keyWithBackslash(text)) {
                spy.keyed.push(text.slice(0, 200));
                throw new SyntaxError('the test does not parse a text with a key with a backslash');
            }
            const v = (spy.real as (...a: unknown[]) => unknown).call(JSON, text, ...rest);
            if (spy.misread && typeof text === 'string' && text.includes('\\') && text.includes(MARK) && spy.corrupt(v)) spy.misreads++;
            return v;
        } as typeof JSON.parse;
        return this;
    }
    off(): void {
        JSON.parse = this.real;
    }
    /** the first string holding the mark, read as another */
    private corrupt(v: unknown): boolean {
        if (v === null || typeof v !== 'object') return false;
        for (const k of Object.keys(v)) {
            const x = (v as Record<string, unknown>)[k];
            if (typeof x === 'string' && x.includes(MARK)) {
                Object.defineProperty(v, k, { value: 'read wrong', writable: true, enumerable: true, configurable: true });
                return true;
            }
            if (this.corrupt(x)) return true;
        }
        return false;
    }
}

/** a JSON text whose keys and strings are spelled with any escapes, with whitespace before colons */
function spelledText(r: Rng, depth = 0): string {
    const FRAGS = ['a', 'Z', ' ', ':', ',', '{', '}', '中', '\\\\', '\\u005c', '\\u005C', '\\u005A', '\\u005b', '\\"', '\\n', '\\/', '\\u0041', '\\t', '\\\\\\"'];
    const str = (): string => `"${Array.from({ length: r.int(0, 5) }, () => pick(r, FRAGS)).join('')}"`;
    const ws = (): string => pick(r, ['', '', ' ', '\t', '\n ', '\r\n']);
    const value = (): string => {
        const k = r.int(0, depth > 2 ? 1 : 3);
        if (k === 0) return str();
        if (k === 1) return String(r.int(0, 99));
        if (k === 2) return spelledText(r, depth + 1);
        return `[${Array.from({ length: r.int(0, 3) }, () => value()).join(',')}]`;
    };
    return `{${Array.from({ length: r.int(0, 4) }, () => `${ws()}${str()}${ws()}:${ws()}${value()}`).join(',')}}`;
}

/** a value whose strings hold characters JSON.stringify escapes, or not; keys plain */
function escapedValue(r: Rng, marked: boolean, depth = 0): Record<string, unknown> {
    const CHARS = ['a', 'A', '/', 'é', '😀', '\n', '"', '\\', '\u0001', '\t', ' '];
    const str = (): string => Array.from({ length: r.int(0, 6) }, () => pick(r, CHARS)).join('');
    const o: Record<string, unknown> = {};
    const n = r.int(1, 4);
    for (let i = 0; i < n; i++) {
        const k = pick(r, ['a', 'b', 'c', 'n', 'z1', 'é']);
        o[k] = depth < 2 && r.int(0, 3) === 0 ? escapedValue(r, false, depth + 1) : r.int(0, 4) === 0 ? r.int(-5, 500) : str();
    }
    if (marked) o.m = `${MARK}\n${str()}`;
    return o;
}

/** respell a JSON text (outside or inside strings) so that JSON.stringify would not write it so; null if nothing to respell */
function respelled(r: Rng, text: string): string | null {
    const ways: (() => string | null)[] = [
        () => (text.includes('A') ? text.replace('A', '\\u0041') : null),
        () => (text.includes('/') ? text.replace('/', '\\/') : null),
        () => (text.includes('é') ? text.replace('é', pick(r, ['\\u00e9', '\\u00E9'])) : null),
        () => text.replace('{', pick(r, ['{ ', '{\n', '{\t'])),
        () => text.replace(/:/, pick(r, [': ', ' :'])),
    ];
    for (let i = 0; i < 4; i++) {
        const t = pick(r, ways)();
        if (t !== null && t !== text) return t;
    }
    return null;
}

describe('parse-poison (protocol): no text with a key with a backslash is parsed, and what is written is read back', () => {
    it('PO1, REQ-P29 / REQ-P58: the key scan is exact, and refused texts never reach JSON.parse', () => {
        const spy = new ParseSpy().on();
        const tally: Record<string, number> = {};
        try {
            check(
                SEED,
                1500,
                fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                    const r = rngOf(g);
                    const inner = spelledText(r);
                    const client = pick(r, [true, false]);
                    let text = client ? `{"type":"presence","state":${inner}}` : `{"type":"pong","t":0,"x":${inner}}`;
                    if (r.int(0, 4) === 0) text = text.slice(0, r.int(1, text.length - 1));
                    const want = keyWithBackslash(text);
                    tally[want ? 'keyed' : 'not'] = (tally[want ? 'keyed' : 'not'] ?? 0) + 1;
                    holds(hasKeyWithBackslash(text) === want, 'REQ-P29', () => `hasKeyWithBackslash(${show(text)}) is ${!want}`);
                    spy.keyed.length = 0;
                    const got = client ? parseClientMessage(text) : parseServerMessage(text);
                    const said = got.ok ? 'taken' : got.error;
                    let parses = true;
                    if (!want) {
                        try {
                            spy.real.call(JSON, text);
                        } catch {
                            parses = false;
                        }
                    }
                    if (want) holds(said === 'frame has a key with a backslash', 'REQ-P29', () => `${show(text)}: ${said}`);
                    else if (!parses) holds(said === 'frame is not JSON', 'REQ-P29,REQ-P8', () => `${show(text)}, no JSON: ${said}`);
                    else holds(said !== 'frame has a key with a backslash', 'REQ-P29', () => `${show(text)}: refused as having a key with a backslash`);
                    const pw = parseWritten(inner);
                    if (keyWithBackslash(inner)) holds('fault' in pw && pw.fault === 'has a key with a backslash (02 REQ-M41)', 'REQ-P58,REQ-P29', () => `parseWritten(${show(inner)}): ${show(pw)}`);
                    holds(spy.keyed.length === 0, 'REQ-P29,REQ-P58', () => `JSON.parse was given ${show(spy.keyed)}`);
                })
            );
        } finally {
            spy.off();
        }
        holds((tally.keyed ?? 0) > 300 && (tally.not ?? 0) > 300, 'generator', () => show(tally));
    });

    it('PO2, REQ-P28 / REQ-P58: a text with a backslash is taken exactly when it is what JSON.stringify writes; one without, in any spelling', () => {
        const tally: Record<string, number> = {};
        check(
            SEED + 1,
            800,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const state = escapedValue(r, false);
                const canonicalState = JSON.stringify(state);
                const stateText = pick(r, [true, false]) ? canonicalState : (respelled(r, canonicalState) ?? canonicalState);
                const frame = pick(r, [true, false]) ? `{"type":"presence","state":${stateText}}` : (respelled(r, `{"type":"presence","state":${stateText}}`) ?? `{"type":"presence","state":${stateText}}`);
                const canonical = (t: string): boolean => JSON.stringify(JSON.parse(t)) === t;
                const escapes = frame.includes('\\');
                const want = !escapes || canonical(frame);
                tally[`${escapes ? 'escapes' : 'plain'} ${want ? 'taken' : 'refused'}`] = (tally[`${escapes ? 'escapes' : 'plain'} ${want ? 'taken' : 'refused'}`] ?? 0) + 1;
                const got = parseClientMessage(frame);
                if (want) holds(got.ok || got.error !== 'frame with an escape is not written as JSON.stringify writes it', 'REQ-P28', () => `${show(frame)}: refused as not written by JSON.stringify`);
                else holds(!got.ok && got.error === 'frame with an escape is not written as JSON.stringify writes it', 'REQ-P28', () => `${show(frame)}: ${got.ok ? 'taken' : got.error}`);
                if (want && got.ok) holds(JSON.stringify((got.msg as { state?: unknown }).state) === JSON.stringify(JSON.parse(frame).state), 'REQ-P28', () => `${show(frame)}: read as ${show(got.msg)}`);
                const pw = parseWritten(stateText);
                const pwWant = !stateText.includes('\\') || canonical(stateText);
                if (pwWant) holds('value' in pw && JSON.stringify(pw.value) === JSON.stringify(JSON.parse(stateText)), 'REQ-P58', () => `parseWritten(${show(stateText)}): ${show(pw)}`);
                else holds('fault' in pw && pw.fault.startsWith('is not read back as written'), 'REQ-P58', () => `parseWritten(${show(stateText)}): ${show(pw)}, not refused`);
            })
        );
        holds((tally['escapes refused'] ?? 0) > 50 && (tally['plain taken'] ?? 0) > 50 && (tally['escapes taken'] ?? 0) > 50, 'generator', () => show(tally));
    });

    it('PO3, REQ-P58 / REQ-S81 / LIM-46: what JSON.parse reads wrong is read again, as written', async () => {
        const spy = new ParseSpy().on();
        try {
            await checkAsync(
                SEED + 2,
                300,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const where = pick(r, ['parseWritten', 'frame', 'serverFrame', 'room'] as const);
                    const state = escapedValue(r, true);
                    if (pick(r, [true, false])) Object.defineProperty(state, '__proto__', { value: pick(r, [{ p: `${MARK}\t1` }, `${MARK}"`, 7]), writable: true, enumerable: true, configurable: true });
                    const text = JSON.stringify(state);
                    const name = `${where}, ${show(text)}`;
                    spy.misreads = 0;
                    spy.misread = where !== 'room';
                    try {
                        if (where === 'parseWritten') {
                            const got = parseWritten(text);
                            holds('value' in got && JSON.stringify(got.value) === text, 'REQ-P58,LIM-46', () => `${name}: ${show(got)}`);
                            if ('value' in got && own(state, '__proto__')) holds(own(got.value as object, '__proto__'), 'REQ-P58', () => `${name}: __proto__ is no own member`);
                        } else if (where === 'frame' || where === 'serverFrame') {
                            const frame = where === 'frame' ? `{"type":"presence","state":${text}}` : `{"type":"presence","client":"c1","user":"u","state":${text}}`;
                            const got = where === 'frame' ? parseClientMessage(frame) : parseServerMessage(frame);
                            holds(got.ok && JSON.stringify((got.msg as { state?: unknown }).state) === text, 'REQ-P58,REQ-P28,LIM-46', () => `${name}: ${got.ok ? show(got.msg) : got.error}`);
                        } else {
                            // a stored document whose text has escapes, opened by a room whose JSON.parse reads it wrong
                            const memory = new MemoryStorage();
                            const room = await Room.create('doc', memory, book(1, 4, 4), { limits: { SNAPSHOT_EVERY: 1 } });
                            const a = connOf('a', { user: 'ua', role: 'writer' }, 'ka');
                            await room.join(a.conn, hello('ka', { conn: 1 }), a.identity);
                            const value = String(state.m);
                            await room.receive(a.conn, submit(1, 0, [setCell(1, 1, { c: v(value) })]));
                            await room.close();
                            const stored = await memory.load('doc');
                            if (!stored) throw new Error('nothing stored');
                            const kept = structuredClone({ snapshot: stored.snapshot, entries: [] as typeof stored.entries });
                            const fixed = { load: async () => structuredClone(kept), create: async () => undefined, append: async () => undefined, saveSnapshot: async () => undefined };
                            spy.misread = true;
                            let opened: Room | null = null;
                            let threw: unknown = null;
                            try {
                                opened = await Room.open('doc', fixed as never);
                            } catch (e) {
                                threw = e;
                            }
                            spy.misread = false;
                            const got = (opened?.state().sheets.get('s1')?.cells.get(1)?.get(1) as { c?: { v?: unknown } } | undefined)?.c?.v;
                            await opened?.close();
                            holds(opened !== null && got === value, 'REQ-S81,REQ-P58,LIM-46', () => `${name}: the room ${opened ? `opened with ${show(got)}` : `did not open (${String(threw)})`}`);
                        }
                    } finally {
                        spy.misread = false;
                    }
                    if (where !== 'room') holds(spy.misreads > 0, 'generator', () => `${name}: JSON.parse read nothing wrong`);
                })
            );
        } finally {
            spy.off();
        }
    });

    it('PO4, REQ-C73 / REQ-C60 / REQ-C71 / REQ-C27: the copy and the presence state: a key with a backslash is refused unparsed; escaped values go out as written', () => {
        /** a value whose text has the key BK, at the top or one level down (no object has that key) */
        const keyed = (base: Record<string, unknown>, deep: boolean): object => {
            const make = (o: Record<string, unknown>): object =>
                new Proxy({}, {
                    ownKeys: () => [...Object.keys(o), BK],
                    getOwnPropertyDescriptor: (_t, k) => (k === BK || own(o, k) ? { value: k === BK ? 1 : o[k as string], writable: true, enumerable: true, configurable: true } : undefined),
                    get: (_t, k) => (k === BK ? 1 : o[k as string]),
                    has: (_t, k) => k === BK || k in o,
                });
            if (!deep) return make(base);
            const [k0] = Object.keys(base);
            return { ...base, [k0!]: make(typeof base[k0!] === 'object' && base[k0!] !== null ? (base[k0!] as Record<string, unknown>) : { q: base[k0!] }) };
        };
        const spy = new ParseSpy().on();
        try {
            check(
                SEED + 3,
                300,
                fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                    const r = rngOf(g);
                    const where = pick(r, ['copy', 'presence'] as const);
                    const how = pick(r, ['keyed', 'misread'] as const);
                    const deep = pick(r, [true, false]);
                    const value = escapedValue(r, true);
                    const op = { t: 'cells.set', sheet: 's1', cells: { 2: { 3: { c: { v: String(value.m), t: 1 } } } } };
                    let handed = false;
                    let ready = false;
                    const element: unknown = how !== 'keyed' ? op : deep ? { ...op, cells: { 2: { 3: keyed({ c: op.cells[2][3].c }, false) } } } : keyed(op, false);
                    class Flushing extends ModelEditor {
                        override flush(f?: boolean): Op[] {
                            const own = super.flush(f);
                            if (handed || !ready || where !== 'copy') return own;
                            handed = true;
                            return [element] as Op[];
                        }
                    }
                    const peer = new Peer({ editor: new Flushing(emptyBook()) });
                    spy.keyed.length = 0;
                    let threw = '';
                    let sent: string[] = [];
                    let told: unknown[][] = [];
                    try {
                        peer.live();
                        ready = true;
                        spy.misread = how === 'misread';
                        if (where === 'copy') {
                            try {
                                peer.session.pump();
                            } catch (e) {
                                threw = `pump() threw ${e instanceof Error ? e.message : String(e)}`;
                            }
                        } else {
                            try {
                                peer.session.setPresence((how === 'keyed' ? keyed(value, deep) : value) as never);
                            } catch (e) {
                                threw = e instanceof Error ? e.message : String(e);
                            }
                            peer.runTasks();
                            peer.clock.advance(2000);
                        }
                        spy.misread = false;
                        sent = peer.frames(true).filter((m) => m.type === (where === 'copy' ? 'submit' : 'presence')).map((m) => JSON.stringify(where === 'copy' ? m.ops : m.state));
                        told = peer.heard('error').filter((a) => (a[0] as { code?: string }).code === 'CAPTURE_FAILED');
                    } finally {
                        spy.misread = false;
                        peer.end();
                    }
                    const name = `${where}, ${how}${how === 'keyed' ? (deep ? ' (one level down)' : '') : ''}: ${show(value)}`;
                    holds(spy.keyed.length === 0, 'REQ-C73,REQ-C60,REQ-P29', () => `${name}: JSON.parse was given ${show(spy.keyed)}`);
                    if (how === 'keyed') {
                        if (where === 'presence') holds(threw === 'presence state has a key with a backslash', 'REQ-C60,REQ-C73', () => `${name}: setPresence ${threw ? `threw "${threw}"` : 'took it'}`);
                        else holds(threw === '' && sent.length === 0 && told.length === 1 && String((told[0]![0] as { msg?: string }).msg).includes('its text has a key with a backslash (02 REQ-M41)'), 'REQ-C73,REQ-C71', () => `${name}: ${threw} sent ${show(sent)}, told ${show(told)}`);
                    } else {
                        const want = where === 'copy' ? JSON.stringify([op]) : JSON.stringify(value);
                        holds(threw === '' && sent.length >= 1 && sent.at(-1) === want, 'REQ-C73,REQ-C27,REQ-P58', () => `${name}: ${threw ? `threw "${threw}"` : `sent ${show(sent)}, not ${want}`}`);
                    }
                })
            );
        } finally {
            spy.off();
        }
    });

    it('PO5, REQ-P58 / LIM-46: the simulation reads back what it stored by the same rules, and accuses no one of its own misread', async () => {
        const real = JSON.parse;
        let misreads = 0;
        let runs = 0;
        /**
         * every string with a carriage return or a newline, in a text that spells one with an escape, is read as another;
         * except where the storages read (06 REQ-S64: a text that does not give itself back is refused there, not handed out)
         */
        const corrupt = (x: unknown): boolean => {
            if (x === null || typeof x !== 'object') return false;
            let hit = false;
            for (const k of Object.keys(x)) {
                const y = (x as Record<string, unknown>)[k];
                if (typeof y === 'string' && /[\r\n]/.test(y)) {
                    Object.defineProperty(x, k, { value: 'read wrong', writable: true, enumerable: true, configurable: true });
                    hit = true;
                } else if (corrupt(y)) hit = true;
            }
            return hit;
        };
        JSON.parse = function (text: string, ...rest: unknown[]): unknown {
            const got = (real as (...a: unknown[]) => unknown).call(JSON, text, ...rest);
            // not the storages' reads: a stored text that does not give itself back is refused there, not read (06 REQ-S64)
            if (typeof text === 'string' && /\\[rn]/.test(text) && !String(new Error().stack).includes('server/src/storage.ts') && corrupt(got)) misreads++;
            return got;
        } as typeof JSON.parse;
        try {
            await checkAsync(
                SEED + 4,
                6,
                fc.asyncProperty(fc.limitShrink(fc.gen(), SHRINKS), async (g) => {
                    const r = rngOf(g);
                    const seed = r.int(1, 2 ** 30);
                    const clients = r.int(2, 3);
                    const before = misreads;
                    let failed = '';
                    try {
                        await simulate({ seed, clients, steps: r.int(150, 250), gen: { wide: true } });
                    } catch (e) {
                        failed = e instanceof Error ? e.message : String(e);
                    }
                    runs++;
                    holds(failed === '', 'REQ-P58,LIM-46', () => `simulation of seed ${seed}, ${clients} clients (${misreads - before} texts read wrong): ${failed.slice(0, 400)}`);
                }),
            );
        } finally {
            JSON.parse = real;
        }
        holds(runs < 6 || misreads > 0, 'generator', () => `no text with an escaped newline was read in ${runs} simulations`);
    });
});
