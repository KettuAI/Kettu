// Marketplace Appearance & Bot Avatar Packs views:
// - Sub-filter bar (All / Themes / Bot avatars) under Marketplace › Appearance
// - 3-column interactive 5-state AvatarPackCard (Discover & Installed)
// - Interactive 5-state Pack Detail dialog with 56/38/22px scale comparison
// The Marketplace only installs and uninstalls packs: a Bot's avatar changes in Bot settings,
// which "Change in Bot settings" opens with its avatar picker.

import { packFiles } from './installed-text'
import { useInstalledText } from './use-item-text'
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowRight01Icon, InformationCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  AVATAR_PACK_STATES,
  resolveAvatarLocalizedName,
  type AvatarPackAvatar,
  type AvatarPackState,
  type InstalledAvatarPack,
  type MarketAvatarPackSample,
} from '@shared/avatar-packs'
import { collectAvatarRigAssets } from '@shared/avatar-rig'
import type { BotAvatarPalette } from '@shared/bots'
import { itemText, type CommunityItem } from '@shared/market-community'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Button as UiButton } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { toast } from '@renderer/components/ui/toast'
import { BotFigureMark } from '@renderer/features/bots/bot-figure'
import { BotRig } from '@renderer/features/bots/bot-rig'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  retainAvatarPackAssets,
  retainAvatarPackPreviewAssets,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { LocalCatalogOffCard } from './catalog-off-card'
import { formatPublisherLabel } from './discover-model'
import { GetPill } from './discover-views'
import { MarketCardPart } from './item-parts'
import { PublisherField } from './market-card'
import { matchesText } from './model'
import { avatarPackReady, chooseBotAvatar } from './ready'
import './avatar-packs.css'

const TINTED_STYLE: Record<BotAvatarPalette, CSSProperties> = {
  fox: {
    backgroundColor: 'var(--bot-avatar-fox-bg)',
    color: 'var(--bot-avatar-fox-fg)',
    '--c': 'var(--bot-avatar-fox-paper)',
  } as CSSProperties,
  slate: {
    backgroundColor: 'var(--bot-avatar-slate-bg)',
    color: 'var(--bot-avatar-slate-fg)',
    '--c': 'var(--bot-avatar-slate-paper)',
  } as CSSProperties,
  sage: {
    backgroundColor: 'var(--bot-avatar-sage-bg)',
    color: 'var(--bot-avatar-sage-fg)',
    '--c': 'var(--bot-avatar-sage-paper)',
  } as CSSProperties,
  indigo: {
    backgroundColor: 'var(--bot-avatar-indigo-bg)',
    color: 'var(--bot-avatar-indigo-fg)',
    '--c': 'var(--bot-avatar-indigo-paper)',
  } as CSSProperties,
  amber: {
    backgroundColor: 'var(--bot-avatar-amber-bg)',
    color: 'var(--bot-avatar-amber-fg)',
    '--c': 'var(--bot-avatar-amber-paper)',
  } as CSSProperties,
  rose: {
    backgroundColor: 'var(--bot-avatar-rose-bg)',
    color: 'var(--bot-avatar-rose-fg)',
    '--c': 'var(--bot-avatar-rose-paper)',
  } as CSSProperties,
  cyan: {
    backgroundColor: 'var(--bot-avatar-cyan-bg)',
    color: 'var(--bot-avatar-cyan-fg)',
    '--c': 'var(--bot-avatar-cyan-paper)',
  } as CSSProperties,
  plum: {
    backgroundColor: 'var(--bot-avatar-plum-bg)',
    color: 'var(--bot-avatar-plum-fg)',
    '--c': 'var(--bot-avatar-plum-paper)',
  } as CSSProperties,
}

