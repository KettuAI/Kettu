// A plugin's settings and the notices it is sent, as its page in the Marketplace draws them: a row
// for each setting, a switch for each kind of notice. Each change goes to the host, which answers
// with the plugin as it is then.

import {
  Fragment,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type KeyboardEvent,
} from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  channelKindsMatchSystem,
  createPluginChannelKindsPool,
  PLUGIN_NOTICE_KINDS,
  systemEnabledNoticeKinds,
  type PluginChannelKindsPool,
  type PluginChannelKindsQueue,
  type PluginNoticeKind,
} from '@shared/plugin-channels'
import { shownSettings, type PluginSettingSection } from '@shared/plugin-settings'
import {
  declaredSettings,
  effectiveSetting,
  settingDescription,
  settingTitle,
  type InstalledKettuPlugin,
  type PluginSetting,
  type PluginSettingValue,
} from '@shared/plugins'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import {
  ControlError,
  Pill,
  SetButton,
  SetInput,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import { BlockLine, RowFrame, RowShell, RowText } from '@renderer/features/settings/rows'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope, type HostScope } from '@renderer/stores/host-scope'
import { sentenceGap } from './market-numbers'
import { MarketButton, Shelf } from './market-ui'
import { channelText, settingRow } from './plugin-model'
import {
  AgentSetting,
  ColorSetting,
  DateSetting,
  MultiSelectSetting,
  NumberSetting,
  PathSetting,
  ShortcutSetting,
  TextSetting,
  type FieldProps,
} from './plugin-setting-fields'
import { ModelSetting } from './plugin-setting-model'

type Channel = NonNullable<InstalledKettuPlugin['contents']['channels']>[number]

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/** Runs one change on the host and keeps the plugin it answers with; the error when it fails. */
async function put(
  scope: HostScope,
  run: () => Promise<InstalledKettuPlugin>,
): Promise<string | null> {
  try {
    scope.useMarketplaceStore.getState().putPlugin(await run())
    return null
  } catch (error) {
    return errorMessage(error)
  }
}

