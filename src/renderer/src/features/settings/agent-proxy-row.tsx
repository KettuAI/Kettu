// Settings > Agents > <Agent> > Configuration > Proxy: three-state per-agent proxy override
// (Follow global / No proxy / Custom).

import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_AGENT_PROXY, DEFAULT_SETTINGS, type AgentProxyMode } from '@shared/settings'
import { wrongBypassRanges } from '@shared/proxy-bypass'
import { refusesProxy } from '@shared/socks-support'
import {
  agentProxyStatusNotice,
  chooseAgentProxyMode,
  createAgentProxyDraft,
  displayedAgentProxyMode,
  liveAgentProxyIssue,
  saveAgentProxyDraft,
  syncAgentProxyDraft,
  updateAgentProxyNoProxy,
  updateAgentProxyUrl,
} from '@renderer/stores/agent-proxy-state'
import { useHostScope } from '@renderer/stores/host-scope'
import { openSettingsRow } from '@renderer/stores/view'
import { BypassNote } from './bypass-note'
import { ProxyTestRow } from './proxy-test-row'
import { ControlError, Segmented, SetInput } from './controls'
import { BlockLine, RowShell, RowText } from './rows'
import { useApply } from './use-apply'

const isComposing = (event: KeyboardEvent<HTMLInputElement>): boolean =>
  event.nativeEvent.isComposing || event.keyCode === 229

/** Three-state per-agent proxy configuration row on an agent instance's settings page. */
export function AgentProxyRow({ status }: { status: AgentStatus }) {
  const { t } = useTranslation('settings')
  const settings = useHostScope().useSettingsStore((s) => s.settings)
  const globalProxy = settings.proxy ?? DEFAULT_SETTINGS.proxy
  const agentProxy = settings.agentProxies?.[status.id] ?? DEFAULT_AGENT_PROXY
  const [apply, error] = useApply()
  const [prevProxy, setPrevProxy] = useState(agentProxy)
  const [draft, setDraft] = useState(() => createAgentProxyDraft(agentProxy))

  if (agentProxy !== prevProxy) {
    setPrevProxy(agentProxy)
    setDraft((current) => syncAgentProxyDraft(current, agentProxy))
  }

  const urlInput = useRef<HTMLInputElement>(null)
  const noteId = useId()
  const bypassNoteId = useId()
  const shownMode = displayedAgentProxyMode(agentProxy, draft)
  const issue = liveAgentProxyIssue(agentProxy, draft)
  const invalid = issue !== null
  const notice = agentProxyStatusNotice(globalProxy, agentProxy, draft)

  const commitSave = (): boolean => {
    const result = saveAgentProxyDraft(draft, agentProxy)
    setDraft(result.draft)
    if (result.nextSetting) {
      apply({ agentProxies: { [status.id]: result.nextSetting } })
    }
    return result.draft.urlIssue === null
  }

  const handleChoose = (mode: AgentProxyMode) => {
    const result = chooseAgentProxyMode(draft, agentProxy, mode)
    setDraft(result.draft)
    if (result.nextSetting) {
      apply({ agentProxies: { [status.id]: result.nextSetting } })
    }
    if (result.focusUrl) {
      requestAnimationFrame(() => urlInput.current?.focus())
    }
  }

  const openGlobalProxy = () => openSettingsRow('advanced', null, 'proxy')

  const customRefused = !invalid && refusesProxy(status.id, draft.url)
  const globalRefused = globalProxy.mode === 'custom' && refusesProxy(status.id, globalProxy.url)
  const refusedNote = t('agents.proxy.socksRefused', { agent: status.harnessName })

  const customNoteKey =
    notice.kind === 'custom-socks-credentials'
      ? 'agents.proxy.socksCredentials'
      : notice.kind === 'custom-path-query-fragment'
        ? 'agents.proxy.pathQueryFragment'
        : notice.kind === 'custom-invalid'
          ? 'agents.proxy.invalid'
          : notice.kind === 'custom-draft'
            ? 'agents.proxy.draftNote'
            : 'agents.proxy.customActiveNote'

  return (
    <RowShell id="proxy">
      <div className="k-block">
        <BlockLine
          text={
            <RowText name={t('agents.proxy.name')} description={t('agents.proxy.description')} />
          }
        >
          <ControlError error={error} />
          <Segmented<AgentProxyMode>
            label={t('agents.proxy.name')}
            value={shownMode}
            options={[
              { value: 'follow', label: t('agents.proxy.follow') },
              { value: 'direct', label: t('agents.proxy.direct') },
              { value: 'custom', label: t('agents.proxy.custom') },
            ]}
            onChange={handleChoose}
          />
        </BlockLine>

        {shownMode === 'follow' && (
          <p className="k-block-note">
            {notice.kind === 'follow-global-custom' ? (
              <Trans
                ns="settings"
                i18nKey="agents.proxy.followGlobalCustomNote"
                values={{ url: notice.redactedUrl }}
                components={{
                  link: <button type="button" onClick={openGlobalProxy} className="k-link" />,
                }}
              />
            ) : (
              <Trans
                ns="settings"
                i18nKey="agents.proxy.followEnvironmentNote"
                components={{
                  link: <button type="button" onClick={openGlobalProxy} className="k-link" />,
                }}
              />
            )}
          </p>
        )}
        {shownMode === 'follow' && globalRefused && (
          <p role="status" className="k-block-note" data-invalid="">
            {refusedNote}
          </p>
        )}

        {shownMode === 'direct' && <p className="k-block-note">{t('agents.proxy.directNote')}</p>}

        {shownMode === 'custom' && (
          <div className="k-subrows ui-ss-rise">
            <label className="k-subrow">
              <span className="ui-sg-label">
                <b>{t('agents.proxy.url')}</b>
              </span>
              <SetInput
                ref={urlInput}
                value={draft.url}
                placeholder="http://proxy.example.com:8080"
                spellCheck={false}
                aria-invalid={invalid || undefined}
                aria-describedby={noteId}
                onChange={(e) =>
                  setDraft((current) => updateAgentProxyUrl(current, e.target.value))
                }
                onBlur={() => (draft.url.trim() || agentProxy.mode === 'custom') && commitSave()}
                onKeyDown={(e) => e.key === 'Enter' && !isComposing(e) && commitSave()}
                className="k-input--wide"
              />
            </label>
            <label className="k-subrow">
              <span className="ui-sg-label">
                <b>{t('agents.proxy.noProxyFor')}</b>
              </span>
              <SetInput
                value={draft.noProxy}
                aria-invalid={wrongBypassRanges(draft.noProxy).length > 0 || undefined}
                aria-describedby={bypassNoteId}
                placeholder="localhost, 127.0.0.1, .internal"
                spellCheck={false}
                onChange={(e) =>
                  setDraft((current) => updateAgentProxyNoProxy(current, e.target.value))
                }
                onBlur={() => draft.url.trim() && commitSave()}
                onKeyDown={(e) => e.key === 'Enter' && !isComposing(e) && commitSave()}
                className="k-input--wide"
              />
            </label>
            <BypassNote id={bypassNoteId} list={draft.noProxy} />
            <ProxyTestRow
              agentId={status.id}
              url={draft.url}
              disabled={!draft.url.trim() || invalid}
              resetKey={`agent:${status.id}:${draft.url.trim()}`}
            />
            <p
              id={noteId}
              role="status"
              className="k-subnote"
              data-invalid={invalid || customRefused || undefined}
            >
              {customRefused ? refusedNote : t(customNoteKey)}
            </p>
          </div>
        )}
      </div>
    </RowShell>
  )
}
