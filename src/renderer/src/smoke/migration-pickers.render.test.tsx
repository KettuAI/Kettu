import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { ImportBotDialog } from '@renderer/features/migration/import-bot-dialog'
import { OfflinePackageRow, WorkbenchRow } from '@renderer/features/settings/migration-rows'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
import { answerHostPath, usePathRequest } from '@renderer/web/host-path-request'
import { mountGuard, seedStores, settle } from './fixtures'

const REMOTE = 'studio'

const bridge = window.kettu as unknown as Record<string, unknown>
const chooseMigrationFolder = vi.fn<() => Promise<string | null>>()
const chooseMigrationPackage = vi.fn<() => Promise<string | null>>()

let guard: ReturnType<typeof mountGuard>

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  chooseMigrationFolder.mockResolvedValue(null)
  chooseMigrationPackage.mockResolvedValue(null)
  bridge['dialogs'] = { chooseMigrationFolder, chooseMigrationPackage }
  guard = mountGuard()
})

afterEach(() => {
  answerHostPath(null)
  cleanup()
  guard.restore()
  delete bridge['dialogs']
  vi.resetAllMocks()
})

const workbench = (hostId: string | null): ReactElement => (
  <WorkbenchRow
    source="paseo"
    hostId={hostId}
    detected={false}
    isPrimary={false}
    availability="available"
    description=""
  />
)
const importBot = (hostId: string | null): ReactElement => (
  <ImportBotDialog open hostId={hostId} disableAutoScan onClose={() => {}} />
)

async function press(view: ReactElement, ...labels: string[]): Promise<void> {
  render(view, guard.rootOptions)
  await settle()
  for (const label of labels) {
    fireEvent.click(within(document.body).getByText(label))
    await settle()
  }
  guard.expectNoCrash(labels.join(' > '))
}

describe('the pickers of a migration', () => {
  it.each([
    [
      'a workbench folder',
      () => press(workbench(REMOTE), i18n.t('settings:migration.chooseFolderButton')),
      'folder',
    ],
    [
      'an offline archive',
      () =>
        press(
          <OfflinePackageRow hostId={REMOTE} />,
          i18n.t('settings:migration.offline.chooseFileButton'),
          i18n.t('settings:migration.offline.chooseArchiveItem'),
        ),
      'file',
    ],
    [
      'an offline folder',
      () =>
        press(
          <OfflinePackageRow hostId={REMOTE} />,
          i18n.t('settings:migration.offline.chooseFileButton'),
          i18n.t('settings:migration.offline.chooseFolderItem'),
        ),
      'folder',
    ],
    [
      'a Bot export',
      () => press(importBot(REMOTE), i18n.t('bots:importDialog.zipCardTitle')),
      'file',
    ],
    [
      'a Bot folder',
      () => press(importBot(REMOTE), i18n.t('bots:importDialog.folderCardTitle')),
      'folder',
    ],
  ] as const)('asks for %s on the other computer it is for', async (_name, open, purpose) => {
    await open()
    await waitFor(() => expect(usePathRequest.getState().asked).not.toBeNull())
    expect(usePathRequest.getState().asked).toMatchObject({ purpose, on: { hostId: REMOTE } })
    expect(chooseMigrationFolder).not.toHaveBeenCalled()
    expect(chooseMigrationPackage).not.toHaveBeenCalled()
  })

  it("keeps the system's dialogs for this computer", async () => {
    await press(workbench(null), i18n.t('settings:migration.chooseFolderButton'))
    expect(chooseMigrationFolder).toHaveBeenCalledOnce()
    cleanup()
    await press(importBot(null), i18n.t('bots:importDialog.zipCardTitle'))
    expect(chooseMigrationPackage).toHaveBeenCalledWith('file')
    expect(usePathRequest.getState().asked).toBeNull()
  })
})