/** One of the plugin's settings. `focus` puts the caret in it, as when it is the first missing. */
export function PluginSettingRow({
  plugin,
  setting,
  focus = false,
}: {
  plugin: InstalledKettuPlugin
  setting: PluginSetting
  focus?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const scope = useHostScope()
  const [error, setError] = useState<string | null>(null)
  const commit = async (value: PluginSettingValue): Promise<string | null> => {
    const failed = await put(scope, () =>
      scope.request('plugins.setSetting', { pluginId: plugin.id, key: setting.key, value }),
    )
    setError(failed)
    return failed
  }
  const set = (value: PluginSettingValue): void => void commit(value)
  const stored = plugin.values?.[setting.key]
  const value = effectiveSetting(setting, stored)
  const title = settingTitle(setting, locale)
  const description = settingDescription(setting, locale) || undefined
  const opens = opensText(plugin, setting, t)
  const text = (
    <RowText
      name={
        <>
          {title}
          {setting.required && <span className="k-plug-required">{t('plugin.page.required')}</span>}
        </>
      }
      description={
        opens ? (
          <>
            {description && <span className="k-plug-says">{description}</span>}
            {opens}
          </>
        ) : (
          description
        )
      }
    />
  )
  const id = settingRow(setting.key)
  switch (setting.type) {
    case 'boolean':
      return (
        <RowFrame id={id} text={text}>
          <ControlError error={error} />
          <SettingSwitch label={title} checked={stored === true} onChange={set} />
        </RowFrame>
      )
    case 'select':
      return (
        <RowFrame id={id} text={text}>
          <ControlError error={error} />
          <SettingSelect
            label={title}
            value={typeof stored === 'string' ? stored : ''}
            options={(setting.options ?? []).map((option) => ({
              value: option.value,
              label: settingTitle(option, locale),
            }))}
            onChange={set}
          />
        </RowFrame>
      )
    case 'string':
    case 'url':
      return (
        <RowFrame id={id} text={text}>
          <ControlError error={error} />
          <TextField
            label={title}
            value={typeof stored === 'string' ? stored : ''}
            invalid={error !== null}
            focus={focus}
            onCommit={commit}
            onCancel={() => setError(null)}
          />
        </RowFrame>
      )
    case 'secret':
      return (
        <ProtectedSurface surface="secret-entry" scope="settings">
          <RowFrame id={id} text={text}>
            <SecretField plugin={plugin} setting={setting} focus={focus} />
          </RowFrame>
        </ProtectedSurface>
      )
    case 'text':
      return (
        <RowShell id={id}>
          <div className="k-block">
            <BlockLine text={text}>
              <ControlError error={error} />
            </BlockLine>
            <TextSetting setting={setting} value={value} onCommit={commit} focus={focus} />
          </div>
        </RowShell>
      )
    default: {
      const Field = FIELDS[setting.type]
      // A type this app does not know, from a newer computer: nothing to draw it with.
      if (!Field) return null
      return (
        <RowFrame id={id} text={text}>
          <ControlError error={error} />
          <Field
            setting={setting}
            value={value}
            onCommit={commit}
            focus={focus}
            pluginPermissions={plugin.contents.permissions}
          />
        </RowFrame>
      )
    }
  }
}

/** What the plugin can do in a folder or with a file chosen here, or why it cannot. */
function opensText(
  plugin: InstalledKettuPlugin,
  { key, type }: PluginSetting,
  t: TFunction<'marketplace'>,
): string | null {
  if ((type !== 'folder' && type !== 'file') || !plugin.reach) return null
  const { permissions } = plugin.contents
  const reads = permissions.includes('files.read')
  const writes = permissions.includes('files.write')
  if (!reads && !writes) return null
  const reach = plugin.reach[key] ?? 'open'
  if (reach === 'open') {
    return t(`plugin.opens.${type}.${reads && writes ? 'both' : reads ? 'read' : 'write'}`)
  }
  // It gets there without the choice.
  if (permissions.includes('files.anywhere')) return null
  return t(`plugin.opens.${type}.${reach}`)
}

const FIELDS: Partial<Record<PluginSetting['type'], ComponentType<FieldProps>>> = {
  number: NumberSetting,
  multiselect: MultiSelectSetting,
  folder: PathSetting,
  file: PathSetting,
  model: ModelSetting,
  agent: AgentSetting,
  color: ColorSetting,
  shortcut: ShortcutSetting,
  date: DateSetting,
}

/** Every setting that shows for what the others hold, under the headings the plugin gives them. */
export function PluginSettingCards({
  plugin,
  missing,
  focus,
}: {
  plugin: InstalledKettuPlugin
  /** What the plugin cannot work without and is not set, whose card stands out. */
  missing: readonly PluginSetting[]
  /** The setting to put the caret in. */
  focus: string | null
}) {
  const locale = currentLocale()
  const settings = declaredSettings(plugin.contents)
  const shown = new Set(shownSettings(settings, plugin.values ?? {}))
  const groups: { section: PluginSettingSection | null; settings: PluginSetting[] }[] = []
  for (const setting of settings) {
    const section =
      plugin.contents.settingSections?.find((item) => item.before === setting.key) ?? null
    if (section || groups.length === 0) groups.push({ section, settings: [] })
    if (shown.has(setting)) groups.at(-1)!.settings.push(setting)
  }
  return groups
    .filter((group) => group.settings.length > 0)
    .map((group) => (
      <Fragment key={group.section?.before ?? ''}>
        {group.section && (
          <header className="k-plug-group-head">
            <h4>{settingTitle(group.section, locale)}</h4>
            {group.section.description && <p>{settingDescription(group.section, locale)}</p>}
          </header>
        )}
        <div
          className="ui-sg-card"
          data-attention={
            group.settings.some(({ key }) => missing.some((item) => item.key === key)) || undefined
          }
        >
          {group.settings.map((setting) => (
            <PluginSettingRow
              key={setting.key}
              plugin={plugin}
              setting={setting}
              focus={setting.key === focus}
            />
          ))}
        </div>
      </Fragment>
    ))
}

/** A short text, saved when the field is left or Enter is pressed; Esc puts the old text back. */
function TextField({
  label,
  value,
  invalid,
  focus,
  onCommit,
  onCancel,
}: {
  label: string
  value: string
  invalid?: boolean
  focus: boolean
  onCommit: (value: string) => Promise<string | null>
  onCancel?: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const draftRef = useRef<string | null>(null)
  const cancelling = useRef(false)
  const updateDraft = (next: string | null): void => {
    draftRef.current = next
    setDraft(next)
  }
  const commit = async (): Promise<void> => {
    if (cancelling.current) {
      cancelling.current = false
      return
    }
    const submitted = draftRef.current
    if (submitted === null) return
    if (submitted === value) {
      updateDraft(null)
      onCancel?.()
      return
    }
    // Keep what the user typed when the host rejects it so it can be edited without re-entering.
    if ((await onCommit(submitted)) === null && draftRef.current === submitted) {
      updateDraft(null)
    }
  }
  return (
    <SetInput
      aria-label={label}
      aria-invalid={invalid || undefined}
      value={draft ?? value}
      spellCheck={false}
      autoComplete="off"
      autoFocus={focus}
      className="k-input--wide"
      onChange={(event) => updateDraft(event.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (isComposing(event)) return
        if (event.key === 'Enter') event.currentTarget.blur()
        else if (event.key === 'Escape') {
          event.stopPropagation()
          cancelling.current = true
          updateDraft(null)
          onCancel?.()
          event.currentTarget.blur()
        }
      }}
    />
  )
}

/** A secret shows only whether it is set; its value is typed here and never read back. */
function SecretField({
  plugin,
  setting,
  focus,
}: {
  plugin: InstalledKettuPlugin
  setting: PluginSetting
  focus: boolean
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const isSet = plugin.secretsSet?.includes(setting.key) ?? false
  // A secret the page asks for first opens ready to paste into.
  const [editing, setEditing] = useState(focus && !isSet)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (value: string | null): Promise<void> => {
    setBusy(true)
    const failed = await put(scope, () =>
      scope.request('plugins.setSecret', { pluginId: plugin.id, key: setting.key, value }),
    )
    setBusy(false)
    setError(failed)
    if (failed === null) {
      setEditing(false)
      setDraft('')
    }
  }
  if (!editing) {
    return (
      <>
        <ControlError error={error} />
        <Pill tone={isSet ? 'success' : 'neutral'}>
          {t(isSet ? 'plugin.secret.set' : 'plugin.secret.notSet')}
        </Pill>
        {isSet && (
          <SetButton disabled={busy} onClick={() => void run(null)}>
            {t('plugin.secret.clear')}
          </SetButton>
        )}
        <SetButton onClick={() => setEditing(true)}>
          {t(isSet ? 'plugin.secret.change' : 'plugin.secret.setAction')}
        </SetButton>
      </>
    )
  }
  return (
    <form
      className="contents"
      onSubmit={(event) => {
        event.preventDefault()
        if (draft !== '') void run(draft)
      }}
    >
      <ControlError error={error} />
      <SetInput
        type="password"
        autoFocus
        aria-label={settingTitle(setting, currentLocale())}
        placeholder={t('plugin.secret.placeholder')}
        value={draft}
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
        onChange={(event) => setDraft(event.target.value)}
      />
      <SetButton
        onClick={() => {
          setEditing(false)
          setDraft('')
          setError(null)
        }}
      >
        {t('plugin.secret.cancel')}
      </SetButton>
      <SetButton type="submit" variant="primary" loading={busy} disabled={draft === ''}>
        {t('plugin.secret.save')}
      </SetButton>
    </form>
  )
}

const channelPools = new WeakMap<
  HostScope['useMarketplaceStore'],
  PluginChannelKindsPool<InstalledKettuPlugin>
>()

function channelKindsQueue(
  scope: HostScope,
  pluginId: string,
  channelId: string,
): PluginChannelKindsQueue {
  let pool = channelPools.get(scope.useMarketplaceStore)
  if (!pool) {
    pool = createPluginChannelKindsPool<InstalledKettuPlugin>({
      onSaved: (plugin) => scope.useMarketplaceStore.getState().putPlugin(plugin),
      formatError: errorMessage,
    })
    channelPools.set(scope.useMarketplaceStore, pool)
  }
  return pool.get(`${pluginId}\0${channelId}`, (kinds) =>
    scope.request('plugins.setChannelKinds', { pluginId, channel: channelId, kinds }),
  )
}

function usePluginChannelKinds(scope: HostScope, plugin: InstalledKettuPlugin, channelId: string) {
  const queue = channelKindsQueue(scope, plugin.id, channelId)
  const state = useSyncExternalStore(queue.subscribe, queue.getState, queue.getState)
  const stored = plugin.channelKinds?.[channelId] ?? []
  return {
    picked: queue.effectiveKinds(stored),
    saving: state.saving,
    error: state.error,
    toggle: (kind: PluginNoticeKind, on: boolean) => queue.toggle(stored, kind, on),
    replace: (kinds: readonly PluginNoticeKind[]) => queue.replace(stored, kinds),
  }
}

/**
 * One plugin channel's notice-kind section: states that channel notices are independent of
 * Settings > Notifications and offers a one-shot copy of the current system toggles.
 */
export function PluginChannelSection({
  plugin,
  channel,
}: {
  plugin: InstalledKettuPlugin
  channel: Channel
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const notifications = scope.useSettingsStore((s) => s.settings.notifications)
  const channelState = usePluginChannelKinds(scope, plugin, channel.id)
  const [syncing, setSyncing] = useState(false)
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<number | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
    }
  }, [])

  const text = channelText(channel)
  const matchesSystem = channelKindsMatchSystem(channelState.picked, notifications)

  const copyFromSystem = async (): Promise<void> => {
    setSyncing(true)
    const kinds = systemEnabledNoticeKinds(notifications)
    const failed = await channelState.replace(kinds)
    if (!alive.current) return
    setSyncing(false)
    if (failed === null) {
      setCopied(true)
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => {
        copiedTimer.current = null
        setCopied(false)
      }, 1800)
    }
  }

  return (
    <Shelf
      title={t('plugin.page.notices')}
      note={text.title}
      end={
        <>
          <span role="status" className="sr-only">
            {copied ? t('plugin.page.noticesMatched') : ''}
          </span>
          <MarketButton
            look="quiet"
            busy={syncing}
            disabled={matchesSystem}
            title={
              matchesSystem
                ? t('plugin.page.noticesMatchesSystem')
                : t('plugin.page.noticesMatchSystemHint')
            }
            onClick={() => void copyFromSystem()}
          >
            {copied && <Icon icon={Tick02Icon} size={14} />}
            {t('plugin.page.noticesMatchSystem')}
          </MarketButton>
        </>
      }
    >
      <div className="ui-sg-card">
        <ChannelRows
          plugin={plugin}
          channel={channel}
          disabled={syncing}
          onPicked={() => {
            if (copiedTimer.current !== null) {
              window.clearTimeout(copiedTimer.current)
              copiedTimer.current = null
            }
            setCopied(false)
          }}
        />
      </div>
      <p className="mkt-under">
        {text.description ?? t('plugin.page.noticesHint')}
        {sentenceGap()}
        {t('plugin.page.noticesIndependent')}
      </p>
    </Shelf>
  )
}

