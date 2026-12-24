// A new plugin's files: the starter in `packages/plugin-api/template`, and the types and test
// harness of the plugin API this Kettu has, which go where npm would put the package. Its texts
// are large, so only the tool that writes them loads this module.

import apiPackage from '../../../packages/plugin-api/package.json?raw'
import apiCapabilities from '../../../packages/plugin-api/capabilities.json?raw'
import apiKettuTools from '../../../packages/plugin-api/kettu-tools.json?raw'
import apiChecks from '../../../packages/plugin-api/checks.mjs?raw'
import apiFiles from '../../../packages/plugin-api/files.d.ts?raw'
import apiTypes from '../../../packages/plugin-api/index.d.ts?raw'
import apiLicense from '../../../packages/plugin-api/LICENSE?raw'
import apiTestingTypes from '../../../packages/plugin-api/testing.d.ts?raw'
import apiTesting from '../../../packages/plugin-api/testing.mjs?raw'
import apiTestingBackground from '../../../packages/plugin-api/testing-background.mjs?raw'
import apiTestingComputer from '../../../packages/plugin-api/testing-computer.mjs?raw'
import apiTestingSessions from '../../../packages/plugin-api/testing-sessions.mjs?raw'
import apiTestingTools from '../../../packages/plugin-api/testing-tools.mjs?raw'
import agents from '../../../packages/plugin-api/template/AGENTS.md?raw'
import jsconfig from '../../../packages/plugin-api/template/jsconfig.json?raw'
import packageJson from '../../../packages/plugin-api/template/package.json?raw'
import manifest from '../../../packages/plugin-api/template/plugin.json?raw'
import readme from '../../../packages/plugin-api/template/README.md?raw'
import script from '../../../packages/plugin-api/template/sh.kettu/main.js?raw'
import testFile from '../../../packages/plugin-api/template/test/plugin.test.mjs?raw'

const API = 'node_modules/@kettuai/plugin-api'

export interface TemplateFile {
  path: string
  text: string
}

/** The plugin API's types and test harness, as the package on npm has them. */
export function apiFilesOf(): TemplateFile[] {
  return [
    { path: `${API}/package.json`, text: apiPackage },
    { path: `${API}/index.d.ts`, text: apiTypes },
    { path: `${API}/files.d.ts`, text: apiFiles },
    { path: `${API}/capabilities.json`, text: apiCapabilities },
    { path: `${API}/kettu-tools.json`, text: apiKettuTools },
    { path: `${API}/checks.mjs`, text: apiChecks },
    { path: `${API}/testing.mjs`, text: apiTesting },
    { path: `${API}/testing-background.mjs`, text: apiTestingBackground },
    { path: `${API}/testing-computer.mjs`, text: apiTestingComputer },
    { path: `${API}/testing-sessions.mjs`, text: apiTestingSessions },
    { path: `${API}/testing-tools.mjs`, text: apiTestingTools },
    { path: `${API}/testing.d.ts`, text: apiTestingTypes },
    { path: `${API}/LICENSE`, text: apiLicense },
  ]
}

/** The starter's own files, for a plugin of this name. */
export function starterFiles(about: { name: string; title: string }): TemplateFile[] {
  const named = (text: string, title = about.title) =>
    text.replaceAll('my-plugin', about.name).replaceAll('My plugin', () => title)
  const inJson = (text: string) => named(text, JSON.stringify(about.title).slice(1, -1))
  return [
    { path: 'plugin.json', text: inJson(manifest) },
    { path: 'sh.kettu/main.js', text: script },
    { path: 'test/plugin.test.mjs', text: testFile },
    { path: 'package.json', text: inJson(packageJson) },
    { path: 'jsconfig.json', text: jsconfig },
    { path: 'AGENTS.md', text: agents },
    { path: 'README.md', text: named(readme) },
  ]
}
