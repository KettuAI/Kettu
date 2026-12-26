// The avatars of Bots that have files: uploaded images, and those copied from an avatar pack.

import { stat } from 'node:fs/promises'
import path from 'node:path'
import {
  isValidAvatarPackAvatarId,
  isValidAvatarPackId,
  validatePackAvatarBundle,
  type AvatarPackImageMime,
  type AvatarPackMode,
  type AvatarPackState,
  type PackAvatarBundle,
} from '@shared/avatar-packs'
import type { AvatarRig } from '@shared/avatar-rig'
import {
  isBotAvatarPalette,
  type Bot,
  type BotAvatar,
  type BotAvatarMimeType,
  type BotAvatarPalette,
  type BotView,
} from '@shared/bots'
import { invalidParams, notFound } from '../errors'
import { avatarFiles, removeOldAvatar } from './avatar-files'
import type { AvatarPackStore } from './avatar-packs'
import type { BotStorage } from './storage'

export interface BotAvatarsHost {
  bots: ReadonlyMap<string, Bot>
  storage: BotStorage
  packs: AvatarPackStore
  load(): Promise<void>
  update(botId: string, changes: { avatar: BotAvatar }): Promise<BotView>
}

export class BotAvatars {
  constructor(private readonly host: BotAvatarsHost) {}

