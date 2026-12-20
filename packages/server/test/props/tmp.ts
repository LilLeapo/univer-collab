/**
 * Temporary directories for the properties that use real files (BRIEF: made with `mkdtemp` under `os.tmpdir()` inside
 * the test, removed in a `finally`). Paths are real paths: the storage takes the real path of its root (06 REQ-S66).
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A new directory of the test's own, and its removal (only of what it made, REQ of the brief). */
export function tempDir(tag: string): { dir: string; done: () => void } {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `uc-props-${tag}-`)));
    return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** `f` with a new directory, removed afterwards whatever `f` does. */
export async function withDir<T>(tag: string, f: (dir: string) => Promise<T> | T): Promise<T> {
    const { dir, done } = tempDir(tag);
    try {
        return await f(dir);
    } finally {
        done();
    }
}
