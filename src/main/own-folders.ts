import { mkdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { USER_COMMANDS_DIR } from '../agent-host/commands/service'
import { USER_ROLES_DIR } from '../agent-host/roles/service'

/**
 * Makes `target` when it is a folder of the user's own commands or roles, which otherwise comes
 * with the first file saved in it: the file manager shows nothing for a path that is not there.
 */
export async function withOwnFolder(target: string, userData: string): Promise<string> {
  const own = [USER_COMMANDS_DIR, USER_ROLES_DIR].some(
    (folder) => relative(join(userData, folder), target) === '',
  )
  if (own) await mkdir(target, { recursive: true })
  return target
}
