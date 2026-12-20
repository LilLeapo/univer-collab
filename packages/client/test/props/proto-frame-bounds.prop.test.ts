/**
 * Family frame-bounds (7 bugs: R15P-B4, R16P-B4-G08a, R22P-B2, R6P-A1, R9P-QB1, R26P-B3, and the depth half of R2P-12 in
 * proto-stack-exhaustion): the depth and the size that count are those of the text: what `JSON.stringify` writes of a
 * state, what the server reads back from a frame. The checks agree with the text and with each other, and the session
 * sends what the server takes.
 *
 * - FB1, 05 REQ-P63 / REQ-P65 / REQ-P66 (R15P-B4, R26P-B3, R9P-QB1): `nestsDeeperThan(v, max, ∞, true)` is "the text of
 *   `v` is deeper than `max`" for host values: an object with a `toJSON` (giving a primitive) is one value whatever it holds
 *   (a deep member, a reference back), a Number or Boolean object and a raw JSON value are values of no level whatever
 *   they hold, an inherited member is in no text; and `nestsDeeperThan(JSON.parse(t), max)` is "t is deeper than max".
 * - FB2, 07 REQ-C80 / REQ-C27 / REQ-C44: `setPresence` of states MAX_PRESENCE_DEPTH levels deep, give or take two, with
 *   such leaves, says "nested too deeply" exactly when the text is deeper than MAX_PRESENCE_DEPTH.
 * - FB3, 05 REQ-P66: a text with an escape this engine writes otherwise, at most MAX_FRAME_DEPTH levels deep, is read a
 *   second time (`readText`) without the reading failing: `parseWritten`'s fault carries no error.
 * - FB4, 05 REQ-P30 / REQ-P8 (point 4): a presence frame is taken exactly when its state is at most MAX_PRESENCE_DEPTH deep and the
 *   frame at most MAX_FRAME_DEPTH; else "presence: too deep" or "frame is nested too deeply".
 * - FB5, 05 REQ-P68 / 07 REQ-C27 / REQ-C88 / 05 REQ-P30: a live session with raw JSON values in its state and a clock
 *   that reads NaN or ±Infinity: the presence it sends is its canonical text and taken by the server's parser at the
 *   limit the session checked; every frame it sends is taken by `parseClientMessage`; a presence the server refused
 *   ("presence: ...") is not sent after the next welcome.
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import { check, holds, propsSeed, rngOf, show, total } from '../../../testkit/src/props/harness';
import { LIMITS, MAX_PRESENCE_DEPTH, nestsDeeperThan, parseClientMessage, parseWritten } from '@univer-collab/protocol';
import { RECONNECT_MOST_MS } from '@univer-collab/protocol';
import { hostValue, kinds, nest, newProbe, stringified, textDepth } from './proto-values';
import { Peer } from './proto-peer';

const SEED = propsSeed(20271304);
const rawJSON = (JSON as unknown as { rawJSON(t: string): object }).rawJSON;

/** a leaf the engine writes as one value, or as nothing of its own members */
function leafOf(k: number): { name: string; leaf: unknown } {
    switch (k) {
        case 0:
            return { name: '1', leaf: 1 };
        case 1:
            return { name: 'new Number(1)', leaf: new Number(1) };
        case 2:
            return { name: 'new Boolean(true)', leaf: new Boolean(true) };
        case 3:
            return { name: 'JSON.rawJSON("1")', leaf: rawJSON('1') };
        case 4:
            return { name: 'a toJSON with a deep member', leaf: { toJSON: () => 1, deep: nest(6) } };
        case 5:
            return { name: 'an object inheriting a deep member', leaf: Object.create({ deep: nest(6) }) };
        case 6: {
            const b = new Number(2) as unknown as Record<string, unknown>;
            b.inside = { x: nest(4) };
            return { name: 'a Number object holding a deep member', leaf: b };
        }
        case 7:
            return { name: 'a String object', leaf: new String('s') };
        case 8:
            return { name: '{}', leaf: {} };
        default:
            return { name: 'a Boolean object without a prototype', leaf: Object.setPrototypeOf(new Boolean(false), null) };
    }
}

