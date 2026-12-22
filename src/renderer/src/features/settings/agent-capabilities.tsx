// Unified harness integration completeness checklist shown inside Settings > Agents.

import { ArrowDown01Icon, MinusSignIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import {
  resolveHarnessCapabilities,
  summarizeHarnessCapabilities,
  type CapabilityGapReason,
  type CapabilityNoteKey,
  type CapabilitySupport,
  type HarnessCapabilityId,
  type ResolvedHarnessCapability,
} from '@shared/harness-capabilities'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PANEL } from '@renderer/features/session/entries/helpers'
import { RowGroup } from './rows'

const STATUS_KEYS: Readonly<Record<CapabilitySupport, string>> = {
  supported: 'agents.capabilities.status.supported',
  partial: 'agents.capabilities.status.partial',
  unavailable: 'agents.capabilities.status.unavailable',
}

const REASON_KEYS: Readonly<Record<CapabilityGapReason, string>> = {
  upstream: 'agents.capabilities.reason.upstream',
  kettu: 'agents.capabilities.reason.kettu',
}

const ITEM_KEYS: Readonly<Record<HarnessCapabilityId, string>> = {
  steering: 'agents.capabilities.items.steering',
  rewind: 'agents.capabilities.items.rewind',
  fileRewind: 'agents.capabilities.items.fileRewind',
  fork: 'agents.capabilities.items.fork',
  imageInput: 'agents.capabilities.items.imageInput',
  mcp: 'agents.capabilities.items.mcp',
  additionalDirectories: 'agents.capabilities.items.additionalDirectories',
  contextBreakdown: 'agents.capabilities.items.contextBreakdown',
  usageHistory: 'agents.capabilities.items.usageHistory',
  planLimits: 'agents.capabilities.items.planLimits',
  sideChat: 'agents.capabilities.items.sideChat',
  workflowsAndRoutines: 'agents.capabilities.items.workflowsAndRoutines',
}

const NOTE_KEYS: Readonly<Record<CapabilityNoteKey, string>> = {
  acpNoForkAtMessage: 'agents.capabilities.notes.acpNoForkAtMessage',
  acpNoRewind: 'agents.capabilities.notes.acpNoRewind',
  acpStdioAlwaysHttpDepends: 'agents.capabilities.notes.acpStdioAlwaysHttpDepends',
  acpStdioOnlyNoHttp: 'agents.capabilities.notes.acpStdioOnlyNoHttp',
  agyForkHistoryFallback: 'agents.capabilities.notes.agyForkHistoryFallback',
  agyForkMinVersion: 'agents.capabilities.notes.agyForkMinVersion',
  agyRewindMinVersion: 'agents.capabilities.notes.agyRewindMinVersion',
  agyRewindViaFork: 'agents.capabilities.notes.agyRewindViaFork',
  clineModelRequestsOnly: 'agents.capabilities.notes.clineModelRequestsOnly',
  clineSdkOnly: 'agents.capabilities.notes.clineSdkOnly',
  codexEstimatesOnly: 'agents.capabilities.notes.codexEstimatesOnly',
  codexPaginatedThreadsOnly: 'agents.capabilities.notes.codexPaginatedThreadsOnly',
  deepseekBalanceOnly: 'agents.capabilities.notes.deepseekBalanceOnly',
  dependsOnAcpAdapter: 'agents.capabilities.notes.dependsOnAcpAdapter',
  limitsAdministratorManaged: 'agents.capabilities.notes.limitsAdministratorManaged',
  limitsHarnessDoesNotOffer: 'agents.capabilities.notes.limitsHarnessDoesNotOffer',
  limitsModelProviderManaged: 'agents.capabilities.notes.limitsModelProviderManaged',
  limitsNotYetSupported: 'agents.capabilities.notes.limitsNotYetSupported',
  limitsVendorDisallows: 'agents.capabilities.notes.limitsVendorDisallows',
  noSilentSessionDelete: 'agents.capabilities.notes.noSilentSessionDelete',
  piExtensionRequired: 'agents.capabilities.notes.piExtensionRequired',
  sideChatHiddenCopyOnly: 'agents.capabilities.notes.sideChatHiddenCopyOnly',
  zcodeMcpMinVersion: 'agents.capabilities.notes.zcodeMcpMinVersion',
}

function CapabilityCell({ item }: { item: ResolvedHarnessCapability }) {
  const { t } = useTranslation('settings')
  const title = t(ITEM_KEYS[item.id] as 'agents.capabilities.items.steering')
  const detail = item.note
    ? t(NOTE_KEYS[item.note] as 'agents.capabilities.notes.acpNoRewind')
    : undefined
  const reason =
    item.status !== 'supported' && item.gapReason
      ? t(REASON_KEYS[item.gapReason] as 'agents.capabilities.reason.upstream')
      : null
  const statusLabel = t(STATUS_KEYS[item.status] as 'agents.capabilities.status.supported')
  const tooltipText = [detail, reason].filter(Boolean).join(' · ')

  const content = (
    <div className="k-cap-cell" data-capability={item.id} data-status={item.status}>
      <span className="k-cap-cell__icon" data-status={item.status} aria-hidden>
        {item.status === 'supported' ? (
          <Icon icon={Tick02Icon} size={13} />
        ) : (
          <Icon icon={MinusSignIcon} size={12} />
        )}
      </span>
      <span className="k-cap-cell__name">{title}</span>
      {item.status !== 'supported' && (
        <span className="k-cap-cell__tag" data-status={item.status}>
          {statusLabel}
        </span>
      )}
    </div>
  )

  if (!tooltipText) return content

  return (
    <Tooltip>
      <TooltipTrigger render={content} />
      <TooltipContent>{tooltipText}</TooltipContent>
    </Tooltip>
  )
}

/**
 * Two-column capabilities checklist for an agent's underlying harness:
 * green checks for supported features and muted labels for unavailable ones, with details in tooltips.
 */
export function AgentCapabilitiesGroup({
  status,
  defaultOpen = true,
}: {
  status: Pick<AgentStatus, 'id' | 'capabilities'>
  defaultOpen?: boolean
}) {
  const { t } = useTranslation('settings')
  const items = resolveHarnessCapabilities(status.id, status.capabilities)
  const summary = summarizeHarnessCapabilities(items)
  const title = t('agents.capabilities.title')
  const summaryText =
    summary.partial > 0
      ? t('agents.capabilities.summary', {
          supported: summary.supported,
          partial: summary.partial,
          unavailable: summary.unavailable,
        })
      : t('agents.capabilities.summarySimple', {
          supported: summary.supported,
          unavailable: summary.unavailable,
        })

  return (
    <section className="k-group" aria-label={title}>
      <Collapsible defaultOpen={defaultOpen}>
        <CollapsibleTrigger className="ui-sg-head k-disclosure k-cap-head">
          <Icon icon={ArrowDown01Icon} size={14} />
          <span className="k-cap-head__title">{title}</span>
          <span className="k-cap-head__summary" data-cap-summary="">
            {summaryText}
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent className={PANEL}>
          <div className="k-disclosure__body">
            <RowGroup label={title}>
              <div className="k-cap-grid">
                {items.map((item) => (
                  <CapabilityCell key={item.id} item={item} />
                ))}
              </div>
            </RowGroup>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}
