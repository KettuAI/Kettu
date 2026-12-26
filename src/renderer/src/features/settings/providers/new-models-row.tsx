import { useTranslation } from 'react-i18next'
import { PROVIDER_NEW_MODELS, type ProviderNewModels } from '@shared/providers'
import { SettingSelect } from '../controls'

/** What happens with the models a source lists for the first time. */
export function NewModelsRow({
  policy,
  onChange,
}: {
  policy: ProviderNewModels
  onChange: (policy: ProviderNewModels) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <div className="kmp-models__foot">
      <span>
        {t('providers.newModels.title')}
        <small>{t(`providers.newModels.${policy}Hint`)}</small>
      </span>
      <SettingSelect
        label={t('providers.newModels.title')}
        value={policy}
        className="w-auto"
        options={PROVIDER_NEW_MODELS.map((value) => ({
          value,
          label: t(`providers.newModels.${value}`),
        }))}
        onChange={onChange}
      />
    </div>
  )
}
