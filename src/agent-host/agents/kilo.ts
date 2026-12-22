import { parseJsonVersion } from '../agent-updates'
import type { AgentDefinition } from '../catalog'

export const KILO: AgentDefinition = {
  id: 'kilo',
  name: 'Kilo Code',
  registryId: 'kilo',
  reportsAccount: true,
  launch: { kind: 'binary', command: 'kilo', args: ['acp'] },
  // Kilo Code runs a folder's plugins and MCP servers at `session/new` (7.8.27).
  protocol: 'acp-folders',
  folderConfigOff: { KILO_DISABLE_PROJECT_CONFIG: '1' },
  install: {
    hint: 'detect.hint.kilo',
    url: 'https://kilo.ai/docs/code-with-ai/platforms/cli',
  },
  // The archive needs no Node.js, so it comes first, then the tap's formula and npm's global
  // install, as https://github.com/Kilo-Org/kilocode lists them.
  installs: {
    archive: {},
    brew: 'Kilo-Org/tap/kilo',
    npm: '@kilocode/cli',
    // Where https://kilo.ai/cli/install puts `kilo` on every platform.
    scriptHome: ['.kilo', 'bin'],
    // Checked on 7.10.0. `--method` names the install script, since `kilo upgrade` asks on a
    // terminal when it cannot tell, and the script always writes to ~/.kilo/bin.
    selfUpdate: ['upgrade', '--method', 'curl'],
    selfUpdateVersion: (version) => ['upgrade', version, '--method', 'curl'],
    selfUpdateScriptOnly: true,
    selfUpdateFailure: /Upgrade failed(?: for \w+(?: \(exit code \d+\))?)?/g,
    // What `kilo upgrade` and the script read: GitHub's latest release may be another product's.
    versionCheck: {
      urls: () => ['https://registry.npmjs.org/@kilocode%2fcli/latest'],
      parse: (body) => parseJsonVersion(body, ['version']),
    },
  },
}
