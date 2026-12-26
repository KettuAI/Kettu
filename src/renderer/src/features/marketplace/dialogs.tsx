// The Marketplace's dialogs over something that is here already: a server's values, the agents a
// plugin's tools go to, an MCP server's removal, and the question before a step that takes
// something away.

import { useState, type FormEvent, type ReactNode } from 'react'
import { GlobeIcon, LockKeyIcon, Robot01Icon, UserMultipleIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { specInputs, type MarketServer } from '@shared/marketplace'
import { groupMcpInputs } from '@shared/marketplace-item'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import type { ProtectedSurfaceKind } from '@renderer/lib/protected-surface-core'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostName } from '@renderer/stores/window-host'
import { uninstallServer, type AgentChoice } from './actions'
import { useBotRow } from './bots-here'
import { useChoosableAgents } from './hooks'
import { LeaveDialog } from './leave-dialog'
import {
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayChoice } from './market-ui'
import { useHereWord } from './market-numbers'
import { catalogEntry, oauthFlow } from './model'
import { useMarketplaceScopeInfo } from './multi-host'
import { setPluginToolAgents } from './plugin-actions'
import { ServerInputs } from './server-inputs'
import { serverSubject } from './tile-art'
import { ItemTile } from './tiles'
import type { RemovedRow } from './uninstall-parts'

/** The tile of a kept server, with its company's mark where the catalog knows it. */
export function KeptServerTile({ server }: { server: MarketServer }) {
  const entry = catalogEntry(useHostScope(), server.id)
  return (
    <ItemTile
      subject={serverSubject({
        id: server.id,
        name: server.title,
        brand: entry?.brand ?? null,
        spec: server.spec,
        official: entry?.official ?? false,
      })}
    />
  )
}

/** The kind of the thing a dialog is about, and its computer where there are several. */
function useKindLine(): (kind: string) => string {
  const { hostId } = useHostScope()
  const { hasMultipleComputers } = useMarketplaceScopeInfo()
  const hostName = useHostName()
  return (kind) =>
    hasMultipleComputers || hostId !== null ? `${kind} · ${hostName(hostId)}` : kind
}

/** New values for a server's inputs: one typed replaces its value, Clear removes it. */
export function KeysDialog({
  server,
  open,
  onOpenChange,
}: {
  server: MarketServer
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <MarketDialog surface="secret-entry" width="small" open={open} onOpenChange={onOpenChange}>
      <KeysForm server={server} onDone={() => onOpenChange(false)} />
    </MarketDialog>
  )
}

function KeysForm({ server, onDone }: { server: MarketServer; onDone: () => void }) {
  const { t } = useTranslation('marketplace')
  const kindLine = useKindLine()
  const { useMarketplaceStore } = useHostScope()
  const set = useMarketplaceStore((s) => s.keys?.[server.id] ?? null)
  const { more } = groupMcpInputs(server.id, server.spec)
  const [values, setValues] = useState<Record<string, string | null>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const isSet = (name: string) => set?.includes(name) === true && values[name] !== null
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const changes = Object.entries(values)
      .map(([name, value]) => [name, value === null ? null : value.trim()] as const)
      .filter(([, value]) => value !== '')
    if (changes.length === 0) return onDone()
    setBusy(true)
    setError(null)
    try {
      await useMarketplaceStore
        .getState()
        .setKeys({ serverId: server.id, values: Object.fromEntries(changes) })
      toast(t('toast.keysSaved', { name: server.title }), undefined, { tone: 'success' })
      onDone()
    } catch (failure) {
      setError(t('dialogs.keys.failed', { error: errorMessage(failure) }))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <MarketDialogHead
        tile={<KeptServerTile server={server} />}
        title={t('dialogs.keys.title', { name: server.title })}
        line={kindLine(t('kind.mcp'))}
      />
      <MarketDialogBody>
        <ServerInputs
          server={server}
          values={values}
          openMore={more.some((input) => isSet(input.name))}
          placeholder={(name) =>
            t(
              values[name] === null
                ? 'dialogs.keys.cleared'
                : isSet(name)
                  ? 'dialogs.keys.replace'
                  : 'dialogs.keys.notSet',
            )
          }
          end={(name) =>
            isSet(name) && !values[name] ? (
              <button
                type="button"
                className="mkt-act"
                onClick={() => setValues((all) => ({ ...all, [name]: null }))}
              >
                {t('dialogs.keys.clear')}
              </button>
            ) : null
          }
          onChange={(name, value) => setValues((all) => ({ ...all, [name]: value }))}
        />
        <p>{t('dialogs.keys.description')}</p>
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onDone}>{t('market.do.cancel')}</MarketButton>
        <MarketButton look="main" type="submit" busy={busy}>
          {t('market.do.save')}
        </MarketButton>
      </MarketDialogFoot>
    </form>
  )
}

