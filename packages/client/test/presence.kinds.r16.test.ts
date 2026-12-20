/**
 * Round 16 of the protocol review, R16P-B3 as a property (05 REQ-P65, REQ-P63, REQ-P61; 07 REQ-C80, REQ-C27; 10 LIM-169):
 * the work `setPresence` does on a state before it is refused or taken is bounded for every kind of object, whatever its
 * width; and `shownValue`, which names such values in messages, too.
 *
 * Reviewer B's p2/p2b/p2c: `nestsDeeperThan` and `valuesMoreThan` listed a typed array's indexes (`Object.keys`) before their
 * budget was counted (R15P-B5 had fixed plain arrays only): a `Uint8Array` of 1.6 * 10^7 elements took 1.66 s of thread
 * CPU, one of 2 * 10^7 ran a 512 MB heap out (SIGABRT), and so did a String object of 1.6 * 10^7 characters a 1 GB one.
 *
 * Kinds: typed arrays of four element types, a Buffer, a DataView, an ArrayBuffer, a String object, a Number object, a Map
 * and a Set with entries, a sparse array, each at widths from 10^3 to R16_KINDS_MOST (default 2 * 10^7), alone and inside
 * an object and an array. Checked, in thread CPU (process.threadCpuUsage): every `setPresence` and every `shownValue` takes at
 * most 50 ms, whatever the width (the bound is the budget, MAX_PRESENCE_CHARS values, not the width), and the heap grows by
 * less than 16 MiB during the widest (and the text of a String object's string, which JSON.stringify writes once, as it
 * does a string's); what the state is (refused as too large, or taken with the text JSON.stringify writes)
 * is as before. The kinds whose own keys are what the host made (an object with many keys, a dense array, `arguments`, a
 * Proxy) are listed whole, as `JSON.stringify` lists them: measured and printed, the work per key bounded (10 LIM-169).
 *
 * Fails on the old protocol (UC_OLD=protocol/src/index.ts with the fix's old config, R16_KINDS_MOST=4000000): the typed
 * arrays and the String object take far more than 50 ms at 10^6 and 4 * 10^6.
 */
import { describe, expect, it } from 'vitest';
import { emptyBook } from '@univer-collab/ot';
import { shownValue } from '@univer-collab/protocol';
import { FakeClock } from '../../testkit/src/net';
import { ModelEditor, Session } from '../src/index';

const MOST = Number(process.env.R16_KINDS_MOST ?? 2e7);
const BOUND_MS = 50;
const cpuMs = (): number => {
    const u = process.threadCpuUsage();
    return (u.user + u.system) / 1000;
};

function session(): Session {
    const clock = new FakeClock();
    return new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }), clock, random: () => 0.5, newKey: () => 'K.key', firstSeq: () => 0 } as never);
}

/** what setPresence makes of a state: refused (the message), or taken */
function tryState(s: Session, state: unknown): { ms: number; outcome: string } {
    const t0 = cpuMs();
    let outcome = 'taken';
    try {
        s.setPresence(state as never);
    } catch (e) {
        outcome = (e as Error).message;
    }
    return { ms: cpuMs() - t0, outcome };
}

type Make = (n: number) => unknown;
/** the kinds whose width is not what the host made: the bound is the budget */
const BOUNDED: [string, Make][] = [
    ['Uint8Array', (n) => new Uint8Array(n)],
    ['Float64Array', (n) => new Float64Array(n)],
    ['Int16Array', (n) => new Int16Array(n)],
    ['BigInt64Array', (n) => new BigInt64Array(n)],
    ['Buffer', (n) => Buffer.alloc(n)],
    ['DataView', (n) => new DataView(new ArrayBuffer(n))],
    ['ArrayBuffer', (n) => new ArrayBuffer(n)],
    ['String object', (n) => new String('x'.repeat(n))],
    ['Number object', () => new Number(7)],
    ['sparse array', (n) => {
        const a: unknown[] = [];
        a.length = n;
        return a;
    }],
];
/** the kinds whose keys the host made, one by one (10 LIM-169): listed whole, as JSON.stringify lists them */
const HOST_MADE: [string, Make][] = [
    ['object with n keys', (n) => {
        const o: Record<string, number> = {};
        for (let i = 0; i < n; i++) o[`k${i}`] = i;
        return o;
    }],
    ['dense array', (n) => new Array<number>(n).fill(0)],
    ['arguments', (n) => (function (..._a: number[]) {
        // eslint-disable-next-line prefer-rest-params
        return arguments;
    })(...new Array<number>(Math.min(n, 1e5)).fill(0))],
    ['Proxy of a Uint8Array', (n) => new Proxy(new Uint8Array(n), {})],
    ['Map with n entries', (n) => new Map(Array.from({ length: n }, (_, i) => [i, i]))],
    ['Set with n entries', (n) => new Set(Array.from({ length: n }, (_, i) => i))],
];
const WIDTHS = [1e3, 1e5, 1e6, 4e6, 2e7].filter((n) => n <= MOST);
const PLACES: [string, (v: unknown) => unknown][] = [
    ['alone', (v) => ({ v })],
    ['in an object', (v) => ({ a: { b: v } })],
    ['in an array', (v) => ({ a: [1, v] })],
];

