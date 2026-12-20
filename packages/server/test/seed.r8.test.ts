/**
 * 05 REQ-P45 (the OT fix's handover, its R7T-A1; 02 REQ-M50, 10 LIM-83): a process that serves documents seeds the
 * salt of the index maps itself. This file seeds nothing: reviewer A's rows, chosen to share a bucket of V8's hash
 * tables when the salt is 0, are submitted through a Hub, applied by the Room and by another Session, and the shapes
 * that copy or rebuild those tables cost at most 02 REQ-M47's statement there, and about what random rows cost.
 * (Each test file has its own module state in vitest, so the salt is 0 when this file starts.)
 */
import type { ApplyUsage, Book, Op } from '@univer-collab/ot';
import { describe, expect, it } from 'vitest';
import { cloneBook, emptyBook, indexKeySalt, limitCheck, tryApplyOps, validateOps } from '@univer-collab/ot';
import { ModelEditor } from '../../client/src/editor';
import { Session } from '../../client/src/session';
import { book } from '../../ot/test/helpers';
import { cpuNs, yardstick } from '../../ot/test/yardstick';
import { FakeClock, Net } from '../../testkit/src/net';
import { Hub, MemoryStorage } from '../src/index';

/** as in apply.cost.test.ts: yardsticks a unit of work, a character of the changeset (02 REQ-M47) */
const APPLY_UNIT = 16;
const CHAR_UNIT = 2;
/** what a colliding shape may cost against the same shape on random rows (R7T-A1 measured 3 to 46 times) */
const CONTROL_FACTOR = 3;
const SLACK_NS = 300_000;
const RANGE = 1_000_000;

/** V8's ComputeUnseededHash: the hash of a small integer key of a Map or a Set */
function unseeded(key: number): number {
    let h = key >>> 0;
    h = (~h + (h << 15)) >>> 0;
    h = (h ^ (h >>> 12)) >>> 0;
    h = (h + (h << 2)) >>> 0;
    h = (h ^ (h >>> 4)) >>> 0;
    h = Math.imul(h, 2057) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return h & 0x3fffffff;
}
/** reviewer A's rows: below RANGE, all in bucket 0 of a table of 512 buckets when the keys are stored as they are */
function collidingRows(n: number): number[] {
    const out: number[] = [];
    for (let k = 0; k < RANGE && out.length < n; k++) if ((unseeded(k) & 511) === 0) out.push(k);
    return out;
}
function randomRows(n: number): number[] {
    let x = 7;
    const seen = new Set<number>();
    while (seen.size < n) {
        x = (Math.imul(x, 1103515245) + 12345) >>> 0;
        seen.add(x % RANGE);
    }
    return [...seen].sort((a, b) => a - b);
}
const cellsOf = (rows: number[]): Op => JSON.parse(`{"t":"cells.set","sheet":"s1","cells":{${rows.map((r) => `"${r}":{"0":{"c":{"v":1,"t":2}}}`).join(',')}}}`) as Op;
const yieldLoop = (): Promise<unknown> => new Promise((r) => setTimeout(r, 0));

/** the rows written through a hub by one session; the room's state and another session's, after it */
async function served(rows: number[]) {
    const clock = new FakeClock();
    const hub = new Hub({ anonymousWriters: true, storage: new MemoryStorage(), create: () => book(1, 1_048_000, 20), now: () => clock.t });
    const net = new Net(hub);
    const mk = (key: string) => {
        const editor = new ModelEditor(emptyBook());
        const session = new Session({ unit: 'doc', editor, connect: net.connector(key), clock, schedule: (fn) => fn(), random: () => 0.5, newKey: () => key, firstSeq: () => 0 });
        session.start();
        return { editor, session };
    };
    const a = mk('A');
    const b = mk('B');
    await net.settle();
    expect(a.editor.local(cellsOf(rows))).toBe(null);
    await net.settle();
    const room = (await hub.peek('doc'))!;
    expect(room.head).toBe(1);
    expect(b.session.stats.remote).toBe(1);
    const out = { room: room.state(), session: b.editor.book };
    a.session.close();
    b.session.close();
    return out;
}

