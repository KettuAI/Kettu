// Kettu Bot avatar: one of twelve origami animals that acts the Bot's state, a monogram in one
// of eight palettes, or an uploaded square image; a squircle (26% corner radius).

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { parseStoredAvatarRig, type AvatarRig } from '@shared/avatar-rig'
import {
  botAvatarPreset,
  type BotAvatar as BotAvatarSpec,
  type BotAvatarPalette,
  type BotAvatarPreset,
  type BotStatus,
} from '@shared/bots'
import { showsExternalMark, type ExternalBotAccount } from '@shared/external-bots'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { ThemedAvatar } from '@renderer/components/ui/avatar'
import { useUiPart } from '@renderer/components/ui/ui-part'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { BotFigure, BotPictureMark, type FigureState } from './bot-figure'
import { ExternalFace } from './external/mark'
import { replayMotions, restsIn, useRestTurns } from './rest-turns'

const BotRig = lazyPart(() => import('./bot-rig').then((m) => ({ default: m.BotRig })))

export type BotAvatarSize =
  12 | 14 | 16 | 18 | 20 | 22 | 24 | 26 | 28 | 30 | 32 | 36 | 38 | 40 | 42 | 44 | 56 | 64

/** Palette background/foreground token styles for monogram and subtle backing fills. */
const PALETTE_STYLE: Record<BotAvatarPalette, CSSProperties> = {
  fox: { backgroundColor: 'var(--bot-avatar-fox-bg)', color: 'var(--bot-avatar-fox-fg)' },
  slate: { backgroundColor: 'var(--bot-avatar-slate-bg)', color: 'var(--bot-avatar-slate-fg)' },
  sage: { backgroundColor: 'var(--bot-avatar-sage-bg)', color: 'var(--bot-avatar-sage-fg)' },
  indigo: { backgroundColor: 'var(--bot-avatar-indigo-bg)', color: 'var(--bot-avatar-indigo-fg)' },
  amber: { backgroundColor: 'var(--bot-avatar-amber-bg)', color: 'var(--bot-avatar-amber-fg)' },
  rose: { backgroundColor: 'var(--bot-avatar-rose-bg)', color: 'var(--bot-avatar-rose-fg)' },
  cyan: { backgroundColor: 'var(--bot-avatar-cyan-bg)', color: 'var(--bot-avatar-cyan-fg)' },
  plum: { backgroundColor: 'var(--bot-avatar-plum-bg)', color: 'var(--bot-avatar-plum-fg)' },
}

/** The palette's paper, which an origami figure's facets are mixed from. */
const PAPER: Record<BotAvatarPalette, string> = {
  fox: 'var(--bot-avatar-fox-paper)',
  slate: 'var(--bot-avatar-slate-paper)',
  sage: 'var(--bot-avatar-sage-paper)',
  indigo: 'var(--bot-avatar-indigo-paper)',
  amber: 'var(--bot-avatar-amber-paper)',
  rose: 'var(--bot-avatar-rose-paper)',
  cyan: 'var(--bot-avatar-cyan-paper)',
  plum: 'var(--bot-avatar-plum-paper)',
}

function figureStyle(palette: BotAvatarPalette): CSSProperties {
  const style = PALETTE_STYLE[palette] ?? PALETTE_STYLE.fox
  const paper = PAPER[palette] ?? PAPER.fox
  return { ...style, '--c': paper } as CSSProperties
}

/** A preset's animal, resting, for the picker's grid. */
export function BotPresetGlyph({
  preset,
  palette,
  className,
}: {
  preset: BotAvatarPreset
  palette: BotAvatarPalette
  className?: string
}) {
  return (
    <span
      aria-hidden
      className={cn('relative block overflow-hidden rounded-[26%]', className)}
      style={figureStyle(palette)}
    >
      <BotFigure preset={preset} state="idle" small={false} marks={false} quiet />
    </span>
  )
}

const FIGURE_STATE: Record<BotStatus, FigureState> = {
  idle: 'idle',
  running: 'working',
  needs_you: 'needs',
  paused: 'paused',
}

/** How long the done flourish shows after a Bot's work ends, before it rests again. */
const DONE_MS = 1800

