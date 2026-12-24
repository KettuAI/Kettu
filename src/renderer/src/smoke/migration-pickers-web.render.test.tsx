import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ReactElement } from 'react'
import type { HostLink } from '@shared/remote/link'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { WebSettings } from '@renderer/web/settings'

// The page reads its client once, when its modules load, so each is imported after this is set.
const page = window.kettu as unknown as Record<string, unknown>

async function load() {
  page['client'] = 'web'
  page['platform'] = 'darwin'
  // The web build defines these.
  Object.assign(globalThis, {
    __KETTU_HOSTED__: false,
    __KETTU_ACCOUNT_URL__: '',
    __KETTU_RELAY_URL__: '',
    __KETTU_REGION_KEYS__: '',
  })
  const { webApi } = await import('@renderer/web/api')
  const quiet = () => () => {}
  const link = {
    state: { kind: 'connecting' },
    request: () => Promise.resolve(null),
    onState: quiet,
    onMessage: quiet,
    onAdminEvent: quiet,
    onHostEvent: quiet,
    onTerminalEvent: quiet,
  } as unknown as HostLink
  const settings = {
    current: () => DEFAULT_SETTINGS,
    onChanged: quiet,
    takeHost: () => {},
  } as unknown as WebSettings
  const api = webApi(link, settings, {
    id: 'host-1',
    address: null,
    known: { name: 'Studio', deviceName: 'Chrome' },
    forget: () => Promise.resolve(),
    storage: null,
  })
  page['dialogs'] = api.dialogs
  page['hostPlatform'] = () => 'linux'
  return {
    fixtures: await import('./fixtures'),
    rows: await import('@renderer/features/settings/migration-rows'),
    bot: await import('@renderer/features/migration/import-bot-dialog'),
    path: await import('@renderer/web/host-path-request'),
    lang: await import('@renderer/lib/i18n'),
  }
}

let app: Awaited<ReturnType<typeof load>>
let guard: ReturnType<typeof app.fixtures.mountGuard>

beforeAll(async () => {
  app = await load()
}, 60_000)
beforeEach(() => {
  app.lang.applyLanguage('en')
  app.fixtures.seedStores()
  guard = app.fixtures.mountGuard()
})
afterEach(() => {
  app.path.answerHostPath(null)
  cleanup()
  guard.restore()
})

async function asked(view: ReactElement, ...labels: string[]) {
  render(view, guard.rootOptions)
  await app.fixtures.settle()
  for (const label of labels) {
    fireEvent.click(within(document.body).getByText(label))
    await app.fixtures.settle()
  }
  guard.expectNoCrash(labels.join(' > '))
  return app.path.usePathRequest.getState().asked?.purpose
}

describe('the pickers of a migration in the web client', () => {
  it('offers a file and a folder for an offline package', async () => {
    const { OfflinePackageRow } = app.rows
    const t = (key: 'chooseFileButton' | 'chooseArchiveItem' | 'chooseFolderItem') =>
      app.lang.i18n.t(`settings:migration.offline.${key}`)
    const row = <OfflinePackageRow hostId={null} />
    expect(await asked(row, t('chooseFileButton'), t('chooseArchiveItem'))).toBe('file')
    app.path.answerHostPath(null)
    cleanup()
    expect(await asked(row, t('chooseFileButton'), t('chooseFolderItem'))).toBe('folder')
  })

  it('asks for a file for a Bot export and a folder for a Bot folder', async () => {
    const { ImportBotDialog } = app.bot
    const dialog = <ImportBotDialog open hostId={null} disableAutoScan onClose={() => {}} />
    expect(await asked(dialog, app.lang.i18n.t('bots:importDialog.zipCardTitle'))).toBe('file')
    app.path.answerHostPath(null)
    cleanup()
    expect(await asked(dialog, app.lang.i18n.t('bots:importDialog.folderCardTitle'))).toBe('folder')
  })

  it("asks for another tool's folder as a folder", async () => {
    const { WorkbenchRow } = app.rows
    const row = (
      <WorkbenchRow
        source="paseo"
        hostId={null}
        detected={false}
        isPrimary={false}
        availability="available"
        description=""
      />
    )
    expect(await asked(row, app.lang.i18n.t('settings:migration.chooseFolderButton'))).toBe(
      'folder',
    )
  })
})
