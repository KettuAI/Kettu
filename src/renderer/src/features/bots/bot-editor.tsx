// Create / Edit Bot page following Kettu's native desktop design language:
// - 52px single-line TopBar with inline editable Bot name, live avatar, @handle badge and sticky actions
// - Two-column layout: structured 0.5px hairline row cards on the left + 316px sticky live preview rail on the right
// - Zero native HTML <select> elements: native DropdownMenu with AgentMark, dynamic model choices,
//   tray segmented controls, radio permission rows, soft square Switch and precision limit steppers

import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  Cancel01Icon,
  ComputerIcon,
  Delete02Icon,
  File01Icon,
  Folder01Icon,
  FolderAddIcon,
  LaptopIcon,
  LockKeyIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BOT_EXAMPLES,
  BOT_FOLDER_ACCESS_LEVELS,
  BOT_HANDLE_RE,
  BOT_MAX_CONCURRENT_MAX,
  BOT_MAX_CONCURRENT_MIN,
  BOT_MAX_DAILY_MAX,
  BOT_MAX_DAILY_MIN,
  BOT_MAX_ROUNDS_MAX,
  BOT_MAX_ROUNDS_MIN,
  BOT_ROLE_CHARS,
  BOT_UNASSIGNED_TARGET_POLICIES,
  DEFAULT_BOT_FOLDER_ACCESS,
  DEFAULT_BOT_LIMITS,
  DEFAULT_BOT_UNASSIGNED_TARGET_POLICY,
  botProjectBasename,
  countAuthorizedExtraFolders,
  defaultBotAuthorizedHosts,
  effectiveAuthorizedHosts,
  normalizeBotProjectPath,
  slugifyBotHandle,
  type BotAuthorizedHost,
  type BotAuthorizedProject,
  type BotAvatar as BotAvatarSpec,
  type BotExampleId,
  type BotFolderAccess,
  type BotHostProjectMode,
  type BotHostTarget,
  type BotUnassignedTargetPolicy,
} from '@shared/bots'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import { TIME_LIMITS, type PermissionScope, type TimeLimitMinutes } from '@shared/routines'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName, useAgentsStore } from '@renderer/stores/agents'
import { countBotHistoricalSessions, useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openBot, openNewSession } from '@renderer/stores/view'
import { AvatarPicker, type PendingAvatarUpload } from './avatar-picker'
import { BotAvatar } from './bot-avatar'
import { buildBotModelChoices, resolveBotModelChoice } from './bot-model-choices'
import './bot-editor.css'

const FORM_ID = 'kettu-bot-editor-form'
const SCOPE_LEVELS: readonly PermissionScope['level'][] = ['read', 'edit', 'commands']

