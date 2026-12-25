import { useMemo, useState, type ReactNode } from 'react'
import { ArrowUpRight01Icon, PlugSocketIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project, ProjectDeclaredMcpServer } from '@shared/agent-host'
import { specRuns, type MarketServer } from '@shared/marketplace'
import {
  declaredSourceFileLabel,
  toggleServerForProject,
  type ProjectManagedMcpItem,
} from '@shared/project-mcp-view'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { useKeptToolText } from '@renderer/features/bots/bot-tools-model'
import { openFileInDefaultApp } from '@renderer/features/files/operations'
import { changeServer } from '@renderer/features/marketplace/actions'
import { keptItemKey } from '@renderer/features/marketplace/model'
import { serverSubject } from '@renderer/features/marketplace/tile-art'
import { ItemTile } from '@renderer/features/marketplace/tiles'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { useLeave } from './leave'
import {
  Folded,
  Group,
  Lead,
  ListCard,
  LoadingRows,
  Nothing,
  Notice,
  Page,
  QuietButton,
  Row,
  TextButton,
} from './parts'
import { usePinnedOrder, type ProjectMcp } from './project-library'

const STACK = 4

export function McpPage({ project, mcp }: { project: Project; mcp: ProjectMcp }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const leave = useLeave()
  const scope = useHostScope()
  const textOf = useKeptToolText()
  const hostId = hostOfPath(project.path)
  const path = hostPath(project.path)
  const { ready, summarize, overview, error, reload } = mcp
  const pinned = usePinnedOrder(ready, () => summarize().managed.map(({ server }) => server.id))
  const summary = useMemo(() => summarize(pinned), [summarize, pinned])
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const [allowing, setAllowing] = useState(false)
  const usable = summary.managed.filter((item) => item.canToggle)
  const off = summary.managed.filter((item) => !item.canToggle)
  const files = [...Map.groupBy(summary.declared, (entry) => entry.filePath).values()]
  const skipped = summary.hasSkippedDeclared || overview?.consentStatus === 'skipped'
  const firstFile = declaredSourceFileLabel(summary.declared[0]?.files ?? [])

  const openSettings = () =>
    leave(() => openMarketplace({ tab: 'installed', subtab: 'mcp', hostId }))
  const openPermissions = () =>
    leave(() => openHostSettingsItem(hostId, 'permissions', 'always-allow-project-config'))

  const flip = async (server: MarketServer, on: boolean) => {
    setBusy((now) => new Set(now).add(server.id))
    try {
      await changeServer(scope, server.id, (now) => toggleServerForProject(now, path, on))
    } finally {
      setBusy((now) => new Set([...now].filter((id) => id !== server.id)))
    }
  }
  const allow = async () => {
    if (!overview) return
    setAllowing(true)
    try {
      await scope.request('projectConfig.allow', { folder: overview.folder })
      reload()
    } catch (failure) {
      toast(errorMessage(failure), undefined, { tone: 'warning' })
    } finally {
      setAllowing(false)
    }
  }

  const text = (server: MarketServer) => textOf({ kind: 'mcp', kept: server })
  const row = (item: ProjectManagedMcpItem, end?: ReactNode) => {
    const { server } = item
    const { title, subject } = text(server)
    const runs = specRuns(server.spec)
    return (
      <Row
        key={server.id}
        tile
        off={!item.active}
        data-project-mcp={server.id}
        title={runs ? `${title} · ${runs}` : title}
        icon={<ItemTile subject={subject} size="compact" />}
        name={
          <button
            type="button"
            className="focus-ring"
            onClick={() =>
              leave(() =>
                openMarketplace({ item: keptItemKey('mcp', server.id), tab: 'installed', hostId }),
              )
            }
          >
            {title}
          </button>
        }
        end={end}
      />
    )
  }

  let body: ReactNode
  if (!ready) body = <LoadingRows />
  else if (summary.managed.length === 0 && summary.declared.length === 0 && !error) {
    return (
      <Page title={t('projectSettings.pages.mcp')}>
        <Nothing
          icon={<Glyph icon={PlugSocketIcon} size={20} />}
          title={t('projectSettings.mcp.none')}
          action={
            <Button type="button" variant="outline" size="md" onClick={openSettings}>
              {t('projectSettings.goAdd')}
            </Button>
          }
        >
          {t('projectSettings.useWhenAdded')}
        </Nothing>
      </Page>
    )
  } else {
    body = (
      <>
        {error && (
          <Notice
            tone="danger"
            title={t('projectSettings.mcp.unread')}
            action={
              <Button type="button" variant="outline" size="md" onClick={reload}>
                {t('common:actions.retry')}
              </Button>
            }
          >
            {error}
          </Notice>
        )}
        {skipped ? (
          <Notice
            title={t('projectSettings.mcp.skippedTitle', { file: firstFile })}
            action={
              <Button
                type="button"
                variant="outline"
                size="md"
                disabled={allowing}
                onClick={() => void allow()}
              >
                {allowing && <Spinner data-icon="inline-start" />}
                {t('projectSettings.mcp.allow')}
              </Button>
            }
          >
            {t('projectSettings.mcp.skippedText')}
          </Notice>
        ) : (
          summary.hasPendingDeclared && (
            <Notice tone="plain" title={t('projectSettings.mcp.pendingTitle', { file: firstFile })}>
              {t('projectSettings.mcp.pendingText')}
            </Notice>
          )
        )}
        {usable.length > 0 && (
          <ListCard>
            {usable.map((item) =>
              row(
                item,
                <>
                  {item.scope === 'only-this' && (
                    <span className="kettu-ps__note">{t('projectSettings.onlyHere')}</span>
                  )}
                  <Switch
                    checked={item.active}
                    disabled={busy.has(item.server.id)}
                    aria-label={text(item.server).title}
                    onCheckedChange={(on) => void flip(item.server, on)}
                  />
                </>,
              ),
            )}
          </ListCard>
        )}
        {files.map((entries) => (
          <DeclaredFile
            key={entries[0]!.filePath}
            entries={entries}
            onPermissions={openPermissions}
          />
        ))}
        {off.length > 0 && (
          <div className="kettu-ps__group">
            <Folded
              tile
              label={t('projectSettings.mcp.offEverywhere')}
              count={off.length}
              preview={
                <span className="kettu-ps__stack" aria-hidden>
                  {off.slice(0, STACK).map(({ server }) => (
                    <ItemTile key={server.id} subject={text(server).subject} size="small" />
                  ))}
                </span>
              }
            >
              {off.map((item) =>
                row(
                  item,
                  item.pluginDisabled && (
                    <span className="kettu-ps__note">{t('projectSettings.pluginOff')}</span>
                  ),
                ),
              )}
            </Folded>
          </div>
        )}
      </>
    )
  }

  return (
    <Page
      title={t('projectSettings.pages.mcp')}
      action={
        <QuietButton onClick={openSettings}>
          {t('projectSettings.mcp.settings')}
          <Glyph icon={ArrowUpRight01Icon} size={14} />
        </QuietButton>
      }
    >
      <Lead>{t('projectSettings.mcp.lead')}</Lead>
      {body}
    </Page>
  )
}

