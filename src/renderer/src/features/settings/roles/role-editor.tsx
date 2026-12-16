// In-place editor for Settings › Roles (create, starter template, edit custom role, or copy plugin role).

import { useMemo, useState } from 'react'
import { UserStar01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { EditableKettuRole, SaveKettuRoleParams } from '@shared/agent-host'
import { PLUGIN_ITEM_NAME } from '@shared/plugins'
import type { AgentId } from '@shared/thread'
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
import { isSelect } from '@renderer/features/session/composer/options'
import { menuAgents } from '@renderer/features/session/new-session/start-options'
import { errorMessage } from '@renderer/lib/host'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadKettuRoles } from '@renderer/stores/kettu-roles'
import { settingsBack } from '@renderer/stores/view'
import {
  CONFIRM,
  ControlError,
  DangerButton,
  SetButton,
  SetInput,
  SettingSelect,
} from '../controls'
import { Group, ItemPageHeader } from '../rows'
import {
  ROLE_EDITOR_ITEM_COPY_PREFIX,
  ROLE_EDITOR_ITEM_EDIT_PREFIX,
  ROLE_EDITOR_ITEM_TEMPLATE_PREFIX,
  ROLE_STARTER_TEMPLATES,
  type RoleStarterTemplateKey,
} from './role-templates'

const ROLE_FILE_BYTES = 32 * 1024
const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function slugifyTitle(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '.')
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/g, '')
}

function validSlug(slug: string): boolean {
  return PLUGIN_ITEM_NAME.test(slug) && !slug.includes('..')
}