/** Which agents a plugin's tools go to on Kettu's MCP service. */
export function PluginToolAgentsDialog({
  plugin,
  name,
  open,
  onOpenChange,
}: {
  plugin: InstalledKettuPlugin
  name: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const scope = useHostScope()
  return (
    <MarketDialog width="small" open={open} onOpenChange={onOpenChange}>
      <AgentsForm
        name={name}
        value={plugin.toolAgents ?? 'all'}
        save={(agents) => setPluginToolAgents(scope, plugin, agents)}
        onDone={() => onOpenChange(false)}
      />
    </MarketDialog>
  )
}

function AgentsForm({
  name,
  value,
  save,
  onDone,
}: {
  name: string
  value: AgentChoice
  save: (agents: AgentChoice) => Promise<boolean>
  onDone: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const all = useChoosableAgents()
  const [agents, setAgents] = useState<AgentChoice>(value)
  const [busy, setBusy] = useState(false)
  const picked = agents === 'all' ? [] : agents
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        setBusy(true)
        // The choices stay when they could not be saved; the action already said why.
        void save(agents)
          .then((saved) => {
            if (saved) onDone()
          })
          .finally(() => setBusy(false))
      }}
    >
      <MarketDialogHead
        tile={<GlyphTile icon={UserMultipleIcon} />}
        title={t('dialogs.agents.title', { name })}
        line={t('dialogs.agents.descriptionTools')}
      />
      <MarketDialogBody>
        <Tray className="mkt-lines--scroll">
          <TrayChoice
            many
            on={agents === 'all'}
            title={t('market.item.allAgents')}
            onSelect={() => setAgents('all')}
          />
          {all.map((agent) => {
            const on = picked.includes(agent.id)
            return (
              <TrayChoice
                key={agent.id}
                many
                on={on}
                title={
                  <span className="mkt-named">
                    <AgentMark agent={agent.id} size={15} hostId={hostId} dot={null} />
                    {agent.name}
                  </span>
                }
                onSelect={() => {
                  const next = on ? picked.filter((id) => id !== agent.id) : [...picked, agent.id]
                  setAgents(next.length > 0 ? next : 'all')
                }}
              />
            )
          })}
        </Tray>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onDone}>{t('market.do.cancel')}</MarketButton>
        <MarketButton look="main" type="submit" busy={busy}>
          {t('market.do.save')}
        </MarketButton>
      </MarketDialogFoot>
    </form>
  )
}

/** Before a server goes: what goes with it, the Bots that lose it, and that it can come back. */
export function UninstallDialog({
  server,
  open,
  onOpenChange,
  onUninstalled,
}: {
  server: MarketServer
  open: boolean
  onOpenChange: (open: boolean) => void
  onUninstalled?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const here = useHereWord()
  const kindLine = useKindLine()
  const bots = useBotRow('mcp', server)
  const far = server.spec.type === 'http'
  const rows: RemovedRow[] = [
    ...(oauthFlow(server.spec)
      ? [
          {
            key: 'token',
            icon: LockKeyIcon,
            title: t('market.leave.signIn'),
            note: t('market.leave.signInAgain'),
          },
        ]
      : specInputs(server.spec).length > 0
        ? [
            {
              key: 'keys',
              icon: LockKeyIcon,
              title: t('get.uninstall.serverKeys'),
              note: t('get.uninstall.serverKeysNote'),
            },
          ]
        : []),
    // A local one is a command: there is no copy of it that Kettu keeps.
    {
      key: 'address',
      icon: GlobeIcon,
      title: t(far ? 'market.leave.address' : 'market.leave.command'),
      note: far ? t('market.leave.addressLine', { computer: here }) : undefined,
    },
    ...bots.map((row) => ({ ...row, icon: Robot01Icon })),
  ]
  return (
    <LeaveDialog
      open={open}
      onOpenChange={onOpenChange}
      tile={<KeptServerTile server={server} />}
      name={server.title}
      kindLabel={kindLine(t('kind.mcp'))}
      far={far}
      rows={rows}
      action={async () => {
        await uninstallServer(scope, server.id)
        onUninstalled?.()
      }}
    />
  )
}

/** The one question before a step; it closes at once, and what fails after says so in a toast. */
export function ConfirmDialog({
  open,
  onOpenChange,
  tile,
  icon,
  title,
  body,
  sub,
  note,
  confirm,
  variant = 'destructive',
  surface = 'confirm',
  action,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The tile of the thing it is about. */
  tile?: ReactNode
  /** What the question is about, where it is about no one thing. */
  icon?: IconSvgElement
  title: string
  body: ReactNode
  /** The line under the title. */
  sub?: ReactNode
  note?: ReactNode
  confirm: string
  variant?: 'destructive' | 'default'
  surface?: ProtectedSurfaceKind
  action: () => Promise<void>
}) {
  const { t } = useTranslation('marketplace')
  const run = async () => {
    onOpenChange(false)
    try {
      await action()
    } catch (failure) {
      toast(t('dialogs.failed', { error: errorMessage(failure) }), undefined, { tone: 'warning' })
    }
  }
  return (
    <MarketDialog surface={surface} width="small" open={open} onOpenChange={onOpenChange}>
      <MarketDialogHead
        tile={tile ?? (icon && <GlyphTile icon={icon} />)}
        title={title}
        line={sub}
      />
      <MarketDialogBody>
        {typeof body === 'string' ? <p>{body}</p> : body}
        {note}
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={() => onOpenChange(false)}>{t('market.do.cancel')}</MarketButton>
        <MarketButton
          look={variant === 'destructive' ? 'danger' : 'main'}
          onClick={() => void run()}
        >
          {confirm}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}
