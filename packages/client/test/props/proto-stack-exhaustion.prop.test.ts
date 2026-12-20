/**
 * Family stack-exhaustion of the protocol batch (R2P-12, R6P-B2, R16P-B4-G08b, R19P-B1): what the stack running out does
 * to the session's copy of an edit, to `parseWritten`, to the frame parsers and to a frame's handling.
 *
 * - SE1, 07 REQ-C71 / REQ-C105 / REQ-C85, 05 REQ-P66: an element of a flush whose copy runs out of the host's stack, at any
 *   stage of the copy (its `toJSON`, the reading of its text, the writing back of what was read, the check of the copy),
 *   is copied again, the flush whole, in up to RECOPIES (2) later steps: an element whose copy runs out in at most two
 *   steps is sent exactly once and nothing is told; one that runs out in three is no operation, told once
 *   (CAPTURE_FAILED), and never sent. What comes out of the host's call is nothing or the stack's RangeError.
 * - SE2, 05 REQ-P66: `parseWritten` of a text with an escape, nested up to 3 * 10^5 levels, never throws: the value read,
 *   whose writing is the text, or a fault that carries what was caught (the stack's RangeError of the write back).
 * - SE3, 05 REQ-P8 (point 4): a frame (of either direction) is refused as "frame is nested too deeply" exactly when it is
 *   nested deeper than MAX_FRAME_DEPTH, up to 10^5 levels, and neither parser throws.
 * - SE4, 07 REQ-C33: what a frame's handling throws (the clock's `now` throws any value, in a welcome or in the ack after
 *   which the next changeset goes out) restarts the session with reason `protocol` and the words of 05 REQ-P46; the
 *   session asks for a snapshot at once and is live after the answer.
 * - SE5, 07 REQ-C46 / 08 INV-10: a flush of up to 220 000 operations (past the engine's limit on the arguments of one
 *   call) is taken one by one: nothing throws, and close() accounts for every one of them.
 *
 * Deviations (said so in the record): SE1 replaces `JSON.stringify`, `JSON.parse` and `Object.keys` for the run (each
 * throws only for the one marked element's copy, in the steps the property says; restored in `finally`): the host's
 * stack cannot be made to run out at a chosen stage of a copy otherwise (REQ-C71 names a host that replaced a built-in
 * as the other cause of an UNREADABLE_OP). SE4 gives the scripted peer a clock of its own (a subclass of its FakeClock).
 */
import { describe, it } from 'vitest';
import fc from 'fast-check';
import type { Op } from '@univer-collab/ot';
import type { Rng } from '../../../testkit/src/rng';
import { check, holds, propsSeed, rngOf, show, total } from '../../../testkit/src/props/harness';
import { LIMITS, parseClientMessage, parseServerMessage, parseWritten, reasonOf } from '@univer-collab/protocol';
import { emptyBook } from '@univer-collab/ot';
import { ModelEditor } from '../../src/index';
import { FakeClock, Peer } from './proto-peer';
import { textDepth } from './proto-values';

const SEED = propsSeed(20271305);
const SHRINKS = 100;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[r.int(0, xs.length - 1)]!;
const STACK_OUT = 'Maximum call stack size exceeded';
const overflow = (): RangeError => new RangeError(STACK_OUT);
const isOverflow = (e: unknown): boolean => e instanceof RangeError && e.message.startsWith(STACK_OUT);
const said = (x: unknown): string => {
    try {
        return String(x);
    } catch {
        return 'an unprintable value';
    }
};
/** REQ-C71 (RECOPIES): the steps a flush whose copy runs out is copied again in */
const RECOPIES = 2;

