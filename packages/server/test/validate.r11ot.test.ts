/**
 * R11T-A1 / R11T-A2 (round 11 reviewer A's s1 and r1), through a real room: a submit of nearly a frame that holds one
 * object of many keys of two CJK characters (the worst key shape measured, R10 QA3) in a style's colour, in a cell's
 * value or in an opaque mutation's params; refused and accepted. The style rules wrote and sorted `canon` texts of the
 * colour and copied it into each decoration: refusing a text group whose decorations lack the colour took 4.46 times
 * 02 REQ-M53 through a room (35.6 yardsticks a character), the text group in normal form 1.64 (and its apply 2.08
 * times REQ-M47); the opaque mutation's apply is hashed through the `canon` text of its mutations (REQ-M47's M).
 * The room's own calls of `validateOps` and `tryApplyOps` are timed (the module is wrapped with `vi.mock`, as
 * `validate.r10ot.test.ts` does), so is the whole submit (`room.receive`, the storage in memory), and so is what a
 * session does with the entry (`validateOps`, then `tryApplyOps` without a budget, on the ops of the `op` frame's text).
 * Each round is measured between two yardsticks, and each part is held to its statement in the unit of its own round
 * (the smaller of the two); the best round of each part counts. At least MIN_ROUNDS rounds; while a part has no round
 * within its statement, more, up to MAX_ROUNDS: a busy machine gets more chances at a quiet round, and a part that is
 * over its statement in every round still fails. The case used to take the smallest yardstick of the whole case and
 * the best time of each part over three rounds, which may come from different moments: under load in between, a ratio
 * went over 1 in three whole-unit runs and not alone (second spec review, spec-tidy item 14). The yardstick itself is
 * the best of three short runs and a part is one long run, so heavy load (the whole unit project beside other work,
 * load 15-30 on 8 cores) still raised the opaque mutation's apply over 1 in all three rounds once; hence the extra
 * rounds. The bounds and their units are unchanged.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ClientMessage, ServerMessage } from '@univer-collab/protocol';
import type { Connection, RoomOptions } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { chainHash, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { cjk2, manyKeys, STYLE_PLACES } from '../../ot/test/keyshapes';
import { cpuNs, yardstick } from '../../ot/test/yardstick';
import { MemoryStorage, Room } from '../src/index';

const rec = vi.hoisted(() => ({ apply: [] as { ns: number; work: number; chars: number }[], validate: [] as { ns: number; chars: number; verdict: string | null }[], raw: {} as { validateOps?: (ops: unknown, opts?: object) => string | null; tryApplyOps?: (b: Book, ops: readonly Op[]) => { ok: boolean } } }));

vi.mock('@univer-collab/ot', async (importOriginal) => {
    const orig = await importOriginal<typeof import('@univer-collab/ot')>();
    const cpu = (): number => {
        const u = process.threadCpuUsage();
        return (u.user + u.system) * 1000;
    };
    rec.raw.validateOps = orig.validateOps as never;
    rec.raw.tryApplyOps = orig.tryApplyOps as never;
    return {
        ...orig,
        validateOps: (ops: unknown, opts?: Parameters<typeof orig.validateOps>[1]) => {
            const t0 = cpu();
            const r = orig.validateOps(ops, opts);
            rec.validate.push({ ns: cpu() - t0, chars: JSON.stringify(ops).length, verdict: r });
            return r;
        },
        tryApplyOps: (b: Book, ops: readonly Op[], extra?: Parameters<typeof orig.tryApplyOps>[2]) => {
            let work = 0;
            const wrapped = extra
                ? (bk: Book, op: Op, u: { work: number }) => {
                    const r = extra(bk, op, u as never);
                    work = u.work;
                    return r;
                }
                : undefined;
            const t0 = cpu();
            const r = orig.tryApplyOps(b, ops, wrapped as never);
            const ns = cpu() - t0;
            if (extra) rec.apply.push({ ns, work, chars: JSON.stringify(ops).length });
            return r;
        },
    };
});

/** 02 REQ-M53: yardsticks a character of validation; REQ-M47: a unit of work, a character, a character of M, units a call */
const VALIDATE_UNIT = 8;
const APPLY_UNIT = 16;
const CHAR_UNIT = 2;
const MUTS_UNIT = 2;
const CALL_WORK = 2;

