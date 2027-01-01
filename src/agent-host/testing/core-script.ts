import { chmodSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tempFolder } from './temp'

/** What kettu-core says first, in a script that takes its place. */
export const coreHello = (protocol = 1): string =>
  `console.log(JSON.stringify({ service: 'core', type: 'hello', protocol: ${protocol}, version: 'x' }))`

/** A script of a few lines in place of kettu-core. Windows runs none by its first line. */
export async function coreScript(lines: string): Promise<string> {
  const file = path.join(await tempFolder('kettu-core-'), 'core')
  writeFileSync(file, `#!${process.execPath}\n${lines}\n`)
  chmodSync(file, 0o755)
  return file
}

/** One that runs `body` with each `message` it gets; `say` answers. */
export const answeringCore = (body: string): Promise<string> =>
  coreScript(`${coreHello()}
    const say = (message) => console.log(JSON.stringify(message))
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const message = JSON.parse(line)
      ${body}
    })`)