  /** Uploads and attaches a custom avatar image for a Bot. */
  async upload(
    botId: string,
    mimeType: BotAvatarMimeType,
    dataBase64: string,
    crop?: { x: number; y: number; scale: number },
  ): Promise<BotView> {
    await this.host.load()
    if (!this.host.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    let file: string
    try {
      file = await this.host.storage.saveAvatar(botId, mimeType, dataBase64)
    } catch (error) {
      throw invalidParams((error as Error).message)
    }
    return this.replace(botId, { kind: 'image', file, ...(crop ? { crop } : {}) })
  }

  /** Gives a Bot an avatar whose files are saved, then removes the ones of the avatar before. */
  private async replace(botId: string, avatar: BotAvatar): Promise<BotView> {
    const { bots, storage } = this.host
    const before = bots.get(botId)?.avatar
    const view = await this.host.update(botId, { avatar })
    const now = bots.get(botId)?.avatar
    if (before && now) await removeOldAvatar(storage.botDir(botId), before, now)
    return view
  }

  /**
   * Applies an avatar from an installed avatar pack (or a validated cross-host bundle transferred
   * from another host's pack) to a Bot by copying its 1-5 expression state assets and optional rig
   * into the Bot directory (so uninstalling the pack or disconnecting the source host never breaks
   * the Bot).
   */
  async applyPack(
    botId: string,
    packId: string,
    avatarId: string,
    palette?: BotAvatarPalette,
    bundle?: PackAvatarBundle,
  ): Promise<BotView> {
    await this.host.load()
    if (!this.host.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    if (!isValidAvatarPackId(packId)) throw invalidParams(`Invalid avatar pack id: ${packId}`)
    if (!isValidAvatarPackAvatarId(avatarId)) throw invalidParams(`Invalid avatar id: ${avatarId}`)
    if (palette !== undefined && !isBotAvatarPalette(palette)) {
      throw invalidParams('Invalid Bot avatar palette')
    }

    let resolvedPackId: string
    let resolvedAvatarId: string
    let mode: AvatarPackMode
    let defaultPalette: BotAvatarPalette | undefined
    let files: Partial<Record<AvatarPackState, { mime: AvatarPackImageMime; bytes: Uint8Array }>>
    let rig: AvatarRig | undefined
    let rigAssetFiles: Record<string, { mime: AvatarPackImageMime; bytes: Uint8Array }> | undefined

    if (bundle !== undefined) {
      const checked = validatePackAvatarBundle(bundle)
      if (!checked.ok) throw invalidParams(checked.message)
      resolvedPackId = packId
      resolvedAvatarId = avatarId
      mode = checked.mode
      defaultPalette = checked.defaultPalette
      files = checked.files
      rig = checked.rig
      rigAssetFiles = checked.rigAssetFiles
    } else {
      const loaded = await this.host.packs.readAvatarStateFiles(packId, avatarId)
      if (!loaded) throw notFound(`Avatar ${packId}/${avatarId} not found`)
      resolvedPackId = loaded.packId
      resolvedAvatarId = loaded.avatar.id
      mode = loaded.avatar.mode
      defaultPalette = loaded.avatar.defaultPalette
      files = loaded.files
      rig = loaded.rig
      rigAssetFiles = loaded.rigAssetFiles
    }

    const saved = await this.host.storage.savePackAvatarFiles(
      botId,
      files,
      rig ? { rig, assetFiles: rigAssetFiles } : undefined,
    )
    const chosenPalette = mode === 'tinted' ? (palette ?? defaultPalette ?? 'fox') : undefined
    return this.replace(botId, {
      kind: 'pack',
      packId: resolvedPackId,
      avatarId: resolvedAvatarId,
      mode,
      ...(chosenPalette ? { palette: chosenPalette } : {}),
      file: saved.file,
      stateFiles: saved.stateFiles,
      ...(saved.rigFile ? { rigFile: saved.rigFile } : {}),
      ...(saved.rigAssets ? { rigAssets: saved.rigAssets } : {}),
    })
  }

  /** Reads a Bot's custom or copied pack avatar image as a data URL. */
  async read(botId: string, requestedFile?: string): Promise<{ dataUrl: string } | null> {
    await this.host.load()
    const bot = this.host.bots.get(botId)
    if (!bot) return null
    if (bot.avatar.kind === 'image') {
      const dataUrl = await this.host.storage.readAvatarDataUrl(botId, bot.avatar.file)
      return dataUrl ? { dataUrl } : null
    }
    if (bot.avatar.kind === 'pack') {
      const known = requestedFile && avatarFiles(bot.avatar).includes(requestedFile)
      const target = known ? requestedFile : bot.avatar.file
      const dataUrl = await this.host.storage.readAvatarDataUrl(botId, target)
      return dataUrl ? { dataUrl } : null
    }
    return null
  }

  /**
   * Resolves a synced Bot avatar locally: presets and monograms apply directly, while pack avatars
   * are copied from this computer's installed pack (or fall back to a preset when the pack is not
   * installed so Bot records never point to missing image files).
   */
  async resolveSynced(
    botId: string,
    incoming: BotAvatar | null,
    current: Bot | undefined,
  ): Promise<BotAvatar | null> {
    if (!incoming || incoming.kind === 'image') return null
    if (incoming.kind === 'preset' || incoming.kind === 'monogram') return incoming
    const botDir = this.host.storage.botDir(botId)
    const hasAllFiles = async (avatar: BotAvatar): Promise<boolean> => {
      for (const file of avatarFiles(avatar)) {
        const ok = await stat(path.join(botDir, file))
          .then((info) => info.isFile() && info.size > 0)
          .catch(() => false)
        if (!ok) return false
      }
      return true
    }
    if (
      current?.avatar.kind === 'pack' &&
      current.avatar.packId === incoming.packId &&
      current.avatar.avatarId === incoming.avatarId &&
      current.avatar.palette === incoming.palette &&
      (await hasAllFiles(current.avatar))
    ) {
      return current.avatar
    }
    const loaded = await this.host.packs
      .readAvatarStateFiles(incoming.packId, incoming.avatarId)
      .catch(() => null)
    if (loaded) {
      const saved = await this.host.storage.savePackAvatarFiles(
        botId,
        loaded.files,
        loaded.rig ? { rig: loaded.rig, assetFiles: loaded.rigAssetFiles } : undefined,
      )
      const chosenPalette =
        loaded.avatar.mode === 'tinted'
          ? (incoming.palette ?? loaded.avatar.defaultPalette ?? 'fox')
          : undefined
      return {
        kind: 'pack',
        packId: loaded.packId,
        avatarId: loaded.avatar.id,
        mode: loaded.avatar.mode,
        ...(chosenPalette ? { palette: chosenPalette } : {}),
        file: saved.file,
        stateFiles: saved.stateFiles,
        ...(saved.rigFile ? { rigFile: saved.rigFile } : {}),
        ...(saved.rigAssets ? { rigAssets: saved.rigAssets } : {}),
      }
    }
    if (current?.avatar.kind === 'image' && (await hasAllFiles(current.avatar))) {
      return current.avatar
    }
    return { kind: 'preset', preset: 'fox', palette: incoming.palette ?? 'fox' }
  }
}
