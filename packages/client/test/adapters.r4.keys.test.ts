/**
 * Keys with a backslash in Univer's data, the adapters' side (R4T-F2, 02 REQ-M41, 10 LIM-43; follow-up of the fourth
 * adapter review, .review-scratch/r4-adapters-fix/FOLLOWUP-KEYS.md).
 *
 * This file builds objects with such a key on purpose: K1 = "\\" after the key "a". From then on, the `JSON.parse` of
 * node 24.13 (V8 13.6) reads a later key written with an escape in the same place, K2 = "\n" after "a", as K1 (the
 * first test checks that this engine still does). What must hold on such an engine is checked here; what must hold on
 * an engine that has never seen such a key (the copy helper against `JSON.parse(JSON.stringify(x))`) is checked in
 * adapters.r4.plain.test.ts, which never builds one.
 *
 * Data with these keys is put into Univer by mutations (Univer copies it structurally, `Tools.deepClone`), not through
 * `headlessFromData`, whose JSON round trip would misread it before Univer ever held it.
 *
 * Requirements of spec 04 checked here: REQ-AD74, REQ-AD75, LIM-AD17.
 */
import type { Book, Cell, Json, Op } from '@univer-collab/ot';
import type { ResyncInfo } from '../src/index';
import { afterEach, describe, expect, it } from 'vitest';
import { bookToJson, canon, emptyBook, extractSheet, validateOps } from '@univer-collab/ot';
import { SetRangeValuesCommand, SetRowDataCommand } from '@univerjs/sheets';
import { book } from '../../ot/test/helpers';
import { Hub, MemoryStorage } from '../../server/src/index';
import { headless, headlessFromData, type Headless } from '../../testkit/src/headless';
import { FakeClock, Net } from '../../testkit/src/net';
import { AdapterError, readBook, Session, UniverEditor } from '../src/index';

const open: Headless[] = [];
const editors: UniverEditor[] = [];
afterEach(() => {
    for (const e of editors.splice(0)) e.dispose();
    for (const h of open.splice(0)) h.dispose();
});

// K1 and K2 (see above): the literal below is what makes this engine misread K2 from here on
const K1 = '\\';
const K2 = '\n';
const SEED = { a: 0, '\\': 1 };

const state = (b: Book): string => {
    const j = bookToJson(b);
    delete (j as Record<string, unknown>).opaque;
    return canon(j);
};
const range = (r0: number, r1: number, c0: number, c1: number) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });

function fresh(b: Book = book(1, 12, 6)): Headless {
    const h = headless(b);
    open.push(h);
    return h;
}

function editor(h: Headless): UniverEditor {
    const ed = new UniverEditor(h, { undo: 'never' });
    editors.push(ed);
    return ed;
}

function tryRun(fn: () => void): string | null {
    try {
        fn();
        return null;
    } catch (e) {
        return `${(e as AdapterError).code ?? ''} ${(e as Error).message}`;
    }
}

const ws = (h: Headless, sheet = 's1') => h.instances.getUnit<any>('wb').getSheetBySheetId(sheet);
/** the own keys of the object at `path` in a cell Univer holds, read without any JSON */
const keysAt = (o: unknown): string[] | undefined => (o && typeof o === 'object' ? Object.keys(o) : undefined);

/** a mutation that writes cells, rows and columns into Univer as they are (structural copy, no JSON) */
function put(h: Headless, cells: Record<number, Record<number, Record<string, unknown>>>, rows: Record<number, Record<string, unknown>> = {}, cols: Record<number, Record<string, unknown>> = {}, sheet = 's1'): void {
    expect(h.commands.syncExecuteCommand('sheet.mutation.set-range-values', { unitId: 'wb', subUnitId: sheet, cellValue: cells })).toBe(true);
    if (Object.keys(rows).length) expect(h.commands.syncExecuteCommand('sheet.mutation.set-row-data', { unitId: 'wb', subUnitId: sheet, rowData: rows })).toBe(true);
    if (Object.keys(cols).length) expect(h.commands.syncExecuteCommand('sheet.mutation.set-col-data', { unitId: 'wb', subUnitId: sheet, columnData: cols })).toBe(true);
}

