/**
 * Round 28 (fix ad28): REQ-AD240's join and REQ-AD243's records with a fake dependency generator (`watchReads`,
 * `joinSelection`, `recordsRead` in `kept.ts`): what the engine selects, what the member ranges add, the exclusions, the
 * array pass, the fallback of another shape, and constraint (iii)'s records (which join, which do not, and what another
 * shape does). Split from `adapters.r28.test.ts` so that the mutants of the join run in seconds; the worlds of real
 * Univers are there (R28A-A1, R28A-E1 and the drift checks, ASM-AD184, ASM-AD187, ASM-AD188).
 */
import { describe, expect, it } from 'vitest';
import { watchReads } from '../src/univer/kept';

const rng = (r0: number, c0: number, r1 = r0, c1 = c0) => ({ startRow: r0, endRow: r1, startColumn: c0, endColumn: c1 });
const num = (v: number) => ({ v, t: 2 });

// ---- `watchReads` and its join with a fake generator (REQ-AD240, ASM-AD184) ----
describe('REQ-AD240 (`watchReads`, `joinSelection`): the text members join a fake generator\'s own selection', () => {
    interface FTree { treeId: number; unitId: string; subUnitId: string; row: number; column: number; formula: string; inRangeData(r: { startRow: number; endRow: number; startColumn: number; endColumn: number }): boolean; isExcludeRange(e: unknown): boolean; reads?: [number, number] | Array<[number, number]>; toRTreeItem(): unknown }
    const tree = (treeId: number, row: number, column: number, reads?: [number, number] | Array<[number, number]>, formula = '=x'): FTree => ({
        treeId,
        unitId: 'u',
        subUnitId: 's',
        row,
        column,
        formula,
        reads,
        inRangeData: (r) => row >= r.startRow && row <= r.endRow && column >= r.startColumn && column <= r.endColumn,
        isExcludeRange: () => false,
        toRTreeItem: () => [{ unitId: 'u', sheetId: 's', range: rng(row, column) }],
    });
    interface Run { first: number[]; array: number[]; ranges: unknown[] }
    /** the engine's records of the calculation (`_runtimeService`) and the cells as the calculation read them (`getUnitData`), by `"r,c"` */
    interface Recs { runtime: Map<string, unknown>; cells?: Map<string, unknown> }
    /** a fake engine: `_calculate` reads the formulas, loads the dirty ranges (the same array), selects (`select`), then an array pass with its own array */
    const fake = (trees: FTree[], select: (dirty: unknown[]) => number[], log: Run[], shape = true, records?: Recs) => {
        const config = { dirty: [] as unknown[], excluded: undefined as unknown, getDirtyRanges(): unknown[] { return this.dirty; }, getExcludedRange(): unknown { return this.excluded; } };
        // the engine empties the range lists of the trees as it selects (ASM-AD184): what reads them after (`isExcludeRange`)
        // finds nothing; its R-trees, which the two searches read, stay
        const state = { emptied: false };
        const hits = (search: unknown[], t: FTree) => !!t.reads && search.some((x) => {
            const r = (x as { range: { startRow: number; endRow: number; startColumn: number; endColumn: number } }).range;
            const at = (typeof t.reads![0] === 'number' ? [t.reads] : t.reads) as Array<[number, number]>;
            return at.some(([row, col]) => row >= r.startRow && row <= r.endRow && col >= r.startColumn && col <= r.endColumn);
        });
        const gen: Record<string, unknown> = {
            _currentConfigService: config,
            _dependencyManagerService: { searchDependency: (search: unknown[]) => new Set(trees.filter((t) => hits(search, t)).map((t) => t.treeId)) },
            _dependencyRTreeCacheForAddressFunction: { bulkSearch: () => new Set<number>() },
            _dependencyTreeCache: new Map(trees.map((t) => [t.treeId, t])),
            _getUpdateTreeListAndMakeDependency(): FTree[] {
                const ids = new Set(select(config.dirty));
                state.emptied = true;
                return trees.filter((t) => ids.has(t.treeId));
            },
        };
        if (!shape) delete (gen._dependencyRTreeCacheForAddressFunction as Record<string, unknown>).bulkSearch;
        if (records) {
            const at = (k: string) => k.split(',').map(Number) as [number, number];
            gen._runtimeService = { getUnitData: () => ({ u: { s: { forValue: (fn: (r: number, c: number, v: unknown) => unknown) => { for (const [k, v] of records.runtime) fn(...at(k), v); } } } }) };
            const cells = records.cells;
            if (cells) (config as Record<string, unknown>).getUnitData = () => ({ u: { s: { cellData: { getValue: (r: number, c: number) => cells.get(`${r},${c}`) } } } });
        }
        const formulas = { getFormulaData: (): unknown => ({ read: true }) };
        const calculation = {
            _calculateFormulaService: { _formulaDependencyGenerator: gen },
            _calculate(arg?: { dirtyRanges?: unknown[] }): void {
                formulas.getFormulaData();
                state.emptied = false;
                config.dirty = arg?.dirtyRanges ?? [];
                const first = (gen._getUpdateTreeListAndMakeDependency as () => FTree[]).call(gen).map((t) => t.treeId);
                const ranges = [...config.dirty];
                // the array pass: its own array of ranges
                state.emptied = false;
                config.dirty = [];
                const array = (gen._getUpdateTreeListAndMakeDependency as () => FTree[]).call(gen).map((t) => t.treeId);
                log.push({ first, array, ranges });
            },
        };
        return { calculation, formulas, gen, config, state };
    };
    const X = { unitId: 'u', sheetId: 's', range: rng(0, 0) };
    const M = { unitId: 'u', sheetId: 's', range: rng(5, 3, 9, 3) };
    // T1 at A1 (selected by X), T2 a member's cell D7 (in M), T3 reads D8 (a reader of a member), T4 elsewhere, T5 a feature's tree (no formula) in M
    const world = () => [tree(1, 0, 0), tree(2, 6, 3), tree(3, 12, 5, [7, 3]), tree(4, 15, 8), tree(5, 8, 3, undefined, '')];
    it('the engine selects nothing (k1): nothing is added, the calculation\'s ranges are not touched, the array pass neither', () => {
        const log: Run[] = [];
        const e = fake(world(), () => [], log);
        const told: boolean[] = [];
        watchReads(e as never, () => undefined, (_d, completing) => {
            told.push(completing);
            return [M];
        });
        e.calculation._calculate({ dirtyRanges: [], dirtyReferenceUnits: ['u'] } as never);
        expect(told).toEqual([true]);
        expect(log[0]).toEqual({ first: [], array: [], ranges: [] });
    });
    it('the engine selects a formula (k2): the trees in the member ranges (with a formula) and their readers join, in the cache\'s order; the members are added to the ranges after', () => {
        const log: Run[] = [];
        const e = fake(world(), (dirty) => (dirty.includes(X) ? [1] : []), log);
        watchReads(e as never, () => undefined, () => [M]);
        e.calculation._calculate({ dirtyRanges: [X] } as never);
        expect(log[0]).toEqual({ first: [1, 2, 3], array: [], ranges: [X, M] });
    });
    it('a selection the members add nothing to is the engine\'s own list (k2b)', () => {
        const log: Run[] = [];
        const e = fake([tree(1, 0, 0), tree(4, 15, 8)], (dirty) => (dirty.includes(X) ? [1] : []), log);
        watchReads(e as never, () => undefined, () => [M]);
        e.calculation._calculate({ dirtyRanges: [X] } as never);
        expect(log[0]).toEqual({ first: [1], array: [], ranges: [X, M] });
    });
    it('an excluded cell is not added, nor a reader that reads an excluded range, the readers searched before the selection empties the range lists (k3)', () => {
        const log: Run[] = [];
        const trees = world();
        const e = fake(trees, (dirty) => (dirty.includes(X) ? [1] : []), log);
        // T3 reads an excluded range: its range list says so until the selection empties it
        trees[2]!.isExcludeRange = () => !e.state.emptied;
        e.config.excluded = { u: { s: { getValue: (r: number, c: number) => (r === 6 && c === 3 ? 1 : null) } } };
        watchReads(e as never, () => undefined, () => [M]);
        e.calculation._calculate({ dirtyRanges: [X] } as never);
        expect(log[0]!.first).toEqual([1]);
        // without the exclusion of T3 the reader is found by the search made before the selection
        const log2: Run[] = [];
        const e2 = fake(world(), (dirty) => (dirty.includes(X) ? [1] : []), log2);
        e2.config.excluded = { u: { s: { getValue: () => null } } };
        watchReads(e2 as never, () => undefined, () => [M]);
        e2.calculation._calculate({ dirtyRanges: [X] } as never);
        expect(log2[0]!.first).toEqual([1, 2, 3]);
    });
    it('a full calculation is not touched; a nested read is no calculation\'s; the undo function takes all three wrappers off (k4)', () => {
        const log: Run[] = [];
        const e = fake(world(), (dirty) => (dirty.includes(X) ? [1] : [4]), log);
        const before = [e.calculation._calculate, e.formulas.getFormulaData, e.gen._getUpdateTreeListAndMakeDependency];
        const off = watchReads(e as never, () => undefined, () => [M]);
        e.calculation._calculate({ dirtyRanges: [X], forceCalculation: true } as never);
        expect(log[0]).toEqual({ first: [1], array: [4], ranges: [X] });
        off?.();
        expect([e.calculation._calculate, e.formulas.getFormulaData, e.gen._getUpdateTreeListAndMakeDependency]).toEqual(before);
    });
    // REQ-AD243 (iii): T1 at A1 (selected by X) reads C25; T2 the member's cell D7; T10 reads D8 (a member, joins by the
    // search); T11 reads T10's cell and C21 (downstream of what was added); T6 at C21 reads C27; T9 at C27 reads C23; T7 at
    // C23; T8 at C25. Records: C21 600 (the cell 0), C27 9 (the cell 1), C23 5 (the cell 5: the record is the cell's
    // value), C25 7 (the cell 1, read by the engine's own T1 only)
    const recWorld = () => [tree(1, 0, 0, [24, 2]), tree(2, 6, 3), tree(10, 30, 0, [7, 3]), tree(11, 31, 0, [[30, 0], [20, 2]]), tree(6, 20, 2, [26, 2]), tree(9, 26, 2, [22, 2]), tree(7, 22, 2), tree(8, 24, 2)];
    const RUNTIME = new Map<string, unknown>([['20,2', num(600)], ['26,2', num(9)], ['22,2', num(5)], ['24,2', num(7)]]);
    const CELLS = new Map<string, unknown>([['20,2', { f: '=C27', ...num(0) }], ['26,2', { f: '=C23', ...num(1) }], ['22,2', { f: '=x', ...num(5) }], ['24,2', { f: '=x', ...num(1) }]]);
    const cell = (r: number, c: number) => ({ unitId: 'u', sheetId: 's', range: rng(r, c) });
    it('REQ-AD243 (iii): a record that is not its cell\'s value and that what the completion added reads (itself, or downstream of it) joins, and what it reads in turn; a record that is the cell\'s value, or that only the engine\'s own selection reads, does not (k6)', () => {
        const log: Run[] = [];
        const e = fake(recWorld(), (dirty) => (dirty.includes(X) ? [1] : []), log, true, { runtime: RUNTIME, cells: CELLS });
        watchReads(e as never, () => undefined, () => [M]);
        e.calculation._calculate({ dirtyRanges: [X] } as never);
        expect(log[0]).toEqual({ first: [1, 2, 10, 6, 9], array: [], ranges: [X, M, cell(20, 2), cell(26, 2)] });
    });
    it('REQ-AD243 (iii): without the cells as the calculation read them (another shape), every record counts (k7); without the records, nothing joins for them (k8); the engine selecting nothing, nothing at all (k9)', () => {
        const log: Run[] = [];
        const e = fake(recWorld(), (dirty) => (dirty.includes(X) ? [1] : []), log, true, { runtime: RUNTIME });
        watchReads(e as never, () => undefined, () => [M]);
        e.calculation._calculate({ dirtyRanges: [X] } as never);
        expect(log[0]).toEqual({ first: [1, 2, 10, 6, 9, 7], array: [], ranges: [X, M, cell(20, 2), cell(26, 2), cell(22, 2)] });
        const log2: Run[] = [];
        const e2 = fake(recWorld(), (dirty) => (dirty.includes(X) ? [1] : []), log2);
        watchReads(e2 as never, () => undefined, () => [M]);
        e2.calculation._calculate({ dirtyRanges: [X] } as never);
        expect(log2[0]).toEqual({ first: [1, 2, 10], array: [], ranges: [X, M] });
        const log3: Run[] = [];
        const e3 = fake(recWorld(), () => [], log3, true, { runtime: RUNTIME, cells: CELLS });
        watchReads(e3 as never, () => undefined, () => [M]);
        e3.calculation._calculate({ dirtyRanges: [], dirtyReferenceUnits: ['u'] } as never);
        expect(log3[0]).toEqual({ first: [], array: [], ranges: [] });
    });
    it('a generator not of 1.6.3\'s shape (k5, the fallback): the members are added at the read, and the engine computes them whatever it selects', () => {
        const log: Run[] = [];
        const e = fake(world(), (dirty) => (dirty.includes(M) ? [2] : []), log, false);
        watchReads(e as never, () => undefined, () => [M]);
        e.calculation._calculate({ dirtyRanges: [], dirtyReferenceUnits: ['u'] } as never);
        expect(log[0]).toEqual({ first: [2], array: [], ranges: [M] });
    });
});
