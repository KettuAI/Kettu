import os from 'node:os'
import path from 'node:path'
import type { AgentDefinition } from '../catalog'
import { getEnv } from '../find-command'
import { isNodeScriptFile, resolveNodeScriptCli, type AdapterCli } from '../installed-cli'

// Pi runs as found, a `.cmd` shim on Windows included: npm installs it as a script, which Kettu
// starts through the shell as it does any other. Its official managed installer links `~/.local/bin/pi`
// into `~/.pi/agent/bin/pi`.
const PI_CLI: AdapterCli = {
  command: 'pi',
  pinsVersion: false,
  // The oldest pi whose RPC mode was checked: it settles its runs, lists a session's entries and
  // names the thinking levels its model takes.
  oldest: '0.81.0',
  installedAt: (env, platform) => {
    if (platform !== 'win32') {
      const home = getEnv(env, 'HOME', platform) ?? os.homedir()
      return [
        path.posix.join(home, '.local', 'bin', 'pi'),
        path.posix.join(home, '.pi', 'agent', 'bin', 'pi'),
      ]
    }
    const profile = getEnv(env, 'USERPROFILE', platform)
    return profile
      ? [
          path.win32.join(profile, '.local', 'bin', 'pi'),
          path.win32.join(profile, '.pi', 'agent', 'bin', 'pi'),
        ]
      : []
  },
  resolve: async (found, platform, files, node) => {
    if (isNodeScriptFile(found)) {
      return resolveNodeScriptCli(found, platform, files, node)
    }
    return { path: found, env: {} }
  },
}

// Only the user's own `pi` runs, in its RPC mode, with a process for each open session; Kettu
// installs nothing beside it.
export const PI: AgentDefinition = {
  id: 'pi',
  limitsReason: 'model-provider-managed',
  name: 'Pi',
  registryId: 'pi-acp',
  protocol: 'pi-rpc',
  launch: { kind: 'binary', command: 'pi', args: ['--mode', 'rpc'] },
  install: {
    hint: 'detect.hint.pi',
    url: 'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/quickstart.md',
  },
  // The npm command the quickstart lists, checked on 2026-11-03. Its installer script asks
  // questions on a terminal, so it is not offered as an install route, though existing managed
  // installs under `~/.pi/agent` (or `~/.local/bin`) are detected and updated via `pi update --self`.
  installs: {
    scriptBin: ['.local', 'bin'],
    scriptHome: ['.pi', 'agent'],
    scriptHomeWin: ['.pi', 'agent'],
    scriptExtraHomes: [['.local', 'bin']],
    selfUpdate: ['update', '--self'],
    npm: '@earendil-works/pi-coding-agent',
    ignoreScripts: true,
  },
  cli: PI_CLI,
  // Kettu's extension declares a core of its tools and leaves the rest to pi's tool_search.
  defersMcpTools: true,
}
