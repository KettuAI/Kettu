// Lists the licenses of the Go modules built into kettu-core on every system in LICENSES.txt, which
// the app's and the daemon's notices hold. Run it when go.mod changes: node native/core/licenses.mjs
// With --check it only says whether the file is up to date.

import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FILE = path.join(HERE, 'LICENSES.txt')
const LICENSE = /^(LICEN[CS]E|COPYING|NOTICE)/i
/**
 * Files about what is not built in: the driver's list of every module it names, tests included, and
 * an extension kettu-core does not load. What the driver does bring has an entry of its own here.
 */
const LEFT_OUT = new Set(['LICENSE-3RD-PARTY.md', 'LICENSE-SQLITE_VEC'])

/** @type {Map<string, string>} */
const modules = new Map()
for (const GOOS of ['darwin', 'linux', 'windows']) {
  const format = '{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}}\t{{.Dir}}{{end}}{{end}}'
  const listed = execFileSync('go', ['list', '-deps', '-f', format, '.'], {
    cwd: HERE,
    encoding: 'utf8',
    env: { ...process.env, GOOS, CGO_ENABLED: '0' },
  })
  for (const line of listed.split('\n').filter(Boolean)) {
    const [name = '', dir = ''] = line.split('\t')
    modules.set(name, dir)
  }
}
// Go's own library is built in as well. Homebrew keeps its license beside the folder Go calls root.
const root = execFileSync('go', ['env', 'GOROOT'], { cwd: HERE, encoding: 'utf8' }).trim()
const homes = [root, path.dirname(root)]
modules.set(
  'Go standard library',
  homes.find((dir) => existsSync(path.join(dir, 'LICENSE'))) ?? root,
)

const text = [...modules]
  .sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([name, dir]) => {
    const driver = name.startsWith('modernc.org/sqlite ')
    const files = readdirSync(dir).filter(
      (file) => LICENSE.test(file) && !/logo/i.test(file) && !(driver && LEFT_OUT.has(file)),
    )
    if (files.length === 0) throw new Error(`${name} has no license file`)
    const texts = files.map((file) => readFileSync(path.join(dir, file), 'utf8').trim())
    return `${name}\n\n${texts.join('\n\n')}\n`
  })
  .join(`\n${'-'.repeat(80)}\n\n`)
  .replaceAll('\r\n', '\n')

if (!process.argv.includes('--check')) {
  writeFileSync(FILE, text)
  console.log(`${modules.size} licenses -> ${FILE}`)
} else if (readFileSync(FILE, 'utf8') !== text) {
  console.error('native/core/LICENSES.txt is out of date: run node native/core/licenses.mjs')
  process.exit(1)
}
