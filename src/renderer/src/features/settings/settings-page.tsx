import '@renderer/styles/affect/settings-appearance.css'
import '@renderer/styles/affect/settings-shortcuts.css'
import '@renderer/styles/affect/settings-remote.css'
import '@renderer/styles/affect/settings-harnesses.css'
import '@renderer/styles/affect/settings-ssh.css'
import '@renderer/styles/affect/settings-archived.css'
import '@renderer/styles/affect/settings-model-line.css'
import '@renderer/styles/sync-settings.css'
import {
  Fragment,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { popupOpen } from '@renderer/app/shortcuts'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { useReadyValue } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Icon } from '@renderer/components/affect/app-shell'
import { css as modelsCss } from '@renderer/components/affect/settings-models'
import { css as prefsCss } from '@renderer/components/affect/settings-preferences'
import { EmptyNote } from '@renderer/components/ui/empty'
import { HostNoticeCard } from '@renderer/features/shell/host-notice-card'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { offers } from '@renderer/features/theme-components/placed'
import { useHasEnglish } from '@renderer/lib/i18n'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import { formatShortcut, isMod, isWeb } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import {
  hostScope,
  HostScopeContext,
  LOCAL_SCOPE,
  retryHostScope,
  useSettingsHostStore,
  type HostScope,
} from '@renderer/stores/host-scope'
import { usableAgents } from '@renderer/stores/agents'
import { isAway, useOtherHost, useOtherHosts } from '@renderer/stores/hosts'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { sortAgentsForSettingsList } from '@shared/agent-availability'
import { FLEET_UPDATE_ROW } from '@shared/fleet-harness-updates'
import { arrange } from '@shared/theme-components/layout'
import { queryWords } from '@shared/word-match'
import {
  closeSettings,
  openProviderSettings,
  openSettings,
  openSettingsRow,
  settingsBack,
  useViewStore,
  type SettingsPart,
} from '@renderer/stores/view'
import { guardSettingsNavigation } from '@renderer/stores/unsaved-guard'
import { ArchivedSection } from './archived-section-def'
import { SetButton, Skel } from './controls'
import { HostPicker } from './host-picker'
import { HOST_SECTIONS } from './host-sections'
import {
  excerpt,
  FlashContext,
  highlight,
  matchesWords,
  rowText,
  type RowDef,
  type SectionDef,
} from './model'
import { GroupLabel, Notice, PageHeader, RowFrame, RowGroup, RowText, SectionBody } from './rows'
import { SettingsDialogFrame } from './settings-dialog'
import { attachCardGlide, useSettingsNavGlide } from './settings-glide'
import { SETTINGS_CORE_STYLES } from './settings-styles'
import { ThemedFrame } from './themed-frame'
import { ThemedNav } from './themed-nav'
import { webClusters } from './web-sections'
import { useClientParts, useSettingsSections, type ClientParts } from './pages'

const FLASH_MS = 1200

/**
 * Settings open as a modal over the app, which stays in view under the scrim: the list of
 * sections and search on the left, the selected section on the right. The view store opens and
 * closes it; Esc steps back from an item's page first.
 */
export default function SettingsPage() {
  const open = useViewStore((s) => s.settings.open)
  const title = useId()
  return (
    <SettingsDialogFrame open={open} titleId={title}>
      <SettingsContent titleId={title} />
    </SettingsDialogFrame>
  )
}

const SETTINGS_MODAL_STYLES: readonly PersistentStyleSheet[] = [
  ...SETTINGS_CORE_STYLES,
  { id: 'ui-settings-models', css: modelsCss },
  { id: 'ui-settings-preferences', css: prefsCss },
]

/** The sheets the settings screens are drawn with; mounted once persistently in document.head. */
function SettingsStyles() {
  usePersistentStyles(SETTINGS_MODAL_STYLES)
  return null
}

/**
 * The modal's content, for whatever holds it: the section list and the shown section. It reads
 * and changes the view store itself, and its close button closes Settings. The element holding it
 * carries `ui-as kettu-settings`, which give it the box and the shell's variables.
 */
