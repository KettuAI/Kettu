// The providers Kettu knows, to pick one from: all of them while adding, the first groups on the
// page that has none yet.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ProviderPreset } from '@shared/providers'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import {
  PARTNER_APPLY_URL,
  catalogGroupOf,
  openExternalUrl,
  presetBadge,
  presetDescription,
  presetDisplayName,
  type CatalogSearchResult,
} from './helpers'
import { PartnerStrip } from './partner-strip'

interface CatalogProps {
  /** How many of each preset were added. */
  addedCounts?: ReadonlyMap<string, number>
  onPick: (preset: ProviderPreset) => void
}

function Group({
  title,
  hint,
  end,
  children,
}: {
  title: string
  hint?: string
  end?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="kmp-cat-grp">
      <h3>
        <span>{title}</span>
        {hint && <small>{hint}</small>}
        {end && <span className="kmp-cat-grp__end">{end}</span>}
      </h3>
      {children}
    </section>
  )
}

function AddedCount({ count }: { count: number | undefined }) {
  const { t } = useTranslation('settings')
  return count ? (
    <span className="kmp-cat-tile__m">{t('providers.catalog.addedCount', { count })}</span>
  ) : null
}

function Tiles({
  presets,
  countOf,
  addedCounts,
  onPick,
}: CatalogProps & {
  presets: readonly ProviderPreset[]
  countOf?: (preset: ProviderPreset) => string | null
}) {
  return (
    <div className="kmp-cat-grid">
      {presets.map((preset) => {
        const count = countOf?.(preset)
        return (
          <button
            key={preset.id}
            type="button"
            className="kmp-cat-tile"
            onClick={() => onPick(preset)}
          >
            <ProviderMark
              id={preset.icon || preset.id}
              name={preset.name}
              iconSvg={preset.iconSvg}
              isLocal={preset.category === 'local'}
              size={18}
              boxSize={18}
            />
            <span className="kmp-cat-tile__n">{presetDisplayName(preset)}</span>
            {count && <span className="kmp-cat-tile__m">{count}</span>}
            <AddedCount count={addedCounts?.get(preset.id)} />
          </button>
        )
      })}
    </div>
  )
}

function Partners({
  presets,
  addedCounts,
  onPick,
}: CatalogProps & { presets: readonly ProviderPreset[] }) {
  const { t } = useTranslation('settings')
  // There is room for one strip; another partner that has one shows its card.
  const wide = presets.find((preset) => preset.banner)
  const wideCount = wide && addedCounts?.get(wide.id)
  const cards = presets.filter((preset) => preset !== wide)
  const grid = (
    <div className="kmp-cat-ads">
      {cards.map((preset) => {
        const badge = presetBadge(preset)
        const description = presetDescription(preset)
        return (
          <button
            key={preset.id}
            type="button"
            className="kmp-cat-ad"
            onClick={() => onPick(preset)}
          >
            <ProviderMark
              id={preset.icon || preset.id}
              name={preset.name}
              iconSvg={preset.iconSvg}
              size={28}
              boxSize={28}
            />
            <span className="kmp-cat-ad__t">
              <span className="kmp-cat-ad__head">
                <b>{presetDisplayName(preset)}</b>
                {badge && <span className="kmp-cat-ad__badge">{badge}</span>}
              </span>
              {description && <small>{description}</small>}
            </span>
            <AddedCount count={addedCounts?.get(preset.id)} />
          </button>
        )
      })}
    </div>
  )
  if (!wide?.banner) return grid
  return (
    <>
      <PartnerStrip
        preset={wide}
        banner={wide.banner}
        added={wideCount ? t('providers.catalog.addedCount', { count: wideCount }) : undefined}
        onPick={onPick}
      />
      {cards.length > 0 && grid}
    </>
  )
}

export function ProviderCatalog({
  presets,
  short = false,
  ...props
}: CatalogProps & {
  presets: readonly ProviderPreset[]
  /** Leaves out what few people start with. */
  short?: boolean
}) {
  const { t } = useTranslation('settings')
  const of = (group: ReturnType<typeof catalogGroupOf>) =>
    presets.filter((preset) => catalogGroupOf(preset) === group)
  const partners = of('partner')
  const groups = [
    { list: of('common'), title: t('providers.catalog.groupCommon') },
    {
      list: of('coding_plan'),
      title: t('providers.catalog.groupCodingPlans'),
      hint: t('providers.catalog.groupCodingPlansHint'),
    },
    ...(short
      ? []
      : [
          {
            list: of('more'),
            title: t('providers.catalog.groupMore'),
            hint: String(of('more').length),
          },
          {
            list: of('local'),
            title: t('providers.catalog.groupLocal'),
            hint: t('providers.catalog.groupLocalHint'),
          },
        ]),
  ]
  return (
    <>
      {partners.length > 0 && (
        <Group
          title={t('providers.catalog.groupPartners')}
          hint={t('providers.catalog.groupPartnersHint')}
          end={
            <button
              type="button"
              className="kmp-link"
              onClick={() => openExternalUrl(PARTNER_APPLY_URL)}
            >
              {t('providers.catalog.becomePartner')}
            </button>
          }
        >
          <Partners presets={partners} {...props} />
        </Group>
      )}
      {groups.map(
        ({ list, title, hint }) =>
          list.length > 0 && (
            <Group key={title} title={title} hint={hint}>
              <Tiles presets={list} {...props} />
            </Group>
          ),
      )}
    </>
  )
}

export function ProviderSearchResults({
  results,
  query,
  onCustom,
  ...props
}: CatalogProps & { results: CatalogSearchResult; query: string; onCustom: () => void }) {
  const { t } = useTranslation('settings')
  const { nameMatches, modelMatches } = results
  const counts = new Map(modelMatches.map(({ preset, count }) => [preset.id, count]))
  if (nameMatches.length === 0 && modelMatches.length === 0) {
    return (
      <p className="kmp-cat-end">
        {t('providers.catalog.noResults')}
        <button type="button" className="kmp-link" onClick={onCustom}>
          {t('providers.catalog.enterCustomAddress')}
        </button>
      </p>
    )
  }
  return (
    <>
      {nameMatches.length > 0 && (
        <Group title={t('providers.catalog.searchNameMatches')}>
          <Tiles presets={nameMatches} {...props} />
        </Group>
      )}
      {modelMatches.length > 0 && (
        <>
          <Group title={t('providers.catalog.searchModelMatches', { query })}>
            <Tiles
              presets={modelMatches.map(({ preset }) => preset)}
              countOf={(preset) => {
                const count = counts.get(preset.id)
                return count ? t('providers.list.modelCount', { count }) : null
              }}
              {...props}
            />
          </Group>
          <p className="kmp-cat-end">{t('providers.catalog.searchFootnote')}</p>
        </>
      )}
    </>
  )
}
