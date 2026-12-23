// One account's plan limits wherever Kettu shows them, as a theme may draw them.

import type { ReactElement, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { PlanLimit, ProviderBalance } from '@shared/agent-host'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { ActiveComponent, ThemedPart } from '@renderer/features/theme-components/active'
import { buttonData, known, type PartButton } from '@renderer/features/theme-components/data'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { Themed } from '@renderer/features/theme-components/themed'
import { useLimitView } from '@renderer/hooks/use-limit-view'
import type { CardResets } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  balancesData,
  limitWindows,
  remainingOnly,
  resetsData,
  type LimitFacts,
} from './limits-data'

type Data = ComponentData<'usage.limits'>

interface LimitsPartProps {
  place: Data['place']
  /** The size of the menu bar panel's widget it stands in, and how the account stands there. */
  panel?: Data['panel']
  summary?: string
  name: string
  agent?: string | null
  plan?: string | null
  host?: string | null
  state?: 'ready' | 'reading' | 'notYet' | 'failed'
  status?: string | null
  error?: string | null
  age?: string | null
  tags?: readonly string[]
  limits: readonly PlanLimit[]
  /** The limits that hold for the session's model, whose group is the current one. */
  holding?: readonly PlanLimit[]
  factsOf?: (limit: PlanLimit) => LimitFacts
  /** The limit to name where the place has picked one itself. */
  tightest?: PlanLimit
  balances?: readonly ProviderBalance[]
  resets?: CardResets | null
  mark: ThemedPart
  rings?: ReactNode
  /** Kettu's switch between used and left, where the place has it. */
  view?: ReactNode
  help?: ReactNode
  onOpen?: () => void
  /** Opens the usage over one of its limits; null for a limit with nothing to show. */
  openWindow?: (window: string) => (() => void) | null
  onRetry?: () => void
  onReset?: () => void
  /** The element it is drawn in. */
  root: ReactElement
  /** Kettu's own drawing. */
  children: ReactNode
}

export function LimitsPart(props: LimitsPartProps) {
  const themed = useThemeComponent('usage.limits')
  return themed ? <ThemedLimits of={themed} {...props} /> : props.children
}

function ThemedLimits({
  of,
  place,
  panel,
  summary,
  name,
  agent,
  plan,
  host,
  state = 'ready',
  status,
  error,
  age,
  tags = [],
  limits,
  holding,
  factsOf,
  tightest,
  balances = [],
  resets,
  mark,
  rings,
  view: viewSwitch,
  help,
  onOpen,
  openWindow,
  onRetry,
  onReset,
  root,
  children,
}: LimitsPartProps & { of: ActiveComponent<'usage.limits'> }) {
  const { t } = useTranslation(['usage', 'composer', 'common', 'sidebar'])
  const now = useNow()
  const view = useLimitView()
  const buttons: PartButton[] = [
    onReset && { id: 'reset', label: t('usage:resets.use'), run: onReset },
    onRetry && state === 'failed' && { id: 'retry', label: t('usage:error.retry'), run: onRetry },
    onOpen && {
      id: 'open',
      label: t(place === 'usage' ? 'usage:quota.viewAccountUsage' : 'sidebar:account.openUsage'),
      run: onOpen,
    },
  ].filter((button) => !!button)
  return (
    <Themed
      of={of}
      data={{
        place,
        name,
        title: t('composer:usage.limits.title'),
        view,
        state,
        tags: [...tags],
        ...known({ panel, summary, agent, plan, host, status, error, age }),
        ...limitWindows(limits, holding, now, view, t, factsOf, tightest),
        balances: [...remainingOnly(limits, t), ...balancesData(balances, now, t)],
        ...(resets && resets.count > 0 ? { resets: resetsData(resets, t) } : {}),
        buttons: buttons.map(buttonData),
      }}
      actions={{
        open: onOpen,
        retry: onRetry,
        reset: onReset,
        // The panel's page cannot change the settings.
        view: panel
          ? null
          : () =>
              void useSettingsStore
                .getState()
                .update({ usage: { limits: view === 'left' ? 'used' : 'left' } }),
      }}
      actionOf={openWindow}
      parts={{ mark, view: viewSwitch, help, rings }}
      root={{ render: root }}
      fallback={children}
    />
  )
}