export function SettingsContent({ titleId }: { titleId?: string }) {
  const client = useClientParts()
  const hostId = useShownHost()
  const scope = useMemo(() => (hostId === null ? LOCAL_SCOPE : hostScope(hostId)), [hostId])
  return (
    <HostScopeContext.Provider value={scope}>
      <AgentMarkHost.Provider value={scope.hostId}>
        <SettingsStyles />
        <SettingsSectionsHost client={client} scope={scope} titleId={titleId} />
      </AgentMarkHost.Provider>
    </HostScopeContext.Provider>
  )
}

/**
 * Evaluates host-scoped section hooks above `SettingsLayout` so search typing, section switching,
 * and row flashing inside `SettingsLayout` never re-run the section definitions.
 */
function SettingsSectionsHost({
  client,
  scope,
  titleId,
}: {
  client: ClientParts
  scope: HostScope
  titleId?: string
}) {
  const all = useSettingsSections(client)
  return <SettingsLayout all={all} scope={scope} titleId={titleId} />
}

/**
 * The host the picker chose while it can be shown: known here, and not away. One that goes away
 * leaves the picker at this computer, so it does not come back by itself later.
 */
function useShownHost(): string | null {
  const chosen = useSettingsHostStore((s) => s.hostId)
  const host = useOtherHost(chosen)
  const shown = host && !isAway(host.connection) ? host.id : null
  useEffect(() => {
    if (chosen !== null && shown === null) {
      useSettingsHostStore.setState({ hostId: null })
      const { settings } = useViewStore.getState()
      if (settings.open && settings.section === 'providers' && settings.item !== null) {
        openProviderSettings(null)
      }
    }
  }, [chosen, shown])
  return shown
}