describe('frame-bounds: the depth and the size that count are the text\'s', () => {
    it('FB1, REQ-P63 / REQ-P65 / REQ-P66: nestsDeeperThan is the depth of the text, written and read', () => {
        check(SEED, 1500, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const p = newProbe();
            let v: unknown = hostValue(r, { depth: r.int(0, 5), width: r.int(0, 4), kinds: kinds('toJSONPrim', 'toJSONUndef', 'typedToJSON', 'box', 'shapedBox', 'raw', 'inherited', 'deep', 'strobj', 'typed', 'emptyish', 'holes', 'omitted', 'getters', 'proxyArray', 'share', 'longKey'), wide: 6, diamond: 6 }, p);
            // a leaf of FB2's kinds below a nest, sometimes exactly at the bound
            if (r.int(0, 2) === 0) v = nest(r.int(0, 30), leafOf(r.int(0, 9)).leaf);
            // a toJSON holding a reference back to the top: a value of its own, no cycle in the text
            if (r.int(0, 4) === 0 && typeof v === 'object' && v !== null && !Object.isFrozen(v) && !Array.isArray(v)) {
                try {
                    (v as Record<string, unknown>).back = { toJSON: () => 'b', top: v };
                } catch {
                    // a value that takes no member (a String object's index, a proxy): left as it is
                }
            }
            const truth = stringified(v);
            if (!('text' in truth) || truth.text === undefined) return;
            const text: string = truth.text;
            const depth = textDepth(text);
            const max = Math.max(1, r.int(0, 2) === 0 ? depth + r.int(-1, 1) : r.int(1, 40));
            const got = total('REQ-P63', 'nestsDeeperThan', () => nestsDeeperThan(v, max, Infinity, true));
            holds(got === depth > max, 'REQ-P63,REQ-P65', () => `nestsDeeperThan(${text.slice(0, 200)}, ${max}, written) is ${got}; the text is ${depth} deep`);
            const read: unknown = JSON.parse(text);
            const back = total('REQ-P66', 'nestsDeeperThan', () => nestsDeeperThan(read, max));
            holds(back === depth > max, 'REQ-P66', () => `nestsDeeperThan of ${text.slice(0, 200)} read back, ${max}: ${back}; the text is ${depth} deep`);
        }));
    });

    it('FB2, REQ-C80 / REQ-C27 / REQ-C44: setPresence says "nested too deeply" exactly when the text is deeper than MAX_PRESENCE_DEPTH', () => {
        check(SEED + 1, 300, fc.property(fc.integer({ min: MAX_PRESENCE_DEPTH - 3, max: MAX_PRESENCE_DEPTH + 2 }), fc.integer({ min: 0, max: 9 }), fc.boolean(), (levels, k, inArray) => {
            const { name, leaf } = leafOf(k);
            const inner = nest(levels - 1, inArray ? [leaf] : { x: leaf });
            const state = nest(1, inner) as Record<string, unknown>;
            const text = JSON.stringify(state);
            const deep = textDepth(text) > MAX_PRESENCE_DEPTH;
            const peer = new Peer();
            try {
                let err: unknown = null;
                try {
                    peer.session.setPresence(state as never);
                } catch (e) {
                    err = e;
                }
                const said = err instanceof Error ? err.message : String(err);
                if (deep) holds(said === 'presence state is nested too deeply', 'REQ-C80,REQ-C44', () => `a state ${textDepth(text)} deep with ${name}: ${err === null ? 'taken' : said}`);
                else holds(err === null, 'REQ-C80,REQ-C27', () => `a state ${textDepth(text)} deep (text of ${text.length}) with ${name}: refused, ${said}`);
            } finally {
                peer.end();
            }
        }));
    });

    it('FB3, REQ-P66: a text at most MAX_FRAME_DEPTH deep is read a second time without the reading failing', () => {
        check(SEED + 2, 300, fc.property(fc.integer({ min: LIMITS.MAX_FRAME_DEPTH - 6, max: LIMITS.MAX_FRAME_DEPTH + 4 }), fc.array(fc.boolean(), { minLength: 140, maxLength: 140 }), fc.constantFrom('"\\u0041"', '"a\\/b"', '"\\u00e9"'), fc.constantFrom('string', 'number'), (levels, arrays, escaped, extra) => {
            // `levels` levels of objects and arrays, the innermost holding a string written otherwise by this engine
            let text = extra === 'string' ? escaped : `[${escaped},1.5]`;
            if (extra === 'number') levels -= 1;
            for (let i = 0; i < levels; i++) text = arrays[i] ? `[${text}]` : `{"k":${text}}`;
            const depth = textDepth(text);
            const got = total('REQ-P66', 'parseWritten', () => parseWritten(text));
            holds('fault' in got, 'REQ-P58', () => `a text with ${escaped} was taken as written`);
            if (depth <= LIMITS.MAX_FRAME_DEPTH) holds(!('error' in got), 'REQ-P66', () => `a text ${depth} deep (at most ${LIMITS.MAX_FRAME_DEPTH}): the second reading failed (${'fault' in got ? got.fault : ''})`);
        }));
    });

    it('FB4, REQ-P30 / REQ-P8: a presence frame is taken exactly when its state and the frame are within their depths', () => {
        check(SEED + 3, 300, fc.property(fc.integer({ min: MAX_PRESENCE_DEPTH - 4, max: LIMITS.MAX_FRAME_DEPTH + 2 }), fc.boolean(), (levels, arrays) => {
            let s = '1';
            for (let i = 0; i < levels - 1; i++) s = arrays && i % 2 ? `[${s}]` : `{"d":${s}}`;
            s = `{"top":${s}}`;
            const frame = `{"type":"presence","state":${s}}`;
            const stateDepth = textDepth(s);
            const got = total('REQ-P30', 'parseClientMessage', () => parseClientMessage(frame));
            const want = textDepth(frame) > LIMITS.MAX_FRAME_DEPTH ? 'frame is nested too deeply' : stateDepth > MAX_PRESENCE_DEPTH ? 'presence: too deep' : 'taken';
            const said = got.ok ? 'taken' : got.error;
            holds(said === want, 'REQ-P30,REQ-P8', () => `a presence frame whose state is ${stateDepth} deep: ${said}, not ${want}`);
        }));
    });

    it('FB5, REQ-P68 / REQ-C27 / REQ-C88 / REQ-P30: the session sends what the server takes, and not again what it refused', () => {
        const RAWS = ['1e5', '1E2', '1e20', '1e21', '1.5e3', '-0', '1.0', '0.0000001', '123456789012345678901234567890', '7', '"x"', 'true', 'null', '1e400'];
        check(SEED + 4, 300, fc.property(fc.gen(), (g) => {
            const r = rngOf(g);
            const most = r.int(16, 300);
            const peer = new Peer({ limits: { MAX_PRESENCE_CHARS: most } });
            try {
                peer.live();
                // a state of raw JSON values about as long as the limit: written one way, read back another
                const n = r.int(1, Math.max(1, Math.floor(most / 4)));
                const state = { a: Array.from({ length: n }, () => rawJSON(RAWS[r.int(0, RAWS.length - 1)]!)), s: 'z'.repeat(r.int(0, 20)) };
                let taken = true;
                try {
                    peer.session.setPresence(state as never);
                } catch {
                    taken = false;
                }
                peer.runTasks();
                const sent = peer.link!.sent.filter((f) => f.startsWith('{"type":"presence"'));
                if (taken) {
                    holds(sent.length > 0, 'REQ-C27', () => `a state setPresence took was not sent`);
                    const frame = sent.at(-1)!;
                    const stateText = frame.slice('{"type":"presence","state":'.length, -1);
                    holds(JSON.stringify(JSON.parse(stateText)) === stateText, 'REQ-P68', () => `the presence sent, ${stateText.slice(0, 120)}, is not its canonical text`);
                    holds(stateText.length <= most, 'REQ-P68,REQ-C27', () => `the presence sent is ${stateText.length} characters as the server measures it; the limit is ${most}`);
                    const parsed = parseClientMessage(frame);
                    holds(parsed.ok, 'REQ-P68,REQ-P30', () => `the server's parser refused the presence sent: ${parsed.ok ? '' : parsed.error}`);
                    // the server refuses it after all: not sent again after the next welcome (REQ-C88)
                    peer.deliver({ type: 'error', code: 'PROTOCOL', msg: 'presence: too large', fatal: false });
                    peer.drop();
                    peer.clock.advance(RECONNECT_MOST_MS + 1);
                    peer.open();
                    peer.welcome();
                    peer.runTasks();
                    const again = peer.link!.sent.filter((f) => f.startsWith('{"type":"presence"'));
                    holds(peer.links.length >= 2 && again.length === 0, 'REQ-C88', () => `after the server refused the presence, ${peer.links.length} connections; sent again: ${show(again)}`);
                }
                // a clock that reads what is no number: every frame the session sends is still one the server takes
                const reading = [Number.NaN, Infinity, -Infinity][r.int(0, 2)]!;
                (peer.clock as { now: () => number }).now = () => reading;
                peer.clock.advance(60_000);
                for (const f of peer.links.flatMap((l) => l.sent)) {
                    const m = parseClientMessage(f);
                    holds(m.ok, 'REQ-P30,REQ-C27', () => `with a clock reading ${reading}, the session sent ${f.slice(0, 120)}, which the server refuses: ${m.ok ? '' : m.error}`);
                }
            } finally {
                peer.end();
            }
        }));
    });
});