/** a cell write whose value is `v` (row r) */
const cellOp = (r: number, v: string): Op => ({ t: 'cells.set', sheet: 's1', cells: { [r]: { 0: { c: { v, t: 1 } } } } }) as unknown as Op;
const markOf = (i: number): string => `mk${i}.`;
/** how often each mark is in the submits the session sent on every connection */
function sentMarks(peer: Peer, n: number): number[] {
    const text = peer.frames(true).filter((m) => m.type === 'submit').map((m) => JSON.stringify(m.ops)).join('\n');
    return Array.from({ length: n }, (_, i) => text.split(markOf(i)).length - 1);
}

describe('stack-exhaustion (protocol): a stack that runs out loses no edit and takes nothing down', () => {
    it('SE1, REQ-C71 / REQ-C105 / REQ-C85 / REQ-P66: a copy that runs out at any stage is copied again in up to RECOPIES later steps, then is no operation, told once', () => {
        type Stage = 'toJSON' | 'parse' | 'writeBack' | 'check';
        const realStringify = JSON.stringify;
        const realParse = JSON.parse;
        const realKeys = Object.keys;
        const hasOwn = Object.prototype.hasOwnProperty;
        let arm: { stage: Stage; mark: string; original: object; patch: object } | null = null;
        /** the copies of the marked element run out in this step */
        let running = false;
        const tally: Record<string, number> = {};
        JSON.stringify = function (this: unknown, v: unknown, ...rest: unknown[]): string {
            if (running && arm?.stage === 'writeBack' && v !== null && typeof v === 'object' && v !== arm.original && (v as { t?: unknown }).t === 'cells.set') {
                const t = realStringify(v);
                if (typeof t === 'string' && t.includes(arm.mark)) throw overflow();
            }
            return (realStringify as (...a: unknown[]) => string).call(JSON, v, ...rest);
        } as typeof JSON.stringify;
        JSON.parse = function (this: unknown, text: string, ...rest: unknown[]): unknown {
            if (running && arm?.stage === 'parse' && typeof text === 'string' && text.startsWith('{"t":"cells.set"') && text.includes(arm.mark)) throw overflow();
            return (realParse as (...a: unknown[]) => unknown).call(JSON, text, ...rest);
        } as typeof JSON.parse;
        Object.keys = function (o: object): string[] {
            if (running && arm?.stage === 'check' && o !== null && typeof o === 'object' && o !== arm.patch && hasOwn.call(o, 'c')) {
                const c = (o as { c?: unknown }).c;
                const v = c !== null && typeof c === 'object' ? (c as { v?: unknown }).v : undefined;
                if (typeof v === 'string' && v.startsWith(arm.mark)) throw new TypeError('a built-in the host replaced threw');
            }
            return realKeys(o);
        } as typeof Object.keys;
        try {
            check(
                SEED,
                400,
                fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                    const r = rngOf(g);
                    const n = r.int(1, 5);
                    const at = r.int(0, n - 1);
                    const stage = pick(r, ['toJSON', 'parse', 'writeBack', 'check'] as const);
                    /** the steps (from the first) in which every copy of the marked element runs out */
                    const k = r.int(0, 4);
                    const acts = ['pump', ...Array.from({ length: 5 }, () => pick(r, ['pump', 'tick'] as const))] as const;
                    // the write back happens only for a text with an escape (05 REQ-P58 point 2)
                    const ops = Array.from({ length: n }, (_, i) => cellOp(i, i === at && stage === 'writeBack' ? `${markOf(i)}\n` : `${markOf(i)}${pick(r, ['', ' x', '\t'])}`));
                    const target = ops[at] as unknown as { cells: Record<number, Record<number, object>> };
                    const element: unknown = stage === 'toJSON' ? { toJSON: () => (running ? (() => { throw overflow(); })() : ops[at]) } : ops[at];
                    let handed = false;
                    let ready = false;
                    class Flushing extends ModelEditor {
                        override flush(f?: boolean): Op[] {
                            const own = super.flush(f);
                            if (handed || !ready) return own;
                            handed = true;
                            return ops.map((o, i) => (i === at ? element : o)) as Op[];
                        }
                    }
                    const peer = new Peer({ editor: new Flushing(emptyBook()) });
                    const thrown: string[] = [];
                    let sent: number[] = [];
                    let captureFailed: unknown[][] = [];
                    try {
                        peer.live();
                        ready = true;
                        arm = { stage, mark: markOf(at), original: ops[at] as object, patch: target.cells[at]![0]! };
                        acts.forEach((act, i) => {
                            running = i < k;
                            try {
                                if (act === 'pump') peer.session.pump();
                                else peer.session.tick();
                            } catch (e) {
                                if (!isOverflow(e)) thrown.push(`${act}() threw ${said(e)}`);
                            } finally {
                                running = false;
                            }
                        });
                        // then every changeset is answered, and what waits goes out
                        for (let i = 0; i < 12; i++) {
                            peer.ack();
                            peer.runTasks();
                            peer.session.pump();
                        }
                        sent = sentMarks(peer, n);
                        captureFailed = peer.heard('error').filter((a) => (a[0] as { code?: string }).code === 'CAPTURE_FAILED');
                    } finally {
                        arm = null;
                        running = false;
                        peer.end();
                    }
                    const name = `${n} ops, the element at ${at} runs out at ${stage} in the first ${k} steps (${acts.join(', ')})`;
                    tally[k <= RECOPIES ? 'taken' : 'refused'] = (tally[k <= RECOPIES ? 'taken' : 'refused'] ?? 0) + 1;
                    holds(thrown.length === 0, 'REQ-C85,REQ-C71', () => `${name}: ${thrown.join('; ')}`);
                    if (k <= RECOPIES) {
                        holds(sent.every((c) => c === 1), 'REQ-C71,REQ-C105,REQ-P66', () => `${name}: each edit's mark sent ${show(sent)} times, not once each`);
                        holds(captureFailed.length === 0, 'REQ-C71,REQ-C105', () => `${name}: told ${show(captureFailed)}`);
                    } else {
                        holds(sent[at] === 0, 'REQ-C71,REQ-C105', () => `${name}: the element copied in a third step was sent ${sent[at]} times`);
                        holds(captureFailed.length === 1, 'REQ-C71,REQ-C105', () => `${name}: CAPTURE_FAILED told ${captureFailed.length} times, not once`);
                        holds(sent.every((c) => c <= 1), 'REQ-C71', () => `${name}: marks sent ${show(sent)} times`);
                    }
                })
            );
        } finally {
            JSON.stringify = realStringify;
            JSON.parse = realParse;
            Object.keys = realKeys;
        }
        holds((tally.taken ?? 0) > 100 && (tally.refused ?? 0) > 50, 'generator', () => show(tally));
    });

    it('SE2, REQ-P66: parseWritten of a deep text with an escape never throws: the value written as the text, or a fault with what was caught', () => {
        check(
            SEED + 1,
            16,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const depth = pick(r, [r.int(129, 2000), r.int(2000, 30_000), r.int(30_000, 300_000), pick(r, [20_000, 100_000, 300_000])]);
                const shape = pick(r, ['object', 'array', 'both'] as const);
                const escape = pick(r, ['\\n', '\\"', '\\\\', '\\t']);
                const open: string[] = [];
                const close: string[] = [];
                for (let i = 0; i < depth - 1; i++) {
                    const arr = shape === 'array' || (shape === 'both' && i % 2 === 1);
                    open.push(arr ? '[' : '{"a":');
                    close.push(arr ? ']' : '}');
                }
                const text = `${open.join('')}"x${escape}"${close.reverse().join('')}`;
                let got: ReturnType<typeof parseWritten> | null = null;
                let threw: unknown = null;
                try {
                    got = parseWritten(text);
                } catch (e) {
                    threw = e;
                }
                const name = `a text ${depth} levels deep (${shape}) holding "x${escape}"`;
                holds(got !== null, 'REQ-P66', () => `${name}: parseWritten threw ${said(threw)}`);
                if ('value' in got!) {
                    let back: unknown;
                    try {
                        back = JSON.stringify(got.value);
                    } catch (e) {
                        back = e;
                    }
                    holds(back === text, 'REQ-P66,REQ-P58', () => `${name}: the value taken is not written as the text`);
                } else {
                    const f = got!;
                    holds('error' in f && isOverflow(f.error), 'REQ-P66', () => `${name}: refused (${f.fault}) without the stack's RangeError it caught (${'error' in f ? said(f.error) : 'no error'})`);
                }
            })
        );
    });

    it('SE3, REQ-P8: a frame is refused as nested too deeply exactly when it is deeper than MAX_FRAME_DEPTH; neither parser throws', () => {
        const CLIENT = ['{"type":"ping","t":0', '{"type":"presence","state":{"a":1}', '{"type":"submit","seq":1,"rev":0,"ops":[]'];
        const SERVER = ['{"type":"pong","t":0', '{"type":"ack","seq":1,"rev":1,"h":"x"', '{"type":"error","code":"PROTOCOL","msg":"m","fatal":false'];
        check(
            SEED + 2,
            400,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const client = pick(r, [true, false]);
                const head = pick(r, client ? CLIENT : SERVER);
                // the member's own levels: the frame is one more
                const levels = pick(r, [r.int(LIMITS.MAX_FRAME_DEPTH - 6, LIMITS.MAX_FRAME_DEPTH + 4), r.int(1, 400), pick(r, [1_000, 10_000, 100_000])]);
                const shape = pick(r, ['object', 'array', 'both'] as const);
                let open = '';
                let close = '';
                for (let i = 0; i < levels; i++) {
                    const arr = shape === 'array' || (shape === 'both' && i % 2 === 1);
                    open += arr ? '[' : '{"d":';
                    close = (arr ? ']' : '}') + close;
                }
                const member = `${open}1${close}`;
                const frame = `${head},"x":${member}}`;
                const depth = levels + 1;
                const got = total('REQ-P8', client ? 'parseClientMessage' : 'parseServerMessage', () => (client ? parseClientMessage(frame) : parseServerMessage(frame)));
                const deep = got.ok ? false : got.error === 'frame is nested too deeply';
                holds(deep === depth > LIMITS.MAX_FRAME_DEPTH, 'REQ-P8', () => `${head.slice(0, 30)}… with a member ${levels} levels deep (${shape}; the frame ${depth}): ${got.ok ? 'taken' : got.error}`);
                if (depth <= 400) holds(textDepth(frame) === depth, 'generator', () => `depth ${textDepth(frame)} ≠ ${depth}`);
            })
        );
    });

    it('SE4, REQ-C33: what a frame\'s handling throws restarts the session with reason protocol, saying what was thrown', () => {
        class ThrowingClock extends FakeClock {
            armed = 0;
            x: unknown = null;
            override now(): number {
                if (this.armed > 0 && --this.armed === 0) throw this.x;
                return super.now();
            }
        }
        const tally: Record<string, number> = {};
        check(
            SEED + 3,
            200,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const where = pick(r, ['welcome', 'ack'] as const);
                const k = r.int(0, 7);
                const x: unknown = [() => 'clock broke', () => new Error('the clock broke'), () => null, () => undefined, () => 7, () => ({}), () => Object.create(null), overflow][k]!();
                const clock = new ThrowingClock();
                const editor = new ModelEditor(emptyBook());
                const peer = new Peer({ editor, options: { clock } });
                let consumed = false;
                let phaseAfter = '';
                let asked = false;
                let resyncs: unknown[][] = [];
                let phaseEnd = '';
                try {
                    peer.live();
                    if (where === 'welcome') {
                        peer.drop();
                        clock.advance(0);
                        peer.open();
                    } else {
                        editor.local(cellOp(1, 'a1'));
                        peer.session.pump();
                        editor.local(cellOp(2, 'a2'));
                        peer.session.pump();
                    }
                    const before = peer.frames().length;
                    // the first read of the clock is the slice's start, before the frame is handled; the second, in its handling
                    clock.armed = 2;
                    clock.x = x;
                    if (where === 'welcome') peer.welcome();
                    else peer.ack();
                    consumed = clock.armed === 0;
                    clock.armed = 0;
                    phaseAfter = peer.session.phase;
                    asked = peer.frames().slice(before).some((m) => m.type === 'hello' && m.snapshot !== false);
                    // the answer to the hello: a snapshot welcome
                    peer.welcome();
                    peer.runTasks();
                    resyncs = peer.heard('resync');
                    phaseEnd = peer.session.phase;
                } finally {
                    peer.end();
                    clock.timers.clear();
                }
                tally[consumed ? 'thrown in handling' : 'not thrown'] = (tally[consumed ? 'thrown in handling' : 'not thrown'] ?? 0) + 1;
                if (!consumed) return;
                const name = `the clock threw ${said(x)} in the handling of the ${where}`;
                holds(peer.escaped.length === 0 && clock.escaped.length === 0, 'REQ-C33', () => `${name}: it came out (${show(peer.escaped.map(said))})`);
                holds(phaseAfter === 'resyncing' && asked, 'REQ-C33', () => `${name}: the session was ${phaseAfter} and ${asked ? 'asked' : 'did not ask'} for a snapshot`);
                const info = resyncs.at(-1)?.[0] as { reason?: string; detail?: string } | undefined;
                const want = `could not handle a message: ${reasonOf(x)}`;
                holds(info?.reason === 'protocol' && info.detail === want, 'REQ-C33,REQ-P46', () => `${name}: resync ${show(info)}, not protocol "${want}"`);
                holds(phaseEnd === 'live', 'REQ-C33', () => `${name}: ${phaseEnd} after the snapshot welcome`);
            })
        );
        holds((tally['thrown in handling'] ?? 0) > 150, 'generator', () => show(tally));
    });

    it('SE5, REQ-C46 / INV-10: a flush longer than the engine takes as the arguments of one call is taken one by one, every operation accounted for', () => {
        const tally = { big: 0 };
        check(
            SEED + 4,
            5,
            fc.property(fc.limitShrink(fc.gen(), SHRINKS), (g) => {
                const r = rngOf(g);
                const big = r.int(0, 4) > 0;
                const n = big ? r.int(125_000, 200_000) : r.int(1, 60);
                if (big) tally.big++;
                const ops = Array.from({ length: n }, (_, i) => cellOp(i % 8, `v${i}`));
                let handed = false;
                let ready = false;
                class Flushing extends ModelEditor {
                    override flush(f?: boolean): Op[] {
                        const own = super.flush(f);
                        if (handed || !ready) return own;
                        handed = true;
                        return ops;
                    }
                }
                const peer = new Peer({ editor: new Flushing(emptyBook()) });
                let threw: unknown = null;
                let lost: { discarded: Op[]; uncertain: Op[] } | null = null;
                try {
                    peer.live();
                    ready = true;
                    try {
                        peer.session.pump();
                    } catch (e) {
                        threw = e;
                    }
                    for (let i = 0; i < 4 && lost === null; i++) {
                        try {
                            lost = peer.session.close();
                        } catch (e) {
                            threw ??= e;
                        }
                    }
                } finally {
                    peer.end();
                }
                const name = `a flush of ${n} operations`;
                holds(threw === null, 'REQ-C46', () => `${name}: threw ${said(threw)}`);
                const accounted = lost === null ? -1 : lost.discarded.length + lost.uncertain.length;
                holds(accounted === n, 'REQ-C46,INV-10', () => `${name}: close() accounted for ${accounted}`);
            })
        );
        holds(tally.big >= 1, 'generator', () => show(tally));
    });
});
