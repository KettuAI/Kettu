// The parts of the model menu that only a user's own providers bring.

import { useTranslation } from 'react-i18next'
import type { ModelProvider } from '@shared/providers'
import { useRefresh } from '@renderer/components/refresh'
import { RefreshIcon } from '@renderer/components/refresh-icon'
import { mediumAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { refreshHostProviderModels } from '@renderer/stores/agent-providers'

const JUST_NOW_MS = 60_000

/** When the providers' models were last read, and a button that reads them now. */
export function MoreModelsFoot({
  hostId,
  providers,
}: {
  hostId: string | null
  providers: readonly ModelProvider[]
}) {
  const { t } = useTranslation('settings')
  const now = useNow()
  const { run, phase } = useRefresh()
  const read = providers.flatMap(({ modelsCheckedAt }) => modelsCheckedAt ?? [])
  const oldest = read.length > 0 ? Math.min(...read) : null
  return (
    <span className="kmp-fly-foot">
      <span>
        {phase === 'turning'
          ? t('providers.models.updating')
          : oldest === null
            ? t('providers.models.update')
            : now - oldest < JUST_NOW_MS
              ? t('providers.models.updatedNow')
              : t('providers.models.updatedAgo', { ago: mediumAgo(oldest, now) })}
      </span>
      <button
        type="button"
        aria-label={t('providers.models.update')}
        title={t('providers.models.update')}
        onClick={() =>
          void run(() =>
            refreshHostProviderModels(
              hostId,
              providers.map(({ id }) => id),
              true,
            ),
          )
        }
      >
        <RefreshIcon phase={phase} className="size-3.5" />
      </button>
    </span>
  )
}

export function NoModelFound({ query, onFind }: { query: string; onFind: () => void }) {
  const { t } = useTranslation('composer')
  return (
    <div className="kmp-fly-none">
      <b>{t('agentPicker.noModelNamed', { query })}</b>
      <span>
        {t('agentPicker.noModelNamedHint')}
        <button type="button" className="kmp-link" onClick={onFind}>
          {t('agentPicker.findProvider')}
        </button>
      </span>
    </div>
  )
}
