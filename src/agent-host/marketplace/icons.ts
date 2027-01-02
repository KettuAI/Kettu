// The icons the Kettu Marketplace stores with plugins' versions, as the host hands them to
// clients: fetched through main or the daemon from the account service alone, checked against the
// listing's SHA-256 and type and the icon rules, and given as data URLs, so no page loads a remote
// image. An icon is kept by its SHA-256, in memory and in a folder of the host's data, since the
// bytes of one hash never change.

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  isAvatarPackImageMime,
  validateAvatarAssetBytes,
  type MarketAvatarPackAsset,
} from '@shared/avatar-packs'
import type { MarketCall, MarketIcon, MarketResults } from '@shared/market-publish'
import type { LogFn } from '../storage'
import { checkIcon, checkPreviewImage, iconDataUrl } from '../plugins/icon'
import { MarketCallError } from './market-call-error'

const SHA256 = /^[0-9a-f]{64}$/
/** The most data URLs held in memory; the folder keeps the rest. */
const KEPT = 200
/** How many are fetched at once, so each comes before its time is up on a slow connection. */
const FETCHES = 8
/** How long an icon the service refused is not asked for again. */
const RETRY_MS = 5 * 60_000
/** The same for one the connection lost, which may come the next time. */
const LOST_MS = 15_000
/** How long one that came back wrong is not asked for again, since its bytes will not change. */
const REFUSED_MS = 6 * 60 * 60_000
/** How long a list waits for its icons; one still on its way shows the next time. */
export const ICON_WAIT_MS = 8_000

export interface MarketIconsDeps {
  /** The folder icons are kept in, by SHA-256. */
  dir: string
  log: LogFn
  call(call: Extract<MarketCall, { kind: 'icon' }>): Promise<MarketResults['icon']>
  now?: () => number
}

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')

/** An answer with a status is the service's word; anything else is the connection's. */
const retryIn = (error: unknown): number =>
  error instanceof MarketCallError && error.failure.status !== null ? RETRY_MS : LOST_MS

export class MarketIcons {
  private readonly kept = new Map<string, string>()
  private readonly loading = new Map<string, Promise<string | null>>()
  private readonly retryAt = new Map<string, number>()
  private readonly now: () => number
  private fetching = 0
  private readonly waiting: (() => void)[] = []

  constructor(private readonly deps: MarketIconsDeps) {
    this.now = deps.now ?? Date.now
  }

  /** The icon as a data URL; null without one, or for one that did not come or did not pass. */
  async dataUrl(
    icon: MarketIcon | null | undefined,
    mode: 'icon' | 'preview' = 'icon',
  ): Promise<string | null> {
    if (!icon) return null
    const hash = icon.sha256.toLowerCase()
    if (!SHA256.test(hash)) return null
    const key = mode === 'preview' ? `preview:${hash}` : hash
    const hit = this.kept.get(key)
    if (hit) {
      this.kept.delete(key)
      this.kept.set(key, hit)
      return hit
    }
    if ((this.retryAt.get(key) ?? 0) > this.now()) return null
    let loading = this.loading.get(key)
    if (!loading) {
      loading = this.load(icon, hash, key, mode).finally(() => this.loading.delete(key))
      this.loading.set(key, loading)
    }
    return loading
  }

