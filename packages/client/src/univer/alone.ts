/**
 * One Univer per document (04 REQ-AD131, the user's decision of 2026-12-11, after R11A-A1 and R11A-A4).
 *
 * Univer's formula plugin and engine do not keep the units of one Univer apart: a structure command or a sheet rename
 * in one workbook rewrites the formulas of every workbook whose sheets have the same ids, and the rewrite is a
 * mutation of that workbook (s-formula 1.6.3 `_getFormulaReferenceMoveInfo`, ASM-AD79), which its editor would capture
 * and send as its user's edit (R11A-A4); a workbook renamed by command has `[old name]` rewritten in the formulas of
 * every unit (`UnitQualifierRenameController`, ASM-AD79); a reference qualified by a unit id or a workbook name reads
 * whatever unit of the Univer answers to it (e-formula `FormulaUnitReferenceResolver`, ASM-AD80, R11A-A1). So the editor
 * works only in a Univer that holds no other unit formulas can reach (another workbook, or a base, which the engine
 * reads alike: e-formula 4295-4340, ASM-AD80):
 *  - it refuses to attach to such a Univer (the constructor throws `shared-univer`), and refuses to load into one;
 *  - while attached, the moment Univer holds another such unit (`UniverInstanceService.__addUnit` adds it to its list
 *    before it announces it and before anything can execute a command on it, core 1.6.3 26130-26144, ASM-AD81), the
 *    next command of any unit meets capture's check before it runs (`beforeCommandExecuted`, core 2152, 2191), and the
 *    announcement meets it too (`unitAdded$`): synchronisation stops (capture fails with `shared-univer`), so nothing
 *    of that unit's commands, or of anything later, is captured or sent.
 */
import type { UniverHandle } from './handle';
import { UniverInstanceType } from '@univerjs/core';
import { AdapterError } from './handle';

/** The unit types whose units Univer's formula engine reads for the formulas of every unit (e-formula 4295-4340, ASM-AD80). */
const REACHED_BY_FORMULAS: readonly UniverInstanceType[] = [UniverInstanceType.UNIVER_SHEET, UniverInstanceType.UNIVER_BASE];

/** Every unit type of Univer 1.6.3 (`UniverInstanceType`: `@univerjs/protocol` 1.6.3 `UniverType`, 183-194, ASM-AD94); `getAllUnitsForType` lists by type. */
const EVERY_TYPE: readonly UniverInstanceType[] = Object.values(UniverInstanceType).filter((t): t is UniverInstanceType => typeof t === 'number');

/**
 * The id of a unit of the handle's Univer, other than its workbook, that formulas can reach, or of any other unit with
 * the workbook's id; undefined when there is none. Linear in the Univer's units: its workbook and, with Univer's UI, the
 * documents of its cell editors.
 *
 * By identity (REQ-AD139): the editor's handle is bound to the workbook object it attached to (`bind`), and a workbook
 * or a base that is not that object is another, whatever its id (a workbook disposed and made again under its id, while
 * the editor has not ended yet). A unit of any other type with the workbook's id (a document: Univer keeps ids apart
 * by type only, core 1.6.3 26130-26144) makes Univer's lookups by id ambiguous: `getUnit(id)` gives the first unit of
 * that id in the order the types were first added (26242), and its type checks fail for the other (QA4, ASM-AD94). The
 * adapters' writes and Univer's own sheet commands go by id: such a Univer is shared too.
 */
export function otherWorkbook(h: UniverHandle): string | undefined {
    for (const type of REACHED_BY_FORMULAS) {
        for (const unit of h.instances.getAllUnitsForType<{ getUnitId(): string }>(type)) {
            if (h.workbook ? unit !== h.workbook : unit.getUnitId() !== h.unitId) return unit.getUnitId();
        }
    }
    for (const type of EVERY_TYPE) {
        if (REACHED_BY_FORMULAS.includes(type)) continue;
        for (const unit of h.instances.getAllUnitsForType<{ getUnitId(): string }>(type)) {
            if (unit.getUnitId() === h.unitId) return `${h.unitId} (a unit of type ${type})`;
        }
    }
    return undefined;
}

/** What the editor throws, or capture fails with, in a Univer that holds another workbook (REQ-AD131). */
export function sharedUniver(h: UniverHandle, other: string, what: 'attach' | 'load' | 'stop'): AdapterError {
    const why = `the Univer of workbook ${h.unitId} holds another workbook (${other}): one Univer per document (04 REQ-AD131)`;
    const message = what === 'attach'
        ? `UniverEditor: will not attach: ${why}`
        : what === 'load'
            ? `UniverEditor: will not load: ${why}`
            : `synchronisation stopped: ${why}; nothing of the workbook is captured from now on`;
    return new AdapterError('shared-univer', message, { unitId: h.unitId, other });
}
