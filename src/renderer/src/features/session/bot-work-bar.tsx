import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  BubbleChatIcon,
  Copy01Icon,
  FolderOpenIcon,
  MoreHorizontalIcon,
  StopIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { Trans } from '@renderer/components/trans'
import type { SessionSummary } from '@shared/agent-host'
import { resolveBotSessionTargetId } from '@shared/bot-nav'
import {
  botRequestChatSession,
  isWorkingSessionStatus,
  type BotAvatar as BotAvatarSpec,
} from '@shared/bots'
import { modelOptionForValue } from '@shared/plan-limits'
import { resolveEffectiveProvider } from '@shared/provider-switch-policy'
import type { ConfigOption } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { Badge, badgeVariants } from '@renderer/components/ui/badge'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { CopyWorkSessionDialog } from '@renderer/features/bots/copy-work-session-dialog'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { revealBotRequest } from '@renderer/features/bots/reveal-request'
import { Glyph } from '@renderer/features/shell/glyph'
import { botWorkExecutionLevel, findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { basename } from '@renderer/lib/format'
import { botRequestHost, errorMessage, host } from '@renderer/lib/host'
import { sessionFolder } from '@renderer/lib/session-folder'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName, agentsOn, isAgentRemoved, useAgentsStore } from '@renderer/stores/agents'
import { useBotChatOfSession, useBotWorkRequest } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import {
  formatBotWorkStatusTitle,
  resolveBotWorkBarMode,
  type BotWorkBarMode,
} from '@shared/bot-work-bar-layout'
import { ComposerFoot } from './composer/composer-foot'
import { composerRunState } from './composer/composer-state'
import { addDraftQuote, quoteToken } from './composer/draft-quotes'
import { botDraftId, flushDraft, readDraft, writeDraft } from './composer/drafts'
import type { SelectOption } from './composer/levels'
import { nameOfModel } from './composer/model-list'
import { isSelect } from './composer/options'
import { useSessionView } from './use-thread'

const NO_CONFIG: ConfigOption[] = []

/**
 * Replaces the composer inside a Bot-owned work session: the session is watch-only to the user
 * (separate from the Bot's own execution permission level), who can stop it while it runs,
 * message the owning Bot about it, or copy it as their own session.
 */
