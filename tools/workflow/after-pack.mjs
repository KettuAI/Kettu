// @ts-check
// electron-builder's afterPack hook: what is done to the packed app before it is signed and put in
// its installer. All of it is for Windows.

import { keepCompiledCode } from './win-compiled-code.mjs'
import { namePackedPrograms } from './win-program-info.mjs'

/** @param {Parameters<typeof namePackedPrograms>[0] & Parameters<typeof keepCompiledCode>[0]} context */
export default async function afterPack(context) {
  await namePackedPrograms(context)
  await keepCompiledCode(context)
}
