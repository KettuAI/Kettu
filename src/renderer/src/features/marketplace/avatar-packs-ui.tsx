// Marketplace Appearance & Bot Avatar Packs views:
// - Sub-filter bar (All / Themes / Bot avatars) under Marketplace › Appearance
// - 3-column interactive 5-state AvatarPackCard (Discover & Installed)
// - Interactive 5-state Pack Detail dialog with 56/38/22px scale comparison
// - Centered 2-column Apply to a Bot card picker dialog (v3 card-pick rule)

import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Delete02Icon,
  FolderOpenIcon,
  InformationCircleIcon,
  PlusSignIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  AVATAR_PACK_STATES,
  resolveAvatarLocalizedName,
  resolveAvatarPackLocaleText,
  type AvatarPackAvatar,
  type AvatarPackState,
  type InstalledAvatarPack,
  type MarketAvatarPackSample,
} from '@shared/avatar-packs'
import { collectAvatarRigAssets } from '@shared/avatar-rig'
import type { BotAvatarPalette } from '@shared/bots'
import { communityDescription, communityName, type CommunityItem } from '@shared/market-community'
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
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { BotFigureMark } from '@renderer/features/bots/bot-figure'
import { BotRig } from '@renderer/features/bots/bot-rig'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { openBotEditor, setMarketplaceTab } from '@renderer/stores/view'
import { LocalCatalogOffCard } from './catalog-off-card'
import { formatPublisherLabel } from './discover-model'
import { GetPill } from './discover-views'
import { PublisherField } from './market-card'
import { matchesText } from './model'
import { avatarPackReady } from './ready'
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
  onApply,
  onRemove,
}: {
  pack: InstalledAvatarPack
  usedCount: number
  hostId: string | null
  onOpenDetail: () => void
  onApply: () => void
  onRemove: () => void
}) {
  const { t, i18n } = useTranslation('marketplace')
  const [previewState, setPreviewState] = useState<AvatarPackState>('idle')
  const sample = pack.avatars.slice(0, 4)
  const localized = resolveAvatarPackLocaleText(pack, i18n.language)

  const meta =
    usedCount > 0
      ? t('appearance.usedByBots', { count: usedCount, avatars: pack.avatars.length })
      : t('appearance.unusedPack', { avatars: pack.avatars.length, states: pack.states.length })

  return (
    <article data-kettu-slot="marketplace-card" className="mx-ap-card">
      <div className="mx-ap-card__stage">
        <div className="mx-ap-card__strip">
          {sample.map((av) => (
            <PackAvatarThumb
              key={av.id}
              pack={pack}
              avatar={av}
              state={previewState}
              size={46}
              hostId={hostId}
            />
          ))}
        </div>
        <div className="mx-ap-card__states">
          <StateDotsBar value={previewState} onChange={setPreviewState} compact />
        </div>
      </div>
      <div className="mx-ap-card__body">
        <div className="mx-ap-card__head">
          <button
            type="button"
            className="mx-ap-card__title"
            title={localized.name}
            onClick={onOpenDetail}
          >
            {localized.name}
          </button>
          <GetPill
            state="use"
            label={t('appearance.apply')}
            ariaLabel={`${t('appearance.apply')} ${localized.name}`}
            onClick={onApply}
          />
        </div>
        {localized.description && (
          <div className="mx-ap-card__desc" title={localized.description}>
            {localized.description}
          </div>
        )}
        <div className="mx-ap-card__meta">
          <span>{meta}</span>
          <button
            type="button"
            className="inline-flex items-center gap-1 text-(--text-tertiary) hover:text-(--danger)"
            title={t('appearance.removePack')}
            onClick={onRemove}
          >
            <Icon icon={Delete02Icon} size={13} />
          </button>
        </div>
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
  const displayName = communityName(item, i18n.language)
  const displayDescription = communityDescription(item, i18n.language)
  const showStateDots = Boolean(installedPack) || stateCount > 1

  return (
    <article data-kettu-slot="marketplace-card" className="mx-ap-card">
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
      <div className="mx-ap-card__body">
        <div className="mx-ap-card__head">
          <span
            className="mx-ap-card__title"
            title={displayName}
            style={{ cursor: 'default', textDecoration: 'none' }}
          >
            {displayName}
          </span>
          {installedPack ? (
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
          )}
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
            {t('appearance.packFacts', { avatars: sampleCount, states: stateCount })}
          </span>
        </div>
      </div>
    </article>
  )
}

/** Interactive 5-state detail & scale inspection dialog for an installed Bot avatar pack. */
function AvatarPackDetailDialog({
  pack,
  hostId,
  open,
  onOpenChange,
  onPickToApply,
}: {
  pack: InstalledAvatarPack | null
  hostId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onPickToApply: (avatar: AvatarPackAvatar) => void
}) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  const [state, setState] = useState<AvatarPackState>('working')
  const [selectedId, setSelectedId] = useState<string | null>(null)

  if (!pack) return null
  const localizedPack = resolveAvatarPackLocaleText(pack, i18n.language)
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

        <DialogFooter>
          <UiButton
            size="md"
            onClick={() => {
              onOpenChange(false)
              onPickToApply(activeAvatar)
            }}
          >
            {t('appearance.applyNamed', { name: activeName })}
          </UiButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Centered 2-column card-pick dialog to apply a pack character to an existing Bot or create a new one. */
function ApplyAvatarToBotDialog({
  pack,
  avatar,
  hostId,
  open,
  onOpenChange,
}: {
  pack: InstalledAvatarPack | null
  avatar: AvatarPackAvatar | null
  hostId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t, i18n } = useTranslation(['marketplace', 'common'])
  const botsById = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const bots = useMemo(() => {
    const all = Object.values(botsById)
    if (hostId !== null) return all.filter((b) => (homes[b.id] ?? null) === hostId)
    // Packs installed on this computer can be transferred and applied to WSL2 / remote Bots too.
    return all.sort((a, b) => {
      const aLocal = (homes[a.id] ?? null) === null ? 0 : 1
      const bLocal = (homes[b.id] ?? null) === null ? 0 : 1
      return aLocal - bLocal
    })
  }, [botsById, homes, hostId])
  const applyPackAvatar = useBotsStore((s) => s.applyPackAvatar)
  const [pickedBotId, setPickedBotId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  if (!pack || !avatar) return null
  const avatarName = resolveAvatarLocalizedName(avatar.name, avatar.locales, i18n.language)
  const pickedBot = bots.find((b) => b.id === pickedBotId) ?? bots[0] ?? null

  const apply = async () => {
    if (!pickedBot) return
    setBusy(true)
    try {
      await applyPackAvatar(
        pickedBot.id,
        pack.id,
        avatar.id,
        avatar.mode === 'tinted' ? (avatar.defaultPalette ?? 'indigo') : undefined,
        { sourceHostId: hostId },
      )
      toast(t('appearance.appliedToast', { avatar: avatarName, bot: pickedBot.name }))
      onOpenChange(false)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('appearance.applyTitle', { name: avatarName })}</DialogTitle>
          <DialogDescription>
            {t('appearance.applyDesc', { pack: pack.name, count: pack.states.length })}
          </DialogDescription>
        </DialogHeader>

        <div>
          <div className="flex items-center justify-between text-caption text-(--text-secondary)">
            <span>{t('appearance.chooseBot')}</span>
            {pickedBot && (
              <span className="font-medium text-(--control-on)">{t('appearance.onePicked')}</span>
            )}
          </div>
          <div className="mx-ap-bot-cards">
            {bots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                className="mx-ap-bot-card"
                data-picked={pickedBot?.id === bot.id ? 'true' : undefined}
                onClick={() => setPickedBotId(bot.id)}
              >
                <BotAvatar
                  avatar={bot.avatar}
                  name={bot.name}
                  botId={bot.id}
                  size={36}
                  surface="sidebar"
                />
                <div className="min-w-0">
                  <b>{bot.name}</b>
                  <small>@{bot.handle}</small>
                </div>
              </button>
            ))}
            <button
              type="button"
              className="mx-ap-bot-card"
              onClick={() => {
                onOpenChange(false)
                openBotEditor(null, { hostId })
              }}
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-dashed border-(--border-strong) text-(--text-secondary)">
                <Icon icon={PlusSignIcon} size={16} />
              </span>
              <div className="min-w-0">
                <b>{t('appearance.createNewBot')}</b>
                <small>{t('appearance.createNewBotDesc')}</small>
              </div>
            </button>
          </div>
          <DialogNote tone="info" className="mt-3">
            {t('appearance.removeSafeNote')}
          </DialogNote>
        </div>

        <DialogFooter>
          <UiButton variant="outline" size="md" onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel')}
          </UiButton>
          <UiButton size="md" disabled={!pickedBot || busy} onClick={() => void apply()}>
            {pickedBot
              ? t('appearance.applyToBot', { bot: pickedBot.name })
              : t('appearance.apply')}
          </UiButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Installed › Appearance: Bot avatar packs 3-column grid (shown right under Installed Themes). */
export function InstalledAvatarPacksSection({
  query = '',
  compact = false,
}: {
  query?: string
  compact?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const hKey = avatarPackHostKey(scope.hostId)
  const packs = useAvatarPacksStore((s) => s.packsByHost[hKey] ?? EMPTY_AVATAR_PACKS)
  const refresh = useAvatarPacksStore((s) => s.refresh)
  const installFolder = useAvatarPacksStore((s) => s.installFolder)
  const remove = useAvatarPacksStore((s) => s.remove)
  const botsById = useBotsStore((s) => s.byId)
  const bots = useMemo(() => Object.values(botsById), [botsById])

  const [detailPack, setDetailPack] = useState<InstalledAvatarPack | null>(null)
  const [applyTarget, setApplyTarget] = useState<{
    pack: InstalledAvatarPack
    avatar: AvatarPackAvatar
  } | null>(null)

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

  const handleInstallFromFolder = async () => {
    if (isWeb || scope.hostId !== null) return
    const folder = await scope.api.dialogs.openProject()
    if (!folder) return
    try {
      const res = await installFolder(folder, scope.hostId)
      if (!res.ok) {
        toast(res.problems[0]?.message ?? t('appearance.installFailed'), undefined, {
          tone: 'warning',
        })
      } else {
        toast(t('appearance.installedToast', { name: res.pack.name }))
      }
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  const handleRemove = async (pack: InstalledAvatarPack) => {
    try {
      await remove(pack.id, scope.hostId)
      toast(t('appearance.removedToast', { name: pack.name }))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  if (compact && filtered.length === 0) return null

  return (
    <section className="mx-igroup">
      <div className="mx-igroup__head">
        <h2>{t('appearance.avatarPacksHeading')}</h2>
        <span className="mx-igroup__n">{filtered.length}</span>
        {!compact && !isWeb && scope.hostId === null && (
          <div className="mx-igroup__acts">
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={FolderOpenIcon} size={14} />}
              onClick={() => void handleInstallFromFolder()}
            >
              {t('appearance.installFromFolder')}
            </Button>
          </div>
        )}
      </div>

      {filtered.length === 0 ? (
        <div className="mx-ap-note">
          <Icon icon={InformationCircleIcon} size={14} />
          <span>{t('appearance.emptyInstalled')}</span>
        </div>
      ) : (
        <>
          <div className="mx-ap-grid">
            {filtered.map((pack) => (
              <InstalledAvatarPackCard
                key={pack.id}
                pack={pack}
                usedCount={usageCounts[pack.id] ?? 0}
                hostId={scope.hostId}
                onOpenDetail={() => setDetailPack(pack)}
                onApply={() => {
                  const first = pack.avatars[0]
                  if (first) setApplyTarget({ pack, avatar: first })
                }}
                onRemove={() => void handleRemove(pack)}
              />
            ))}
          </div>
          <div className="mx-ap-note">
            <Icon icon={InformationCircleIcon} size={14} />
            <span>{t('appearance.removeSafeNote')}</span>
          </div>
        </>
      )}

      <AvatarPackDetailDialog
        pack={detailPack}
        hostId={scope.hostId}
        open={detailPack !== null}
        onOpenChange={(open) => {
          if (!open) setDetailPack(null)
        }}
        onPickToApply={(avatar) => {
          if (detailPack) setApplyTarget({ pack: detailPack, avatar })
        }}
      />

      <ApplyAvatarToBotDialog
        pack={applyTarget?.pack ?? null}
        avatar={applyTarget?.avatar ?? null}
        hostId={scope.hostId}
        open={applyTarget !== null}
        onOpenChange={(open) => {
          if (!open) setApplyTarget(null)
        }}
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
  const [applyTarget, setApplyTarget] = useState<{
    pack: InstalledAvatarPack
    avatar: AvatarPackAvatar
  } | null>(null)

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
                      onApply={() => {
                        const first = pack.avatars[0]
                        if (first) setApplyTarget({ pack, avatar: first })
                      }}
                      onRemove={() => setMarketplaceTab('installed', 'themes')}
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
        onPickToApply={(avatar) => {
          if (detailPack) setApplyTarget({ pack: detailPack, avatar })
        }}
      />

      <ApplyAvatarToBotDialog
        pack={applyTarget?.pack ?? null}
        avatar={applyTarget?.avatar ?? null}
        hostId={scope.hostId}
        open={applyTarget !== null}
        onOpenChange={(open) => {
          if (!open) setApplyTarget(null)
        }}
      />
    </>
  )
}
