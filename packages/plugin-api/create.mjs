#!/usr/bin/env node
// Starts a Kettu plugin in a new folder from `template/`: node create.mjs <folder> [name]
// The app's create_plugin tool writes the same files.
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const [folder, given] = process.argv.slice(2)
const name = given ?? path.basename(path.resolve(folder ?? '.')).toLowerCase()

if (!folder || !NAME.test(name) || name.length > 64) {
  console.error('Usage: create-kettu-plugin <folder> [name]')
  console.error('The name has small letters, digits and single hyphens, such as my-plugin.')
  process.exit(1)
}
const root = path.resolve(folder)
await mkdir(root, { recursive: true })
if ((await readdir(root)).length > 0) {
  console.error(`${root} is not empty.`)
  process.exit(1)
}

const title = name.charAt(0).toUpperCase() + name.slice(1).replaceAll('-', ' ')
await cp(path.join(import.meta.dirname, 'template'), root, { recursive: true })
for (const file of ['plugin.json', 'package.json', 'README.md']) {
  const text = await readFile(path.join(root, file), 'utf8')
  const named = text.replaceAll('my-plugin', name).replaceAll('My plugin', title)
  await writeFile(path.join(root, file), named)
}
console.log(`Made the plugin ${name} in ${root}. AGENTS.md there says what to do next.`)