function PackAvatarThumb({
  pack,
  avatar,
  state,
  size = 46,
  hostId = null,
  showMark = true,
}: {
  pack: InstalledAvatarPack
  avatar: AvatarPackAvatar
  state: AvatarPackState
  size?: number
  hostId?: string | null
  showMark?: boolean
}) {
  const hKey = avatarPackHostKey(hostId)
  const targetRel = avatar.states[state] ?? avatar.states.idle
  const cacheKey = `${hKey}:${pack.id}:${targetRel}`
  const rigAssetPaths = useMemo(
    () => (avatar.rig ? collectAvatarRigAssets(avatar.rig) : []),
    [avatar.rig],
  )
  const allAssets = useAvatarPacksStore((s) => s.assets)
  const cached = allAssets[cacheKey]
  const ensureAsset = useAvatarPacksStore((s) => s.ensureAsset)

  useEffect(() => {
    const keys = rigAssetPaths.map((rel) => `${hKey}:${pack.id}:${rel}`)
    if (state !== 'idle' || !pack.previews?.[avatar.id]) keys.push(cacheKey)
    if (keys.length === 0) return
    return retainAvatarPackAssets(keys)
  }, [cacheKey, state, pack.id, pack.previews, avatar.id, rigAssetPaths, hKey])

  useEffect(() => {
    if (state !== 'idle' || !pack.previews?.[avatar.id]) {
      if (!cached) void ensureAsset(pack.id, targetRel, hostId)
    }
    for (const rel of rigAssetPaths) {
      if (!allAssets[`${hKey}:${pack.id}:${rel}`]) {
        void ensureAsset(pack.id, rel, hostId)
      }
    }
  }, [
    state,
    pack.id,
    pack.previews,
    avatar.id,
    targetRel,
    cached,
    rigAssetPaths,
    allAssets,
    hKey,
    ensureAsset,
    hostId,
  ])

  const rigAssets = useMemo(() => {
    if (rigAssetPaths.length === 0) return undefined
    const map: Record<string, string> = {}
    for (const rel of rigAssetPaths) {
      const url = allAssets[`${hKey}:${pack.id}:${rel}`]
      if (url) map[rel] = url
    }
    return map
  }, [rigAssetPaths, allAssets, hKey, pack.id])
  const rigReady = Boolean(avatar.rig) && rigAssetPaths.every((rel) => Boolean(rigAssets?.[rel]))

  const src = (state === 'idle' ? pack.previews?.[avatar.id] : cached) ?? pack.previews?.[avatar.id]
  const style: CSSProperties = {
    ...(avatar.mode === 'tinted'
      ? TINTED_STYLE[avatar.defaultPalette ?? 'indigo']
      : TINTED_STYLE.slate),
    ['--ap-sz' as string]: `${size}px`,
  }
  const animate = size >= 32

  return (
    <span
      className="mx-ap-tile"
      style={style}
      data-paused={state === 'paused' ? 'true' : undefined}
    >
      {rigReady && avatar.rig ? (
        <BotRig rig={avatar.rig} state={state} animate={animate} assets={rigAssets} />
      ) : src ? (
        <span className="kba-pack-live" data-state={state} data-live={animate ? '' : undefined}>
          <img src={src} alt={avatar.name} draggable={false} className="kba-pack-live__img" />
        </span>
      ) : null}
      {showMark && size >= 28 && state !== 'idle' && (
        <span className="kbf" data-state={state} data-marks="">
          <BotFigureMark state={state} />
        </span>
      )}
    </span>
  )
}

function StateDotsBar({
  value,
  onChange,
  compact = true,
}: {
  value: AvatarPackState
  onChange: (next: AvatarPackState) => void
  compact?: boolean
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="mx-ap-sdots" role="group" aria-label={t('appearance.previewStates')}>
      {AVATAR_PACK_STATES.map((st) => (
        <button
          key={st}
          type="button"
          className="mx-ap-sdot"
          data-st={st}
          aria-pressed={value === st}
          title={t(`appearance.states.${st}`)}
          onClick={() => onChange(st)}
        >
          <i aria-hidden="true" />
          <span>
            {compact && st === 'needs'
              ? t('appearance.states.needsShort')
              : t(`appearance.states.${st}`)}
          </span>
        </button>
      ))}
    </div>
  )
}