/** K1 objects in every place where Univer holds arbitrary keys, and K2 objects of the same shape after them */
function seeded(h: Headless): void {
    put(
        h,
        {
            0: { 0: { v: 'k1', t: 1, custom: { a: 0, [K1]: 1 } }, 1: { v: 'k2', t: 1, custom: { a: 0, [K2]: 2 } } },
            1: { 0: { v: 'r', t: 1, s: { bl: 1, n: { pattern: '0', [K1]: 1 } } }, 1: { v: 'r', t: 1, s: { bl: 1, n: { pattern: '0', [K2]: 1 } } } },
            8: { 0: { p: { id: 'd', body: { dataStream: 'p\r\n', a: 0, [K1]: 1 } } }, 1: { p: { id: 'd', body: { dataStream: 'q\r\n', a: 0, [K2]: 2 } } } },
        },
        { 2: { custom: { a: 0, [K1]: 1 } }, 3: { custom: { a: 0, [K2]: 3 } } },
        { 1: { custom: { a: 0, [K1]: 1 } }, 2: { custom: { a: 0, [K2]: 4 } } }
    );
}

describe('the engine of this file (R4T-F2)', () => {
    it('LIM-43: after an object with K1, JSON.parse reads K2 in the same place as K1 (when this fails, the engine no longer has the defect)', () => {
        expect(Object.keys(SEED)).toEqual(['a', K1]);
        expect(Object.keys(JSON.parse('{"a":0,"\\n":1}') as object)).toEqual(['a', K1]);
    });
});

describe('REQ-AD74: on an engine that has seen a key with a backslash, the adapters read and write keys written with an escape as they are', () => {
    it('readBook: a K2 member is read as K2, in a cell\'s custom data and rich text, a row\'s and a column\'s custom data', () => {
        const h = fresh();
        seeded(h);
        const s = readBook(h).sheets.get('s1')!;
        expect(s.cells.get(0)!.get(1)!.x).toEqual({ a: 0, [K2]: 2 });
        expect(Object.keys(s.cells.get(0)!.get(1)!.x as object)).toEqual(['a', K2]);
        expect(s.rows.get(3)?.custom).toEqual({ a: 0, [K2]: 3 });
        expect(s.cols.get(2)?.custom).toEqual({ a: 0, [K2]: 4 });
        expect((s.cells.get(8)!.get(1)!.c!.p as { body: object }).body).toEqual({ dataStream: 'q\r\n', a: 0, [K2]: 2 });
        // a style has no place for other keys in the model (02 REQ-M35), whatever their spelling
        expect(s.cells.get(1)!.get(1)!.s).toEqual({ bl: 1, n: { pattern: '0' } });
    });

    it('capture: a local edit that sets custom data with K2 is sent with K2, and a replica holds K2', async () => {
        const a = fresh();
        const b = fresh();
        seeded(a);
        seeded(b);
        const ea = editor(a);
        const eb = editor(b);
        await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(4, 4, 0, 0), value: { v: 'x', custom: { a: 0, [K2]: 5 } } });
        const ops = ea.flush();
        const x = ops.flatMap((o) => (o.t === 'cells.set' ? [o.cells[4]?.[0]?.x] : []));
        expect(x).toEqual([{ a: 0, [K2]: 5 }]);
        expect(tryRun(() => eb.apply(ops))).toBe(null);
        expect(keysAt(ws(b).getCellRaw(4, 0)?.custom)).toEqual(['a', K2]);
        expect(state(readBook(b))).toBe(state(readBook(a)));
        expect([...ea.flush(), ...eb.flush()]).toEqual([]);
    });

    it('capture: a row\'s custom data with K2 is sent with K2', async () => {
        const a = fresh();
        seeded(a);
        const ea = editor(a);
        await a.commands.executeCommand(SetRowDataCommand.id, { unitId: 'wb', subUnitId: 's1', rowData: { 5: { custom: { a: 0, [K2]: 6 } } } });
        const ops = ea.flush();
        expect(JSON.stringify(ops)).toContain('"\\n":6');
    });

    it('apply: a remote operation with K2 in custom data and a row\'s custom data is written as K2, without a mismatch', () => {
        const b = fresh();
        seeded(b);
        const eb = editor(b);
        const ops: Op[] = [
            { t: 'cells.set', sheet: 's1', cells: { 6: { 0: { x: { a: 0, [K2]: 7 } as Json, c: { v: 'y', t: 1 } } } } } as Op,
            { t: 'rows.set', sheet: 's1', rows: { 6: { custom: { a: 0, [K2]: 8 } } } } as Op,
        ];
        expect(validateOps(ops)).toBe(null);
        expect(tryRun(() => eb.apply(ops))).toBe(null);
        expect(keysAt(ws(b).getCellRaw(6, 0)?.custom)).toEqual(['a', K2]);
        expect(keysAt(ws(b).getRowManager().getRowData()[6]?.custom)).toEqual(['a', K2]);
        expect(eb.flush()).toEqual([]);
    });

    it('load: a workbook loaded into a Univer that holds K1 shapes holds K2 where the model has it', () => {
        const b = fresh();
        seeded(b);
        const eb = editor(b);
        const target = readBook(b);
        const cell: Cell = { c: { v: 'z', t: 1 }, x: { a: 0, [K2]: 9 } as Json as Cell['x'] };
        target.sheets.get('s1')!.cells.set(7, new Map([[0, cell]]));
        expect(tryRun(() => eb.load(target))).toBe(null);
        expect(keysAt(ws(b).getCellRaw(7, 0)?.custom)).toEqual(['a', K2]);
    });
});