function parseListInput(raw: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,，\n]+/)) {
    const item = part.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function yamlScalar(value: string): string {
  if (
    value === '' ||
    /^[\s"'#&*!|>%@`?,-]|[:\n\r]|[\s]$/.test(value) ||
    /^(?:true|false|null|yes|no|on|off|~|-?\d+(?:\.\d+)?)$/i.test(value)
  ) {
    return JSON.stringify(value)
  }
  return value
}

function buildPreviewMarkdown(fields: {
  title: string
  description: string
  agent: string
  model: string
  effort: string
  skills: readonly string[]
  mcp: readonly string[]
  instructions: string
}): string {
  const lines: string[] = []
  if (fields.title.trim()) lines.push(`name: ${yamlScalar(fields.title.trim())}`)
  if (fields.description.trim()) lines.push(`description: ${yamlScalar(fields.description.trim())}`)
  if (fields.agent.trim()) lines.push(`agent: ${yamlScalar(fields.agent.trim())}`)
  if (fields.model.trim()) lines.push(`model: ${yamlScalar(fields.model.trim())}`)
  if (fields.effort.trim()) lines.push(`effort: ${yamlScalar(fields.effort.trim())}`)
  if (fields.skills.length > 0) {
    lines.push('skills:')
    for (const item of fields.skills) lines.push(`  - ${yamlScalar(item)}`)
  }
  if (fields.mcp.length > 0) {
    lines.push('mcp:')
    for (const item of fields.mcp) lines.push(`  - ${yamlScalar(item)}`)
  }
  const body = fields.instructions.replace(/\r\n?/g, '\n').trim()
  if (lines.length === 0) return body ? `${body}\n` : ''
  return `---\n${lines.join('\n')}\n---\n\n${body}\n`
}

function pickUniqueCopySlug(base: string, taken: ReadonlySet<string>): string {
  const cleaned = validSlug(base) ? base : 'custom-role'
  if (!taken.has(cleaned)) return cleaned
  const withCustom = `${cleaned}-custom`.slice(0, 64)
  if (validSlug(withCustom) && !taken.has(withCustom)) return withCustom
  for (let i = 2; i < 100; i++) {
    const candidate = `${cleaned}-${i}`.slice(0, 64)
    if (validSlug(candidate) && !taken.has(candidate)) return candidate
  }
  return cleaned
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
  onChanged,
}: {
  item: string
  roles: readonly EditableKettuRole[]
  onChanged: () => Promise<void>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const scope = useHostScope()
  const { hostId, request } = scope

  const existingUserSlugs = useMemo(
    () => new Set(roles.filter((r) => r.origin.kind === 'user').map((r) => r.slug)),
    [roles],
  )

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

  const [draftKey, setDraftKey] = useState(`${item}:${initial.previousSlug ?? ''}:${initial.mode}`)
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

  const currentKey = `${item}:${initial.previousSlug ?? ''}:${initial.mode}`
  if (draftKey !== currentKey) {
    setDraftKey(currentKey)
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

  const effortChoices = useMemo<readonly { value: string; name: string }[]>(() => {
    const byModel = model ? selectedAgentOptions?.levels?.[model] : undefined
    if (isSelect(byModel) && byModel.choices.length > 0) return byModel.choices
    const opt = selectedAgentOptions?.config.find(
      (o) => o.category === 'thought_level' && isSelect(o),
    )
    if (isSelect(opt) && opt.choices.length > 0) return opt.choices
    return FALLBACK_EFFORTS.map((value) => ({ value, name: value }))
  }, [selectedAgentOptions, model])

  const parsedSkills = useMemo(() => parseListInput(skillsText), [skillsText])
  const parsedMcp = useMemo(() => parseListInput(mcpText), [mcpText])

  const preview = useMemo(
    () =>
      buildPreviewMarkdown({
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

  const previewBytes = useMemo(() => new TextEncoder().encode(preview).length, [preview])
  const trimmedSlug = slug.trim()
  const slugConflict =
    trimmedSlug !== '' && trimmedSlug !== initial.previousSlug && existingUserSlugs.has(trimmedSlug)
  const slugError = !trimmedSlug
    ? null
    : !validSlug(trimmedSlug)
      ? t('roles.editor.slugInvalid')
      : slugConflict
        ? t('roles.editor.slugExists')
        : null
  const tooLarge = previewBytes > ROLE_FILE_BYTES
  const canSubmit =
    !saving &&
    !deleting &&
    title.trim().length > 0 &&
    trimmedSlug.length > 0 &&
    !slugError &&
    instructions.trim().length > 0 &&
    !tooLarge

  const refreshHostRoles = async () => {
    await onChanged()
    await Promise.allSettled([
      loadKettuRoles(hostId),
      scope.useMarketplaceStore.getState().loadCommandsAndRoles(),
    ])
  }

  const handleSave = async () => {
    if (!canSubmit) return
    setSaving(true)
    setError(null)
    const suggests = {
      ...(agent.trim() ? { agent: agent.trim() } : {}),
      ...(model.trim() ? { model: model.trim() } : {}),
      ...(effort.trim() ? { effort: effort.trim() } : {}),
    }
    const needs = {
      ...(parsedSkills.length > 0 ? { skills: parsedSkills } : {}),
      ...(parsedMcp.length > 0 ? { mcp: parsedMcp } : {}),
    }
    const params: SaveKettuRoleParams = {
      slug: trimmedSlug,
      ...(initial.previousSlug && initial.previousSlug !== trimmedSlug
        ? { previousSlug: initial.previousSlug }
        : {}),
      title: title.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(Object.keys(suggests).length > 0 ? { suggests } : {}),
      ...(parsedSkills.length > 0 || parsedMcp.length > 0
        ? { needs: { skills: needs.skills ?? [], mcp: needs.mcp ?? [] } }
        : {}),
      body: instructions.trim(),
    }
    try {
      await request('roles.save', params)
      await refreshHostRoles()
      toast(
        initial.mode === 'edit' ? t('roles.toast.updated') : t('roles.toast.created'),
        undefined,
        { tone: 'success' },
      )
      settingsBack()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!initial.previousSlug || deleting) return
    setDeleting(true)
    setError(null)
    try {
      await request('roles.delete', { slug: initial.previousSlug })
      await refreshHostRoles()
      toast(t('roles.toast.deleted'))
      setConfirmDelete(false)
      settingsBack()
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

  return (
    <div className="kro-editor">
      <ItemPageHeader
        back={t('sections.roles')}
        onBack={settingsBack}
        item={item}
        icon={<Icon icon={UserStar01Icon} size={22} />}
        title={pageTitle}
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
                maxLength={120}
                value={title}
                placeholder={t('roles.editor.titlePlaceholder')}
                onChange={(e) => {
                  const next = e.target.value
                  setTitle(next)
                  if (!slugTouched) {
                    const generated = slugifyTitle(next)
                    if (generated) setSlug(generated)
                  }
                }}
              />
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
                  setSlugTouched(true)
                  setSlug(e.target.value.toLowerCase())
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
              maxLength={200}
              value={description}
              placeholder={t('roles.editor.descriptionPlaceholder')}
              onChange={(e) => setDescription(e.target.value)}
            />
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
                    ...modelChoices.map((choice) => ({
                      value: choice.value,
                      label: choice.name,
                    })),
                    ...(model && !modelChoices.some((c) => c.value === model)
                      ? [{ value: model, label: model }]
                      : []),
                  ]}
                  onChange={setModel}
                />
              </div>
            ) : (
              <label className="kro-field">
                <span className="kro-field__label">{t('roles.editor.modelLabel')}</span>
                <SetInput
                  type="text"
                  className="k-input--full"
                  maxLength={120}
                  value={model}
                  placeholder={t('roles.editor.modelPlaceholder')}
                  onChange={(e) => setModel(e.target.value)}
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
                onChange={setEffort}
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
                onChange={(e) => setSkillsText(e.target.value)}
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
                onChange={(e) => setMcpText(e.target.value)}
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
              onChange={(e) => setInstructions(e.target.value)}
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
        {initial.mode === 'edit' && initial.previousSlug && (
          <DangerButton
            busy={deleting}
            disabled={saving || deleting}
            onClick={() => setConfirmDelete(true)}
          >
            {t('roles.editor.delete')}
          </DangerButton>
        )}
        <div className="kro-footer__end">
          <SetButton variant="secondary" disabled={saving || deleting} onClick={settingsBack}>
            {t('common:actions.cancel')}
          </SetButton>
          <SetButton variant="primary" disabled={!canSubmit} onClick={() => void handleSave()}>
            {saving ? t('roles.editor.saving') : t('roles.editor.save')}
          </SetButton>
        </div>
      </div>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent className={CONFIRM}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('roles.deleteConfirm.title', { title: title.trim() || initial.previousSlug })}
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
