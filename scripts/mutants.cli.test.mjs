import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./mutants.ts', import.meta.url));

for (const [key, value] of [['MUTANT_JOBS', 'auto'], ['MUTANT_TIMEOUT_MS', '0']]) {
    test(`reject invalid ${key} before launching tests`, () => {
        const result = spawnSync(process.execPath, [cli, 'P204'], {
            encoding: 'utf8', env: { ...process.env, [key]: value },
        });
        assert.equal(result.status, 2, result.stdout + result.stderr);
        assert.match(result.stderr, new RegExp(key));
        assert.doesNotMatch(result.stdout, /mutants killed/);
    });
}
