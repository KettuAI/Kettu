// In-place editor for Settings › Roles (create, starter template, edit custom role, or copy plugin role).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { UserStar01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { EditableKettuRole, SaveKettuRoleParams } from '@shared/agent-host'
import { resolveModelDisambiguators } from '@shared/provider-model-display'
import {
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
  buildRolePreviewMarkdown,
  countRoleChars,
  hasRoleSlugConflict,
  isRoleDraftDirty,
  normalizeRoleOneLine,
  parseRoleListInput,
  roleMarkdownBytes,
  slugifyRoleTitle,
  validRoleSlug,
  validateRoleDraft,
  type RoleDraftFields,
} from '@shared/role-editor-draft'
import type { AgentId } from '@shared/thread'
import { dialogOpen } from '@renderer/lib/overlay-layers'
import { Icon } from '@renderer/components/affect/app-shell'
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
import { toast } from '@renderer/components/ui/toast'
import { UnsavedDot } from '@renderer/components/unsaved-prompt'
import { rawChoiceModelId } from '@renderer/features/session/composer/model-list'
import { isSelect } from '@renderer/features/session/composer/options'
import { menuAgents } from '@renderer/features/session/new-session/start-options'
import { errorMessage } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadKettuRoles } from '@renderer/stores/kettu-roles'
import { runWithoutUnsavedGuard, useUnsavedGuard } from '@renderer/stores/unsaved-guard'
import { settingsBack } from '@renderer/stores/view'
import { ControlError, DangerButton, SetButton, SetInput, SettingSelect } from '../controls'
import { Group, ItemPageHeader } from '../rows'
import {
  ROLE_EDITOR_ITEM_COPY_PREFIX,
  ROLE_EDITOR_ITEM_EDIT_PREFIX,
  ROLE_EDITOR_ITEM_TEMPLATE_PREFIX,
  ROLE_STARTER_TEMPLATES,
  type RoleStarterTemplateKey,
} from './role-templates'