function CommunitySampleThumb({
  sample,
  previews,
  state,
  size = 46,
  hostId = null,
}: {
  sample: MarketAvatarPackSample
  previews: Partial<Record<AvatarPackState, string>> | undefined
  state: AvatarPackState
  size?: number
  hostId?: string | null
}) {
  const hKey = avatarPackHostKey(hostId)
  const targetAsset = sample.states[state] ?? sample.states.idle
  const cacheKey = targetAsset ? `${hKey}:${targetAsset.sha256.toLowerCase()}` : null
  const cached = useAvatarPacksStore((s) => (cacheKey ? s.previewAssets[cacheKey] : undefined))
  const ensurePreviewAsset = useAvatarPacksStore((s) => s.ensurePreviewAsset)

  const preloaded =
    previews?.[state] ?? (targetAsset === sample.states.idle ? previews?.idle : undefined)

  useEffect(() => {
    if (!cacheKey || preloaded) return
    return retainAvatarPackPreviewAssets([cacheKey])
  }, [cacheKey, preloaded])

  useEffect(() => {
    if (!targetAsset || preloaded || cached) return
    void ensurePreviewAsset(targetAsset, hostId)
  }, [targetAsset, preloaded, cached, ensurePreviewAsset, hostId])

  const src = preloaded ?? cached ?? previews?.idle
  const style: CSSProperties = {
    ...(sample.mode === 'tinted' ? TINTED_STYLE[sample.palette ?? 'indigo'] : TINTED_STYLE.slate),
    ['--ap-sz' as string]: `${size}px`,
  }

  return (
    <span
      className="mx-ap-tile"
      style={style}
      data-paused={state === 'paused' ? 'true' : undefined}
    >
      {src ? (
        <span className="kba-pack-live" data-state={state} data-live={size >= 32 ? '' : undefined}>
          <img src={src} alt={sample.name} draggable={false} className="kba-pack-live__img" />
        </span>
      ) : (
        <span className="text-caption font-semibold uppercase">{sample.name.slice(0, 2)}</span>
      )}
      {size >= 28 && state !== 'idle' && (
        <span className="kbf" data-state={state} data-marks="">
          <BotFigureMark state={state} />
        </span>
      )}
    </span>
  )
}

/** 3-column visual card for an installed Bot avatar pack with live 5-state expression preview. */
export function InstalledAvatarPackCard({
  pack,
  usedCount,
  hostId,
  onOpenDetail,
}: {
  pack: InstalledAvatarPack
  usedCount: number
  hostId: string | null
  onOpenDetail: () => void
}) {
  const { t } = useTranslation('marketplace')
  // As the Ready toast does: no Bot, no button; one opens its picker, more ask which first.
  const hasBots = useBotsStore((s) => Object.keys(s.byId).length > 0)
  const sample = pack.avatars.slice(0, 4)
  const localized = useInstalledText().avatarPack(pack)
  // Packs keep their publisher's handle only; Kettu's own publisher is the verified one.
  const official = pack.source.kind === 'marketplace' && pack.source.handle === 'kettu-labs'
  const author =
    pack.source.kind === 'marketplace' && pack.source.handle
      ? formatPublisherLabel(pack.source.handle, official)
      : pack.source.kind === 'github'
        ? pack.source.repo
        : null

  const meta =
    usedCount > 0
      ? t('v5.installed.avatars.usedBy', { avatars: pack.avatars.length, count: usedCount })
      : t('v5.installed.avatars.unused', { avatars: pack.avatars.length })

  return (
    <article data-kettu-slot="marketplace-card" className="mx-ap-card">
      <button type="button" className="mx-ap-card__stage" onClick={onOpenDetail}>
        <div className="mx-ap-card__strip">
          {sample.map((av) => (
            <PackAvatarThumb
              key={av.id}
              pack={pack}
              avatar={av}
              state="idle"
              size={46}
              hostId={hostId}
            />
          ))}
        </div>
      </button>
      <div className="mx-ap-card__body">
        <button type="button" className="mx-ap-card__title" onClick={onOpenDetail}>
          {localized.name}
        </button>
        {author && <PublisherField name={author} verified={official} size={12} />}
        <div className="mx-ap-card__meta">
          <span>{meta}</span>
        </div>
        {hasBots && (
          <div className="mx-ap-card__acts">
            <Button
              size="sm"
              variant="secondary"
              iconRight={<Icon icon={ArrowRight01Icon} size={13} />}
              onClick={chooseBotAvatar}
            >
              {t('v5.installed.avatars.goToBot')}
            </Button>
          </div>
        )}
      </div>
    </article>
  )
}

