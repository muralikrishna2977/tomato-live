// Runs Vitest from the canonical path. On Windows a shell opened at `c:\` instead of
// `C:\` makes Vitest load twice and fail with "failed to find the runner".
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

const { status } = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...process.argv.slice(2)], {
  cwd: realpathSync.native(process.cwd()), stdio: 'inherit',
});
process.exit(status ?? 1);
