// 设置 › 高级 › 网络 › 内置浏览器代理：内置浏览器三态独立代理（跟随全局 / 不使用代理 / 自定义）。

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { DEFAULT_BROWSER_PROXY, DEFAULT_SETTINGS, type BrowserProxyMode } from '@shared/settings'
import { wrongBypassRanges } from '@shared/proxy-bypass'
import { useHostScope } from '@renderer/stores/host-scope'
import { openSettingsRow } from '@renderer/stores/view'
import {
  browserProxyStatusNotice,
  chooseBrowserProxyMode,
  createBrowserProxyDraft,
  displayedBrowserProxyMode,
  liveBrowserProxyIssue,
  saveBrowserProxyDraft,
  syncBrowserProxyDraft,
  updateBrowserProxyNoProxy,
  updateBrowserProxyUrl,
} from '@renderer/stores/browser-proxy-state'
import { BypassNote } from './bypass-note'
import { ControlError, Segmented, SetInput } from './controls'
import { BlockLine } from './rows'
import { useApply } from './use-apply'

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/** 内置浏览器三态独立代理设置控件（保存后经主进程 setProxy 即时生效）。 */
export function BrowserProxyRow({ label }: { label: ReactNode }) {
  const { t } = useTranslation('settings')
  const settings = useHostScope().useSettingsStore((s) => s.settings)
  const globalProxy = settings.proxy ?? DEFAULT_SETTINGS.proxy
  const browserProxy = settings.browser?.proxy ?? DEFAULT_BROWSER_PROXY
  const [apply, error] = useApply()
  const [prevProxy, setPrevProxy] = useState(browserProxy)
  const [draft, setDraft] = useState(() => createBrowserProxyDraft(browserProxy))

  if (browserProxy !== prevProxy) {
    setPrevProxy(browserProxy)
    setDraft((current) => syncBrowserProxyDraft(current, browserProxy))
  }

  const urlInput = useRef<HTMLInputElement>(null)
  const noteId = useId()
  const bypassNoteId = useId()
  const shownMode = displayedBrowserProxyMode(browserProxy, draft)
  const issue = liveBrowserProxyIssue(browserProxy, draft)
  const invalid = issue !== null
  const notice = browserProxyStatusNotice(globalProxy, browserProxy, draft)

  const commitSave = (): boolean => {
    const result = saveBrowserProxyDraft(draft, browserProxy)
    setDraft(result.draft)
    if (result.nextSetting) {
      apply({ browser: { proxy: result.nextSetting } })
    }
    return result.draft.urlIssue === null
  }

  const handleChoose = (mode: BrowserProxyMode) => {
    const result = chooseBrowserProxyMode(draft, browserProxy, mode)
    setDraft(result.draft)
    if (result.nextSetting) {
      apply({ browser: { proxy: result.nextSetting } })
    }
    if (result.focusUrl) {
      requestAnimationFrame(() => urlInput.current?.focus())
    }
  }

  const openGlobalProxy = () => openSettingsRow('advanced', null, 'proxy')

  const customNoteKey =
    notice.kind === 'custom-socks-credentials'
      ? 'browser.proxy.socksCredentials'
      : notice.kind === 'custom-path-query-fragment'
        ? 'browser.proxy.pathQueryFragment'
        : notice.kind === 'custom-invalid'
          ? 'browser.proxy.invalid'
          : notice.kind === 'custom-draft'
            ? 'browser.proxy.draftNote'
            : 'browser.proxy.customActiveNote'

  return (
    <>
      <BlockLine text={label}>
        <ControlError error={error} />
        <Segmented<BrowserProxyMode>
          label={t('browser.proxy.name')}
          value={shownMode}
          options={[
            { value: 'follow', label: t('browser.proxy.follow') },
            { value: 'direct', label: t('browser.proxy.direct') },
            { value: 'custom', label: t('browser.proxy.custom') },
          ]}
          onChange={handleChoose}
        />
      </BlockLine>

      {shownMode === 'follow' && (
        <p className="k-block-note">
          {notice.kind === 'follow-global-custom' ? (
            <Trans
              ns="settings"
              i18nKey="browser.proxy.followGlobalCustomNote"
              values={{ url: notice.redactedUrl }}
              components={{
                link: <button type="button" onClick={openGlobalProxy} className="k-link" />,
              }}
            />
          ) : (
            <Trans
              ns="settings"
              i18nKey="browser.proxy.followSystemNote"
              components={{
                link: <button type="button" onClick={openGlobalProxy} className="k-link" />,
              }}
            />
          )}
        </p>
      )}

      {shownMode === 'direct' && <p className="k-block-note">{t('browser.proxy.directNote')}</p>}

      {shownMode === 'custom' && (
        <div className="k-subrows ui-ss-rise">
          <label className="k-subrow">
            <span className="ui-sg-label">
              <b>{t('browser.proxy.url')}</b>
            </span>
            <SetInput
              ref={urlInput}
              value={draft.url}
              placeholder="http://127.0.0.1:8899"
              spellCheck={false}
              aria-invalid={invalid || undefined}
              aria-describedby={noteId}
              onChange={(e) =>
                setDraft((current) => updateBrowserProxyUrl(current, e.target.value))
              }
              onBlur={() => (draft.url.trim() || browserProxy.mode === 'custom') && commitSave()}
              onKeyDown={(e) => e.key === 'Enter' && !isComposing(e) && commitSave()}
              className="k-input--wide"
            />
          </label>
          <label className="k-subrow">
            <span className="ui-sg-label">
              <b>{t('browser.proxy.noProxyFor')}</b>
            </span>
            <SetInput
              value={draft.noProxy}
              aria-invalid={wrongBypassRanges(draft.noProxy).length > 0 || undefined}
              aria-describedby={bypassNoteId}
              placeholder="localhost, 127.0.0.1, .internal"
              spellCheck={false}
              onChange={(e) =>
                setDraft((current) => updateBrowserProxyNoProxy(current, e.target.value))
              }
              onBlur={() => draft.url.trim() && commitSave()}
              onKeyDown={(e) => e.key === 'Enter' && !isComposing(e) && commitSave()}
              className="k-input--wide"
            />
          </label>
          <BypassNote id={bypassNoteId} list={draft.noProxy} />
          <p id={noteId} role="status" className="k-subnote" data-invalid={invalid || undefined}>
            {t(customNoteKey)}
          </p>
        </div>
      )}
    </>
  )
}
