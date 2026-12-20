import type { Plugin } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const alias = Object.fromEntries(
    ['ot', 'protocol', 'server', 'client', 'testkit'].map((p) => [
        `@univer-collab/${p}`,
        fileURLToPath(new URL(`./packages/${p}/src/index.ts`, import.meta.url)),
    ])
);

/**
 * Mutation testing (spec 09): `scripts/mutants.ts` runs the tests once per deliberate defect and expects them
 * to fail. The defect is a text replacement in one source file, passed in UC_MUTANT; nothing on disk changes.
 */
function mutant(): Plugin {
    const spec = process.env.UC_MUTANT ? (JSON.parse(process.env.UC_MUTANT) as { file: string; find: string; replace: string }) : null;
    return {
        name: 'univer-collab-mutant',
        enforce: 'pre',
        transform(code, id) {
            if (!spec || !id.split('?')[0]!.endsWith(spec.file)) return null;
            if (!code.includes(spec.find)) throw new Error(`mutant: text not found in ${spec.file}`);
            return { code: code.replace(spec.find, spec.replace), map: null };
        },
    };
}

export default defineConfig({
    resolve: { alias },
    test: {
        projects: [
            {
                resolve: { alias },
                plugins: [mutant()],
                test: {
                    name: 'unit',
                    include: ['packages/*/test/**/*.test.ts'],
                    exclude: ['packages/*/test/**/*.fuzz.test.ts', 'packages/*/test/props/**'],
                    testTimeout: 120_000,
                },
            },
            {
                resolve: { alias },
                plugins: [mutant()],
                test: {
                    name: 'props',
                    include: ['packages/*/test/props/**/*.prop.test.ts'],
                    testTimeout: 600_000,
                },
            },
            {
                resolve: { alias },
                test: {
                    name: 'fuzz',
                    include: ['packages/*/test/**/*.fuzz.test.ts'],
                    testTimeout: 3_600_000,
                },
            },
        ],
    },
});
