// What agents can do with Kettu itself: one row for each part, with its switch, that opens to its
// tools. Under Installed's own filter it also says which agents have them, how much context they
// take, and which other apps may use them.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  ArtificialIntelligence04Icon,
  Brain01Icon,
  BrowserIcon,
  Clock01Icon,
  CommandLineIcon,
  ComputerTerminal01Icon,
  Cursor01Icon,
  File02Icon,
  Flag01Icon,
  Flowchart01Icon,
  Message01Icon,
  Note01Icon,
  PlugSocketIcon,
  PuzzleIcon,
  Settings02Icon,
  Share01Icon,
  SmartPhone01Icon,
  SparklesIcon,
  Store01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { McpToolGroup, McpToolSummary } from '@shared/agent-host'
import { resolveExternalMcpSettings, type ExternalMcpStatus } from '@shared/external-mcp'
import {
  BUILTIN_GROUP_SKILL,
  isBuiltinToolDisabled,
  matchBuiltinPreset,
  type BuiltinMcpPresetId,
  type KettuBuiltinGroup,
} from '@shared/kettu-builtin'
import {
  BUILTIN_GROUP_DISPLAY_ORDER,
  BUILTIN_GROUPS_FIRST,
  summarizeBuiltinContext,
} from '@shared/marketplace-installed'
import { tokensOf } from '@shared/mcp-insight'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { copyOrTell } from '@renderer/lib/clipboard'
import { tokens } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace, setMarketplaceSubtab } from '@renderer/stores/view'
import {
  applyBuiltinMcpPreset,
  setBuiltinMcpGroupOn,
  setBuiltinMcpToolOn,
  useBuiltinFocus,
} from './actions'
import { CommandLineAccess } from './command-line'
import { ExternalMcpDialog } from './external-mcp'
import { useKettuSwitches } from './hooks'
import { RowBones } from './installed-bones'
import { RowList } from './installed-rows'
import { GlyphTile } from './market-dialog'
import {
  MarketButton,
  MarketChoice,
  MarketPick,
  MarketStatus,
  Shelf,
  Tray,
  TrayLine,
} from './market-ui'
import { sentenceGap } from './market-numbers'
import { opens } from './market-rows'
import { builtinSkillItemKey } from './model'

const GROUP_ICONS: Record<McpToolGroup, IconSvgElement> = {
  sessions: Message01Icon,
  artifacts: File02Icon,
  browser: BrowserIcon,
  terminal: ComputerTerminal01Icon,
  routines: Clock01Icon,
  bots: ArtificialIntelligence04Icon,
  devices: SmartPhone01Icon,
  marketplace: Store01Icon,
  memory: Brain01Icon,
  workflows: Flowchart01Icon,
  genui: SparklesIcon,
  plan: Note01Icon,
  mcp: PlugSocketIcon,
  settings: Settings02Icon,
  computer: Cursor01Icon,
  ssh: CommandLineIcon,
  reports: Flag01Icon,
  plugins: PuzzleIcon,
}

const EMPTY_GROUPS: readonly KettuBuiltinGroup[] = []
const EMPTY_STRINGS: readonly string[] = []

interface ToolState {
  tool: McpToolSummary
  off: boolean
  bytes: number
}

interface Part {
  id: McpToolGroup
  tools: ToolState[]
}

function toolBytes(tool: McpToolSummary): number {
  if (typeof tool.bytes === 'number' && tool.bytes > 0) return tool.bytes
  return new TextEncoder().encode(`${tool.name} ${tool.description}`).length + 480
}

