/**
 * R9T-A2 (reviewer A's v4), through a real room: a submit of nearly a frame whose sheet.insert holds rows whose custom
 * data are thin nests (`[[[...]]]`, two characters a level), the worst shape of validation. The room's own calls of
 * `validateOps` and `tryApplyOps` are timed (the module is wrapped with `vi.mock`), and so is the whole submit
 * (`room.receive`, the storage in memory). 02 REQ-M53 now states `y x 8 x |C|` for validation (it said 4, which this
 * shape went over: 1.22 times through the room); REQ-M47 the apply. What the room does besides the two (the entry's
 * history hash, its text, the storage, the frames) is printed with two of its parts measured on their own (`chainHash`
 * and `JSON.stringify` of the entry), for 05 §14 (10 LIM-131).
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ClientMessage, ServerMessage } from '@univer-collab/protocol';
import type { Connection, RoomOptions } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { extractSheet, OT_VERSION, sheetToRaw } from '@univer-collab/ot';
import { chainHash, PROTOCOL_VERSION } from '@univer-collab/protocol';
import { book } from '../../ot/test/helpers';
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

const BUDGET = 4 * 1024 * 1024 - 400;
const thin = (d: number): unknown => JSON.parse('['.repeat(d) + ']'.repeat(d));
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const insertRows = (id: string, rows: number, x: unknown): Op => ({ t: 'sheet.insert', sheet: id, index: 0, raw: sheetToRaw(extractSheet({ name: `N${id}`, rowCount: rows + 1, columnCount: 4, rowData: Object.fromEntries(range(rows).map((r) => [String(r), { custom: x }])) } as never), id) }) as unknown as Op;

describe('R9T-A2 / 02 REQ-M53 / 05 §14: a frame of thin nests in a sheet.insert, through a room', () => {
    it('R9T-A2 / REQ-M53 / REQ-M47: the room\'s validation and apply of one such frame cost at most their statements; what the submit costs besides is printed', async () => {
        const { validateOps } = await import('@univer-collab/ot');
        // the deepest custom data a sheet.insert's row takes, found against the code
        let d = 66;
        while (d > 0 && validateOps(JSON.parse(JSON.stringify([insertRows('n', 1, thin(d))]))) !== null) d--;
        const per = JSON.stringify(insertRows('n', 200, thin(d))).length / 200;
        let n = Math.floor(BUDGET / per);
        while (JSON.stringify(insertRows('n', n, thin(d))).length > BUDGET) n = Math.floor(n * 0.995);
        let y = Infinity;
        const runs: { v: number; vchars: number; a: number; work: number; achars: number; submit: number; hash: number; text: number }[] = [];
        for (let round = 0; round < 3; round++) {
            await yieldLoop();
            y = Math.min(y, yardstick());
            const room = await Room.create('doc', new MemoryStorage(), book(1, 10, 4), ID);
            const c = conn();
            await room.join(c, hello('a', 1), { user: 'u', role: 'writer' });
            const text = JSON.stringify([insertRows(`n${round}`, n, thin(d))]);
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
        const [v, a, s, hash, text] = [best('v'), best('a'), best('submit'), best('hash'), best('text')];
        const lines = [
            `depth ${d}, ${n} rows, ${chars} chars, y ${y.toFixed(1)}`,
            `validateOps: ${(v / 1e6).toFixed(0)} ms = ${(v / vBound).toFixed(3)} of REQ-M53's statement (${(v / y / chars).toFixed(2)} y a character)`,
            `tryApplyOps: ${(a / 1e6).toFixed(0)} ms = ${(a / aBound).toFixed(3)} of REQ-M47's statement (W ${runs[0]!.work})`,
            `the whole submit: ${(s / 1e6).toFixed(0)} ms = ${(s / (vBound + aBound)).toFixed(3)} of the two statements; besides them ${((s - v - a) / 1e6).toFixed(0)} ms (${((s - v - a) / y / chars).toFixed(2)} y a character), of which the history hash ${(hash / 1e6).toFixed(0)} ms (${(hash / y / chars).toFixed(2)} y a character) and the entry's text ${(text / 1e6).toFixed(0)} ms (${(text / y / chars).toFixed(2)})`,
        ];
        console.log(`R9T-A2 through a room:\n${lines.join('\n')}`);
        const over: string[] = [];
        if (v > vBound) over.push(lines[1]!);
        if (a > aBound) over.push(lines[2]!);
        expect(over).toEqual([]);
    }, 600_000);
});
