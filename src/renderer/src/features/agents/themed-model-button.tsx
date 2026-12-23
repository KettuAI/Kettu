import type { ComponentProps, ReactElement } from 'react'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { AgentId } from '@shared/thread'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'

/** The model button as the theme draws it, in the button the picker opens from. */
export function ThemedModelButton({
  of,
  button,
  data,
  agentId,
  dot,
  hostId,
}: {
  of: ActiveComponent<'composer.model'>
  button: ReactElement<ComponentProps<'button'>>
  data: ComponentData<'composer.model'>
  agentId: AgentId | null
  dot: ComponentProps<typeof AgentDotWrap>['color']
  hostId: string | null
}) {
  return (
    <Themed
      of={of}
      data={data}
      parts={{
        agent: (size = 14) =>
          agentId && (
            <AgentDotWrap color={dot} size={size}>
              <AgentMark agent={agentId} size={size} hostId={hostId} />
            </AgentDotWrap>
          ),
      }}
      root={{ render: <button {...button.props} className={undefined} /> }}
      fallback={button}
    />
  )
}
