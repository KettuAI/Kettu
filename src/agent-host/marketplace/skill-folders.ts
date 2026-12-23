// The folders of the skills Kettu keeps, on disk: writing the files of one that came with a sync, and
// settling what a crash left of a change that was moving them.

import { mkdir, readdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HostError } from '../errors'
import { t } from '../i18n'
import { moveIntoEmpty, placeState, recoverFolders, replacedName } from '../replace-folder'

/** Writes a synced skill's files as the new folder `dir`, and nothing outside it. */
export async function writeSyncedFiles(
  dir: string,
  files: readonly { path: string; data: Buffer }[],
): Promise<void> {
  await mkdir(dir, { recursive: true })
  const root = await realpath(dir)
  for (const file of files) {
    const target = path.resolve(root, ...file.path.split('/'))
    const outside = (): HostError =>
      new HostError('invalid_params', t('marketSkills.outside', { path: file.path }))
    if (!target.startsWith(root + path.sep)) throw outside()
    await mkdir(path.dirname(target), { recursive: true })
    const parent = await realpath(path.dirname(target))
    if (parent !== root && !parent.startsWith(root + path.sep)) throw outside()
    await writeFile(target, file.data, { mode: 0o644 })
  }
}

/**
 * Puts back the folders of kept skills that a change was moving when the host stopped, and removes
 * the old copies of those that are in place.
 */
export async function recoverSkillFolders(
  store: string,
  rollbackStore: string,
  skills: readonly { id: string; dir: string; version: string | null }[],
  rollbacks: Readonly<Record<string, { previous: { version: string | null } }>>,
): Promise<void> {
  const kept = new Set(skills.map((skill) => skill.dir))
  await recoverFolders(store, (name) => kept.has(name))
  const backups = await readdir(rollbackStore).catch((): string[] => [])
  for (const { id, dir, version } of skills) {
    if (!backups.includes(dir)) continue
    const target = path.join(store, dir)
    if ((await placeState(target)) !== 'empty') continue
    // An update moves the skill to where its backup goes. That is what is there when no other
    // version is recorded, or when the backup before is still aside.
    const recorded = rollbacks[id]
    const aside = backups.some((name) => replacedName(name) === dir)
    if (recorded && recorded.previous.version !== version && !aside) continue
    const backup = path.join(rollbackStore, dir)
    if ((await placeState(backup)) === 'folder') await moveIntoEmpty(backup, target)
  }
  await recoverFolders(rollbackStore)
}