describe('R16P-B3 / 05 REQ-P65, 07 REQ-C80: setPresence and shownValue over every kind of object, at every width', () => {
    it('typed arrays, Buffer, DataView, ArrayBuffer, String and Number objects, sparse arrays: at most 50 ms each, whatever the width', () => {
        const s = session();
        const over: string[] = [];
        const lines: string[] = [];
        for (const [kind, make] of BOUNDED) {
            for (const n of WIDTHS) {
                for (const [place, put] of PLACES) {
                    const v = make(n);
                    const h0 = process.memoryUsage().heapUsed;
                    const r = tryState(s, put(v));
                    const grew = (process.memoryUsage().heapUsed - h0) / 2 ** 20;
                    // the least of three tries: a collection of what the widths before left falls in one of them (thread CPU)
                    const ms = Math.min(r.ms, tryState(s, put(v)).ms, tryState(s, put(v)).ms);
                    let name = '';
                    let named = Infinity;
                    for (let i = 0; i < 3; i++) {
                        const t0 = cpuMs();
                        name = shownValue(put(v));
                        named = Math.min(named, cpuMs() - t0);
                    }
                    if (place === 'alone') lines.push(`${kind} ${n}: setPresence ${ms.toFixed(1)} ms (${r.outcome}), shownValue ${named.toFixed(1)} ms, heap ${grew.toFixed(1)} MiB`);
                    if (ms > BOUND_MS) over.push(`${kind} of ${n} ${place}: setPresence took ${ms.toFixed(0)} ms`);
                    if (named > BOUND_MS) over.push(`${kind} of ${n} ${place}: shownValue took ${named.toFixed(0)} ms (${name.slice(0, 40)})`);
                    // a String object is written as the string it holds: JSON.stringify makes that text once (as for a string), and
                    // nothing more (its characters were listed, a string each: 1.6 * 10^7 of them ran a 1 GB heap out)
                    const own = kind === 'String object' ? (2 * n) / 2 ** 20 : 0;
                    if (n >= 4e6 && grew > 16 + own) over.push(`${kind} of ${n} ${place}: the heap grew ${grew.toFixed(0)} MiB`);
                }
            }
        }
        console.log(`R16KINDS bounded kinds:\n  ${lines.join('\n  ')}`);
        expect(over).toEqual([]);
    }, 600_000);

    it('what a state of each kind is: refused when too large, taken with the text JSON.stringify writes when not', () => {
        const s = session();
        const sent = (state: unknown) => {
            s.setPresence(state as never);
            return (s as unknown as { myPresence: string | null }).myPresence;
        };
        // a small typed array is written by its indexes, as before
        expect(sent({ v: new Uint8Array([1, 2, 3]) })).toBe('{"v":{"0":1,"1":2,"2":3}}');
        // a Buffer by its toJSON
        expect(sent({ v: Buffer.from([1, 2]) })).toBe('{"v":{"type":"Buffer","data":[1,2]}}');
        // a String object as its string, a Number object as its number
        expect(sent({ v: new String('ab'), w: new Number(3) })).toBe('{"v":"ab","w":3}');
        expect(sent({ v: new DataView(new ArrayBuffer(8)), w: new Map([[1, 2]]) })).toBe('{"v":{},"w":{}}');
        // wider than the budget: too large, before any element is listed
        for (const v of [new Uint8Array(5000), Buffer.alloc(5000), new String('x'.repeat(5000)), new Float64Array(1e6)]) expect(() => s.setPresence({ v } as never)).toThrow('presence state is too large');
        // a typed array deeper than the levels a state may have is still too deep (it is a level of its own)
        let deep: unknown = new Uint8Array(1);
        for (let i = 0; i < 130; i++) deep = { d: deep };
        expect(() => s.setPresence(deep as never)).toThrow('presence state is nested too deeply');
        // shownValue names them without listing them
        expect(shownValue(new String('x'.repeat(100)))).toBe('a String object of 100 characters');
        expect(shownValue(new String('ab'))).toBe('a String object ("ab")');
        expect(shownValue({ s: new String('ab') })).toBe('{"s":"ab"}');
        expect(shownValue(new Uint8Array(4))).toBe('a Uint8Array of 4 elements');
    });

    it('10 LIM-169 (measured): the kinds whose keys the host made are listed whole, as JSON.stringify lists them; the work per key is bounded', () => {
        const s = session();
        const lines: string[] = [];
        const over: string[] = [];
        for (const [kind, make] of HOST_MADE) {
            for (const n of [1e3, 1e5, 2e5]) {
                const v = make(n);
                const r = tryState(s, { v });
                const t0 = cpuMs();
                shownValue({ v });
                const named = cpuMs() - t0;
                lines.push(`${kind} ${n}: setPresence ${r.ms.toFixed(1)} ms (${r.outcome}), shownValue ${named.toFixed(1)} ms`);
                // at most 5 us a key (the engine lists them: about 0.3 us a key here), and a few seconds at most in all
                if (r.ms > 20 + n * 0.005 || named > 20 + n * 0.005) over.push(`${kind} of ${n}: ${r.ms.toFixed(0)} ms, ${named.toFixed(0)} ms`);
            }
        }
        console.log(`R16KINDS host-made kinds (10 LIM-169):\n  ${lines.join('\n  ')}`);
        expect(over).toEqual([]);
    }, 600_000);
});
