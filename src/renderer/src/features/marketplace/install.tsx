// Install form controls: agent selection cards ("Who can use it") and input labels.

import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { CatalogServer } from '@shared/marketplace'
import {
  describeAgentSelection,
  formatServiceInputLabel,
  groupMcpInputs,
  isAgentCardPicked,
  toggleAgentCardChoice,
} from '@shared/marketplace-item'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { TextField } from '@renderer/components/affect/text-field'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { currentLocale } from '@renderer/lib/i18n'
import { useTextFieldLabels } from '@renderer/lib/text-field-labels'
import { useHostScope } from '@renderer/stores/host-scope'
import { installServer, type AgentChoice } from './actions'
import { useChoosableAgents, useInstalling } from './hooks'
import { McpConfirmation, McpRunPreview } from './mcp-confirmation'
import { asksFirst } from './model'

/**
 * Click-to-pick agent cards ("Who can use it"): all eligible agents are picked by default
 * (`'all'`), picked cards show a light blue fill with blue text and no check mark, and at least
 * one agent stays picked.
 */
export function AgentPicker({
  value,
  onChange,
  label,
  forSkills = false,
  showHeader = false,
  showNote = true,
}: {
  value: AgentChoice
  onChange: (value: AgentChoice) => void
  label: string
  forSkills?: boolean
  showHeader?: boolean
  showNote?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const agents = useChoosableAgents()
  const eligible = agents.filter((agent) => !(forSkills && agent.skills === false))
  const eligibleIds = eligible.map((agent) => agent.id)
  const summary = describeAgentSelection(value, eligible)
  const excludedText =
    summary.excludedNames.length > 0
      ? new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(summary.excludedNames)
      : ''

  return (
    <div className="mx-sheet-sec">
      {showHeader && (
        <div className="mx-sheet-lbl">
          <span>{label}</span>
          {summary.totalCount > 0 && (
            <span className="mx-sheet-lbl__count">
              {summary.allSelected
                ? t('itemPage.allAgents')
                : t('itemPage.agentsCount', {
                    picked: summary.pickedCount,
                    total: summary.totalCount,
                  })}
            </span>
          )}
        </div>
      )}
      <div className="mx-acards" role="group" aria-label={label}>
        {agents.map((agent) => {
          const disabled = forSkills && agent.skills === false
          const picked = !disabled && isAgentCardPicked(value, agent.id, eligibleIds)
          return (
            <button
              key={agent.id}
              type="button"
              className="mx-acard"
              aria-pressed={picked}
              data-on={picked ? '' : undefined}
              disabled={disabled}
              title={disabled ? t('install.noSkills') : undefined}
              onClick={() => onChange(toggleAgentCardChoice(value, agent.id, eligibleIds))}
            >
              <AgentMark agent={agent.id} size={15} hostId={hostId} dot={null} />
              <span className="mx-acard__name">{agent.name}</span>
            </button>
          )
        })}
      </div>
      {showNote && summary.totalCount > 0 && (
        <p className="mx-acard-note">
          {summary.allSelected
            ? t('installSheet.newAgentsGetIt')
            : t('installSheet.excludedAgentsCanAdd', { agents: excludedText })}
        </p>
      )}
    </div>
  )
}

/** The values of a server few people set, folded away under those it needs. */
export function MoreOptions({
  defaultOpen = false,
  children,
}: {
  defaultOpen?: boolean
  children: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  return (
    <Collapsible className="mx-moreopts" defaultOpen={defaultOpen}>
      <CollapsibleTrigger className="mx-moreopts__toggle">
        <Icon icon={ArrowDown01Icon} size={14} />
        {t('installSheet.moreOptions')}
      </CollapsibleTrigger>
      <CollapsibleContent className="mx-moreopts__body">{children}</CollapsibleContent>
    </Collapsible>
  )
}

/** Input label: service-named when given `service`, with a quiet "· optional" marker when optional. */
export function InputLabel({
  name,
  title,
  required,
  service,
  secret = true,
}: {
  name: string
  title?: string
  required: boolean
  service?: string
  secret?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const display = service
    ? formatServiceInputLabel(service, { name, title, secret })
    : title || name
  return (
    <span className="k-mkt-input-label">
      <span className={!service && !title ? 'k-mkt-mono' : undefined}>{display}</span>
      {!required && <span className="mx-sheet-lbl__opt">· {t('installSheet.optionalTag')}</span>}
    </span>
  )
}

/** Fallback inline install form used by compact confirmation callers. */
export function InstallForm({
  server,
  onDone,
}: {
  server: CatalogServer
  onDone: (agents: AgentChoice, values: Record<string, string>) => void
}) {
  const { t } = useTranslation('marketplace')
  const fieldLabels = useTextFieldLabels()
  const { main, more } = groupMcpInputs(server.id, server.spec)
  const [agents, setAgents] = useState<AgentChoice>('all')
  const [values, setValues] = useState<Record<string, string>>({})
  const [submitted, setSubmitted] = useState(false)
  const missing = main.some((input) => input.required && !values[input.name]?.trim())
  const submit = (event: FormEvent) => {
    event.preventDefault()
    setSubmitted(true)
    if (missing) return
    const trimmed = Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, value.trim()]),
    )
    onDone(agents, trimmed)
  }
  const field = (input: (typeof main)[number], autoFocus: boolean) => {
    const label = formatServiceInputLabel(server.title, input)
    const hasError = submitted && input.required && !values[input.name]?.trim()
    return (
      <TextField
        key={input.name}
        size="sm"
        type={input.secret ? 'password' : 'text'}
        labels={fieldLabels}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        prefix={input.prefix}
        placeholder={t(
          input.secret ? 'installSheet.placeholderSecret' : 'installSheet.placeholderValue',
          { label },
        )}
        label={
          <InputLabel
            name={input.name}
            title={input.title}
            required={input.required}
            service={server.title}
            secret={input.secret}
          />
        }
        error={
          hasError ? t('installSheet.requiredError', { label, service: server.title }) : undefined
        }
        hint={
          input.description ||
          (input.secret ? t('installSheet.keysGoToKeychain') : t('install.valueHint'))
        }
        value={values[input.name] ?? ''}
        onChange={(event) => setValues((v) => ({ ...v, [input.name]: event.target.value }))}
      />
    )
  }
  return (
    <form className="k-mkt-install" onSubmit={submit}>
      <McpRunPreview spec={server.spec} />
      <AgentPicker
        value={agents}
        onChange={setAgents}
        label={t('redesign.install.whoCanUse')}
        showHeader
      />
      {main.map((input, i) => field(input, i === 0))}
      {more.length > 0 && <MoreOptions>{more.map((input) => field(input, false))}</MoreOptions>}
      <Button size="sm" type="submit">
        {t('get.verb.install')}
      </Button>
    </form>
  )
}

export function CatalogInstallConfirmation({
  server,
  open,
  setOpen,
}: {
  server: CatalogServer
  open: boolean
  setOpen(open: boolean): void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  return (
    <McpConfirmation
      open={open}
      onOpenChange={setOpen}
      title={t('install.title', { name: server.title })}
    >
      <div className="kettu-sd__body">
        <InstallForm
          server={server}
          onDone={(agents, values) => {
            setOpen(false)
            void installServer(scope, server, agents, values)
          }}
        />
      </div>
    </McpConfirmation>
  )
}

/** Install, at once with Undo, or through the install form when the server asks for values. */
export function InstallButton({ server }: { server: CatalogServer }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [open, setOpen] = useState(false)
  const busy = useInstalling(server.id)
  const get = () => {
    if (asksFirst(server.spec)) setOpen(true)
    else void installServer(scope, server, 'all', {})
  }
  return (
    <>
      <Button loading={busy} onClick={get}>
        {busy ? t('install.installing') : t('get.verb.install')}
      </Button>
      <CatalogInstallConfirmation server={server} open={open} setOpen={setOpen} />
    </>
  )
}
