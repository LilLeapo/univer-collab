/**
 * Round 22 of the protocol review (docs/reviews/2026-12-13-r22-triage-protocol.md), the protocol module:
 *
 * - R22P-B1 (05 REQ-P63, REQ-P67): a raw JSON value (`JSON.rawJSON(text)`, Node 22 and later) is written by
 *   `JSON.stringify` as its text, whatever its length, and nothing of it reaches a replacer: `valuesMoreThan` and
 *   `writtenWithin` counted it as one value. They count it by the length of its text now (`rawText`), and the engine's own
 *   "Invalid string length" is TOO_LONG, not a throw (reviewer B's q1: 381 MiB written before the refusal; at 2.7 * 10^5
 *   digits the engine's RangeError). `rawText` looks at the shape, not the engine's brand (`JSON.isRawJSON`: 05 REQ-P58's
 *   audit, `parse.r13.test.ts`, takes nothing of `JSON` but `stringify`), so an object only shaped as a raw value is
 *   counted by its text too; `writtenWithin` counts it as an object once the engine walks into it.
 * - R22P-B2 (05 REQ-P68): what the server measures of a presence is its state as it read it, written again, and its
 *   refusals of a presence's state say `presence: …` (the session's guard, 07 REQ-C88, reads that).
 */
import { describe, expect, it } from 'vitest';
import { LIMITS, parseClientMessage, rawText, TOO_LONG, valuesMoreThan, writtenWithin } from '../src/index';

const rawJSON = (JSON as unknown as { rawJSON: (text: string) => object }).rawJSON;
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

describe('R22P-B1 / 05 REQ-P67: rawText', () => {
    it('the text of what is shaped as a raw JSON value (one, a Proxy of one, an object that copies its shape); null for anything else', () => {
        expect(rawText(rawJSON('1e5'))).toBe('1e5');
        expect(rawText(rawJSON('"x"'))).toBe('"x"');
        // shaped as one, written longer (as an object holding the text): `writtenWithin` tells them apart
        expect(rawText(new Proxy(rawJSON('1e5'), {}))).toBe('1e5');
        expect(rawText(Object.freeze(Object.assign(Object.create(null), { rawJSON: '1e5' })))).toBe('1e5');
        expect(rawText(Object.assign(Object.create(null), { rawJSON: 'x' }))).toBe('x');
        // not that shape
        expect(rawText(Object.assign(Object.create(null), { rawJSON: '' }))).toBe(null);
        expect(rawText(Object.assign(Object.create(null), { rawJSON: '1e5', b: 1 }))).toBe(null);
        expect(rawText(Object.assign(Object.create(null), { rawJSON: 15 }))).toBe(null);
        expect(rawText(Object.defineProperty(Object.create(null), 'rawJSON', { value: '1e5' }))).toBe(null);
        expect(rawText(Object.create(null, { rawJSON: { get: () => '1e5', enumerable: true } }))).toBe(null);
        expect(rawText(Object.setPrototypeOf(Object.assign([], { rawJSON: '1e5' }), null))).toBe(null);
        expect(rawText(Object.setPrototypeOf(Object.assign(new Uint8Array(0), { rawJSON: '1e5' }), null))).toBe(null);
        expect(rawText({ rawJSON: '1e5' })).toBe(null);
        expect(rawText(Object('1e5'))).toBe(null);
        expect(rawText('1e5')).toBe(null);
        expect(rawText(null)).toBe(null);
        expect(rawText(15)).toBe(null);
    });
});

describe('R22P-B1 / 05 REQ-P63, REQ-P67: an object only shaped as a raw JSON value', () => {
    const shapes = (): [string, unknown][] => [
        ['frozen, no prototype', Object.freeze(Object.assign(Object.create(null), { rawJSON: '1e5' }))],
        ['a Proxy of a raw value', new Proxy(rawJSON('1e5'), {})],
        ['a text of 100 characters', Object.assign(Object.create(null), { rawJSON: 'x'.repeat(100) })],
        ['a text the engine escapes', Object.assign(Object.create(null), { rawJSON: '\u0001"\\' })],
    ];

    it('writtenWithin gives the text JSON.stringify writes of it (an object holding the text), within that length; counted once as its text, then as an object', () => {
        for (const [name, s] of shapes()) {
            const v = { a: [s, s], b: s, c: rawJSON('12') };
            const written = JSON.stringify(v);
            expect(written, name).toContain('{"rawJSON":');
            expect(writtenWithin(v, written.length), name).toBe(written);
            expect(writtenWithin(s, JSON.stringify(s).length), name).toBe(JSON.stringify(s));
        }
    });

    it('longer than the bound by its text alone, it is TOO_LONG at once (written either way as more)', () => {
        const s = Object.assign(Object.create(null), { rawJSON: 'x'.repeat(5000) });
        expect(writtenWithin({ a: s }, 4096)).toBe(TOO_LONG);
        expect(valuesMoreThan({ a: s }, 4096)).toBe(true);
        expect(valuesMoreThan({ a: s }, 5001)).toBe(false);
    });

    it('valuesMoreThan counts its text (no more than the characters it is written as); an object with another member is walked as any', () => {
        expect(valuesMoreThan(Object.assign(Object.create(null), { rawJSON: '1', b: Array.from({ length: 100 }, () => 1) }), 50)).toBe(true);
        expect(valuesMoreThan(Object.assign(Object.create(null), { rawJSON: '1' }), 1)).toBe(false);
    });
});