function platformBadgeLabel(platform: Platform): string {
  if (platform === 'darwin') return 'macOS'
  if (platform === 'win32') return 'Windows'
  return 'Linux'
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function LimitStepper({
  value,
  min,
  max,
  step = 1,
  label,
  onChange,
}: {
  value: number
  min: number
  max: number
  step?: number
  label: string
  onChange: (next: number) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <div className="kbe-stepper">
      <button
        type="button"
        className="kbe-stepper__btn"
        aria-label={t('editor.decrease', { label })}
        disabled={value <= min}
        onClick={() => onChange(clamp(value - step, min, max))}
      >
        −
      </button>
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        aria-label={label}
        onChange={(e) => {
          const parsed = Number(e.target.value)
          if (Number.isFinite(parsed)) onChange(clamp(Math.round(parsed), min, max))
        }}
        className="kbe-stepper__input"
      />
      <button
        type="button"
        className="kbe-stepper__btn"
        aria-label={t('editor.increase', { label })}
        disabled={value >= max}
        onClick={() => onChange(clamp(value + step, min, max))}
      >
        +
      </button>
    </div>
  )
}

export default function BotEditorPage({
  botId,
  example,
  hostId: newBotHost = null,
}: {
  botId: string | null
  example?: BotExampleId | null
  /** The host a new Bot is made on, null being this computer. */
  hostId?: string | null
}) {
  const { t } = useTranslation('bots')
  const existing = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  // Everything of a Bot is read from and kept on its home host.
  const home = useBotsStore((s) => (botId ? (s.homes[botId] ?? null) : newBotHost))
  const targets = useBotsStore((s) => s.targets)
  const requestsById = useBotsStore((s) => s.requestsById)
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const checkFolder = useBotsStore((s) => s.checkFolder)
  const createBot = useBotsStore((s) => s.create)
  const updateBot = useBotsStore((s) => s.update)
  const removeBot = useBotsStore((s) => s.remove)
  const uploadAvatar = useBotsStore((s) => s.uploadAvatar)
  const agentsMap = useAgentsStore((s) => s.byId)
  const sessionsById = useSessionsStore((s) => s.byId)
  const scopeRadioName = useId()

  // List every enabled local Harness that supports HTTP MCP (never locked to a single vendor).
  const availableAgents = useMemo(
    () =>
      Object.values(agentsMap).filter(
        (a): a is AgentStatus =>
          a !== undefined && !a.disabled && !a.uninstalled && a.capabilities.mcpHttp !== false,
      ),
    [agentsMap],
  )

  const initialExample = example ? BOT_EXAMPLES.find((e) => e.id === example) : undefined
  const defaultAgentId: AgentId =
    existing?.agentId ?? availableAgents[0]?.id ?? ('claude-code' as AgentId)

  const [activeExample, setActiveExample] = useState<BotExampleId | null>(
    existing ? null : (initialExample?.id ?? null),
  )
  const [name, setName] = useState(
    existing?.name ?? (initialExample ? t(`examples.${initialExample.id}.name`) : ''),
  )
  const [handle, setHandle] = useState(existing?.handle ?? initialExample?.defaultHandle ?? '')
  const [handleEdited, setHandleEdited] = useState(Boolean(existing || initialExample))
  const [description, setDescription] = useState(
    existing?.description ?? (initialExample ? t(`examples.${initialExample.id}.description`) : ''),
  )
  const [avatar, setAvatar] = useState<BotAvatarSpec>(
    existing?.avatar ??
      initialExample?.avatar ?? { kind: 'preset', preset: 'architect', palette: 'fox' },
  )
  const [pendingUpload, setPendingUpload] = useState<PendingAvatarUpload | null>(null)
  const [selectedAgentId, setSelectedAgentId] = useState<AgentId | null>(existing?.agentId ?? null)
  const agentId: AgentId =
    selectedAgentId && (existing || availableAgents.some((a) => a.id === selectedAgentId))
      ? selectedAgentId
      : defaultAgentId
  const [model, setModel] = useState(existing?.model ?? '')
  const [customModelMode, setCustomModelMode] = useState(false)
  const [authorizedHosts, setAuthorizedHosts] = useState<BotAuthorizedHost[]>(() =>
    existing ? effectiveAuthorizedHosts(existing) : defaultBotAuthorizedHosts(),
  )
  const [unassignedTargetPolicy, setUnassignedTargetPolicy] = useState<BotUnassignedTargetPolicy>(
    existing?.unassignedTargetPolicy ?? DEFAULT_BOT_UNASSIGNED_TARGET_POLICY,
  )
  const [scope, setScope] = useState<PermissionScope>(
    existing?.scope ?? initialExample?.scope ?? { level: 'edit', web: true },
  )
  const [ownerPermissionMode, setOwnerPermissionMode] = useState<WorkflowPermissionMode | null>(
    existing?.ownerPermissionMode ?? null,
  )
  const [maxConcurrent, setMaxConcurrent] = useState(
    existing?.limits.maxConcurrent ??
      initialExample?.limits.maxConcurrent ??
      DEFAULT_BOT_LIMITS.maxConcurrent,
  )
  const [maxDaily, setMaxDaily] = useState(
    existing?.limits.maxDaily ?? initialExample?.limits.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily,
  )
  const [timeLimitMinutes, setTimeLimitMinutes] = useState<TimeLimitMinutes>(
    existing?.limits.timeLimitMinutes ??
      initialExample?.limits.timeLimitMinutes ??
      DEFAULT_BOT_LIMITS.timeLimitMinutes,
  )
  const [maxUnattendedRounds, setMaxUnattendedRounds] = useState(
    existing?.limits.maxUnattendedRounds ??
      initialExample?.limits.maxUnattendedRounds ??
      DEFAULT_BOT_LIMITS.maxUnattendedRounds,
  )
  const [roleMarkdown, setRoleMarkdown] = useState(
    existing?.roleMarkdown ?? (initialExample ? t(`examples.${initialExample.id}.role`) : ''),
  )
  const [roleWide, setRoleWide] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [keepSessions, setKeepSessions] = useState(true)
  const [deleting, setDeleting] = useState(false)
  const [folderInputs, setFolderInputs] = useState<Record<string, string>>({})
  const [folderChecking, setFolderChecking] = useState<Record<string, boolean>>({})
  const [folderErrors, setFolderErrors] = useState<Record<string, string>>({})

  const agentOptions = useAgentOptionsStore((s) => s.byId[agentId])
  const modelChoices = useMemo(() => buildBotModelChoices(agentOptions), [agentOptions])

  const selectedModelChoice = useMemo(
    () => resolveBotModelChoice(agentOptions, modelChoices, model),
    [agentOptions, modelChoices, model],
  )
  const showCustomModelInput = customModelMode || (Boolean(model) && !selectedModelChoice)

  useEffect(() => {
    void refreshTargets(home)
  }, [refreshTargets, home])

  const leaveEditor = () => {
    if (existing) openBot(existing.id)
    else openNewSession(null, null)
  }

  const applyExample = (exId: BotExampleId) => {
    const spec = BOT_EXAMPLES.find((e) => e.id === exId)
    if (!spec) return
    setActiveExample(exId)
    setName(t(`examples.${exId}.name`))
    setHandle(spec.defaultHandle)
    setHandleEdited(true)
    setDescription(t(`examples.${exId}.description`))
    setAvatar(spec.avatar)
    setPendingUpload(null)
    setScope(spec.scope)
    setOwnerPermissionMode(null)
    setMaxConcurrent(spec.limits.maxConcurrent)
    setMaxDaily(spec.limits.maxDaily)
    setTimeLimitMinutes(spec.limits.timeLimitMinutes)
    setMaxUnattendedRounds(spec.limits.maxUnattendedRounds)
    setRoleMarkdown(t(`examples.${exId}.role`))
  }

  const resetBlank = () => {
    setActiveExample(null)
    setName('')
    setHandle('')
    setHandleEdited(false)
    setDescription('')
    setAvatar({ kind: 'preset', preset: 'architect', palette: 'fox' })
    setPendingUpload(null)
    setScope({ level: 'edit', web: true })
    setOwnerPermissionMode(null)
    setMaxConcurrent(DEFAULT_BOT_LIMITS.maxConcurrent)
    setMaxDaily(DEFAULT_BOT_LIMITS.maxDaily)
    setTimeLimitMinutes(DEFAULT_BOT_LIMITS.timeLimitMinutes)
    setMaxUnattendedRounds(DEFAULT_BOT_LIMITS.maxUnattendedRounds)
    setRoleMarkdown('')
  }

  const targetsByHostId = useMemo(() => {
    const map = new Map<string | null, BotHostTarget>()
    for (const host of targets) map.set(host.hostId, host)
    return map
  }, [targets])

  const remainingTargets = useMemo(() => {
    const chosen = new Set(authorizedHosts.map((h) => h.hostId))
    return targets.filter((t) => !chosen.has(t.hostId))
  }, [authorizedHosts, targets])

  const addAuthorizedHost = (target: BotHostTarget) => {
    setAuthorizedHosts((prev) => {
      if (prev.some((h) => h.hostId === target.hostId)) return prev
      return [
        ...prev,
        {
          hostId: target.hostId,
          hostName: target.name,
          projectMode: 'selected_projects',
          projects: [],
        },
      ]
    })
  }

  const removeAuthorizedHost = (hostId: string | null) => {
    setAuthorizedHosts((prev) => prev.filter((h) => h.hostId !== hostId))
  }

  const setHostProjectMode = (hostId: string | null, nextMode: BotHostProjectMode) => {
    const live = targetsByHostId.get(hostId)
    setAuthorizedHosts((prev) =>
      prev.map((entry) => {
        if (entry.hostId !== hostId) return entry
        if (entry.projectMode === nextMode) return entry
        if (nextMode === 'all_projects') {
          return { ...entry, projectMode: 'all_projects', projects: [] }
        }
        const initialProjects: BotAuthorizedProject[] =
          entry.projects.length > 0
            ? entry.projects
            : (live?.projects ?? []).map((p) => ({ path: p.path, name: p.name }))
        return { ...entry, projectMode: 'selected_projects', projects: initialProjects }
      }),
    )
  }

  const toggleHostProject = (
    hostId: string | null,
    proj: { path: string; name: string },
    platform: Platform,
  ) => {
    const wantKey = normalizeBotProjectPath(proj.path, platform)
    setAuthorizedHosts((prev) =>
      prev.map((entry) => {
        if (entry.hostId !== hostId) return entry
        const exists = entry.projects.some(
          (p) => normalizeBotProjectPath(p.path, platform) === wantKey,
        )
        const nextProjects = exists
          ? entry.projects.filter((p) => normalizeBotProjectPath(p.path, platform) !== wantKey)
          : [...entry.projects, { path: proj.path, name: proj.name }]
        return { ...entry, projectMode: 'selected_projects', projects: nextProjects }
      }),
    )
  }

  const toggleAllForHost = (hostTarget: BotHostTarget) => {
    if (hostTarget.projects.length === 0) return
    setAuthorizedHosts((prev) =>
      prev.map((entry) => {
        if (entry.hostId !== hostTarget.hostId) return entry
        const selectedKeys = new Set(
          entry.projects.map((p) => normalizeBotProjectPath(p.path, hostTarget.platform)),
        )
        const allSelected = hostTarget.projects.every((p) =>
          selectedKeys.has(normalizeBotProjectPath(p.path, hostTarget.platform)),
        )
        return {
          ...entry,
          projectMode: 'selected_projects',
          projects: allSelected
            ? []
            : hostTarget.projects.map((p) => ({ path: p.path, name: p.name })),
        }
      }),
    )
  }

  const hostStateKey = (hostId: string | null): string => hostId ?? '__local__'

  const verifyAndAddExtraFolder = async (
    hostId: string | null,
    rawPath: string,
    platform: Platform,
  ) => {
    const trimmed = rawPath.trim()
    const key = hostStateKey(hostId)
    if (!trimmed || folderChecking[key]) return
    setFolderChecking((prev) => ({ ...prev, [key]: true }))
    setFolderErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    try {
      const checked = await checkFolder(hostId, trimmed, home)
      if (!checked.ok) {
        setFolderErrors((prev) => ({
          ...prev,
          [key]: t(`editor.extraFoldersErrors.${checked.code}`, { reason: checked.reason }),
        }))
        return
      }
      const normAdded = normalizeBotProjectPath(checked.path, platform)
      const currentEntry = authorizedHosts.find((h) => h.hostId === hostId)
      const duplicate = (currentEntry?.extraFolders ?? []).some(
        (folder) => normalizeBotProjectPath(folder.path, platform) === normAdded,
      )
      if (duplicate) {
        setFolderErrors((prev) => ({ ...prev, [key]: t('editor.extraFoldersDuplicate') }))
        return
      }
      setAuthorizedHosts((prev) =>
        prev.map((entry) => {
          if (entry.hostId !== hostId) return entry
          const existingFolders = entry.extraFolders ?? []
          if (
            existingFolders.some(
              (folder) => normalizeBotProjectPath(folder.path, platform) === normAdded,
            )
          ) {
            return entry
          }
          return {
            ...entry,
            extraFolders: [
              ...existingFolders,
              {
                path: checked.path,
                name: checked.name || botProjectBasename(checked.path, platform),
                access: DEFAULT_BOT_FOLDER_ACCESS,
              },
            ],
          }
        }),
      )
      setFolderInputs((prev) => ({ ...prev, [key]: '' }))
    } catch (error) {
      setFolderErrors((prev) => ({
        ...prev,
        [key]: t('editor.extraFoldersErrors.check_failed', { reason: errorMessage(error) }),
      }))
    } finally {
      setFolderChecking((prev) => ({ ...prev, [key]: false }))
    }
  }

  const pickLocalExtraFolder = async (platform: Platform) => {
    const key = hostStateKey(null)
    if (folderChecking[key]) return
    try {
      const picked = await window.kettu.dialogs.openProject()
      if (!picked) return
      await verifyAndAddExtraFolder(null, picked, platform)
    } catch (error) {
      setFolderErrors((prev) => ({
        ...prev,
        [key]: t('editor.extraFoldersErrors.check_failed', { reason: errorMessage(error) }),
      }))
    }
  }

  const setExtraFolderAccess = (
    hostId: string | null,
    folderPath: string,
    access: BotFolderAccess,
    platform: Platform,
  ) => {
    const wantKey = normalizeBotProjectPath(folderPath, platform)
    setAuthorizedHosts((prev) =>
      prev.map((entry) => {
        if (entry.hostId !== hostId || !entry.extraFolders) return entry
        return {
          ...entry,
          extraFolders: entry.extraFolders.map((folder) =>
            normalizeBotProjectPath(folder.path, platform) === wantKey
              ? { ...folder, access }
              : folder,
          ),
        }
      }),
    )
  }

  const revokeExtraFolder = (hostId: string | null, folderPath: string, platform: Platform) => {
    const wantKey = normalizeBotProjectPath(folderPath, platform)
    setAuthorizedHosts((prev) =>
      prev.map((entry) => {
        if (entry.hostId !== hostId || !entry.extraFolders) return entry
        const nextFolders = entry.extraFolders.filter(
          (folder) => normalizeBotProjectPath(folder.path, platform) !== wantKey,
        )
        if (nextFolders.length === 0) {
          const copy = { ...entry }
          delete copy.extraFolders
          return copy
        }
        return { ...entry, extraFolders: nextFolders }
      }),
    )
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim() || saving) return
    const finalHandle = (handle.trim() || slugifyBotHandle(name)).toLowerCase()
    const payloadAvatar =
      avatar.kind === 'image' && pendingUpload
        ? { kind: 'preset' as const, preset: 'architect' as const, palette: 'fox' as const }
        : avatar
    const submittedModel =
      !customModelMode && selectedModelChoice ? selectedModelChoice.value : model.trim()
    setSaving(true)
    try {
      let savedBot = existing
        ? await updateBot(existing.id, {
            name: name.trim(),
            handle: finalHandle,
            description: description.trim(),
            avatar: payloadAvatar,
            agentId,
            model: submittedModel || null,
            authorizedHosts,
            unassignedTargetPolicy,
            scope,
            ownerPermissionMode,
            limits: { maxConcurrent, maxDaily, timeLimitMinutes, maxUnattendedRounds },
            roleMarkdown,
          })
        : await createBot(
            {
              name: name.trim(),
              handle: finalHandle,
              description: description.trim(),
              avatar: payloadAvatar,
              agentId,
              model: submittedModel || null,
              authorizedHosts,
              unassignedTargetPolicy,
              scope,
              ...(ownerPermissionMode !== null ? { ownerPermissionMode } : {}),
              limits: { maxConcurrent, maxDaily, timeLimitMinutes, maxUnattendedRounds },
              roleMarkdown,
            },
            home,
          )
      if (pendingUpload) {
        savedBot = await uploadAvatar(savedBot.id, pendingUpload.mimeType, pendingUpload.dataBase64)
      }
      openBot(savedBot.id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!existing || deleting) return
    setDeleting(true)
    try {
      await removeBot(existing.id, keepSessions)
      setDeleteOpen(false)
      openNewSession(null, null)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDeleting(false)
    }
  }

  const localHost = useMemo(() => targets.find((item) => item.self), [targets])
  const hasRemoteHosts = targets.some((item) => !item.self)
  const authorizedProjectCount = useMemo(() => {
    let total = 0
    for (const entry of authorizedHosts) {
      if (entry.projectMode === 'all_projects') {
        total += targetsByHostId.get(entry.hostId)?.projects.length ?? 0
      } else {
        total += entry.projects.length
      }
    }
    return total
  }, [authorizedHosts, targetsByHostId])
  const authorizedExtraFolderCount = useMemo(
    () => countAuthorizedExtraFolders(authorizedHosts),
    [authorizedHosts],
  )
  const sessionCount = useMemo(
    () => (existing ? countBotHistoricalSessions(existing.id, sessionsById, requestsById) : 0),
    [existing, sessionsById, requestsById],
  )

  const displayName = name.trim() || t('editor.untitled')
  const displayHandle = (handle.trim() || slugifyBotHandle(name) || 'bot').toLowerCase()
  const handleValid = BOT_HANDLE_RE.test(displayHandle)
  const currentAgentLabel =
    availableAgents.find((a) => a.id === agentId)?.name ?? agentName(agentId, null)
  const currentModelLabel = model.trim()
    ? (selectedModelChoice?.name ?? model.trim())
    : t('editor.modelDefault')

  const missingName = !name.trim() ? t('editor.missingName') : null
  const validationProblem = missingName

  const tokenApprox = roleMarkdown.trim() ? Math.ceil(roleMarkdown.trim().length / 3.5) : 0
  const homeHostLabel = localHost?.name ?? t('thisComputer')

  const topStateText = existing
    ? t('editor.editingSynced', { host: homeHostLabel })
    : activeExample
      ? t('editor.templateApplied', { name: t(`examples.${activeExample}.name`) })
      : t('editor.draftState')

  const targetsSummaryText =
    authorizedHosts.length === 0
      ? t('editor.previewTargetsNone')
      : authorizedExtraFolderCount > 0
        ? t('editor.previewTargetsHostsWithFolders', {
            hosts: authorizedHosts.length,
            projects: authorizedProjectCount,
            folders: authorizedExtraFolderCount,
          })
        : t('editor.previewTargetsHosts', {
            hosts: authorizedHosts.length,
            projects: authorizedProjectCount,
          })

  const copyMention = () => {
    const text = `@${displayHandle}`
    void navigator.clipboard?.writeText(text).then(
      () => toast(t('channels.copied', { label: text })),
      () => toast(t('channels.copied', { label: text })),
    )
  }

  return (
    <div className="kbe-root">
      <TopBar className="kbe-bar">
        <NoDrag>
          <button type="button" className="kbe-back" onClick={leaveEditor}>
            <Glyph icon={ArrowLeft01Icon} size={15} />
            <span>{t('editor.back')}</span>
          </button>
        </NoDrag>

        <NoDrag className="kbe-bar__identity">
          <BotAvatar
            avatar={avatar}
            name={displayName}
            botId={existing?.id}
            imageDataUrl={pendingUpload?.previewUrl ?? null}
            size={28}
          />
          <input
            type="text"
            className="kbe-bar__name"
            value={name}
            maxLength={60}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('editor.name')}
            placeholder={existing ? t('editBot') : t('newBot')}
            onChange={(e) => {
              setName(e.target.value)
              if (!handleEdited) setHandle(slugifyBotHandle(e.target.value))
            }}
          />
          <span className="kbe-bar__handle">@{displayHandle}</span>
        </NoDrag>

        <span className="kbe-bar__state">
          <span
            aria-hidden
            className="kbe-bar__dot"
            data-tone={validationProblem ? 'amber' : undefined}
          />
          <span className="kbe-bar__state-text">{topStateText}</span>
        </span>

        <NoDrag className="kbe-bar__acts">
          <Button type="button" variant="outline" size="sm" onClick={leaveEditor}>
            {t('work.cancel')}
          </Button>
          <Tooltip disabled={!missingName}>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button
                type="submit"
                form={FORM_ID}
                variant="default"
                size="sm"
                disabled={!name.trim() || saving}
              >
                {existing ? t('saveChanges') : t('createBot')}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="end">
              {missingName}
            </TooltipContent>
          </Tooltip>
        </NoDrag>
      </TopBar>

      <div className="kbe-scroll">
        <form id={FORM_ID} onSubmit={(e) => void handleSubmit(e)} className="kbe-body">
          <div className="kbe-grid">
            {/* Left column: structured 0.5px hairline row cards */}
            <div className="min-w-0">
              {/* Starter examples in creation mode */}
              {!existing && (
                <section aria-label={t('editor.examplesTitle')}>
                  <header className="kbe-sec-head kbe-sec-head--first">
                    <div className="kbe-sec-head__text">
                      <h2>{t('editor.examplesTitle')}</h2>
                    </div>
                    {activeExample && (
                      <button type="button" className="kbe-link-btn" onClick={resetBlank}>
                        {t('editor.resetBlank')}
                      </button>
                    )}
                  </header>
                  <div className="kbe-ex-grid">
                    {BOT_EXAMPLES.map((spec) => {
                      const active = activeExample === spec.id
                      return (
                        <button
                          key={spec.id}
                          type="button"
                          data-active={active ? 'true' : undefined}
                          onClick={() => applyExample(spec.id)}
                          className="kbe-ex-card"
                        >
                          <span className="kbe-ex-card__use">
                            {active ? (
                              <>
                                <Glyph icon={Tick02Icon} size={12} />
                                {t('editor.usingExample')}
                              </>
                            ) : (
                              `${t('editor.useExample')} ↗`
                            )}
                          </span>
                          <div className="kbe-ex-card__top">
                            <BotAvatar
                              avatar={spec.avatar}
                              name={t(`examples.${spec.id}.name`)}
                              size={32}
                            />
                            <div className="kbe-ex-card__title">
                              <b>{t(`examples.${spec.id}.name`)}</b>
                              <span>@{spec.defaultHandle}</span>
                            </div>
                          </div>
                          <p>{t(`examples.${spec.id}.description`)}</p>
                          <div className="kbe-ex-card__meta">
                            <span className="kbe-chip">{t(`examples.${spec.id}.badge1`)}</span>
                            <span className="kbe-chip">{t(`examples.${spec.id}.badge2`)}</span>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </section>
              )}

              {/* 1. Identity */}
              <header className={existing ? 'kbe-sec-head kbe-sec-head--first' : 'kbe-sec-head'}>
                <div className="kbe-sec-head__text">
                  <h2>{t('editor.sectionIdentity')}</h2>
                  <p>{t('editor.sectionIdentitySub')}</p>
                </div>
              </header>
              <section className="kbe-card" aria-label={t('editor.sectionIdentity')}>
                <AvatarPicker
                  value={avatar}
                  name={name}
                  botId={existing?.id}
                  pendingUpload={pendingUpload}
                  onChange={setAvatar}
                  onUploadReady={setPendingUpload}
                />

                <label className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.name')}</b>
                    <small>{t('editor.nameNote')}</small>
                  </span>
                  <input
                    type="text"
                    required
                    maxLength={60}
                    value={name}
                    placeholder={t('editor.namePlaceholder')}
                    onChange={(e) => {
                      setName(e.target.value)
                      if (!handleEdited) setHandle(slugifyBotHandle(e.target.value))
                    }}
                    className="kbe-input"
                  />
                </label>

                <label className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.handle')}</b>
                    <small>{t('editor.handleHint', { handle: displayHandle })}</small>
                  </span>
                  <span className="kbe-prefix-input">
                    <span className="kbe-prefix-input__pre" aria-hidden>
                      @
                    </span>
                    <input
                      type="text"
                      required
                      maxLength={32}
                      spellCheck={false}
                      value={handle}
                      placeholder={displayHandle}
                      onChange={(e) => {
                        setHandleEdited(true)
                        setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))
                      }}
                    />
                    {handleValid && (
                      <span className="kbe-prefix-input__ok" aria-hidden>
                        <Glyph icon={Tick02Icon} size={13} />
                      </span>
                    )}
                  </span>
                </label>

                <label className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.description')}</b>
                    <small>{t('editor.descriptionNote')}</small>
                  </span>
                  <input
                    type="text"
                    maxLength={240}
                    value={description}
                    placeholder={t('editor.descriptionPlaceholder')}
                    onChange={(e) => setDescription(e.target.value)}
                    className="kbe-input kbe-input--wide"
                  />
                </label>
              </section>

              {/* 2. Main conversation Harness & Model */}
              <header className="kbe-sec-head">
                <div className="kbe-sec-head__text">
                  <h2>{t('editor.sectionHarness')}</h2>
                  <p>{t('editor.sectionHarnessSub')}</p>
                </div>
              </header>
              <section className="kbe-card" aria-label={t('editor.sectionHarness')}>
                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.harness')}</b>
                    <small>{t('editor.harnessHint')}</small>
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          type="button"
                          className="kbe-select-btn"
                          aria-label={t('editor.harness')}
                        />
                      }
                    >
                      <span className="kbe-select-btn__lead">
                        <AgentMark agent={agentId} size={15} />
                        <span className="truncate">{currentAgentLabel}</span>
                      </span>
                      <Glyph icon={ArrowDown01Icon} size={14} className="kbe-select-btn__chev" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-60">
                      {availableAgents.map((agent) => {
                        const selected = agent.id === agentId
                        return (
                          <DropdownMenuItem
                            key={agent.id}
                            onClick={() => {
                              setSelectedAgentId(agent.id)
                              if (agent.id !== agentId) {
                                setModel('')
                                setCustomModelMode(false)
                              }
                            }}
                            className="flex items-center gap-2.5 py-2"
                          >
                            <AgentMark agent={agent.id} size={16} />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-[12.5px] font-medium text-primary">
                                {agent.name}
                              </span>
                              <span className="text-[11px] text-tertiary">
                                {t('editor.harnessReady')}
                              </span>
                            </span>
                            {selected && (
                              <Glyph
                                icon={Tick02Icon}
                                size={14}
                                className="shrink-0 text-(--control-on)"
                              />
                            )}
                          </DropdownMenuItem>
                        )
                      })}
                      {availableAgents.length === 0 && (
                        <DropdownMenuItem
                          onClick={() => setSelectedAgentId(agentId)}
                          className="flex items-center gap-2.5 py-2"
                        >
                          <AgentMark agent={agentId} size={16} />
                          <span className="truncate text-[12.5px] font-medium text-primary">
                            {currentAgentLabel}
                          </span>
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>

                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.model')}</b>
                    <small>{t('editor.modelNote')}</small>
                  </span>
                  <div className="kbe-model-controls">
                    {showCustomModelInput ? (
                      <>
                        <input
                          type="text"
                          value={model}
                          placeholder={t('editor.modelCustomPlaceholder')}
                          aria-label={t('editor.model')}
                          onChange={(e) => setModel(e.target.value)}
                          className="kbe-input kbe-model-custom"
                        />
                        <button
                          type="button"
                          className="kbe-link-btn"
                          onClick={() => {
                            setModel('')
                            setCustomModelMode(false)
                          }}
                        >
                          {t('editor.resetBlank')}
                        </button>
                      </>
                    ) : (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <button
                              type="button"
                              className="kbe-select-btn"
                              aria-label={t('editor.model')}
                            />
                          }
                        >
                          <span className="kbe-select-btn__lead">
                            <span className="truncate">{currentModelLabel}</span>
                          </span>
                          <Glyph
                            icon={ArrowDown01Icon}
                            size={14}
                            className="kbe-select-btn__chev"
                          />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-60">
                          <DropdownMenuItem
                            onClick={() => {
                              setModel('')
                              setCustomModelMode(false)
                            }}
                            className="flex items-center gap-2 py-2"
                          >
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-[12.5px] font-medium text-primary">
                                {t('editor.modelDefault')}
                              </span>
                              <span className="text-[11px] text-tertiary">
                                {t('editor.modelDefaultDesc')}
                              </span>
                            </span>
                            {!model && (
                              <Glyph
                                icon={Tick02Icon}
                                size={14}
                                className="shrink-0 text-(--control-on)"
                              />
                            )}
                          </DropdownMenuItem>
                          {modelChoices.length > 0 && <DropdownMenuSeparator />}
                          {modelChoices.map((choice) => {
                            const selected = selectedModelChoice?.value === choice.value
                            return (
                              <DropdownMenuItem
                                key={choice.value}
                                onClick={() => {
                                  setModel(choice.value)
                                  setCustomModelMode(false)
                                }}
                                className="flex items-center gap-2 py-1.5"
                              >
                                <span className="flex min-w-0 flex-1 flex-col">
                                  <span className="truncate text-[12.5px] font-medium text-primary">
                                    {choice.name}
                                  </span>
                                  {choice.name !== choice.value && (
                                    <span className="truncate font-mono text-[11px] text-tertiary">
                                      {choice.value}
                                    </span>
                                  )}
                                </span>
                                {selected && (
                                  <Glyph
                                    icon={Tick02Icon}
                                    size={14}
                                    className="shrink-0 text-(--control-on)"
                                  />
                                )}
                              </DropdownMenuItem>
                            )
                          })}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            onClick={() => setCustomModelMode(true)}
                            className="text-[12.5px] text-secondary"
                          >
                            {t('editor.modelCustom')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                </div>
              </section>

              {/* 3. Computers & Projects */}
              <header className="kbe-sec-head">
                <div className="kbe-sec-head__text">
                  <h2>{t('editor.sectionTargets')}</h2>
                  <p>{t('editor.targetsHint')}</p>
                </div>
              </header>
              <section className="kbe-card" aria-label={t('editor.sectionTargets')}>
                {authorizedHosts.length === 0 ? (
                  <div className="kbe-subblock">
                    <div role="alert" className="kbe-alert kbe-alert--inline">
                      <Glyph icon={Alert02Icon} size={15} className="kbe-alert__icon" />
                      <span>{t('editor.authorizedHostsEmpty')}</span>
                    </div>
                  </div>
                ) : (
                  <div className="kbe-host-list kbe-host-list--flush">
                    {authorizedHosts.map((entry) => {
                      const live = targetsByHostId.get(entry.hostId)
                      const platform: Platform = live?.platform ?? 'darwin'
                      const hostName =
                        live?.name ??
                        entry.hostName ??
                        (entry.hostId === null ? homeHostLabel : entry.hostId)
                      const isSelf = entry.hostId === null
                      const isOnline = live ? live.online : isSelf
                      const liveProjects = live?.projects ?? []
                      const selectedKeys = new Set(
                        entry.projects.map((p) => normalizeBotProjectPath(p.path, platform)),
                      )
                      const allSelected =
                        liveProjects.length > 0 &&
                        liveProjects.every((p) =>
                          selectedKeys.has(normalizeBotProjectPath(p.path, platform)),
                        )
                      return (
                        <div key={entry.hostId ?? 'local'} className="kbe-host-group">
                          <div className="kbe-host-head">
                            <span className="kbe-host-id">
                              {isSelf ? (
                                <Glyph
                                  icon={platform === 'darwin' ? LaptopIcon : ComputerIcon}
                                  size={14}
                                />
                              ) : (
                                <HostIcon platform={platform} className="size-3.5" />
                              )}
                              <b>{hostName}</b>
                              {isSelf && <span className="kbe-chip">{t('thisComputer')}</span>}
                              <span className="kbe-chip">{platformBadgeLabel(platform)}</span>
                              <span className={isOnline ? 'kbe-chip kbe-chip--ok' : 'kbe-chip'}>
                                <span
                                  className="kbe-online-dot"
                                  data-online={isOnline ? 'true' : 'false'}
                                />
                                {isOnline ? t('work.online') : t('work.offline')}
                              </span>
                            </span>
                            <div className="kbe-host-actions">
                              <div
                                className="kbe-seg kbe-seg--xs"
                                role="radiogroup"
                                aria-label={hostName}
                              >
                                {(
                                  [
                                    ['selected_projects', t('editor.hostModeSelected')],
                                    ['all_projects', t('editor.hostModeAll')],
                                  ] as const
                                ).map(([mode, label]) => {
                                  const active = entry.projectMode === mode
                                  return (
                                    <button
                                      key={mode}
                                      type="button"
                                      role="radio"
                                      aria-checked={active}
                                      data-active={active ? 'true' : undefined}
                                      onClick={() => setHostProjectMode(entry.hostId, mode)}
                                      className="kbe-seg__opt"
                                    >
                                      {label}
                                    </button>
                                  )
                                })}
                              </div>
                              <button
                                type="button"
                                onClick={() => removeAuthorizedHost(entry.hostId)}
                                className="kbe-remove-btn"
                                aria-label={`${t('editor.removeHost')} ${hostName}`}
                              >
                                <Glyph icon={Delete02Icon} size={13} />
                                <span>{t('editor.removeHost')}</span>
                              </button>
                            </div>
                          </div>

                          {entry.projectMode === 'all_projects' ? (
                            <div className="kbe-host-all">
                              <p className="kbe-host-all__desc">
                                {t('editor.hostModeAllSummary', { count: liveProjects.length })}
                              </p>
                              {liveProjects.length > 0 && (
                                <div className="kbe-proj-chips">
                                  {liveProjects.map((proj) => (
                                    <span key={proj.path} className="kbe-chip kbe-chip--md">
                                      {proj.name}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="kbe-host-selected">
                              {liveProjects.length > 0 && (
                                <div className="kbe-host-subbar">
                                  <span className="text-[11.5px] text-tertiary tabular-nums">
                                    {t('work.scopeSelectedProjects', {
                                      count: entry.projects.length,
                                    })}
                                  </span>
                                  {live && (
                                    <button
                                      type="button"
                                      onClick={() => toggleAllForHost(live)}
                                      className="kbe-link-btn"
                                    >
                                      {allSelected ? t('editor.clearAll') : t('editor.selectAll')}
                                    </button>
                                  )}
                                </div>
                              )}
                              {liveProjects.length === 0 ? (
                                entry.projects.length > 0 ? (
                                  <div className="kbe-proj-chips">
                                    {entry.projects.map((proj) => (
                                      <button
                                        key={proj.path}
                                        type="button"
                                        aria-pressed={true}
                                        data-checked="true"
                                        onClick={() =>
                                          toggleHostProject(
                                            entry.hostId,
                                            { path: proj.path, name: proj.name ?? proj.path },
                                            platform,
                                          )
                                        }
                                        className="kbe-proj-btn"
                                      >
                                        <span className="kbe-chk" aria-hidden>
                                          <Glyph icon={Tick02Icon} size={10} />
                                        </span>
                                        <span>{proj.name ?? proj.path}</span>
                                      </button>
                                    ))}
                                  </div>
                                ) : (
                                  <p className="text-caption text-tertiary">—</p>
                                )
                              ) : (
                                <div className="kbe-proj-chips">
                                  {liveProjects.map((proj) => {
                                    const checked = selectedKeys.has(
                                      normalizeBotProjectPath(proj.path, platform),
                                    )
                                    return (
                                      <button
                                        key={proj.path}
                                        type="button"
                                        aria-pressed={checked}
                                        data-checked={checked ? 'true' : undefined}
                                        onClick={() =>
                                          toggleHostProject(entry.hostId, proj, platform)
                                        }
                                        className="kbe-proj-btn"
                                      >
                                        <span className="kbe-chk" aria-hidden>
                                          {checked && <Glyph icon={Tick02Icon} size={10} />}
                                        </span>
                                        <span>{proj.name}</span>
                                      </button>
                                    )
                                  })}
                                </div>
                              )}
                              {entry.projects.length === 0 &&
                                (entry.extraFolders?.length ?? 0) === 0 && (
                                  <p className="kbe-host-empty-note">
                                    {t('editor.hostModeSelectedEmpty')}
                                  </p>
                                )}
                            </div>
                          )}

                          {/* Extra authorized folders sub-section for this computer */}
                          {(() => {
                            const key = hostStateKey(entry.hostId)
                            const extraFolders = entry.extraFolders ?? []
                            const checking = Boolean(folderChecking[key])
                            const folderError = folderErrors[key]
                            const inputValue = folderInputs[key] ?? ''
                            const useNativePicker = isSelf && !isWeb
                            return (
                              <div className="kbe-extra-folders">
                                <div className="kbe-extra-head">
                                  <span className="kbe-extra-head__title">
                                    <Glyph icon={Folder01Icon} size={13} />
                                    <span>{t('editor.extraFoldersTitle')}</span>
                                    {extraFolders.length > 0 && (
                                      <span className="kbe-chip tabular-nums">
                                        {extraFolders.length}
                                      </span>
                                    )}
                                  </span>
                                  {useNativePicker && (
                                    <button
                                      type="button"
                                      disabled={checking}
                                      onClick={() => void pickLocalExtraFolder(platform)}
                                      className="kbe-extra-pick-btn"
                                    >
                                      {checking ? (
                                        <>
                                          <TurnDots phase="working" className="size-2.5" />
                                          <span>{t('editor.extraFoldersVerifying')}</span>
                                        </>
                                      ) : (
                                        <>
                                          <Glyph icon={FolderAddIcon} size={13} />
                                          <span>{t('editor.extraFoldersChooseLocal')}</span>
                                        </>
                                      )}
                                    </button>
                                  )}
                                </div>

                                <p className="kbe-extra-hint">{t('editor.extraFoldersHint')}</p>

                                {extraFolders.length > 0 && (
                                  <div className="kbe-extra-list">
                                    {extraFolders.map((folder) => {
                                      const folderLabel =
                                        folder.name || botProjectBasename(folder.path, platform)
                                      return (
                                        <div key={folder.path} className="kbe-extra-row">
                                          <div className="kbe-extra-row__info">
                                            <Glyph
                                              icon={Folder01Icon}
                                              size={13.5}
                                              className="kbe-extra-row__icon"
                                            />
                                            <div className="kbe-extra-row__text">
                                              <b>{folderLabel}</b>
                                              <span title={folder.path}>{folder.path}</span>
                                            </div>
                                          </div>
                                          <div className="kbe-extra-row__acts">
                                            <div
                                              className="kbe-seg kbe-seg--xs"
                                              role="radiogroup"
                                              aria-label={folderLabel}
                                            >
                                              {BOT_FOLDER_ACCESS_LEVELS.map((level) => {
                                                const active = folder.access === level
                                                return (
                                                  <button
                                                    key={level}
                                                    type="button"
                                                    role="radio"
                                                    aria-checked={active}
                                                    data-active={active ? 'true' : undefined}
                                                    onClick={() =>
                                                      setExtraFolderAccess(
                                                        entry.hostId,
                                                        folder.path,
                                                        level,
                                                        platform,
                                                      )
                                                    }
                                                    className="kbe-seg__opt"
                                                  >
                                                    {level === 'read'
                                                      ? t('editor.extraFoldersAccessRead')
                                                      : t('editor.extraFoldersAccessWrite')}
                                                  </button>
                                                )
                                              })}
                                            </div>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                revokeExtraFolder(
                                                  entry.hostId,
                                                  folder.path,
                                                  platform,
                                                )
                                              }
                                              className="kbe-extra-revoke"
                                              aria-label={`${t('editor.extraFoldersRevoke')} ${folderLabel}`}
                                              title={t('editor.extraFoldersRevoke')}
                                            >
                                              <Glyph icon={Cancel01Icon} size={13} />
                                            </button>
                                          </div>
                                        </div>
                                      )
                                    })}
                                  </div>
                                )}

                                {!useNativePicker && (
                                  <div className="kbe-extra-remote-bar">
                                    <input
                                      type="text"
                                      value={inputValue}
                                      disabled={!isOnline || checking}
                                      spellCheck={false}
                                      autoComplete="off"
                                      aria-label={`${t('editor.extraFoldersTitle')} ${hostName}`}
                                      placeholder={
                                        platform === 'win32'
                                          ? t('editor.extraFoldersPathPlaceholderWin')
                                          : t('editor.extraFoldersPathPlaceholderPosix')
                                      }
                                      onChange={(e) => {
                                        const value = e.target.value
                                        setFolderInputs((prev) => ({ ...prev, [key]: value }))
                                        if (folderError) {
                                          setFolderErrors((prev) => {
                                            const next = { ...prev }
                                            delete next[key]
                                            return next
                                          })
                                        }
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                          e.preventDefault()
                                          void verifyAndAddExtraFolder(
                                            entry.hostId,
                                            inputValue,
                                            platform,
                                          )
                                        }
                                      }}
                                      className="kbe-extra-input"
                                    />
                                    <button
                                      type="button"
                                      disabled={!isOnline || checking || !inputValue.trim()}
                                      onClick={() =>
                                        void verifyAndAddExtraFolder(
                                          entry.hostId,
                                          inputValue,
                                          platform,
                                        )
                                      }
                                      className="kbe-extra-verify-btn"
                                    >
                                      {checking ? (
                                        <>
                                          <TurnDots phase="working" className="size-2.5" />
                                          <span>{t('editor.extraFoldersVerifying')}</span>
                                        </>
                                      ) : (
                                        <span>{t('editor.extraFoldersVerifyAdd')}</span>
                                      )}
                                    </button>
                                  </div>
                                )}

                                {!isSelf && !isOnline && (
                                  <p className="kbe-extra-offline">
                                    {t('editor.extraFoldersRemoteOffline')}
                                  </p>
                                )}

                                {folderError && (
                                  <div role="alert" className="kbe-extra-error">
                                    <Glyph
                                      icon={Alert02Icon}
                                      size={13.5}
                                      className="kbe-alert__icon"
                                    />
                                    <span>{folderError}</span>
                                  </div>
                                )}
                              </div>
                            )
                          })()}
                        </div>
                      )
                    })}
                  </div>
                )}

                {remainingTargets.length > 0 && (
                  <div className="kbe-add-hosts">
                    <span className="kbe-add-hosts__label">{t('editor.addComputerTitle')}</span>
                    <div className="kbe-add-hosts__list">
                      {remainingTargets.map((target) => (
                        <button
                          key={target.hostId ?? 'local'}
                          type="button"
                          onClick={() => addAuthorizedHost(target)}
                          className="kbe-add-host-btn"
                        >
                          <Glyph icon={Add01Icon} size={12} />
                          <span>{target.name}</span>
                          {target.self && (
                            <span className="text-[10.5px] text-tertiary">
                              · {t('thisComputer')}
                            </span>
                          )}
                          <span
                            className="kbe-online-dot"
                            data-online={target.online ? 'true' : 'false'}
                          />
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.unassignedPolicyLabel')}</b>
                    <small>{t('editor.unassignedPolicyDesc')}</small>
                  </span>
                  <div
                    className="kbe-seg kbe-seg--lg"
                    role="radiogroup"
                    aria-label={t('editor.unassignedPolicyLabel')}
                  >
                    {BOT_UNASSIGNED_TARGET_POLICIES.map((policy) => {
                      const active = unassignedTargetPolicy === policy
                      return (
                        <button
                          key={policy}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-active={active ? 'true' : undefined}
                          onClick={() => setUnassignedTargetPolicy(policy)}
                          className="kbe-seg__opt"
                        >
                          {t(`editor.unassignedPolicy.${policy}`)}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </section>
              {!hasRemoteHosts && <p className="kbe-hint">{t('editor.noPairedHosts')}</p>}

              {/* 4. Permissions & Guardrails */}
              <header className="kbe-sec-head">
                <div className="kbe-sec-head__text">
                  <h2>{t('editor.sectionPermissions')}</h2>
                  <p>{t('editor.sectionPermissionsSub')}</p>
                </div>
              </header>
              <section className="kbe-card" role="radiogroup" aria-label={t('editor.scopeLevel')}>
                {SCOPE_LEVELS.map((level) => {
                  const active = scope.level === level
                  return (
                    <label
                      key={level}
                      className="kbe-radio-row"
                      data-on={active ? 'true' : undefined}
                    >
                      <span className="kbe-label">
                        <b>{t(`editor.scope.${level}`)}</b>
                        <small>{t(`editor.scope.${level}Desc`)}</small>
                      </span>
                      <input
                        type="radio"
                        name={scopeRadioName}
                        checked={active}
                        onChange={() => setScope((s) => ({ ...s, level }))}
                      />
                      <span className="kbe-radio-mark" aria-hidden />
                    </label>
                  )
                })}
                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.scopeWeb')}</b>
                    <small>{t('editor.scopeWebNote')}</small>
                  </span>
                  <Switch
                    checked={scope.web}
                    aria-label={t('editor.scopeWeb')}
                    onCheckedChange={(web) => setScope((s) => ({ ...s, web }))}
                  />
                </div>
              </section>

              <section className="kbe-card kbe-card--spaced">
                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.ownerPermissionMode')}</b>
                    <small>{t('editor.ownerPermissionModeNote')}</small>
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          type="button"
                          data-tone={ownerPermissionMode === 'full-access' ? 'danger' : undefined}
                          className="kbe-select-btn kbe-select-btn--mode"
                          aria-label={t('editor.ownerPermissionMode')}
                        />
                      }
                    >
                      <span className="truncate">
                        {ownerPermissionMode === 'ask'
                          ? t('editor.ownerPermissionModeAsk')
                          : ownerPermissionMode === 'accept-edits'
                            ? t('editor.ownerPermissionModeAcceptEdits')
                            : ownerPermissionMode === 'auto'
                              ? t('editor.ownerPermissionModeAuto')
                              : ownerPermissionMode === 'full-access'
                                ? t('editor.ownerPermissionModeFullAccess')
                                : t('editor.ownerPermissionModeFollow')}
                      </span>
                      <Glyph icon={ArrowDown01Icon} size={14} className="kbe-select-btn__chev" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-60">
                      <DropdownMenuItem
                        onClick={() => setOwnerPermissionMode(null)}
                        className="flex items-center justify-between gap-3 py-1.5"
                      >
                        <span className="min-w-0">
                          <span className="block text-[12.5px] font-medium text-primary">
                            {t('editor.ownerPermissionModeFollow')}
                          </span>
                          <span className="block text-[11px] text-tertiary">
                            {t('editor.ownerPermissionModeFollowDesc')}
                          </span>
                        </span>
                        {ownerPermissionMode === null && (
                          <Glyph
                            icon={Tick02Icon}
                            size={14}
                            className="shrink-0 text-(--control-on)"
                          />
                        )}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      {[
                        {
                          value: 'ask' as const,
                          label: t('editor.ownerPermissionModeAsk'),
                          desc: t('editor.ownerPermissionModeAskDesc'),
                          danger: false,
                        },
                        {
                          value: 'accept-edits' as const,
                          label: t('editor.ownerPermissionModeAcceptEdits'),
                          desc: t('editor.ownerPermissionModeAcceptEditsDesc'),
                          danger: false,
                        },
                        {
                          value: 'auto' as const,
                          label: t('editor.ownerPermissionModeAuto'),
                          desc: t('editor.ownerPermissionModeAutoDesc'),
                          danger: false,
                        },
                        {
                          value: 'full-access' as const,
                          label: t('editor.ownerPermissionModeFullAccess'),
                          desc: t('editor.ownerPermissionModeFullAccessDesc'),
                          danger: true,
                        },
                      ].map((opt) => (
                        <DropdownMenuItem
                          key={opt.value}
                          onClick={() => setOwnerPermissionMode(opt.value)}
                          className="flex items-center justify-between gap-3 py-1.5"
                        >
                          <span className="min-w-0">
                            <span
                              className={
                                opt.danger
                                  ? 'block text-[12.5px] font-medium text-(--danger)'
                                  : 'block text-[12.5px] font-medium text-primary'
                              }
                            >
                              {opt.label}
                            </span>
                            <span className="block text-[11px] text-tertiary">{opt.desc}</span>
                          </span>
                          {ownerPermissionMode === opt.value && (
                            <Glyph
                              icon={Tick02Icon}
                              size={14}
                              className="shrink-0 text-(--control-on)"
                            />
                          )}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                {ownerPermissionMode === 'full-access' && (
                  <div className="kbe-danger-banner" role="note">
                    <Glyph icon={Alert02Icon} size={15} />
                    <span>{t('editor.ownerPermissionModeFullWarning')}</span>
                  </div>
                )}
                <div className="kbe-trust-strip">
                  <Glyph icon={LockKeyIcon} size={13} />
                  <span>{t('editor.ownerPermissionTrustNote')}</span>
                </div>
              </section>

              <section className="kbe-card kbe-card--spaced">
                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.maxConcurrent')}</b>
                    <small>{t('editor.maxConcurrentNote')}</small>
                  </span>
                  <LimitStepper
                    value={maxConcurrent}
                    min={BOT_MAX_CONCURRENT_MIN}
                    max={BOT_MAX_CONCURRENT_MAX}
                    label={t('editor.maxConcurrent')}
                    onChange={setMaxConcurrent}
                  />
                </div>
                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.maxDaily')}</b>
                    <small>{t('editor.maxDailyNote')}</small>
                  </span>
                  <LimitStepper
                    value={maxDaily}
                    min={BOT_MAX_DAILY_MIN}
                    max={BOT_MAX_DAILY_MAX}
                    step={10}
                    label={t('editor.maxDaily')}
                    onChange={setMaxDaily}
                  />
                </div>
                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.timeLimit')}</b>
                    <small>{t('editor.timeLimitNote')}</small>
                  </span>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          type="button"
                          className="kbe-select-btn kbe-select-btn--sm"
                          aria-label={t('editor.timeLimit')}
                        />
                      }
                    >
                      <span className="tabular-nums">
                        {t('editor.minutesOption', { count: timeLimitMinutes })}
                      </span>
                      <Glyph icon={ArrowDown01Icon} size={14} className="kbe-select-btn__chev" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-38">
                      {TIME_LIMITS.map((minutes) => (
                        <DropdownMenuItem
                          key={minutes}
                          onClick={() => setTimeLimitMinutes(minutes)}
                          className="flex items-center justify-between gap-2"
                        >
                          <span className="tabular-nums">
                            {t('editor.minutesOption', { count: minutes })}
                          </span>
                          {timeLimitMinutes === minutes && (
                            <Glyph
                              icon={Tick02Icon}
                              size={14}
                              className="shrink-0 text-(--control-on)"
                            />
                          )}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
                <div className="kbe-row">
                  <span className="kbe-label">
                    <b>{t('editor.maxRounds')}</b>
                    <small>{t('editor.maxRoundsNote')}</small>
                  </span>
                  <LimitStepper
                    value={maxUnattendedRounds}
                    min={BOT_MAX_ROUNDS_MIN}
                    max={BOT_MAX_ROUNDS_MAX}
                    label={t('editor.maxRounds')}
                    onChange={setMaxUnattendedRounds}
                  />
                </div>
              </section>

              {/* 5. Role instructions (ROLE.md) */}
              <header className="kbe-sec-head">
                <div className="kbe-sec-head__text">
                  <h2>{t('editor.sectionRole')}</h2>
                  <p>{t('role.hint')}</p>
                </div>
              </header>
              <section className="kbe-role-card" aria-label={t('editor.sectionRole')}>
                <div className="kbe-role-head">
                  <span className="kbe-role-file">
                    <Glyph icon={File01Icon} size={13} />
                    <span className="truncate">bots/{displayHandle}/ROLE.md</span>
                  </span>
                  <button
                    type="button"
                    className="kbe-link-btn"
                    onClick={() => setRoleWide((w) => !w)}
                  >
                    {roleWide ? t('editor.roleCollapse') : t('editor.roleExpand')}
                  </button>
                </div>
                <textarea
                  value={roleMarkdown}
                  maxLength={BOT_ROLE_CHARS}
                  placeholder={t('role.placeholder')}
                  aria-label={t('editor.sectionRole')}
                  data-wide={roleWide ? 'true' : undefined}
                  onChange={(e) => setRoleMarkdown(e.target.value)}
                  className="kbe-role-ta"
                />
                <div className="kbe-role-foot">
                  <span className="tabular-nums">
                    {tokenApprox > 0 ? `${t('editor.roleTokens', { count: tokenApprox })} · ` : ''}
                    {roleMarkdown.length.toLocaleString()} / {BOT_ROLE_CHARS.toLocaleString()}
                  </span>
                  <span className="font-mono">Markdown</span>
                </div>
              </section>
              <p className="kbe-hint">{t('editor.roleHintFooter')}</p>

              {/* 6. Danger zone (edit mode only) */}
              {existing && (
                <>
                  <header className="kbe-sec-head">
                    <div className="kbe-sec-head__text">
                      <h2>{t('editor.dangerTitle')}</h2>
                    </div>
                  </header>
                  <section
                    className="kbe-card kbe-card--danger"
                    aria-label={t('editor.dangerTitle')}
                  >
                    <div className="kbe-row">
                      <span className="kbe-label">
                        <b>{t('deleteBot')}</b>
                        <small>{t('editor.dangerDesc')}</small>
                      </span>
                      <Button
                        type="button"
                        variant="destructive-outline"
                        size="sm"
                        onClick={() => setDeleteOpen(true)}
                      >
                        {t('deleteBot')}
                      </Button>
                    </div>
                  </section>
                </>
              )}
            </div>

            {/* Right column: 316px sticky live preview & guardrails summary */}
            <aside
              className={existing ? 'kbe-rail kbe-rail--edit' : 'kbe-rail'}
              aria-label={t('editor.previewTitle')}
            >
              <section className="kbe-preview-card">
                <div className="kbe-preview-cap">
                  <span>{t('editor.previewTitle')}</span>
                  <span
                    className={
                      validationProblem ? 'kbe-chip kbe-chip--warn' : 'kbe-chip kbe-chip--ok'
                    }
                  >
                    {validationProblem ? t('editor.previewIncomplete') : t('editor.previewReady')}
                  </span>
                </div>
                <div className="kbe-preview-profile">
                  <div className="kbe-preview-id">
                    <BotAvatar
                      avatar={avatar}
                      name={displayName}
                      botId={existing?.id}
                      imageDataUrl={pendingUpload?.previewUrl ?? null}
                      size={44}
                    />
                    <div className="kbe-preview-id__text">
                      <b>{displayName}</b>
                      <span>@{displayHandle}</span>
                    </div>
                  </div>
                  <p className="kbe-preview-desc">
                    {description.trim() || t('editor.descriptionPlaceholder')}
                  </p>
                  <div className="kbe-preview-chips">
                    <span className="kbe-chip kbe-chip--md">
                      <AgentMark agent={agentId} size={12} />
                      <span>{currentAgentLabel}</span>
                    </span>
                    <span className="kbe-chip kbe-chip--md">{currentModelLabel}</span>
                  </div>

                  <div className="kbe-preview-sidebox">
                    <div className="kbe-preview-sidebox__cap">{t('editor.previewSidebar')}</div>
                    <div className="kbe-preview-siderow">
                      <BotAvatar
                        avatar={avatar}
                        name={displayName}
                        botId={existing?.id}
                        imageDataUrl={pendingUpload?.previewUrl ?? null}
                        size={32}
                        surface="sidebar"
                      />
                      <div className="kbe-preview-siderow__body">
                        <span className="kbe-preview-siderow__name">{displayName}</span>
                        <span className="kbe-preview-siderow__sub">
                          {description.trim() || `${t('sidebar.subReady')} · @${displayHandle}`}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="kbe-summon-box">
                    <span className="truncate">
                      <b>@{displayHandle}</b> {t('editor.previewSummonSample')}
                    </span>
                    <button type="button" className="kbe-link-btn" onClick={copyMention}>
                      {t('channels.copy')}
                    </button>
                  </div>
                </div>
              </section>

              <section className="kbe-preview-card">
                <div className="kbe-preview-cap">
                  <span>{t('editor.previewGuardTitle')}</span>
                </div>
                <div className="kbe-kv-list">
                  <div className="kbe-kv-row">
                    <span>{t('editor.previewTargets')}</span>
                    <b data-warn={authorizedHosts.length === 0 ? 'true' : undefined}>
                      {targetsSummaryText}
                    </b>
                  </div>
                  <div className="kbe-kv-row">
                    <span>{t('editor.previewPolicy')}</span>
                    <b>
                      {unassignedTargetPolicy === 'ask'
                        ? t('editor.previewPolicyAsk')
                        : t('editor.previewPolicyDeny')}
                    </b>
                  </div>
                  <div className="kbe-kv-row">
                    <span>{t('editor.previewCeiling')}</span>
                    <b>
                      {t(`editor.scopeShort.${scope.level}`)} ·{' '}
                      {scope.web ? t('editor.previewWebOn') : t('editor.previewWebOff')}
                    </b>
                  </div>
                  <div className="kbe-kv-row">
                    <span>{t('editor.previewOwnerMode')}</span>
                    <b data-danger={ownerPermissionMode === 'full-access' ? 'true' : undefined}>
                      {ownerPermissionMode === 'ask'
                        ? t('editor.ownerPermissionModeAsk')
                        : ownerPermissionMode === 'accept-edits'
                          ? t('editor.ownerPermissionModeAcceptEdits')
                          : ownerPermissionMode === 'auto'
                            ? t('editor.ownerPermissionModeAuto')
                            : ownerPermissionMode === 'full-access'
                              ? t('editor.ownerPermissionModeFullAccess')
                              : t('editor.previewOwnerModeFollow')}
                    </b>
                  </div>
                  <div className="kbe-kv-row">
                    <span>{t('editor.previewLimits')}</span>
                    <b className="tabular-nums">
                      {t('editor.previewLimitsVal', {
                        concurrent: maxConcurrent,
                        daily: maxDaily,
                        minutes: timeLimitMinutes,
                      })}
                    </b>
                  </div>
                  <div className="kbe-kv-row">
                    <span>{t('editor.previewIsolation')}</span>
                    <b>{t('editor.previewIsolationVal')}</b>
                  </div>
                </div>
              </section>

              <div className="kbe-rail-note">
                {existing ? t('editor.previewNextEdit') : t('editor.previewNextCreate')}
              </div>
            </aside>
          </div>
        </form>
      </div>

      {existing && (
        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t('deleteConfirmTitle', { name: existing.name })}
              </AlertDialogTitle>
              <AlertDialogDescription>{t('deleteConfirmBody')}</AlertDialogDescription>
            </AlertDialogHeader>
            <label className="flex cursor-pointer items-start gap-2 rounded-lg bg-(--bg-subtle) p-2.5 text-caption text-primary">
              <input
                type="checkbox"
                checked={keepSessions}
                onChange={(e) => setKeepSessions(e.target.checked)}
                className="mt-0.5 size-3.5 accent-(--control-on)"
              />
              <span>
                <span className="block font-medium">
                  {t('keepSessionsLabel', { count: sessionCount })}
                </span>
                <span className="mt-0.5 block text-[11.5px] text-tertiary">
                  {t('keepSessionsHint')}
                </span>
              </span>
            </label>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>{t('work.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={deleting}
                onClick={() => void handleDelete()}
              >
                {t('deleteBot')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  )
}
