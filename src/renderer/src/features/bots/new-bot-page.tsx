// New Bot: a page in the main area, as New session is. Identity, role and resources; entries
// and webhooks are added in its settings once the Bot exists.

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  Edit02Icon,
  FolderOpenIcon,
  MagicWand01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  INITIAL_BOT_CREATE_FLOW_STATE,
  createBotAvatarRetryRunner,
  runBotCreateFlow,
  type BotAvatarUploadPayload,
  type BotCreateFlowState,
} from '@shared/bot-create-flow'
import { normalizeBotHandle, sanitizeBotHandleInput, validateBotHandle } from '@shared/bot-handle'
import {
  BOT_EXAMPLES,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  DEFAULT_BOT_LIMITS,
  DEFAULT_BOT_SYNC_MODE,
  isBotPlaceGrant,
  slugifyBotHandle,
  type BotAvatar as BotAvatarSpec,
  type BotExampleId,
  type BotGrant,
  type BotGrantLevel,
  type BotLimits,
  type BotSyncMode,
} from '@shared/bots'
import type { ExternalProvider } from '@shared/external-bots'
import { resolveCreateCompletion } from '@shared/form-draft-match'
import { roleSummary } from '@shared/bot-role-summary'
import { Dropdown, Icon, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { DropdownMenu, DropdownMenuTrigger } from '@renderer/components/ui/dropdown-menu'
import { progressToast, showToast, toast } from '@renderer/components/ui/toast'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { resolveHostDefaultAgent } from '@renderer/features/session/new-session/default-agent'
import { HostMenuContent } from '@renderer/features/session/new-session/host-menu'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { GroupNote } from '@renderer/features/settings/rows'
import { TopBar } from '@renderer/features/shell/top-bar'
import { back } from '@renderer/app/history'
import {
  DEFAULT_BOT_AVATAR,
  formatBotHostError,
  resolveExampleIdentity,
} from '@renderer/lib/bot-ui-state'
import { errorMessage, hasBotOnHost, hostAt, learnBotHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import {
  dropFormDraftIfMatching,
  keepFormDraft,
  newBotDraftKey,
  readFormDraft,
  useFormDraft,
} from '@renderer/stores/form-drafts'
import { useHostDefaultAgent } from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import {
  openBot,
  openBotEditor,
  openMarketplace,
  openNewSession,
  useViewStore,
  type BotPrefillDraft,
} from '@renderer/stores/view'
import { fileNewBot } from '@renderer/features/sidebar/bot-group-actions'
import { AgentModelPicker, type AgentChoice } from './agent-model-picker'
import type { PendingAvatarUpload } from './avatar-image'
import { AvatarPicker, type PendingPackAvatarSelection } from './avatar-picker'
import { BotAvatar } from './bot-avatar'
import { BotDescriptionField } from './bot-description-field'
import { BotSettingsStyles } from './bot-settings-styles'
import { mergeGrants, useBotAgentChoices, useBotTargets, useSshServers } from './bot-page-model'
import { ExternalConnectPage, NewBotKind } from './external/connect-page'
import { AddGrantRow, GrantRow, GrantsCard } from './grant-rows'
import { addTemplateRoutines } from './template-extras'
import './bot-pages.css'
import './bot-template.css'

const DEFAULT_AVATAR: BotAvatarSpec = DEFAULT_BOT_AVATAR

/** What New Bot keeps while another page shows. */
interface NewBotDraft {
  name: string
  nameTouched: boolean
  handle: string
  handleTouched: boolean
  avatar: BotAvatarSpec
  avatarTouched: boolean
  upload: PendingAvatarUpload | null
  pendingPack: PendingPackAvatarSelection | null
  role: string
  ownDescription: string | null
  limits: BotLimits
  grants: BotGrant[]
  syncMode: BotSyncMode
  newLevel: BotGrantLevel
  picked: AgentChoice | null
}

/** The level an example suggests for the resources added after it. */
function exampleLevel(id: BotExampleId | null | undefined): BotGrantLevel {
  const level = BOT_EXAMPLES.find((e) => e.id === id)?.scope.level
  return level === 'read' ? 'read' : level === 'edit' ? 'write' : 'commands'
}

/**
 * Keeps avatar upload recovery detached from NewBotPage so opening the newly created Bot
 * immediately prevents duplicate creation while letting the user retry the upload or dismiss
 * the notice to keep the default avatar.
 */
function notifyAvatarUploadFailure(
  initialState: BotCreateFlowState,
  pendingAvatar: BotAvatarUploadPayload,
  home: string | null,
  answerProposal: ((botId: string) => Promise<unknown>) | undefined,
  initialError: unknown,
): void {
  const bot = initialState.createdBot
  if (!bot) return

  const runner = createBotAvatarRetryRunner(initialState, pendingAvatar, {
    answerProposal,
    uploadAvatar: (botId, payload) => {
      if (home !== null && !hasBotOnHost(botId, home)) learnBotHost(botId, home)
      return useBotsStore.getState().uploadAvatar(botId, payload.mimeType, payload.dataBase64)
    },
  })

  const showFailure = (error: unknown, isRetry: boolean) => {
    showToast(
      i18n.t(isRetry ? 'bots:create.avatarRetryFailed' : 'bots:create.avatarUploadFailed', {
        name: bot.name,
      }),
      {
        label: i18n.t('bots:create.retryAvatar'),
        onClick: () => {
          void retry()
        },
      },
      {
        tone: 'warning',
        description: errorMessage(error),
        duration: Infinity,
      },
    )
  }

  const retry = async () => {
    if (!runner.canRetry()) return
    const progress = progressToast(i18n.t('bots:create.retryingAvatar', { name: bot.name }))
    const result = await runner.retry()
    if (result.kind === 'ignored') {
      progress.close()
      return
    }
    if (result.kind === 'succeeded') {
      progress.done(i18n.t('bots:create.avatarRetryDone', { name: bot.name }))
      return
    }
    progress.close()
    showFailure(result.error, true)
  }

  showFailure(initialError, false)
}

interface NewBotFormProps {
  example?: BotExampleId | null
  /** Draft fields filled in when opened from "Edit first" on a create_bot proposal card. */
  prefill?: BotPrefillDraft | null
  /** The host a new Bot is made on, null being this computer. */
  hostId?: string | null
  /** The sidebar group the new Bot goes into, on whichever host it is made. */
  groupName?: string | null
}

/** New Bot, or connecting an account at another service in its place. */
export default function NewBotPage({
  connect = null,
  ...form
}: {
  connect?: 'choose' | ExternalProvider | null
} & NewBotFormProps) {
  if (!connect) return <NewBotForm {...form} />
  return (
    <ExternalConnectPage
      step={connect}
      hostId={form.hostId ?? null}
      groupName={form.groupName ?? null}
    />
  )
}

function NewBotForm({
  example,
  prefill = null,
  hostId: home = null,
  groupName = null,
}: NewBotFormProps) {
  const { t } = useTranslation('bots')
  const createBot = useBotsStore((s) => s.create)
  const uploadAvatar = useBotsStore((s) => s.uploadAvatar)
  const applyPackAvatar = useBotsStore((s) => s.applyPackAvatar)
  const botsById = useBotsStore((s) => s.byId)
  const botHomes = useBotsStore((s) => s.homes)
  const targetsQuery = useBotTargets(home)
  const { targets } = targetsQuery
  const servers = useSshServers(home)
  const agents = useBotAgentChoices(home)
  const pairedHosts = useOtherHosts()
  const chosenHome = useHostInfo(home)

  const draftKey = newBotDraftKey(home, { example, prefill })
  const [initial] = useState((): NewBotDraft => {
    const kept = readFormDraft<NewBotDraft>(draftKey)
    if (kept) return kept
    const start = example ? BOT_EXAMPLES.find((e) => e.id === example) : undefined
    return {
      name: prefill ? prefill.name : start ? t(`examples.${start.id}.name`) : '',
      nameTouched: Boolean(prefill),
      handle: prefill ? sanitizeBotHandleInput(prefill.handle) : (start?.defaultHandle ?? ''),
      handleTouched: Boolean(prefill),
      avatar: prefill?.avatar ?? start?.avatar ?? DEFAULT_AVATAR,
      avatarTouched: Boolean(prefill?.avatar),
      upload: prefill?.upload ?? null,
      pendingPack: null,
      role: prefill ? prefill.roleMarkdown : start ? t(`examples.${start.id}.role`) : '',
      ownDescription: prefill?.description || null,
      limits: prefill?.limits ?? start?.limits ?? DEFAULT_BOT_LIMITS,
      grants: prefill?.grants ?? [],
      syncMode: DEFAULT_BOT_SYNC_MODE,
      newLevel: exampleLevel(start?.id),
      picked: prefill
        ? { agentId: prefill.agentId, model: prefill.model, effort: prefill.effort }
        : null,
    }
  })
  const [name, setName] = useState(initial.name)
  const [nameTouched, setNameTouched] = useState(initial.nameTouched)
  const [handle, setHandle] = useState(initial.handle)
  const [handleTouched, setHandleTouched] = useState(initial.handleTouched)
  const [avatar, setAvatar] = useState<BotAvatarSpec>(initial.avatar)
  const [avatarTouched, setAvatarTouched] = useState(initial.avatarTouched)
  const [upload, setUpload] = useState<PendingAvatarUpload | null>(initial.upload)
  const [pendingPack, setPendingPack] = useState<PendingPackAvatarSelection | null>(
    initial.pendingPack,
  )
  const [role, setRole] = useState(initial.role)
  // Null until the user writes one: until then the role's first sentence stands as its draft.
  const [ownDescription, setOwnDescription] = useState<string | null>(initial.ownDescription)
  const description = ownDescription ?? roleSummary(role)
  const [limits, setLimits] = useState<BotLimits>(initial.limits)
  const [grants, setGrants] = useState<BotGrant[]>(initial.grants)
  const [syncMode, setSyncMode] = useState<BotSyncMode>(initial.syncMode)
  const [newLevel, setNewLevel] = useState<BotGrantLevel>(initial.newLevel)
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [homeMenuOpen, setHomeMenuOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [serverHandleError, setServerHandleError] = useState<{
    hostId: string | null
    handle: string
    message: string
  } | null>(null)
  const handleHintId = useId()
  const handleInputRef = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)
  const savingRef = useRef(false)
  const createFlowRef = useRef<BotCreateFlowState>(INITIAL_BOT_CREATE_FLOW_STATE)
  // New session's default agent on the home host, on its own model, until the user picks another.
  const hostDefault = useHostDefaultAgent(home)
  const defaultAgent = useAgentsStore((s) => resolveHostDefaultAgent(home, s, hostDefault))
  const [picked, setPicked] = useState<AgentChoice | null>(initial.picked)
  const values: NewBotDraft = {
    name,
    nameTouched,
    handle,
    handleTouched,
    avatar,
    avatarTouched,
    upload,
    pendingPack,
    role,
    ownDescription,
    limits,
    grants,
    syncMode,
    newLevel,
    picked,
  }
  const latestValuesRef = useRef(values)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useLayoutEffect(() => {
    latestValuesRef.current = values
  })
  const discardDraft = useFormDraft(draftKey, home, values)
  const pickedDisabled = useAgentsStore((s) =>
    picked ? agentsOn(s, home).byId[picked.agentId]?.disabled === true : false,
  )
  const validPicked = picked && !pickedDisabled ? picked : null
  const startAgent = agents.find((a) => a.id === defaultAgent) ?? agents[0]
  const choice: AgentChoice | null =
    validPicked ?? (startAgent ? { agentId: startAgent.id, model: null, effort: null } : null)

  const rawHandleInput = handleTouched ? handle : handle || slugifyBotHandle(name)
  const shownHandle = normalizeBotHandle(rawHandleInput)
  const handleValidation = validateBotHandle(shownHandle, botsById, {
    hostId: home,
    homes: botHomes,
  })
  const hasActiveHandleCandidate =
    handleTouched || name.trim().length > 0 || handle.trim().length > 0
  const activeServerHandleError =
    serverHandleError &&
    serverHandleError.hostId === home &&
    serverHandleError.handle === shownHandle
      ? serverHandleError.message
      : null
  const handleError =
    handleValidation.status === 'invalid'
      ? t('errors.invalidHandle')
      : hasActiveHandleCandidate && handleValidation.status === 'taken'
        ? t('errors.handleTaken', { handle: shownHandle })
        : activeServerHandleError
  const homeName = chosenHome.name || t('thisComputer')
  const displayName = name.trim() || t('create.namePlaceholder')
  const places = grants.flatMap((grant, index) =>
    isBotPlaceGrant(grant) ? [{ grant, index }] : [],
  )
  const sshGrants = grants.flatMap((grant, index) =>
    grant.kind === 'ssh' ? [{ grant, index }] : [],
  )
  const problem = !name.trim()
    ? t('create.missingName')
    : handleError
      ? handleError
      : !choice
        ? t('create.noAgent')
        : null

  // An example fills the role, suggested limits and any untouched name, handle or avatar.
  const applyExample = (id: BotExampleId | null) => {
    const spec = id ? BOT_EXAMPLES.find((e) => e.id === id) : undefined
    const nextIdentity = resolveExampleIdentity(
      {
        name,
        handle,
        avatar,
        nameTouched,
        handleTouched,
        avatarTouched,
        hasUpload: Boolean(upload),
      },
      spec
        ? {
            name: t(`examples.${spec.id}.name`),
            defaultHandle: spec.defaultHandle,
            avatar: spec.avatar,
          }
        : null,
    )
    setName(nextIdentity.name)
    setHandle(nextIdentity.handle)
    setServerHandleError(null)
    setAvatar(nextIdentity.avatar)
    setRole(spec ? t(`examples.${spec.id}.role`) : '')
    setLimits(spec?.limits ?? DEFAULT_BOT_LIMITS)
    setNewLevel(exampleLevel(spec?.id))
  }

  const grantRow = ({ grant, index }: { grant: BotGrant; index: number }) => (
    <GrantRow
      key={index}
      home={home}
      grant={grant}
      targets={targets}
      servers={servers}
      onChange={(next) => setGrants((all) => all.map((g, j) => (j === index ? next : g)))}
      onRemove={() => setGrants((all) => all.filter((_, j) => j !== index))}
    />
  )

  // The form goes with the Bot to another host, where it opens again, all but the grants and the
  // picked agent, which belong to the host they were chosen on.
  const moveHome = (next: string | null) => {
    if (next === home || saving) return
    if (prefill || readFormDraft(draftKey)) {
      discardDraft()
      const moved: NewBotDraft = { ...values, grants: [], picked: null }
      keepFormDraft(newBotDraftKey(next, { example, prefill }), next, moved)
      if (grants.length > 0) toast(t('create.grantsDropped'))
    }
    openBotEditor(null, {
      replace: true,
      hostId: next,
      ...(example ? { example } : {}),
      ...(prefill ? { prefill } : {}),
      ...(groupName ? { groupName } : {}),
    })
  }

  const leave = () => {
    discardDraft()
    if (prefill?.proposal && useViewStore.getState().history.back.length > 0) {
      back()
      return
    }
    openNewSession(null, null)
  }

  const create = async () => {
    if (problem || saving || savingRef.current || !choice) return
    const submittedDraft = values
    savingRef.current = true
    setSaving(true)
    const pendingAvatar: BotAvatarUploadPayload | null = upload
      ? { mimeType: upload.mimeType, dataBase64: upload.dataBase64 }
      : null
    const proposal = prefill?.proposal && prefill.proposal.hostId === home ? prefill.proposal : null
    const answerProposal = proposal
      ? (botId: string) =>
          hostAt(proposal.hostId, 'bots.answerChange', {
            sessionId: proposal.sessionId,
            entryId: proposal.entryId,
            decision: 'confirm',
            createdBotId: botId,
          })
      : undefined
    try {
      const outcome = await runBotCreateFlow(createFlowRef.current, pendingAvatar, {
        createBot: () =>
          createBot(
            {
              name: name.trim(),
              handle: shownHandle,
              description: description.trim(),
              // An uploaded or pack avatar is copied once the Bot exists; it starts on the default preset.
              avatar: avatar.kind === 'image' || avatar.kind === 'pack' ? DEFAULT_AVATAR : avatar,
              agentId: choice.agentId,
              model: choice.model,
              effort: choice.effort,
              grants,
              limits,
              roleMarkdown: role,
              ...(syncMode === 'replica' ? { syncMode } : {}),
              ...(proposal && prefill?.createdBy ? { createdBy: prefill.createdBy } : {}),
              ...(prefill?.fromTemplate ? { fromTemplate: prefill.fromTemplate } : {}),
            },
            home,
          ),
        answerProposal,
        uploadAvatar: (botId, payload) => uploadAvatar(botId, payload.mimeType, payload.dataBase64),
      })
      if (outcome.kind === 'create_failed') {
        createFlowRef.current = outcome.state
        const { message, descriptor } = formatBotHostError(outcome.error, shownHandle)
        if (mountedRef.current && descriptor?.field === 'handle') {
          setServerHandleError({ hostId: home, handle: shownHandle, message })
          handleInputRef.current?.focus()
          handleInputRef.current?.select()
        }
        toast(message, undefined, { tone: 'warning' })
        return
      }
      // Reset flow state once creation succeeds so a stayed-on form edited to a new Bot creates anew.
      createFlowRef.current = INITIAL_BOT_CREATE_FLOW_STATE
      if (pendingPack && avatar.kind === 'pack') {
        await applyPackAvatar(
          outcome.bot.id,
          pendingPack.packId,
          pendingPack.avatarId,
          pendingPack.palette,
          { sourceHostId: pendingPack.sourceHostId },
        ).catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      }
      if (groupName) fileNewBot(home, outcome.bot, groupName)
      if (prefill?.templateMeta) {
        void addTemplateRoutines(
          { id: outcome.bot.id, agentId: choice.agentId, timeLimit: limits.timeLimitMinutes },
          home,
          prefill.templateMeta.routines,
        )
      }
      const completion = resolveCreateCompletion({
        mounted: mountedRef.current,
        submitted: submittedDraft,
        current: latestValuesRef.current,
        storedDraft: readFormDraft<NewBotDraft>(draftKey),
      })
      if (completion.navigate) {
        discardDraft()
        openBot(outcome.bot.id, { replace: true })
      } else {
        if (completion.clearStoredDraft) {
          dropFormDraftIfMatching(draftKey, submittedDraft)
        }
        toast(
          t('create.createdToast', { name: outcome.bot.name }),
          {
            label: t('create.openCreated'),
            onClick: () => openBot(outcome.bot.id),
          },
          { tone: 'success' },
        )
      }
      if (outcome.kind === 'avatar_failed' && pendingAvatar) {
        notifyAvatarUploadFailure(outcome.state, pendingAvatar, home, answerProposal, outcome.error)
      }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <div data-kettu-region="bot" className="kbn-page">
      <BotSettingsStyles />
      <TopBar>{null}</TopBar>
      <div className="kbn-scroll">
        <form
          className="ui-as kettu-settings ui-sg ui-ss kbn"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <div className="kbn__eyebrow">
            <span>{t('create.eyebrow')}</span>
            <button
              type="button"
              className="kbn__market-link"
              onClick={() => openMarketplace({ tab: 'templates' })}
            >
              {t('create.browseTemplates')}
            </button>
          </div>
          {prefill?.templateMeta && (
            <div className="kbn-tpl-card">
              <div className="kbn-tpl-card__head">
                <strong>
                  {t('create.fromTemplateTitle', { name: prefill.templateMeta.templateName })}
                </strong>
                {prefill.templateMeta.templateVersion && (
                  <code>v{prefill.templateMeta.templateVersion}</code>
                )}
              </div>
              {prefill.templateMeta.packRef && (
                <p className="kbn-tpl-card__line">
                  {t('create.templatePackHint', { pack: prefill.templateMeta.packRef })}
                </p>
              )}
              {prefill.templateMeta.grants.length > 0 && (
                <p className="kbn-tpl-card__line">
                  {t('create.templateGrantsHint', {
                    items: prefill.templateMeta.grants
                      .map((g) => `${g.label ?? g.kind} (${g.level})`)
                      .join(', '),
                  })}
                </p>
              )}
              {(prefill.templateMeta.skills.length > 0 || prefill.templateMeta.mcp.length > 0) && (
                <p className="kbn-tpl-card__line">
                  {t('create.templateToolsHint', {
                    items: [
                      ...prefill.templateMeta.skills.map((s) => s.ref),
                      ...prefill.templateMeta.mcp.map((m) => m.ref),
                    ].join(', '),
                  })}
                </p>
              )}
              {prefill.templateMeta.routines.length > 0 && (
                <p className="kbn-tpl-card__line">
                  {t('create.templateRoutinesHint', {
                    count: prefill.templateMeta.routines.length,
                  })}
                </p>
              )}
              {prefill.templateMeta.incompleteRoutines.length > 0 && (
                <p className="kbn-tpl-card__line">
                  {t('create.templateRoutinesIncomplete', {
                    names: prefill.templateMeta.incompleteRoutines,
                  })}
                </p>
              )}
            </div>
          )}
          {!prefill && (
            <NewBotKind
              value="own"
              onChange={(kind) => {
                if (kind !== 'external') return
                openBotEditor(null, {
                  replace: true,
                  hostId: home,
                  connect: 'choose',
                  ...(groupName ? { groupName } : {}),
                })
              }}
            />
          )}

          <div className="kbn-ident">
            <span className="ui-as-anchor">
              <button
                type="button"
                className="kbn-ident__avatar"
                aria-label={t('create.changeAvatar')}
                aria-haspopup="dialog"
                aria-expanded={avatarOpen}
                onClick={() => setAvatarOpen((o) => !o)}
              >
                <BotAvatar
                  avatar={avatar}
                  name={displayName}
                  imageDataUrl={upload?.previewUrl ?? pendingPack?.previewUrl ?? null}
                  size={56}
                />
                <span className="kbn-ident__edit" aria-hidden>
                  <Icon icon={Edit02Icon} size={11} />
                </span>
              </button>
              <Popover
                open={avatarOpen}
                onClose={() => setAvatarOpen(false)}
                className="ui-as-menu kbn-avatar-pop"
              >
                <div className="kbn-avatar-pop__body">
                  <AvatarPicker
                    value={avatar}
                    name={name}
                    hostId={home}
                    pendingUpload={upload}
                    onChange={(next) => {
                      if (next.kind !== 'pack') setPendingPack(null)
                      setAvatar(next)
                      setAvatarTouched(true)
                    }}
                    onPackSelect={(sel) => {
                      setPendingPack(sel)
                      setAvatarTouched(true)
                    }}
                    onUploadReady={(next) => {
                      setUpload(next)
                      if (next) {
                        setPendingPack(null)
                        setAvatarTouched(true)
                      }
                    }}
                  />
                </div>
              </Popover>
            </span>
            <div className="kbn-ident__names">
              <input
                className="kbn-ident__name"
                value={name}
                maxLength={BOT_NAME_CHARS}
                spellCheck={false}
                autoComplete="off"
                placeholder={t('create.namePlaceholder')}
                aria-label={t('create.nameLabel')}
                onChange={(e) => {
                  const next = e.target.value
                  setName(next)
                  setNameTouched(next.trim().length > 0)
                  if (!handleTouched) {
                    setHandle(slugifyBotHandle(next))
                    setServerHandleError(null)
                  }
                }}
              />
              <div className="kbn-ident__meta">
                <label
                  className="kbn-ident__handle"
                  data-bad={handleError !== null || undefined}
                  title={t('create.handleHint')}
                >
                  @
                  <input
                    ref={handleInputRef}
                    value={rawHandleInput}
                    maxLength={32}
                    spellCheck={false}
                    autoComplete="off"
                    aria-label={t('create.handleLabel')}
                    aria-invalid={handleError !== null || undefined}
                    aria-describedby={handleHintId}
                    onChange={(e) => {
                      setHandle(sanitizeBotHandleInput(e.target.value))
                      setHandleTouched(true)
                      setServerHandleError(null)
                    }}
                  />
                </label>
                <span className="kbn-ident__dot" aria-hidden>
                  ·
                </span>
                {pairedHosts.length === 0 && home === null ? (
                  <span className="kbs-home">
                    <HostIcon platform={chosenHome.platform} className="size-3.5" />
                    {t('create.livesOn', { host: homeName })}
                  </span>
                ) : (
                  <DropdownMenu open={homeMenuOpen} onOpenChange={setHomeMenuOpen}>
                    <DropdownMenuTrigger
                      render={<button type="button" className="kbn-ident__home" />}
                    >
                      <HostIcon platform={chosenHome.platform} className="size-3.5" />
                      {t('create.livesOn', { host: homeName })}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </DropdownMenuTrigger>
                    <HostMenuContent
                      hostId={home}
                      title={t('create.chooseHome')}
                      side="bottom"
                      align="start"
                      sideOffset={6}
                      onChoose={(next) => {
                        setHomeMenuOpen(false)
                        moveHome(next)
                      }}
                    />
                  </DropdownMenu>
                )}
                <span className="kbn-ident__dot" aria-hidden>
                  ·
                </span>
                <Dropdown
                  className="kbn-sync-menu"
                  items={[
                    {
                      label: t('syncMode.singleHost'),
                      description: t('syncMode.singleHostHint'),
                      checked: syncMode === 'single_host',
                      onSelect: () => setSyncMode('single_host'),
                    },
                    {
                      label: t('syncMode.replica'),
                      description: t('syncMode.replicaHint'),
                      checked: syncMode === 'replica',
                      onSelect: () => setSyncMode('replica'),
                    },
                  ]}
                  title={t('syncMode.title')}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="kbn-ident__home"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      {syncMode === 'replica'
                        ? t('syncMode.replicaShort')
                        : t('syncMode.singleHostShort')}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </button>
                  )}
                />
                {choice && (
                  <>
                    <span className="kbn-ident__dot" aria-hidden>
                      ·
                    </span>
                    <AgentModelPicker
                      hostId={home}
                      owner={name.trim() || t('create.namePlaceholder')}
                      value={choice}
                      onChange={setPicked}
                      side="bottom"
                      align="start"
                      className="kbn-ident__agent"
                    />
                  </>
                )}
              </div>
              <p
                id={handleHintId}
                className="kbn-ident__hint"
                data-bad={handleError !== null || undefined}
                role={handleError ? 'alert' : undefined}
              >
                {handleError ?? t('create.handleHint')}
              </p>
            </div>
          </div>

          <section className="k-group kbn-group">
            <header className="ui-sg-head ui-ss-head">
              <span>
                <h2>
                  {t('create.role')} <span className="kbn-file">ROLE.md</span>
                </h2>
              </span>
              <span className="k-head-actions">
                <Dropdown
                  align="end"
                  items={[
                    ...BOT_EXAMPLES.map((spec) => ({
                      label: t(`examples.${spec.id}.name`),
                      description: t(`examples.${spec.id}.description`),
                      onSelect: () => applyExample(spec.id),
                    })),
                    { label: t('create.blank'), divider: true, onSelect: () => applyExample(null) },
                  ]}
                  footer={<p className="kbn-menu-note">{t('create.exampleNote')}</p>}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="kbn-quiet"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      <Icon icon={MagicWand01Icon} size={14} />
                      {t('create.fromExample')}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </button>
                  )}
                />
              </span>
            </header>
            <RoleEditor
              value={role}
              onChange={setRole}
              foot={[t('create.roleSummary'), t('create.roleEvery')]}
            />
          </section>

          <BotDescriptionField
            value={description}
            note={t('create.descriptionNote')}
            onChange={setOwnDescription}
            onDone={() => {
              if (ownDescription?.trim() === '') setOwnDescription(null)
            }}
          />

          <header className="ui-sg-head kbn-res-head">
            <h2>{t('create.resources')}</h2>
            <p>{t('create.resourcesNote')}</p>
          </header>
          <div className="k-groups">
            <ResourceGroup label={t('create.space')}>
              <div className="k-row">
                <div className="ui-sg-row kbg-row">
                  <span className="kbg-row__lead" aria-hidden>
                    <Icon icon={FolderOpenIcon} size={16} />
                  </span>
                  <span className="ui-sg-label">
                    <b>
                      {name.trim()
                        ? t('create.spaceNamed', { name: name.trim() })
                        : t('create.spaceOwn')}
                    </b>
                    <small>{t('create.spaceAuto', { host: homeName })}</small>
                  </span>
                  <span className="ui-sg-control">
                    <span className="k-fact">{t('create.auto')}</span>
                  </span>
                </div>
              </div>
            </ResourceGroup>
            <ResourceGroup label={t('create.places')} count={places.length}>
              {places.map(grantRow)}
              <AddGrantRow
                home={home}
                grants={grants}
                targets={targets}
                targetsQuery={targetsQuery}
                servers={servers}
                kind="projects"
                level={newLevel}
                label={t('grants.addProjects')}
                onAdd={(added) => setGrants((all) => mergeGrants(all, added, targets))}
              />
            </ResourceGroup>
            <ResourceGroup
              label={t('create.ssh')}
              count={sshGrants.length}
              note={sshGrants.length === 0 ? t('create.sshNote') : undefined}
            >
              {sshGrants.map(grantRow)}
              <AddGrantRow
                home={home}
                grants={grants}
                targets={targets}
                servers={servers}
                kind="ssh"
                label={t('grants.addSsh')}
                onAdd={(added) => setGrants((all) => mergeGrants(all, added, targets))}
              />
            </ResourceGroup>
          </div>

          <footer className="kbn__foot">
            <span
              className="kbn__note"
              data-bad={handleError !== null && problem === handleError ? '' : undefined}
            >
              {problem ?? t('create.footNote')}
            </span>
            <Button type="button" variant="secondary" onClick={leave}>
              {t('create.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={problem !== null}
              loading={saving}
              title={problem ?? undefined}
            >
              {t('create.create')}
            </Button>
          </footer>
        </form>
      </div>
    </div>
  )
}

/** One group of the resources: its head with a count, its card and a note under it. */
function ResourceGroup({
  label,
  count = 0,
  note,
  children,
}: {
  label: string
  count?: number
  note?: string
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="k-group">
      <header className="ui-sg-head">
        <h2>
          {label}
          {count > 0 && <span className="k-num">· {count}</span>}
        </h2>
      </header>
      <GrantsCard>{children}</GrantsCard>
      {note && <GroupNote>{note}</GroupNote>}
    </section>
  )
}

/** A role's text on a card, with what it is for along its foot. */
export function RoleEditor({
  value,
  onChange,
  onBlur,
  foot,
}: {
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  foot: [string, string]
}) {
  const { t } = useTranslation('bots')
  return (
    <div className="ui-sg-card kbn-role">
      <textarea
        className="kbn-role__text"
        value={value}
        rows={6}
        maxLength={BOT_ROLE_CHARS}
        spellCheck={false}
        placeholder={t('create.rolePlaceholder')}
        aria-label={t('create.role')}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
      />
      <div className="kbn-role__foot">
        <span>{foot[0]}</span>
        <span>{foot[1]}</span>
      </div>
    </div>
  )
}
