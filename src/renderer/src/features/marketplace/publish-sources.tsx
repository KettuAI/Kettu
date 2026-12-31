// What the Publish sheet offers on this computer: the skills, workflows, plugins and themes that
// were written here, each marked when the account already has a listing of it, and how an archive
// is picked and read.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { LocalThemePublishCandidate } from '@shared/agent-host'
import { toHandle, type MineListing, type PublishKind } from '@shared/market-publish'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { parentPath } from './model'
import { useInstalledPlugins } from './plugin-hooks'
import { pluginTitle } from './plugin-model'
import { usePublishedStore } from './published-hooks'
import { kettuPluginSubject, skillSubject, workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { useWorkflows } from './workflow-actions'
import { workflowGroup, workflowName } from './workflow-model'

/** Something written on this computer that can be published. */
export interface LocalPublishable {
  key: string
  name: string
  kind: PublishKind
  /** The folder to check. */
  path: string
  /** The listing the account has of it already, which a publish gives a new version. */
  listed: MineListing | null
  tile: ReactNode
}

function samePath(a: string, b: string): boolean {
  return a.replace(/[/\\]+$/, '') === b.replace(/[/\\]+$/, '')
}

/** What of this computer can be published, and which of it is published already. */
export function useLocalPublishables(): LocalPublishable[] {
  const scope = useHostScope()
  const locale = currentLocale()
  const store = usePublishedStore()
  const published = store((s) => s.published)
  const keptSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const installedPlugins = useInstalledPlugins()
  const { entries: workflows } = useWorkflows()
  const [localThemes, setLocalThemes] = useState<LocalThemePublishCandidate[]>([])

  useEffect(() => {
    let active = true
    void scope
      .request('market.localThemes', undefined)
      .then((res) => {
        if (active) setLocalThemes(res.themes)
      })
      .catch(() => {
        if (active) setLocalThemes([])
      })
    return () => {
      active = false
    }
  }, [scope])

  return useMemo(() => {
    const mine = published?.mine?.listings ?? []
    const origins = published?.origins ?? {}
    const listedOf = (kind: PublishKind, slug: string, path: string): MineListing | null =>
      mine.find((listing) => {
        const origin = origins[listing.id]
        return (
          listing.kind === kind &&
          ((origin && samePath(origin.path, path)) || listing.slug === slug)
        )
      }) ?? null

    const list: LocalPublishable[] = []
    for (const theme of localThemes) {
      list.push({
        key: `theme:${theme.id}`,
        name: theme.name,
        kind: 'theme',
        path: theme.path,
        listed: listedOf('theme', toHandle(theme.name), theme.path),
        tile: (
          <span
            className="mx-inspect-swatch"
            style={
              theme.swatch ? { background: theme.swatch.bg, color: theme.swatch.fg } : undefined
            }
            aria-hidden="true"
          >
            Aa
          </span>
        ),
      })
    }
    for (const plugin of installedPlugins ?? []) {
      if (!plugin.development || plugin.source.kind !== 'local') continue
      list.push({
        key: `plugin:${plugin.id}`,
        name: pluginTitle(plugin.contents, locale),
        kind: 'agent-plugin',
        path: plugin.source.path,
        listed: listedOf('agent-plugin', plugin.contents.name, plugin.source.path),
        tile: (
          <ItemTile
            subject={kettuPluginSubject({
              name: plugin.contents.name,
              icon: plugin.contents.icon,
            })}
            size="compact"
          />
        ),
      })
    }
    for (const skill of keptSkills) {
      if (skill.source !== 'local' || !skill.origin) continue
      list.push({
        key: `skill:${skill.id}`,
        name: skill.name,
        kind: 'skill',
        path: skill.origin,
        listed: listedOf('skill', toHandle(skill.name), skill.origin),
        tile: <ItemTile subject={skillSubject(skill.name)} size="compact" />,
      })
    }
    for (const entry of workflows) {
      if (!entry.file) continue
      if (workflowGroup(entry) === 'community' || entry.source === 'github') continue
      const folder = parentPath(entry.file)
      if (!folder) continue
      const name = workflowName(entry, locale)
      list.push({
        key: `wf:${entry.id}`,
        name,
        kind: 'workflow',
        path: folder,
        listed: listedOf('workflow', toHandle(name), folder),
        tile: <ItemTile subject={workflowSubject(entry)} size="compact" />,
      })
    }
    return list
  }, [localThemes, installedPlugins, keptSkills, workflows, published, locale])
}

/** Reads an archive's bytes as base64, since the host's messages are JSON. */
export function bytesToBase64(data: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** Asks the browser for a `.zip` file; null when none was chosen. */
export function pickWebZipFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.zip,application/zip'
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true })
    input.addEventListener('cancel', () => resolve(null), { once: true })
    input.click()
  })
}

/** Lists every kind, so a new one without a name fails the type check. */
const KIND_NAMES = {
  skill: 'kind.skill',
  workflow: 'kind.workflow',
  'mcp-server': 'kind.mcp',
  theme: 'kind.theme',
  'avatar-pack': 'kind.avatarPack',
  card: 'kind.card',
  'bot-template': 'kind.botTemplate',
  role: 'kind.role',
  'agent-plugin': 'kind.plugin',
  plugin: 'kind.plugin',
} as const satisfies Record<PublishKind, string>

/** The kind's name as the Marketplace calls it. */
export function useKindName(): (kind: PublishKind) => string {
  const { t } = useTranslation('marketplace')
  return (kind) => t(KIND_NAMES[kind])
}