/** The figure's state: the Bot's status, and done for a moment when its work ends. */
function useFigureState(status: BotStatus | undefined): FigureState {
  const [seen, setSeen] = useState(status)
  const [done, setDone] = useState(false)
  if (seen !== status) {
    setSeen(status)
    setDone(seen === 'running' && (status === 'idle' || status === undefined))
  }
  useEffect(() => {
    if (!done) return
    const timer = window.setTimeout(() => setDone(false), DONE_MS)
    return () => window.clearTimeout(timer)
  }, [done])
  return done ? 'done' : (FIGURE_STATE[status ?? 'idle'] ?? 'idle')
}

/** Computes squircle radius (26%) and monogram font size for any standard avatar size. */
function boxGeometry(size: BotAvatarSize): { radius: number; fontSize: number } {
  const radius = size <= 12 ? 3.5 : Math.max(4, Math.round(size * 0.26))
  const fontSize = Math.max(8, Math.round(size * 0.44))
  return { radius, fontSize }
}

export interface BotAvatarProps {
  avatar: BotAvatarSpec
  name: string
  /** Required when avatar.kind === 'image' and loading the saved file from host storage. */
  botId?: string
  /** The account the Bot stands for, while there is no Bot yet; else it is known by `botId`. */
  external?: Pick<ExternalBotAccount, 'provider' | 'color'>
  /** Direct data URL preview for unsaved uploads inside the Bot editor. */
  imageDataUrl?: string | null
  size?: BotAvatarSize
  status?: BotStatus
  /**
   * Surface behind the avatar. The sidebar's Bot row names the state itself, so there the avatar
   * draws no badge or corner mark and plays each change of state once instead of looping.
   */
  surface?: 'app' | 'sidebar'
  className?: string
}

