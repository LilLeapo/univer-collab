/**
 * R10T-A2 / R10T-A3 (round 10 reviewer A's v2, and QA3), through a real room: a submit of nearly a frame whose
 * sheet.insert holds one row whose custom data is one object of many short keys, in random order: keys of 3 ASCII
 * characters (A's shape) and keys of two CJK characters (QA3: two-byte strings, the worst key shape measured). The
 * validation walked, sorted and copied the keys several times (9.6 to 11.2 yardsticks a character, 1.20 to 1.40 times
 * 02 REQ-M53) and the apply extracted the raw again (2.66 to 2.86 times REQ-M47). The room's own calls of
 * `validateOps` and `tryApplyOps` are timed (the module is wrapped with `vi.mock`), and so is the whole submit
 * (`room.receive`, the storage in memory). What the room does besides the two (the entry's history hash, its text, the
 * storage, the frames) is printed with two of its parts measured on their own (`chainHash` and `JSON.stringify` of the
 * entry), for 05 §14 and 10 LIM-131.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ClientMessage, ServerMessage } from '@univer-collab/protocol';
import type { Connection, RoomOptions } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { OT_VERSION } from '@univer-collab/ot';
import { chainHash, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
import { cjk2, key3, manyKeys } from '../../ot/test/keyshapes';
import { cpuNs, yardstick } from '../../ot/test/yardstick';
import { MemoryStorage, Room } from '../src/index';

const rec = vi.hoisted(() => ({ apply: [] as { ns: number; work: number; chars: number }[], validate: [] as { ns: number; chars: number }[] }));

vi.mock('@univer-collab/ot', async (importOriginal) => {
    const orig = await importOriginal<typeof import('@univer-collab/ot')>();
    const cpu = (): number => {
        const u = process.threadCpuUsage();
        return (u.user + u.system) * 1000;
    };
    return {
        ...orig,
        validateOps: (ops: unknown, opts?: Parameters<typeof orig.validateOps>[1]) => {
            const t0 = cpu();
            const r = orig.validateOps(ops, opts);
            rec.validate.push({ ns: cpu() - t0, chars: JSON.stringify(ops).length });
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

/** 02 REQ-M53: yardsticks a character of validation; REQ-M47: a unit of work, a character, units a call */
const VALIDATE_UNIT = 8;
const APPLY_UNIT = 16;
const CHAR_UNIT = 2;
const CALL_WORK = 2;

const ID: RoomOptions = { clientId: (key) => key };
const yieldLoop = (): Promise<unknown> => new Promise((resolve) => setImmediate(resolve));
const hello = (client: string, number: number): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: client, conn: number });
function conn(): Connection & { sent: ServerMessage[] } {
    const c = { sent: [] as ServerMessage[], send: (m: ServerMessage) => void c.sent.push(m), close: () => {} };
    return c;
}

/** the submit's text, with room for the frame's envelope */
const BUDGET = 4 * 1024 * 1024 - 400;

describe('R10T-A2 / R10T-A3 / 02 REQ-M53 / 05 §14: a frame of one object of many short keys in a sheet.insert, through a room', () => {
    for (const [label, key] of [['3-character ASCII keys (reviewer A\'s v2)', key3], ['keys of two CJK characters (QA3)', cjk2]] as const) {
        it(`R10T-A2 / R10T-A3 / REQ-M53 / REQ-M47: ${label}: the room's validation and apply cost at most their statements; what the submit costs besides is printed`, async () => {
            const { text, keys } = manyKeys('a sheet.insert, one row\'s custom data', key, BUDGET);
            let y = Infinity;
            const runs: { v: number; vchars: number; a: number; work: number; achars: number; submit: number; hash: number; text: number }[] = [];
            for (let round = 0; round < 3; round++) {
                await yieldLoop();
                y = Math.min(y, yardstick());
                const room = await Room.create('doc', new MemoryStorage(), book(1, 10, 4), ID);
                const c = conn();
                await room.join(c, hello('a', 1), { user: 'u', role: 'writer' });
                // the text parsed anew each round (a frame as the room gets it), on a room of its own
                const ops = JSON.parse(text) as Op[];
                rec.apply.length = 0;
                rec.validate.length = 0;
                await yieldLoop();
                const t0 = cpuNs();
                await room.receive(c, { type: 'submit', seq: 1, base: 0, ops });
                const submit = cpuNs() - t0;
                expect(c.sent.find((m) => m.type === 'ack'), JSON.stringify(c.sent.filter((m) => m.type === 'reject'))).toBeDefined();
                // two parts of the rest, on their own: the entry's history hash and its text
                const again = JSON.parse(text) as Op[];
                const t1 = cpuNs();
                const h = chainHash('0000000000000000', 'a', 1, again);
                const hash = cpuNs() - t1;
                const t2 = cpuNs();
                const entryText = JSON.stringify({ rev: 1, client: 'a', seq: 1, user: 'u', ops: again, h });
                const textNs = cpuNs() - t2;
                expect(entryText.length).toBeGreaterThan(text.length);
                runs.push({ v: rec.validate[0]!.ns, vchars: rec.validate[0]!.chars, a: rec.apply[0]!.ns, work: rec.apply[0]!.work, achars: rec.apply[0]!.chars, submit, hash, text: textNs });
                await room.close();
            }
            y = Math.min(y, yardstick());
            const best = (k: keyof (typeof runs)[0]): number => Math.min(...runs.map((r) => r[k]));
            const chars = runs[0]!.vchars;
            const vBound = y * VALIDATE_UNIT * chars;
            const aBound = y * (APPLY_UNIT * (runs[0]!.work + CALL_WORK) + CHAR_UNIT * runs[0]!.achars);
            const [v, a, s, hash, entry] = [best('v'), best('a'), best('submit'), best('hash'), best('text')];
            const lines = [
                `${keys} keys, ${chars} chars, y ${y.toFixed(1)}`,
                `validateOps: ${(v / 1e6).toFixed(0)} ms = ${(v / vBound).toFixed(3)} of REQ-M53's statement (${(v / y / chars).toFixed(2)} y a character)`,
                `tryApplyOps: ${(a / 1e6).toFixed(0)} ms = ${(a / aBound).toFixed(3)} of REQ-M47's statement (W ${runs[0]!.work}, ${(a / y / chars).toFixed(2)} y a character)`,
                `the whole submit: ${(s / 1e6).toFixed(0)} ms = ${(s / (vBound + aBound)).toFixed(3)} of the two statements; besides them ${((s - v - a) / 1e6).toFixed(0)} ms (${((s - v - a) / y / chars).toFixed(2)} y a character), of which the history hash ${(hash / 1e6).toFixed(0)} ms (${(hash / y / chars).toFixed(2)} y a character) and the entry's text ${(entry / 1e6).toFixed(0)} ms (${(entry / y / chars).toFixed(2)})`,
            ];
            console.log(`R10T-A2 through a room, ${label}:\n${lines.join('\n')}`);
            const over: string[] = [];
            if (v > vBound) over.push(lines[1]!);
            if (a > aBound) over.push(lines[2]!);
            expect(over).toEqual([]);
        }, 600_000);
    }
});
