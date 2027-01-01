// Runs the tests of usage, file lists, search and terminals with kettu-core doing the work, from out/core-tests:
// `pnpm test:core`.

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'

const result = spawnSync(
  process.execPath,
  [
    'node_modules/vitest/vitest.mjs',
    'run',
    'src/agent-host/usage',
    'src/agent-host/files.test.ts',
    'src/agent-host/files/',
    'src/agent-host/core/',
    'src/agent-host/search/core-search.test.ts',
    'src/agent-host/threads/store.test.ts',
    'src/agent-host/sessions/bot-work-search.test.ts',
    'src/main/core-terminal.test.ts',
    'src/daemon/core-terminals.test.ts',
    ...process.argv.slice(2),
  ],
  {
    stdio: 'inherit',
    env: { ...process.env, KETTU_TEST_CORE: path.resolve('out', 'core-tests') },
  },
)
process.exit(result.status ?? 1)
