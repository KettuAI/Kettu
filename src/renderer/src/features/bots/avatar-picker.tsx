// Bot avatar picker: twelve origami animals, installed Bot avatar packs (multi-pack stacking
// with optional 5-state expressions), 1-2 character monogram in eight palettes, or uploaded image.

import { useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties } from 'react'
import { ArrowRight01Icon, ImageUploadIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  mergeAvatarPickerPacks,
  resolveAvatarLocalizedName,
  type AvatarPackAvatar,
  type InstalledAvatarPack,
} from '@shared/avatar-packs'
import { collectAvatarRigAssets } from '@shared/avatar-rig'
import { BOT_AVATAR_EXT, BOT_AVATAR_TARGET_PX, encodeSquareAvatar } from '@shared/bot-avatar-image'
import {
  BOT_AVATAR_PALETTES,
  BOT_AVATAR_PRESETS,
  botAvatarPreset,
  type BotAvatar as BotAvatarSpec,
  type BotAvatarMimeType,
  type BotAvatarPalette,
} from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { Segmented, SetButton, SetInput } from '@renderer/features/settings/controls'
import {
  avatarPackHostKey,
  EMPTY_AVATAR_PACKS,
  retainAvatarPackAssets,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { openMarketplace } from '@renderer/stores/view'
import { BotAvatar, BotPresetGlyph } from './bot-avatar'
import { BotRig } from './bot-rig'
import './bot-editor.css'

type Tab = 'preset' | 'monogram' | 'upload'

const SWATCH_COLOR: Record<BotAvatarPalette, CSSProperties> = {
  fox: { backgroundColor: 'var(--bot-avatar-fox-fg)' },
  slate: { backgroundColor: 'var(--bot-avatar-slate-fg)' },
  sage: { backgroundColor: 'var(--bot-avatar-sage-fg)' },
  indigo: { backgroundColor: 'var(--bot-avatar-indigo-fg)' },
  amber: { backgroundColor: 'var(--bot-avatar-amber-fg)' },
  rose: { backgroundColor: 'var(--bot-avatar-rose-fg)' },
  cyan: { backgroundColor: 'var(--bot-avatar-cyan-fg)' },
  plum: { backgroundColor: 'var(--bot-avatar-plum-fg)' },
}

const TINTED_TILE_STYLE: Record<BotAvatarPalette, CSSProperties> = {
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

function PickerPackTile({
  pack,
  avatar,
  active,
  palette,
  hostId,
  avName,
}: {
  pack: InstalledAvatarPack
  avatar: AvatarPackAvatar
  active: boolean
  palette: BotAvatarPalette
  hostId: string | null
  avName: string
}) {
  const hKey = avatarPackHostKey(hostId)
  const rigPaths = useMemo(
    () => (active && avatar.rig ? collectAvatarRigAssets(avatar.rig) : []),
    [active, avatar.rig],
  )
  const allAssets = useAvatarPacksStore((s) => (rigPaths.length > 0 ? s.assets : null))
  const ensureAsset = useAvatarPacksStore((s) => s.ensureAsset)

  useEffect(() => {
    if (rigPaths.length === 0) return
    return retainAvatarPackAssets(rigPaths.map((rel) => `${hKey}:${pack.id}:${rel}`))
  }, [rigPaths, hKey, pack.id])

  useEffect(() => {
    for (const rel of rigPaths) {
      if (!allAssets?.[`${hKey}:${pack.id}:${rel}`]) {
        void ensureAsset(pack.id, rel, hostId)
      }
    }
  }, [rigPaths, allAssets, hKey, pack.id, hostId, ensureAsset])

  const rigAssets = useMemo(() => {
    if (rigPaths.length === 0 || !allAssets) return undefined
    const map: Record<string, string> = {}
    for (const rel of rigPaths) {
      const url = allAssets[`${hKey}:${pack.id}:${rel}`]
      if (url) map[rel] = url
    }
    return map
  }, [rigPaths, allAssets, hKey, pack.id])
  const rigReady =
    active && Boolean(avatar.rig) && rigPaths.every((rel) => Boolean(rigAssets?.[rel]))

  const previewUrl = pack.previews?.[avatar.id]
  const tileStyle = avatar.mode === 'tinted' ? TINTED_TILE_STYLE[palette] : TINTED_TILE_STYLE.slate

  return (
    <span className="kbe-origami-btn__img overflow-hidden block" style={tileStyle}>
      {rigReady && avatar.rig ? (
        <BotRig rig={avatar.rig} state="idle" animate assets={rigAssets} />
      ) : previewUrl ? (
        <img
          src={previewUrl}
          alt={avName}
          draggable={false}
          className="h-full w-full object-cover"
        />
      ) : null}
    </span>
  )
}

export interface PendingAvatarUpload {
  mimeType: BotAvatarMimeType
  dataBase64: string
  previewUrl: string
}

export interface PendingPackAvatarSelection {
  packId: string
  avatarId: string
  mode: AvatarPackAvatar['mode']
  palette?: BotAvatarPalette
  previewUrl: string | null
  /** Host where the selected pack is installed (`null` for this computer / local host). */
  sourceHostId?: string | null
}

function drawSquareCanvas(bitmap: ImageBitmap, size: number): HTMLCanvasElement | null {
  const side = Math.min(bitmap.width, bitmap.height)
  const sx = Math.floor((bitmap.width - side) / 2)
  const sy = Math.floor((bitmap.height - side) / 2)
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.clearRect(0, 0, size, size)
  ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size)
  return canvas
}

function canvasHasTransparency(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d')
  if (!ctx) return true
  try {
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    for (let i = 3; i < data.length; i += 4) {
      if (data[i]! < 255) return true
    }
    return false
  } catch {
    return true
  }
}

/** Center-crops an uploaded image to 160x160 and compresses it to <= 64 KB on canvas. */
async function compressSquareAvatar(file: File): Promise<PendingAvatarUpload | null> {
  const bitmap = await createImageBitmap(file)
  try {
    const primary = drawSquareCanvas(bitmap, BOT_AVATAR_TARGET_PX)
    if (!primary) return null
    const canvases = new Map<number, HTMLCanvasElement>([[BOT_AVATAR_TARGET_PX, primary]])
    let transparent: boolean | null = null
    return encodeSquareAvatar({
      hasTransparency: () => {
        transparent ??= canvasHasTransparency(primary)
        return transparent
      },
      toDataURL: (size, mime, quality) => {
        let canvas = canvases.get(size)
        if (!canvas) {
          const drawn = drawSquareCanvas(bitmap, size)
          if (!drawn) return ''
          canvas = drawn
          canvases.set(size, canvas)
        }
        return quality === undefined ? canvas.toDataURL(mime) : canvas.toDataURL(mime, quality)
      },
    })
  } finally {
    bitmap.close()
  }
}

export function AvatarPicker({
  value,
  name,
  botId,
  hostId = null,
  pendingUpload,
  onChange,
  onUploadReady,
  onPackSelect,
}: {
  value: BotAvatarSpec
  name: string
  botId?: string
  hostId?: string | null
  pendingUpload: PendingAvatarUpload | null
  onChange: (next: BotAvatarSpec) => void
  onUploadReady: (upload: PendingAvatarUpload | null) => void
  onPackSelect?: (selection: PendingPackAvatarSelection) => void
}) {
  const { t, i18n } = useTranslation('bots')
  const [tab, setTab] = useState<Tab>(
    value.kind === 'image' ? 'upload' : value.kind === 'monogram' ? 'monogram' : 'preset',
  )
  const [uploadError, setUploadError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const prevKindRef = useRef(value.kind)

  const hKey = avatarPackHostKey(hostId)
  const localKey = avatarPackHostKey(null)
  const targetPacks: InstalledAvatarPack[] = useAvatarPacksStore(
    (s) => s.packsByHost[hKey] ?? EMPTY_AVATAR_PACKS,
  )
  const localPacks: InstalledAvatarPack[] = useAvatarPacksStore(
    (s) => s.packsByHost[localKey] ?? EMPTY_AVATAR_PACKS,
  )
  const refreshPacks = useAvatarPacksStore((s) => s.refresh)

  const packEntries = useMemo(
    () => mergeAvatarPickerPacks(hostId, targetPacks, localPacks),
    [hostId, targetPacks, localPacks],
  )

  useEffect(() => {
    void refreshPacks(hostId)
    if (hostId !== null) void refreshPacks(null)
  }, [hostId, refreshPacks])

  useEffect(() => {
    if (prevKindRef.current === value.kind) return
    prevKindRef.current = value.kind
    setTab(value.kind === 'image' ? 'upload' : value.kind === 'monogram' ? 'monogram' : 'preset')
  }, [value.kind])

  const currentPalette: BotAvatarPalette =
    value.kind === 'image'
      ? 'fox'
      : value.kind === 'pack'
        ? (value.palette ?? 'fox')
        : value.palette
  const currentPreset = (value.kind === 'preset' && botAvatarPreset(value.preset)) || 'fox'
  const currentText =
    value.kind === 'monogram' ? value.text : [...(name.trim() || 'B')].slice(0, 2).join('')

  const paletteRow = (pick: (palette: BotAvatarPalette) => void) => (
    <div className="kbe-palette-row" role="radiogroup" aria-label={t('avatar.paletteLabel')}>
      {BOT_AVATAR_PALETTES.map((palette) => {
        const active = currentPalette === palette
        return (
          <button
            key={palette}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={t(`avatar.palettes.${palette}`)}
            title={t(`avatar.palettes.${palette}`)}
            data-active={active ? 'true' : undefined}
            onClick={() => pick(palette)}
            className="kbe-swatch"
            style={SWATCH_COLOR[palette]}
          />
        )
      })}
    </div>
  )

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setUploadError(null)
    try {
      const compressed = await compressSquareAvatar(file)
      if (!compressed) {
        setUploadError(t('avatar.uploadTooLarge'))
        return
      }
      onUploadReady(compressed)
      onChange({ kind: 'image', file: `avatar.${BOT_AVATAR_EXT[compressed.mimeType]}` })
    } catch {
      setUploadError(t('avatar.uploadTooLarge'))
    }
  }

  const pickPackCharacter = (
    pack: InstalledAvatarPack,
    av: AvatarPackAvatar,
    sourceHostId: string | null,
  ) => {
    onUploadReady(null)
    const palette = av.mode === 'tinted' ? (av.defaultPalette ?? currentPalette) : undefined
    const previewUrl = pack.previews?.[av.id] ?? null
    if (onPackSelect) {
      onPackSelect({
        packId: pack.id,
        avatarId: av.id,
        mode: av.mode,
        ...(palette ? { palette } : {}),
        previewUrl,
        sourceHostId,
      })
    }
    onChange({
      kind: 'pack',
      packId: pack.id,
      avatarId: av.id,
      mode: av.mode,
      ...(palette ? { palette } : {}),
      file: `avatar-idle.${av.states.idle.split('.').pop() ?? 'svg'}`,
    })
  }

  const handlePaletteChange = (palette: BotAvatarPalette) => {
    if (value.kind === 'pack') {
      const entry = packEntries.find((e) => e.pack.id === value.packId)
      const av = entry?.pack.avatars.find((a) => a.id === value.avatarId)
      if (onPackSelect && entry && av && av.mode === 'tinted') {
        onPackSelect({
          packId: entry.pack.id,
          avatarId: av.id,
          mode: av.mode,
          palette,
          previewUrl: entry.pack.previews?.[av.id] ?? null,
          sourceHostId: entry.sourceHostId,
        })
      }
      onChange({ ...value, palette })
      return
    }
    onChange({ kind: 'preset', preset: currentPreset, palette })
  }

  return (
    <>
      <div className="kbe-row kbe-row--attached">
        <span className="kbe-label">
          <b>{t('avatar.title')}</b>
          <small>{t('avatar.subtitle')}</small>
        </span>
        <Segmented<Tab>
          label={t('avatar.title')}
          size="md"
          value={tab}
          options={[
            { value: 'preset', label: t('avatar.tabPresets') },
            { value: 'monogram', label: t('avatar.tabMonogram') },
            { value: 'upload', label: t('avatar.tabUpload') },
          ]}
          onChange={(id) => {
            setTab(id)
            if (id === 'preset') {
              onUploadReady(null)
              onChange({ kind: 'preset', preset: currentPreset, palette: currentPalette })
            } else if (id === 'monogram') {
              onUploadReady(null)
              onChange({
                kind: 'monogram',
                text: currentText || 'B',
                palette: currentPalette,
              })
            }
          }}
        />
      </div>

      <div className="kbe-subblock">
        {tab === 'preset' && (
          <div className="flex flex-col gap-3">
            {packEntries.length > 0 && (
              <div className="flex items-center justify-between text-caption text-(--text-tertiary)">
                <span className="font-medium text-(--text-secondary)">
                  {t('avatar.builtinOrigami')}
                </span>
              </div>
            )}
            <div className="kbe-origami-grid">
              {BOT_AVATAR_PRESETS.map((preset) => {
                const active = value.kind === 'preset' && currentPreset === preset
                return (
                  <button
                    key={preset}
                    type="button"
                    title={t(`avatar.presets.${preset}`)}
                    aria-pressed={active}
                    data-active={active ? 'true' : undefined}
                    onClick={() => onChange({ kind: 'preset', preset, palette: currentPalette })}
                    className="kbe-origami-btn"
                  >
                    <BotPresetGlyph
                      preset={preset}
                      palette={currentPalette}
                      className="kbe-origami-btn__img"
                    />
                    <span className="kbe-origami-btn__name">
                      {t(`avatar.shortPresets.${preset}`)}
                    </span>
                  </button>
                )
              })}
            </div>

            {packEntries.map(({ pack, sourceHostId }) => (
              <div
                key={pack.id}
                className="border-t border-(--border-subtle) pt-3 flex flex-col gap-2"
              >
                <div className="flex items-center justify-between gap-2 text-caption">
                  <span className="font-medium text-(--text-primary)">{pack.name}</span>
                  <span className="text-(--text-tertiary)">
                    {t('avatar.packStatesCount', { count: pack.states.length })}
                  </span>
                </div>
                <div className="kbe-origami-grid">
                  {pack.avatars.map((av) => {
                    const active =
                      value.kind === 'pack' && value.packId === pack.id && value.avatarId === av.id
                    const avName = resolveAvatarLocalizedName(av.name, av.locales, i18n.language)
                    return (
                      <button
                        key={av.id}
                        type="button"
                        title={avName}
                        aria-pressed={active}
                        data-active={active ? 'true' : undefined}
                        onClick={() => pickPackCharacter(pack, av, sourceHostId)}
                        className="kbe-origami-btn"
                      >
                        <PickerPackTile
                          pack={pack}
                          avatar={av}
                          active={active}
                          palette={currentPalette}
                          hostId={sourceHostId}
                          avName={avName}
                        />
                        <span className="kbe-origami-btn__name">{avName}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}

            {paletteRow(handlePaletteChange)}

            <div className="flex items-center justify-between gap-2 border-t border-(--border-subtle) pt-2.5 text-caption text-(--text-tertiary)">
              <span>{t('avatar.packsHint')}</span>
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 font-medium text-(--control-on) hover:underline"
                onClick={() => openMarketplace({ tab: 'themes', hostId })}
              >
                {t('avatar.browsePacks')}
                <Icon icon={ArrowRight01Icon} size={13} />
              </button>
            </div>
          </div>
        )}

        {tab === 'monogram' && (
          <div className="kbe-monogram-bar">
            <div className="kbe-monogram-lead">
              <BotAvatar
                avatar={value}
                name={name || 'Bot'}
                botId={botId}
                imageDataUrl={pendingUpload?.previewUrl ?? null}
                size={40}
              />
              <SetInput
                type="text"
                maxLength={2}
                aria-label={t('avatar.monogramLabel')}
                value={value.kind === 'monogram' ? value.text : currentText}
                onChange={(e) =>
                  onChange({
                    kind: 'monogram',
                    text: e.target.value.slice(0, 2) || 'B',
                    palette: currentPalette,
                  })
                }
                className="kbe-monogram-input"
              />
            </div>
            {paletteRow((palette) =>
              onChange({ kind: 'monogram', text: currentText || 'B', palette }),
            )}
          </div>
        )}

        {tab === 'upload' && (
          <div className="flex flex-col gap-2">
            <div className="kbe-upload-bar">
              <BotAvatar
                avatar={value}
                name={name || 'Bot'}
                botId={botId}
                imageDataUrl={pendingUpload?.previewUrl ?? null}
                size={44}
              />
              <div className="kbe-upload-meta">
                <b>{t('avatar.uploadTitle')}</b>
                <small>{t('avatar.uploadHint')}</small>
              </div>
              <input
                ref={inputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => void handleFile(e)}
              />
              <SetButton
                variant="secondary"
                icon={<Icon icon={ImageUploadIcon} size={14} />}
                onClick={() => inputRef.current?.click()}
              >
                {t('avatar.uploadButton')}
              </SetButton>
            </div>
            {uploadError && <p className="text-caption text-danger">{uploadError}</p>}
          </div>
        )}
      </div>
    </>
  )
}
