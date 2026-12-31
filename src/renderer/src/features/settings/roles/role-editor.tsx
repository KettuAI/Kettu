// In-place editor for Settings › Roles (create, starter template, edit custom role, or copy any role).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { UserStar01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { EditableKettuRole } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  resolveProviderEffortOption,
  supportsModelProviders,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { modelHasNoLevels } from '@shared/effort'
import {
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
  autoRoleSlug,
  buildRolePreviewMarkdown,
  countRoleChars,
  hasRoleSlugConflict,
  isRoleDraftDirty,
  normalizeRoleOneLine,
  parseRoleListInput,
  roleCopyDraft,
  roleDraftFields,
  roleMarkdownBytes,
  roleSaveParams,
  roleSlugError,
  uniqueRoleSlug,
  validateRoleDraft,
  type RoleDraftFields,
} from '@shared/role-editor-draft'
import { roleText } from '@shared/template-view'
import { settingsPlace } from '@shared/settings-catalog'
import type { AgentId } from '@shared/thread'
import { dialogOpen } from '@renderer/lib/overlay-layers'
import { Icon } from '@renderer/components/affect/app-shell'
import { ChooseModelsItems } from '@renderer/components/providers/choose-models'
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { dismissToast, toast, undoToast } from '@renderer/components/ui/toast'
import { SheetTextarea } from '@renderer/components/ui/themed-field'
import { UnsavedDot } from '@renderer/components/unsaved-prompt'
import { namedModelText, originText } from '@renderer/features/agents/model-origins'
import { UpstreamWord } from '@renderer/features/agents/model-words'
import { isSelect } from '@renderer/features/session/composer/options'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { menuAgents } from '@renderer/features/session/new-session/start-options'
import { errorMessage } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { clearedBoundProvidersFor, useHostModelProviders } from '@renderer/stores/agent-providers'
import { usableAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadKettuRoles } from '@renderer/stores/kettu-roles'
import { runWithoutUnsavedGuard, useUnsavedGuard } from '@renderer/stores/unsaved-guard'
import { settingsBack, useViewStore } from '@renderer/stores/view'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import {
  ControlError,
  DangerButton,
  MiddlePath,
  SelectFace,
  SetButton,
  SetInput,
  SettingSelect,
} from '../controls'
import { modelGroups, modelName, rowValue } from '../model-picker-options'
import { ModelRadioGroups } from '../model-radio-groups'
import { Group, ItemPageHeader } from '../rows'
import { NewRoleTemplates } from './role-template-cards'
import {
  ROLE_EDITOR_ITEM_COPY_PREFIX,
  ROLE_EDITOR_ITEM_EDIT_PREFIX,
  ROLE_EDITOR_ITEM_TEMPLATE_PREFIX,
  ROLE_STARTER_TEMPLATES,
  matchingRoleTemplateKey,
  roleEditItem,
  starterRoleTemplateDraft,
  type RoleStarterTemplateKey,
} from './role-templates'

const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const SLOT = '\uE001'
const ROLE_TEMPLATE_UNDO_TOAST_ID = 'role-template-undo'
const EMPTY_ROLE_DRAFT: RoleDraftFields = {
  title: '',
  slug: '',
  description: '',
  agent: '',
  model: '',
  effort: '',
  skills: '',
  mcp: '',
  instructions: '',
}

function toRoleDraftFields(draft: {
  title: string
  slug: string
  description: string
  agent: string
  model: string
  effort: string
  skills: string
  mcp: string
  instructions: string
}): RoleDraftFields {
  return {
    title: draft.title,
    slug: draft.slug,
    description: draft.description,
    agent: draft.agent,
    model: draft.model,
    effort: draft.effort,
    skills: draft.skills,
    mcp: draft.mcp,
    instructions: draft.instructions,
  }
}

interface InitialDraft extends RoleDraftFields {
  mode: 'create' | 'edit' | 'copy'
  previousSlug: string | null
  slugTouched: boolean
  /** What a copy was made from: a plugin, or one of the user's own roles. */
  source?: { kind: 'plugin' | 'user'; title: string }
}

interface AppliedRoleTemplate {
  key: RoleStarterTemplateKey
  draft: RoleDraftFields
}

function resolveInitialTemplate(item: string, initial: InitialDraft): AppliedRoleTemplate | null {
  if (!item.startsWith(ROLE_EDITOR_ITEM_TEMPLATE_PREFIX)) return null
  const key = item.slice(ROLE_EDITOR_ITEM_TEMPLATE_PREFIX.length) as RoleStarterTemplateKey
  const tpl = ROLE_STARTER_TEMPLATES.find((entry) => entry.key === key)
  return tpl ? { key: tpl.key, draft: toRoleDraftFields(initial) } : null
}

