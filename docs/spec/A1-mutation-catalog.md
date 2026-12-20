# A1. Univer mutation catalog (replicated spreadsheet state)

Status: research output, read-only inspection of source. Nothing in the Univer trees was modified.

## 0. Scope, sources, conventions

Sources inspected:

- A dev checkout of the Univer repository, branch `dev`, version `v1.7.0-alpha.0`, HEAD `b2d4af1a8`. All packages under `packages/*` except `docs*` and `rpc`. Paths below are relative to the repo root (for example `packages/sheets/src/...`).
- Pinned published `1.6.3` under `node_modules/@univerjs/` of this repository. Only four packages are installed at 1.6.3: `core`, `engine-formula`, `sheets`, `sheets-formula` (types in `lib/types`, bundles in `lib/es`). For every other package the 1.6.3 behaviour is **UNVERIFIED**; the dev code is the only evidence. No `v1.6.3` git tag exists in the checkout (a `v1.6.2` tag does).
- No packages outside the open-source scopes were read, and no network was used.

Version comparison result (verified):

- `sheets`: the same 54 mutation ids and the same param interfaces in dev and 1.6.3. Handlers were spot-checked and are equal, including `set-range-values` (with `sourceFormulaData`).
- `engine-formula`: dev has 30 mutation ids, 1.6.3 has 29. The only difference is `formula.mutation.set-host-external-reference` (dev only, added by commit `841fbede4`, "unify the TypeScript calculation engine (#8470)").
- `core`: ICellData, IRowData, IColumnData, IWorksheetData are identical in 1.6.3 and dev (only `IWorkbookData.locale` differs in type). `IUndoRedoService` is identical.
- `sheets-formula`: the `update-formula.controller` `beforeCommandExecuted` skip logic is identical in 1.6.3 (`sheets-formula/lib/es/index.js` ~L2351).
- `sheets-hyper-link`: `sheets.mutation.update-rich-hyper-link` is dev-only (first appears in v1.7.0-alpha.0, commit `99048b040`, PR #8445). 1.6.3 is **UNVERIFIED** for that package because it is not installed.

Conventions used in tables and records:

- Line numbers are the line of the `id:` property of the mutation definition (the one that carries `type: CommandType.MUTATION`).
- Param field tags: `[C]` coordinates (row/col indices, ranges, or cell-matrix keys that are coordinates), `[I]` ids (unit, sheet, rule, object ids), `[P]` payload (values, props, snapshots), `[M]` execution metadata (`trigger`, `__splitChunk__`).
- "Synced?" means: is the mutation executed without `onlyLocal`, so that it reaches `onMutationExecutedForCollab` listeners and therefore a changeset? "always" means no `onlyLocal` call site was found in OSS code. "sometimes onlyLocal" lists the call sites.
- Class vocabulary (exactly one per mutation): `cells`, `row-props`, `col-props`, `merges`, `struct-insert-remove`, `struct-move`, `struct-other`, `sheet-lifecycle`, `sheet-props`, `workbook-props`, `plugin:<family>`, `local-only`.
- `onMutationExecutedForCollab` fires for every MUTATION after its handler returns (not if the handler throws). Collab listeners must filter on `onlyLocal`, `fromCollab`, `fromChangeset`, `syncOnly` themselves (see section 2).

## 1. Counts

Total mutation definitions found: sheets 54, engine-formula 30 (29 in 1.6.3), sheets-conditional-formatting 5, data-validation 3, sheets-filter 4, sheets-table 5, sheets-hyper-link 5 (4 in 1.6.x if the package matched; UNVERIFIED), sheets-note 4, thread-comment 5, sheets-drawing 2 mutations (+1 operation, not a mutation). `core`, `drawing`, `sheets-ui`, `sheets-sort`, `sheets-numfmt`, `sheets-numfmt-ui`, `sheets-data-validation`, `sheets-thread-comment`, `sheets-formula` define 0 mutations.

Total: 54 + 30 + 5 + 3 + 4 + 5 + 5 + 4 + 5 + 2 = 117 in dev. Of these, 115 exist in the 1.6.x line as far as it can be checked: `set-host-external-reference` is dev-only (verified), and `update-rich-hyper-link` is dev-only per git history (the 1.6.3 hyperlink package is not installed, so **UNVERIFIED** by inspection of 1.6.3 itself).

Per class (dev):

| class | count | members |
|---|---|---|
| cells | 5 | set-range-values, move-range, reorder-range, set.numfmt, remove.numfmt |
| row-props | 6 | set-row-data, set-row-hidden, set-row-visible, set-worksheet-row-height, set-worksheet-row-is-auto-height, set-worksheet-row-auto-height |
| col-props | 4 | set-col-data, set-col-hidden, set-col-visible, set-worksheet-col-width |
| merges | 2 | add-worksheet-merge, remove-worksheet-merge |
| struct-insert-remove | 4 | insert-row, insert-col, remove-rows, remove-col |
| struct-move | 2 | move-rows, move-columns |
| struct-other | 3 | set-worksheet-row-count, set-worksheet-column-count, set-frozen |
| sheet-lifecycle | 4 | insert-sheet, remove-sheet, set-worksheet-order, copy-worksheet-end (no-op marker) |
| sheet-props | 6 | set-worksheet-name, set-worksheet-hidden, set-tab-color, set-gridlines-color, toggle-gridlines, set-worksheet-default-style |
| workbook-props | 2 | set-workbook-name, set-workbook-calculation-settings |
| plugin:permission (in `sheets`) | 7 | add/delete/set-range-protection, add/set/delete-worksheet-protection, set-worksheet-permission-points |
| plugin:range-theme (in `sheets`) | 7 | add-range-theme, set-range-theme, remove-range-theme, register/unregister-worksheet-range-theme-style, set-worksheet-range-theme-style, remove-worksheet-range-theme-style |
| local-only (in `sheets`) | 2 | empty, mark-dirty-filter-change |
| plugin:formula (engine-formula) | 3 | set-defined-name, remove-defined-name, set-host-external-reference (dev only) |
| local-only (engine-formula) | 27 | the calculation, bookkeeping and worker-bridge mutations (section 4.1) |
| plugin:conditional-formatting | 5 (4 data, 1 marker) | add, delete, set, move, formula-mark-dirty (marker is local-only in effect, see 4.2) |
| plugin:data-validation | 3 | addRule, removeRule, updateRule |
| plugin:filter | 4 (2 synced, 2 personal/derived) | set-filter-range, remove-filter synced; set-filter-criteria, re-calc-filter conditionally local |
| plugin:table | 5 | add-table, delete-table, set-sheet-table, move-table, set-table-filter |
| plugin:hyperlink | 5 | add, remove, update, update-ref, update-rich-hyper-link (dev only) |
| plugin:note | 4 | update-note, remove-note, toggle-note-popup, update-note-position |
| plugin:comment | 5 | add-comment, update-comment, update-comment-ref, resolve-comment, delete-comment |
| plugin:drawing | 2 | set-drawing-apply, set-worksheet-background-image |

Note: the CF marker and the two sheets-filter conditionally-local mutations are counted in their plugin families here, not in `local-only`, because their classification is the family; their local-only behaviour is described in notes.

## 2. Cross-cutting machinery that every record relies on

Execution options (`packages/core/src/services/command/command.service.ts` L180-197): `IExecutionOptions = { onlyLocal?, fromCollab?, fromChangeset? ("from snapshot load"), syncOnly?, [key: string]: any }`.

- `onlyLocal`: the mutation runs locally but must not be shipped. Collab listeners must skip it.
- `syncOnly`: `_execute`/`_syncExecute` return true WITHOUT running the handler (L607-609, L634-637) and fire only the collab listeners, not `onCommandExecuted` (L449-453). The originator uses it to ship a mutation whose local effect was already applied another way (used by the copy-sheet split flow).
- `fromCollab` / `fromChangeset`: set by the collab layer when it replays remote work. Univer's own listeners check them inconsistently (section 6).
- Collab listeners fire only for `type === MUTATION` (L451-457, L512-518), after the handler.
- `_attachMutationTrigger` (L576-605) writes `params.trigger` IN PLACE: the nearest COMMAND on the execution stack wins, then an existing `trigger`, then the nearest OPERATION. So `trigger` is part of shipped params and changes receiver behaviour (active-dirty skips style triggers; sheets-filter checks `trigger !== UndoCommandId`).
  - Round 14 (04 ASM-AD109, ASM-AD110, REQ-AD158, REQ-AD159; review R14A-A1): "the nearest COMMAND on the execution stack" need not be the one executing the mutation. An execution cut short (a before-listener, the handler or an `onCommandExecuted` listener throws) never leaves the stack (`stackItemDisposable.dispose()` is on the normal path only), and an `executeCommand` stays on it while its handler awaits; from then on Univer gives every mutation executed alone that command's id. The adapters do not read `trigger`: they follow the executions themselves (the innermost command whose call runs synchronously) and, before any listener, set `trigger` right where the formula plugin reads it and on their own writes. Shipped operations never carry `trigger` (04 REQ-AD6).
- `IMutationCommonParams = { trigger?, __splitChunk__? }` (L107-122).
- `sequenceExecute(tasks, commandService, options?)` (L720) uses `syncExecuteCommand` per task and stops on the first failure. `UndoCommand` runs `sequenceExecute(undoMutations)` with NO options, so undo mutations are ordinary synced mutations (no `trigger` identifying them as undo other than `UndoCommandId`).

`SheetInterceptorService` (`packages/sheets/src/services/sheet-interceptor/sheet-interceptor.service.ts`): `interceptCommand` (getMutations returns `{preRedos, redos, preUndos, undos}`), `interceptAfterCommand`, `interceptBeforeCommand`, `interceptRanges`, `interceptAutoHeight`. Structural commands compose `[preRedos, core mutations, redos]` and run them in one `sequenceExecute`. `afterCommandExecute` redos run in a SEPARATE `sequenceExecute` whose result is ignored, and are appended to the history afterwards.

`RefRangeService` (`packages/sheets/src/services/ref-range/ref-range.service.ts`, `util.ts` `adjustRangeOnMutation` ~L1301):

- `registerRefRange` is command-level: the originator computes new ranges and emits synced mutations. Nothing happens on a remote replica until those mutations arrive.
- `watchRange` is mutation-level via `onCommandExecuted`, with no `fromCollab` check, on every replica. `adjustRangeOnMutation` understands RemoveSheet, MoveRows/Cols, Remove/Insert Row/Col, MoveRange.

`Styles` (`packages/core/src/sheets/styles.ts`): see finding d. Style ids are random and per-replica.

Units (`IUniverInstanceService`, core 1.6.3; 04 ASM-AD90): `disposeUnit(id)` (26214-26229) takes the unit off the list, announces it on `unitDisposed$`, then disposes it. Disposing the Univer (`univer.dispose()`, the injector disposes the service, 26082-26091) completes `unitAdded$`, while the command service and the units are whole (04 ASM-AD92), then disposes the current unit of each type (not every unit; round 12 correction) and empties the lists, without announcing any on `unitDisposed$` (which is not completed either). No mutation of the unit is involved in either; but the formula plugin's subscriber of `unitDisposed$` executes `formula.mutation.set-formula-data` and `formula.mutation.set-array-formula-data` (`onlyLocal`) for the removed workbook while it is announced (sheets-formula 1994, 2049-2061; 04 ASM-AD91), and a mutation of the unit executed with `executeCommand` before still reports afterwards. Univer keeps unit ids apart by type only: a unit of another type may share the workbook's id, and lookups by id take the first (04 ASM-AD94).
- Adapter (round 11 follow-up, 04 REQ-AD138): the editor holds the JavaScript runtime's one place for a collaborative Univer while it is attached; it gives the place up when its workbook is announced on `unitDisposed$` and when `unitAdded$` completes (its Univer disposed), as well as at `dispose`, at the stop of REQ-AD131 and when its last `onDirty` subscriber goes (a session ended). `unitAdded$`'s announcements stay what REQ-AD131 checks.
- Adapter (round 12, 04 REQ-AD139): both announcements, and the host's `dispose`, end the editor: what was captured is settled while the workbook is whole and handed over with the end, the session is told and ends with `LOAD_FAILED`, and nothing is captured, sent or written after it. The editor is bound to the workbook object it attached to, not to its id; a unit of any type with the workbook's id stops synchronisation (REQ-AD131).

## 3. Package `sheets` (54 mutations, exhaustive)

All ids carry the prefix `sheet.mutation.`. All files are in `packages/sheets/src/commands/mutations/`. All 54 are the same in 1.6.3 (same id, same params). "1.6.3: same" below means handler spot-checked or interface-compared.

### 3.1 Table

| id | class | scope | coordinate fields | synced? | notes |
|---|---|---|---|---|---|
| set-range-values (set-range-values.mutation.ts:157) | cells | sheet | cellValue keys (row, col) | always, except formula-result application and formula sibling clears (onlyLocal) | partial per-cell merge, type inference |
| move-range (move-range.mutation.ts:42) | cells | sheet(s) | fromRange, toRange (informational), from.value/to.value keys | always | absolute cell replacement; cross-sheet via `from.subUnitId`/`to.subUnitId` |
| reorder-range (reorder-range.mutation.ts:39) | cells | sheet | range, order{row: srcRow} | always | permutes cell objects, not row props |
| set.numfmt (numfmt.mutation.ts:87) | cells | sheet | values[key].ranges | always | rewrites cell `s` through local style ids |
| remove.numfmt (numfmt.mutation.ts:122) | cells | sheet | ranges | always | same |
| set-row-data (set-row-data.mutation.ts:53) | row-props | sheet | rowData keys (row index) | always | partial per-row key merge; null removes the row entry |
| set-col-data (set-col-data.mutation.ts:53) | col-props | sheet | columnData keys | always | same for columns |
| set-row-hidden (set-row-visible.mutation.ts:89) | row-props | sheet | ranges | always | sets `hd` |
| set-row-visible (set-row-visible.mutation.ts:42) | row-props | sheet | ranges | always | clears `hd` |
| set-col-hidden (set-col-visible.mutation.ts:42) | col-props | sheet | ranges | always | sets `hd` |
| set-col-visible (set-col-visible.mutation.ts:89) | col-props | sheet | ranges | always | clears `hd` |
| set-worksheet-row-height (set-worksheet-row-height.mutation.ts:119) | row-props | sheet | ranges, rowHeight map keys | always | `h`; default value deletes the key |
| set-worksheet-row-is-auto-height (set-worksheet-row-height.mutation.ts:155) | row-props | sheet | ranges | always | `ia` flag |
| set-worksheet-row-auto-height (set-worksheet-row-height.mutation.ts:183) | row-props | sheet | rowsAutoHeightInfo[].row | always (emitted by sheets-ui) | `ah`, a render-measured derived value |
| set-worksheet-col-width (set-worksheet-col-width.mutation.ts:61) | col-props | sheet | ranges | always | SKIPS hidden columns (state dependent) |
| add-worksheet-merge (add-worksheet-merge.mutation.ts:39) | merges | sheet | ranges | always | push, no overlap/dup check |
| remove-worksheet-merge (remove-worksheet-merge.mutation.ts:56) | merges | sheet | ranges | always | removes every merge intersecting any range |
| insert-row (insert-row-col.mutation.ts:44) | struct-insert-remove | sheet | range (rows), rowInfo keys | always | does not touch merges/freeze/others |
| insert-col (insert-row-col.mutation.ts:92) | struct-insert-remove | sheet | range (cols), colInfo keys | always | same |
| remove-rows (remove-row-col.mutation.ts:48) | struct-insert-remove | sheet | range | always | |
| remove-col (remove-row-col.mutation.ts:123) | struct-insert-remove | sheet | range | always | |
| move-rows (move-rows-cols.mutation.ts:72) | struct-move | sheet | sourceRange, targetRange | always | targetRange.startRow is an index in PRE-move coordinates |
| move-columns (move-rows-cols.mutation.ts:153) | struct-move | sheet | sourceRange, targetRange | always | same for columns |
| set-worksheet-row-count (set-worksheet-row-count.mutation.ts:44) | struct-other | sheet | rowCount (absolute) | always | |
| set-worksheet-column-count (set-worksheet-column-count.mutation.ts:44) | struct-other | sheet | columnCount (absolute) | always | |
| set-frozen (set-frozen.mutation.ts:64) | struct-other | sheet | startRow, startColumn, ySplit, xSplit | always if `freezeSync` true; onlyLocal if false | overwrites freeze (resetScroll not stored) |
| insert-sheet (insert-sheet.mutation.ts:41) | sheet-lifecycle | workbook | index (position) | always | duplicate id returns false; carries whole sheet snapshot |
| remove-sheet (remove-sheet.mutation.ts:57) | sheet-lifecycle | workbook | none (subUnitId is an id) | always | |
| set-worksheet-order (set-worksheet-order.mutation.ts:39) | sheet-lifecycle | workbook | fromOrder, toOrder (INDEX based) | always | removal by index, not by id |
| copy-worksheet-end (copy-worksheet-end.mutation.ts:30) | sheet-lifecycle | sheet | none | always | no-op marker, server hook |
| set-worksheet-name (set-worksheet-name.mutation.ts:48) | sheet-props | sheet | none | always | no uniqueness check |
| set-worksheet-hidden (set-worksheet-hide.mutation.ts:45) | sheet-props | sheet | none | always | |
| set-tab-color (set-tab-color.mutation.ts:43) | sheet-props | sheet | none | always | |
| set-gridlines-color (set-gridlines-color.mutation.ts:43) | sheet-props | sheet | none | always | |
| toggle-gridlines (toggle-gridlines.mutation.ts:28) | sheet-props | sheet | none | always | |
| set-worksheet-default-style (set-worksheet-default-style.mutation.ts:28) | sheet-props | sheet | none | always | string form is a replica-local style id |
| set-workbook-name (set-workbook-name.mutation.ts:26) | workbook-props | workbook | none | always | |
| set-workbook-calculation-settings (set-workbook-calculation-settings.mutation.ts:26) | workbook-props | workbook | none | always | |
| add-range-protection (add-range-protection.mutation.ts:39) | plugin:permission | sheet | rules[].ranges | always | |
| delete-range-protection (delete-range-protection.mutation.ts:43) | plugin:permission | sheet | none | always | |
| set-range-protection (set-range-protection.mutation.ts:31) | plugin:permission | sheet | rule.ranges | always | |
| add-worksheet-protection (add-worksheet-protection.mutation.ts:29) | plugin:permission | sheet | none | always | |
| set-worksheet-protection (set-worksheet-protection.mutation.ts:29) | plugin:permission | sheet | none | always | |
| delete-worksheet-protection (delete-worksheet-protection.mutation.ts:27) | plugin:permission | sheet | none | always | |
| set-worksheet-permission-points (set-worksheet-permission-points.mutation.ts:29) | plugin:permission | sheet | none | always | ignores unitId/subUnitId in handler |
| add-range-theme (add-range-theme.mutation.ts:30) | plugin:range-theme | workbook | none | always | no OSS emitter by `.id` |
| set-range-theme (set-range-theme.mutation.ts:30) | plugin:range-theme | workbook | none | always | no OSS `.id` emitter found |
| remove-range-theme (remove-range-theme.mutation.ts:28) | plugin:range-theme | workbook | none | always | |
| register-worksheet-range-theme-style (register-range-theme.mutation.ts:31) | plugin:range-theme | workbook | none | always | |
| unregister-worksheet-range-theme-style (unregister-range-theme-style.mutation.ts:28) | plugin:range-theme | workbook | none | always | |
| set-worksheet-range-theme-style (add-worksheet-range-theme.mutation.ts:24) | plugin:range-theme | sheet | range | always | |
| remove-worksheet-range-theme-style (delete-worksheet-range-theme.mutation.ts:24) | plugin:range-theme | sheet | range | always | |
| empty (empty.mutation.ts:21) | local-only | none | none | no emitter found | no-op handler, no `.id` reference in OSS |
| mark-dirty-filter-change (mark-dirty-filter-change.mutation.ts:28) | local-only | sheet | filterRange | emitted WITHOUT onlyLocal by sheets-filter commands | no-op handler; still lands in changesets unless the collab layer drops it (**UNVERIFIED** how the existing collab layer treats it) |

### 3.2 Per-mutation records

Record format: Defined; Params; Scope; Handler; Undo; Sync; Emitters; Reactions; Class.

Emitter and reaction lists name files, not every line. Full `.id` reference lists were produced by grepping `<MutationName>.id` across `packages/` (non-test).

#### sheet.mutation.set-range-values (cells)

- Defined: `packages/sheets/src/commands/mutations/set-range-values.mutation.ts:157` (handler ~L161-199, undo factory L114-154, `overrideStyle` L251-270). 1.6.3: same, including `sourceFormulaData`.
- Params `ISetRangeValuesMutationParams`: `unitId[I]`, `subUnitId[I]`, `cellValue?[C keys + P]` (`IObjectMatrixPrimitiveType<Nullable<ICellData>>`, keys are row then col), `isOverrideStyle?[P]`, `sourceFormulaData?[P]` (stale-result guard: per cell, the `f`/`si` the sender expected), `trigger?[M]`, `__splitChunk__?[M]`.
- Scope: sheet.
- Handler: for each cell in `cellValue`: a falsy value deletes the cell; otherwise `mergeCellData` merges per key. Keys in the OVERWRITE set `{f, p, si, custom, ref, xf, ft, fd}`: `null` deletes the key, `undefined` is ignored, anything else replaces. `v` goes through `getCellValue(type)` where the cell type is inferred from the RECEIVER's current number format (`getCellType`), so the stored `v`/`t` can differ from the sender's. `s` goes through `handleStyle` (or `overrideStyle` when `isOverrideStyle`), which resolves a string style id against the receiver's `Styles` table. The old `t` is preserved when the incoming value has neither `v` nor `t`. If a number-format pattern changed while the value was preserved, the value is re-typed. When `f` becomes null/'' and `si` is not a formula id, `ft`/`fd` are deleted too. An empty merged result deletes the cell. `isStaleFormulaResult` skips a cell when its current `f`/`si` differ from `sourceFormulaData` (so a late formula result does not overwrite a newer edit). Not idempotent in general only because of type inference and style table lookup; re-applying the same literal values converges.
- Undo: `SetRangeValuesUndoMutationFactory` (L114-154). Needs the workbook `Styles` and the current cells of every target cell. It stores `s` as a style OBJECT (`transformStyle`) and retains the other raw fields. The undo is therefore itself a `set-range-values` with full old cell objects (not a delta).
- Sync: synced by default. `onlyLocal` call sites: `packages/sheets/src/controllers/calculate-result-apply.controller.ts` L41-111 (formula result application, with `fromFormula`, `applyFormulaCalculationResult`, `sourceFormulaData`), `packages/sheets-formula/src/controllers/update-formula.controller.ts` L183-212 (sibling `si` rewrite, `fromFormula`). Formula results are NOT replicated; each replica computes its own.
- Emitters (commands): `set-range-values.command.ts` (L56-160; executes the mutation first at L116, then `onCommandExecute` interceptors, then auto-height redos; history is `[mutation, ...redos, ...autoHeightRedos, followSelection]`; sets `ft`/`fd` to null for a changed `f`, L106-112), `set-style.command.ts`, `set-border.command.ts`, `clear-selection-{all,content,format}.command.ts`, `add-worksheet-merge.command.ts` / `remove-worksheet-merge.command.ts`, `auto-fill.command.ts`, `append-row.command.ts`, `copy-worksheet.command.ts`, `insert-row-col.command.ts` / `remove-row-col.command.ts` (style copy and undo of removed cells), `insert-range-move-*.command.ts` / `delete-range-move-*.command.ts` via `utils/handle-range.mutation.ts`, `split-text-to-columns.command.ts`, `text-to-number.command.ts`, `toggle-checkbox.command.ts`, `set-range-custom-metadata.command.ts`. Other packages: sheets-ui (clipboard, auto-fill-ui, format-painter), sheets-formula (`update-formula.controller`, `unit-qualifier-rename.controller`, `formula-reorder.controller`, `ref-range-formula.ts`), sheets-formula-ui (`formula-clipboard.controller`), sheets-data-validation (`data-validation.command.ts`), sheets-hyper-link (add/remove/update-hyper-link commands, `rich-text-ref-range.controller`), sheets-numfmt (`set-numfmt.command`, `numfmt-cell-content.controller`), sheets-table (set/row-col commands, `calculated-column.ts`), sheets-table-ui (`sheets-table-ui.service`).
- Reactions (mutation-level, run on every replica): `update-formula.controller` `beforeCommandExecuted` (L126-136, registers formulas, does NOT skip `fromCollab`; skips `onlyLocal`/`syncOnly`/`fromChangeset`, see finding h); `active-dirty.controller` (L82-97, `shouldTrigger: !onlyLocal && trigger not in {SetStyle, SetBorder, ClearSelectionFormat}`); `dv-cache.service` L52 (when `!onlyLocal`); `conditional-formatting.service` L221-330 (dirty marking); `sheets-filter.controller` L1135 (extends filter range when `!onlyLocal && trigger !== UndoCommandId`); sheets-ui `sheet.render-controller` L601 (render dirty area, skipped for `fromChangeset`), `data-sync.controller`, `status-bar.controller` (UI only).
- Class: `cells`. It writes per-cell content, and is the only mutation that creates or deletes cell objects through a per-key merge.
- Adapter (round 12, reviewer B's QB3; 04 REQ-AD149, ASM-AD101): refused before it executes when `cellValue` has a row key that is no number or a row that is `null` (`cell values must be rows of cells by row index`). The formula plugin's dirty-range controller (`_getDirtyRangesByCellValue`) throws on such a matrix in the trigger's flush and the engine of that Univer never starts a calculation again. `SetRangeValuesCommand` makes one of a `value` that is no array and no cell by `isICellData` (core 3746: no `s`, `p`, `v`, `t`, `f`, `ft`, `fd`, `si`, `custom`), e.g. `{ ref }` alone, which it takes for a matrix with the row `ref`. Other malformed forms (negative or fractional row keys, rows or cells that are texts or numbers, column keys that are no numbers) leave the engine computing (the fix's experiment x10); not refused. Round 13 (reviewer A's M4 and QA2): the test is the controller's own read, `matrix[Number(key)]` being `null` or `undefined`, so a row that is `undefined` and a key that spells a number another way (`"01"`) are refused as well; `move-range` is checked the same way (below).
- Adapter (round 25, reviewer B's p03 and p04; 04 REQ-AD224, REQ-AD125, REQ-AD228; R25A-B3, R25A-B4): because the merge changes only the keys a write names, a value written over a cell whose `f` is a text (`{v: 5, t: 2}` over `{f: 'B1'}`, no `f: null`) keeps the `f`, and a bare `{si}` written over a formula cell keeps its `f` and makes it a formula cell of that group. After a local write the adapter now looks at every cell the write names, whatever keys it names (`ownResults`: a value left on formula content whose `f` is no formula is taken away, as the model holds none), and on every path it reads the cells the write names before and after it (`groupFormulas`, `groupsChanged`): a cell that stopped or started being a formula cell of a group has the group's members told to the engine, one that started as a head.

#### sheet.mutation.move-range (cells)

- Defined: `move-range.mutation.ts:42` (handler L24-56).
- Params `IMoveRangeMutationParams`: `unitId[I]`, `fromRange[C]` (informational), `toRange[C]` (informational), `from: {subUnitId[I], value[C keys + P]}`, `to: {subUnitId[I], value[C keys + P]}`.
- Scope: sheet, or two sheets (cross-sheet move).
- Handler: writes ABSOLUTE cell values. Applies `from.value` first, then `to.value`, so cells in both end with the `to` value. A null/undefined cell becomes `realDeleteValue`; any other value uses `setValue`, which REPLACES the whole cell object (no per-key merge). `fromRange`/`toRange` are not used by the handler; listeners (ref-range, CF, rich hyperlink, active-dirty, render) read them.
- Undo: composed in `getMoveRangeUndoRedoMutations` (`move-range.command.ts` L276-294): the inverse is another `move-range` with swapped from/to and old cell snapshots. `fromUndoCellValue`/`toRedoCellValue` convert `s` to style objects (`cellData.s = styles.get(s)`), but `toUndoCellValue` (the undo's `from.value`, L291-294) keeps RAW cells whose `s` is a string style id.
- Sync: always synced.
- Emitters: `move-range.command.ts` (L76-327; returns null / error `acrossMergedCell` if the target does not align to merges unless `ignoreMerge`); sheets-ui `clipboard.controller` (cut/paste), `auto-fill-ui.controller`.
- Reactions: `ref-range.service` (`watchRange` `adjustRangeOnMutation`), `conditional-formatting.service`, `active-dirty.controller`, sheets-hyper-link `rich-text-ref-range.controller`, sheets-ui render and `data-sync.controller`.
- Class: `cells`. It moves cell content between coordinates and also changes the cell content of the sources; it does not shift other cells.
- Adapter (round 13, reviewer A's QA2; 04 REQ-AD149, ASM-AD101): refused before it executes when `from.value` or `to.value` has a row that the dirty-range controller cannot read by its numeric key (`matrix[Number(key)]` is `null` or `undefined`: a row that is `null` or `undefined`, a row key that is no number or spells one another way such as `"01"`, an array with a `null` row). The handler itself skips such rows (`ObjectMatrix.forValue`, core 8143-8156) and the mutation runs; the controller (sheets-formula 2609-2615) then throws in the trigger's flush and the engine of that Univer never starts a calculation again (the author's probe q02). A negative row key is read and not refused.
- Round 24 (reviewer B's z01; 04 ASM-AD168, REQ-AD228): `setValue` puts the very objects of `from.value` and `to.value` into the cell matrix (sheets `plugin-CdmeemCx.js` 1645-1668). A later `set-range-values` merges into such an object in place (04 ASM-AD145), so a `move-range` kept on the undo stack carries the merged cell when it is redone: after the formula plugin has rewritten a moved shared primary as a plain formula, Univer's redo of `MoveRangeCommand` deletes the primary from its old place with its `si` and writes it at the new place without it. The adapter notes the formula cells of shared-formula groups on both sides before the mutation executes and tells the engine about the members of a group one of them left (REQ-AD228).
- Round 25 (reviewer B's p01, p02; 04 ASM-AD170, REQ-AD228; R25A-B1, R25A-B2): because `setValue` replaces the whole cell, a member moved onto its group's formula cell leaves that cell with the member's `si` and no `f` (the group lost a formula cell although the `si` stayed). The undo of a move to another sheet writes the formula cell back with `{f, si}` by this mutation alone: the formula plugin's own undo write of its rewrite of the moved cell lands on the other sheet (on one sheet it writes the cell back with `{f, si}` itself, a head of REQ-AD125). The adapter now reads the cells of both sides again after the mutation (one map per sheet) and tells the members of every group that lost or gained a formula cell there, a gained one as a head (`groupsChanged`).

#### sheet.mutation.reorder-range (cells)

- Defined: `reorder-range.mutation.ts:39` (undo factory L26).
- Params `IReorderRangeMutationParams`: `unitId[I]`, `subUnitId[I]`, `range[C]`, `order[C]` (`{[row]: sourceRow}`; keys and values are rows).
- Scope: sheet.
- Handler: clones the cell at `order[row]` for every column of `range` into a temp matrix first (a correct permutation even for cycles), then writes them back with `setValue`. Row properties (heights, hidden) are NOT reordered; only cell objects move. Reads the receiver's local cells, so its result depends on receiver state at the range.
- Undo: `ReorderRangeUndoMutationFactory` inverts the map. No state needed beyond params.
- Sync: always synced.
- Emitters: `reorder-range.command.ts` L40-92 (requires `SheetSkeletonService`, render-dependent, for row-height/auto-height info), called by `SortRangeCommand` in sheets-sort.
- Reactions: `formula-reorder.controller` (command-level interceptor that emits a synced `set-range-values` with shifted formulas, see 4.1), `conditional-formatting.service`, `active-dirty.controller`, `rich-text-ref-range.controller`.
- Class: `cells`. It permutes cell objects within a range.

#### sheet.mutation.set.numfmt and sheet.mutation.remove.numfmt (cells)

- Defined: `numfmt.mutation.ts:87` and `:122` (undo factories `factorySetNumfmtUndoMutation` L24, `factoryRemoveNumfmtUndoMutation` L134). Full ids are `sheet.mutation.set.numfmt` and `sheet.mutation.remove.numfmt`.
- Params: `set.numfmt`: `unitId[I]`, `subUnitId[I]`, `values: {[key]: {ranges[C]}}`, `refMap: {[key]: {pattern[P]}}`. `remove.numfmt`: `unitId[I]`, `subUnitId[I]`, `ranges[C]`. The `key` strings come from a `createUniqueKey` local counter and are scoped to one mutation only (they are not durable ids).
- Scope: sheet.
- Handler: `NumfmtService` (`packages/sheets/src/services/numfmt/numfmt.service.ts`) edits cell style per cell via `styles.setValue` (replica-local style ids) in place. `deleteValues` assigns `cell.s = newStyleId`; `setValues` creates cells `{s: id}` for empty cells. So numfmt mutations are CELL-state mutations, not a separate overlay.
- Undo: `factorySetNumfmtUndoMutation` (L24) reads each affected cell's old pattern through `INumfmtService.getValue` and emits a `set.numfmt` for cells that had a pattern plus a `remove.numfmt` for cells that had none; `factoryRemoveNumfmtUndoMutation` (L134) is the mirror.
- Sync: always synced.
- Emitters: sheets-numfmt `set-numfmt.command.ts`, `text-to-number.command.ts`; sheets-numfmt-ui (`numfmt-menu-util.ts`, `numfmt.editor.controller.ts` L294 `interceptCommand` on `SetRangeValuesCommand` adds numfmt mutations from collected effects, `ui.controller.ts`).
- Reactions: `sheets-numfmt/src/controllers/numfmt-cell-content.controller.ts` L104 (UI cell content).
- Class: `cells`. It rewrites `s` on cells in ranges.

#### sheet.mutation.set-row-data / set-col-data (row-props / col-props)

- Defined: `set-row-data.mutation.ts:53`, `set-col-data.mutation.ts:53` (undo factories `SetRowDataMutationFactory` L28, `SetColDataMutationFactory` L28).
- Params: `unitId[I]`, `subUnitId[I]`, `rowData[C keys + P]` / `columnData[C keys + P]` (`IObjectArrayPrimitiveType<Nullable<IRowData | IColumnData>>`).
- Scope: sheet.
- Handler: validates dimensions (returns false on invalid). A null entry calls `removeRow`/`removeColumn`; otherwise `getRowOrCreate`/`getColumnOrCreate` then `Object.assign` (partial per-key merge into the row/column object). Idempotent for the same payload.
- Undo: `getOldRowData`/`getOldColumnData` capture the previous full entry (including derived `ah`).
- Sync: always synced.
- Emitters: `set-row-data.command.ts`, `set-col-data.command.ts` (sheets-ui `sheet.render-controller` only listens).
- Class: `row-props` / `col-props`. They write the per-row or per-column property objects.
- Formula engine (round 8, 04 REQ-AD112, ASM-AD51): the formula plugin does not follow `set-row-data`; a change of `hd` it makes is not passed on to the engine, so `SUBTOTAL(1xx)` and `AGGREGATE` with a hidden-rows option keep their old results. The adapters tell the engine (`rowsShown`) for the rows whose visibility changed.

#### sheet.mutation.set-row-hidden / set-row-visible / set-col-hidden / set-col-visible (row-props / col-props)

- Defined: `set-row-visible.mutation.ts:42` (`set-row-visible`), `:89` (`set-row-hidden`); `set-col-visible.mutation.ts:42` (`set-col-hidden`), `:89` (`set-col-visible`).
- Params: `unitId[I]`, `subUnitId[I]`, `ranges[C]` (row ranges for rows, column ranges for cols).
- Scope: sheet.
- Handler: sets `hd` to hidden/visible on each row/col in the ranges via `getRowOrCreate`/`getColumnOrCreate`. `getSheetBySheetId(...)!` is non-null-asserted, so a missing sheet throws a TypeError. Idempotent.
- Undo: `Set{Row,Col}{Hidden,Visible}UndoMutationFactory` return the same ranges; the command picks the inverse mutation id.
- Sync: always synced.
- Emitters: `set-row-visible.command.ts`, `set-col-visible.command.ts`; sheets-ui `freeze.render-controller` references them as listeners; `sheet-drawing-transform-affected.controller` (interceptAfterCommand) reacts.
- Formula engine (round 8, 04 ASM-AD51): the formula plugin follows the two row mutations (s-formula 1.6.3 `_initialHideRow` / `_getHideRowMutation`, 2531-2551, 2660-2668): every cell of the rows dirty and the sheet's dependency tree cleared. The engine reads no hidden column.
- Reactions: `active-dirty.controller`, `zebar-crossing.controller`, `freeze.render-controller`, `sheet-drawing-transform-affected.controller`.
- Class: `row-props` / `col-props`.

#### sheet.mutation.set-worksheet-row-height, set-worksheet-row-is-auto-height, set-worksheet-row-auto-height (row-props)

- Defined: `set-worksheet-row-height.mutation.ts:119`, `:155`, `:183` (undo factories L49, L72, L95).
- Params: `set-worksheet-row-height`: `unitId[I]`, `subUnitId[I]`, `ranges[C]`, `rowHeight[P]` (`number | {[row]: Nullable<number>}`). `set-worksheet-row-is-auto-height`: `unitId`, `subUnitId`, `ranges[C]`, `autoHeightInfo[P]`. `set-worksheet-row-auto-height`: `unitId`, `subUnitId`, `rowsAutoHeightInfo[C+P]` (`{row, autoHeight?}[]`).
- Scope: sheet.
- Handler: `row-height`: validates dimensions then `rowManager.setRowHeight`, which DELETES `h` when the value equals the default (`defaultRowHeight`) and clamps to `MAXIMUM_ROW_HEIGHT` (2000) (`packages/core/src/sheets/row-manager.ts` L113-131). `is-auto-height`: sets `ia`. `row-auto-height`: sets `ah`. `getRowHeight` uses `ah` when `ia == null || ia === TRUE` (row-manager L98-104), so `ah` effectively overrides `h` unless `ia` is explicitly FALSE.
- Undo: factories read the old `h`/`ia`/`ah` from the row manager.
- Sync: all three are synced. `row-auto-height` is emitted by sheets-ui `AutoHeightController` (via `interceptAutoHeight` `generateMutationsOfAutoHeight`, a redo in the command's sequence) and by `AutoHeightService` (`packages/sheets-ui/src/services/auto-height.service.ts` L175, idle-time `syncExecuteCommand` with no options), plus `auto-fill.service`, `clipboard.service`, `canvas-pop-manager.service`, `freeze.render-controller`, sheets-drawing `sheet-drawing-transform-affected.controller`, sheets-drawing-ui `canvas-float-dom-manager.service`, sheets-formula-ui `formula-editor-show.controller`. The only `onlyLocal` in that chain are the OPERATIONS `MarkDirtyRowAutoHeightOperation` / `CancelMarkDirty...` (`auto-height.controller.ts` L52/63), which are not mutations.
- Emitters (row-height/is-auto): `set-worksheet-row-height.command.ts`, `set-row-visible.command.ts` (height recompute), sheets-ui `menu.ts`, `auto-fill-ui.controller`.
- Class: `row-props`.

#### sheet.mutation.set-worksheet-col-width (col-props)

- Defined: `set-worksheet-col-width.mutation.ts:61` (undo factory L34).
- Params: `unitId[I]`, `subUnitId[I]`, `ranges[C]` (column ranges), `colWidth[P]` (number or per-column map).
- Handler: STATE DEPENDENT. It skips columns for which `worksheet.getColVisible(col)` is false (hidden columns), then `columnManager.setColumnWidth`, which deletes `w` when equal to the default (`column-manager.ts` L198-216).
- Undo: reads old widths.
- Sync: always synced.
- Emitters: `set-worksheet-col-width.command.ts`, `set-col-visible.command.ts`, sheets-ui `auto-width.controller`, clipboard, auto-fill-ui, menu.
- Class: `col-props`.
- Formula engine (round 11, 04 ASM-AD85, R11A-B2): the formula plugin registers no dirty conversion for it (nor for `set-col-data` or the number-format and style mutations), so `CELL("width")` keeps its old result in the engine's incremental calculation. The adapter does nothing at this mutation: a workbook that holds `CELL` (or another reader of what the engine does not follow, `SUMIF`, `AVERAGEIF`, `LOOKUP`, `GETPIVOTDATA`) runs after every edit (04 REQ-AD134); dirtying the readers at this mutation was tried and removed (no test told it apart once the run is due).

#### sheet.mutation.add-worksheet-merge / remove-worksheet-merge (merges)

- Defined: `add-worksheet-merge.mutation.ts:39` (undo `AddMergeUndoMutationFactory` L22), `remove-worksheet-merge.mutation.ts:56` (undo `RemoveMergeUndoMutationFactory` L22).
- Params: `unitId[I]`, `subUnitId[I]`, `ranges[C]`.
- Scope: sheet.
- Handler: `add`: pushes ranges onto `config.mergeData` with NO dedup or overlap check, then `getSpanModel().rebuild`; throws if the sheet is missing. `remove`: removes EVERY merge in config that intersects ANY of the given ranges (state dependent), then rebuilds. Neither shifts anything.
- Undo: `add` -> remove of the same ranges (note this removes by intersection, so it can remove a different pre-existing merge). `remove` -> re-adds the intersecting merges; needs the current `mergeData` at the time of undo creation.
- Sync: always synced.
- Emitters: `add-worksheet-merge.command.ts`, `remove-worksheet-merge.command.ts`, sheets-ui `auto-fill.controller`, `format-painter.controller`, plus `merge-cell.controller` interceptors on many commands (L153, `interceptRanges` L207).
- Reactions (implicit shifts): `merge-cell.controller._commandExecutedListener` (`packages/sheets/src/controllers/merge-cell.controller.ts` L1138-1260) shifts the stored merges at MUTATION level when it sees InsertRow/Col, RemoveRow/Col, MoveRows/Cols mutations, with no `fromCollab` check, so the shift is applied on both originator and receiver. `_onRefRangeChange` (L300-355) and handlers L420-1100 make the command-level adjustments (explicit remove/add-merge for merges that intersect the structural change).
- Class: `merges`.

#### sheet.mutation.insert-row / insert-col (struct-insert-remove)

- Defined: `insert-row-col.mutation.ts:44` and `:92` (undo factories `InsertRowMutationUndoFactory` L27, `InsertColMutationUndoFactory` L75).
- Params: `unitId[I]`, `subUnitId[I]`, `range[C]` (start/end row for rows, col for cols; `rangeType` may be mutated onto it by the command), `rowInfo?[C keys + P]` / `colInfo?[C keys + P]` (`IObjectArrayPrimitiveType<IRowData>`, indexed relative to the inserted block: for insert-row, `h`, `hd`, and on undo of remove, the full removed row data incl. `ah`, `ia`, `s`).
- Scope: sheet.
- Handler (L20-45 region): throws if the sheet is missing; returns false if `rowInfo` has invalid dimensions; `rowManager.insertRowsWithData`, `setRowCount(+n)`, `cellMatrix.insertRows` (and the column equivalents). It does NOT touch merges, freeze, filters, drawings or any plugin model.
- Undo: remove-rows / remove-col of the same range (factory throws if the sheet is missing).
- Sync: always synced.
- Emitters: `insert-row-col.command.ts` (InsertRowByRangeCommand L98-190; insert col analogous), `append-row.command.ts`, `insert-range-move-down.command.ts` (when the data would overflow), `insert-range-move-right.command.ts`, `split-text-to-columns.command.ts`, sheets-table `sheet-table-row-col.command.ts`, sheets-ui `clipboard.controller`, `auto-fill-ui.controller`, `editing.render-controller`; `remove-row-col.command.ts` (undo).
- Reactions: see finding a for the full list. Mutation-level: `merge-cell.controller._commandExecutedListener`, `sheet-table-ref-range.controller` L572-640, `rich-text-ref-range.controller`, `range-protection.ref-range` (cache rebuild, `_initReBuildCache` L600-607), `conditional-formatting.service`, `active-dirty.controller`, `zebar-crossing.controller`, `sheets-filter.controller`, `sheets-filter-sync.controller`, `freeze-sync.controller` (L28-100 and handlers L102-200, only on `fromCollab` and only when `freezeSync` is false), `watchRange` users (note, hyperlink, thread-comment: `onlyLocal` outputs).
- Class: `struct-insert-remove`. It shifts every row (or column) at or after the insertion point.
- Adapter (round 6, 04 REQ-AD95, ASM-AD40): the insert-col handler writes no cell (`plugin-CdmeemCx.js` 1625-1642); `InsertColCommand` copies the neighbouring styles with its own `set-range-values` after it (5430-5500), which capture marks as any write. Capture compares the new columns whole (`wholeCols`) instead of the whole sheet (a column insertion on 400 000 cells: 714 ms before, 39 ms after). Refused before it executes when the count would pass `MAX_ROWS` / `MAX_COLS` (04 REQ-AD79).

#### sheet.mutation.remove-rows / remove-col (struct-insert-remove)

- Defined: `remove-row-col.mutation.ts:48` (id `sheet.mutation.remove-rows`) and `:123` (id `sheet.mutation.remove-col`). Undo factories `RemoveRowsUndoMutationFactory` L26, `RemoveColMutationFactory` L86.
- Params: `unitId[I]`, `subUnitId[I]`, `range[C]`.
- Scope: sheet.
- Handler: `spliceArray` on the row data (or column data), `cellMatrix.removeRows` (`removeColumns`), `setRowCount(-n)` / `setColumnCount(-n)`. Returns false if the sheet is missing but THROWS if the workbook is missing. A computed `filterOutRows` is unused (dead code). Not idempotent: applying twice removes two blocks.
- Undo: the undo factory captures `rowInfo` (or `colInfo`) from the row manager (includes `h`, `hd`, `ia`, `ah`, `s`, `custom`) so the inserted undo restores the metadata; the command adds a raw `set-range-values` of the removed cells (with raw style id strings and `p`).
- Sync: always synced.
- Emitters: `remove-row-col.command.ts` (RemoveRowByRangeCommand L84-190, RemoveColByRangeCommand L243-318), `append-row.command.ts` (undo), `insert-range-move-*` (undo), sheets-table `sheet-table-row-col.command.ts`, sheets-ui clipboard/auto-fill-ui.
- Reactions: same set as insert-row (finding a).
- Class: `struct-insert-remove`.
- Adapter (round 6): refused before it executes when it would leave no row or no column (04 REQ-AD86: the model's lower limit; the mutation itself removes every row when asked). Before it executes, capture notes the shared-formula groups of the cells it removes; afterwards the members left without a primary lose the results their engine computed (04 REQ-AD90). Applied from a remote operation, it is followed by a full calculation (04 REQ-AD93).

#### sheet.mutation.move-rows / move-columns (struct-move)

- Defined: `move-rows-cols.mutation.ts:72` (`sheet.mutation.move-rows`) and `:153` (`sheet.mutation.move-columns`). Undo factories `MoveRowsMutationUndoFactory` L38, `MoveColsMutationUndoFactory` L117.
- Params: `unitId[I]`, `subUnitId[I]`, `sourceRange[C]`, `targetRange[C]`.
- Scope: sheet.
- Handler: `moveMatrixArray(from, count, to, rowData|colData)` plus `cellMatrix.moveRows` / `moveColumns`. Throws if the sheet is missing. `targetRange.startRow` (startColumn) is the INSERTION INDEX IN PRE-MOVE COORDINATES: moving down means `target > source.end`.
- Undo: the factories compute the inverse separately for the backward and forward cases (the inverse is a different (source, target) pair, not a swap).
- Sync: always synced.
- Emitters: `move-rows-cols.command.ts` (L66-210). The command rejects partially selected merges and moves across merged cells.
- Reactions: as insert-row (finding a), plus freeze interceptor in sheets-ui that depends on UI selections.
- Class: `struct-move`.

#### sheet.mutation.set-worksheet-row-count / set-worksheet-column-count (struct-other)

- Defined: `set-worksheet-row-count.mutation.ts:44`, `set-worksheet-column-count.mutation.ts:44` (undo factories L27, L27).
- Params: `unitId[I]`, `subUnitId[I]`, `rowCount[C]` / `columnCount[C]` (ABSOLUTE counts).
- Handler: sets `config.rowCount`/`columnCount`. Absolute, therefore idempotent but order-sensitive relative to insert/remove (which also change the count by deltas).
- Undo: old count.
- Sync: always synced.
- Emitters: `set-worksheet-row-count.command.ts`, `set-worksheet-column-count.command.ts`; `active-dirty.controller` reacts.
- Class: `struct-other`. A bound on the grid, interacts with insert/remove counters.
- Adapter: refused before it executes when the count is above the maximum (04 REQ-AD79) or, from round 6, below 1 (04 REQ-AD86; the handler takes 0 and negative counts).

#### sheet.mutation.set-frozen (struct-other)

- Defined: `set-frozen.mutation.ts:64` (undo `SetFrozenMutationFactory` L38).
- Params: `unitId[I]`, `subUnitId[I]`, `startRow[C]`, `startColumn[C]`, `ySplit[C]`, `xSplit[C]`, `resetScroll?[M]` (not stored).
- Handler: OVERWRITES `config.freeze` with the four fields (absolute).
- Undo: previous freeze.
- Sync: always synced if `freezeSync` (config, default true); when `freezeSync` is false `SheetsFreezeSyncController` (`packages/sheets/src/controllers/freeze-sync.controller.ts`) makes it `onlyLocal` in `beforeCommandExecuted`.
- Emitters: `set-frozen.command.ts`, sheets-ui `freeze.render-controller.ts` (interceptor, L1252-1488), `canvas-pop-manager.service`, `canvas-float-dom-manager.service`, `freeze-sync.controller` (local adjust on `fromCollab` structural mutations).
- Class: `struct-other`.

#### sheet.mutation.insert-sheet (sheet-lifecycle)

- Defined: `insert-sheet.mutation.ts:41` (undo `InsertSheetUndoMutationFactory` L31).
- Params `IInsertSheetMutationParams`: `unitId[I]`, `index[C]` (position in `sheetOrder`), `sheet[P]` (a whole `IWorksheetData`, with its own `id`), `styles?[P]`, `isCopy?[M]`.
- Handler: if `styles` is present, `workbook.addStyles(styles)` (comment says this means the mutation comes from collaboration); then `addWorksheet(sheet.id, index, cloneWorksheetData(sheet))` (`packages/core/src/sheets/workbook.ts` L197-210): returns false if `sheets[id]` exists (no overwrite), splices `sheetOrder` at `index` (clamped by splice), then `ensureSheetOrderUnique` (L218-231, keeps first occurrences). No OSS emitter sets `styles` (verified by grep of InsertSheetCommand, RemoveSheetCommand undo, CopySheetCommand), so any style ids embedded in `sheet` cells are resolved against the receiver's table (unknown ids are dropped).
- Undo: `remove-sheet` with the sheet id/name.
- Sync: always synced. In copy flow the sheet may be sent through the split path (finding f).
- Emitters: `insert-sheet.command.ts` (L86, `id = sheet.id || generateRandomId()`, name via `uniqueSheetName`/`generateNewSheetName`), `remove-sheet.command.ts` L89 (undo), `copy-worksheet.command.ts` L244.
- Reactions: `update-formula.controller` (`_handleInsertSheetMutation`, onlyLocal formula-data registration), `active-dirty.controller` L114-120, sheets-ui `active-worksheet.controller`, `ref-range.service`.
- Class: `sheet-lifecycle`.
- Adapter (round 6): refused before it executes when the workbook has `MAX_SHEETS` sheets or the sheet's counts are out of range (04 REQ-AD79), and when its id is one the model does not take (`isSheetId`: 1-128 characters, no backslash; 04 REQ-AD86). The formula plugin's dirty conversion gives the engine only the sheet name map (`dirtyNameMap`, s-formula 2571-2578, ASM-AD39), so a full calculation follows it, and another one after the run that carried the names (04 REQ-AD93). Inserted under an id whose removal has executed and is not reported yet, the removal is settled first (04 REQ-AD88).

#### sheet.mutation.remove-sheet (sheet-lifecycle)

- Defined: `remove-sheet.mutation.ts:57` (undo `RemoveSheetUndoMutationFactory` L32).
- Params: `unitId[I]`, `subUnitId[I]`, `subUnitName[P]`.
- Handler: `workbook.removeSheet` (`workbook.ts` L316-336): `_removeSheet` (L316-327) returns false if the sheet is unknown, otherwise deletes the worksheet object, does `sheetOrder.splice(sheetOrder.indexOf(sheetId), 1)` (an `indexOf` of -1 would remove the LAST entry; reachable only if `sheetOrder` and `sheets` disagree), calls `ensureSheetOrderUnique`, and emits `sheetDisposed$`; `removeSheet` then deletes `_snapshot.sheets[id]`. Cascades are NOT in the mutation; they live in command-level interceptors (DV, CF, tables, notes, comments, hyperlinks, drawings, protection, formula).
- Undo: `RemoveSheetUndoMutationFactory` returns an `insert-sheet` with the FULL sheet config plus its index (fails if the sheet is missing at creation time). For large sheets (cell count >= `largeSheetCellCountThreshold`) `RemoveSheetCommand` skips the undo push and calls `IUndoRedoService.clearUndoRedo(unitId)` instead. The command guards `sheets.length <= 1`.
- Sync: always synced.
- Emitters: `remove-sheet.command.ts`, `insert-sheet.command.ts` (undo), `copy-worksheet.command.ts` (undo).
- Reactions: `ref-range.service` (RemoveSheet in `adjustRangeOnMutation`), `dv-cache.service`, `sheet-data-validation-model`, formula `active-dirty.controller`, `update-formula.controller`, sheets-ui `active-worksheet.controller`. See 4.x for the interceptors that contribute `preRedos` (note: `update-formula.controller._getFormulaReferenceMoveInfo` comment L423-426 says RemoveSheetCommand aborts its whole sequence on the first failure).
- Class: `sheet-lifecycle`.
- Adapter (round 6): the guard on the last sheet is in the command only; the mutation removes the last sheet too. Capture refuses it before it executes (04 REQ-AD86). A full calculation follows it, as for insert-sheet (04 REQ-AD93: a removal's run computes references to the removed name as an empty sheet, ASM-AD39).

#### sheet.mutation.set-worksheet-order (sheet-lifecycle)

- Defined: `set-worksheet-order.mutation.ts:39` (undo `SetWorksheetOrderUndoMutationFactory` L27).
- Params: `unitId[I]`, `subUnitId[I]`, `fromOrder[C]`, `toOrder[C]` (indexes into `sheetOrder`).
- Handler: `sheetOrder.splice(fromOrder, 1); sheetOrder.splice(toOrder, 0, subUnitId); ensureSheetOrderUnique()`. INDEX BASED: the item removed at `fromOrder` is whatever sits there, not necessarily `subUnitId`. When a concurrent insert/remove/reorder shifted the array, `fromOrder` points at another sheet; the dedupe at the end can then silently drop a duplicate.
- Undo: swap from/to.
- Sync: always synced.
- Emitters: `set-worksheet-order.command.ts` (computes `fromOrder = sheetOrder.indexOf(subUnitId)`), sheets-ui `SheetBarTabs`, `MobileSheetBar`, `SheetBarMenu`.
- Reactions: formula `active-dirty.controller`.
- Class: `sheet-lifecycle`.

#### sheet.mutation.copy-worksheet-end (sheet-lifecycle, no-op marker)

- Defined: `copy-worksheet-end.mutation.ts:30`.
- Params: `unitId[I]`, `subUnitId[I]`.
- Handler: no-op returning true. The source comment says that when applied on the server it should trigger a snapshot save.
- Sync: always synced. It is the tail of the copy flow in `copy-worksheet.command.ts` (~L244-308). `lazy-execute-schedule.service.ts` L176-177 executes with `onlyLocal` after the data was already synced with `syncOnly`.
- Emitters: `copy-worksheet.command.ts`.
- Adapter (round 17, 04 REQ-AD187, ASM-AD138): the editor executes each `set-range-values{__splitChunk__}` chunk when its `syncOnly` announcement is heard (inside the copy command, so the whole copy is the copier's edit of that command), and turns down the idle `onlyLocal` replay of the same chunk (recognised by the identity of its `cellValue` object, for every editor of the runtime) by throwing from the before-listener, which Univer turns into `false` (`CustomCommandExecutionError`).
- Class: `sheet-lifecycle`: marks the end of a sheet-creating sequence; a collab layer can treat it as identity.

#### sheet.mutation.set-worksheet-name (sheet-props)

- Defined: `set-worksheet-name.mutation.ts:48` (undo L29).
- Params: `unitId[I]`, `subUnitId[I]`, `name[P]`, `oldName?[P]`.
- Handler: sets `config.name`. NO uniqueness check in the mutation or in `SetWorksheetNameCommand`. Uniqueness is enforced only in the UI (`SheetBarTabs.tsx` L191-199/516 `nameRepeatCheck` via `Workbook.checkSheetName`, case-insensitive, L424), in `InsertSheetCommand` (`uniqueSheetName`/`generateNewSheetName`, L433/L447), and in `copy-worksheet.command.ts` L338.
- Undo: old name.
- Sync: always synced.
- Emitters: `set-worksheet-name.command.ts`, sheets-ui `SheetBarTabs`/`SheetBarMenu`/`MobileSheetBar`, `sheet-permission-check.controller`.
- Class: `sheet-props`.
- Adapter (round 6): the formula plugin registers no dirty conversion for it (s-formula 2553-2578, ASM-AD39), so the engine never learns that a reference to the old or the new name changed; a full calculation follows every rename, local, remote or the adapters' own repair (04 REQ-AD93).

#### sheet.mutation.set-worksheet-hidden (sheet-props)

- Defined: `set-worksheet-hide.mutation.ts:45` (undo `SetWorksheetHideMutationFactory` L27).
- Params: `unitId[I]`, `subUnitId[I]`, `hidden[P]` (`WorksheetHiddenState | BooleanNumber`).
- Handler: validates the state then `worksheet.setHiddenState`. Absolute.
- Undo: old state.
- Sync: always synced.
- Emitters: `set-worksheet-hide.command.ts`, `set-worksheet-show.command.ts`, sheets-ui tab bar; sheets-ui `active-worksheet.controller` references it (role **UNVERIFIED**, not read).
- Class: `sheet-props`.

#### sheet.mutation.set-tab-color, set-gridlines-color, toggle-gridlines, set-worksheet-default-style (sheet-props)

- Defined: `set-tab-color.mutation.ts:43` (undo L26), `set-gridlines-color.mutation.ts:43` (undo L27), `toggle-gridlines.mutation.ts:28`, `set-worksheet-default-style.mutation.ts:28` (undo L41).
- Params: `unitId[I]`, `subUnitId[I]`, plus `color[P]: string` (set-tab-color) / `color[P]: string | undefined` (set-gridlines-color) / `showGridlines[P]: BooleanNumber` (toggle-gridlines) / `defaultStyle[P]: string | Nullable<IStyleData>` (set-worksheet-default-style; the STRING form is a replica-local style id).
- Handler: absolute set of one sheet config field.
- Sync: always synced.
- Class: `sheet-props`.

#### sheet.mutation.set-workbook-name, set-workbook-calculation-settings (workbook-props)

- Defined: `set-workbook-name.mutation.ts:26`, `set-workbook-calculation-settings.mutation.ts:26`.
- Params: `set-workbook-name {unitId[I], name[P]}`; `set-workbook-calculation-settings {unitId[I], settings[P]}` (`IWorkbookCalculationSettings`).
- Handler: absolute set (`workbook.setCalculationSettings(settings)`; returns false if the workbook is missing). `set-workbook-calculation-settings` is registered with `active-dirty.controller` (triggers recalculation on every replica).
- Sync: always synced.
- Emitters: `set-workbook-name.command.ts`, `set-workbook-calculation-settings.command.ts`.
- Class: `workbook-props`.
- Adapter (round 6): a `set-workbook-name` whose name the model does not take (`validateOp` of `book.set`: longer than 1024 characters) is refused before it executes (04 REQ-AD86).
- Adapter (round 11, 04 REQ-AD134, ASM-AD86, R11A-A3): `set-workbook-name` has no dirty conversion, and a formula that names the workbook (`[Name]Tab1!A1`, or in `INDIRECT`'s text) is resolved by name at each calculation; after it executes, a run of the stable result's procedure is due (`Stable.need`), local or remote. The command form also rewrites `[old name]` in the formulas of every workbook of the Univer (`handleRefSetWorkbookName`, ASM-AD79); with one workbook per Univer (REQ-AD131) those are this workbook's own formulas, part of its user's edit.

#### Protection family: add/delete/set-range-protection, add/set/delete-worksheet-protection, set-worksheet-permission-points (plugin:permission)

- Defined: `add-range-protection.mutation.ts:39` (undo `FactoryAddRangeProtectionMutation` L33), `delete-range-protection.mutation.ts:43` (undo L30), `set-range-protection.mutation.ts:31` (undo L40), `add-worksheet-protection.mutation.ts:29`, `set-worksheet-protection.mutation.ts:29`, `delete-worksheet-protection.mutation.ts:27`, `set-worksheet-permission-points.mutation.ts:29`.
- Params: add-range-protection `{unitId[I], subUnitId[I], rules: IRangeProtectionRule[] (ranges[C] inside each rule, id[I]), name?, description?}`; delete-range-protection `{unitId, subUnitId, ruleIds[I][]}`; set-range-protection `{unitId, subUnitId, ruleId[I], rule[P+C]}`; add/set-worksheet-protection `{unitId, subUnitId, rule[P]}`; delete-worksheet-protection `{unitId, subUnitId}`; set-worksheet-permission-points `{unitId, subUnitId, rule[P]}`.
- Handler: edits `RangeProtectionRuleModel` / `WorksheetProtectionRuleModel` / `WorksheetProtectionPointModel`. add-range-protection adds each rule (no idempotence guard recorded; **UNVERIFIED** whether a duplicate rule id throws). `add-worksheet-protection` calls `addRule(unitId, rule)` and ignores `params.subUnitId`; `set-worksheet-permission-points` calls `addRule(rule)` and ignores `params.unitId`/`subUnitId`; both take the target from `rule` content.
- Undo: add <-> delete via the factories; set returns the old rule (null if missing).
- Sync: always synced. The rule models are also persisted through resource plugins (separate replicated resources: **UNVERIFIED** exactly how the collab layer should reconcile resource JSON with these mutations).
- Reactions: `packages/sheets/src/services/permission/range-permission/range-protection.ref-range.ts` (L600-607 `onCommandExecuted` rebuilds the local cache for row/col and move mutations, mutation-level; L610-640 `interceptCommand`: RemoveSheet adds `preRedos` `DeleteRangeProtectionMutation` and `undos` `AddRangeProtectionMutation`); ranges of rules shift via `registerRefRange`-style command-level handlers in the same file (details **UNVERIFIED**, not read beyond the lines above).
- Class: `plugin:permission`.
- Adapter (round 6, 04 REQ-AD84, ASM-AD34): not replicated (no rule). At `load`, the rules a raw workbook brought (or a rejected `exclusive` left) are removed with `delete-range-protection` per sheet and `delete-worksheet-protection` per rule: the hooks' `onUnLoad` drops only the range cache (sheets 20262-20264) and, for worksheet rules, every base permission point of the workbook (15519-15540).

#### Range theme family (plugin:range-theme)

- Defined: `add-range-theme.mutation.ts:30`, `set-range-theme.mutation.ts:30`, `remove-range-theme.mutation.ts:28`, `register-range-theme.mutation.ts:31` (`register-worksheet-range-theme-style`), `unregister-range-theme-style.mutation.ts:28`, `add-worksheet-range-theme.mutation.ts:24` (`set-worksheet-range-theme-style`, undo `SetWorksheetRangeThemeStyleMutationFactory` L38), `delete-worksheet-range-theme.mutation.ts:24` (`remove-worksheet-range-theme-style`, undo L38).
- Params: `add-range-theme {styleJSON}`, `set-range-theme {styleName, style}` (partial setters), `remove-range-theme {styleName}`, `register {unitId, themeName, rangeThemeStyleJson}`, `unregister {unitId, themeName}`, `set-worksheet-range-theme-style {unitId, subUnitId, range[C], themeName}`, `remove-worksheet-range-theme-style {unitId, subUnitId, range[C], themeName}`. `register`/`unregister` call `getSheetCommandTarget(params)` with params that lack `subUnitId`, so they resolve to the ACTIVE sheet (receiver's active sheet, not the sender's; the workbook is resolved from `unitId`).
- Handler: edits the `SheetRangeThemeModel` registries and the per-range theme assignment.
- Sync: always synced. `SetRangeThemeMutation` and `EmptyMutation` have no `.id` reference in OSS (no emitter).
- Class: `plugin:range-theme`.
- Adapter (round 6, 04 REQ-AD84): not replicated; the theme resource of a raw workbook is dropped at `load` through its hook's `onUnLoad`.

#### sheet.mutation.empty, sheet.mutation.mark-dirty-filter-change (local-only)

- Defined: `empty.mutation.ts:21`, `mark-dirty-filter-change.mutation.ts:28`.
- Params: `empty {}`, `mark-dirty-filter-change {unitId[I], subUnitId[I], filterRange[C]}`.
- Handler: both are no-ops that return true. `mark-dirty-filter-change` exists so that listeners (render, formula active-dirty) can observe a filter change.
- Sync: `empty` has no emitter. `mark-dirty-filter-change` is executed by sheets-filter commands without `onlyLocal`, so it appears in changesets (**UNVERIFIED** whether the collab layer filters it).
- Class: `local-only` (no persistent state).

## 4. Plugin packages (tables plus short notes)

For every package in this section only the dev checkout was inspected, except where stated. The 1.6.3 behaviour is **UNVERIFIED** for packages that are not installed in `node_modules` (everything except `core`, `engine-formula`, `sheets`, `sheets-formula`).

### 4.1 engine-formula (30 mutations; 29 in 1.6.3) and sheets-formula (0 mutations)

Files in `packages/engine-formula/src/commands/mutations/`. Only three are replicated state; the other 27 are event/bridge messages whose handlers are `() => true` (or just push data into a local service) and which exist so that listeners (the main thread to the calculation worker, the UI) can observe them.

| id | defined | class | synced? | notes |
|---|---|---|---|---|
| sheet.mutation.data-validation-formula-mark-dirty (the `OtherFormulaMarkDirty` const) | formula.mutation.ts:24 | local-only | executed `onlyLocal` (`host-external-reference-source-dirty.controller.ts` L40, `register-other-formula.service.ts` L144-149) | dirty marker for other-formula registrations |
| formula.mutation.set-defined-name | set-defined-name.mutation.ts:61 | plugin:formula | always (commands `set-defined-name.command.ts` L47-55, `insert-defined-name.command.ts` L44-50, `remove-defined-name.command.ts` L49-55, plus controllers `unit-qualifier-rename.controller.ts` L98-103 and `update-defined-name.controller.ts` L116/201) | params `{unitId[I], id[I], name[P], formulaOrRefString[P], comment?, localSheetId?[I], hidden?, formulaOrRefStringWithPrefix?}`; handler `definedNamesService.registerDefinedName` (an overwrite by id). The source comment says the mutation "is solely responsible for communication between the worker and the main thread" and "requires setting local to true", but the OSS emitters above do NOT set `onlyLocal`, so it is replicated. Undo `SetDefinedNameMutationFactory` returns the old definition (null if absent). |
| formula.mutation.remove-defined-name | set-defined-name.mutation.ts:85 | plugin:formula | always | params the same interface; handler `removeDefinedName(unitId, id)` |
| formula.mutation.set-host-external-reference | set-host-external-reference.mutation.ts:28 (dev only) | plugin:formula | always (no `onlyLocal` in `host-external-reference.command.ts` `upsertReferences`) | params `{unitId[I], resource[P]}`; handler `HostExternalReferenceModel.set(unitId, resource)` OVERWRITES the whole per-unit resource, so two concurrent upserts lose one. `referenceId` is generated with `generateRandomId` at the originator. Undo is the previous whole resource. |
| formula.mutation.register-function | register-function.mutation.ts:36 | local-only | no emitter found in OSS | handler `() => true`; params `{functions: [[name, string]]}` |
| formula.mutation.set-formula-data | set-formula-data.mutation.ts:30 | local-only | `onlyLocal` (`update-formula.controller.ts` L318) | handler `() => true`; main thread to worker data push |
| formula.mutation.set-array-formula-data | set-array-formula-data.mutation.ts:31 | local-only | `onlyLocal` (update-formula.controller L181/233/272, formula-result.service L76) | local array-formula spill data; the sheets-ui render controller reads `arrayFormulaEmbedded` |
| formula.mutation.set-image-formula-data | set-image-formula-data.mutation.ts:29 | local-only | `onlyLocal` where inspected (`formula-result.service.ts` L94); other emitters **UNVERIFIED** | |
| formula.mutation.set-other-formula | set-other-formula.mutation.ts:39 | local-only | `onlyLocal` (`register-other-formula.service.ts` L141) | params `{unitId, subUnitId, formulaMap}`; handler `() => true` |
| formula.mutation.remove-other-formula | set-other-formula.mutation.ts:45 | local-only | `onlyLocal` (same service L148/273/308) | |
| formula.mutation.set-feature-calculation | set-feature-calculation.mutation.ts:30 | local-only | **UNVERIFIED** emitters (listener at `set-feature-calculation.controller.ts` L47) | handler `() => true` |
| formula.mutation.remove-feature-calculation | set-feature-calculation.mutation.ts:42 | local-only | **UNVERIFIED** | |
| formula.mutation.set-super-table | set-super-table.mutation.ts:42 | local-only | `onlyLocal` (sheets-table `sheet-table-formula.controller.ts` L83-127) | handler registers into `ISuperTableService`; the source comment says it must run local |
| formula.mutation.remove-super-table | set-super-table.mutation.ts:53 | local-only | `onlyLocal` | |
| formula.mutation.set-super-table-option | set-super-table.mutation.ts:64 | local-only | `onlyLocal` | |
| formula.mutation.set-formula-calculation-start | set-formula-calculation.mutation.ts:89 | local-only | `onlyLocal` (`formula-calculation-trigger.service.ts` `LOCAL_ONLY`, L181; `trigger-calculation.controller.ts`) | params `IFormulaDirtyData + options + region?` |
| formula.mutation.set-trigger-formula-calculation-start | :95 | local-only | `onlyLocal` (update-formula.controller L175/325) | |
| formula.mutation.set-formula-string-batch-calculation | :101 | local-only | `onlyLocal` (facade `f-formula.ts` L363) | |
| formula.mutation.set-formula-string-batch-calculation-result | :107 | local-only | engine-originated, `onlyLocal` (calculate.controller L178-282) | |
| formula.mutation.set-formula-calculation-stop | :115 | local-only (but can leak) | LEAK: `packages/sheets-formula-ui/src/views/formula-progress/FormulaProgress.tsx:29` and facade `engine-formula/src/facade/f-formula.ts:159` execute it WITHOUT `onlyLocal`; the internal path `formula-calculation-trigger.service.ts` L165 uses `LOCAL_ONLY` | a stop request from one client can reach a changeset; harmless to state but a surprise on the wire |
| formula.mutation.set-formula-calculation-notification | :128 | local-only | `onlyLocal` (calculate.controller L261/277) | |
| formula.mutation.set-formula-calculation-result | :140 | local-only | `onlyLocal` (engine output; consumed by `sheets/.../calculate-result-apply.controller.ts` L41-111 which writes a local-only `set-range-values`) | |
| formula.mutation.set-formula-dependency-calculation | :146 | local-only | facade, `onlyLocal` where inspected (L416) | |
| formula.mutation.set-formula-dependency-calculation-result | :152 | local-only | engine output | |
| formula.mutation.set-cell-formula-dependency-calculation | :158 | local-only | facade (L482) | |
| formula.mutation.set-cell-formula-dependency-calculation-result | :164 | local-only | engine output | |
| formula.mutation.set-query-formula-dependency | :170 | local-only | facade `onlyLocal` (L548/618) | |
| formula.mutation.set-query-formula-dependency-result | :176 | local-only | engine output | |
| formula.mutation.set-query-formula-dependency-all | :182 | local-only | facade (L818) | |
| formula.mutation.set-query-formula-dependency-all-result | :188 | local-only | engine output | |

Notes:

- `sheets-formula` defines no mutations. Its controllers contribute through `interceptCommand`: `update-formula.controller.ts` (rewrites formulas on structural commands, see finding a/h), `unit-qualifier-rename.controller.ts` (rename workbook: rewrites formulas and defined names), `update-defined-name.controller.ts` (L53 interceptCommand: for any command that `getReferenceMoveParams` recognises, emits synced `SetDefinedNameMutation` redos/undos rewriting `formulaOrRefString` of every defined name; `SetDefinedNameCommand`/`RemoveDefinedNameCommand` are excluded there and handled in `update-formula.controller`), and `formula-reorder.controller.ts` (L44-130: for `ReorderRangeCommand` emits a synced `set-range-values` with every moved formula cell shifted by `moveFormulaRefOffset(formula, 0, row - targetRow)`, `si` cleared, and an undo `set-range-values` with the old cells).
- Adapter (round 6, 04 §2.9): `remove-defined-name` is executed at `load` for every defined name of the workbook (REQ-AD84: the names hook's `onUnLoad` leaves the engine computing with what it made of the name). `set-trigger-formula-calculation-start` with `{forceCalculation: true}` (`onlyLocal`) is the full calculation the adapters run at the end of `load` and after sheet renames, insertions, removals and remote structure operations (REQ-AD85, REQ-AD93, ASM-AD35); with `dirtyRanges` it tells the engine of cells the formula plugin rewrote without telling it (REQ-AD91, ASM-AD37). `set-array-formula-data` carries the whole array state of every workbook (ASM-AD38): until round 8 capture cleaned this workbook's part in place before it executed (arrays whose primary holds no formula, spilled values outside the arrays left; REQ-AD92, retired in round 9); capture now only keeps the last state it saw, which the procedure of 04 §2.9 reads (`holdsArrays`) and sets this workbook's part of to nothing at the start of a run. `set-formula-calculation-start` and `set-formula-calculation-notification` are watched: a run that carried sheet names (`dirtyNameMap`) is followed by a full calculation. Until round 8, at the end of each run the formulas the notification lists as circular references (`circularReferences`) were written again with their formula (REQ-AD91 item 2, REQ-AD109); round 9 retired that: the list only marks the workbook as order-dependent, and the procedure of 04 §2.9 (REQ-AD116 to REQ-AD122) brings such a workbook to its stable result at rest with forced full calculations (`set-trigger-formula-calculation-start` with `forceCalculation: true`) after taking the formula results off the cell objects (no mutation, ASM-AD63) and setting this workbook's part of `set-array-formula-data` to nothing. The start (`forceCalculation`) and the notification's `functionsExecutedState` tell the passes of a run from other calculations (ASM-AD64). Round 10 (04 REQ-AD127 to REQ-AD130, ASM-AD72 to ASM-AD78): the trigger service starts one calculation at a time and the first start after a run's trigger is its pass, forced or not (ASM-AD72); a notification with `functionsExecutedState` 1 ends the run (the engine stopped the forced pass for another trigger and merges it, still forced, into the next calculation, ASM-AD73). `set-array-formula-data` is now also executed (`onlyLocal`, through `setArraysOf`, with every other unit's part as it was) to set this workbook's part back after a calculation that was no pass (REQ-AD127), when a run is interrupted before its first pass ended (REQ-AD128), and before each pass from the second on with the spilled values on cells without a formula inside a `ref` range taken out (REQ-AD130); it starts no calculation (no dirty conversion, ASM-AD78) and the formula plugin's interceptor shows what it carries (ASM-AD77). None of this is captured or sent.
- Adapter (round 12, 04 REQ-AD144, REQ-AD145, REQ-AD148, ASM-AD96, ASM-AD97, ASM-AD99): no mutation is added. Around `set-formula-calculation-start` the editor takes the formula keys (`f`, `si`) and the result (`v`, `t`) off the cells whose formula the engine never ends, directly on the cell objects, in its `beforeCommandExecuted` listener, and puts `f`, `si` back in its `onMutationExecutedForCollab` listener (after the engine's `onCommandExecuted` listener has read the formulas, `getFormulaData`); in between (at least two microtask steps) the adapters' own reads and writes and any other mutation put them back first and take them off again after. `set-formula-calculation-start` and `set-formula-calculation-notification` (progress with `stageInfo`, the end with `functionsExecutedState`) are the signs by which the editor tells a live engine from one that never ends a calculation.
- Because all calculation results are `onlyLocal`, every replica recomputes cached values. `v`/`t` stored in a snapshot for a formula cell are therefore a cache, but they ARE replicated when they ride along in user-originated `set-range-values` (for example paste of a formula with its cached value).
- Active dirty rules (`packages/sheets-formula/src/controllers/active-dirty.controller.ts`): L82-97 `set-range-values` (not `onlyLocal`, trigger not Set{Style,Border}/ClearSelectionFormat); L120-200 MoveRange/MoveRows/MoveCols/ReorderRange/Remove*/Insert*; L114-120 InsertSheet/RemoveSheet; L318-327 Set/RemoveDefinedName; also SetWorkbookCalculationSettings, row/col count and hidden/order mutations. These run on receivers, so a replayed remote mutation triggers local recomputation.
- Adapter (round 20, 04 REQ-AD207 to REQ-AD212, ASM-AD149 to ASM-AD151): no mutation is added. The editor waits for the report of `set-formula-calculation-result` too (a host's `onCommandExecuted` listener ordered before `calculate-result-apply.controller.ts`'s cuts it off: the results never reach the cells; one full calculation, then `engine-stuck`); it sets its `computing` in its `beforeCommandExecuted` listener on `set-formula-calculation-start` (not only in the report); when the end's report (`set-formula-calculation-notification` with `functionsExecutedState`) never came, it calls the trigger service's own `_handleCalculationNotification` with the end's parameters (the trigger service otherwise counts the calculation as going on for good); a local or remote `set-range-values` that writes only cells no formula reads, none a formula and none in an array range, makes no run of the stable result due (a formula with `INDIRECT`, `OFFSET`, `SUMIF`, `AVERAGEIF`, `LOOKUP`, `GETPIVOTDATA`, `CELL`, a volatile function or `TODAY` reads every cell).
- Adapter (round 25, 04 REQ-AD229, ASM-AD169; R25A-A1, R25A-A2): no mutation is added, and one is taken away: round 24 followed a calculation in which `droppedResults` cleared text members with an `onlyLocal` `set-trigger-formula-calculation-start` naming them (04 REQ-AD226), which is gone, as is the clearing `set-range-values`. Now a `set-formula-calculation-result` that has the sheets plugin drop a result on a text member that shows a value (by its `sourceFormulaData`) makes a run of the stable result due, outside the run's passes and not while the procedure is stopped. The engine dispatches this mutation only when the calculation executed at least one formula tree (`markedAsSuccessfullyExecuted`, e-formula 16195-16203, `_completeExecution` 16040-16048); its data then also holds what the pre-calculation of every `OFFSET`/`INDIRECT` range of the workbook computed (15446-15509), with the records of its scalars, for trees the main loop did not compute.
- Adapter (round 11, 04 ASM-AD89, LIM-AD41; follow-up 04 REQ-AD138): no mutation carries it, but the engine keeps the range object of each single-cell reference in a module-level cache by the reference's text (`referenceToRangeCache`, e-formula 2240-2250, 9547-9555), cleared at the start and the end of every calculation (10511-10536, 16014, 16036); `SUMIF` and `AVERAGEIF` resize that object in place when the sum range is smaller than the criteria range (37717-37722, 38700-38705). The cache belongs to the copy of the engine module, so to every Univer of a JavaScript runtime: two Univers whose calculations interleave can come to rest on different values. The editor refuses to attach while another collaborative editor is attached in the runtime (`shared-runtime`); that no Univer without an editor computes beside it, and that the page loads one copy of the adapter module, are the host's (04 §4).

### 4.2 sheets-conditional-formatting (5)

Files in `packages/sheets-conditional-formatting/src/commands/mutations/`. Class `plugin:conditional-formatting`. Always synced. 1.6.3 **UNVERIFIED**.

| id | defined | scope | coordinate fields | notes |
|---|---|---|---|---|
| sheet.mutation.add-conditional-rule | add-conditional-rule.mutation.ts:34 | sheet | `rule.ranges[C]` | params `{unitId, subUnitId, rule}`. `addRule` PREPENDS (`unshift`); if the `cfId` already exists the model still emits 'add'. Undo = delete by `cfId` (no state needed). `cfId = generateRandomId(8)` (`utils/create-cf-id.ts`) at the originator. |
| sheet.mutation.delete-conditional-rule | delete-conditional-rule.mutation.ts:67 | sheet | none | params `{unitId, subUnitId, cfId}`. Undo (`DeleteConditionalRuleMutationUndoFactory` L21-60) = add + optional move to restore priority; needs the current rule list. |
| sheet.mutation.set-conditional-rule | set-conditional-rule.mutation.ts:31 | sheet | `rule.ranges[C]` | params `{unitId, subUnitId, cfId?, rule}`; `setRule` does `Object.assign(oldRule, rule)` (top-level key merge, keys cannot be removed). Undo = a deep clone of the current rule (null/none if missing). |
| sheet.mutation.move-conditional-rule | move-conditional-rule.mutation.ts:32 | sheet | none | params `{unitId, subUnitId, start: IAnchor, end: IAnchor}`; id-anchored (`findIndexByAnchor`/`moveByAnchor`), not index-based. Undo `anchorUndoFactory`. |
| sheet.mutation.conditional-formatting-formula-mark-dirty | formula-mark-dirty.mutation.ts:23 | sheet | none | no-op marker for the CF formula cache. |

- Command-level range maintenance: `packages/sheets-conditional-formatting/src/services/conditional-formatting.service.ts` `interceptCommand` L141-215 (RemoveSheet to delete rules, CopySheet to add rules with new `cfId`s) and `onCommandExecuted` L221-330 (SetRangeValues, Insert/Remove Col/Row, MoveRows/Cols, MoveRange, Reorder: dirty marking ONLY, no range edits).
- The range adjustment on structural commands exists only in the UI package: `packages/sheets-conditional-formatting-ui/src/controllers/cf-formula-ref-range.controller.ts` L51-115 (`FormulaRefRangeService.registerRangeFormula`, emits Set/Add/Delete/Move rule mutations at command level). A headless client without the `-ui` package does NOT emit them. `cf.clear.controller.ts` L50/L80 (interceptCommand for clear commands) was not read: **UNVERIFIED**.

### 4.3 data-validation (3) and sheets-data-validation (0)

File `packages/data-validation/src/commands/mutations/data-validation.mutation.ts`. Class `plugin:data-validation`. Always synced. 1.6.3 **UNVERIFIED**.

| id | defined | coordinate fields | notes |
|---|---|---|---|
| data-validation.mutation.addRule | :33 | `rule.ranges[C]` | params `{unitId, subUnitId, rule: Rule | Rule[], index?: number, source?: 'command' | 'patched'}`; `model.addRule`; if `index` is given the rule is SPLICED at that array index (index-based), else pushed. Idempotent by rule uid. |
| data-validation.mutation.removeRule | :55 | none | params `{unitId, subUnitId, ruleId: string | string[], source?}`; idempotent. |
| data-validation.mutation.updateRule | :85 | `payload` RANGE | params `{unitId, subUnitId, ruleId, payload: {type: RANGE | SETTING | OPTIONS | ALL, payload}, source?}`; replaces a copy of the relevant part. |

- `sheets-data-validation` defines no mutations. Its controllers: `dv-sheet.controller.ts` L38-134 (`interceptCommand`: RemoveSheet to remove rules, CopySheet to add rules with new `uid: generateRandomId(6)` at the originator), `dv.controller.ts` L66-140 (`interceptCommand` on `ClearSelectionAllCommand`, emits `source: 'patched'` diffs), `dv-ref-range.controller.ts` (`registerRefRange` per rule range, command-level: emits UpdateDataValidationMutation RANGE payload or a remove; plus `FormulaRefRangeService` for formula1/formula2), `dv-cache.service.ts` L52 (cache invalidation on `set-range-values` when `!options.onlyLocal`).

### 4.4 sheets-filter (4) and sheets-sort (0)

File `packages/sheets-filter/src/commands/mutations/sheets-filter.mutation.ts`; ids in `common/const.ts` L17-20. Class `plugin:filter`. 1.6.3 **UNVERIFIED**.

| id | defined | coordinate fields | synced? | notes |
|---|---|---|---|---|
| sheet.mutation.set-filter-range | sheets-filter.mutation.ts:57 | `range[C]` | always | `ensureFilterModel` + `setRange`; derived results written back into params (see below) |
| sheet.mutation.set-filter-criteria | :88 | `col[C]` | synced unless personal filter mode | `{unitId, subUnitId, col, criteria: Nullable<IFilterColumn>, reCalc = true}`; returns false if there is no filter model |
| sheet.mutation.remove-filter | :107 | none | always | idempotent (returns true even if already removed) |
| sheet.mutation.re-calc-filter | :128 | none | synced unless personal filter mode, local for remote flush | recomputes the filtered-out rows |

- ALL FOUR HANDLERS MUTATE `params` IN PLACE, writing derived data (`filteredOutRows`, `sheetFilterActive`, `removedFilterRange`) after execution, so the object that reaches the collab listener carries filter-derived row sets computed from the originator's cells.
- `sheets-filter-sync.controller.ts`: `sheetsFilterOnlyLocalMutationIds = [SetSheetsFilterCriteria, ReCalcSheetsFilter]`. In personal-filter mode (config `enableSyncSwitch`, `setEnabled(false)`), `beforeCommandExecuted` forces `options.onlyLocal = true` (L117-136), `onCommandExecuted` on `fromCollab` Insert/Remove/Move Col mutations re-applies filter-range changes locally (L139-170), and `_initRemoteStructuralListener` (L173-230) applies `handleRemote*` mutations via `sequenceExecute(..., {...options, onlyLocal: true})` when `isRemoteFilterMutationsSuppressed`. `sheet-filter.service.ts` L196-200 `flushRemoteFilterRecalc` runs ReCalc with `onlyLocal`.
- `sheets-filter.controller.ts`: `interceptCommand` L157, `registerRefRange` L193-241 (command-level filter range/criteria update on structural commands), and a `set-range-values` mutation listener at L1135 that extends the filter range when `!options.onlyLocal && trigger !== UndoCommandId`.
- `SetSheetFilterRangeCommand` and `RemoveSheetFilterCommand` emit the synced mutations together with `MarkDirtyFilterChangeMutation`.
- `sheets-sort` defines no mutations: `SortRangeCommand` calls `ReorderRangeCommand`.

### 4.5 sheets-table (5)

Files in `packages/sheets-table/src/commands/mutations/`. Class `plugin:table`. Always synced (only the formula super-table bookkeeping is `onlyLocal`). 1.6.3 **UNVERIFIED**.

| id | defined | coordinate fields | notes |
|---|---|---|---|
| sheet.mutation.add-table | add-sheet-table.mutation.ts:35 | `range[C]` | params `{unitId, subUnitId, name, range, options?, tableId?, header?, meta?}`; `tableId = initId ?? generateRandomId()` at the originator. |
| sheet.mutation.delete-table | delete-sheet-table.mutation.ts:28 | none | `{unitId, subUnitId, tableId}` |
| sheet.mutation.set-sheet-table | set-sheet-table.mutation.ts:30 | `config.updateRange`, `config.rowColOperation[C]` | `{unitId, subUnitId, tableId, config: ITableSetConfig {calculatedColumn, filterButtons, name, updateRange, rowColOperation, theme, sortInfo, options}}`; partial per-key config. |
| sheet.mutation.move-table | move-sheet-table.mutation.ts:31 | `range[C]` | `{unitId, tableId, subUnitId, range, calculatedColumns?}`; reads formulas from the current cells when `calculatedColumns` is absent (state dependent). |
| sheet.mutation.set-table-filter | set-table-filter.mutation.ts:33 | `column[C]` | `{unitId, tableId, column, tableFilter | undefined, filterOutRows?, subUnitId?, tableFilteredOutRows?}`; derived `filterOutRows`/`subUnitId`/`tableFilteredOutRows` are written back into params in place. |

- REPLICA-LOCAL IDS: `operationTableRowCol`/`updateTableRange` (`packages/sheets-table/src/models/table-manager.ts` L290-361) create `new TableColumn(generateRandomId(), ...)` inside the mutation handler for inserted columns, so column ids differ per replica. `calculatedColumn.columnId` and `filterButtons.columns` keys then resolve against replica-local ids (`columnsJson` can supply ids on undo).
- `sheet-table-ref-range.controller.ts`: `interceptCommand` L79 (InsertRow/Col, RemoveRow/Col commands: Set/Delete/AddSheetTableMutation for tables that intersect) PLUS a mutation-level `onCommandExecuted` L572-640 that shifts NON-intersecting table ranges on Insert/Remove Row/Col MUTATIONS with no `fromCollab`/`onlyLocal` check (an implicit shift on both sides).
- `sheets-table.controller.ts` L223 (RemoveSheet/CopySheet interceptors). `sheet-table-move.controller.ts` L50-60 (MoveRange before/after interceptors emitting `MoveSheetTableMutation`). `sheet-table-selection.controller.ts:35` in `sheets-table-ui` is an interceptor that was not read: **UNVERIFIED**.

### 4.6 sheets-hyper-link (5 ids in 3 files)

Files in `packages/sheets-hyper-link/src/commands/mutations/`. Class `plugin:hyperlink`. 1.6.3 **UNVERIFIED** (package not installed).

| id | defined | coordinate fields | synced? | notes |
|---|---|---|---|---|
| sheets.mutation.add-hyper-link | add-hyper-link.mutation.ts:30 | `link.row/column[C]` | always | `{unitId, subUnitId, link: ISheetHyperLink}` (link id generated at the originator) |
| sheets.mutation.remove-hyper-link | remove-hyper-link.mutation.ts:29 | none | always | `{unitId, subUnitId, id}` |
| sheets.mutation.update-hyper-link | update-hyper-link.mutation.ts:32 | none | always | `{unitId, subUnitId, id, payload: ICellLinkContent}`; partial `Object.assign`; no-op returning true if the link is missing |
| sheets.mutation.update-hyper-link-ref | update-hyper-link.mutation.ts:55 | `row`, `column`[C] | always at the originator (command-level `registerRefRange`) | `{unitId, subUnitId, id, row, column, silent?}` |
| sheets.mutation.update-rich-hyper-link | update-hyper-link.mutation.ts:103 (DEV ONLY, #8445) | `row`, `col`[C] | always | `{unitId, subUnitId, row, col, id, url, afterDimensionChange?: true, expectedUrl?}`. It writes `cell.p.body.customRanges[].properties.url` DIRECTLY in the cell matrix, so it is effectively a cell-content write. No-op returning true if the link is missing or `expectedUrl` does not match (an "OT follow-up" guard). |

- `ref-range.controller.ts`: `registerRefRange` (command-level) emits Remove/UpdateRef mutations from the originator, AND `watchRange` (L121-145) on every replica executes local updates via `sequenceExecuteAsync(redos, ..., {onlyLocal: true})`: the only `onlyLocal` in the package. `rich-text-ref-range.controller.ts`: `registerRefRange` per rich-text link (`_getLinkUpdateMutations`, `UpdateRichHyperLinkMutation` with `afterDimensionChange` for dimension commands) plus mutation-level watcher refresh on Insert/Remove/Move row/col, MoveRange and ReorderRange (no `fromCollab` check). `set-range.controller.ts` L66/113 (SetRangeValues/ClearSelection interceptors remove links at changed cells). `remove-sheet.controller.ts` removes all links on RemoveSheet.

### 4.7 sheets-note (4)

File `packages/sheets-note/src/commands/mutations/note.mutation.ts`. Class `plugin:note`. Uses `sheetId` (not `subUnitId`) as the sheet key. 1.6.3 **UNVERIFIED**.

| id | defined | coordinate fields | notes |
|---|---|---|---|
| sheet.mutation.update-note | :32 | `row`, `col`, `note.row/col`[C] | `{unitId, sheetId, row, col, note: ISheetNote {id,row,col,width,height,note,show?}, silent?}`. The model (`models/sheets-note.model.ts` L146) sets `id: oldNote?.id || note.id || generateRandomId(6)`: if the receiver already has a note at (row,col) with a different id, the receiver keeps its OWN id; if neither carries an id, each replica generates a different one. |
| sheet.mutation.remove-note | :52 | `row`, `col`[C] or `noteId`[I] | `{unitId, sheetId, noteId?, row?, col?, silent?}` |
| sheet.mutation.toggle-note-popup | :72 | `row`, `col` or `noteId` | toggles the REPLICATED `show` flag, a UI-ish state that is synced |
| sheet.mutation.update-note-position | :96 | `newPosition{row,col}`[C] | `{unitId, sheetId, noteId?|row/col, newPosition, silent?}` |

- All four are synced from commands. `sheets-note-ref-range.controller.ts`: `registerRefRange` (originator emits synced Remove/UpdateNotePosition) AND `watchRange` with `sequenceExecuteAsync(..., {onlyLocal: true})` (L136) on every replica (so position updates are applied locally on receivers and are NOT in the changeset at the receiver). `sheets-note-resource.controller.ts` L175 (RemoveSheet/AddWorksheetMerge/CopySheet interceptors; copy generates `id: generateRandomId(6)` per note, L243).

### 4.8 thread-comment (5) and sheets-thread-comment (0)

File `packages/thread-comment/src/commands/mutations/comment.mutation.ts`. Class `plugin:comment`. 1.6.3 **UNVERIFIED**.

| id | defined | coordinate fields | notes |
|---|---|---|---|
| thread-comment.mutation.add-comment | :30 | `comment.ref`[C] (a range string) | `{unitId, subUnitId, comment: IThreadComment, sync?}`; the handler reads `options.fromChangeset`: `shouldSync = sync || (options?.fromChangeset && !comment.parentId)`, triggering `syncThreadComments`. Handler depends on an execution option. |
| thread-comment.mutation.update-comment | :59 | none | `{payload: {commentId, text, attachments?, updated?, updateT?}, silent?}` |
| thread-comment.mutation.update-comment-ref | :84 | `payload.ref`[C] | `{payload: {commentId, ref}, silent?}` |
| thread-comment.mutation.resolve-comment | :104 | none | `{commentId, resolved}` |
| thread-comment.mutation.delete-comment | :123 | none | `{commentId}` |

- Commands (`comment.command.ts` L60-240) await a data-source service roundtrip (server-assigned id/fields). Root add is always synced; replies/update/resolve/delete use `{onlyLocal: !dataSourceService.syncUpdateMutationToColla}` (the property name is spelled `Colla` in source; the service default was recorded as true, so these are synced by default; `comment.command.ts` L75/100/122/153/175).
- `sheets-thread-comment` defines no mutations: `sheets-thread-comment-ref-range.controller.ts` mirrors notes (`registerRefRange` + `watchRange` `onlyLocal`, L143); `sheets-thread-comment-resource.controller.ts` L62-160 (RemoveSheet: DeleteComment preRedos + undo AddComment with `children`; CopySheet: AddComment with new `generateRandomId()` ids, originator-generated).

### 4.9 sheets-drawing (2 mutations + 1 operation) and drawing (0)

Class `plugin:drawing`. 1.6.3 **UNVERIFIED**.

| id | defined | notes |
|---|---|---|
| sheet.mutation.set-drawing-apply | `packages/sheets-drawing/src/commands/mutations/set-drawing-apply.mutation.ts:130` | `{type: DrawingApplyType (INSERT|REMOVE|UPDATE|ARRANGE|GROUP|UNGROUP), op: JSON1 op, unitId, subUnitId, objects, reference?: {axis, action, start, end, limit, boundaryOffset, legacyPositionDrawingIds?}, recalculate?}`. It already carries an `ot-json1` operation (`IDrawingJson1Type`, path `[unitId, subUnitId, 'data'|'order', drawingId, ...]`) applied via `drawingManagerService.applyJson1` and `sheetDrawingService.applyJson1`. The handler reads `options.fromChangeset`/`fromCollab`, normalises legacy edits for replay (`normalizeHistoricalSheetDrawingEdit`) and asserts live edits against the current format (`assertCurrentSheetDrawingEdit`). `refreshReceivedDrawings` re-projects cell-anchored drawings through `SheetSkeletonService` (render dependent, optional) on received/structural/history ops. Params carry cached pixel `transform` and cell anchors `axisAlignSheetTransform`. `reference` is a structural intent whose `limit`/`boundaryOffset` were captured from the ORIGINATOR's skeleton. |
| sheet.mutation.set-worksheet-background-image | `set-worksheet-background-image.mutation.ts:28` | `{unitId, subUnitId, backgroundImage: Nullable<IWorksheetBackgroundImage>}`; sets or deletes `config.backgroundImage` (absolute). |
| sheet.operation.clear-drawing-transformer | `operations/clear-drawing-transformer.operation.ts:22` | an OPERATION: not seen by collab listeners. |

- `sheet-drawing-transform-affected.controller.ts` uses `interceptAfterCommand` (L166; Insert/Remove Row/Col, Move*, Move/Delete/Insert range, hide/size changes) and builds ops with the render skeleton (`_createPlanMutations` L300-360, `_getStructuralReference` L368). Because it is an after-command interceptor its redos run in the separate, result-ignored sequence. `sheet-drawing.controller.ts` L147: RemoveSheet to REMOVE, CopySheet to INSERT. The `drawing` package defines no mutations (only `IDrawingJson1Type` and manager services).

### 4.10 Packages with no mutations of their own

- `core`: no concrete mutations. Only the `IMutation` interface (`command.service.ts` L125-128). `core/src/shared/after-init-apply.ts` merely listens for MUTATIONs.
- `sheets-ui`: no mutations (`sheet.render-controller.ts:552` only checks `command.type === MUTATION`). It contributes interceptors that EMIT synced mutations: `FreezeRenderController._interceptorCommands` (`freeze.render-controller.ts` L1252-1488), `AutoHeightController` (`interceptAutoHeight`), and `AutoHeightService` (idle-time `SetWorksheetRowAutoHeightMutation`).
- `sheets-numfmt` / `sheets-numfmt-ui`: no mutations. `SetNumfmtMutation`/`RemoveNumfmtMutation` live in `sheets`. `mergeNumfmtMutations` is in `sheets-numfmt/src/utils/mutation.ts`.
- `sheets-sort`: none. `sheets-filter-ui`, `sheets-find-replace`, `sheets-table-ui`, `action-recorder`, `network`: reference mutations, define none (out of scope).

## 5. Findings (a to i)

### a. Ordered mutation ids per structural command

General shape (all verified in `packages/sheets/src/commands/commands/`):

1. The command builds its own core mutations and asks `SheetInterceptorService.onCommandExecute({id, params})` (`sheet-interceptor.service.ts` L209-218) for `{preRedos, redos, preUndos, undos}` collected from EVERY registered `interceptCommand` getter.
2. Execution order = `[...preRedos, ...core, ...redos, followSelection OPERATION]` in one `sequenceExecute`; it stops at the first failing mutation.
3. Only if that succeeded: `afterCommandExecute` interceptors produce `afterRedos`, which run in a SEPARATE `sequenceExecute` whose result is ignored (`insert-row-col.command.ts` L171-175, `remove-row-col.command.ts` L167-171, `move-rows-cols.command.ts` L191-195). They are then appended to the history.
4. Interceptors are sorted by `priority` descending (default 0) at registration (`sheet-interceptor.service.ts` L199, L226, L246, L277, L307); ties keep registration order, which depends on plugin load order. `RefRangeService` merges its callbacks through the `MERGE_REDO`/`MERGE_UNDO` interceptor points (L134-141, L414-436). The `sheets-table` ref-range interceptor has priority -1 (`sheet-table-ref-range.controller.ts` L80). Consequence: the ORDER of `preRedos` and `redos` of one command is not fixed by the sheets package; it depends on which plugins are installed and in what order they were registered. Mutation ids themselves are never reordered inside a core command.

Registered `interceptCommand` getters found (dev): sheets `merge-cell.controller` (L153), sheets `ref-range.service` (L183; this single interceptor fans out to every `registerRefRange` callback, which is how DV, hyperlink, note, thread-comment, filter and range-protection ranges are updated), sheets `range-protection.ref-range` (L610, RemoveSheet only), sheets-formula `update-formula.controller` (L107), `update-defined-name.controller` (L53), `formula-reorder.controller` (L44), sheets-table `sheet-table-ref-range.controller` (L79), `sheets-table.controller` (L223), `sheet-table-move.controller` (before L50 and after L55), sheets-table-ui `sheet-table-selection.controller` (L35, **UNVERIFIED** behaviour), sheets-filter `sheets-filter.controller` (L157), sheets-ui `freeze.render-controller` (L1254), sheets-conditional-formatting `conditional-formatting.service` (L141) and sheets-conditional-formatting-ui `cf.clear.controller` (L50, **UNVERIFIED**), sheets-data-validation `dv-sheet.controller` (L38) and `dv.controller` (L66), sheets-hyper-link `set-range.controller` (L66, L113) and `remove-sheet.controller` (L37), sheets-note `sheets-note-resource.controller` (L175), sheets-thread-comment `sheets-thread-comment-resource.controller` (L62), sheets-numfmt-ui `numfmt.editor.controller` (L294), sheets-drawing `sheet-drawing.controller` (L147) and `sheet-drawing-transform-affected.controller` (after, L166). The set of commands that `RefRangeService` reacts to is `EffectRefRangId` (`ref-range/type.ts` L80-93): MoveRange, InsertRow, InsertCol, RemoveRow, RemoveCol, DeleteRangeMoveLeft/Up, InsertRangeMoveDown/Right, MoveCols, MoveRows, ReorderRange.

Per command (core mutations are fixed; contributions in square brackets are the typical interceptor outputs, each optional):

- InsertRow / InsertCol (`InsertRowCommand` L71-96 calls `beforeCommandExecute` then `InsertRowByRangeCommand` L98-190; col analogue L390-500):
  `[preRedos: merge RemoveWorksheetMerge for merges that straddle the insertion; table/filter/others as returned]`, then `insert-row` (`insert-col`) with `rowInfo` only if the anchor row height differs from default, then `set-range-values` ONLY IF the command was given a `cellValue` (style copy via `copyRangeStyles`, see d), then `[redos: merge AddWorksheetMerge, formula set-range-values (rewritten f text), DV update/remove rule, filter set-filter-range/criteria, table Set/Delete/Add SheetTable, hyperlink/note/comment position updates, CF set/add/delete/move, protection rule mutations, freeze set-frozen (sheets-ui), drawing...]`, then `followSelection` OPERATION; then separately `[afterRedos: set-drawing-apply (+ clear-drawing-transformer OPERATION), table-move after hooks]`. The anchor check throws `Error('Anchor row is out of bounds in InsertRowByRangeCommand')` (L115; the column variant at L435), so a command can throw before emitting anything.
- RemoveRow (`RemoveRowByRangeCommand` L84-190): the range is split into VISIBLE spans (`getVisibleRanges`, which consults the render skeleton's filtered rows via `SheetSkeletonService`; it returns false and emits nothing if `isDisplayProjectionPending`). Per span, in reverse order: `[preRedos]`, `remove-rows{range: span}`, `[redos]`, then (separately) `[afterRedos]`. The history entry per span is `[preUndos, insert-row{rowInfo captured}, set-range-values{raw removed cells, all columns}, undos]` with after-undos appended at the end of the whole undo list. So the number of `remove-rows` mutations from one command depends on the originator's FILTER state (hidden-by-filter rows are not removed). RemoveCol (L243-318): no span split; `[preRedos]`, `remove-col`, `[redos]`, then after redos.
- MoveRows / MoveCols (`move-rows-cols.command.ts` L66-210 and L221+): `interceptorParams = {...params, resolvedMove}` (dev-only field `resolvedMove`). `[preRedos: merge remove]`, `move-rows` (`move-columns`), `[SetSelectionsOperation]`, `[redos]`, then after redos. The command rejects partially selected merges and moves across merged cells. The freeze interceptor needs the UI selections.
- MoveRange (`move-range.command.ts` L76-327): `[preRedos: merge remove (source/target merges)]`, `move-range`, `[redos: merge add, formula rewrites, CF/DV/filter..., table MoveSheetTable]`, `SetSelectionsOperation`, `[afterRedos]`, `[autoHeightRedos: set-worksheet-row-auto-height]` appended by the command. May return null (error `acrossMergedCell`) if the target does not align to merges and `ignoreMerge` is false.
- InsertRangeMoveDown / InsertRangeMoveRight (`insert-range-move-down.command.ts` L53-175, right L53-175): `[preRedos from onCommandExecute]`, then `insert-row` (`insert-col`) ONLY when the shifted data would overflow the data range (range `startRow = dataRange.endRow + 1`, `rowInfo` with `h`/`hd`), then `move-range` (shift existing cells; produced by `getInsertRangeMutations`, `utils/handle-range.mutation.ts` L73-172, which itself calls `onCommandExecute` for `SetRangeValuesCommand`), then `set-range-values{cellValue: {s: cell.s} for the inserted block, raw style id strings (down: L125-135), or nulls when none}`, then `[interceptor redos of SetRangeValuesCommand]`, `[redos of the command id]`, `followSelection`; then after redos. Undos are reversed.
- DeleteRangeMoveUp / DeleteRangeMoveLeft (`getRemoveRangeMutations`, `handle-range.mutation.ts` L176-271): `[preRedos]`, `set-range-values{null cells over range}`, `[SetRangeValuesCommand interceptor redos]`, `move-range` (only when something is to the right/below the deleted range), `[redos]`, `followSelection`; then after redos. It NEVER emits remove-rows/remove-col and does not shrink the grid. Insert-range and delete-range are not mutations.
- ReorderRange (`reorder-range.command.ts` L33-92; `SortRangeCommand` in sheets-sort calls it): `[preRedos]`, `reorder-range`, `[redos: formula set-range-values from formula-reorder.controller, hyperlink/CF/DV updates]` in one `sequenceExecute`; then separately `[afterRedos, autoHeightRedos]`. It requires `SheetSkeletonService` for row-height/auto-height data (render dependent).
- RemoveSheet / InsertSheet / CopySheet (not asked but relevant): RemoveSheet emits `[preRedos from many plugins: remove DV rules, CF rules, tables, notes, comments, hyperlinks, drawings (REMOVE), range protection, formula rewrites]`, then `remove-sheet`. CopySheet emits `[preRedos]`, `insert-sheet{sheet: whole clone, isCopy}`, `[redos]` (DV/CF/note/comment/drawing copies with new random ids). For large sheets (>= `largeSheetCellCountThreshold`) `insert-sheet` carries only the first batch; the rest is shipped as `set-range-values{__splitChunk__: true}` via `syncOnly` (they are NOT executed locally by that call; `SheetLazyExecuteScheduleService` executes them later with `onlyLocal`, `lazy-execute-schedule.service.ts` L176-177) and a `copy-worksheet-end{syncOnly}` follows. In that case the redo list pushed to history is empty (no redo for the split copy) (`copy-worksheet.command.ts` L298-302).

Other mutations that can appear inside one structural execution through interceptors: `set-frozen`, `add-worksheet-merge`, `remove-worksheet-merge`, `set-range-values` (formula rewrites, style copy), `set-row-data`/`set-worksheet-row-auto-height` (auto-height redos, drawing interceptor), `add-table`/`delete-table`/`set-sheet-table`/`move-table`, DV `addRule`/`removeRule`/`updateRule`, CF add/delete/set/move, filter set-filter-range/set-filter-criteria/remove-filter (+ `mark-dirty-filter-change`), hyperlink update-ref/remove, note update-note-position/remove-note, comment update-comment-ref/delete-comment, `set-drawing-apply`, `set.numfmt`/`remove.numfmt`, protection rule mutations, `formula.mutation.set-defined-name`.

### b. Does anything adjust `freeze` on row/col insert/remove?

Yes, but never inside the core mutations or core commands.

- Default (`freezeSync` true, plugin config `IUniverSheetsConfig.freezeSync`, `freeze-sync.controller.ts` L45-47): the only adjuster is sheets-ui `FreezeRenderController._interceptorCommands` (`packages/sheets-ui/src/controllers/render-controllers/freeze.render-controller.ts` L1252-1488). It contributes a SYNCED `set-frozen` redo/undo for InsertRow/InsertCol/MoveRows/MoveCols/RemoveRow/RemoveCol commands. It uses `workbook.getActiveSheet()` for `subUnitId` and `this._getFreeze()` (the active sheet's freeze) with NO check that the command's sheet equals the active sheet (L1268-1298), reads UI selections for MoveRows/MoveCols, and calls `_refreshFreeze` (a render side effect) while computing the mutation. A headless client (no sheets-ui) or a command run on a non-active sheet emits no freeze adjustment (or adjusts the wrong sheet).
- `freezeSync` false: `SheetsFreezeSyncController` (`sheets/src/controllers/freeze-sync.controller.ts`, config read L52, listeners L69-100, handlers L102-229) turns every `set-frozen` into `onlyLocal` (via `beforeCommandExecuted`, L72-76, by mutating the `options` object) and, on Insert/Remove/Move row/col MUTATIONS that carry `options.fromCollab` (L81), computes a local `set-frozen` by the same arithmetic through `_sequenceExecute(..., options)` (L231+; the `options` it forwards carry `fromCollab`, not `onlyLocal`, and the nested `set-frozen` is made `onlyLocal` by the before-listener). The guard is only `options?.fromCollab`, so a mutation replayed with `fromChangeset` alone does NOT adjust freeze (**UNVERIFIED** whether the collab layer sets both flags during replay). The originator's own structural mutations (no `fromCollab`) are not adjusted here either; with `freezeSync` false only the sheets-ui interceptor path adjusts the originator, and its `set-frozen` is `onlyLocal` too.
- Net: with the default config, freeze consistency is an emergent property of the originator's UI package. OT must treat `set-frozen` as a state-overwriting absolute that can be stale relative to a concurrent structural op, and must not assume core structural ops carry a freeze adjustment.

### c. IRowData / IColumnData fields; derived fields; is `set-worksheet-row-auto-height` ever synced?

- `IRowData` (`packages/core/src/sheets/typedef.ts` L209-240): `h` (pixel height), `ia` (BooleanNumber, "is current row self-adaptive to its content, use `ah` to set row height when true, else use `h`"; pre-name `isAutoHeight`), `ah` (auto height), `hd` (hidden), `s` (style id or object), `custom`. `IColumnData` (L252+): `w`, `hd`, `s`, `custom`. Identical in 1.6.3 (verified by type comparison).
- Derived/locally measured: `ah` only. It is computed from font metrics and layout by sheets-ui (`AutoHeightController.getUndoRedoParamsOfAutoHeight`, requires `SheetSkeletonManagerService`) and is therefore NOT a pure function of the document. `ia` is a user-set flag (SetWorksheetRowIsAutoHeight). `getRowHeight` returns `ah` when `ia == null || ia === TRUE` and `ah` is valid (`row-manager.ts` L98-104), so the effective height of a row depends on a measured value unless `ia` is explicitly FALSE.
- Is `set-worksheet-row-auto-height` synced? YES. It is emitted without `onlyLocal` from (1) command redos built by `interceptAutoHeight` (`generateMutationsOfAutoHeight`; sheets-ui `auto-height.controller.ts` L140) which are appended to the command's history, and (2) `AutoHeightService` (`sheets-ui/src/services/auto-height.service.ts` L175, `syncExecuteCommand` during idle-time recalculation, no options). Also from `auto-fill.service`, `clipboard.service`, `canvas-pop-manager.service`, `freeze.render-controller`, sheets-drawing and sheets-drawing-ui. The only `onlyLocal` in that chain are the lazy `MarkDirtyRowAutoHeightOperation`/`CancelMarkDirtyRowAutoHeightOperation` (`auto-height.controller.ts` L52/L63), which are OPERATIONS. So the stored `ah` values are replicated even though each client could recompute them. Receivers apply `ah` as given; a headless client cannot produce it.
- Other row/col state that does not travel through `set-row-data`: `hd` through `set-row-hidden`/`set-row-visible`; `h` through `set-worksheet-row-height`; `w` through `set-worksheet-col-width` (skips hidden columns).

### d. Style id generation and presence of style ids in synced params

- Generation: `Styles.add` (`packages/core/src/sheets/styles.ts` L71) assigns `generateRandomId(6)`. `Styles.setValue` (L80-87) looks up by `JSON.stringify(data)` (key-order dependent) in `_cacheMap`, falling back to a deep-equality `search` (L49), and only then adds a new random id. `addCustomStyle(id, data)` (L90) installs an externally supplied id. Ids are therefore random and per replica, not content-derived. `Worksheet.setStyleData` (`worksheet.ts` L181) calls `_styles.setValue`.
- Resolution on write: `handleStyle` (`packages/sheets/src/basics/cell-style.ts` L257-300) resolves `newVal.s` when it is a string via `styles.get` and MUTATES `newVal.s` in place (L266-268). An unknown id resolves to undefined, which is treated as "no style change", so the style is silently dropped on the receiver. `overrideStyle` (`set-range-values.mutation.ts` L251-270, `isOverrideStyle`) resolves string ids the same way.
- Can a synced mutation's params contain a style id string? YES, in several places:
  - `copyRangeStyles` (`packages/sheets/src/commands/commands/utils/selection-utils.ts` L261+, `{s: cell.s}` per copied cell), used by every row/col insertion variant (`insert-row-col.command.ts` L230, L277, L315, L375, L550, L594, L643, L687); `copyRangeStylesWithoutBorder` (same file, L307+) calls `worksheet.setStyleData`, creating NEW local style ids as a command-time side effect.
  - `InsertRangeMoveDownCommand` L125-135 (`{s: cell.s}`) and the Right analogue.
  - RemoveRow/RemoveCol undo: `set-range-values{cellValue: removed raw cells}` (`remove-row-col.command.ts` L131-146 for rows, L266+ for columns; raw `getSlice(...).getMatrix()`, includes `s`, `p`) and `rowInfo`/`colInfo` (include `s`).
  - MoveRange undo `from.value` (`move-range.command.ts` L291-294 keeps raw cells; only the redo values and `fromUndoCellValue` are converted with `styles.get`, L276-289).
  - `set-worksheet-default-style.defaultStyle` (string form).
  - `insert-sheet{sheet}` (full snapshot cells, row/col data, and `defaultStyle` as raw ids) from CopySheet and from the RemoveSheet undo; also the `set-range-values{__splitChunk__}` chunks of a large copy.
  - `row.s` / `col.s` inside `set-row-data`/`set-col-data` and `rowInfo`.
- `InsertSheetMutation.styles` (an id-to-style map that the handler installs through `workbook.addStyles`) exists precisely to ship the table, but NO OSS emitter sets it (grep of InsertSheetCommand, RemoveSheetCommand undo, CopySheetCommand). `prepareSetRangeValuesMutation` (exported by `sheets`) is the analogous helper for set-range-values but has no OSS caller (**UNVERIFIED** that it embeds the styles table; the name suggests it).
- By contrast the normal user path `SetStyleCommand` emits style OBJECTS in `cellValue[r][c].s`, which are content-addressed on the receiver.
- Numfmt: `set.numfmt`/`remove.numfmt` carry pattern strings, and each replica allocates its own style ids in `NumfmtService`.

### e. ICellData fields, 1.6.3 vs dev; meaning of `ref`, `xf`, `ft`, `fd`

`ICellData` (`packages/core/src/sheets/typedef.ts` L299-352; 1.6.3 `lib/types/sheets/typedef.d.ts` L254-295): the field list and types are the same in both: `p` (IDocumentData rich text, "set null for cell clear all"), `s` (style id or style object), `v` (CellValue origin value), `t` (CellValueType; "usually auto-determined", null clears), `f` (raw formula string), `ft` (FormulaType), `fd` (BooleanNumber), `ref` (string), `xf` (string), `si` (string), `custom`.

- `f`: raw formula text such as `=SUM(A1:B4)`.
- `si`: "Id of the formula": the shared-formula id. Cells with the same `si` share a master formula (the master holds `f`; followers hold `si` only).
- `ft`: "Formula type, mapped from OOXML `f@t`. Omission preserves existing runtime behavior."
- `fd`: "Dynamic array flag, mapped from the referenced `dynamicArrayProperties@fDynamic` metadata."
- `ref`: "If the formula is a formula array, this field is used to store the referencing range" (an A1 range string; `@ignore`).
- `xf`: "New Excel formulas need to add prefixes for differentiation, e.g., `_xlfn._xlws. _xlfn. _xlws. _xludf.`" (`@ignore`; an OOXML import/export detail).
- In `set-range-values` the keys `f, p, si, custom, ref, xf, ft, fd` are overwrite-style (null deletes, undefined ignored); `v`/`t`/`s` have special handling (section 3, set-range-values). `ft`/`fd` are set to null by `SetRangeValuesCommand` when `f` changes (L106-112) and deleted by the mutation when `f` becomes empty and `si` is not a formula id.
- `ICellData` carries NO per-cell timestamp, version, or author field.
- Dev vs 1.6.3 `core` typedef differences observed: none in ICellData/IRowData/IColumnData/IWorksheetData (only `IWorkbookData.locale` typing). **Caveat:** only the type declarations were compared; behaviour of `Styles`, `Worksheet` and managers was not diffed line by line in `core` (it was for the `sheets` mutation handlers).

### f. insert-sheet, remove-sheet, set-worksheet-order, set-worksheet-name, set-worksheet-hidden, copy-worksheet-end

- insert-sheet `{unitId, index, sheet: IWorksheetData, styles?, isCopy?}` (`insert-sheet.mutation.ts:41`): installs `styles` if present, then `Workbook.addWorksheet(sheet.id, index, cloneWorksheetData(sheet))` (`workbook.ts` L197-210): returns false (the mutation fails, nothing is replaced) if `sheets[id]` already exists; otherwise splices `sheetOrder` at `index` (an index, NOT an anchor id) and runs `ensureSheetOrderUnique`. The id is chosen by the command (`sheet.id || generateRandomId()` in `insert-sheet.command.ts` L86; new random id in CopySheet).
- remove-sheet `{unitId, subUnitId, subUnitName}` (`remove-sheet.mutation.ts:57`): returns false if absent (idempotent in effect), else removes the worksheet object, the `sheetOrder` entry, and `_snapshot.sheets[id]` (`workbook.ts` L316-336). Everything hanging off the sheet in plugin models is removed only by command-level interceptors (finding a).
- set-worksheet-order `{unitId, subUnitId, fromOrder, toOrder}`: `splice(fromOrder,1)` then `splice(toOrder,0,subUnitId)` then `ensureSheetOrderUnique` (keeps the first occurrence of each id): the removed element is whatever occupies `fromOrder`, not necessarily `subUnitId`. The command computes `fromOrder = sheetOrder.indexOf(subUnitId)`. Concurrent insert/remove/reorder can therefore make the removed element differ from the moved id, and the uniqueness pass can then drop a duplicate silently. Undo swaps the two indexes.
- set-worksheet-name `{unitId, subUnitId, name, oldName?}`: sets `config.name`. Uniqueness is NOT enforced by the mutation nor by `SetWorksheetNameCommand`; it is enforced only by (i) UI `SheetBarTabs.tsx` L191-199/L516 (`nameRepeatCheck` via `Workbook.checkSheetName`, `workbook.ts` L424, case-insensitive), (ii) `InsertSheetCommand` (`uniqueSheetName` L433 / `generateNewSheetName` L447), (iii) `getCopyUniqueSheetName` (`copy-worksheet.command.ts` ~L335-345). Two replicas can therefore end with duplicate names after concurrent renames or inserts. Formula references resolve by name, so duplicates affect the formula engine's sheet-name map.
- set-worksheet-hidden `{unitId, subUnitId, hidden: WorksheetHiddenState | BooleanNumber}`: validates the value, then `setHiddenState`; no guard against hiding the last visible sheet is in the mutation (**UNVERIFIED** whether the command guards it; the active-worksheet controller reacts in sheets-ui).
- copy-worksheet-end `{unitId, subUnitId}`: no-op marker. In the copy flow it is executed with `syncOnly: true` only in the split (large-sheet) case, after the `syncOnly` chunk mutations, and "will trigger a snapshot save on the server" per the source comment.

### g. `IUndoRedoService` public methods; clearing a unit's stacks; `LocalUndoRedoService` export

`packages/core/src/services/undoredo/undoredo.service.ts` (interface L45-80), identical in 1.6.3 per its `lib/types`:

- `undoRedoStatus$`, `getUndoRedoStatus(unitId)`, `pushUndoRedo(item)`, `beginUndoRedoGroup(unitId, groupId, mode?: 'replace' | 'append'): IDisposable`, `pitchTopUndoElement()`, `pitchTopRedoElement()`, `popUndoToRedo()`, `popRedoToUndo()`, `rollback(id, unitId?)`, `clearUndoRedo(unitId)` (L70), and the deprecated `__tempBatchingUndoRedo(unitId)` (L78).
- `IUndoRedoItem = {unitID, undoMutations, redoMutations, id?}` (L32).
- There IS a way to clear a unit's stacks: `clearUndoRedo(unitId)` (implementation `LocalUndoRedoService.clearUndoRedo` L293) clears BOTH the undo and the redo stack of that unit. `RemoveSheetCommand` already uses it for large sheets. The disposal of a unit also deletes its stacks.
- `LocalUndoRedoService` IS exported from `@univerjs/core` (dev `packages/core/src/index.ts` L155; 1.6.3 `lib/types/index.d.ts` L94). It has `protected _undoStacks`/`_redoStacks` maps (subclassable). `DEFAULT_UNDO_REDO_HISTORY_LIMIT = 50` (L112), configurable with `undoRedo.historyLimit`.
- Behaviours that matter for an OT-aware replacement: `pushUndoRedo` clears the redo stack; `popUndoToRedo` pushes to redo only if `redoMutations.length > 0` (so the split-copy case, which pushes empty redos, cannot be redone); `pitchTopUndoElement`, `popUndoToRedo` and `popRedoToUndo` act on the FOCUSED unit while the stacks are keyed by unit id; `UndoCommand`/`RedoCommand` (`MultiImplementationCommand`, L128-175) run `sequenceExecute(undoMutations)` with NO options, so an undo replays the stored mutations (raw cells, absolute counts, absolute indexes) as ordinary synced mutations, with `trigger` set to `UndoCommandId` where applicable.

### h. How a remote (`fromCollab`) `set-range-values` with a formula reaches the formula engine

- Listener: `packages/sheets-formula/src/controllers/update-formula.controller.ts` L126-136 `beforeCommandExecuted` for `SetRangeValuesMutation.id`, calling `_handleSetRangeValuesMutation` (L162+). `shouldSkipFormulaUpdateForSetRangeValues` (L716-) returns true only when `options.onlyLocal`, `options.syncOnly` or `options.fromChangeset` is set, when the `trigger` is one of `SetStyleCommand`, `SetBorderCommand`, `ClearSelectionFormatCommand`, `SetRangeCustomMetadataCommand`, when `cellValue` is missing, or when the cells carry only style. `fromCollab` is NOT in the skip list, so a remote live mutation is registered exactly as a local one. Identical in 1.6.3 (`sheets-formula/lib/es/index.js` ~L2351).
- Effects, all BEFORE the mutation handler runs: `FormulaDataModel.updateFormulaData(unitId, sheetId, cellValue)` (`packages/engine-formula/src/models/formula-data.model.ts` L688), `updateArrayFormulaCellData`, `updateArrayFormulaRange`, `updateImageFormulaData`; an `onlyLocal` `SetTriggerFormulaCalculationStartMutation` for dirty array ranges; `onlyLocal` `SetFormulaDataMutation`/`SetArrayFormulaDataMutation` to the worker; and a NESTED `onlyLocal` `set-range-values{fromFormula: true}` built by `formulaDataToCellData(newSheetFormulaData, cellValue)` (L183-212) that writes sibling cells NOT present in the incoming op. The source comment says: "Finish this nested mutation before the caller so replicas replay the same write order." So the formula registration happens in `beforeCommandExecuted`, i.e. before the handler; if the handler then fails or throws, the formula model has already been updated.
- Recalculation: `active-dirty.controller.ts` L82-97 registers `shouldTrigger: !options?.onlyLocal && trigger not in {SetStyle, SetBorder, ClearSelectionFormat}`, so the receiver recalculates the dirty range; results come back as `onlyLocal` mutations and are written by `sheets/src/controllers/calculate-result-apply.controller.ts` L41-111 as local `set-range-values{fromFormula, applyFormulaCalculationResult, sourceFormulaData}`. Calculated values are never replicated.
- Snapshot load (`fromChangeset`) skips this listener; instead `_handleWorkbookAdded`/`initSheetFormulaData` (L296+) rebuilds the whole formula model.
- Shared formulas (`si`): YES, extra handling exists and is replica-local. `updateFormulaData` rebinds shared-formula followers: when a master cell (the one holding `f` for an `si`) is overwritten or removed, siblings are rewritten with `{f, si, x, y}` through the nested local write. The set of sibling rewrites depends on the receiver's `formulaIdMap`, i.e. on op ORDER. `withFormulaIdentityCleared` (`core/src/shared/common.ts` L579-601) puts the `f: null, si: null` clears INSIDE the user write because the controller's clears are `onlyLocal`: the comment states "The formula controller performs both removals for the current client with an `onlyLocal` mutation, which never reaches a collaboration changeset, so they have to be part of the write itself." Any OT layer that transforms or merges two `set-range-values` that touch cells of one shared formula must model `si` and the follower rewrite, otherwise the replicas disagree about which cells are masters.
- Structural rewrites: `update-formula.controller` `interceptCommand` (L107) `_getUpdateFormula` (L351-386) uses `getReferenceMoveParams(workbook = the CURRENT unit)` and the LOCAL `FormulaDataModel` to emit synced `set-range-values` redos/undos (`ref-range-formula.ts` L87-210) with rewritten `f` text, for every affected formula cell across units. The result depends on the originator's formula model. The comment at `_getFormulaReferenceMoveInfo` L423-426 records that `RemoveSheetCommand` aborts its whole sequence if one mutation fails.

### i. Mutations whose params embed data meaningful only on the originating client

1. Style id strings (finding d): insert row/col style copy, InsertRangeMoveDown/Right, remove row/col undo cells and `rowInfo`, move-range undo `from.value`, `set-worksheet-default-style`, copy/undo sheet snapshots and split chunks.
2. `trigger` (all mutations): the id of the originating COMMAND/OPERATION, written in place by `_attachMutationTrigger`; receivers branch on it (formula skip list, active-dirty, filter range extension `trigger !== UndoCommandId`).
3. Filter derived data: `set-filter-range`, `set-filter-criteria`, `remove-filter`, `re-calc-filter` write `filteredOutRows`, `sheetFilterActive`, `removedFilterRange` into `params` after the handler runs (sheets-filter, section 4.4); `set-table-filter` writes `filterOutRows`, `subUnitId`, `tableFilteredOutRows`. These are computed from the originator's cell values.
4. Render-measured values: `set-worksheet-row-auto-height` (`ah`), `set-drawing-apply` (`transform` pixels, `axisAlignSheetTransform`, `reference.limit`/`boundaryOffset` from the originator's skeleton, `legacyPositionDrawingIds`), `insert-row`'s `rowInfo.h` taken from the anchor row's effective height (`worksheet.getRowHeight(anchorRow)`, which can itself be `ah`).
5. Replica-local ids resolved at the receiver: table column ids (`sheets-table` handler generates `generateRandomId()` for inserted `TableColumn`s, so `calculatedColumn.columnId` and `filterButtons.columns` keys resolve differently per replica); note ids when none is supplied (`oldNote?.id || note.id || generateRandomId(6)` in the handler, and a note the receiver already has at (row, col) keeps the receiver's own id); numfmt `values`/`refMap` keys (counter scoped to one mutation, so safe within one op).
6. Originator-generated random ids that ARE in params (safe but non-deterministic): `insert-sheet` sheet id, CF `cfId` (`generateRandomId(8)`), DV rule `uid` (`generateRandomId(6)` in copy-sheet), table id, hyperlink id, comment ids (some server-assigned through the data-source service), host external reference `referenceId`, copy-sheet drawing/comment/note copies.
7. Execution options and in-place mutation: `ISetFormulaCalculationStartMutation.options: Nullable<IExecutionOptions>` embeds an options object in params (local-only mutation); `handleStyle` mutates the incoming `cellValue[...].s` in place on the receiver; filter handlers mutate params; `InsertRowByRangeCommand` mutates `range.rangeType` onto the shared params object (L109). Any layer that serialises or compares params after execution sees values different from what was sent.
8. DV `addRule.index` (position in the list on the originator), `set-worksheet-order` indexes, `insert-sheet.index`, `move-rows` `targetRange` pre-move index: index-based positions that are only meaningful against the originator's state at that moment.
9. Handler depends on an execution option: `thread-comment.mutation.add-comment` reads `options.fromChangeset` (`shouldSync = sync || (options?.fromChangeset && !comment.parentId)`); `set-drawing-apply` reads `fromChangeset`/`fromCollab` to pick normalisation vs assertion.
10. Possible aliasing of live cell objects in params (for example RemoveRow undo uses `getSlice(...).getMatrix()`): whether the params alias the live matrix or a copy was **UNVERIFIED** (not traced through `ObjectMatrix.getSlice`). Combined with `handleStyle`'s in-place mutation of `newVal`, this is worth a test.

### j. Mutations of `sheets` that carry cell values (round 8, 04 ASM-AD52)

The sheets mutations whose parameters carry cell content, which Univer stores as given (numbers included: `-0`, `NaN`, `±Infinity` from an application's own objects, or a pasted `-0`): `set-range-values` (`cellValue`, sheets 1.6.3 2362), `insert-sheet` (`sheet.cellData`, 11862; by `InsertSheetCommand` and by an application's own mutation, also the undo of `remove-sheet`), `move-range` (`from.value`, `to.value`, 1646; undo of a move and an application's own). Capture writes each of them back to the model's form where it differs (04 REQ-AD103, `signedZeros`). `insert-row`/`insert-col` write no cell (04 ASM-AD40); `reorder-range` moves cells by an order, carrying no values.

## 6. Check of the "already known" statements

1. `onMutationExecutedForCollab` fires for every mutation, so listeners must filter: CONFIRMED (`command.service.ts` L262-269 documents it, L449-457 and L512-518 fire it). Additional facts: it also fires for `syncOnly` mutations, which do NOT fire `onCommandExecuted` and whose handlers are not run; it does not fire if the handler throws; the options object is shared with all listeners and can be mutated by `beforeCommandExecuted` listeners (the freeze-sync and filter-sync controllers set `options.onlyLocal = true` there), so the value seen by collab listeners may differ from what the caller passed.
2. set-range-values is a partial per-cell merge with number-format-based type inference: CONFIRMED, with these nuances: `{f,p,si,custom,ref,xf,ft,fd}` are overwrite-by-key (null deletes), `s` is resolved through the receiver's style table, `t` is preserved when neither `v` nor `t` is sent, and `isStaleFormulaResult` can skip a cell.
3. Insert/remove row/col mutations only move cell/row/col data; the merge controller shifts merges at mutation level: CONFIRMED. `merge-cell.controller._commandExecutedListener` is at L1138-1260, with no `fromCollab` check, covering move rows/cols (first branch, from L1141) and insert/remove (second branch, from ~L1192). Row/col COUNT also changes (`setRowCount`/`setColumnCount`). Intersecting merges are fixed by command-level `preRedos` remove-merge plus `redos` add-merge (for example L385-387, L421-423, L716-720, L785-789, L862-871, L937-962, L1014-1040, L1107-1124).
4. Formula plugin results and bookkeeping are `onlyLocal`; structural commands emit synced `set-range-values` with rewritten formula text: CONFIRMED. Exceptions: `set-formula-calculation-stop` can be sent without `onlyLocal` from `FormulaProgress.tsx:29` and facade `f-formula.ts:159`; defined-name and host-external-reference mutations are synced state.
5. Notes, hyperlinks and comments adjust their data locally through `RefRangeService.watchRange` with `onlyLocal`: PARTLY CORRECT. They do that (`sheets-note-ref-range.controller.ts` L136, `sheets-hyper-link/src/controllers/ref-range.controller.ts` L121-145, `sheets-thread-comment-ref-range.controller.ts` L143), but they ALSO register command-level `registerRefRange` callbacks (note: `_register` ~L110-125; hyperlink: `ref-range.controller.ts` and `rich-text-ref-range.controller.ts`; comments mirror notes), through which the ORIGINATOR emits synced `update-note-position` / `remove-note` / `update-hyper-link-ref` / `remove-hyper-link` / `update-comment-ref` mutations in the same command sequence. So on the originator the position changes arrive twice (a synced absolute update, and a local watcher update), and on a receiver the watcher fires on the structural mutation and then the synced absolute update arrives. Whether concurrent ops can leave the two disagreeing is **UNVERIFIED**.
