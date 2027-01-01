// Runs the usage tests with kettu-core doing the work, from out/core-tests: `pnpm test:core`.

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'

const result = spawnSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run', 'src/agent-host/usage', ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    env: { ...process.env, KETTU_TEST_CORE: path.resolve('out', 'core-tests') },
  },
)
process.exit(result.status ?? 1)