/** Kettu's own tools by what they are about, as they are switched; null until the host answered. */
function useParts() {
  const { useMcpStore, useSettingsStore } = useHostScope()
  const status = useMcpStore((s) => s.status)
  const disabledGroups = useSettingsStore(
    (s) => s.settings.mcp.kettu.disabledGroups ?? EMPTY_GROUPS,
  )
  const disabledTools = useSettingsStore((s) => s.settings.mcp.kettu.disabledTools ?? EMPTY_STRINGS)
  const server = status?.servers.find((s) => s.builtIn) ?? null
  const listed = server?.tools
  const parts = useMemo(() => {
    const filter = { disabledGroups, disabledTools }
    const byId = new Map<McpToolGroup, ToolState[]>()
    for (const tool of listed ?? []) {
      if (tool.locked) continue
      const off = tool.group !== 'plugins' && isBuiltinToolDisabled(filter, tool.group, tool.name)
      const own = byId.get(tool.group) ?? []
      own.push({ tool, off, bytes: toolBytes(tool) })
      byId.set(tool.group, own)
    }
    return BUILTIN_GROUP_DISPLAY_ORDER.flatMap((id): Part[] => {
      const tools = byId.get(id)
      return tools ? [{ id, tools }] : []
    })
  }, [listed, disabledGroups, disabledTools])
  return {
    parts: server ? parts : null,
    running: server?.running !== false,
    preset: matchBuiltinPreset(
      { disabledGroups, disabledTools },
      new Set(parts.flatMap(({ id }) => (id === 'plugins' ? [] : [id]))),
    ),
    external: status?.external,
    cli: status?.cli,
  }
}

/** The first parts of Kettu, at the end of everything that is installed. */
export function BuiltInShelf() {
  const { t } = useTranslation('marketplace')
  const { parts } = useParts()
  if (parts?.length === 0) return null
  return (
    <Shelf
      title={t('market.kinds.builtin')}
      end={
        parts &&
        parts.length > BUILTIN_GROUPS_FIRST && (
          <MarketButton onClick={() => setMarketplaceSubtab('builtin')}>
            {t('market.installed.allBuiltIn', { count: parts.length, value: parts.length })}
          </MarketButton>
        )
      }
    >
      {parts ? <Parts parts={parts.slice(0, BUILTIN_GROUPS_FIRST)} /> : <RowBones rows={3} />}
    </Shelf>
  )
}

/** Everything Kettu itself gives agents, with who has it and who else may use it. */
export function BuiltInPage() {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { parts, running, preset, external, cli } = useParts()
  if (!parts) return <RowBones rows={BUILTIN_GROUPS_FIRST} />
  const groups = new Set<KettuBuiltinGroup>(
    parts.flatMap(({ id }) => (id === 'plugins' ? [] : [id])),
  )
  return (
    <>
      <div className="mkt-built-head">
        <p className="mkt-note">
          {t('market.installed.builtInLine')}
          {sentenceGap()}
          <ContextWords parts={parts} />
        </p>
        <MarketPick
          label={t(`builtinPage.presets.${preset ?? 'custom'}`)}
          menuLabel={t('builtinPage.presetLabel')}
        >
          {(close) =>
            (['full', 'coding', 'minimal'] as BuiltinMcpPresetId[]).map((id) => (
              <MarketChoice
                key={id}
                on={preset === id}
                label={t(`builtinPage.presets.${id}`)}
                line={t(`builtinPage.presetLines.${id}`)}
                onSelect={() => {
                  close()
                  void applyBuiltinMcpPreset(scope, id, groups)
                }}
              />
            ))
          }
        </MarketPick>
      </div>
      {!running && (
        <p className="mkt-note" role="status">
          <MarketStatus tone="warn">{t('kettu.notRunning')}</MarketStatus>
        </p>
      )}
      <Parts parts={parts} />
      <AgentsShelf />
      <OtherAppsShelf external={external} cli={cli} />
    </>
  )
}

/** How much every session carries of it from the start. */
function ContextWords({ parts }: { parts: readonly Part[] }) {
  const { t } = useTranslation('marketplace')
  const unit = useTokenUnit()
  const summary = useMemo(() => {
    let on = 0
    let eager = 0
    let core = 0
    let groupsOn = 0
    const own = parts.filter(({ id }) => id !== 'plugins')
    for (const { tools } of own) {
      const live = tools.filter((tool) => !tool.off)
      if (live.length > 0) groupsOn++
      for (const { tool, bytes } of live) {
        on += bytes
        if (tool.alwaysLoad) eager += bytes
        if (tool.core) core += bytes
      }
    }
    const onTokens = tokensOf(on)
    const upfront = Math.max(tokensOf(eager), tokensOf(core))
    return summarizeBuiltinContext({
      groupsOn,
      groupsTotal: own.length,
      onTokens,
      upfrontTokens: upfront > 0 ? Math.min(onTokens, upfront) : Math.round(onTokens * 0.24),
    })
  }, [parts])
  return (
    <span title={t('builtinPage.contextHelp')}>
      {t('market.installed.context', {
        first: tokens(summary.upfrontTokens, unit),
        later: tokens(summary.whenUsedTokens, unit),
      })}
    </span>
  )
}