  /** As `dataUrl`, but null once `ICON_WAIT_MS` passes; the fetch goes on and is kept. */
  waited(
    icon: MarketIcon | null | undefined,
    mode: 'icon' | 'preview' = 'icon',
  ): Promise<string | null> {
    if (!icon) return Promise.resolve(null)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ICON_WAIT_MS)
    })
    return Promise.race([this.dataUrl(icon, mode), late]).finally(() => clearTimeout(timer))
  }

  /** Theme preview image as a data URL (rectangular dimensions allowed). */
  waitedPreview(image: MarketIcon | null | undefined): Promise<string | null> {
    return this.waited(image, 'preview')
  }

  /** Avatar-pack sample asset (PNG, WebP, or sanitized SVG) as a checked data URL. */
  async avatarAssetDataUrl(
    asset: MarketAvatarPackAsset | null | undefined,
  ): Promise<string | null> {
    if (!asset || !isAvatarPackImageMime(asset.type)) return null
    const hash = asset.sha256.toLowerCase()
    if (!SHA256.test(hash)) return null
    const key = `avatar:${hash}`
    const hit = this.kept.get(key)
    if (hit) {
      this.kept.delete(key)
      this.kept.set(key, hit)
      return hit
    }
    if ((this.retryAt.get(key) ?? 0) > this.now()) return null
    let loading = this.loading.get(key)
    if (!loading) {
      loading = this.loadAvatarAsset(asset, hash, key).finally(() => this.loading.delete(key))
      this.loading.set(key, loading)
    }
    return loading
  }

  /** As `avatarAssetDataUrl`, bounded by `ICON_WAIT_MS` while letting the download finish in cache. */
  waitedAvatarAsset(asset: MarketAvatarPackAsset | null | undefined): Promise<string | null> {
    if (!asset) return Promise.resolve(null)
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ICON_WAIT_MS)
    })
    return Promise.race([this.avatarAssetDataUrl(asset), late]).finally(() => clearTimeout(timer))
  }

  private async loadAvatarAsset(
    asset: MarketAvatarPackAsset,
    hash: string,
    key: string,
  ): Promise<string | null> {
    const file = path.join(this.deps.dir, hash)
    const stored = await readFile(file).catch(() => null)
    if (stored && sha256(stored) === hash && validateAvatarAssetBytes(stored, asset.type).ok) {
      return this.keep(key, `data:${asset.type};base64,${stored.toString('base64')}`)
    }
    let answer: MarketResults['icon']
    try {
      answer = await this.fetched({
        kind: 'icon',
        url: asset.url,
        avatar: true,
      })
    } catch (error) {
      this.retryAt.set(key, this.now() + retryIn(error))
      this.deps.log('warn', `Could not fetch an avatar pack preview: ${(error as Error).message}`)
      return null
    }
    const data = Buffer.from(answer.data, 'base64')
    const actual = sha256(data)
    const sent = answer.sha256?.toLowerCase() ?? null
    const checked = validateAvatarAssetBytes(data, asset.type)
    const problem =
      actual !== hash || (sent !== null && sent !== hash)
        ? 'does not have the SHA-256 its listing gives'
        : checked.ok
          ? null
          : checked.message
    if (problem) {
      this.retryAt.set(key, this.now() + REFUSED_MS)
      this.deps.log('warn', `An avatar pack preview was not shown: it ${problem}.`)
      return null
    }
    await this.store(file, data)
    return this.keep(key, `data:${asset.type};base64,${data.toString('base64')}`)
  }

  private async load(
    icon: MarketIcon,
    hash: string,
    key: string,
    mode: 'icon' | 'preview',
  ): Promise<string | null> {
    const check = mode === 'preview' ? checkPreviewImage : checkIcon
    const file = path.join(this.deps.dir, hash)
    const stored = await readFile(file).catch(() => null)
    if (stored && sha256(stored) === hash && check(stored, icon.type).ok) {
      return this.keep(key, iconDataUrl(stored, icon.type))
    }
    let answer: MarketResults['icon']
    try {
      answer = await this.fetched({
        kind: 'icon',
        url: icon.url,
        ...(mode === 'preview' ? { preview: true } : {}),
      })
    } catch (error) {
      this.retryAt.set(key, this.now() + retryIn(error))
      this.deps.log('warn', `Could not fetch a Marketplace image: ${(error as Error).message}`)
      return null
    }
    const data = Buffer.from(answer.data, 'base64')
    const actual = sha256(data)
    const sent = answer.sha256?.toLowerCase() ?? null
    const checked = check(data, icon.type)
    const problem =
      actual !== hash || (sent !== null && sent !== hash)
        ? 'does not have the SHA-256 its listing gives'
        : checked.ok
          ? null
          : checked.reason
    if (problem) {
      this.retryAt.set(key, this.now() + REFUSED_MS)
      this.deps.log('warn', `A Marketplace image was not shown: it ${problem}.`)
      return null
    }
    await this.store(file, data)
    return this.keep(key, iconDataUrl(data, icon.type))
  }

  /** Makes the call once fewer than `FETCHES` others are on their way, in the order they came. */
  private async fetched(
    call: Extract<MarketCall, { kind: 'icon' }>,
  ): Promise<MarketResults['icon']> {
    if (this.fetching < FETCHES) this.fetching++
    else await new Promise<void>((resolve) => this.waiting.push(resolve))
    try {
      return await this.deps.call(call)
    } finally {
      // Its place goes to the next in line, or is free again.
      const next = this.waiting.shift()
      if (next) next()
      else this.fetching--
    }
  }

  private keep(hash: string, url: string): string {
    this.kept.set(hash, url)
    if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value!)
    return url
  }

  /** Writes beside the file first, so a failed write never leaves part of an icon by its hash. */
  private async store(file: string, data: Buffer): Promise<void> {
    const partial = `${file}.partial-${process.pid}`
    try {
      await mkdir(this.deps.dir, { recursive: true })
      await writeFile(partial, data)
      await rename(partial, file)
    } catch (error) {
      this.deps.log('warn', `Could not keep a Marketplace icon: ${(error as Error).message}`)
    }
  }
}