/** 3-column visual card for a Marketplace community avatar-pack listing before or after install. */
export function CommunityAvatarPackCard({
  item,
  installedPack,
  hostId = null,
  busy,
  onInstall,
  onOpenInstalled,
}: {
  item: CommunityItem
  installedPack: InstalledAvatarPack | undefined
  hostId?: string | null
  busy: boolean
  onInstall: () => void
  onOpenInstalled: () => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const [previewState, setPreviewState] = useState<AvatarPackState>('idle')
  const summary = item.avatarPack
  const sampleCount = summary?.count ?? installedPack?.avatars.length ?? 0
  const stateCount = summary?.states.length ?? installedPack?.states.length ?? 1
  const { name: displayName, description: displayDescription } = itemText(
    item,
    installedPack ? packFiles(installedPack) : null,
    i18n.language,
  )
  const showStateDots = Boolean(installedPack) || stateCount > 1

  const facts = t('appearance.packFacts', { avatars: sampleCount, states: stateCount })
  const stage = (
    <div className="mx-ap-card__stage">
      <div className="mx-ap-card__strip">
        {installedPack
          ? installedPack.avatars
              .slice(0, 4)
              .map((av) => (
                <PackAvatarThumb
                  key={av.id}
                  pack={installedPack}
                  avatar={av}
                  state={previewState}
                  size={46}
                  hostId={hostId}
                />
              ))
          : (summary?.sample ?? [])
              .slice(0, 4)
              .map((av) => (
                <CommunitySampleThumb
                  key={av.id}
                  sample={av}
                  previews={item.avatarPackPreviews?.[av.id]}
                  state={previewState}
                  size={46}
                  hostId={hostId}
                />
              ))}
      </div>
      {showStateDots && (
        <div className="mx-ap-card__states">
          <StateDotsBar value={previewState} onChange={setPreviewState} compact />
        </div>
      )}
    </div>
  )
  const button = installedPack ? (
    <GetPill
      state="use"
      label={t('appearance.useInBots')}
      ariaLabel={`${t('appearance.useInBots')} ${displayName}`}
      onClick={onOpenInstalled}
    />
  ) : (
    <GetPill
      state={busy ? 'busy' : 'install'}
      label={busy ? t('row.installing') : t('row.install')}
      ariaLabel={`${busy ? t('row.installing') : t('row.install')} ${displayName}`}
      onClick={onInstall}
    />
  )

  return (
    <MarketCardPart
      kind="avatarPack"
      kindName={null}
      name={displayName}
      publisher={formatPublisherLabel(item.handle, item.official)}
      verified={item.official}
      description={displayDescription || null}
      fact={facts}
      picture={stage}
      action={button}
    >
      <article data-kettu-slot="marketplace-card" className="mx-ap-card">
        {stage}
        <div className="mx-ap-card__body">
          <div className="mx-ap-card__head">
            <span
              className="mx-ap-card__title"
              title={displayName}
              style={{ cursor: 'default', textDecoration: 'none' }}
            >
              {displayName}
            </span>
            {button}
          </div>
          {displayDescription && (
            <div className="mx-ap-card__desc" title={displayDescription}>
              {displayDescription}
            </div>
          )}
          <div className="mx-ap-card__meta">
            <span>
              <PublisherField
                name={formatPublisherLabel(item.handle, item.official)}
                verified={item.official}
                size={12}
              />
              {' · '}
              {facts}
            </span>
          </div>
        </div>
      </article>
    </MarketCardPart>
  )
}

/** Interactive 5-state detail & scale inspection dialog for an installed Bot avatar pack. */
function AvatarPackDetailDialog({
  pack,
  hostId,
  open,
  onOpenChange,
  onRemove,
}: {
  pack: InstalledAvatarPack | null
  hostId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Uninstalls the pack; absent where the pack is only shown. */
  onRemove?: (pack: InstalledAvatarPack) => void
}) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  // As the Ready toast does: no Bot, no button; one opens its picker, more ask which first.
  const hasBots = useBotsStore((s) => Object.keys(s.byId).length > 0)
  const [state, setState] = useState<AvatarPackState>('working')
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const texts = useInstalledText()

  if (!pack) return null
  const localizedPack = texts.avatarPack(pack)
  const activeAvatar = pack.avatars.find((a) => a.id === selectedId) ?? pack.avatars[0]!
  const activeName = resolveAvatarLocalizedName(
    activeAvatar.name,
    activeAvatar.locales,
    i18n.language,
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" showCloseButton>
        <DialogHeader>
          <DialogTitle>{localizedPack.name}</DialogTitle>
          <DialogDescription>
            {localizedPack.description ||
              t('appearance.packFacts', {
                avatars: pack.avatars.length,
                states: pack.states.length,
              })}
          </DialogDescription>
        </DialogHeader>

        <div className="mx-ap-stage">
          <div className="mx-ap-stage__bar">
            <StateDotsBar value={state} onChange={setState} compact={false} />
            <span className="text-caption text-(--text-tertiary)">
              {t('appearance.clickToInspect')}
            </span>
          </div>
          <div className="mx-ap-stage__grid">
            {pack.avatars.map((av) => {
              const nm = resolveAvatarLocalizedName(av.name, av.locales, i18n.language)
              return (
                <button
                  key={av.id}
                  type="button"
                  className="mx-ap-char"
                  data-selected={av.id === activeAvatar.id ? 'true' : undefined}
                  onClick={() => setSelectedId(av.id)}
                >
                  <PackAvatarThumb
                    pack={pack}
                    avatar={av}
                    state={state}
                    size={54}
                    hostId={hostId}
                  />
                  <span className="mx-ap-char__name">{nm}</span>
                </button>
              )
            })}
          </div>
          <div className="mx-ap-scales">
            <span>
              {t('appearance.selectedChar')} <b className="text-(--text-primary)">{activeName}</b>
            </span>
            <div className="mx-ap-scales__list">
              <span className="mx-ap-scales__item">
                <PackAvatarThumb
                  pack={pack}
                  avatar={activeAvatar}
                  state={state}
                  size={48}
                  hostId={hostId}
                />
                <span>56 px</span>
              </span>
              <span className="mx-ap-scales__item">
                <PackAvatarThumb
                  pack={pack}
                  avatar={activeAvatar}
                  state={state}
                  size={34}
                  hostId={hostId}
                  showMark={false}
                />
                <span>38 px</span>
              </span>
              <span className="mx-ap-scales__item">
                <PackAvatarThumb
                  pack={pack}
                  avatar={activeAvatar}
                  state={state}
                  size={22}
                  hostId={hostId}
                  showMark={false}
                />
                <span>22 px</span>
              </span>
            </div>
          </div>
        </div>

        <DialogNote tone="info">{t('marketplace:v5.installed.avatars.changeInBot')}</DialogNote>
        <DialogFooter>
          {onRemove && (
            <UiButton
              size="md"
              variant="ghost"
              onClick={() => {
                onOpenChange(false)
                onRemove(pack)
              }}
            >
              {t('marketplace:appearance.removePack')}
            </UiButton>
          )}
          {hasBots && (
            <UiButton
              size="md"
              onClick={() => {
                onOpenChange(false)
                chooseBotAvatar()
              }}
            >
              {t('marketplace:v5.installed.avatars.goToBot')}
            </UiButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function InstalledAvatarPacksSection({ query = '' }: { query?: string }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const hKey = avatarPackHostKey(scope.hostId)
  const packs = useAvatarPacksStore((s) => s.packsByHost[hKey] ?? EMPTY_AVATAR_PACKS)
  const refresh = useAvatarPacksStore((s) => s.refresh)
  const remove = useAvatarPacksStore((s) => s.remove)
  const botsById = useBotsStore((s) => s.byId)
  const bots = useMemo(() => Object.values(botsById), [botsById])

  const [detailPack, setDetailPack] = useState<InstalledAvatarPack | null>(null)

  useEffect(() => {
    void refresh(scope.hostId)
  }, [scope.hostId, refresh])

  const usageCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const bot of bots) {
      if (bot.avatar.kind === 'pack') {
        counts[bot.avatar.packId] = (counts[bot.avatar.packId] ?? 0) + 1
      }
    }
    return counts
  }, [bots])

  const filtered = useMemo(() => {
    const q = query.trim()
    if (!q) return packs
    return packs.filter((p) => matchesText([p.name, p.description, p.id], q))
  }, [packs, query])

  const handleRemove = async (pack: InstalledAvatarPack) => {
    try {
      await remove(pack.id, scope.hostId)
      toast(t('appearance.removedToast', { name: pack.name }))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  return (
    <section className="mx-igroup">
      {filtered.length === 0 ? (
        <div className="mx-ap-note">
          <Icon icon={InformationCircleIcon} size={14} />
          <span>{t('appearance.emptyInstalled')}</span>
        </div>
      ) : (
        <div className="mx-ap-grid">
          {filtered.map((pack) => (
            <InstalledAvatarPackCard
              key={pack.id}
              pack={pack}
              usedCount={usageCounts[pack.id] ?? 0}
              hostId={scope.hostId}
              onOpenDetail={() => setDetailPack(pack)}
            />
          ))}
        </div>
      )}

      <AvatarPackDetailDialog
        pack={detailPack}
        hostId={scope.hostId}
        open={detailPack !== null}
        onOpenChange={(open) => {
          if (!open) setDetailPack(null)
        }}
        onRemove={(pack) => void handleRemove(pack)}
      />
    </section>
  )
}

export type AppearanceFilter = 'all' | 'themes' | 'avatars'

/** Discover › Appearance view with All / Themes / Bot avatars sub-filter bar. */
export function AppearanceDiscoverView({
  communityAvatarPacks,
  themesCount,
  themesCountOpen = false,
  themesContent,
  filter,
  onFilterChange,
}: {
  communityAvatarPacks: CommunityItem[]
  themesCount: number
  themesCountOpen?: boolean
  themesContent: ReactNode
  filter?: AppearanceFilter
  onFilterChange?: (next: AppearanceFilter) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const hKey = avatarPackHostKey(scope.hostId)
  const installedPacks = useAvatarPacksStore((s) => s.packsByHost[hKey] ?? EMPTY_AVATAR_PACKS)
  const refresh = useAvatarPacksStore((s) => s.refresh)
  const installMarketplace = useAvatarPacksStore((s) => s.installMarketplace)
  const removePack = useAvatarPacksStore((s) => s.remove)
  const [localSub, setLocalSub] = useState<AppearanceFilter>('all')
  const sub = filter ?? localSub
  const setSub = (next: AppearanceFilter) => {
    setLocalSub(next)
    onFilterChange?.(next)
  }
  const [busyId, setBusyId] = useState<string | null>(null)
  const [detailPack, setDetailPack] = useState<InstalledAvatarPack | null>(null)

  useEffect(() => {
    void refresh(scope.hostId)
  }, [scope.hostId, refresh])

  const installedByListing = useMemo(() => {
    const map = new Map<string, InstalledAvatarPack>()
    for (const p of installedPacks) {
      if (p.source.kind === 'marketplace') map.set(p.source.listingId, p)
    }
    return map
  }, [installedPacks])

  const avatarCount = Math.max(communityAvatarPacks.length, installedPacks.length)
  const showAvatars = sub === 'all' || sub === 'avatars'
  const showThemes = sub === 'all' || sub === 'themes'

  const handleInstall = async (item: CommunityItem) => {
    setBusyId(item.id)
    try {
      const pack = await installMarketplace(item.id, scope.hostId)
      avatarPackReady(
        scope,
        pack.name,
        () => void removePack(pack.id, scope.hostId).catch(() => {}),
      )
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <>
      <div className="mx-ap-subbar">
        <div className="mx-ap-subpills" role="group" aria-label={t('appearance.subFilterLabel')}>
          <button
            type="button"
            className="mx-ap-subpill"
            aria-pressed={sub === 'all'}
            onClick={() => setSub('all')}
          >
            {t('page.tabs.all')}
            <small>
              {themesCountOpen
                ? t('sections.countOpen', { count: themesCount + avatarCount })
                : themesCount + avatarCount}
            </small>
          </button>
          <button
            type="button"
            className="mx-ap-subpill"
            aria-pressed={sub === 'themes'}
            onClick={() => setSub('themes')}
          >
            {t('appearance.subThemes')}
            <small>
              {themesCountOpen ? t('sections.countOpen', { count: themesCount }) : themesCount}
            </small>
          </button>
          <button
            type="button"
            className="mx-ap-subpill"
            aria-pressed={sub === 'avatars'}
            onClick={() => setSub('avatars')}
          >
            {t('appearance.subAvatars')}
            <small>{avatarCount}</small>
          </button>
        </div>
        <span className="mx-ap-subnote">{t('appearance.subNote')}</span>
      </div>

      {showThemes && themesContent}

      {showAvatars && (
        <section className="mx-dsec">
          <div className="mx-sechead">
            <h2>{t('appearance.avatarPacksHeading')}</h2>
            <span className="mx-sechead__n">{avatarCount}</span>
            <span className="mx-sechead__sub">{t('appearance.avatarPacksSub')}</span>
          </div>
          {communityAvatarPacks.length > 0 ? (
            <div className="mx-ap-grid">
              {communityAvatarPacks.map((item) => {
                const installed = installedByListing.get(item.id)
                return (
                  <CommunityAvatarPackCard
                    key={item.id}
                    item={item}
                    installedPack={installed}
                    hostId={scope.hostId}
                    busy={busyId === item.id}
                    onInstall={() => void handleInstall(item)}
                    onOpenInstalled={() => {
                      if (installed) setDetailPack(installed)
                    }}
                  />
                )
              })}
            </div>
          ) : (
            <>
              {catalogOff && <LocalCatalogOffCard />}
              {installedPacks.length > 0 ? (
                <div className="mx-ap-grid" style={catalogOff ? { marginTop: 16 } : undefined}>
                  {installedPacks.map((pack) => (
                    <InstalledAvatarPackCard
                      key={pack.id}
                      pack={pack}
                      usedCount={0}
                      hostId={scope.hostId}
                      onOpenDetail={() => setDetailPack(pack)}
                    />
                  ))}
                </div>
              ) : !catalogOff ? (
                <div className="mx-ap-note">
                  <Icon icon={InformationCircleIcon} size={14} />
                  <span>{t('appearance.emptyDiscover')}</span>
                </div>
              ) : null}
            </>
          )}
        </section>
      )}

      <AvatarPackDetailDialog
        pack={detailPack}
        hostId={scope.hostId}
        open={detailPack !== null}
        onOpenChange={(open) => {
          if (!open) setDetailPack(null)
        }}
      />
    </>
  )
}