export function RoleEditorPage({
  item,
  roles,
  occupiedSlugs,
  onChanged,
}: {
  item: string
  roles: readonly EditableKettuRole[]
  occupiedSlugs?: readonly string[]
  onChanged: () => Promise<void>
}) {
  const levelName = useLevelName()
  const { t, i18n } = useTranslation(['settings', 'common'])
  const scope = useHostScope()
  const { hostId, request } = scope

  const existingUserSlugs = useMemo(() => {
    const slugs = new Set(roles.filter((r) => r.origin.kind === 'user').map((r) => r.slug))
    if (occupiedSlugs) {
      for (const slug of occupiedSlugs) slugs.add(slug)
    }
    return slugs
  }, [roles, occupiedSlugs])

  const initial = useMemo<InitialDraft>(() => {
    if (item.startsWith(ROLE_EDITOR_ITEM_EDIT_PREFIX)) {
      const slug = item.slice(ROLE_EDITOR_ITEM_EDIT_PREFIX.length)
      const found = roles.find((r) => r.origin.kind === 'user' && r.slug === slug)
      if (found) {
        return {
          mode: 'edit',
          previousSlug: found.slug,
          slugTouched: true,
          ...roleDraftFields(found),
        }
      }
    }
    if (item.startsWith(ROLE_EDITOR_ITEM_COPY_PREFIX)) {
      const ref = item.slice(ROLE_EDITOR_ITEM_COPY_PREFIX.length)
      const found = roles.find((r) => r.ref === ref)
      if (found) {
        const { name: title, description } = roleText(found, i18n.language)
        return {
          mode: 'copy',
          previousSlug: null,
          slugTouched: true,
          ...roleCopyDraft({ ...found, title, description }, roles, existingUserSlugs, (name, n) =>
            n === 1
              ? t('roles.editor.copyName', { name })
              : t('roles.editor.copyNameNumbered', { name, n }),
          ),
          source:
            found.origin.kind === 'plugin'
              ? { kind: 'plugin', title: found.origin.title }
              : { kind: 'user', title },
        }
      }
    }
    if (item.startsWith(ROLE_EDITOR_ITEM_TEMPLATE_PREFIX)) {
      const key = item.slice(ROLE_EDITOR_ITEM_TEMPLATE_PREFIX.length) as RoleStarterTemplateKey
      const tpl = ROLE_STARTER_TEMPLATES.find((entry) => entry.key === key)
      if (tpl) {
        return {
          mode: 'create',
          previousSlug: null,
          slugTouched: true,
          ...starterRoleTemplateDraft(tpl, existingUserSlugs, t),
        }
      }
    }
    return {
      mode: 'create',
      previousSlug: null,
      title: '',
      slug: '',
      slugTouched: false,
      description: '',
      agent: '',
      model: '',
      effort: '',
      skills: '',
      mcp: '',
      instructions: '',
    }
  }, [item, roles, existingUserSlugs, t, i18n.language])

  const rootRef = useRef<HTMLDivElement>(null)
  const [itemKey, setItemKey] = useState(item)
  const [persistedSlug, setPersistedSlug] = useState<string | null>(null)
  const [draftKey, setDraftKey] = useState(`${item}:${initial.previousSlug ?? ''}:${initial.mode}`)
  const [baseline, setBaseline] = useState<RoleDraftFields>(() => toRoleDraftFields(initial))
  const [title, setTitle] = useState(initial.title)
  const [slug, setSlug] = useState(initial.slug)
  const [slugTouched, setSlugTouched] = useState(initial.slugTouched)
  const [description, setDescription] = useState(initial.description)
  const [agent, setAgent] = useState(initial.agent)
  const [model, setModel] = useState(initial.model)
  const [effort, setEffort] = useState(initial.effort)
  const [skillsText, setSkillsText] = useState(initial.skills)
  const [mcpText, setMcpText] = useState(initial.mcp)
  const [instructions, setInstructions] = useState(initial.instructions)
  const [fromCopySource, setFromCopySource] = useState(initial.mode === 'copy')
  const [appliedTemplate, setAppliedTemplate] = useState<AppliedRoleTemplate | null>(() =>
    resolveInitialTemplate(item, initial),
  )
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const itemChanged = itemKey !== item
  const currentKey = `${item}:${initial.previousSlug ?? ''}:${initial.mode}`
  const keyChanged = persistedSlug === null && draftKey !== currentKey
  const preserveDraftOnLateCopy =
    !itemChanged &&
    keyChanged &&
    item.startsWith(ROLE_EDITOR_ITEM_COPY_PREFIX) &&
    (appliedTemplate !== null ||
      isRoleDraftDirty(
        {
          title,
          slug,
          description,
          agent,
          model,
          effort,
          skills: skillsText,
          mcp: mcpText,
          instructions,
        },
        baseline,
      ))
  const resettingDraft = itemChanged || (keyChanged && !preserveDraftOnLateCopy)
  if (preserveDraftOnLateCopy) {
    setDraftKey(currentKey)
  } else if (resettingDraft) {
    if (itemChanged) {
      setItemKey(item)
      setPersistedSlug(null)
    }
    setDraftKey(currentKey)
    setBaseline(toRoleDraftFields(initial))
    setTitle(initial.title)
    setSlug(initial.slug)
    setSlugTouched(initial.slugTouched)
    setDescription(initial.description)
    setAgent(initial.agent)
    setModel(initial.model)
    setEffort(initial.effort)
    setSkillsText(initial.skills)
    setMcpText(initial.mcp)
    setInstructions(initial.instructions)
    setFromCopySource(initial.mode === 'copy')
    setAppliedTemplate(resolveInitialTemplate(item, initial))
    setError(null)
  }
  const effectivePreviousSlug = persistedSlug ?? initial.previousSlug
  // Once saved it is a role being edited, though `item` may still name what it was before.
  const mode = persistedSlug === null ? initial.mode : 'edit'
  const isEdit = mode === 'edit' || item.startsWith(ROLE_EDITOR_ITEM_EDIT_PREFIX)
  const isCopy = !isEdit && (mode === 'copy' || item.startsWith(ROLE_EDITOR_ITEM_COPY_PREFIX))

  const agents = scope.useAgentsStore(
    useShallow((s) => menuAgents(usableAgents(s.order, s.byId), true)),
  )
  const selectedAgentId = agent ? (agent as AgentId) : null
  const selectedHarnessId = selectedAgentId ? harnessOf(selectedAgentId) : null
  const selectedAgentOptions = useAgentOptionsStore((s) =>
    selectedAgentId ? optionsOn(s, hostId)[selectedAgentId] : undefined,
  )
  const { providers, configs } = useHostModelProviders(hostId)
  const selectedProviderConfig = selectedAgentId ? configs[selectedAgentId] : undefined
  const officialDisabled =
    selectedHarnessId !== null &&
    supportsModelProviders(selectedHarnessId) &&
    selectedProviderConfig?.officialDisabled === true
  const account = agents.find((status) => status.id === agent)?.account
  const providerCtx = useMemo(
    () =>
      selectedAgentId
        ? {
            agentId: selectedAgentId,
            providers,
            config: selectedProviderConfig,
            account,
            officialLabel: t('agents.modelProviders.officialDefault'),
          }
        : undefined,
    [selectedAgentId, providers, selectedProviderConfig, account, t],
  )
  const groups = useMemo(
    () => (selectedAgentId ? modelGroups(selectedAgentOptions, providerCtx) : []),
    [selectedAgentId, selectedAgentOptions, providerCtx],
  )
  const clearedProviders = useMemo(
    () =>
      selectedHarnessId
        ? clearedBoundProvidersFor(selectedHarnessId, selectedProviderConfig, providers)
        : [],
    [selectedHarnessId, selectedProviderConfig, providers],
  )
  const listedModels = useMemo(() => groups.flatMap((group) => group.models), [groups])
  const canonicalModel = useMemo(
    () => (model ? rowValue(selectedAgentOptions, model) : ''),
    [selectedAgentOptions, model],
  )
  const listedModel = useMemo(
    () =>
      canonicalModel ? listedModels.find((choice) => choice.value === canonicalModel) : undefined,
    [listedModels, canonicalModel],
  )
  const chosenModelName = useMemo(
    () => (model ? modelName(selectedAgentOptions, model, providerCtx) : null),
    [selectedAgentOptions, model, providerCtx],
  )
  const selectedModelRadioValue = listedModel ? listedModel.value : model
  const unlistedModelChoice =
    model && !listedModel
      ? {
          label: chosenModelName?.name ?? model,
          origin: originText(chosenModelName?.origin),
          title: chosenModelName ? namedModelText(chosenModelName) : model,
        }
      : null
  const selectedModelFace = model
    ? {
        value: chosenModelName?.name ?? model,
        from: chosenModelName?.origin,
        title: chosenModelName ? namedModelText(chosenModelName) : model,
      }
    : { value: t('roles.editor.followAgentDefault') }

  const effortChoices = useMemo<readonly { value: string; name: string }[]>(() => {
    const decoded = model ? decodeProviderModelChoice(model) : null
    if (decoded && selectedHarnessId) {
      const providerRecord = providers.find((provider) => provider.id === decoded.providerId)
      const resolved = resolveProviderEffortOption({
        harnessId: selectedHarnessId,
        providerView: { providerId: decoded.providerId, model: decoded.modelId },
        providerRecord,
        knownLevels: selectedAgentOptions?.levels,
        fallbackOption: undefined,
        pickedValue: undefined,
      })
      return resolved?.choices ?? []
    }
    if (model && modelHasNoLevels(selectedAgentOptions?.noLevels, model)) return []
    const byModel =
      (model ? selectedAgentOptions?.levels?.[model] : undefined) ??
      (canonicalModel && canonicalModel !== model
        ? selectedAgentOptions?.levels?.[canonicalModel]
        : undefined)
    if (isSelect(byModel) && byModel.choices.length > 0) return byModel.choices
    if (!officialDisabled) {
      const opt = selectedAgentOptions?.config.find(
        (o) => o.category === 'thought_level' && isSelect(o),
      )
      if (isSelect(opt) && opt.choices.length > 0) return opt.choices
    }
    return FALLBACK_EFFORTS.map((value) => ({ value, name: value }))
  }, [selectedAgentOptions, model, canonicalModel, selectedHarnessId, providers, officialDisabled])

  const parsedSkills = useMemo(() => parseRoleListInput(skillsText), [skillsText])
  const parsedMcp = useMemo(() => parseRoleListInput(mcpText), [mcpText])

  const preview = useMemo(
    () =>
      buildRolePreviewMarkdown({
        title,
        description,
        agent,
        model,
        effort,
        skills: parsedSkills,
        mcp: parsedMcp,
        instructions,
      }),
    [title, description, agent, model, effort, parsedSkills, parsedMcp, instructions],
  )

  const previewBytes = useMemo(() => roleMarkdownBytes(preview), [preview])
  const trimmedSlug = slug.trim()
  const roleFileName = trimmedSlug ? `${trimmedSlug}.md` : null
  const roleFilePath = roleFileName ? `marketplace/roles/${roleFileName}` : null
  const [slugHintBefore = '', slugHintAfter = ''] = t('roles.editor.slugHint', {
    path: SLOT,
  }).split(SLOT)
  const titleError =
    countRoleChars(normalizeRoleOneLine(title)) > ROLE_TITLE_CHARS
      ? t('roles.editor.titleTooLong', { max: ROLE_TITLE_CHARS })
      : null
  const descriptionError =
    countRoleChars(normalizeRoleOneLine(description)) > ROLE_DESCRIPTION_CHARS
      ? t('roles.editor.descriptionTooLong', { max: ROLE_DESCRIPTION_CHARS })
      : null
  const slugConflict = hasRoleSlugConflict(trimmedSlug, existingUserSlugs, effectivePreviousSlug)
  const slugFormatError = trimmedSlug ? roleSlugError(trimmedSlug) : null
  const slugError = !trimmedSlug
    ? slugTouched
      ? t('roles.editor.slugRequired')
      : null
    : slugFormatError !== null
      ? slugFormatError === 'slugInvalidStart'
        ? t('roles.editor.slugInvalidStart')
        : t('roles.editor.slugInvalid')
      : slugConflict
        ? t('roles.editor.slugExists')
        : null
  const tooLarge = previewBytes > ROLE_FILE_BYTES
  const validationErrorCode = validateRoleDraft({
    title,
    description,
    slug,
    instructions,
    previousSlug: effectivePreviousSlug,
    existingUserSlugs,
    previewBytes,
  })
  const validationError =
    validationErrorCode === null
      ? null
      : validationErrorCode === 'titleTooLong'
        ? t('roles.editor.titleTooLong', { max: ROLE_TITLE_CHARS })
        : validationErrorCode === 'descriptionTooLong'
          ? t('roles.editor.descriptionTooLong', { max: ROLE_DESCRIPTION_CHARS })
          : t(`roles.editor.${validationErrorCode}`)
  const canSubmit = !saving && !deleting && validationErrorCode === null

  const currentDraft = useMemo<RoleDraftFields>(
    () => ({
      title,
      slug,
      description,
      agent,
      model,
      effort,
      skills: skillsText,
      mcp: mcpText,
      instructions,
    }),
    [title, slug, description, agent, model, effort, skillsText, mcpText, instructions],
  )
  if (
    !resettingDraft &&
    !preserveDraftOnLateCopy &&
    !isEdit &&
    !saving &&
    !deleting &&
    appliedTemplate !== null &&
    !isRoleDraftDirty(currentDraft, appliedTemplate.draft) &&
    hasRoleSlugConflict(appliedTemplate.draft.slug, existingUserSlugs, effectivePreviousSlug)
  ) {
    const tpl = ROLE_STARTER_TEMPLATES.find((entry) => entry.key === appliedTemplate.key)
    if (tpl) {
      const resolvedSlug = uniqueRoleSlug(tpl.slug, existingUserSlugs)
      if (resolvedSlug !== appliedTemplate.draft.slug) {
        const updatedDraft = { ...appliedTemplate.draft, slug: resolvedSlug }
        const wasClean = !isRoleDraftDirty(currentDraft, baseline)
        setSlug(resolvedSlug)
        setAppliedTemplate({ key: appliedTemplate.key, draft: updatedDraft })
        if (wasClean) {
          setBaseline(updatedDraft)
        }
      }
    }
  }

  const draftRef = useRef<RoleDraftFields>(currentDraft)
  const baselineRef = useRef<RoleDraftFields>(baseline)
  const mountedRef = useRef(true)
  const savingRef = useRef(false)
  const savedRef = useRef<{ item: string; slug: string } | null>(null)
  const undoToastSeqRef = useRef(0)
  const undoSnapshotRef = useRef<{
    draft: RoleDraftFields
    baseline: RoleDraftFields
    appliedTemplate: AppliedRoleTemplate | null
    slugTouched: boolean
    fromCopySource: boolean
    wasDirty: boolean
  } | null>(null)

  const clearUndoToast = useCallback(() => {
    undoToastSeqRef.current += 1
    undoSnapshotRef.current = null
    dismissToast(ROLE_TEMPLATE_UNDO_TOAST_ID)
  }, [])

  const activeTemplateKey = useMemo(
    () => (isEdit ? null : matchingRoleTemplateKey(currentDraft, existingUserSlugs, t)),
    [isEdit, currentDraft, existingUserSlugs, t],
  )
  const hasDraftProblem = Boolean(titleError || descriptionError || slugError || tooLarge)
  const shownActiveTemplateKey = hasDraftProblem ? null : activeTemplateKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearUndoToast()
    }
  }, [clearUndoToast])

  useEffect(() => () => clearUndoToast(), [item, clearUndoToast])

  // Settings keeps its place when it closes. The page is keyed by that place, so it can take the
  // saved slug only once the editor is gone, or what was typed since the save would be lost.
  useEffect(
    () => () => {
      const saved = savedRef.current
      if (saved === null) return
      const { settings } = useViewStore.getState()
      const from = settingsPlace('roles', saved.item)
      if (settings.section !== from.section || settings.item !== from.item) return
      useViewStore.setState({
        settings: { ...settings, ...settingsPlace('roles', roleEditItem(saved.slug)) },
      })
    },
    [],
  )

  useLayoutEffect(() => {
    draftRef.current = currentDraft
  }, [currentDraft])

  useLayoutEffect(() => {
    baselineRef.current = baseline
  }, [baseline])

  const patchDraftRef = useCallback(
    (patch: Partial<RoleDraftFields>) => {
      draftRef.current = { ...draftRef.current, ...patch }
      if (undoSnapshotRef.current !== null) {
        clearUndoToast()
      }
    },
    [clearUndoToast],
  )

  const isLiveDirty = useCallback(() => isRoleDraftDirty(draftRef.current, baselineRef.current), [])
  const dirty = useMemo(() => isRoleDraftDirty(currentDraft, baseline), [currentDraft, baseline])

  const refreshHostRoles = useCallback(async () => {
    await onChanged()
    await Promise.allSettled([
      loadKettuRoles(hostId),
      scope.useMarketplaceStore.getState().loadCommandsAndRoles(),
    ])
  }, [hostId, onChanged, scope.useMarketplaceStore])

  const saveDraft = useCallback(
    async ({ exitOnSuccess }: { exitOnSuccess: boolean }): Promise<boolean> => {
      if (savingRef.current || !canSubmit) return false
      clearUndoToast()
      savingRef.current = true
      setSaving(true)
      setError(null)
      const savedSnapshot = currentDraft
      const savedSlug = trimmedSlug
      const wasExisting = mode === 'edit'
      const params = roleSaveParams(currentDraft, effectivePreviousSlug)
      try {
        await request('roles.save', params)
        if (mountedRef.current) {
          setPersistedSlug(savedSlug)
          savedRef.current = { item, slug: savedSlug }
          setBaseline(savedSnapshot)
          baselineRef.current = savedSnapshot
        }
        await refreshHostRoles()
        if (!mountedRef.current) return false
        // Compare the live draft to the saved snapshot so edits typed during save are never lost.
        const stillDirty = isRoleDraftDirty(draftRef.current, savedSnapshot)
        if (!stillDirty) {
          baselineRef.current = savedSnapshot
        }
        toast(wasExisting ? t('roles.toast.updated') : t('roles.toast.created'), undefined, {
          tone: 'success',
        })
        if (exitOnSuccess && !stillDirty) {
          runWithoutUnsavedGuard(settingsBack)
        }
        return !stillDirty
      } catch (err: unknown) {
        if (mountedRef.current) {
          setError(errorMessage(err))
        }
        return false
      } finally {
        savingRef.current = false
        if (mountedRef.current) {
          setSaving(false)
        }
      }
    },
    [
      canSubmit,
      clearUndoToast,
      currentDraft,
      effectivePreviousSlug,
      item,
      mode,
      refreshHostRoles,
      request,
      t,
      trimmedSlug,
    ],
  )

  const applyTemplate = (key: RoleStarterTemplateKey) => {
    if (isEdit || saving || deleting || savingRef.current || key === shownActiveTemplateKey) {
      return
    }
    const tpl = ROLE_STARTER_TEMPLATES.find((entry) => entry.key === key)
    if (!tpl) return
    const nextDraft = starterRoleTemplateDraft(tpl, existingUserSlugs, t)
    const hasAnyContent = isRoleDraftDirty(currentDraft, EMPTY_ROLE_DRAFT)
    const onUneditedTemplate =
      activeTemplateKey !== null ||
      (appliedTemplate !== null && !isRoleDraftDirty(currentDraft, appliedTemplate.draft))
    const hadCustomDraft = !onUneditedTemplate && hasAnyContent
    const snapshot = hadCustomDraft
      ? {
          draft: { ...currentDraft },
          baseline: { ...baseline },
          appliedTemplate,
          slugTouched,
          fromCopySource,
          wasDirty: dirty,
        }
      : undoSnapshotRef.current
    undoSnapshotRef.current = snapshot

    const keepDirty = dirty || Boolean(snapshot?.wasDirty)
    const nextBaseline = keepDirty ? EMPTY_ROLE_DRAFT : nextDraft

    setAppliedTemplate({ key, draft: nextDraft })
    setBaseline(nextBaseline)
    baselineRef.current = nextBaseline
    setTitle(nextDraft.title)
    setSlug(nextDraft.slug)
    setSlugTouched(true)
    setDescription(nextDraft.description)
    setAgent(nextDraft.agent)
    setModel(nextDraft.model)
    setEffort(nextDraft.effort)
    setSkillsText(nextDraft.skills)
    setMcpText(nextDraft.mcp)
    setInstructions(nextDraft.instructions)
    setFromCopySource(false)
    setError(null)
    draftRef.current = nextDraft

    if (snapshot) {
      const toastSeq = ++undoToastSeqRef.current
      undoToast(
        { title: t('roles.templatesSection.appliedToast', { name: nextDraft.title }) },
        {
          label: t('roles.templatesSection.undo'),
          onClick: () => {
            if (!mountedRef.current || savingRef.current || undoToastSeqRef.current !== toastSeq) {
              return
            }
            undoToastSeqRef.current += 1
            undoSnapshotRef.current = null
            const restored = { ...snapshot.draft }
            const restoredBaseline = { ...snapshot.baseline }
            setAppliedTemplate(snapshot.appliedTemplate)
            setBaseline(restoredBaseline)
            baselineRef.current = restoredBaseline
            setTitle(restored.title)
            setSlug(restored.slug)
            setSlugTouched(snapshot.slugTouched)
            setDescription(restored.description)
            setAgent(restored.agent)
            setModel(restored.model)
            setEffort(restored.effort)
            setSkillsText(restored.skills)
            setMcpText(restored.mcp)
            setInstructions(restored.instructions)
            setFromCopySource(snapshot.fromCopySource)
            setError(null)
            draftRef.current = restored
          },
        },
        {
          id: ROLE_TEMPLATE_UNDO_TOAST_ID,
          onDismiss: () => {
            if (undoToastSeqRef.current === toastSeq) {
              undoToastSeqRef.current += 1
              undoSnapshotRef.current = null
            }
          },
        },
      )
    }
  }

  const handleSave = () => {
    void saveDraft({ exitOnSuccess: true })
  }

  const handleDelete = async () => {
    if (!effectivePreviousSlug || deleting) return
    clearUndoToast()
    setDeleting(true)
    setError(null)
    try {
      await request('roles.delete', { slug: effectivePreviousSlug })
      await refreshHostRoles()
      toast(t('roles.toast.deleted'))
      setConfirmDelete(false)
      runWithoutUnsavedGuard(settingsBack)
    } catch (err: unknown) {
      setError(errorMessage(err))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  const showingCopySource = mode === 'copy' && fromCopySource
  const pageTitle =
    mode === 'edit'
      ? t('roles.editor.editTitle')
      : showingCopySource
        ? initial.source?.kind === 'user'
          ? t('roles.editor.duplicateTitle')
          : t('roles.editor.copyTitle')
        : t('roles.editor.newTitle')

  const pageSubtitle =
    !showingCopySource || !initial.source
      ? t('roles.editor.subtitle')
      : initial.source.kind === 'plugin'
        ? t('roles.editor.copySubtitle', { plugin: initial.source.title })
        : t('roles.editor.duplicateSubtitle', { title: initial.source.title })

  const promptName = title.trim() || baseline.title.trim() || pageTitle

  useUnsavedGuard({
    scope: 'settings',
    dirty,
    isDirty: isLiveDirty,
    name: promptName,
    validationError,
    onSave: () => saveDraft({ exitOnSuccess: false }),
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (isShortcutRecordingActive() || dialogOpen()) return
      // Ignore shortcuts while Settings search hides the editor.
      if (rootRef.current?.closest('[hidden]')) return
      if (!isMod(event) || event.altKey || event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key === 's' || key === 'enter') {
        event.preventDefault()
        if (canSubmit) void saveDraft({ exitOnSuccess: true })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canSubmit, saveDraft])

  return (
    <div ref={rootRef} className="kro-editor">
      <ItemPageHeader
        back={t('sections.roles')}
        onBack={settingsBack}
        item={item}
        icon={<Icon icon={UserStar01Icon} size={22} />}
        title={
          <span className="inline-flex items-center gap-2">
            <span>{pageTitle}</span>
            {dirty && <UnsavedDot />}
          </span>
        }
        subtitle={pageSubtitle}
      />

      {!isEdit && (
        <NewRoleTemplates
          key={item}
          activeKey={shownActiveTemplateKey}
          isCopy={isCopy}
          disabled={saving || deleting}
          onSelect={applyTemplate}
        />
      )}

      <Group>
        <div className="kro-form">
          <div className="kro-grid-2">
            <label className="kro-field">
              <span className="kro-field__label">{t('roles.editor.titleLabel')}</span>
              <SetInput
                type="text"
                className="k-input--full"
                maxLength={ROLE_TITLE_CHARS}
                value={title}
                aria-invalid={titleError ? 'true' : undefined}
                placeholder={t('roles.editor.titlePlaceholder')}
                onChange={(e) => {
                  const next = e.target.value
                  setTitle(next)
                  if (!slugTouched) {
                    const generated = autoRoleSlug(next, existingUserSlugs)
                    setSlug(generated)
                    patchDraftRef({ title: next, slug: generated })
                    return
                  }
                  patchDraftRef({ title: next })
                }}
              />
              {titleError && <span className="kro-field__error">{titleError}</span>}
            </label>

            <label className="kro-field">
              <span className="kro-field__label">{t('roles.editor.slugLabel')}</span>
              <SetInput
                type="text"
                className="k-input--full k-mono"
                maxLength={64}
                value={slug}
                aria-invalid={slugError ? 'true' : undefined}
                placeholder={t('roles.editor.slugPlaceholder')}
                onChange={(e) => {
                  const next = e.target.value.toLowerCase()
                  setSlugTouched(true)
                  setSlug(next)
                  patchDraftRef({ slug: next })
                }}
              />
              {slugError ? (
                <span className="kro-field__error">{slugError}</span>
              ) : roleFilePath ? (
                <span className="kro-field__hint kro-field__hint--path" title={roleFilePath}>
                  {slugHintBefore && (
                    <span className="kro-field__hint-affix">{slugHintBefore}</span>
                  )}
                  <MiddlePath path={roleFilePath} />
                  {slugHintAfter && <span className="kro-field__hint-affix">{slugHintAfter}</span>}
                </span>
              ) : null}
            </label>
          </div>

          <label className="kro-field">
            <span className="kro-field__label">{t('roles.editor.descriptionLabel')}</span>
            <SetInput
              type="text"
              className="k-input--full"
              maxLength={ROLE_DESCRIPTION_CHARS}
              value={description}
              aria-invalid={descriptionError ? 'true' : undefined}
              placeholder={t('roles.editor.descriptionPlaceholder')}
              onChange={(e) => {
                const next = e.target.value
                setDescription(next)
                patchDraftRef({ description: next })
              }}
            />
            {descriptionError && <span className="kro-field__error">{descriptionError}</span>}
          </label>

          <div className="kro-grid-3">
            <div className="kro-field">
              <span className="kro-field__label">{t('roles.editor.agentLabel')}</span>
              <SettingSelect
                label={t('roles.editor.agentLabel')}
                value={agent}
                fullWidth
                options={[
                  { value: '', label: t('roles.editor.followSession') },
                  ...agents.map((status) => ({ value: status.id, label: status.name })),
                  ...(agent && !agents.some((status) => status.id === agent)
                    ? [{ value: agent, label: agent }]
                    : []),
                ]}
                onChange={(next) => {
                  setAgent(next)
                  setModel('')
                  setEffort('')
                  patchDraftRef({ agent: next, model: '', effort: '' })
                }}
              />
            </div>

            {groups.length > 0 || clearedProviders.length > 0 ? (
              <div className="kro-field">
                <span className="kro-field__label">{t('roles.editor.modelLabel')}</span>
                <DropdownMenu
                  onOpenChange={(open) => {
                    if (open && selectedAgentId && !officialDisabled) {
                      void readFirstOptions(hostId, selectedAgentId)
                    }
                  }}
                >
                  <DropdownMenuTrigger
                    data-kettu-slot="select"
                    className="ui-ss-select k-select k-select--full"
                    aria-label={t('roles.editor.modelLabel')}
                  >
                    <SelectFace
                      value={selectedModelFace.value}
                      {...(selectedModelFace.from ? { from: selectedModelFace.from } : {})}
                      {...(selectedModelFace.title ? { title: selectedModelFace.title } : {})}
                      chevrons
                    />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    restOnChecked
                    className="w-76 min-w-(--anchor-width) max-w-(--available-width)"
                  >
                    <DropdownMenuRadioGroup
                      value={selectedModelRadioValue}
                      onValueChange={(next: string) => {
                        setModel(next)
                        patchDraftRef({ model: next })
                      }}
                    >
                      <DropdownMenuRadioItem
                        value=""
                        closeOnClick
                        onClick={() => {
                          setModel('')
                          patchDraftRef({ model: '' })
                        }}
                      >
                        {t('roles.editor.followAgentDefault')}
                      </DropdownMenuRadioItem>
                      {groups.length > 0 && (
                        <>
                          <DropdownMenuSeparator />
                          <ModelRadioGroups
                            groups={groups}
                            valueOf={(choice) => choice.value}
                            onPick={(choice) => {
                              setModel(choice.value)
                              patchDraftRef({ model: choice.value })
                            }}
                          />
                        </>
                      )}
                      {unlistedModelChoice && (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuRadioItem
                            value={model}
                            title={unlistedModelChoice.title}
                            closeOnClick
                            onClick={() => {
                              setModel(model)
                              patchDraftRef({ model })
                            }}
                          >
                            <span className="min-w-0 flex-1 truncate">
                              {unlistedModelChoice.label}
                            </span>
                            <UpstreamWord upstream={unlistedModelChoice.origin} />
                          </DropdownMenuRadioItem>
                        </>
                      )}
                    </DropdownMenuRadioGroup>
                    {clearedProviders.length > 0 && (
                      <>
                        <DropdownMenuSeparator />
                        <ChooseModelsItems providers={clearedProviders} hostId={hostId} />
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ) : (
              <label className="kro-field">
                <span className="kro-field__label">{t('roles.editor.modelLabel')}</span>
                <SetInput
                  type="text"
                  className="k-input--full"
                  maxLength={ROLE_SUGGESTION_CHARS}
                  value={model}
                  placeholder={t('roles.editor.modelPlaceholder')}
                  onChange={(e) => {
                    const next = e.target.value
                    setModel(next)
                    patchDraftRef({ model: next })
                  }}
                />
              </label>
            )}

            <div className="kro-field">
              <span className="kro-field__label">{t('roles.editor.effortLabel')}</span>
              <SettingSelect
                label={t('roles.editor.effortLabel')}
                value={effort}
                fullWidth
                options={[
                  { value: '', label: t('roles.editor.followModelDefault') },
                  ...effortChoices.map((choice) => ({
                    value: choice.value,
                    label: levelName(choice.value, choice.name),
                  })),
                  ...(effort && !effortChoices.some((c) => c.value === effort)
                    ? [{ value: effort, label: levelName(effort) }]
                    : []),
                ]}
                onChange={(next) => {
                  setEffort(next)
                  patchDraftRef({ effort: next })
                }}
              />
            </div>
          </div>

          <div className="kro-grid-2">
            <label className="kro-field">
              <span className="kro-field__label">{t('roles.editor.skillsLabel')}</span>
              <SetInput
                type="text"
                className="k-input--full k-mono"
                value={skillsText}
                placeholder={t('roles.editor.skillsPlaceholder')}
                onChange={(e) => {
                  const next = e.target.value
                  setSkillsText(next)
                  patchDraftRef({ skills: next })
                }}
              />
              <span className="kro-field__hint">{t('roles.editor.needsHint')}</span>
            </label>

            <label className="kro-field">
              <span className="kro-field__label">{t('roles.editor.mcpLabel')}</span>
              <SetInput
                type="text"
                className="k-input--full k-mono"
                value={mcpText}
                placeholder={t('roles.editor.mcpPlaceholder')}
                onChange={(e) => {
                  const next = e.target.value
                  setMcpText(next)
                  patchDraftRef({ mcp: next })
                }}
              />
              <span className="kro-field__hint">{t('roles.editor.needsHint')}</span>
            </label>
          </div>

          <label className="kro-field">
            <span className="kro-field__head">
              <span className="kro-field__label">{t('roles.editor.instructionsLabel')}</span>
              <span className="kro-field__meta" data-warn={tooLarge ? 'true' : undefined}>
                {t('roles.editor.byteCount', {
                  used: (previewBytes / 1024).toFixed(1),
                  limit: ROLE_FILE_BYTES / 1024,
                })}
              </span>
            </span>
            <SheetTextarea
              className="k-input k-input--full kro-textarea"
              rows={8}
              value={instructions}
              aria-invalid={tooLarge ? 'true' : undefined}
              placeholder={t('roles.editor.instructionsPlaceholder')}
              onChange={(e) => {
                const next = e.target.value
                setInstructions(next)
                patchDraftRef({ instructions: next })
              }}
            />
            {tooLarge && <span className="kro-field__error">{t('roles.editor.tooLarge')}</span>}
          </label>
        </div>
      </Group>

      <Group
        label={t('roles.editor.previewTitle')}
        actions={
          roleFileName ? <MiddlePath as="code" path={roleFileName} className="k-code" /> : undefined
        }
      >
        <div className="k-row">
          <div className="k-block">
            <pre className="k-inset k-code-preview kro-preview__code">{preview || '---'}</pre>
          </div>
        </div>
      </Group>

      <ControlError error={error} wrap />

      <div className="kro-footer">
        {mode === 'edit' && effectivePreviousSlug && (
          <DangerButton
            busy={deleting}
            disabled={saving || deleting}
            onClick={() => setConfirmDelete(true)}
          >
            {t('roles.editor.delete')}
          </DangerButton>
        )}
        <div className="kro-footer__end">
          <SetButton
            variant="secondary"
            disabled={saving || deleting}
            onClick={() => runWithoutUnsavedGuard(settingsBack)}
          >
            {t('common:actions.cancel')}
          </SetButton>
          <SetButton variant="primary" disabled={!canSubmit} onClick={handleSave}>
            {saving ? t('roles.editor.saving') : t('roles.editor.save')}
          </SetButton>
        </div>
      </div>

      <AlertDialog protected surface="confirm" open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('roles.deleteConfirm.title', { title: title.trim() || effectivePreviousSlug })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t('roles.deleteConfirm.description')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleDelete()}
            >
              {t('roles.deleteConfirm.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
