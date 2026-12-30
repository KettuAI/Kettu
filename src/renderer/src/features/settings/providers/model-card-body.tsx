// What the card beside a model chip says: the model's id, limits, abilities and prices.

import { PencilEdit02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatContextWindowCompact, formatModelPriceAmount } from '@shared/provider-model-display'
import { isModelMissingUpstream, type ModelPrice, type ProviderModel } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { SetButton } from '../controls'
import { shownModelFacts } from './shown-model-facts'

function CardPrice({ price, listPrice }: { price: ModelPrice; listPrice: boolean }) {
  const { t } = useTranslation('settings')
  const amounts = [
    [t('providers.models.inputPrice'), price.input],
    [t('providers.models.outputPrice'), price.output],
    [t('providers.models.cacheReadPrice'), price.cacheRead],
    [t('providers.models.cacheWritePrice'), price.cacheWrite],
  ] as const
  return (
    <div className="kmp-mcard__price">
      <p>
        <span>{t(listPrice ? 'providers.models.listPrice' : 'providers.models.price')}</span>
        <span>{t('providers.models.perMillionTokens')}</span>
      </p>
      <dl>
        {amounts.map(
          ([label, amount]) =>
            amount !== undefined && (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{formatModelPriceAmount(amount, price.currency)}</dd>
              </div>
            ),
        )}
      </dl>
      {listPrice && <small>{t('providers.models.listPriceHint')}</small>}
    </div>
  )
}

export function ModelCardBody({ model, onEdit }: { model: ProviderModel; onEdit?: () => void }) {
  const { t } = useTranslation('settings')
  const levelName = useLevelName()
  const facts = shownModelFacts(model)
  const name = model.name || model.id
  const yesNo = (able: boolean) =>
    t(able ? 'providers.models.supported' : 'providers.models.notSupported')
  const rows = [
    [t('providers.models.context'), formatContextWindowCompact(facts.context)],
    [t('providers.models.maxOutput'), formatContextWindowCompact(facts.maxOutput)],
    [
      t('providers.models.reasoning'),
      facts.levels.length > 0
        ? facts.levels.map((level) => levelName(level)).join(t('providers.models.levelSeparator'))
        : facts.reasoning === null
          ? null
          : yesNo(facts.reasoning),
    ],
    [t('providers.models.images'), facts.images === null ? null : yesNo(facts.images)],
  ].filter((row): row is [string, string] => row[1] !== null)
  return (
    <div className="kmp-mcard__body">
      <div className="kmp-mcard__h">
        <b>{name}</b>
        {model.isNew && <span className="kmp-new">{t('providers.models.new')}</span>}
        {isModelMissingUpstream(model) && (
          <span className="kmp-gone">{t('providers.models.gone')}</span>
        )}
        {onEdit && (
          <SetButton
            variant="ghost"
            size="sm"
            aria-label={t('providers.models.editNamed', { model: name })}
            icon={<Icon icon={PencilEdit02Icon} size={13} />}
            onClick={onEdit}
          />
        )}
      </div>
      {name !== model.id && <code>{model.id}</code>}
      {rows.length > 0 && (
        <dl className="kmp-mcard__facts">
          {rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {facts.price && <CardPrice price={facts.price} listPrice={facts.listPrice} />}
    </div>
  )
}
