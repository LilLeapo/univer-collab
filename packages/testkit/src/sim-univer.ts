/** Simulation clients that are real headless Univer workbooks (see sim.ts). */
import type { Book } from '../../ot/src/index';
import type { SimKit } from './sim';
import { emptyBook, extractSheet } from '../../ot/src/index';
import { readBook, UniverEditor } from '../../client/src/index';
import { engineBusy, engineSettled, type Headless, headless } from './headless';
import { replicatedState } from './sim';
import { act, genAction } from './user';

function placeholder(): Book {
    const b = emptyBook();
    b.props.name = 'loading';
    b.sheets.set('placeholder', extractSheet({ name: 'loading', rowCount: 1, columnCount: 1 }));
    b.order.push('placeholder');
    return b;
}

/** How often a remote write met the client's formula engine in the middle of a calculation (`univerKit`'s `met`). */
export interface EngineMeetings {
    /** remote writes applied to a client with the formula plugin */
    applied: number;
    /** of those, how many while that client's engine was in the middle of a calculation */
    busy: number;
}

/**
 * The Univers of one run. Their formula engines compute when the event loop lets them, in the middle of the steps:
 * a remote write can land while one is in the middle of a calculation (REQ-AD80). The run waits for the engines only
 * once the steps are over (`settle`, which sim.ts calls before every round of coming to rest), so that the checks of
 * the run, which read every client at once, never meet the engine's transient blank. `met` counts the meetings.
 */
export const univerKit = (formula: boolean, undo: boolean, met: EngineMeetings = { applied: 0, busy: 0 }): SimKit => {
    const all: Headless[] = [];
    return {
    client: () => {
        const h = headless(placeholder(), { formula });
        all.push(h);
        const editor = new UniverEditor(h, { undo: 'structure' });
        if (formula) {
            const apply = editor.apply.bind(editor);
            editor.apply = (ops) => {
                met.applied++;
                if (engineBusy(h)) met.busy++;
                apply(ops);
            };
        }
        return {
            editor,
            edit: async (rng) => {
                const action = genAction(rng, h, { undo });
                if (action) await act(h, action);
                // a turn of the event loop after every edit, in which an engine may start or go on computing: a calculation
                // that spans turns is still in progress when the steps after it deliver remote writes
                if (formula) await new Promise<void>((resolve) => setTimeout(resolve, 0));
                return undefined;
            },
            settle: async () => {
                if (formula && !(await engineSettled(all))) throw new Error('a formula engine did not come to rest');
            },
            state: () => replicatedState(readBook(h)),
            dispose: () => {
                editor.dispose();
                h.dispose();
            },
        };
    },
    };
};