/** The kinds of notice the user sends to one of the plugin's channels, a switch for each. */
export function ChannelRows({
  plugin,
  channel,
  disabled = false,
  error: controlledError,
  onError,
  onPicked,
}: {
  plugin: InstalledKettuPlugin
  channel: Channel
  disabled?: boolean
  error?: string | null
  onError?: (error: string | null) => void
  onPicked?: () => void
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const channelState = usePluginChannelKinds(scope, plugin, channel.id)
  const error = controlledError ?? channelState.error
  const pick = (kind: PluginNoticeKind, on: boolean): void => {
    onPicked?.()
    void channelState.toggle(kind, on).then((failed) => {
      onError?.(failed)
    })
  }
  return (
    <>
      {PLUGIN_NOTICE_KINDS.map((kind) => (
        <RowFrame
          key={kind}
          id={`channel-${channel.id}-${kind}`}
          text={
            <RowText
              name={t(`notifications.${kind}.name`)}
              description={t(`notifications.${kind}.description`)}
            />
          }
        >
          <SettingSwitch
            label={t(`notifications.${kind}.name`)}
            checked={channelState.picked.includes(kind)}
            disabled={disabled}
            onChange={(on) => pick(kind, on)}
          />
        </RowFrame>
      ))}
      {error && <RowFrame text={<ControlError error={error} wrap />} />}
    </>
  )
}