/** The servers one of the project's own files declares, which only that file changes. */
function DeclaredFile({
  entries,
  onPermissions,
}: {
  entries: readonly ProjectDeclaredMcpServer[]
  onPermissions: () => void
}) {
  const { t } = useTranslation('sidebar')
  const scope = useHostScope()
  const { filePath, files } = entries[0]!
  const file = declaredSourceFileLabel(files)
  const opens = scope.hostId === null && !isWeb
  const open = () => {
    if (opens) return openFileInDefaultApp(filePath)
    void scope.api.showItem(filePath).catch((error: unknown) => {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    })
  }
  return (
    <Group
      title={t('projectSettings.from', { source: file })}
      actions={
        <>
          <TextButton onClick={onPermissions}>{t('projectSettings.mcp.permissions')}</TextButton>
          <TextButton title={filePath} onClick={open}>
            {t(opens ? 'projectSettings.openFile' : 'projectSettings.copyPath')}
          </TextButton>
        </>
      }
    >
      <ListCard>
        {entries.map((entry) => (
          <Row
            key={entry.name}
            tile
            off={entry.consent !== 'allowed'}
            data-project-mcp-declared={entry.name}
            title={entry.target || entry.name}
            icon={
              <ItemTile
                subject={serverSubject({ id: entry.name, name: entry.name, brand: null })}
                size="compact"
              />
            }
            name={entry.name}
            end={
              <span className="kettu-ps__note">
                {t(`projectSettings.mcp.consent.${entry.consent}`)}
              </span>
            }
          />
        ))}
      </ListCard>
    </Group>
  )
}