const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function pickUniqueCopySlug(base: string, taken: ReadonlySet<string>): string {
  const cleaned = validRoleSlug(base) ? base : 'custom-role'
  if (!hasRoleSlugConflict(cleaned, taken, null)) return cleaned
  const withCustom = `${cleaned}-custom`.slice(0, 64)
  if (validRoleSlug(withCustom) && !hasRoleSlugConflict(withCustom, taken, null)) {
    return withCustom
  }
  for (let i = 2; i < 100; i++) {
    const candidate = `${cleaned}-${i}`.slice(0, 64)
    if (validRoleSlug(candidate) && !hasRoleSlugConflict(candidate, taken, null)) return candidate
  }
  return cleaned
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

interface InitialDraft {
  mode: 'create' | 'edit' | 'copy'
  previousSlug: string | null
  title: string
  slug: string
  slugTouched: boolean
  description: string
  agent: string
  model: string
  effort: string
  skills: string
  mcp: string
  instructions: string
  sourcePluginTitle?: string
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
  const { t } = useTranslation(['settings', 'common'])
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
          title: found.title,
          slug: found.slug,
          slugTouched: true,
          description: found.description,
          agent: found.suggests.agent ?? '',
          model: found.suggests.model ?? '',
          effort: found.suggests.effort ?? '',
          skills: found.needs.skills.join(', '),
          mcp: found.needs.mcp.join(', '),
          instructions: found.body,
        }
      }
    }
    if (item.startsWith(ROLE_EDITOR_ITEM_COPY_PREFIX)) {
      const ref = item.slice(ROLE_EDITOR_ITEM_COPY_PREFIX.length)
      const found = roles.find((r) => r.ref === ref)
      if (found) {
        return {
          mode: 'copy',
          previousSlug: null,
          title: found.title,
          slug: pickUniqueCopySlug(found.slug, existingUserSlugs),
          slugTouched: true,
          description: found.description,
          agent: found.suggests.agent ?? '',
          model: found.suggests.model ?? '',
          effort: found.suggests.effort ?? '',
          skills: found.needs.skills.join(', '),
          mcp: found.needs.mcp.join(', '),
          instructions: found.body,
          ...(found.origin.kind === 'plugin' ? { sourcePluginTitle: found.origin.title } : {}),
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
          title: t(tpl.titleKey),
          slug: pickUniqueCopySlug(tpl.slug, existingUserSlugs),
          slugTouched: true,
          description: t(tpl.descriptionKey),
          agent: '',
          model: '',
          effort: '',
          skills: '',
          mcp: '',
          instructions: t(tpl.instructionsKey),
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
  }, [item, roles, existingUserSlugs, t])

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
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const itemChanged = itemKey !== item
  const currentKey = `${item}:${initial.previousSlug ?? ''}:${initial.mode}`
  if (itemChanged || (persistedSlug === null && draftKey !== currentKey)) {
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
    setError(null)
  }
  const effectivePreviousSlug = persistedSlug ?? initial.previousSlug

  const agents = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return menuAgents(usableAgents(order, byId), true)
    }),
  )
  const selectedAgentOptions = useAgentOptionsStore((s) =>
    agent ? optionsOn(s, hostId)[agent as AgentId] : undefined,
  )
  const modelChoices = useMemo(() => {
    const opt = selectedAgentOptions?.config.find((o) => o.category === 'model' && isSelect(o))
    return opt?.choices ?? []
  }, [selectedAgentOptions])

  const modelDisambiguators = useMemo(
    () =>
      resolveModelDisambiguators(
        modelChoices.map((choice) => ({
          key: choice.value,
          displayName: choice.name,
          modelId: rawChoiceModelId(choice),
          sourceId: choice.group ?? '',
          sourceName: choice.group ?? '',
        })),
      ),
    [modelChoices],
  )

  const effortChoices = useMemo<readonly { value: string; name: string }[]>(() => {
    const byModel = model ? selectedAgentOptions?.levels?.[model] : undefined
    if (isSelect(byModel) && byModel.choices.length > 0) return byModel.choices
    const opt = selectedAgentOptions?.config.find(
      (o) => o.category === 'thought_level' && isSelect(o),
    )
    if (isSelect(opt) && opt.choices.length > 0) return opt.choices
    return FALLBACK_EFFORTS.map((value) => ({ value, name: value }))
  }, [selectedAgentOptions, model])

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
  const titleError =
    countRoleChars(normalizeRoleOneLine(title)) > ROLE_TITLE_CHARS
      ? t('roles.editor.titleTooLong', { max: ROLE_TITLE_CHARS })
      : null
  const descriptionError =
    countRoleChars(normalizeRoleOneLine(description)) > ROLE_DESCRIPTION_CHARS
      ? t('roles.editor.descriptionTooLong', { max: ROLE_DESCRIPTION_CHARS })
      : null
  const slugConflict = hasRoleSlugConflict(trimmedSlug, existingUserSlugs, effectivePreviousSlug)
  const slugError = !trimmedSlug
    ? null
    : !validRoleSlug(trimmedSlug)
      ? t('roles.editor.slugInvalid')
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
  const draftRef = useRef<RoleDraftFields>(currentDraft)
  const baselineRef = useRef<RoleDraftFields>(baseline)
  const mountedRef = useRef(true)
  const savingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    draftRef.current = currentDraft
  }, [currentDraft])

  useLayoutEffect(() => {
    baselineRef.current = baseline
  }, [baseline])

  const patchDraftRef = useCallback((patch: Partial<RoleDraftFields>) => {
    draftRef.current = { ...draftRef.current, ...patch }
  }, [])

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
      savingRef.current = true
      setSaving(true)
      setError(null)
      const savedSnapshot = currentDraft
      const savedSlug = trimmedSlug
      const wasExisting = initial.mode === 'edit' || persistedSlug !== null
      const cleanAgent = normalizeRoleOneLine(agent)
      const cleanModel = normalizeRoleOneLine(model)
      const cleanEffort = normalizeRoleOneLine(effort)
      const suggests = {
        ...(cleanAgent ? { agent: cleanAgent } : {}),
        ...(cleanModel ? { model: cleanModel } : {}),
        ...(cleanEffort ? { effort: cleanEffort } : {}),
      }
      const needs = {
        ...(parsedSkills.length > 0 ? { skills: parsedSkills } : {}),
        ...(parsedMcp.length > 0 ? { mcp: parsedMcp } : {}),
      }
      const cleanTitle = normalizeRoleOneLine(title)
      const cleanDescription = normalizeRoleOneLine(description)
      const params: SaveKettuRoleParams = {
        slug: savedSlug,
        ...(effectivePreviousSlug ? { previousSlug: effectivePreviousSlug } : {}),
        title: cleanTitle,
        ...(cleanDescription ? { description: cleanDescription } : {}),
        ...(Object.keys(suggests).length > 0 ? { suggests } : {}),
        ...(parsedSkills.length > 0 || parsedMcp.length > 0
          ? { needs: { skills: needs.skills ?? [], mcp: needs.mcp ?? [] } }
          : {}),
        body: instructions.replace(/\r\n?/g, '\n').trim(),
      }
      try {
        await request('roles.save', params)
        if (mountedRef.current) {
          setPersistedSlug(savedSlug)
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
      agent,
      canSubmit,
      currentDraft,
      description,
      effectivePreviousSlug,
      effort,
      initial.mode,
      instructions,
      model,
      parsedMcp,
      parsedSkills,
      persistedSlug,
      refreshHostRoles,
      request,
      t,
      title,
      trimmedSlug,
    ],
  )

  const handleSave = () => {
    void saveDraft({ exitOnSuccess: true })
  }

  const handleDelete = async () => {
    if (!effectivePreviousSlug || deleting) return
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

  const pageTitle =
    initial.mode === 'edit'
      ? t('roles.editor.editTitle')
      : initial.mode === 'copy'
        ? t('roles.editor.copyTitle')
        : t('roles.editor.newTitle')

  const pageSubtitle =
    initial.mode === 'copy' && initial.sourcePluginTitle
      ? t('roles.editor.copySubtitle', { plugin: initial.sourcePluginTitle })
      : t('roles.editor.subtitle')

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
                    const generated = slugifyRoleTitle(next)
                    if (generated) {
                      setSlug(generated)
                      patchDraftRef({ title: next, slug: generated })
                      return
                    }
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
              ) : (
                <span className="kro-field__hint">
                  {t('roles.editor.slugHint', {
                    file: `${trimmedSlug || 'my-role'}.md`,
                  })}
                </span>
              )}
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

            {modelChoices.length > 0 ? (
              <div className="kro-field">
                <span className="kro-field__label">{t('roles.editor.modelLabel')}</span>
                <SettingSelect
                  label={t('roles.editor.modelLabel')}
                  value={model}
                  fullWidth
                  options={[
                    { value: '', label: t('roles.editor.followAgentDefault') },
                    ...modelChoices.map((choice) => {
                      const detail = modelDisambiguators.get(choice.value)
                      return {
                        value: choice.value,
                        label: choice.name,
                        ...(detail ? { meta: detail, hint: detail } : {}),
                      }
                    }),
                    ...(model && !modelChoices.some((c) => c.value === model)
                      ? [{ value: model, label: model }]
                      : []),
                  ]}
                  onChange={(next) => {
                    setModel(next)
                    patchDraftRef({ model: next })
                  }}
                />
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
                    label: choice.name,
                  })),
                  ...(effort && !effortChoices.some((c) => c.value === effort)
                    ? [{ value: effort, label: effort }]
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
            <textarea
              className="ui-sg-input k-input k-input--full kro-textarea"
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
        actions={<code className="k-code">{`${trimmedSlug || 'my-role'}.md`}</code>}
      >
        <div className="k-row">
          <div className="k-block">
            <pre className="k-inset k-code-preview kro-preview__code">{preview || '---'}</pre>
          </div>
        </div>
      </Group>

      <ControlError error={error} wrap />

      <div className="kro-footer">
        {initial.mode === 'edit' && effectivePreviousSlug && (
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
