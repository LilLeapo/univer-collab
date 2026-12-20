/**
 * R9T-A1 (reviewer A's a3), through a real room: the room reads its document back on every `Room.open` (REQ-S55), and
 * the first submit after it that looks at the names (a rename, a sheet.insert) folded every other sheet's name in the
 * room's own call of `tryApplyOps`: 13.2 times 02 REQ-M47's statement at 255 sheets when the rename was refused
 * (charged nothing), 89.3 times at 2 000 sheets (a host's workbook given to `Room.create`, which takes any number of
 * sheets); warm, the walk of the sheets alone was 1.38 and 9.96 times. Now reading a state folds each name once
 * (02 REQ-M54) and the statement counts the sheets a refused operation meets (REQ-M47's `R`, REQ-M45).
 *
 * The room's call is timed by wrapping the module it imports (`vi.mock`); the room calls it with `limitCheck`, whose
 * charge the wrapper reads. The open itself is timed too (it now folds every name once), for the record.
 */
import type { Book, Op } from '@univer-collab/ot';
import type { ClientMessage, ServerMessage } from '@univer-collab/protocol';
import type { Connection, RoomOptions } from '../src/index';
import { describe, expect, it, vi } from 'vitest';
import { emptyBook, extractSheet, OT_VERSION } from '@univer-collab/ot';
import { PROTOCOL_VERSION } from '@univer-collab/protocol';
import { cpuNs, yardstick } from '../../ot/test/yardstick';
import { MemoryStorage, Room } from '../src/index';

const calls = vi.hoisted(() => ({ list: [] as { ns: number; work: number; chars: number; ok: boolean; metered: boolean }[] }));

vi.mock('@univer-collab/ot', async (importOriginal) => {
    const orig = await importOriginal<typeof import('@univer-collab/ot')>();
    const cpu = (): number => {
        const u = process.threadCpuUsage();
        return (u.user + u.system) * 1000;
    };
    return {
        ...orig,
        tryApplyOps: (book: Book, ops: readonly Op[], extra?: Parameters<typeof orig.tryApplyOps>[2]) => {
            let work = 0;
            const wrapped = extra
                ? (b: Book, op: Op, u: { work: number }) => {
                    const r = extra(b, op, u as never);
                    work = u.work;
                    return r;
                }
                : undefined;
            const t0 = cpu();
            const r = orig.tryApplyOps(book, ops, wrapped as never);
            const ns = cpu() - t0;
            calls.list.push({ ns, work, chars: JSON.stringify(ops).length, ok: r.ok, metered: extra !== undefined });
            return r;
        },
    };
});

/** as in packages/ot/test/apply.cost.test.ts: 02 REQ-M47's yardsticks a unit of work, a character, units a call */
const APPLY_UNIT = 16;
const CHAR_UNIT = 2;
const CALL_WORK = 2;
/** REQ-M47: `y x (16 x (W + R + 2) + 2 x |C|)`, R the sheets of the state when the call refuses an operation */
const statement = (y: number, work: number, refused: number, chars: number): number => y * (APPLY_UNIT * (work + refused + CALL_WORK) + CHAR_UNIT * chars);

const ID: RoomOptions = { clientId: (key) => key };
const yieldLoop = (): Promise<unknown> => new Promise((resolve) => setImmediate(resolve));

function conn(): Connection & { sent: ServerMessage[] } {
    const c = { sent: [] as ServerMessage[], send: (m: ServerMessage) => void c.sent.push(m), close: () => {} };
    return c;
}
const hello = (client: string, number: number): Extract<ClientMessage, { type: 'hello' }> => ({ type: 'hello', v: PROTOCOL_VERSION, ot: OT_VERSION, unit: 'doc', key: client, conn: number });

/** 251 code units of U+0130 (V8 lowercases it slowly, R6T-A4) and a number: 255 code units */
const nameOf = (i: number): string => 'İ'.repeat(251) + String(i).padStart(4, '0');
function namedBook(n: number): Book {
    const b = emptyBook();
    b.props.name = '';
    for (let i = 0; i < n; i++) {
        b.sheets.set(`s${i}`, extractSheet({ name: nameOf(i), rowCount: 2, columnCount: 2 }));
        b.order.push(`s${i}`);
    }
    return b;
}