/** A pack's still picture, which moves as a whole. */
function PackPicture({
  src,
  name,
  state,
  animate,
  faded,
  children,
}: {
  src: string
  name: string
  state: FigureState
  animate: boolean
  faded: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const rests = restsIn(state)
  useRestTurns(ref, rests && animate, replayMotions)
  return (
    <span
      ref={ref}
      className="kba-pack-live relative block h-full w-full"
      data-state={state}
      data-live={animate ? '' : undefined}
      data-quiet={rests ? '' : undefined}
    >
      <img
        src={src}
        alt={name}
        draggable={false}
        className={cn('kba-pack-live__img', faded && 'opacity-65')}
      />
      {children}
    </span>
  )
}

const DEFAULT_AVATAR: BotAvatarSpec = { kind: 'preset', preset: 'fox', palette: 'fox' }

/** Squircle Bot avatar; a preset's animal acts `status`, other kinds show it in a badge. */
export function BotAvatar({
  avatar: rawAvatar,
  name: rawName,
  botId,
  external: given,
  imageDataUrl,
  size = 32,
  status,
  surface = 'app',
  className,
}: BotAvatarProps) {
  const avatar = rawAvatar ?? DEFAULT_AVATAR
  const name = typeof rawName === 'string' ? rawName : ''
  const themed = useUiPart('ui.avatar')
  const known = useBotsStore((s) => (botId ? s.byId[botId]?.external : undefined))
  const away = useBotsStore((s) => {
    const state = botId ? s.byId[botId]?.externalState?.state : undefined
    return state !== undefined && state !== 'ready'
  })
  const external = given ?? known
  const face = external && !imageDataUrl && showsExternalMark(external.provider, avatar)
  const figureState = useFigureState(status)
  const packStateFile =
    avatar.kind === 'pack' ? (avatar.stateFiles?.[figureState] ?? avatar.file) : null
  const primaryFile = avatar.kind === 'image' || avatar.kind === 'pack' ? avatar.file : null
  const rigFile = avatar.kind === 'pack' && avatar.rigFile ? avatar.rigFile : null
  const rigAssetFiles = avatar.kind === 'pack' ? (avatar.rigAssets ?? undefined) : undefined
  const imageKey =
    botId && packStateFile
      ? `${botId}:${packStateFile}`
      : botId && primaryFile && typeof primaryFile === 'string'
        ? `${botId}:${primaryFile}`
        : null
  const fallbackKey =
    botId && avatar.kind === 'pack' && primaryFile && packStateFile !== primaryFile
      ? `${botId}:${primaryFile}`
      : null
  const rigKey = botId && rigFile ? `${botId}:${rigFile}` : null
  const cachedUrl = useBotsStore((s) => (imageKey ? s.avatars[imageKey] : undefined))
  const fallbackUrl = useBotsStore((s) => (fallbackKey ? s.avatars[fallbackKey] : undefined))
  const cachedRigRaw = useBotsStore((s) => (rigKey ? s.avatars[rigKey] : undefined))
  const allAvatars = useBotsStore((s) =>
    rigAssetFiles && rigAssetFiles.length > 0 ? s.avatars : null,
  )
  const ensureAvatarLoaded = useBotsStore((s) => s.ensureAvatarLoaded)

  useEffect(() => {
    if (!botId || imageDataUrl) return
    const targetFile = packStateFile ?? primaryFile
    if (targetFile && !cachedUrl) {
      void ensureAvatarLoaded(botId, targetFile)
    }
    if (fallbackKey && primaryFile && !fallbackUrl) {
      void ensureAvatarLoaded(botId, primaryFile)
    }
    if (rigFile && !cachedRigRaw) {
      void ensureAvatarLoaded(botId, rigFile)
    }
    if (rigAssetFiles) {
      for (const file of rigAssetFiles) {
        if (!allAvatars?.[`${botId}:${file}`]) {
          void ensureAvatarLoaded(botId, file)
        }
      }
    }
  }, [
    botId,
    packStateFile,
    primaryFile,
    rigFile,
    rigAssetFiles,
    imageDataUrl,
    cachedUrl,
    fallbackKey,
    fallbackUrl,
    cachedRigRaw,
    allAvatars,
    ensureAvatarLoaded,
  ])

  const parsedRig: AvatarRig | null = useMemo(
    () => (cachedRigRaw ? parseStoredAvatarRig(cachedRigRaw) : null),
    [cachedRigRaw],
  )
  const rigAssetUrls = useMemo(() => {
    if (!botId || !rigAssetFiles || rigAssetFiles.length === 0 || !allAvatars) return undefined
    const map: Record<string, string> = {}
    for (const file of rigAssetFiles) {
      const url = allAvatars[`${botId}:${file}`]
      if (url) map[file] = url
    }
    return map
  }, [botId, rigAssetFiles, allAvatars])
  const rigReady =
    parsedRig !== null && (!rigAssetFiles || rigAssetFiles.every((f) => Boolean(rigAssetUrls?.[f])))

  const { fontSize } = boxGeometry(size)
  const resolvedImage = imageDataUrl ?? cachedUrl ?? fallbackUrl ?? null
  // Older hosts still send the ids from before the animals.
  const preset = avatar.kind === 'preset' ? (botAvatarPreset(avatar.preset) ?? 'fox') : null
  const paletteStyle =
    avatar.kind === 'image'
      ? PALETTE_STYLE.slate
      : avatar.kind === 'pack'
        ? avatar.mode === 'tinted'
          ? figureStyle(avatar.palette ?? 'fox')
          : PALETTE_STYLE.slate
        : preset
          ? figureStyle(avatar.palette)
          : (PALETTE_STYLE[avatar.palette] ?? PALETTE_STYLE.fox)
  const fallbackInitial = [...(name.trim() || 'B')].slice(0, 1).join('').toUpperCase()
  const paused = status === 'paused'
  const quiet = surface === 'sidebar'
  // Resident motion runs on >= 32 px avatars (sidebar rows, headers, cards); <= 24 px stays still.
  const animate = size >= 32
  // From 28 px up an animal or 5-state pack avatar names its state in its corner; smaller ones
  // and static kinds keep the badge, and the sidebar row needs neither.
  const isPack = avatar.kind === 'pack'
  const marks = !quiet && (preset !== null || isPack) && size >= 28
  const badge = quiet || marks ? undefined : status

  const picture = face ? (
    <ExternalFace provider={external.provider} color={external.color} away={away} />
  ) : avatar.kind === 'pack' && !imageDataUrl && rigReady && parsedRig ? (
    <span role="img" aria-label={name} className="relative block h-full w-full">
      <PartBoundary>
        <BotRig
          rig={parsedRig}
          state={figureState}
          animate={animate}
          rests={restsIn(figureState)}
          assets={rigAssetUrls}
          className={cn(paused && marks && 'opacity-65')}
        />
      </PartBoundary>
      {marks && <BotPictureMark state={figureState} />}
    </span>
  ) : avatar.kind === 'pack' && resolvedImage ? (
    <PackPicture
      src={resolvedImage}
      name={name}
      state={figureState}
      animate={animate}
      faded={paused && marks}
    >
      {marks && <BotPictureMark state={figureState} />}
    </PackPicture>
  ) : avatar.kind === 'image' && resolvedImage ? (
    <span className="relative block h-full w-full">
      <img
        src={resolvedImage}
        alt={name}
        draggable={false}
        className={cn('h-full w-full object-cover', paused && marks && 'opacity-65')}
        style={
          avatar.crop
            ? {
                transform: `translate(${avatar.crop.x}%, ${avatar.crop.y}%) scale(${avatar.crop.scale})`,
              }
            : undefined
        }
      />
    </span>
  ) : preset ? (
    <span role="img" aria-label={name} className="relative block h-full w-full">
      <BotFigure
        preset={preset}
        state={figureState}
        small={size <= 24}
        marks={marks}
        quiet={!animate}
      />
    </span>
  ) : (
    <span style={{ fontSize, lineHeight: 1 }} className="uppercase">
      {avatar.kind === 'monogram' && typeof avatar.text === 'string' && avatar.text.trim()
        ? avatar.text.trim().slice(0, 2)
        : fallbackInitial}
    </span>
  )
  const mark = badge !== undefined && badge !== 'idle' && (
    <>
      {/* Bottom-right status indicator (needs_you / running / paused; idle stays clean) */}
      {badge === 'needs_you' && (
        <span
          aria-hidden
          className={cn(
            'absolute -right-0.5 -bottom-0.5 rounded-full bg-(--attention-dot) ring-2',
            'ring-(--bg-app)',
            size <= 24 ? 'size-[7px]' : size <= 36 ? 'size-[9px]' : 'size-[10px]',
          )}
        />
      )}
      {badge === 'running' && (
        <span
          data-running-mark
          aria-hidden
          className={cn(
            'absolute -right-1 -bottom-0.5 inline-flex items-center gap-[1.5px] rounded-full bg-(--bg-raised) px-[3px] py-[2px] ring-1 ring-(--border-default)',
            size <= 24 && 'scale-90',
          )}
        >
          <span className="size-[3px] animate-pulse rounded-full bg-(--thread-fox)" />
          <span className="size-[3px] animate-pulse rounded-full bg-(--thread-fox) [animation-delay:150ms]" />
          <span className="size-[3px] animate-pulse rounded-full bg-(--thread-fox) [animation-delay:300ms]" />
        </span>
      )}
      {badge === 'paused' && (
        <span
          aria-hidden
          className={cn(
            'absolute -right-0.5 -bottom-0.5 grid place-items-center rounded-full bg-(--bg-subtle) text-(--text-tertiary) ring-2',
            'ring-(--bg-app)',
            size <= 24 ? 'size-[9px]' : 'size-[11px]',
          )}
        >
          <span className="flex gap-[1.5px]">
            <span className="h-[5px] w-[1.5px] rounded-full bg-current" />
            <span className="h-[5px] w-[1.5px] rounded-full bg-current" />
          </span>
        </span>
      )}
    </>
  )
  const room = {
    '--bot-avatar-base': `${size}px`,
    width: 'var(--bot-avatar-size, var(--bot-avatar-base))',
    height: 'var(--bot-avatar-size, var(--bot-avatar-base))',
  } as CSSProperties
  const drawn = (
    <span
      data-kettu-slot="avatar"
      className={cn('relative inline-flex shrink-0 select-none', className)}
      style={room}
    >
      <span
        className={cn(
          'grid h-full w-full place-items-center overflow-hidden border border-(--border-subtle) font-semibold transition-opacity',
          size >= 28 && 'shadow-2xs',
          // With a corner mark the animal fades itself, so its sleeping z stays readable.
          paused && (marks ? 'grayscale' : 'opacity-55 grayscale'),
        )}
        style={{
          ...paletteStyle,
          borderRadius:
            size <= 12 ? '3.5px' : `max(4px, calc(var(--bot-avatar-size, ${size}px) * 0.26))`,
        }}
      >
        {picture}
      </span>
      {mark}
    </span>
  )
  if (!themed) return drawn
  return (
    <ThemedAvatar
      of={themed}
      data={{ size, kind: 'bot', name, state: status ?? 'idle' }}
      className={className}
      picture={
        <span
          className={cn(
            'grid size-full place-items-center overflow-hidden font-semibold',
            paused && (marks ? 'grayscale' : 'opacity-55 grayscale'),
          )}
          style={paletteStyle}
        >
          {picture}
        </span>
      }
      mark={mark}
      render={<span style={room} />}
      fallback={drawn}
    />
  )
}