/** rounds a case runs at least, and at most while a part has no round within its statement */
const MIN_ROUNDS = 3;
const MAX_ROUNDS = 12;

const OPTS: RoomOptions = { clientId: (key) => key, families: ['cf'] };
const yieldLoop = (): Promise<unknown> => new Promise((resolve) => setImmediate(resolve));
const hello = (client: string, number: number): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: client, conn: number, families: ['cf'] });
function conn(): Connection & { sent: ServerMessage[] } {
    const c = { sent: [] as ServerMessage[], send: (m: ServerMessage) => void c.sent.push(m), close: () => {} };
    return c;
}
/** REQ-M47's M: the characters of the muts of the opaque and exclusive operations */
const mutsChars = (ops: Op[]): number => ops.reduce((n, op) => n + (op.t === 'opaque' || op.t === 'exclusive' ? JSON.stringify(op.muts).length : 0), 0);

/** the submit's text, with room for the frame's envelope */
const BUDGET = 4 * 1024 * 1024 - 400;
const PLACES: (keyof typeof STYLE_PLACES)[] = [
    'a cells.set, a text group whose decorations lack the text colour',
    'a cells.set, a text group in normal form (the colour four times)',
    'a sheet.insert, a cell style whose decorations lack the text colour',
    'a sheet.insert, a cell style in normal form (the colour four times)',
    'a cells.set, a cell\'s value that is an object',
    'an opaque mutation\'s params',
];