function Parts({ parts }: { parts: readonly Part[] }) {
  // The part a link names, which may arrive while this shows already.
  const focus = useBuiltinFocus((s) => s.request)
  const [taken, setTaken] = useState<typeof focus>(null)
  const [open, setOpen] = useState<readonly McpToolGroup[]>([])
  if (focus !== taken) {
    setTaken(focus)
    if (focus && !open.includes(focus.group)) setOpen([...open, focus.group])
  }
  const there = parts.length > 0
  useEffect(() => {
    if (!focus || !there) return
    const scroll = setTimeout(() => {
      document
        .getElementById(`k-builtin-group-${focus.group}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 80)
    const clear = setTimeout(() => useBuiltinFocus.setState({ request: null }), 1600)
    return () => {
      clearTimeout(scroll)
      clearTimeout(clear)
    }
  }, [focus, there])
  return (
    <RowList>
      {parts.map((part) => (
        <PartRow
          key={part.id}
          part={part}
          open={open.includes(part.id)}
          focused={focus?.group === part.id}
          onToggle={() =>
            setOpen(
              open.includes(part.id) ? open.filter((id) => id !== part.id) : [...open, part.id],
            )
          }
        />
      ))}
    </RowList>
  )
}

function PartRow({
  part: { id, tools },
  open,
  focused,
  onToggle,
}: {
  part: Part
  open: boolean
  focused: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const unit = useTokenUnit()
  const names = useMemo(() => tools.map(({ tool }) => tool.name), [tools])
  const own = id !== 'plugins'
  const on = tools.filter((tool) => !tool.off).length
  const size = (list: readonly ToolState[]) =>
    tokens(tokensOf(list.reduce((sum, tool) => sum + tool.bytes, 0)), unit)
  const title = t(`builtinPage.groupNames.${id}`)
  const line = t(`builtinPage.groupDescriptions.${id}`)
  const guide = own ? BUILTIN_GROUP_SKILL[id] : undefined
  const note =
    id === 'workflows'
      ? t('builtin.runtimeNote.workflows')
      : id === 'bots' || id === 'sessions'
        ? t('builtin.runtimeNote.bots')
        : id === 'plugins'
          ? t('builtin.runtimeNote.plugins')
          : t('builtin.groupDrawerHint')
  return (
    <div id={`k-builtin-group-${id}`} className="mkt-part" data-open={open || undefined}>
      <div
        className="mkt-built"
        data-lit={focused || undefined}
        {...opens(onToggle)}
        aria-expanded={open}
      >
        <GlyphTile icon={GROUP_ICONS[id]} />
        <div>
          <b>
            {title}
            <Icon icon={ArrowDown01Icon} size={13} />
          </b>
          <small>
            {on === 0
              ? t('builtinPage.groupOffSaves', { tokens: size(tools) })
              : on < tools.length
                ? `${line} · ${t('builtinPage.groupPartial', { on, total: tools.length })}`
                : line}
          </small>
        </div>
        {own && (
          <SettingSwitch
            alone
            label={t('builtin.groupSwitch', { name: title })}
            checked={on > 0}
            onChange={(next) => void setBuiltinMcpGroupOn(scope, id, names, next)}
          />
        )}
      </div>
      {open && (
        <div className="mkt-part__in">
          <p>
            {note}
            {on > 0 &&
              sentenceGap() +
                t('market.installed.partTokens', { tokens: size(tools.filter((x) => !x.off)) })}
            {guide && (
              <button
                type="button"
                onClick={() =>
                  openMarketplace({ item: builtinSkillItemKey(guide), tab: 'installed' })
                }
              >
                {t('builtinPage.openGuide')}
              </button>
            )}
          </p>
          {tools.map(({ tool, off, bytes }) => (
            <div key={tool.name} className="mkt-tool" data-off={off ? '' : undefined}>
              <div>
                <code>{tool.name}</code>
                <small>
                  {id === 'marketplace'
                    ? t(`builtin.marketTools.${tool.name}`, { defaultValue: tool.description })
                    : tool.description}
                </small>
              </div>
              <span>{tokens(tokensOf(bytes), unit)}</span>
              {own && (
                <SettingSwitch
                  label={t('mcp.page.toolSwitch', { name: tool.name })}
                  checked={!off}
                  onChange={(next) => void setBuiltinMcpToolOn(scope, id, names, tool.name, next)}
                />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** Which agents have them. */
function AgentsShelf() {
  const { t } = useTranslation('marketplace')
  const { useAgentsStore } = useHostScope()
  const byId = useAgentsStore((s) => s.byId)
  const { agents, off, error, set } = useKettuSwitches()
  if (agents.length === 0) return null
  return (
    <Shelf title={t('market.item.whoCanUse')} note={t('builtinPage.whoCanUseHelp')}>
      <Tray>
        {agents.map(({ id }) => {
          const status = byId[id]
          const name = status?.name ?? id
          const on = !off.includes(id)
          const active = status?.kettuServer.active ?? null
          const runs = status?.kettuServer.runs ?? on
          const takesNone = status?.capabilities.mcpHttp === false
          return (
            <TrayLine
              key={id}
              icon={<AgentMark agent={id} size={16} dot={null} />}
              title={name}
              line={
                takesNone
                  ? t('kettu.agent.takesNone', { name })
                  : active !== null && active !== runs
                    ? t('kettu.agent.nextStart', { name })
                    : null
              }
            >
              {!takesNone && (
                <SettingSwitch
                  label={t('kettu.agent.switch', { name })}
                  checked={on}
                  onChange={(next) => set(id, next)}
                />
              )}
            </TrayLine>
          )
        })}
      </Tray>
      <Failed>{error}</Failed>
    </Shelf>
  )
}

/** Something that went wrong in a shelf, under it. */
function Failed({ children }: { children: ReactNode }) {
  if (!children) return null
  return (
    <p className="mkt-note mkt-note--bad" role="alert">
      {children}
    </p>
  )
}

function OtherAppsShelf({
  external,
  cli,
}: {
  external?: ExternalMcpStatus
  cli: Parameters<typeof CommandLineAccess>[0]['cli']
}) {
  const { t } = useTranslation('marketplace')
  const { hostId, useSettingsStore, useMcpStore } = useHostScope()
  const setting = useSettingsStore((s) => s.settings.mcp.kettu.external)
  const on = resolveExternalMcpSettings(setting).enabled
  const load = useMcpStore((s) => s.load)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [details, setDetails] = useState(false)
  const toggle = async (next: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await useSettingsStore.getState().update({ mcp: { kettu: { external: { enabled: next } } } })
      await load()
      // Its listener answers a moment after the setting is saved.
      window.setTimeout(() => void load(), 250)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }
  const copy = () => {
    const kettu = {
      command: external?.bridgeCommand ?? 'kettu',
      args: external?.bridgeArgs ?? ['mcp', 'connect', 'kettu'],
    }
    void copyOrTell(JSON.stringify({ mcpServers: { kettu } }, null, 2), () => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }
  return (
    <Shelf title={t('builtinPage.otherAppsHeading')}>
      <Tray>
        <TrayLine
          icon={Share01Icon}
          title={t('builtinPage.letOtherApps')}
          line={t('builtinPage.letOtherAppsDesc')}
        >
          {on && (
            <>
              <MarketButton look="quiet" onClick={() => setDetails(true)}>
                {t('builtinPage.connectionDetails')}
              </MarketButton>
              <MarketButton onClick={copy}>
                {t(copied ? 'builtin.external.copied' : 'builtin.external.copyJson')}
              </MarketButton>
            </>
          )}
          <SettingSwitch
            label={t('builtinPage.letOtherApps')}
            checked={on}
            disabled={busy}
            onChange={(next) => void toggle(next)}
          />
        </TrayLine>
        {/* Only the computer itself may turn its command line on, never a paired device. */}
        {hostId === null && !isWeb && <CommandLineAccess cli={cli} />}
      </Tray>
      <Failed>{error}</Failed>
      <ExternalMcpDialog status={external} open={details} onOpenChange={setDetails} />
    </Shelf>
  )
}