describe('REQ-AD75 / LIM-AD17: members under a key the model does not allow (a backslash, "__proto__")', () => {
    it('a local edit that sets custom data with K1 replicates everything else; the author\'s Univer keeps the member', async () => {
        const a = fresh();
        const b = fresh();
        const ea = editor(a);
        const eb = editor(b);
        await a.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 0), value: { v: 'x', custom: { 'C:\\dir': 1, b: 2 } } });
        let ops: Op[] = [];
        expect(tryRun(() => (ops = ea.flush()))).toBe(null);
        expect(validateOps(ops)).toBe(null);
        expect(ops.map((o) => o.t)).toEqual(['cells.set']);
        expect((ops[0] as Extract<Op, { t: 'cells.set' }>).cells[0]![0]).toEqual({ c: { v: 'x', t: 1 }, x: { b: 2 } });
        expect(tryRun(() => eb.apply(ops))).toBe(null);
        expect(ws(a).getCellRaw(0, 0)?.custom).toEqual({ 'C:\\dir': 1, b: 2 });
        expect(ws(b).getCellRaw(0, 0)?.custom).toEqual({ b: 2 });
        expect(state(readBook(b))).toBe(state(readBook(a)));
        expect([...ea.flush(), ...eb.flush()]).toEqual([]);
    });

    it('load keeps such members where Univer holds them: the sheet is not replaced and nothing is rewritten, again and again', () => {
        // raw data: Univer keeps other keys in a style only when it is made with them (its style mutations rebuild a style)
        const h = headlessFromData({
            id: 'wb', name: 'Book', appVersion: '1.6.3', locale: 'enUS', sheetOrder: ['s1'],
            styles: { k1: { bl: 1, n: { pattern: '0', [K1]: 1 } } },
            sheets: {
                s1: {
                    id: 's1', name: 'S1', rowCount: 12, columnCount: 6,
                    defaultStyle: { it: 1, n: { pattern: '0', [K1]: 2 } },
                    cellData: {
                        0: { 0: { v: 'k1', t: 1, custom: { a: 0, [K1]: 1 } }, 1: { v: 'only', t: 1, custom: { [K1]: 1 } }, 2: { v: 'list', t: 1, custom: { list: [{ a: 0, [K1]: 1 }] } } },
                        1: { 0: { v: 'r', t: 1, s: 'k1' } },
                        2: { 2: { v: 'p', t: 1, custom: JSON.parse('{"__proto__":{"x":1},"ok":1}') } },
                        8: { 0: { p: { id: 'd', body: { dataStream: 'p\r\n', a: 0, [K1]: 1 } } } },
                    },
                    rowData: { 2: { custom: { a: 0, [K1]: 1 } }, 3: { custom: { [K1]: 1 } } },
                    columnData: { 1: { custom: { a: 0, [K1]: 1 } } },
                },
            },
        } as never);
        open.push(h);
        const ed = editor(h);
        const before = ws(h);
        const wb = h.instances.getUnit<any>('wb');
        const proto = Object.prototype.hasOwnProperty.call(ws(h).getCellRaw(2, 2)?.custom ?? {}, '__proto__');
        for (let i = 0; i < 3; i++) {
            expect(tryRun(() => ed.load(readBook(h)))).toBe(null);
            expect(ws(h), `load ${i} replaced the sheet`).toBe(before);
            expect(keysAt(ws(h).getCellRaw(0, 0)?.custom)).toEqual(['a', K1]);
            expect(keysAt(ws(h).getCellRaw(0, 1)?.custom)).toEqual([K1]);
            expect(keysAt(ws(h).getCellRaw(0, 2)?.custom?.list?.[0])).toEqual(['a', K1]);
            expect(keysAt(wb.getStyles().get(ws(h).getCellRaw(1, 0).s)?.n)).toEqual(['pattern', K1]);
            expect(keysAt(ws(h).getConfig().defaultStyle?.n)).toEqual(['pattern', K1]);
            expect(keysAt(ws(h).getCellRaw(8, 0)?.p?.body)).toEqual(['dataStream', 'a', K1]);
            expect(keysAt(ws(h).getRowManager().getRowData()[2]?.custom)).toEqual(['a', K1]);
            expect(keysAt(ws(h).getRowManager().getRowData()[3]?.custom)).toEqual([K1]);
            expect(keysAt(ws(h).getColumnManager().getColumnData()[1]?.custom)).toEqual(['a', K1]);
            expect(Object.prototype.hasOwnProperty.call(ws(h).getCellRaw(2, 2)?.custom ?? {}, '__proto__')).toBe(proto);
            expect(ed.flush()).toEqual([]);
        }
        // and the model has none of them
        const s = readBook(h).sheets.get('s1')!;
        expect(s.cells.get(0)!.get(0)!.x).toEqual({ a: 0 });
        expect(s.rows.get(3)).toBe(undefined);
    });

    it('LIM-AD17: a remote write of the custom data of such a cell replaces it, the member with it', () => {
        const b = fresh();
        put(b, { 0: { 0: { v: 'x', t: 1, custom: { 'C:\\dir': 1, b: 2 } } } });
        const eb = editor(b);
        expect(tryRun(() => eb.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { x: { b: 3 } } } } } as Op]))).toBe(null);
        expect(ws(b).getCellRaw(0, 0)?.custom).toEqual({ b: 3 });
        expect(eb.flush()).toEqual([]);
    });

    it('a remote write of the value of such a cell leaves its custom data alone', () => {
        const b = fresh();
        put(b, { 0: { 0: { v: 'x', t: 1, custom: { 'C:\\dir': 1, b: 2 } } } });
        const eb = editor(b);
        expect(tryRun(() => eb.apply([{ t: 'cells.set', sheet: 's1', cells: { 0: { 0: { c: { v: 'y', t: 1 } } } } } as Op]))).toBe(null);
        expect(ws(b).getCellRaw(0, 0)?.custom).toEqual({ 'C:\\dir': 1, b: 2 });
        expect(eb.flush()).toEqual([]);
    });
});