describe('R11T-A1 / R11T-A2 / 02 REQ-M53 / REQ-M47 / 05 §14: a frame of one object of many keys of two CJK characters in a style, a value or a mutation, through a room', () => {
    for (const place of PLACES) {
        const refused = STYLE_PLACES[place][1];
        it(`R11T-A1 / R11T-A2 / REQ-M53 / REQ-M47: ${place} (${refused === null ? 'accepted' : 'refused'}): the room's validation and apply, and a session's, cost at most their statements; what the submit costs besides is printed`, async () => {
            const { text, keys } = manyKeys(place, cjk2, BUDGET);
            const runs: { y: number; v: number; a: number; work: number; submit: number; sv: number; sa: number; hash: number; text: number }[] = [];
            let chars = 0;
            let muts = 0;
            // the statements, in yardsticks: REQ-M53 for validation, REQ-M47 for apply
            const vUnits = (): number => VALIDATE_UNIT * chars;
            const aUnits = (): number => APPLY_UNIT * (runs[0]!.work + CALL_WORK) + CHAR_UNIT * chars + MUTS_UNIT * muts;
            /** the best round's ratio of a part to its statement, each round in its own unit */
            const ratio = (k: 'v' | 'a' | 'sv' | 'sa', units: number): number => Math.min(...runs.map((r) => r[k] / (r.y * units)));
            const within = (): boolean =>
                ratio('v', vUnits()) <= 1 && (refused !== null || (ratio('a', aUnits()) <= 1 && ratio('sv', vUnits()) <= 1 && ratio('sa', aUnits()) <= 1));
            for (let round = 0; round < MAX_ROUNDS && (round < MIN_ROUNDS || !within()); round++) {
                await yieldLoop();
                const yBefore = yardstick();
                const room = await Room.create('doc', new MemoryStorage(), book(1, 10, 4), OPTS);
                const c = conn();
                const other = conn();
                await room.join(c, hello('a', 1), { user: 'u', role: 'writer' });
                await room.join(other, hello('b', 2), { user: 'v', role: 'writer' });
                // the text parsed anew each round (a frame as the room gets it), on a room of its own
                const ops = JSON.parse(text) as Op[];
                chars = JSON.stringify(ops).length;
                muts = mutsChars(ops);
                rec.apply.length = 0;
                rec.validate.length = 0;
                await yieldLoop();
                const t0 = cpuNs();
                await room.receive(c, { type: 'submit', seq: 1, base: 0, ops });
                const submit = cpuNs() - t0;
                const v = rec.validate[0]!;
                if (refused === null) {
                    expect(c.sent.find((m) => m.type === 'ack'), JSON.stringify(c.sent.filter((m) => m.type === 'reject'))).toBeDefined();
                    expect(v.verdict).toBeNull();
                } else {
                    expect(c.sent.find((m) => m.type === 'reject'), place).toBeDefined();
                    expect(v.verdict ?? 'accepted', place).toContain(refused);
                }
                // what a session does with the entry: the op frame's text, parsed, validated and applied without a budget
                let sv = 0;
                let sa = 0;
                // two parts of the rest of an accepted submit, on their own (05 §14, 10 LIM-131): the entry's history hash and its text
                let hash = 0;
                let textNs = 0;
                const frame = other.sent.find((m) => m.type === 'op');
                if (refused === null) {
                    expect(frame, 'the op frame').toBeDefined();
                    const entryOps = (JSON.parse(JSON.stringify(frame)) as { ops: Op[] }).ops;
                    await yieldLoop();
                    const t1 = cpuNs();
                    expect(rec.raw.validateOps!(entryOps, { families: new Set(['cf']) } as never)).toBeNull();
                    sv = cpuNs() - t1;
                    const t2 = cpuNs();
                    expect(rec.raw.tryApplyOps!(book(1, 10, 4), entryOps).ok).toBe(true);
                    sa = cpuNs() - t2;
                    const again = JSON.parse(text) as Op[];
                    const t3 = cpuNs();
                    const h = chainHash('0000000000000000', 'a', 1, again);
                    hash = cpuNs() - t3;
                    const t4 = cpuNs();
                    const entryText = JSON.stringify({ rev: 1, client: 'a', seq: 1, user: 'u', ops: again, h });
                    textNs = cpuNs() - t4;
                    expect(entryText.length).toBeGreaterThan(text.length);
                }
                // the unit of this round: the yardstick on either side of it, the smaller (the stricter) of the two
                const y = Math.min(yBefore, yardstick());
                runs.push({ y, v: v.ns, a: rec.apply[0]?.ns ?? 0, work: rec.apply[0]?.work ?? 0, submit, sv, sa, hash, text: textNs });
                await room.close();
            }
            const work = runs[0]!.work;
            /** the best round of a part, in yardsticks a character of its own round */
            const perChar = (f: (r: (typeof runs)[0]) => number): number => Math.min(...runs.map((r) => f(r) / r.y / chars));
            const best = (k: keyof (typeof runs)[0]): number => Math.min(...runs.map((r) => r[k]));
            const [rv, ra, rsv, rsa] = [ratio('v', vUnits()), ratio('a', aUnits()), ratio('sv', vUnits()), ratio('sa', aUnits())];
            const ys = runs.map((r) => r.y);
            const lines = [
                `${keys} keys, ${chars} chars, M ${muts}, y ${Math.min(...ys).toFixed(1)}-${Math.max(...ys).toFixed(1)} over ${runs.length} rounds`,
                `room validateOps: ${(best('v') / 1e6).toFixed(0)} ms, ${rv.toFixed(3)} of REQ-M53's statement (${perChar((r) => r.v).toFixed(2)} y a character)`,
                refused === null ? `room tryApplyOps: ${(best('a') / 1e6).toFixed(0)} ms, ${ra.toFixed(3)} of REQ-M47's statement (W ${work}, ${perChar((r) => r.a).toFixed(2)} y a character)` : 'room tryApplyOps: not reached (refused at validation)',
                `the whole submit: ${(best('submit') / 1e6).toFixed(0)} ms (${perChar((r) => r.submit).toFixed(2)} y a character); besides the two calls ${perChar((r) => r.submit - r.v - r.a).toFixed(2)} y a character${refused === null ? `, of which the history hash ${(best('hash') / 1e6).toFixed(0)} ms (${perChar((r) => r.hash).toFixed(2)} y a character) and the entry's text ${(best('text') / 1e6).toFixed(0)} ms (${perChar((r) => r.text).toFixed(2)})` : ''}`,
                refused === null ? `a session's validateOps of the entry: ${(best('sv') / 1e6).toFixed(0)} ms, ${rsv.toFixed(3)} of REQ-M53's statement; its tryApplyOps ${(best('sa') / 1e6).toFixed(0)} ms, ${rsa.toFixed(3)} of REQ-M47's` : 'a session: no entry',
            ];
            console.log(`R11T-A1 through a room, ${place}:\n${lines.join('\n')}`);
            const over: string[] = [];
            if (rv > 1) over.push(lines[1]!);
            if (refused === null && ra > 1) over.push(lines[2]!);
            if (refused === null && (rsv > 1 || rsa > 1)) over.push(lines[4]!);
            expect(over).toEqual([]);
        }, 600_000);
    }
});