describe('R9T-A1 / 02 REQ-M54 / REQ-M47: a rename as the first submit to a room that has just opened its document', () => {
    for (const n of [255, 2000]) {
        it(`R9T-A1 / REQ-M54 / REQ-M47 / REQ-M45: ${n} sheets: the room's tryApplyOps on the first submit after Room.open, refused and accepted, and the refused one again, cost at most the statement`, async () => {
            const storage = new MemoryStorage();
            await Room.create('doc', storage, namedBook(n), ID);
            const refused: Op[] = [{ t: 'sheet.set', sheet: 's0', props: { name: nameOf(n - 1) } }];
            let y = Infinity;
            const first: { ns: number; work: number; chars: number }[] = [];
            const again: { ns: number; work: number; chars: number }[] = [];
            const accepted: { ns: number; work: number; chars: number }[] = [];
            let open = Infinity;
            for (let round = 0; round < 12; round++) {
                await yieldLoop();
                if (round % 4 === 0) y = Math.min(y, yardstick());
                const t0 = cpuNs();
                const room = (await Room.open('doc', storage, ID))!;
                open = Math.min(open, cpuNs() - t0);
                const c = conn();
                // a writer of its own each round (its sequence starts at 1), at the room's head
                await room.join(c, hello(`w${round}`, 1), { user: 'u', role: 'writer' });
                const base = (c.sent.find((m) => m.type === 'welcome') as Extract<ServerMessage, { type: 'welcome' }>).rev;
                calls.list.length = 0;
                if (round % 2 === 0) {
                    await room.receive(c, { type: 'submit', seq: 1, base, ops: JSON.parse(JSON.stringify(refused)) as Op[] });
                    const rej = c.sent.filter((m) => m.type === 'reject').at(-1) as Extract<ServerMessage, { type: 'reject' }> | undefined;
                    expect(rej?.msg).toBe('operation 0 (sheet.set): sheet name already in use');
                    first.push(calls.list.find((x) => x.metered)!);
                    calls.list.length = 0;
                    await room.receive(c, { type: 'submit', seq: 2, base, ops: JSON.parse(JSON.stringify(refused)) as Op[] });
                    again.push(calls.list.find((x) => x.metered)!);
                } else {
                    // a new name each time (the renames are kept in the document)
                    const ops: Op[] = [{ t: 'sheet.set', sheet: 's7', props: { name: nameOf(5000 + round) } }];
                    await room.receive(c, { type: 'submit', seq: 1, base, ops });
                    expect(c.sent.some((m) => m.type === 'reject'), JSON.stringify(c.sent.filter((m) => m.type === 'reject'))).toBe(false);
                    const call = calls.list.find((x) => x.metered)!;
                    expect(call.ok).toBe(true);
                    accepted.push(call);
                }
                await room.close();
            }
            y = Math.min(y, yardstick());
            const lines: string[] = [];
            const over: string[] = [];
            const check = (what: string, xs: { ns: number; work: number; chars: number }[], walked: number): void => {
                const best = xs.reduce((a, b) => (a.ns < b.ns ? a : b));
                const bound = statement(y, best.work, walked, best.chars);
                const line = `${(best.ns / bound).toFixed(3)} of the statement, ${(best.ns / 1e3).toFixed(0)} us (W ${best.work}, R ${walked}, ${best.chars} chars, y ${y.toFixed(1)})  ${n} sheets: ${what}`;
                lines.push(line);
                if (best.ns > bound) over.push(line);
            };
            check('the first submit after Room.open, a rename refused', first, n);
            check('the same submit again', again, n);
            check('the first submit after Room.open, a rename accepted', accepted, 0);
            console.log(`R9T-A1 through a room (Room.open ${(open / 1e6).toFixed(1)} ms at best):\n${lines.join('\n')}`);
            expect(over, 'the room\'s apply over REQ-M47\'s statement').toEqual([]);
        }, 600_000);
    }
});