describe('exclusive mutations (04 §7 #4) with such keys in their parameters', () => {
    const probe = (h: Headless) => {
        const seen: unknown[] = [];
        h.commands.registerCommand({ id: 'test.mutation.keys', type: 2, handler: (_: unknown, p: { data?: unknown }) => {
            seen.push(keysAt(p.data));
            return true;
        } });
        return seen;
    };

    it('REQ-AD74: parameters with K2 are sent with K2, and a replica executes them with K2', async () => {
        const a = fresh();
        const b = fresh();
        seeded(a);
        const sa = probe(a);
        const sb = probe(b);
        const ea = editor(a);
        const eb = editor(b);
        a.commands.syncExecuteCommand('test.mutation.keys', { unitId: 'wb', subUnitId: 's1', data: { a: 0, [K2]: 1 } });
        await new Promise((r) => setTimeout(r, 0));
        const ops = ea.flush();
        expect(ops.map((o) => o.t)).toEqual(['exclusive']);
        expect(tryRun(() => eb.apply(ops))).toBe(null);
        expect(sa).toEqual([['a', K2]]);
        expect(sb).toEqual([['a', K2]]);
    });

    it('REQ-AD75 / LIM-AD17: parameters with K1 are sent without that member, with everything else; the replica executes them so', async () => {
        const a = fresh();
        const b = fresh();
        const sa = probe(a);
        const sb = probe(b);
        const ea = editor(a);
        const eb = editor(b);
        a.commands.syncExecuteCommand('test.mutation.keys', { unitId: 'wb', subUnitId: 's1', data: { 'C:\\dir': 1, b: 2 } });
        await new Promise((r) => setTimeout(r, 0));
        let ops: Op[] = [];
        expect(tryRun(() => (ops = ea.flush()))).toBe(null);
        expect(validateOps(ops)).toBe(null);
        expect(ops).toEqual([{ t: 'exclusive', sheet: 's1', muts: [{ id: 'test.mutation.keys', params: { unitId: 'wb', subUnitId: 's1', data: { b: 2 } } }] }]);
        expect(tryRun(() => eb.apply(ops))).toBe(null);
        expect(sa).toEqual([['C:\\dir', 'b']]);
        expect(sb).toEqual([['b']]);
    });
});

