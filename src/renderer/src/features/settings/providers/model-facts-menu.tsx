import { ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import {
  showProviderModelFact,
  useProviderModelFacts,
  type ProviderModelFacts,
} from '@renderer/stores/provider-model-facts'
import { SetButton } from '../controls'
import { attachModelFactsGlide } from './providers-glide'

function FactRow({
  fact,
  label,
  hint,
}: {
  fact: keyof ProviderModelFacts
  label: string
  hint?: string
}) {
  const shown = useProviderModelFacts((state) => state[fact])
  return (
    <label className="kmp-show__row">
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
      <Switch
        size="sm"
        checked={shown}
        onCheckedChange={(next) => showProviderModelFact(fact, next)}
      />
    </label>
  )
}

/** What a list of models says beside each name. */
export function ModelFactsMenu() {
  const { t } = useTranslation('settings')
  return (
    <Popover>
      <PopoverTrigger
        render={
          <SetButton variant="ghost" size="sm" icon={<Icon icon={ViewIcon} size={14} />}>
            {t('providers.models.show')}
          </SetButton>
        }
      />
      <PopoverContent align="end" className="kmp-show">
        <div ref={attachModelFactsGlide} className="kmp-glide">
          <FactRow
            fact="price"
            label={t('providers.models.showPrice')}
            hint={t('providers.models.showPriceHint')}
          />
          <FactRow fact="context" label={t('providers.models.showContext')} />
        </div>
      </PopoverContent>
    </Popover>
  )
}
