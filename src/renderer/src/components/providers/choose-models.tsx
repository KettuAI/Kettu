import { useTranslation } from 'react-i18next'
import type { ModelProvider } from '@shared/providers'
import { Button } from '@renderer/components/ui/button'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { openHostSettingsItem } from '@renderer/features/settings/host-sections'
import { cn } from '@renderer/lib/utils'
import { ProviderMark } from './provider-mark'

interface ChooseModelsProps {
  /** The providers whose models the user unticked, all of them (see `clearedBoundProvidersFor`). */
  providers: readonly ModelProvider[]
  hostId: string | null
}

function Mark({ provider }: { provider: ModelProvider }) {
  return (
    <ProviderMark
      id={provider.id}
      name={provider.name}
      icon={provider.icon}
      presetId={provider.presetId}
      isLocal={provider.isLocal}
      size={14}
    />
  )
}

/** Where a list would show a provider's models: its name and a link to where its models are ticked. */
export function ChooseModelsRows({
  providers,
  hostId,
  onLeave,
  className,
}: ChooseModelsProps & {
  /** Closes the menu the rows are in before Settings opens. */
  onLeave?: () => void
  className?: string
}) {
  const { t } = useTranslation('composer')
  if (providers.length === 0) return null
  return (
    <div className={cn('max-h-24 shrink-0 overflow-y-auto', className)}>
      {providers.map((provider) => (
        <div key={provider.id} className="flex h-7 items-center gap-2.5 px-2 text-small">
          <span className="grid w-4.5 shrink-0 place-items-center">
            <Mark provider={provider} />
          </span>
          <span className="min-w-0 flex-1 truncate text-left text-muted-foreground">
            {provider.name}
          </span>
          <Button
            variant="link"
            size="xs"
            className="shrink-0 px-0"
            aria-label={t('agentPicker.chooseModelsOf', { provider: provider.name })}
            onClick={() => {
              onLeave?.()
              openHostSettingsItem(hostId, 'providers', provider.id)
            }}
          >
            {t('agentPicker.chooseModels')}
          </Button>
        </div>
      ))}
    </div>
  )
}

/** The same as items of a dropdown menu. */
export function ChooseModelsItems({ providers, hostId }: ChooseModelsProps) {
  const { t } = useTranslation('composer')
  return providers.map((provider) => (
    <DropdownMenuItem
      key={provider.id}
      onClick={() => openHostSettingsItem(hostId, 'providers', provider.id)}
    >
      <Mark provider={provider} />
      <span className="min-w-0 flex-1 truncate">{provider.name}</span>
      <span className="shrink-0 text-hint text-tertiary">{t('agentPicker.chooseModels')}</span>
    </DropdownMenuItem>
  ))
}
