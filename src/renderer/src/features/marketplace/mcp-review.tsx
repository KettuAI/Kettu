// What Kettu adds MCP servers from: the agents' own files, or a URL, command or configuration the
// user pastes. Each server shows what it runs before it is added.

import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Alert02Icon, File01Icon, Key01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { McpDiscovery, McpDiscoveryRow, McpImportChoice } from '@shared/mcp-discovery'
import { MARKET_NAME } from '@shared/marketplace'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { LineButton } from './connect-steps'
import { giveToBot } from './for-bot'
import { useAgentName } from './hooks'
import { MarketDialogBody, MarketDialogError, MarketDialogFoot } from './market-dialog'
import { MarketButton, Tray, TrayChoice, TrayLine } from './market-ui'
import { McpConfirmation, McpRunPreview } from './mcp-confirmation'
import { homeShort } from './model'
import { ValueField } from './value-field'
import { AgentsLine } from './who-shelf'

type Source = McpDiscoveryRow['sources'][number]

/** Where a server was found: the agent or app whose file names it, and the keys that file holds. */
function useSourceWords(): (source: Source) => { title: string; line: ReactNode } {
  const { t } = useTranslation('marketplace')
  const agentName = useAgentName()
  return (source) => ({
    title: source.agentId ? agentName(source.agentId) : (source.app ?? t('mcp.project')),
    line: (
      <>
        <code>{homeShort(source.path)}</code>
        {source.keys.length > 0 && ` · ${t('mcp.sourceKeys', { keys: source.keys.join(', ') })}`}
      </>
    ),
  })
}

export function McpFileErrors({ errors }: { errors: McpDiscovery['errors'] }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  if (errors.length === 0) return null
  return (
    <Tray>
      {errors.map(({ reason, source, line }, index) => (
        <TrayLine
          key={`${source.path}:${index}`}
          icon={Alert02Icon}
          title={t('mcp.fileError', {
            path: homeShort(source.path),
            reason: t(`mcp.files.${reason}`, { line }),
          })}
        >
          <MarketButton onClick={() => void scope.api.showItem(source.path)}>
            {t('mcp.showFile')}
          </MarketButton>
        </TrayLine>
      ))}
    </Tray>
  )
}

interface ChoiceRow extends McpImportChoice {
  checked: boolean
  copy: boolean
}

function draft(row: McpDiscoveryRow, checked: boolean, copy = false): ChoiceRow {
  return {
    id: row.id,
    name: copy || row.nameConflict ? '' : row.name,
    agents: 'all',
    checked: checked && row.differentKeys.length === 0 && !row.nameConflict && !copy,
    copy,
    another: copy || row.existing.length > 0,
  }
}

