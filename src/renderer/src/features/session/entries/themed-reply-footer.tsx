import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentId, TurnUsage } from '@shared/thread'
import { opens, type ActiveComponent } from '@renderer/features/theme-components/active'
import { press, type Press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'
import { useNow } from '@renderer/lib/use-now'
import { useTurnCost } from './turn-cost'
import { TurnUsageTrigger } from './turn-usage'
import { useCopied } from './use-copied'

/** The row under a reply as the theme draws it. */
export function ThemedReplyFooter({
  of,
  shown,
  at,
  took,
  ended,
  error,
  text,
  fork,
  forking,
  usage,
  agentId,
  hostId,
  costOpen,
  onCostOpenChange,
  className,
  plugins,
  fallback,
}: {
  of: ActiveComponent<'thread.footer'>
  shown: boolean
  at: number | undefined
  took: string | undefined
  ended: string | null
  error: string | null
  /** The reply's own words, read when they are copied. */
  text: () => string
  fork: Press | null
  forking: boolean
  usage: TurnUsage | null
  agentId: AgentId | null
  hostId: string | null
  costOpen: boolean
  onCostOpenChange: (open: boolean) => void
  className: string | undefined
  /** The buttons plugins add. */
  plugins: ReactNode
  fallback: ReactNode
}) {
  const { t } = useTranslation(['session', 'common'])
  const cost = useTurnCost(usage, agentId, hostId)
  const [copied, copy] = useCopied()
  // Keeps a template's "5 min ago" right.
  useNow()
  return (
    <Themed
      of={of}
      data={{
        shown,
        ...(at === undefined ? {} : { at }),
        ...(took === undefined ? {} : { took }),
        ...(ended === null ? {} : { ended }),
        ...(cost ? { cost: cost.text } : {}),
        ...(error === null ? {} : { error }),
        copied,
        canFork: fork !== null,
        forking,
      }}
      actions={{
        copy: press({
          label: t(copied ? 'common:actions.copied' : 'replyFooter.copyReply'),
          onPress: () => copy(text()),
        }),
        fork: fork && press(fork),
        cost:
          usage && cost
            ? opens((trigger) => (
                <TurnUsageTrigger
                  usage={usage}
                  agentId={agentId}
                  hostId={hostId}
                  open={costOpen}
                  onOpenChange={onCostOpenChange}
                  trigger={trigger}
                />
              ))
            : null,
      }}
      parts={{ plugins }}
      root={{ className }}
      fallback={fallback}
    />
  )
}
