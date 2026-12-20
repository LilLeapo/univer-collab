// Probe: run key Univer commands headlessly and log the mutations each one emits.
// Usage: node probes/probe-commands.ts
import { Direction, ICommandService, IUndoRedoService, LocaleType, Univer, UniverInstanceType } from '@univerjs/core';
import { UniverFormulaEnginePlugin } from '@univerjs/engine-formula';
import {
    AddWorksheetMergeCommand,
    InsertRowCommand,
    InsertSheetCommand,
    MoveRowsCommand,
    RemoveRowCommand,
    RemoveSheetCommand,
    SetFrozenCommand,
    SetRangeValuesCommand,
    SetRowHeightCommand,
    SetWorksheetNameCommand,
    SetWorksheetOrderCommand,
    UniverSheetsPlugin,
} from '@univerjs/sheets';
import { UniverSheetsFormulaPlugin } from '@univerjs/sheets-formula';

const WITH_FORMULA = process.argv.includes('--formula');

const univer = new Univer({ locale: LocaleType.EN_US, locales: { [LocaleType.EN_US]: {} } });
univer.registerPlugin(UniverFormulaEnginePlugin);
univer.registerPlugin(UniverSheetsPlugin);
if (WITH_FORMULA) univer.registerPlugin(UniverSheetsFormulaPlugin);

const unitId = 'wb1';
const s1 = 's1';
univer.createUnit(UniverInstanceType.UNIVER_SHEET, {
    id: unitId,
    name: 'probe',
    appVersion: '1.6.3',
    locale: LocaleType.EN_US,
    styles: { st1: { bl: 1 } },
    sheetOrder: [s1],
    sheets: {
        [s1]: {
            id: s1,
            name: 'Sheet1',
            rowCount: 30,
            columnCount: 10,
            cellData: {
                0: { 0: { v: 1 }, 1: { v: 2 }, 2: { f: '=SUM(A1:A10)' } },
                3: { 0: { v: 'x', s: 'st1' } },
                9: { 0: { v: 10 }, 1: { f: '=A4' } },
            },
            mergeData: [{ startRow: 5, endRow: 6, startColumn: 1, endColumn: 2 }],
        },
    },
});

const injector = univer.__getInjector();
const cs = injector.get(ICommandService);

let log: string[] = [];
const short = (v: unknown) => {
    const s = JSON.stringify(v, (k, val) => (k === 'unitId' || k === 'subUnitId' || k === 'trigger' ? undefined : val));
    return s && s.length > 420 ? `${s.slice(0, 420)}…` : s;
};
cs.onMutationExecutedForCollab((info, options) => {
    const flags = Object.entries(options ?? {}).filter(([, v]) => v).map(([k]) => k).join(',');
    const p = info.params as { trigger?: string } | undefined;
    log.push(`    ${info.id}${flags ? ` [${flags}]` : ''} trigger=${p?.trigger ?? '-'}\n      ${short(info.params)}`);
});

async function run(title: string, id: string, params: object) {
    log = [];
    let ok: unknown;
    try {
        ok = await cs.executeCommand(id, params);
    } catch (e) {
        ok = `THROW ${(e as Error).message}`;
    }
    // let async/onlyLocal follow-ups settle
    await new Promise((r) => setTimeout(r, 30));
    console.log(`\n## ${title}  -> ${ok}`);
    console.log(log.join('\n') || '    (no mutations)');
}

const base = { unitId, subUnitId: s1 };
const row = (a: number, b: number) => ({ startRow: a, endRow: b, startColumn: 0, endColumn: 9 });

await run('set value B3=5', SetRangeValuesCommand.id, { ...base, range: { startRow: 2, endRow: 2, startColumn: 1, endColumn: 1 }, value: { v: 5 } });
await run('set style A1 bold+bg', SetRangeValuesCommand.id, { ...base, range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { s: { bl: 1, bg: { rgb: '#ff0000' } } } });
await run('set formula D1', SetRangeValuesCommand.id, { ...base, range: { startRow: 0, endRow: 0, startColumn: 3, endColumn: 3 }, value: { f: '=A1+B1' } });
await run('set text format on A1 (number -> text?)', SetRangeValuesCommand.id, { ...base, range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }, value: { s: { n: { pattern: '@' } } } });
await run('insert 2 rows before row index 2 (above merge, inside SUM range)', InsertRowCommand.id, { ...base, direction: Direction.UP, range: row(2, 3) });
await run('insert 1 row inside merge (row 8, merge now rows 7-8)', InsertRowCommand.id, { ...base, direction: Direction.UP, range: row(8, 8) });
await run('remove rows 0-1', RemoveRowCommand.id, { ...base, range: row(0, 1) });
await run('add merge D10:E11', AddWorksheetMergeCommand.id, { ...base, selections: [{ startRow: 9, endRow: 10, startColumn: 3, endColumn: 4 }] });
await run('move rows 9-10 to before row 2', MoveRowsCommand.id, { ...base, fromRange: row(9, 10), toRange: row(2, 2) });
await run('set row height rows 1-2 = 40', SetRowHeightCommand.id, { ...base, ranges: [row(1, 2)], value: 40 });
await run('set frozen', SetFrozenCommand.id, { ...base, startRow: 1, startColumn: 0, ySplit: 1, xSplit: 0 });
await run('insert sheet', InsertSheetCommand.id, { unitId, index: 1, sheet: { id: 's2', name: 'Sheet2' } });
await run('rename sheet s2', SetWorksheetNameCommand.id, { unitId, subUnitId: 's2', name: 'Data' });
await run('reorder sheet s2 -> 0', SetWorksheetOrderCommand.id, { unitId, subUnitId: 's2', order: 0 });
await run('remove sheet s2', RemoveSheetCommand.id, { unitId, subUnitId: 's2' });

const undo = injector.get(IUndoRedoService);
console.log('\nundo service class:', undo.constructor.name);
const wb = univer.__getInjector().get(ICommandService);
void wb;
process.exit(0);