/** best and first CPU of tryApplyOps with limitCheck, on a copy of `state` made anew for each run (a copy keeps the salt) */
async function applyCost(state: Book, ops: Op[], runs = 4) {
    expect(validateOps(ops)).toBeNull();
    let first = 0;
    let best = Infinity;
    let work = 0;
    for (let k = 0; k < runs; k++) {
        const S = cloneBook(state);
        await yieldLoop();
        let usage: ApplyUsage | undefined;
        const t0 = cpuNs();
        const r = tryApplyOps(S, ops, (b, op, u) => {
            usage = u;
            return limitCheck(b, op, u);
        });
        const ns = cpuNs() - t0;
        expect(r.ok).toBe(true);
        work = usage?.work ?? 0;
        if (k === 0) first = ns;
        best = Math.min(best, ns);
    }
    return { first, best, work, chars: JSON.stringify(ops).length };
}

describe('REQ-P45: the server and the session seed the index maps themselves (R7T-A1)', () => {
    it('REQ-P45 / REQ-M47: reviewer A\'s 1 900 rows, written through a Hub and applied by the Room and by a Session, cost at most the statement there, and about what random rows cost; nothing in this file seeds', async () => {
        expect(indexKeySalt(), 'nothing has seeded this file\'s module state').toBe(0);
        const chosen = await served(collidingRows(1900));
        const salt = indexKeySalt();
        const control = await served(randomRows(1900));
        const shapes: [string, Op[]][] = [
            ['cols.insert at 0 (copies the matrix, sets every row anew)', [{ t: 'cols.insert', sheet: 's1', at: 0, n: 1 }]],
            ['rows.insert / rows.remove past the last row, 20 times (each rebuilds the matrix)', Array.from({ length: 20 }, (): Op[] => [{ t: 'rows.insert', sheet: 's1', at: RANGE, n: 1 }, { t: 'rows.remove', sheet: 's1', at: RANGE, n: 1 }]).flat()],
            ['cells.set into one row (copies the matrix, as every later edit of the sheet does)', [cellsOf([collidingRows(1900)[950]!])]],
        ];
        const lines: string[] = [`salt ${salt}`];
        const over: string[] = [];
        for (const where of ['room', 'session'] as const) {
            for (const [name, ops] of shapes) {
                const y0 = yardstick();
                const c = await applyCost(chosen[where], ops);
                const r = await applyCost(control[where], ops);
                const y = Math.min(y0, yardstick());
                const bound = y * (APPLY_UNIT * c.work + CHAR_UNIT * c.chars);
                const line = `${where}: ${(c.best / bound).toFixed(3)} of the statement (first run ${(c.first / bound).toFixed(3)}); ${(c.best / 1e3).toFixed(0)} us against ${(r.best / 1e3).toFixed(0)} us on random rows (${(c.best / r.best).toFixed(2)} x)  ${name}`;
                lines.push(line);
                if (c.best > bound || c.best > CONTROL_FACTOR * r.best + SLACK_NS) over.push(line);
            }
        }
        console.log(`REQ-P45, 1 900 rows chosen to collide without a salt, served by a hub (its room seeded the process):\n${lines.join('\n')}`);
        expect(over, 'shapes over the statement, or over CONTROL_FACTOR x the same shape on random rows').toEqual([]);
        expect(salt, 'the room seeded the process').not.toBe(0);
    }, 600_000);

    it('REQ-P45: a salt already set (here by the room of the test before) is kept by every later Hub and Session', async () => {
        const before = indexKeySalt();
        expect(before).not.toBe(0);
        new Hub({ anonymousWriters: true, storage: new MemoryStorage() });
        new Session({ unit: 'doc', editor: new ModelEditor(emptyBook()), connect: () => ({ send() {}, close() {} }) });
        expect(indexKeySalt()).toBe(before);
    });
});