function SettingsLayout({
  all,
  scope,
  titleId,
}: {
  all: SectionDef[][]
  scope: HostScope
  titleId?: string
}) {
  const { t } = useTranslation('settings')
  // The list and the page come from the same sections, so the web client lists only its own.
  // Another host's sections leave out what is this computer's own.
  const { sections, groups } = useMemo(() => {
    const listed = isWeb ? webClusters(all) : all
    const clusters =
      scope.hostId === null
        ? listed
        : listed.map((cluster) =>
            cluster.map((section) =>
              HOST_SECTIONS.has(section.id)
                ? { ...section, rows: section.rows.filter((row) => !row.here) }
                : section,
            ),
          )
    const flat = clusters.flat()
    // Drawn as three groups, as the settings list has them: this client's, the host's, About.
    const grouped =
      clusters.length > 2
        ? [clusters[0]!, clusters.slice(1, -1).flat(), clusters.at(-1)!]
        : clusters
    return { sections: flat, groups: grouped }
  }, [all, scope.hostId])
  const themedNav = useThemeComponent('settings.nav')
  const themedFrame = useThemeComponent('settings.frame')
  const navLayout = useThemeLayout('settings.nav')
  const arranged = useMemo(
    () =>
      groups.map((group) =>
        // Whatever a theme hides, the way to change the theme stays.
        arrange(
          group,
          (section) => section.id,
          navLayout?.hide
            ? { ...navLayout, hide: navLayout.hide.filter((id) => id !== 'appearance') }
            : navLayout,
        ),
      ),
    [groups, navLayout],
  )
  const several = useOtherHosts().length > 0
  const picker = !isWeb || several
  const [query, setQuery] = useState('')
  const needle = query.trim()
  const searching = needle.length > 0
  const hasEnglish = useHasEnglish()
  // Outside search, the sections' rows are not filtered at all.
  const { hits, hitCount } = useMemo(() => {
    if (!searching) return { hits: [] as SectionDef[], hitCount: 0 }
    const tokens = queryWords(needle)
    let count = 0
    const filtered = sections.map((s) => {
      const matched = s.rows.filter((r) => !r.unsearched && matchesWords(r, tokens))
      count += matched.length
      return { ...s, rows: matched }
    })
    return { hits: filtered, hitCount: count }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the rows' words gain their English names
  }, [searching, needle, sections, hasEnglish])
  const shown = useViewStore((s) => s.settings.section)
  const active = shown ?? 'general'
  const item = useViewStore((s) => (s.settings.section === active ? s.settings.item : null))
  // Keep sidebar selection immediate while deferring heavy section mounts so clicks paint first.
  const deferredActive = useDeferredValue(active)
  const deferredItem = useDeferredValue(item)
  const deferredView = useMemo(
    () => ({ active: deferredActive, item: deferredItem }),
    [deferredActive, deferredItem],
  )
  const readyView = useReadyValue(
    deferredView,
    deferredActive === 'storage' && deferredItem === 'archived' ? ArchivedSection : null,
  )
  const readyActive = readyView.active
  const readyItem = readyView.item
  const phone = usePhoneWindow()
  // A phone shows one screen at a time: the list, the search over it with its results, or a page.
  const phoneView = searching ? 'results' : shown ? 'page' : 'list'
  const selectedSection = sections.find((s) => s.id === active) ?? sections[0]!
  const page = sections.find((s) => s.id === readyActive) ?? sections[0]!
  const hostPage = HOST_SECTIONS.has(page.id)
  // Another host's values show once it sent them, never the defaults in their place.
  const waiting = scope.useSettingsStore((s) => !s.loaded) && hostPage && scope.hostId !== null
  const readError = scope.useSettingsStore((s) => s.error ?? null)
  const unread = hostPage && scope.hostId !== null ? readError : null
  const scroller = useRef<HTMLDivElement>(null)
  const navList = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  useSettingsNavGlide(navList, !phone && !themedNav)
  const [jump, setJump] = useState<string | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  const lastItem = useRef(readyItem)
  // What the page showed when it last moved, so a flashed row's jump ending keeps its place.
  const lastShown = useRef({ active: readyActive, item: readyItem, searching })

  // Opening a section from elsewhere, such as the app menu, leaves the results behind.
  const [seen, setSeen] = useState(active)
  if (seen !== active) {
    setSeen(active)
    setQuery('')
  }

  const choose = (id: SettingsPart) => {
    const proceed = () => {
      setQuery('')
      setJump(null)
      openSettings(id)
    }
    const { settings } = useViewStore.getState()
    if (settings.open && (settings.section !== id || settings.item !== null)) {
      guardSettingsNavigation(proceed)
    } else {
      proceed()
    }
  }

  const go = (section: SectionDef, row: RowDef) => {
    const proceed = () => {
      setQuery('')
      if (row.open) row.open()
      else openSettings(section.id)
      setJump(row.id)
    }
    guardSettingsNavigation(proceed)
  }

  // An agent's open_settings, or View in Settings on its card: the row flashes as a result's does.
  const asked = useViewStore((s) => (s.settings.open ? (s.settings.row ?? null) : null))
  const [took, setTook] = useState<string | null>(null)
  if (asked !== took) {
    setTook(asked)
    if (asked !== null) {
      setQuery('')
      setJump(asked)
    }
  }
  useEffect(() => {
    if (!asked) return
    // Redirect legacy `fleet-update` jumps that previously targeted Settings › Remote access.
    if (asked === FLEET_UPDATE_ROW && active === 'remote') {
      openSettingsRow('updates', null, FLEET_UPDATE_ROW)
      return
    }
    // Redirect legacy `workflow-auto` jumps that previously targeted Settings › Agents.
    if (active === 'agents' && (asked === 'workflow-auto' || asked.startsWith('workflow-auto:'))) {
      openSettingsRow('workflows', null, asked)
      return
    }
    // Redirect legacy Bot rows that previously lived inside Settings › Workflows or Agents.
    if (
      (active === 'workflows' || active === 'agents') &&
      (asked === 'bots-manage' ||
        asked === 'bots-max-concurrent' ||
        asked === 'bots-allow-handoff' ||
        asked === 'auto-archive-finished-bot-work')
    ) {
      openSettingsRow('bots', null, asked)
      return
    }
    // Redirect legacy `user-roles` jumps that previously targeted Settings › Agents.
    if (asked === 'user-roles' && active === 'agents') {
      openSettingsRow('roles', null, 'roles-custom')
      return
    }
    // Redirect legacy Appearance sidebar/toolbar/window rows to Layout and General.
    if (active === 'appearance' && (asked.startsWith('sidebar-') || asked.startsWith('toolbar-'))) {
      openSettingsRow('layout', null, asked)
      return
    }
    if (active === 'appearance' && asked === 'always-on-top') {
      openSettingsRow('general', null, asked)
      return
    }
    // Redirect legacy Conversation prompt-cache rows to Notifications.
    if (
      active === 'conversation' &&
      (asked === 'prompt-cache-drop-notice' || asked === 'prompt-cache-expiry-notice')
    ) {
      openSettingsRow('notifications', null, asked)
      return
    }
    // Redirect legacy Agents session-title and conversation-helper rows to Conversation.
    if (
      active === 'agents' &&
      (asked === 'session-titles' ||
        asked === 'session-title-constraints' ||
        asked === 'localize-upstream-titles' ||
        asked === 'prompt-suggestions' ||
        asked === 'thinking-translation-model')
    ) {
      openSettingsRow('conversation', null, asked)
      return
    }
    // Redirect legacy Usage indicators row to Conversation.
    if (active === 'storage' && asked === 'indicators') {
      openSettingsRow('conversation', null, asked)
      return
    }
    // Redirect legacy Terminal font rows to Appearance › Text.
    if (active === 'devtools' && (asked === 'font-family' || asked === 'font-size')) {
      openSettingsRow('appearance', null, asked)
      return
    }
    // Redirect legacy Computers relay-nodes row to Remote control › Relay.
    if (active === 'hosts' && asked === 'relay-nodes') {
      openSettingsRow('remote', null, asked)
      return
    }
    // Redirect legacy General tray-icon row to Appearance › Menu bar icon.
    if (active === 'general' && asked === 'tray-icon') {
      openSettingsRow('appearance', null, asked)
      return
    }
    // Redirect legacy Browser / Permissions site & always-allow rows into Always allow sub-pages.
    if (
      (active === 'browser' || (active === 'permissions' && item === null)) &&
      (asked === 'allowed-sites' ||
        asked === 'remembered-sites' ||
        asked === 'risky-links' ||
        asked === 'image-sites')
    ) {
      openSettingsRow('permissions', 'always-allow-sites', asked)
      return
    }
    if (active === 'permissions' && item === null && asked === 'allowed-devices') {
      openSettingsRow('permissions', 'always-allow-devices', asked)
      return
    }
    if (active === 'permissions' && item === null && asked === 'project-config-permissions') {
      openSettingsRow('permissions', 'always-allow-project-config', asked)
      return
    }
    // Redirect legacy lists that are now behind an Always allow row.
    if (active === 'permissions' && item === null && asked === 'no-allowed-apps') {
      openSettingsRow('permissions', null, 'always-allow-apps')
      return
    }
    if (active === 'permissions' && item === null && asked === 'page-permissions') {
      openSettingsRow('permissions', null, 'always-allow-artifacts')
      return
    }
    // Redirect legacy Browser proxy row to Advanced > Network.
    if (active === 'browser' && asked === 'proxy') {
      openSettingsRow('advanced', null, 'browser-proxy')
      return
    }
    // Custom model IDs are set on each agent's page, so a link that names no agent opens the first.
    if (
      asked === 'workflow-custom-models' &&
      (active === 'workflows' || (active === 'agents' && item === null))
    ) {
      const { order, byId } = scope.useAgentsStore.getState()
      const first = sortAgentsForSettingsList(usableAgents(order, byId)).find(
        (agent) => agent.id !== 'fake-agent',
      )
      if (first) {
        openSettingsRow('agents', first.id, asked)
        return
      }
    }
    useViewStore.setState((s) => ({ settings: { ...s.settings, row: null } }))
  }, [asked, active, item, scope])

  // Every page, and the results, start at the top; a search result starts at its row, and the
  // list, back from an item's page, at that item, which takes the focus.
  useLayoutEffect(() => {
    const view = scroller.current
    const left = lastItem.current
    lastItem.current = readyItem
    const shown = lastShown.current
    const moved =
      shown.active !== readyActive || shown.item !== readyItem || shown.searching !== searching
    lastShown.current = { active: readyActive, item: readyItem, searching }
    if (!view) return
    const row = jump ? view.querySelector<HTMLElement>(`[data-setting-row="${jump}"]`) : null
    const found =
      left && !readyItem && !searching
        ? view.querySelector<HTMLElement>(`[data-item-row="${left}"]`)
        : null
    if (row) {
      row.scrollIntoView({
        block: 'center',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      })
      setFlash(jump)
      setJump(null)
    } else if (found) {
      found.scrollIntoView({ block: 'center' })
      found.focus({ preventScroll: true })
    } else if (moved && !jump) {
      view.scrollTop = 0
    }
  }, [readyActive, readyItem, searching, jump, scope.hostId, waiting, page])

  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(null), FLASH_MS)
    return () => clearTimeout(timer)
  }, [flash])

  useEffect(() => {
    if (searching) return
    const activeNav = navList.current?.querySelector<HTMLElement>('[aria-current="page"]')
    activeNav?.scrollIntoView({ block: 'nearest' })
  }, [selectedSection.id, searching])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isShortcutRecordingActive()) return
      if (isMod(event) && !event.shiftKey && event.key.toLowerCase() === 'f') {
        // A dialog or menu over Settings keeps the focus: the search lies under it.
        if (popupOpen()) return
        event.preventDefault()
        search.current?.focus()
        search.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const navProps = {
    'aria-label': t('page.sections'),
    'data-kettu-region': 'settings-nav',
    'data-phone-view': phoneView,
  }
  const ownNav = (
    <nav {...navProps} className="kettu-settings__nav">
      <div className="kettu-settings__head">
        <h2 id={titleId} className="kettu-settings__title">
          {t('page.title')}
        </h2>
        {phone && (
          <button
            type="button"
            className="ui-as-icon-btn"
            aria-label={t('page.close')}
            onClick={closeSettings}
          >
            <Icon icon={Cancel01Icon} size={18} />
          </button>
        )}
      </div>
      <SettingsSearch value={query} onChange={setQuery} inputRef={search} />
      <div ref={navList} className="kettu-settings__list">
        <div className="kettu-settings__groups">
          {arranged.map((group, i) => (
            <div key={i} className="kettu-settings__group">
              {picker && i === 1 && <HostPicker hostId={scope.hostId} />}
              {group.map((section) => {
                const count = hits.find((h) => h.id === section.id)?.rows.length ?? 0
                return (
                  <NavRow
                    key={section.id}
                    section={section}
                    selected={!searching && section.id === selectedSection.id}
                    dim={searching && count === 0}
                    count={searching && count > 0 ? count : null}
                    onChoose={() => choose(section.id)}
                  />
                )
              })}
            </div>
          ))}
        </div>
      </div>
      {!phone && <HostNoticeCard className="mt-2" />}
    </nav>
  )
  const nav = themedNav ? (
    <ThemedNav
      of={themedNav}
      // A phone shows one of the two at a time, and which one is not the theme's to say.
      nav={
        <nav
          {...navProps}
          data-phone-view={phone ? phoneView : undefined}
          style={phone && phoneView === 'page' ? { display: 'none' } : undefined}
        />
      }
      listRef={navList}
      groups={arranged}
      current={searching ? null : selectedSection.id}
      counts={searching ? new Map(hits.map((hit) => [hit.id, hit.rows.length])) : null}
      phone={phone}
      title={
        <h2 id={titleId} className="k-inherit">
          {t('page.title')}
        </h2>
      }
      search={<SettingsSearch value={query} onChange={setQuery} inputRef={search} />}
      scope={picker && <HostPicker hostId={scope.hostId} />}
      onChoose={choose}
      fallback={ownNav}
    />
  ) : (
    ownNav
  )
  const closeButton = (
    <button
      type="button"
      className="ui-as-icon-btn kettu-settings__close"
      aria-label={t('page.close')}
      onClick={closeSettings}
    >
      <Icon icon={Cancel01Icon} size={16} />
    </button>
  )
  const pane = (
    <div
      ref={scroller}
      data-kettu-region="settings-body"
      data-phone-view={phoneView}
      className="kettu-settings__page"
    >
      {phone && phoneView === 'page' ? (
        <div className="kettu-settings__bar">
          {/* Back to the list of sections, or from an item's page to its section, whose own way
                back above its title the bar takes the place of. */}
          <button type="button" onClick={settingsBack} className="k-back">
            <Icon icon={ArrowLeft01Icon} size={16} />
            {item ? page.title : t('page.title')}
          </button>
          <button
            type="button"
            className="ui-as-icon-btn"
            aria-label={t('page.close')}
            onClick={closeSettings}
          >
            <Icon icon={Cancel01Icon} size={18} />
          </button>
        </div>
      ) : (
        !phone && !(themedFrame && offers(themedFrame.template, 'close')) && closeButton
      )}
      <FlashContext.Provider value={flash}>
        {/* A client's section shows this computer's own, whichever host the picker chose. */}
        <HostScopeContext.Provider value={hostPage ? scope : LOCAL_SCOPE}>
          <AgentMarkHost.Provider value={hostPage ? scope.hostId : null}>
            <div
              key={
                (readyItem ? `${page.id}/${readyItem}` : page.id) +
                (hostPage ? `@${scope.hostId ?? ''}` : '')
              }
              className="ui-as-page ui-sg ui-ss ui-sm ui-spf kettu-settings__body"
              data-section={!searching && !readyItem ? page.id : undefined}
            >
              {searching && <SearchResults query={needle} hits={hits} count={hitCount} onGo={go} />}
              {/* Keep the active settings page/editor mounted during search so unsaved drafts survive typing. */}
              <div hidden={searching}>
                <PartBoundary fallback={<SettingsSkeleton />}>
                  {readyItem && page.itemPage ? (
                    waiting ? (
                      <SettingsSkeleton />
                    ) : unread !== null ? (
                      <SettingsUnread hostId={scope.hostId!} error={unread} />
                    ) : (
                      page.itemPage(readyItem)
                    )
                  ) : (
                    <section aria-labelledby={`settings-${page.id}`}>
                      {page.hero ?? (
                        <PageHeader id={`settings-${page.id}`} title={page.title}>
                          {page.description}
                        </PageHeader>
                      )}
                      {waiting ? (
                        <SettingsSkeleton />
                      ) : unread !== null ? (
                        <SettingsUnread hostId={scope.hostId!} error={unread} />
                      ) : (
                        <SectionBody section={page} />
                      )}
                      {!waiting && unread === null && page.footer}
                    </section>
                  )}
                </PartBoundary>
              </div>
            </div>
          </AgentMarkHost.Provider>
        </HostScopeContext.Provider>
      </FlashContext.Provider>
    </div>
  )
  const own = (
    <>
      {nav}
      {pane}
    </>
  )
  if (!themedFrame) return own
  return (
    <ThemedFrame
      of={themedFrame}
      phone={phone}
      view={phoneView}
      nav={nav}
      page={pane}
      close={closeButton}
      closeLabel={t('page.close')}
      fallback={own}
    />
  )
}

