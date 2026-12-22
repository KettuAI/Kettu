// @ts-check
// Keeps source files from growing without end: a file may have LIMIT lines, and the larger ones are
// listed in file-size.json with the most each may have, numbers that only go down. Exits 1 when a
// file is over. `--update` lowers the numbers to what the files have now and never raises them.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const LIST = fileURLToPath(new URL('./file-size.json', import.meta.url))
const LIMIT = 2000
const DIRS = ['src', 'tools']
const SOURCE = /\.(?:[cm]?[jt]sx?|css)$/
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/

/**
 * @param {string} dir
 * @returns {string[]}
 */
function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return []
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return sources(full)
    return SOURCE.test(entry.name) && !TEST.test(entry.name) ? [full] : []
  })
}

const lines = new Map(
  DIRS.flatMap((dir) => sources(join(ROOT, dir))).map((file) => [
    relative(ROOT, file).split(sep).join('/'),
    readFileSync(file, 'utf8').split('\n').length - 1,
  ]),
)
/** @type {Record<string, number>} */
const caps = JSON.parse(readFileSync(LIST, 'utf8'))

/** A little room above what a file has, so that a small fix in it still fits. */
const roomFor = (/** @type {number} */ count) =>
  Math.ceil((count + Math.max(50, count / 100)) / 50) * 50

if (process.argv.includes('--update')) {
  const next = Object.entries(caps).flatMap(([file, cap]) => {
    const count = lines.get(file) ?? 0
    return count > LIMIT ? [[file, Math.min(cap, roomFor(count))]] : []
  })
  writeFileSync(LIST, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`)
  process.exit(0)
}

const gone = Object.keys(caps).filter((file) => !lines.has(file))
const over = [...lines].filter(([file, count]) => count > (caps[file] ?? LIMIT))
for (const file of gone) {
  console.error(`${file} is in tools/lint/file-size.json but not in the repository: take it out.`)
}
for (const [file, count] of over) {
  console.error(`${file} has ${count} lines, more than its ${caps[file] ?? LIMIT}.`)
}
if (over.length > 0) {
  console.error('Put the new code in a module of its own instead of raising the number.')
}
if (gone.length + over.length > 0) process.exit(1)