describe('REQ-AD75 / LIM-AD17: through a session', () => {
    /** sessions with Univer editors against a hub, on the in-memory network the test moves (as in adapters.r4.test.ts) */
    function world() {
        const storage = new MemoryStorage();
        const clock = new FakeClock();
        const hub = new Hub({ anonymousWriters: true, storage, create: () => book(1, 12, 6), room: { clientId: (key) => key, allowExclusive: true }, now: () => clock.t });
        const net = new Net(hub);
        const placeholder = () => {
            const b = emptyBook();
            b.props.name = 'loading';
            b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
            b.order.push('placeholder');
            return b;
        };
        const join = (name: string, setup: (h: Headless) => void) => {
            const h = fresh(placeholder());
            setup(h);
            const ed = editor(h);
            let n = 0;
            const session = new Session({ unit: 'doc', editor: ed, connect: net.connector(name), clock, random: () => 0.5, newKey: () => (n++ === 0 ? name : `${name}#${n}`), firstSeq: () => 0 });
            const resyncs: ResyncInfo[] = [];
            const errors: unknown[] = [];
            session.on('resync', (i) => resyncs.push(i));
            session.on('error', (e) => errors.push(e));
            session.start();
            return { h, session, resyncs, errors };
        };
        const committed = async (): Promise<Op[]> => ((await net.hub.peek('doc'))?.entries() ?? []).flatMap((e) => e.ops);
        return { net, join, committed };
    }

    it('custom data and the parameters of an exclusive mutation with K1: everything else is committed and reaches the other replica, nobody resyncs', async () => {
        const w = world();
        const seen = new Map<Headless, unknown[]>();
        const probe = (h: Headless) => {
            const v: unknown[] = [];
            seen.set(h, v);
            h.commands.registerCommand({ id: 'test.mutation.keys', type: 2, handler: (_: unknown, p: { data?: unknown }) => {
                v.push(keysAt(p.data));
                return true;
            } });
        };
        const a = w.join('A', probe);
        const b = w.join('B', probe);
        await w.net.settle();
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(0, 0, 0, 0), value: { v: 'x', custom: { 'C:\\dir': 1, b: 2 } } });
        a.h.commands.syncExecuteCommand('test.mutation.keys', { unitId: 'wb', subUnitId: 's1', data: { 'C:\\dir': 1, b: 2 } });
        await a.h.commands.executeCommand(SetRangeValuesCommand.id, { unitId: 'wb', subUnitId: 's1', range: range(1, 1, 0, 0), value: { v: 'after' } });
        for (let i = 0; i < 3; i++) {
            await new Promise((r) => setTimeout(r, 5));
            await w.net.settle();
        }
        const committed = await w.committed();
        expect(JSON.stringify(committed)).toContain('"after"');
        expect(committed.map((o) => o.t)).toContain('exclusive');
        expect([a.resyncs, b.resyncs, a.errors, b.errors]).toEqual([[], [], [], []]);
        expect(ws(b.h).getCellRaw(0, 0)?.custom).toEqual({ b: 2 });
        expect(ws(a.h).getCellRaw(0, 0)?.custom).toEqual({ 'C:\\dir': 1, b: 2 });
        expect(ws(b.h).getCellRaw(1, 0)?.v).toBe('after');
        expect(seen.get(b.h)).toEqual([['b']]);
        expect(state(readBook(b.h))).toBe(state(readBook(a.h)));
    });
});
