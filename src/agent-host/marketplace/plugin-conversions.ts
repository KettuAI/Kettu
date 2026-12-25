// Turning a Claude Code or Codex plugin into a Kettu plugin to publish: from a folder, or from one
// of the account's own listings of such a plugin, whose files the service still serves. What a
// conversion left out is kept for the publish card of the folder it wrote.

import path from 'node:path'
import { PUBLISH_LIMITS, type MarketCall, type MarketResults } from '@shared/market-publish'
import type { Platform } from '@shared/platform'
import type { PluginConversion, PluginConverted } from '@shared/plugin-convert'
import { HostError } from '../errors'
import { t } from '../i18n'
import { pathKey } from '../paths'
import { convertFolder, convertHarnessPlugin, harnessOf, writeConverted } from '../plugins/convert'
import type { PackageFile } from '../plugins/package'
import { checkFileList, matches, modeOf } from './community'
import type { PublishStaging } from './publish-staging'
import { MarketCallError, hostFailure } from './publish-tools'

const PARALLEL = 4

export interface PluginConverterDeps {
  /** Makes an API call through main or the daemon; throws `MarketCallError`. */
  call<K extends MarketCall['kind']>(
    call: Extract<MarketCall, { kind: K }>,
  ): Promise<MarketResults[K]>
  appVersion: string
  /** Where a listing's conversion is written, in a folder of its own for each. */
  folder: string
  platform?: Platform
  /** Managed temporary staging for GitHub/archive publishes; staged sources convert into staging. */
  staging?: Pick<PublishStaging, 'isStagedPath' | 'stageFiles' | 'discard'> &
    Partial<Pick<PublishStaging, 'githubOf' | 'keepGithub'>>
}

export class PluginConverter {
  /** What each written folder's conversion left out, by the folder's path. */
  private readonly made = new Map<string, PluginConversion>()
  private readonly platform: Platform

  constructor(private readonly deps: PluginConverterDeps) {
    this.platform = deps.platform ?? (process.platform as Platform)
  }

  private keyOf(folder: string): string {
    const resolved = (this.platform === 'win32' ? path.win32 : path.posix).resolve(folder)
    return pathKey(resolved, this.platform)
  }

  /** What the conversion that wrote `folder` carried and left out; null for any other folder. */
  conversionOf(folder: string): PluginConversion | null {
    return this.made.get(this.keyOf(folder)) ?? null
  }

  /**
   * Writes a Kettu plugin from a harness plugin's folder. Sources inside managed publish staging
   * are converted into a fresh tracked staging directory (and the superseded staging root is
   * discarded); regular user folders write `<dir>-kettu` next to the source as before.
   */
  async folder(source: string): Promise<PluginConverted> {
    const staging = this.deps.staging
    if (staging?.isStagedPath(source)) {
      const converted = await convertFolder(source, this.deps.appVersion, {
        write: (files) => staging.stageFiles(files),
      })
      const github = staging.githubOf?.(source)
      if (github) staging.keepGithub?.(converted.path, { ...github, folder: null })
      await staging.discard(source)
      return this.remember({ ...converted, staged: true })
    }
    return this.remember(await convertFolder(source, this.deps.appVersion))
  }

  /** Writes a Kettu plugin from the files of a listing the account published as a harness plugin. */
  async listing(id: string): Promise<PluginConverted> {
    try {
      const mine = await this.deps.call({ kind: 'mine' })
      const listing = mine.listings.find((item) => item.id === id)
      const version =
        listing?.current ?? listing?.versions.find((item) => item.status === 'live')?.version
      if (!listing || listing.kind !== 'plugin' || !version) {
        throw new HostError('not_found', t('marketPublish.failure.not_found'))
      }
      const files = await this.download(id, version)
      const from = harnessOf(files)
      if (!from)
        throw new HostError(
          'invalid_params',
          t('plugins.convert.notHarness', { path: listing.slug }),
        )
      const made = convertHarnessPlugin(files, from, listing.slug, this.deps.appVersion)
      const dir = await writeConverted(path.join(this.deps.folder, made.name), made.files)
      return this.remember({ path: dir, name: made.name, conversion: made.conversion })
    } catch (error) {
      if (error instanceof MarketCallError) throw hostFailure(error.failure)
      throw error
    }
  }

  /** A version's files, each checked against the size and SHA-256 the service lists. */
  private async download(id: string, version: string): Promise<PackageFile[]> {
    const listed = await this.deps.call({ kind: 'version', id, version })
    checkFileList(listed.files)
    const files = new Array<PackageFile>(listed.files.length)
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < listed.files.length) {
        const at = next++
        const file = listed.files[at]!
        let answer: MarketResults['file']
        try {
          answer = await this.deps.call({
            kind: 'file',
            id,
            version,
            path: file.path,
            maxBytes: Math.min(file.size, PUBLISH_LIMITS.bytes),
          })
        } catch (error) {
          if (error instanceof MarketCallError && error.failure.code === 'too_large') {
            throw new HostError(
              'invalid_params',
              t('marketCommunity.mismatch', { path: file.path }),
            )
          }
          throw error
        }
        const data = Buffer.from(answer.data, 'base64')
        if (!matches(file, data, answer.sha256)) {
          throw new HostError('invalid_params', t('marketCommunity.mismatch', { path: file.path }))
        }
        files[at] = { path: file.path, data, mode: modeOf(data) }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, worker))
    return files
  }

  private remember(converted: PluginConverted): PluginConverted {
    this.made.set(this.keyOf(converted.path), converted.conversion)
    return converted
  }
}
