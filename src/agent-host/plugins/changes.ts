// Which skills, commands, roles and workflows a package would add to the plugin in place, or change:
// compared by what their files hold, since a name says nothing about that.

import { createHash } from 'node:crypto'
import type { PluginContents } from '@shared/plugins'
import type { PackageFile, PluginPackage } from './package'

const KINDS = [
  ['skill', 'skills'],
  ['command', 'commands'],
  ['role', 'roles'],
  ['workflow', 'workflows'],
] as const

type Items = Pick<PluginContents, (typeof KINDS)[number][1]>

/** An item that is new or no longer what it was. */
export interface ChangedItem {
  kind: (typeof KINDS)[number][0]
  name: string
}

/**
 * What the files of an item hold. A skill is listed by its folder, `skills/<name>`; any other item
 * by its one file, or by the file that defines it in a folder of its own, one level deeper.
 */
function heldBy(files: readonly PackageFile[], at: string): string {
  const depth = at.split('/').length
  const folder = depth === 2 ? `${at}/` : depth > 3 ? at.slice(0, at.lastIndexOf('/') + 1) : null
  const held = files
    .filter((file) => (folder === null ? file.path === at : file.path.startsWith(folder)))
    .map((file) => {
      const name = folder === null ? '' : file.path.slice(folder.length)
      const digest = createHash('sha256').update(file.data).digest('hex')
      return JSON.stringify([name, (file.mode & 0o111) !== 0, digest])
    })
  return held.sort().join('\n')
}

/** The items of `after` that `before` does not hold as they are; all of them without a `before`. */
export function changedItems(
  before: { contents: Items; files: readonly PackageFile[] } | null,
  after: { contents: Items; files: PluginPackage['files'] },
): ChangedItem[] {
  return KINDS.flatMap(([kind, list]) =>
    after.contents[list].flatMap((item) => {
      const was = before?.contents[list].find((other) => other.name === item.name)
      const same =
        was !== undefined && heldBy(before!.files, was.path) === heldBy(after.files, item.path)
      return same ? [] : [{ kind, name: item.name }]
    }),
  )
}