describe('R22P-B1 / 05 REQ-P63: valuesMoreThan counts a raw JSON value as many as the characters of its text', () => {
    it('one raw value of 10 characters in an object: 11 values, not 2', () => {
        const v = { a: rawJSON('1234567890') };
        expect(JSON.stringify(v).length).toBe(16);
        expect(valuesMoreThan(v, 10)).toBe(true);
        expect(valuesMoreThan(v, 11)).toBe(false);
    });

    it("reviewer B's q1 shape: 2 000 references to a raw number of 2 * 10^5 digits are more than 4 096 values, found after the first", () => {
        const raw = rawJSON('1'.repeat(200_000));
        const t = cpuMs();
        expect(valuesMoreThan({ a: Array.from({ length: 2000 }, () => raw) }, 4096)).toBe(true);
        expect(cpuMs() - t).toBeLessThan(50);
    });
});

describe('R22P-B1 / 05 REQ-P67: writtenWithin counts a raw JSON value by its text', () => {
    it("reviewer B's q1: 2 000 references to a raw number of 2 * 10^5 (2.7 * 10^5) digits are TOO_LONG at once (before: a text of 400 002 007 characters; the engine's RangeError)", () => {
        for (const size of [200_000, 270_000]) {
            const raw = rawJSON('1'.repeat(size));
            const t = cpuMs();
            let got: string;
            try {
                const r = writtenWithin({ a: Array.from({ length: 2000 }, () => raw) }, 4096);
                got = r === TOO_LONG ? 'TOO_LONG' : typeof r === 'string' ? `a text of ${r.length} characters` : String(r);
            } catch (e) {
                got = `threw ${(e as Error).name}: ${(e as Error).message}`;
            }
            expect(got).toBe('TOO_LONG');
            expect(cpuMs() - t).toBeLessThan(50);
        }
    });

    it('within the bound it gives the text JSON.stringify writes (it never counts a text longer than it is); a raw value longer than the bound is TOO_LONG', () => {
        for (const text of ['1e5', '-0', '1.0', '"\ud800"', 'true', '1'.repeat(100)]) {
            const v = { a: [rawJSON(text), rawJSON(text)], b: rawJSON(text) };
            const written = JSON.stringify(v);
            expect(writtenWithin(v, written.length)).toBe(written);
        }
        expect(writtenWithin({ a: rawJSON('1'.repeat(1000)) }, 999)).toBe(TOO_LONG);
        expect(writtenWithin([rawJSON('1'.repeat(1000))], 999)).toBe(TOO_LONG);
    });

    it("the engine's own failure to make a text that long (V8: 'Invalid string length') is TOO_LONG; another RangeError, or an Error in those words, is thrown as it was", () => {
        const throwing = (e: unknown) => ({
            a: {
                toJSON() {
                    throw e;
                },
            },
        });
        expect(writtenWithin(throwing(new RangeError('Invalid string length')), 4096)).toBe(TOO_LONG);
        expect(() => writtenWithin(throwing(new RangeError('Invalid array length')), 4096)).toThrow('Invalid array length');
        expect(() => writtenWithin(throwing(new Error('Invalid string length')), 4096)).toThrow('Invalid string length');
        expect(() => writtenWithin(throwing(new RangeError('Maximum call stack size exceeded')), 4096)).toThrow('Maximum call stack size exceeded');
    });
});

describe('R22P-B2 / 05 REQ-P68: the server measures a presence by its state as read, written again, and its refusals say `presence: …`', () => {
    const frame = (state: string) => `{"type":"presence","state":${state}}`;
    it("a frame whose state is 4 007 characters as the session's raw values wrote it and 7 007 as read: 'presence: too large'", () => {
        const text = JSON.stringify({ a: Array.from({ length: 1000 }, () => rawJSON('1e5')) });
        expect(text.length).toBe(4007);
        const parsed = parseClientMessage(frame(text));
        expect(parsed).toEqual({ ok: false, error: 'presence: too large' });
    });

    it('every refusal of a presence state begins with `presence:` (too large, too deep, no object)', () => {
        const refusals = [frame(JSON.stringify({ a: 'x'.repeat(LIMITS.MAX_PRESENCE_CHARS) })), frame(`{"a":${'['.repeat(125)}${']'.repeat(125)}}`), frame('[1]'), frame('"x"'), frame('1')].map((raw) => {
            const r = parseClientMessage(raw);
            return r.ok ? 'taken' : r.error;
        });
        expect(refusals).toEqual(['presence: too large', 'presence: too deep', 'presence: bad state', 'presence: bad state', 'presence: bad state']);
    });
});