function ReviewRow({
  row,
  choice,
  change,
  addCopy,
  blockedSources,
  add,
}: {
  row: McpDiscoveryRow
  choice: ChoiceRow
  change(patch: Partial<ChoiceRow>): void
  addCopy?: () => void
  blockedSources: string[]
  add: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { forBot } = useHostScope()
  const words = useSourceWords()
  const conflict = row.differentKeys.length > 0
  const chosen = row.sources.find((source) => source.id === choice.sourceId)
  const pick = (source: Source) =>
    change({
      sourceId: source.id,
      ...(!choice.copy && !row.nameConflict && (!chosen || choice.name === chosen.name)
        ? { name: source.name, checked: false }
        : {}),
    })
  const named = add || row.nameConflict || choice.copy || (chosen && chosen.name !== row.name)
  return (
    <section className="mkt-found">
      {!add && (
        <Tray>
          <TrayChoice
            many
            on={choice.checked}
            disabled={conflict && !choice.sourceId}
            title={row.name}
            line={
              conflict
                ? `${t('mcp.differentKeys', { count: row.sources.length })} · ${row.differentKeys.join(', ')}`
                : undefined
            }
            onSelect={() => change({ checked: !choice.checked })}
          >
            {addCopy && <LineButton onClick={addCopy}>{t('mcp.another')}</LineButton>}
          </TrayChoice>
          {row.sources.map((source) => {
            const said = words(source)
            return conflict ? (
              <TrayChoice
                key={source.id}
                on={choice.sourceId === source.id}
                disabled={source.imported || blockedSources.includes(source.id)}
                title={said.title}
                line={said.line}
                onSelect={() => pick(source)}
              />
            ) : (
              <TrayLine key={source.id} icon={File01Icon} title={said.title} line={said.line} />
            )
          })}
          {row.sources.some(({ keys }) => keys.length > 0) && (
            <TrayLine icon={Key01Icon} title={t('mcp.movesKeys')} />
          )}
        </Tray>
      )}
      {(!conflict || chosen) && (
        <McpRunPreview
          spec={chosen?.spec ?? row.spec}
          project={chosen?.project ?? row.sources[0]?.project}
        />
      )}
      {named && (
        <ValueField
          label={t(add ? 'mcp.name' : 'mcp.importAs')}
          value={choice.name}
          error={
            row.nameConflict && !add && !choice.copy && choice.name === ''
              ? t('mcp.renameConflict')
              : undefined
          }
          onChange={(event) => change({ name: event.target.value })}
        />
      )}
      {!forBot && (
        <Tray>
          <AgentsLine value={choice.agents} onChange={(agents) => change({ agents })} />
        </Tray>
      )}
    </section>
  )
}

function ReviewChoices({
  rows,
  add,
  given,
  children,
  onDone,
  onClose,
}: {
  rows: McpDiscoveryRow[]
  add: boolean
  given?: string
  children?: ReactNode
  onDone: () => void
  onClose: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [picks, setPicks] = useState(() =>
    rows
      .filter((row) => add || row.existing.length === 0 || row.id === given)
      .map((row) => draft(row, !given || row.id === given, row.existing.length > 0)),
  )
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const kept = scope.useSettingsStore((s) => s.settings.marketplace.mcp)
  const names = new Set(kept.map(({ name }) => name))
  const selected = picks.filter(({ checked }) => add || checked)
  const valid =
    selected.length > 0 &&
    selected.every(({ name }) => {
      const ok = MARKET_NAME.test(name) && name !== 'kettu' && !names.has(name)
      names.add(name)
      return ok
    })
  const change = (index: number, patch: Partial<ChoiceRow>) => {
    setPicks((current) => current.map((pick, i) => (i === index ? { ...pick, ...patch } : pick)))
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setFailed(false)
    try {
      const ids = await scope.request(add ? 'market.addMcp' : 'market.importMcp', {
        choices: selected.map(({ id, name, agents, sourceId, another }) => ({
          id,
          name,
          agents: scope.forBot ? [] : agents,
          sourceId,
          another,
        })),
      })
      await giveToBot(
        scope,
        ids.map((id, i) => ({ kind: 'mcp', id, name: selected[i]!.name, source: 'manual' })),
      )
      toast(t('mcp.addedChecking', { count: selected.length }))
      onDone()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <MarketDialogBody>
        {children}
        {picks.map((choice, i) => {
          const row = rows.find(({ id }) => id === choice.id)
          if (!row) return null
          const copies = picks.filter((other) => other.id === choice.id)
          return (
            <ReviewRow
              key={`${choice.id}:${choice.copy}`}
              row={row}
              choice={choice}
              add={add}
              change={(patch) => change(i, patch)}
              blockedSources={copies
                .filter((other) => other !== choice)
                .flatMap(({ sourceId }) => (sourceId ? [sourceId] : []))}
              addCopy={
                row.differentKeys.length > 0 && !choice.copy && copies.length === 1
                  ? () =>
                      setPicks((current) => [
                        ...current.slice(0, i + 1),
                        draft(row, false, true),
                        ...current.slice(i + 1),
                      ])
                  : undefined
              }
            />
          )
        })}
        {!add && <p>{t('mcp.keepOriginal')}</p>}
        <MarketDialogError>{failed ? t('mcp.importFailed') : null}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton onClick={onClose}>{t('market.do.cancel')}</MarketButton>
        <MarketButton look="main" type="submit" busy={busy} disabled={!valid}>
          {add ? t('mcp.addAndCheck') : t('mcp.importCount', { count: selected.length })}
        </MarketButton>
      </MarketDialogFoot>
    </form>
  )
}

export function McpImportDialog({
  discovery,
  target,
  close,
}: {
  discovery: McpDiscovery
  target: string
  close(): void
}) {
  const { t } = useTranslation('marketplace')
  const all = target === 'all'
  const rows = all ? discovery.servers : discovery.servers.filter(({ id }) => id === target)
  const kept = discovery.servers.filter(({ existing }) => existing.length > 0)
  return (
    <McpConfirmation
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
      title={t('mcp.importTitle')}
    >
      <ReviewChoices
        rows={rows}
        given={all ? undefined : target}
        add={false}
        onDone={close}
        onClose={close}
      >
        {kept.length > 0 && (
          <Tray>
            <TrayLine
              icon={Tick02Icon}
              title={t('mcp.alreadyKept')}
              line={kept.map((row) => row.name).join(', ')}
            />
          </Tray>
        )}
        {all && <McpFileErrors errors={discovery.errors} />}
      </ReviewChoices>
    </McpConfirmation>
  )
}

const GENERIC_MCP_PASTE_ERROR = 'Enter a URL, a command, or an MCP configuration.'

function AddInput({
  initialText = '',
  close,
  onAdded,
}: {
  initialText?: string
  close(): void
  onAdded(): void
}) {
  const { t } = useTranslation('marketplace')
  const { request } = useHostScope()
  const [text, setText] = useState(initialText)
  const [result, setResult] = useState<{ text: string; rows: McpDiscoveryRow[] }>()
  const [error, setError] = useState<{ text: string; detail: string | null } | null>(null)
  useEffect(() => {
    if (!text.trim()) return
    let active = true
    const timer = setTimeout(() => {
      void request('market.previewMcp', { text }).then(
        (rows) => {
          if (active) {
            setError(null)
            setResult({ text, rows })
          }
        },
        (err: unknown) => {
          if (!active) return
          const message = errorMessage(err).trim()
          const detail = message && message !== GENERIC_MCP_PASTE_ERROR ? message : null
          setError({ text, detail })
        },
      )
    }, 200)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [request, text])
  const said = text && error?.text === text ? (error.detail ?? t('mcp.badInput')) : null
  const field = (
    <div>
      <label className="mkt-box__label" htmlFor="mcp-paste">
        {t('mcp.paste')}
      </label>
      <span className="mkt-in mkt-in--area" data-bad={said ? '' : undefined}>
        <textarea
          id="mcp-paste"
          autoFocus
          rows={3}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={t('mcp.pastePlaceholder')}
          spellCheck={false}
          className="font-mono"
          aria-invalid={said ? true : undefined}
          aria-describedby={said ? 'mcp-paste-said' : undefined}
        />
      </span>
      {said && (
        <p id="mcp-paste-said" className="mkt-in-said" data-bad="" role="alert">
          {said}
        </p>
      )}
    </div>
  )
  return (
    <>
      <MarketDialogBody>{field}</MarketDialogBody>
      {result?.text === text ? (
        <ReviewChoices
          key={result.rows[0]?.id}
          add
          rows={result.rows}
          onDone={onAdded}
          onClose={close}
        />
      ) : (
        <MarketDialogFoot>
          <MarketButton onClick={close}>{t('market.do.cancel')}</MarketButton>
          <MarketButton look="main" disabled>
            {t('mcp.addAndCheck')}
          </MarketButton>
        </MarketDialogFoot>
      )}
    </>
  )
}

export function McpAddDialog({
  open,
  initialText,
  onOpenChange,
  onAdded,
}: {
  open: boolean
  initialText?: string
  onOpenChange(open: boolean): void
  onAdded(): void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <McpConfirmation open={open} onOpenChange={onOpenChange} title={t('mcp.addTitle')}>
      <AddInput
        initialText={initialText}
        close={() => onOpenChange(false)}
        onAdded={() => {
          onOpenChange(false)
          onAdded()
        }}
      />
    </McpConfirmation>
  )
}
