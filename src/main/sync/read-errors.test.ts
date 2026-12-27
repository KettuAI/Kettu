import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeSyncItemId } from '@shared/config-sync'
import type { HostSyncSnapshot } from '@shared/config-sync-bridge'
import type { Platform } from '@shared/platform'
import { USER_COMMANDS_DIR } from '../../agent-host/commands/service'
import type { CustomSkillSyncFsOps } from '../../agent-host/marketplace/skill-sync-files'
import { MarketSkillsService, skillsCatalogFile } from '../../agent-host/marketplace/skills'
import { USER_ROLES_DIR } from '../../agent-host/roles/service'
import { AgentHostSyncBridge } from '../../agent-host/sync-bridge'
import { SettingsStore } from '../settings'
import { InMemorySyncKeyStore } from './crypto'
import {
  DesktopLocalSyncAdapter,
  readMarkdownDir,
  readWorkflowsDir,
  type SyncDirFsOps,
} from './local-adapter'
import { ConfigSyncManager } from './manager'
import { FakeVault } from './testing/fakes'

const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0
const tempDirs: string[] = []
const lockedPaths: Array<{ path: string; mode: number }> = []

afterEach(async () => {
  for (const { path, mode } of lockedPaths.splice(0).reverse()) {
    await chmod(path, mode).catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

function lockPath(targetPath: string, restoreMode: number): Promise<void> {
  lockedPaths.push({ path: targetPath, mode: restoreMode })
  return chmod(targetPath, 0o000)
}

async function unlockPath(targetPath: string, restoreMode: number): Promise<void> {
  await chmod(targetPath, restoreMode)
  const idx = lockedPaths.findIndex((entry) => entry.path === targetPath)
  if (idx >= 0) lockedPaths.splice(idx, 1)
}

type BridgeDeps = ConstructorParameters<typeof AgentHostSyncBridge>[0]

interface SyncDevice {
  dataDir: string
  settings: SettingsStore
  skills: MarketSkillsService
  adapter: DesktopLocalSyncAdapter
  manager: ConfigSyncManager
  setSkillFsOps: (ops: CustomSkillSyncFsOps | undefined) => void
  setDirFsOps: (ops: SyncDirFsOps | undefined) => void
  readHostSnapshot: () => Promise<HostSyncSnapshot>
  commandsDir: string
  rolesDir: string
  workflowsDir: string
}

async function makeDevice(
  deviceId: string,
  shared: { vault: FakeVault; keyStore: InMemorySyncKeyStore; now: () => number },
): Promise<SyncDevice> {
  const dataDir = await mkdtemp(join(tmpdir(), `kettu-read-err-${deviceId}-`))
  tempDirs.push(dataDir)
  const settings = await SettingsStore.load(dataDir)
  const log = () => {}
  const skills = new MarketSkillsService({
    userDataPath: dataDir,
    file: skillsCatalogFile(dataDir, log),
    log,
    platform: process.platform === 'win32' ? 'win32' : ('darwin' as Platform),
    home: dataDir,
    settings: () => settings.get().marketplace.skills,
    agents: () => [],
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: () => Promise.reject(new Error('not used')),
    now: shared.now,
  })

  let skillFsOps: CustomSkillSyncFsOps | undefined
  let dirFsOps: SyncDirFsOps | undefined
  const none = async () => []
  const bridge = new AgentHostSyncBridge({
    plugins: {
      listForSync: none,
      syncUpsert: async () => ({ status: 'skipped' }),
      syncRemove: async () => ({ removed: false }),
    },
    marketSkills: {
      exportCustomSkillsForSync: () => skills.exportCustomSkillsForSync(skillFsOps),
      syncUpsertCustomSkill: skills.syncUpsertCustomSkill.bind(skills),
      syncDeleteCustomSkill: skills.syncDeleteCustomSkill.bind(skills),
      sync: () => skills.sync(),
    },
    bots: {
      exportPersonasForSync: none,
      syncUpsertPersona: async () => ({ status: 'skipped' }),
      syncDeletePersona: async () => false,
    },
    routines: {
      listRawForSync: none,
      syncUpsertTemplate: async () => ({ status: 'skipped' }),
      syncDeleteTemplate: async () => false,
    },
    providers: {
      list: () => [],
      syncUpsertStructure: async () => ({ status: 'skipped' }),
      syncRemoveStructure: async () => false,
    },
    listProjects: () => [],
    partBudgetMs: 10_000,
  } as unknown as BridgeDeps)

  const syncDirFs: SyncDirFsOps = {
    readdir: (dirPath) => (dirFsOps?.readdir ? dirFsOps.readdir(dirPath) : readdir(dirPath)),
    readFile: (filePath, encoding) =>
      dirFsOps?.readFile ? dirFsOps.readFile(filePath, encoding) : readFile(filePath, encoding),
  }

  const adapter = new DesktopLocalSyncAdapter({
    userDataPath: dataDir,
    settings,
    syncDirFs,
    agentHost: {
      readSnapshot: () => bridge.readSnapshot(),
      applyChanges: (request) => bridge.applyChanges(request),
    },
  })

  const manager = new ConfigSyncManager({
    accountId: 'acc',
    deviceId,
    dataDir: join(dataDir, 'sync'),
    keyStore: shared.keyStore,
    backend: shared.vault,
    adapter,
    enabledDomains: ['skills', 'commands-roles', 'workflows'],
    requireExecutableGate: false,
    now: shared.now,
  })

  return {
    dataDir,
    settings,
    skills,
    adapter,
    manager,
    setSkillFsOps: (ops) => {
      skillFsOps = ops
    },
    setDirFsOps: (ops) => {
      dirFsOps = ops
    },
    readHostSnapshot: () => bridge.readSnapshot(),
    commandsDir: join(dataDir, USER_COMMANDS_DIR),
    rolesDir: join(dataDir, USER_ROLES_DIR),
    workflowsDir: join(dataDir, 'workflows'),
  }
}

async function makePair() {
  const keyStore = new InMemorySyncKeyStore()
  await keyStore.saveKey('acc', new Uint8Array(32).fill(9))
  let clock = 1_720_000_000_000 // Match FakeVault tombstone timestamps.
  const shared = { vault: new FakeVault(), keyStore, now: () => (clock += 100) }
  const a = await makeDevice('dev-a', shared)
  const b = await makeDevice('dev-b', shared)
  const settle = async () => {
    for (let round = 0; round < 3; round++) {
      expect((await a.manager.sync()).status).toBe('ok')
      expect((await b.manager.sync()).status).toBe('ok')
    }
  }
  return { a, b, vault: shared.vault, settle }
}

function vaultEntry(vault: FakeVault, domain: string, logicalId: string) {
  const encoded = encodeSyncItemId(logicalId)
  return (
    vault.store.get(encoded) ??
    vault.store.get(logicalId) ??
    [...vault.store.values()].find(
      (entry) =>
        entry.domain === domain && (entry.itemId === encoded || entry.itemId === logicalId),
    )
  )
}

async function fileExists(filePath: string): Promise<boolean> {
  return readFile(filePath, 'utf8')
    .then(() => true)
    .catch((err: NodeJS.ErrnoException) => err.code !== 'ENOENT')
}

describe('readMarkdownDir and readWorkflowsDir error classification (#12421)', () => {
  it('distinguishes ENOENT from EACCES/EPERM/EBUSY for single files and directories', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-dir-read-'))
    tempDirs.push(dir)
    const cmdDir = join(dir, 'commands')
    const wfDir = join(dir, 'workflows')
    await mkdir(cmdDir, { recursive: true })
    await mkdir(wfDir, { recursive: true })
    await writeFile(join(cmdDir, 'ship.md'), 'ship cmd', 'utf8')
    await writeFile(join(cmdDir, 'deploy.md'), 'deploy cmd', 'utf8')
    await writeFile(join(wfDir, 'ship.yaml'), 'name: ship\n', 'utf8')
    await writeFile(join(wfDir, 'ship.yml'), 'name: fallback-yml\n', 'utf8')
    await writeFile(join(wfDir, 'review.yaml'), 'name: review\n', 'utf8')

    // Missing directories (ENOENT) are NOT unavailable.
    expect(await readMarkdownDir(join(dir, 'missing-cmds'), 'command')).toEqual({
      items: [],
      failedItemIds: [],
      unavailable: false,
      warnings: [],
    })
    expect(await readWorkflowsDir(join(dir, 'missing-wfs'), new Set())).toEqual({
      items: [],
      failedItemIds: [],
      unavailable: false,
      warnings: [],
    })

    for (const code of ['EACCES', 'EPERM', 'EBUSY'] as const) {
      // Directory readdir failure marks scope unavailable.
      const unreadableCmdDir = await readMarkdownDir(cmdDir, 'command', {
        readdir: async () => {
          throw errnoError(code)
        },
      })
      expect(unreadableCmdDir.unavailable).toBe(true)
      expect(unreadableCmdDir.items).toEqual([])
      expect(unreadableCmdDir.warnings).toHaveLength(1)

      const unreadableWfDir = await readWorkflowsDir(wfDir, new Set(), {
        readdir: async () => {
          throw errnoError(code)
        },
      })
      expect(unreadableWfDir.unavailable).toBe(true)
      expect(unreadableWfDir.items).toEqual([])
      expect(unreadableWfDir.warnings).toHaveLength(1)

      // Single command file failure records failedItemIds without dropping healthy siblings.
      const failedCmd = await readMarkdownDir(cmdDir, 'command', {
        readFile: async (filePath, encoding) => {
          if (filePath.endsWith('ship.md')) throw errnoError(code)
          return readFile(filePath, encoding)
        },
      })
      expect(failedCmd.unavailable).toBe(false)
      expect(failedCmd.failedItemIds).toEqual(['command:ship'])
      expect(failedCmd.items.map((item) => item.id)).toEqual(['deploy'])

      // Single workflow file failure blocks lower-priority ship.yml fallback and records failedItemIds.
      const failedWf = await readWorkflowsDir(wfDir, new Set(), {
        readFile: async (filePath, encoding) => {
          if (filePath.endsWith('ship.yaml')) throw errnoError(code)
          return readFile(filePath, encoding)
        },
      })
      expect(failedWf.unavailable).toBe(false)
      expect(failedWf.failedItemIds).toEqual(['ship'])
      expect(failedWf.items.map((item) => item.id)).toEqual(['review'])
    }

    // Mid-read ENOENT on ship.md does NOT record a failed item.
    const enoentCmd = await readMarkdownDir(cmdDir, 'command', {
      readFile: async (filePath, encoding) => {
        if (filePath.endsWith('ship.md')) throw errnoError('ENOENT')
        return readFile(filePath, encoding)
      },
    })
    expect(enoentCmd.unavailable).toBe(false)
    expect(enoentCmd.failedItemIds).toEqual([])
    expect(enoentCmd.items.map((item) => item.id)).toEqual(['deploy'])

    // Mid-read ENOENT on ship.yaml falls through to ship.yml cleanly without failing.
    const enoentWf = await readWorkflowsDir(wfDir, new Set(), {
      readFile: async (filePath, encoding) => {
        if (filePath.endsWith('ship.yaml')) throw errnoError('ENOENT')
        return readFile(filePath, encoding)
      },
    })
    expect(enoentWf.unavailable).toBe(false)
    expect(enoentWf.failedItemIds).toEqual([])
    expect(enoentWf.items.find((item) => item.id === 'ship')?.content).toBe('name: fallback-yml\n')
  })
})

describe('custom skills sync read error isolation (#12438)', () => {
  async function seedCustomSkill(device: SyncDevice) {
    const srcDir = join(device.dataDir, 'skill-src', 'my-skill')
    await mkdir(srcDir, { recursive: true })
    await writeFile(
      join(srcDir, 'SKILL.md'),
      '---\nname: my-skill\ndescription: Custom test skill\n---\nInitial body.\n',
      'utf8',
    )
    await writeFile(join(srcDir, 'notes.md'), 'keep me', 'utf8')
    const added = await device.skills.add({ kind: 'local', path: srcDir })
    device.settings.update({
      marketplace: { skills: [...device.settings.get().marketplace.skills, added] },
    })
    return added
  }

  it.skipIf(!CAN_TEST_CHMOD)(
    'marks skills.custom unavailable on EACCES (chmod 000) so peer notes.md is never deleted, while ENOENT deletion still syncs',
    async () => {
      const { a, b, settle } = await makePair()
      const skillA = await seedCustomSkill(a)
      await settle()

      const skillB = b.settings.get().marketplace.skills.find((s) => s.name === 'my-skill')!
      expect(skillB).toBeDefined()
      const notesPathA = join(a.skills.managedSkillDir(skillA), 'notes.md')
      const skillMdPathA = join(a.skills.managedSkillDir(skillA), 'SKILL.md')
      const notesPathB = join(b.skills.managedSkillDir(skillB), 'notes.md')
      const skillMdPathB = join(b.skills.managedSkillDir(skillB), 'SKILL.md')
      expect(await readFile(notesPathB, 'utf8')).toBe('keep me')

      // Update SKILL.md on A and make notes.md unreadable (chmod 000).
      await writeFile(
        skillMdPathA,
        '---\nname: my-skill\ndescription: Custom test skill\n---\nUpdated body.\n',
        'utf8',
      )
      await lockPath(notesPathA, 0o644)

      const snapWhileLocked = await a.readHostSnapshot()
      expect(snapWhileLocked.unavailableScopes).toContain('skills.custom')
      const syncA = await a.manager.sync()
      expect(syncA).toMatchObject({ status: 'ok', deleted: 0 })
      const syncB = await b.manager.sync()
      expect(syncB).toMatchObject({ status: 'ok', deleted: 0 })

      // Peer's notes.md MUST remain intact.
      expect(await readFile(notesPathB, 'utf8')).toBe('keep me')

      // Restore permissions -> SKILL.md update reaches peer while notes.md stays intact.
      await unlockPath(notesPathA, 0o644)
      await settle()
      expect(await readFile(skillMdPathB, 'utf8')).toContain('Updated body.')
      expect(await readFile(notesPathB, 'utf8')).toBe('keep me')

      // Genuine ENOENT deletion of notes.md syncs cleanly to peer.
      await rm(notesPathA)
      await settle()
      expect(await fileExists(notesPathB)).toBe(false)
      expect(await readFile(skillMdPathB, 'utf8')).toContain('Updated body.')
    },
  )

  it('shields custom skills on EPERM without tombstones and still syncs genuine skill deletion', async () => {
    const { a, b, settle } = await makePair()
    const skillA = await seedCustomSkill(a)
    await settle()

    const skillB = b.settings.get().marketplace.skills.find((s) => s.name === 'my-skill')!
    const notesPathA = join(a.skills.managedSkillDir(skillA), 'notes.md')
    const notesPathB = join(b.skills.managedSkillDir(skillB), 'notes.md')
    expect(await readFile(notesPathB, 'utf8')).toBe('keep me')

    a.setSkillFsOps({
      readFile: async (filePath) => {
        if (filePath === notesPathA) throw errnoError('EPERM')
        return readFile(filePath)
      },
    })
    expect((await a.readHostSnapshot()).unavailableScopes).toContain('skills.custom')
    expect(await a.manager.sync()).toMatchObject({ status: 'ok', deleted: 0 })
    expect(await b.manager.sync()).toMatchObject({ status: 'ok', deleted: 0 })
    expect(await readFile(notesPathB, 'utf8')).toBe('keep me')

    // Clear EPERM and genuinely delete the custom skill on A -> deletion syncs to B.
    a.setSkillFsOps(undefined)
    a.settings.update({ marketplace: { skills: [] } })
    await rm(a.skills.managedSkillDir(skillA), { recursive: true, force: true })
    await settle()
    expect(b.settings.get().marketplace.skills.find((s) => s.name === 'my-skill')).toBeUndefined()
    expect(await fileExists(notesPathB)).toBe(false)
  })
})

describe('commands-roles and workflows sync read error isolation (#12421)', () => {
  async function seedFiles(device: SyncDevice) {
    await mkdir(device.commandsDir, { recursive: true })
    await mkdir(device.rolesDir, { recursive: true })
    await mkdir(device.workflowsDir, { recursive: true })
    await writeFile(join(device.commandsDir, 'ship.md'), '# Ship v1\n', 'utf8')
    await writeFile(join(device.commandsDir, 'deploy.md'), '# Deploy v1\n', 'utf8')
    await writeFile(join(device.rolesDir, 'reviewer.md'), '# Reviewer v1\n', 'utf8')
    await writeFile(join(device.rolesDir, 'writer.md'), '# Writer v1\n', 'utf8')
    await writeFile(join(device.workflowsDir, 'ship.yaml'), 'name: ship\nsteps: []\n', 'utf8')
    await writeFile(join(device.workflowsDir, 'review.yaml'), 'name: review\nsteps: []\n', 'utf8')
  }

  it.skipIf(!CAN_TEST_CHMOD)(
    'emits zero delete tombstones for chmod 000 command, role, and workflow files while healthy siblings and ENOENT deletions sync cleanly',
    async () => {
      const { a, b, vault, settle } = await makePair()
      await seedFiles(a)
      await settle()

      const cmdShipA = join(a.commandsDir, 'ship.md')
      const cmdDeployA = join(a.commandsDir, 'deploy.md')
      const roleReviewerA = join(a.rolesDir, 'reviewer.md')
      const wfShipA = join(a.workflowsDir, 'ship.yaml')
      const wfReviewA = join(a.workflowsDir, 'review.yaml')

      const cmdShipB = join(b.commandsDir, 'ship.md')
      const cmdDeployB = join(b.commandsDir, 'deploy.md')
      const roleReviewerB = join(b.rolesDir, 'reviewer.md')
      const wfShipB = join(b.workflowsDir, 'ship.yaml')
      const wfReviewB = join(b.workflowsDir, 'review.yaml')

      expect(await readFile(cmdShipB, 'utf8')).toBe('# Ship v1\n')
      expect(await readFile(roleReviewerB, 'utf8')).toBe('# Reviewer v1\n')
      expect(await readFile(wfShipB, 'utf8')).toBe('name: ship\nsteps: []\n')

      // Lock ship.md, reviewer.md, and ship.yaml (chmod 000) while modifying/deleting healthy siblings.
      await lockPath(cmdShipA, 0o644)
      await lockPath(roleReviewerA, 0o644)
      await lockPath(wfShipA, 0o644)
      await writeFile(cmdDeployA, '# Deploy v2\n', 'utf8')
      await rm(wfReviewA)

      const inputA = await a.adapter.readLocalInput()
      expect(inputA.failedItems).toEqual([
        { domain: 'commands-roles', itemId: 'command:ship' },
        { domain: 'commands-roles', itemId: 'role:reviewer' },
        { domain: 'workflows', itemId: 'ship' },
      ])

      const resA = await a.manager.sync()
      expect(resA).toMatchObject({ status: 'ok', deleted: 1 }) // Only genuinely removed review.yaml!
      expect(vaultEntry(vault, 'commands-roles', 'command:ship')?.deleted).toBe(false)
      expect(vaultEntry(vault, 'commands-roles', 'role:reviewer')?.deleted).toBe(false)
      expect(vaultEntry(vault, 'workflows', 'ship')?.deleted).toBe(false)
      expect(vaultEntry(vault, 'workflows', 'review')?.deleted).toBe(true)

      await b.manager.sync()
      expect(await readFile(cmdShipB, 'utf8')).toBe('# Ship v1\n')
      expect(await readFile(roleReviewerB, 'utf8')).toBe('# Reviewer v1\n')
      expect(await readFile(wfShipB, 'utf8')).toBe('name: ship\nsteps: []\n')
      expect(await readFile(cmdDeployB, 'utf8')).toBe('# Deploy v2\n')
      expect(await fileExists(wfReviewB)).toBe(false)

      // Restore permissions, then genuinely delete (ENOENT) -> deletions propagate cleanly to B.
      await unlockPath(cmdShipA, 0o644)
      await unlockPath(roleReviewerA, 0o644)
      await unlockPath(wfShipA, 0o644)
      await rm(cmdShipA)
      await rm(roleReviewerA)
      await rm(wfShipA)
      await settle()

      expect(vaultEntry(vault, 'commands-roles', 'command:ship')?.deleted).toBe(true)
      expect(vaultEntry(vault, 'commands-roles', 'role:reviewer')?.deleted).toBe(true)
      expect(vaultEntry(vault, 'workflows', 'ship')?.deleted).toBe(true)
      expect(await fileExists(cmdShipB)).toBe(false)
      expect(await fileExists(roleReviewerB)).toBe(false)
      expect(await fileExists(wfShipB)).toBe(false)
    },
  )

  it('emits zero delete tombstones on EPERM/EBUSY file and directory errors and preserves pending remote updates until readable again', async () => {
    const { a, b, vault, settle } = await makePair()
    await seedFiles(a)
    await settle()

    const cmdShipB = join(b.commandsDir, 'ship.md')
    const roleWriterB = join(b.rolesDir, 'writer.md')
    const wfShipB = join(b.workflowsDir, 'ship.yaml')

    // 1. Single-file EPERM on ship.md and EBUSY on ship.yaml on A, while B edits both.
    a.setDirFsOps({
      readFile: async (filePath, encoding) => {
        if (filePath.endsWith('ship.md')) throw errnoError('EPERM')
        if (filePath.endsWith('ship.yaml')) throw errnoError('EBUSY')
        return readFile(filePath, encoding)
      },
    })
    await writeFile(cmdShipB, '# Ship v2 from B\n', 'utf8')
    await writeFile(wfShipB, 'name: ship\nsteps:\n  - id: run\n', 'utf8')
    expect(await b.manager.sync()).toMatchObject({ status: 'ok' })

    const resWhileUnreadable = await a.manager.sync()
    expect(resWhileUnreadable).toMatchObject({ status: 'ok', deleted: 0 })
    expect(vaultEntry(vault, 'commands-roles', 'command:ship')?.deleted).toBe(false)
    expect(vaultEntry(vault, 'workflows', 'ship')?.deleted).toBe(false)
    // Unreadable local files were not overwritten while unreadable.
    expect(await readFile(join(a.commandsDir, 'ship.md'), 'utf8')).toBe('# Ship v1\n')
    expect(await readFile(join(a.workflowsDir, 'ship.yaml'), 'utf8')).toBe(
      'name: ship\nsteps: []\n',
    )

    // Once readability recovers, cursor was held back so B's updates apply cleanly to A.
    a.setDirFsOps(undefined)
    await settle()
    expect(await readFile(join(a.commandsDir, 'ship.md'), 'utf8')).toBe('# Ship v2 from B\n')
    expect(await readFile(join(a.workflowsDir, 'ship.yaml'), 'utf8')).toBe(
      'name: ship\nsteps:\n  - id: run\n',
    )

    // 2. Directory-level readdir EACCES on commandsDir & workflowsDir marks scopes unavailable,
    //    shielding all commands/workflows while rolesDir continues syncing normally.
    a.setDirFsOps({
      readdir: async (dirPath) => {
        if (dirPath === a.commandsDir) throw errnoError('EACCES')
        if (dirPath === a.workflowsDir) throw errnoError('EPERM')
        return readdir(dirPath)
      },
    })
    await rm(join(a.rolesDir, 'writer.md'))

    const dirFailedInput = await a.adapter.readLocalInput()
    expect(dirFailedInput.unavailableScopes).toContain('commandsRoles.commands')
    expect(dirFailedInput.unavailableScopes).toContain('workflows')
    expect(dirFailedInput.unavailableScopes).not.toContain('commandsRoles.roles')

    const resDirUnreadable = await a.manager.sync()
    expect(resDirUnreadable).toMatchObject({ status: 'ok', deleted: 1 }) // Only genuinely deleted writer.md!
    expect(vaultEntry(vault, 'commands-roles', 'command:ship')?.deleted).toBe(false)
    expect(vaultEntry(vault, 'commands-roles', 'command:deploy')?.deleted).toBe(false)
    expect(vaultEntry(vault, 'workflows', 'ship')?.deleted).toBe(false)
    expect(vaultEntry(vault, 'commands-roles', 'role:writer')?.deleted).toBe(true)

    await b.manager.sync()
    expect(await fileExists(cmdShipB)).toBe(true)
    expect(await fileExists(wfShipB)).toBe(true)
    expect(await fileExists(roleWriterB)).toBe(false)

    // 3. Clearing dir error and genuinely deleting commandsDir (ENOENT) syncs deletions cleanly.
    a.setDirFsOps(undefined)
    await rm(a.commandsDir, { recursive: true, force: true })
    await settle()
    expect(await fileExists(cmdShipB)).toBe(false)
    expect(await fileExists(join(b.commandsDir, 'deploy.md'))).toBe(false)
  })
})

describe('dot-prefixed commands, roles, and workflows exclusion (#12422)', () => {
  it('ignores dot-prefixed filenames in readMarkdownDir and readWorkflowsDir while keeping normal names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-dotfiles-'))
    tempDirs.push(dir)
    const cmdDir = join(dir, 'commands')
    const roleDir = join(dir, 'roles')
    const wfDir = join(dir, 'workflows')
    await mkdir(cmdDir, { recursive: true })
    await mkdir(roleDir, { recursive: true })
    await mkdir(wfDir, { recursive: true })

    await writeFile(join(cmdDir, '.ship.md'), 'hidden cmd', 'utf8')
    await writeFile(join(cmdDir, '..double.md'), 'double dot cmd', 'utf8')
    await writeFile(join(cmdDir, '.md'), 'bare dot md', 'utf8')
    await writeFile(join(cmdDir, 'ship.v2.md'), 'normal cmd', 'utf8')
    await writeFile(join(roleDir, '.reviewer.md'), 'hidden role', 'utf8')
    await writeFile(join(roleDir, 'reviewer.md'), 'normal role', 'utf8')
    await writeFile(join(wfDir, '.deploy.yaml'), 'name: hidden\n', 'utf8')
    await writeFile(join(wfDir, '.deploy.yml'), 'name: hidden-yml\n', 'utf8')
    await writeFile(join(wfDir, '.deploy.md'), '# hidden md\n', 'utf8')
    await writeFile(join(wfDir, '.yaml'), 'name: bare\n', 'utf8')
    await writeFile(join(wfDir, 'deploy.v2.yaml'), 'name: deploy-v2\n', 'utf8')

    const cmds = await readMarkdownDir(cmdDir, 'command')
    expect(cmds).toEqual({
      items: [{ id: 'ship.v2', kind: 'command', name: 'ship.v2', content: 'normal cmd' }],
      failedItemIds: [],
      unavailable: false,
      warnings: [],
    })

    const roles = await readMarkdownDir(roleDir, 'role')
    expect(roles).toEqual({
      items: [{ id: 'reviewer', kind: 'role', name: 'reviewer', content: 'normal role' }],
      failedItemIds: [],
      unavailable: false,
      warnings: [],
    })

    const wfs = await readWorkflowsDir(wfDir, new Set())
    expect(wfs).toEqual({
      items: [
        {
          id: 'deploy.v2',
          name: 'deploy.v2',
          content: 'name: deploy-v2\n',
          source: { kind: 'custom' },
        },
      ],
      failedItemIds: [],
      unavailable: false,
      warnings: [],
    })
  })

  it('never exports, renames, or resurrects dot-prefixed command/role/workflow files across devices', async () => {
    const { a, b, vault, settle } = await makePair()
    await mkdir(a.commandsDir, { recursive: true })
    await mkdir(a.rolesDir, { recursive: true })
    await mkdir(a.workflowsDir, { recursive: true })
    await mkdir(b.commandsDir, { recursive: true })

    // Device A has only dot-prefixed files; syncing must not export or rename them on Device B.
    await writeFile(join(a.commandsDir, '.ship.md'), '# hidden ship\n', 'utf8')
    await writeFile(join(a.rolesDir, '.reviewer.md'), '# hidden role\n', 'utf8')
    await writeFile(join(a.workflowsDir, '.deploy.yaml'), 'name: hidden\n', 'utf8')
    await settle()

    expect(
      [...vault.store.values()].filter(
        (entry) => entry.domain === 'commands-roles' || entry.domain === 'workflows',
      ),
    ).toEqual([])
    expect(await readdir(b.commandsDir)).toEqual([])
    expect(await fileExists(join(b.commandsDir, 'ship.md'))).toBe(false)
    expect(await fileExists(join(b.rolesDir, 'reviewer.md'))).toBe(false)
    expect(await fileExists(join(b.workflowsDir, 'deploy.yaml'))).toBe(false)

    // When both devices have local .ship.md and Device A removes it, Device B never pushes or resurrects it.
    await writeFile(join(b.commandsDir, '.ship.md'), '# hidden ship on b\n', 'utf8')
    await settle()
    await rm(join(a.commandsDir, '.ship.md'))
    const afterDeleteA = await a.manager.sync()
    const afterDeleteB = await b.manager.sync()
    expect(afterDeleteA).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
    expect(afterDeleteB).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
    expect(
      [...vault.store.values()].filter(
        (entry) => entry.domain === 'commands-roles' || entry.domain === 'workflows',
      ),
    ).toEqual([])
  })
})