/** Rows in place of another host's settings until it sent them. */
function SettingsSkeleton() {
  return (
    <div className="k-groups" aria-hidden>
      <section className="k-group">
        <RowGroup>
          {[0, 1, 2].map((row) => (
            <RowFrame
              key={row}
              text={
                <RowText
                  name={<Skel className="h-3.5 w-36" />}
                  description={<Skel className="mt-1.5 w-60" />}
                />
              }
            >
              <Skel shape="switch" />
            </RowFrame>
          ))}
        </RowGroup>
      </section>
    </div>
  )
}

/** In place of another host's settings when it did not send them: why, and trying again. */
function SettingsUnread({ hostId, error }: { hostId: string; error: string }) {
  const { t } = useTranslation(['settings', 'common'])
  const [busy, setBusy] = useState(false)
  const name = useOtherHost(hostId)?.name ?? ''
  const retry = () => {
    setBusy(true)
    void retryHostScope(hostId).finally(() => setBusy(false))
  }
  return (
    <Notice
      variant="error"
      title={t('page.hostUnread', { name })}
      action={
        <SetButton size="sm" loading={busy} onClick={retry}>
          {t('common:actions.retry')}
        </SetButton>
      }
    >
      {error}
    </Notice>
  )
}

function SettingsSearch({
  value,
  onChange,
  inputRef,
}: {
  value: string
  onChange: (value: string) => void
  inputRef: RefObject<HTMLInputElement | null>
}) {
  const { t } = useTranslation('settings')
  return (
    <label className="kettu-settings__search">
      <Icon icon={Search01Icon} size={14} />
      <input
        ref={inputRef}
        value={value}
        placeholder={t('page.search')}
        aria-label={t('page.search')}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(event) => {
          // Esc clears the search, then leaves the field; it does not close Settings.
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          event.stopPropagation()
          if (value) onChange('')
          else event.currentTarget.blur()
        }}
      />
      {value ? (
        <button
          type="button"
          aria-label={t('page.clearSearch')}
          className="kettu-settings__clear"
          onClick={() => {
            onChange('')
            inputRef.current?.focus()
          }}
        >
          <Icon icon={Cancel01Icon} size={10} />
        </button>
      ) : (
        <kbd aria-hidden>{formatShortcut('Mod+F')}</kbd>
      )}
    </label>
  )
}

