// One command for the custody check (see .claude/skills/verify-session-custody/SKILL.md), from the repository root:
//   node verification/custody/run.mjs                  every world, the first 4 executions of each statement (the default bound)
//   node verification/custody/run.mjs --all            every execution of every statement (slow)
//   node verification/custody/run.mjs --worlds putback --per 1
//   node verification/custody/run.mjs --confirm push-handed   replay a finding on uninstrumented code (modes: confirm.ts)
//   node verification/custody/run.mjs --sync           which covered files changed since the verification was last confirmed
//   node verification/custody/run.mjs --sync-write     record the covered files' hashes (only after confirming, see the skill)
// UC_MUTANT works as in vitest.config.ts (to show the check failing on a broken variant). The check runs in a child process with a
// capped heap and a watchdog that stops it by its pid; the exit code is the check's (124 if the watchdog stopped it).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const here = 'verification/custody/';
const args = process.argv.slice(2);

const COVERED = [
    'packages/client/src/session.ts',
    'packages/client/src/editor.ts',
    'packages/protocol/src/index.ts',
    'packages/server/src/hub.ts',
    'packages/server/src/room.ts',
    'packages/testkit/src/net.ts',
    'packages/testkit/src/check.ts',
    `${here}register.mjs`,
    `${here}worlds.ts`,
    `${here}check.ts`,
    `${here}confirm.ts`,
    `${here}findings.json`,
];
const sha = (p) => createHash('sha1').update(readFileSync(root + p)).digest('hex');

if (args.includes('--sync') || args.includes('--sync-write')) {
    const file = `${root}${here}sync.json`;
    if (args.includes('--sync-write')) {
        const files = Object.fromEntries(COVERED.map((p) => [p, sha(p)]));
        writeFileSync(file, `${JSON.stringify({ confirmed: new Date().toISOString().slice(0, 10), files }, null, 2)}\n`);
        console.log(`recorded ${COVERED.length} covered files in ${here}sync.json`);
        process.exit(0);
    }
    if (!existsSync(file)) {
        console.log(`no sync record (${here}sync.json): the verification was never confirmed; see the skill before --sync-write`);
        process.exit(1);
    }
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    const changed = COVERED.filter((p) => rec.files[p] !== sha(p));
    console.log(changed.length ? `changed since ${rec.confirmed}:\n  ${changed.join('\n  ')}` : `no covered file changed since ${rec.confirmed}`);
    process.exit(changed.length ? 1 : 0);
}

const secs = 1800;
const ci = args.indexOf('--confirm');
const [script, env] = ci >= 0 ? [`${here}confirm.ts`, { ...process.env, UC_NOPROBES: '1', CONFIRM: args[ci + 1] ?? 'none' }] : [`${here}check.ts`, process.env];
const child = spawn(process.execPath, ['--max-old-space-size=1024', '--experimental-transform-types', '--no-warnings', '--import', `./${here}register.mjs`, script, ...args], { cwd: root, env, stdio: 'inherit' });
const timer = setTimeout(() => {
    console.error(`watchdog: the check still runs after ${secs} s; stopping pid ${child.pid}`);
    child.kill('SIGKILL');
}, secs * 1000);
child.on('exit', (code, signal) => {
    clearTimeout(timer);
    process.exitCode = signal ? 124 : (code ?? 1);
});