export function BotWorkBar({ summary }: { summary: SessionSummary }) {
  const { t, i18n } = useTranslation('bots')
  const botRef = summary.bot
  const hostId = hostOfSession(summary)
  const request = useBotWorkRequest(summary)
  const hosts = useHostsStore((s) => s.status?.hosts)
  const targetBotId = botRef
    ? resolveBotSessionTargetId({
        bot: botRef,
        sessionHostId: hostId,
        requestBotId: request?.botId,
        requestHostId: botRef.requestId ? botRequestHost(botRef.requestId) : null,
        isKnownRemoteHost: (id) =>
          hosts ? otherHosts(useHostsStore.getState()).some((h) => h.id === id) : false,
      })
    : null
  const knownBot = useBotsStore((s) => (targetBotId ? s.byId[targetBotId] : undefined))
  // Here before a button needs to know whether that chat is still open.
  useBotChatOfSession(knownBot, request?.source.sessionId)
  const canShowInProject = useProjectsStore((s) =>
    Boolean(!summary.scratch && findProjectForSession(s.projects, summary)),
  )
  const session = useSessionView(summary.id)
  const folder = sessionFolder(summary)
  const agentLabel = agentName(summary.agentId, hostId)
  const agentInfo = useAgentsStore(
    useShallow((s) => {
      const found = agentsOn(s, hostId).byId[summary.agentId]
      return {
        unavailable: isAgentRemoved(s, summary.agentId, hostId) || found?.disabled === true,
        context: found?.capabilities.context ?? false,
        liveContext: found?.capabilities.liveContext ?? false,
        contextEstimates: found?.capabilities.contextEstimates,
        account: found?.account ?? null,
      }
    }),
  )
  const { providers: hostProviders } = useHostModelProviders(hostId)
  const config = session?.config ?? NO_CONFIG
  const effectiveProvider = resolveEffectiveProvider({
    optimistic: undefined,
    pendingProvider: session?.pendingProvider,
    localSwitch: null,
    sessionProvider: session?.provider,
  })
  const modelOption = config.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
  const limitAgentId = agentInfo.unavailable ? null : summary.agentId
  const limitAgentAccount = agentInfo.unavailable ? null : agentInfo.account
  const limitModel = useMemo(
    () =>
      modelOption ??
      (agentInfo.unavailable ? undefined : modelOptionForValue(undefined, summary.model ?? null)),
    [modelOption, agentInfo.unavailable, summary.model],
  )
  const activeProviderId = effectiveProvider?.providerId ?? null
  const providerLimitModel = useMemo(
    () => (effectiveProvider ? modelOptionForValue(undefined, effectiveProvider.model) : undefined),
    [effectiveProvider],
  )
  const modelName = effectiveProvider
    ? (hostProviders
        .find((p) => p.id === effectiveProvider.providerId)
        ?.models.find((m) => m.id === effectiveProvider.model)?.name ?? effectiveProvider.model)
    : (nameOfModel(modelOption) ?? summary.model ?? null)
  const sessionStatus = session?.status ?? summary.status
  const { starting, activeRunning } = composerRunState({
    status: sessionStatus,
    waitingBackground: session ? session.waitingBackground : summary.phase === 'waiting_background',
    heldOutside: session?.heldOutside === true,
  })
  const [stopping, setStopping] = useState(false)
  const [promoting, setPromoting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copyOpen, setCopyOpen] = useState(false)
  const [mode, setMode] = useState<BotWorkBarMode>('expanded')
  const barRef = useRef<HTMLDivElement>(null)
  const probeRef = useRef<HTMLDivElement>(null)

  const botId = knownBot?.id ?? targetBotId ?? null
  const botName = knownBot?.name ?? botRef?.botName ?? t('work.botFallback')
  const avatar: BotAvatarSpec = knownBot?.avatar ?? {
    kind: 'monogram',
    text: [...(botName.trim() || 'B')][0]!,
    palette: 'fox',
  }
  const running = isWorkingSessionStatus(summary.status)
  const awaitingPermission = summary.status === 'awaiting_permission'
  // A webhook's work asks here, in its own session, so no chat has the card to go to.
  const asksInChat =
    awaitingPermission &&
    botId !== null &&
    (request?.source.kind !== 'webhook' || request.escalatedSessionId !== null)
  const projectName = summary.scratch ? null : basename(summary.projectPath)
  const executionLevel = botWorkExecutionLevel(summary.agentId, request, session?.config)

  const statusKey = awaitingPermission
    ? 'work.barWaiting'
    : running
      ? 'work.barRunning'
      : 'work.barRan'
  const statusTitle = formatBotWorkStatusTitle(
    (placeholder) => t(statusKey, { bot: placeholder }),
    botName,
  )
  const levelName = executionLevel ? t(`grants.levels.${executionLevel}`) : null
  const fullLevelLabel = levelName
    ? t(running ? 'work.barLevel' : 'work.barLevelPast', { level: levelName })
    : null

  const measure = useCallback(() => {
    const bar = barRef.current
    const probe = probeRef.current
    if (!bar || !probe) return

    const barStyle = getComputedStyle(bar)
    const probeStyle = getComputedStyle(probe)
    const padX =
      (Number.parseFloat(barStyle.paddingLeft) || 0) +
      (Number.parseFloat(barStyle.paddingRight) || 0)
    const gap = Number.parseFloat(probeStyle.columnGap) || Number.parseFloat(probeStyle.gap) || 10
    const availableWidth = bar.clientWidth - padX

    const outerWidth = (key: string): number => {
      const el = probe.querySelector<HTMLElement>(`[data-measure="${key}"]`)
      if (!el) return 0
      const rectWidth = el.getBoundingClientRect().width
      const cs = getComputedStyle(el)
      const marginX =
        (Number.parseFloat(cs.marginLeft) || 0) + (Number.parseFloat(cs.marginRight) || 0)
      return rectWidth + marginX
    }

    const avatarWidth = outerWidth('avatar')
    const attnWidth = awaitingPermission ? outerWidth('attn') : 0
    const approvalWidth = asksInChat ? outerWidth('approval') : 0
    const stopWidth = running ? outerWidth('stop') : 0
    const fullBadgeWidth = fullLevelLabel ? outerWidth('badge-full') : 0
    const shortBadgeWidth = levelName ? outerWidth('badge-short') : 0
    const showInProjectWidth = canShowInProject ? outerWidth('show-in-project') : 0
    const tellBotWidth = botId ? outerWidth('tell-bot') : 0
    const copyWidth = outerWidth('copy')
    const moreButtonWidth = outerWidth('more') || 26

    const next = resolveBotWorkBarMode({
      availableWidth,
      gap,
      leadingWidth: avatarWidth + attnWidth,
      leadingCount: 1 + (awaitingPermission ? 1 : 0),
      primaryActionsWidth: approvalWidth + stopWidth,
      primaryActionsCount: (asksInChat ? 1 : 0) + (running ? 1 : 0),
      fullBadgeWidth,
      shortBadgeWidth,
      secondaryActionsWidth: showInProjectWidth + tellBotWidth + copyWidth,
      secondaryActionsCount: (canShowInProject ? 1 : 0) + (botId ? 1 : 0) + 1,
      moreButtonWidth,
    })
    setMode((prev) => (prev === next ? prev : next))
  }, [asksInChat, awaitingPermission, botId, canShowInProject, fullLevelLabel, levelName, running])

  useLayoutEffect(() => {
    measure()
  }, [measure, botName, i18n.language, stopping, promoting])

  useEffect(() => {
    const bar = barRef.current
    if (!bar) return
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => measure()) : null
    ro?.observe(bar)
    const unsubTheme = onThemeStyleChange(() => measure())
    let cancelled = false
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure()
    })
    return () => {
      cancelled = true
      ro?.disconnect()
      unsubTheme()
    }
  }, [measure])

  const collapsed = mode !== 'expanded'
  const compactBadge = mode === 'compact'
  const showInlineBadge = Boolean(
    executionLevel && fullLevelLabel && levelName && mode !== 'badge-in-menu',
  )

  const stop = async () => {
    setStopping(true)
    setError(null)
    try {
      await host('sessions.cancel', { sessionId: summary.id })
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setStopping(false)
    }
  }

  const showInProject = async () => {
    setPromoting(true)
    setError(null)
    try {
      await host('sessions.setBotWorkVisibility', {
        sessionId: summary.id,
        visibility: 'project',
      })
      toast(t('work.movedToProject'))
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setPromoting(false)
    }
  }

  const reviewApproval = () => {
    if (!botId) return
    const latestRequest = findBotWorkRequest(useBotsStore.getState().requestsById, summary)
    const targetSessionId =
      latestRequest?.escalatedSessionId ??
      (knownBot
        ? ((latestRequest ? botRequestChatSession(knownBot, latestRequest) : null) ??
          knownBot.mainSessionId)
        : null)
    const entryId = latestRequest?.escalatedEntryId ?? null
    if (targetSessionId && latestRequest && !entryId) {
      void revealBotRequest(targetSessionId, latestRequest)
    }
    openBotChat(botId, targetSessionId, entryId)
  }

  const tellBot = () => {
    if (!botId) return
    // The chat that handed this work out hears about it; the main chat when that one is gone.
    const latestRequest = findBotWorkRequest(useBotsStore.getState().requestsById, summary)
    const chatSessionId = knownBot
      ? ((latestRequest ? botRequestChatSession(knownBot, latestRequest) : null) ??
        knownBot.mainSessionId)
      : null
    const draftKey = chatSessionId ?? botDraftId(botId)
    const title = sessionTitle(summary)
    const quoteText = projectName ? `${title} (${projectName})` : title
    const existing = readDraft(draftKey)
    const quote = addDraftQuote(draftKey, existing, { text: quoteText })
    if (quote) {
      const token = quoteToken(quote.id)
      const next = existing.trim() ? `${token} ${existing}` : `${token} `
      writeDraft(draftKey, next)
      flushDraft(draftKey)
    }
    openBotChat(botId, chatSessionId)
    emitAppEvent({ kind: 'draft-written', draft: draftKey, focus: true })
  }

  return (
    <div className="relative flex min-w-0 flex-col">
      <div
        aria-hidden="true"
        inert
        className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden"
      >
        <div ref={probeRef} className="ks-bar w-max">
          <span data-measure="avatar" className="size-5 shrink-0" />
          {awaitingPermission && <span data-measure="attn" className="ks-status__attn" />}
          {executionLevel && fullLevelLabel && (
            <span
              data-measure="badge-full"
              className={badgeVariants({
                variant: executionLevel === 'full' ? 'error' : 'neutral',
              })}
            >
              {fullLevelLabel}
            </span>
          )}
          {executionLevel && levelName && (
            <span
              data-measure="badge-short"
              className={badgeVariants({
                variant: executionLevel === 'full' ? 'error' : 'neutral',
              })}
            >
              {levelName}
            </span>
          )}
          {asksInChat && (
            <span
              data-measure="approval"
              className={buttonVariants({ variant: 'default', size: 'dialog' })}
            >
              {t('work.goToApproval')}
            </span>
          )}
          {running && (
            <span
              data-measure="stop"
              className={buttonVariants({ variant: 'destructive-tint', size: 'dialog' })}
            >
              <span data-icon="inline-start" className="size-3.5 shrink-0" />
              {t('work.stop')}
            </span>
          )}
          {canShowInProject && (
            <span
              data-measure="show-in-project"
              className={buttonVariants({ variant: 'outline', size: 'dialog' })}
            >
              <span data-icon="inline-start" className="size-3.5 shrink-0" />
              {t('work.showInProject')}
            </span>
          )}
          {botId && (
            <span
              data-measure="tell-bot"
              className={buttonVariants({ variant: 'outline', size: 'dialog' })}
            >
              <span data-icon="inline-start" className="size-3.5 shrink-0" />
              {t('work.tellBot', { bot: botName })}
            </span>
          )}
          <span
            data-measure="copy"
            className={buttonVariants({ variant: 'outline', size: 'dialog' })}
          >
            <span data-icon="inline-start" className="size-3.5 shrink-0" />
            {t('work.copyAsMySession')}
          </span>
          <span
            data-measure="more"
            className={buttonVariants({
              variant: 'outline',
              size: 'dialog',
              className: 'w-6.5 px-0',
            })}
          />
        </div>
      </div>
      <div className="ks-bar-tray">
        <div
          ref={barRef}
          className="ks-bar"
          data-running={running ? '' : undefined}
          data-awaiting-permission={awaitingPermission ? '' : undefined}
          data-overflow-mode={mode}
        >
          <BotAvatar
            avatar={avatar}
            name={botName}
            botId={botId ?? undefined}
            size={20}
            className="shrink-0"
          />
          {awaitingPermission && mode !== 'badge-in-menu' && (
            <span className="ks-status__attn" aria-hidden />
          )}
          <p className="min-w-0 flex-1 truncate" title={statusTitle}>
            <Trans
              t={t}
              i18nKey={statusKey}
              values={{ bot: botName }}
              components={{
                b: <b />,
                span: <span className="text-tertiary" />,
              }}
            />
          </p>
          {showInlineBadge && executionLevel && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge
                    variant={executionLevel === 'full' ? 'error' : 'neutral'}
                    data-level={executionLevel}
                  />
                }
              >
                {compactBadge ? levelName : fullLevelLabel}
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-[calc(20rem*var(--ui-scale))]">
                {compactBadge ? (
                  <div className="flex flex-col gap-0.5">
                    <div className="font-medium">{fullLevelLabel}</div>
                    <div>{t('work.barWatchOnlyHint', { bot: botName })}</div>
                  </div>
                ) : (
                  t('work.barWatchOnlyHint', { bot: botName })
                )}
              </TooltipContent>
            </Tooltip>
          )}
          {asksInChat && (
            <Button variant="default" size="dialog" onClick={reviewApproval}>
              {t('work.goToApproval')}
            </Button>
          )}
          {running && (
            <Button
              variant="destructive-tint"
              size="dialog"
              disabled={stopping}
              onClick={() => void stop()}
            >
              {stopping ? (
                <Spinner data-icon="inline-start" className="size-3.5" />
              ) : (
                <Glyph icon={StopIcon} size={14} data-icon="inline-start" />
              )}
              {t('work.stop')}
            </Button>
          )}
          {collapsed ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="dialog"
                    className="w-6.5 px-0"
                    aria-label={t('work.moreActions')}
                    title={t('work.moreActions')}
                  />
                }
              >
                <Glyph icon={MoreHorizontalIcon} size={14} />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" sideOffset={8} className="max-w-72">
                {mode === 'badge-in-menu' && fullLevelLabel && (
                  <>
                    <DropdownMenuLabel
                      className="truncate"
                      title={t('work.barWatchOnlyHint', { bot: botName })}
                    >
                      {fullLevelLabel}
                    </DropdownMenuLabel>
                    <DropdownMenuSeparator />
                  </>
                )}
                {canShowInProject && (
                  <DropdownMenuItem disabled={promoting} onClick={() => void showInProject()}>
                    <Glyph icon={FolderOpenIcon} size={15} />
                    <span className="min-w-0 flex-1 truncate">{t('work.showInProject')}</span>
                  </DropdownMenuItem>
                )}
                {botId && (
                  <DropdownMenuItem onClick={tellBot}>
                    <Glyph icon={BubbleChatIcon} size={15} />
                    <span className="min-w-0 flex-1 truncate">
                      {t('work.tellBot', { bot: botName })}
                    </span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => setCopyOpen(true)}>
                  <Glyph icon={Copy01Icon} size={15} />
                  <span className="min-w-0 flex-1 truncate">{t('work.copyAsMySession')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              {canShowInProject && (
                <Button
                  variant="outline"
                  size="dialog"
                  disabled={promoting}
                  onClick={() => void showInProject()}
                >
                  <Glyph icon={FolderOpenIcon} size={14} data-icon="inline-start" />
                  {t('work.showInProject')}
                </Button>
              )}
              {botId && (
                <Button variant="outline" size="dialog" onClick={tellBot}>
                  <Glyph icon={BubbleChatIcon} size={14} data-icon="inline-start" />
                  {t('work.tellBot', { bot: botName })}
                </Button>
              )}
              <Button variant="outline" size="dialog" onClick={() => setCopyOpen(true)}>
                <Glyph icon={Copy01Icon} size={14} data-icon="inline-start" />
                {t('work.copyAsMySession')}
              </Button>
            </>
          )}
        </div>
        <ComposerFoot
          sessionId={summary.id}
          projectPath={summary.projectPath}
          folder={folder}
          isBotMain={false}
          agentWorktree={summary.agentWorktree ?? null}
          shownError={error}
          agentId={summary.agentId}
          limitAgentId={limitAgentId}
          agentName={agentLabel}
          hostId={hostId}
          config={config}
          agentAccount={agentInfo.account}
          limitAgentAccount={limitAgentAccount}
          activeRunning={activeRunning}
          starting={starting}
          closed={sessionStatus === 'closed'}
          reports={agentInfo.unavailable ? false : agentInfo.context}
          direct={agentInfo.unavailable ? false : agentInfo.liveContext}
          live={agentInfo.unavailable ? false : activeRunning && agentInfo.liveContext}
          estimates={agentInfo.unavailable ? undefined : agentInfo.contextEstimates}
          limitModel={limitModel}
          activeProviderId={activeProviderId}
          providerLimitModel={providerLimitModel}
          model={modelName}
          subagent={false}
          readOnly
        />
      </div>
      <CopyWorkSessionDialog
        open={copyOpen}
        onOpenChange={setCopyOpen}
        sessionId={summary.id}
        botId={botId}
        botName={botName}
        projectName={projectName}
      />
    </div>
  )
}