function NavRow({
  section,
  selected,
  dim,
  count,
  onChoose,
}: {
  section: SectionDef
  selected: boolean
  /** While searching, a section without matches; it stays a way to its page. */
  dim: boolean
  count: number | null
  onChoose: () => void
}) {
  return (
    <button
      type="button"
      aria-current={selected ? 'page' : undefined}
      data-settings-section={section.id}
      data-dim={dim || undefined}
      onClick={onChoose}
      className="ui-as-side__item"
    >
      <Icon icon={section.icon} size={15} />
      <span className="ui-as-side__text">{section.title}</span>
      {count === null && section.badge && section.badge > 0 ? (
        <span
          className="kettu-settings__badge"
          data-tone={section.badgeTone ?? 'info'}
          aria-label={section.mark ?? String(section.badge)}
          title={section.mark}
        >
          {section.badge}
        </span>
      ) : (
        section.mark &&
        count === null && (
          <span
            role="img"
            aria-label={section.mark}
            title={section.mark}
            data-tone={section.markTone}
            className="kettu-settings__dot"
          />
        )
      )}
      {count !== null && (
        <span key={count} className="ui-as-side__count">
          {count}
        </span>
      )}
    </button>
  )
}

function SearchResults({
  query,
  hits,
  count,
  onGo,
}: {
  query: string
  hits: SectionDef[]
  count: number
  onGo: (section: SectionDef, row: RowDef) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <>
      <PageHeader id="settings-results" title={t('page.results')}>
        {count > 0 && t('page.resultsLine', { query, count })}
      </PageHeader>
      {count === 0 ? (
        <EmptyNote
          icon={<Icon icon={Search01Icon} size={18} />}
          title={t('page.noMatch', { query })}
          text={t('page.noMatchHint')}
        />
      ) : (
        <div className="k-groups">
          {hits.map(
            (section) =>
              section.rows.length > 0 && (
                <section key={section.id} aria-label={section.title} className="k-group">
                  <GroupLabel
                    group={{ id: section.id, label: section.title, count: section.rows.length }}
                  />
                  <div ref={attachCardGlide} className="ui-sg-card">
                    {section.rows.map((row) => (
                      <div key={row.id} className="k-row">
                        <button
                          type="button"
                          onClick={() => onGo(section, row)}
                          className="ui-sg-row k-item k-result"
                        >
                          <span className="k-hit" aria-hidden />
                          <ResultText row={row} query={query} />
                          <span className="k-chevron">
                            <Icon icon={ArrowRight01Icon} size={14} />
                          </span>
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              ),
          )}
        </div>
      )}
    </>
  )
}

function ResultText({ row, query }: { row: RowDef; query: string }) {
  const { name, description } = rowText(row)
  return (
    <span className="ui-sg-label">
      <b>
        <Marked text={name} query={query} />
      </b>
      {description && (
        <small className="k-clamp">
          <Marked text={excerpt(description, query)} query={query} />
        </small>
      )}
    </span>
  )
}

function Marked({ text, query }: { text: string; query: string }) {
  return highlight(text, query).map((part, i) =>
    part.match ? (
      <mark key={i} className="k-hl">
        {part.text}
      </mark>
    ) : (
      <Fragment key={i}>{part.text}</Fragment>
    ),
  )
}
