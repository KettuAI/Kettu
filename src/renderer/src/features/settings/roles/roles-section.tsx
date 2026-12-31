// Settings › Roles host section: manage custom roles (`marketplace/roles/*.md`) and copy them or plugin roles.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Add01Icon,
  Copy01Icon,
  Delete02Icon,
  Folder01Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  RefreshIcon,
  Store01Icon,
  UserStar01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentOptions, AgentStatus, EditableKettuRole } from '@shared/agent-host'
import { decodeProviderModelChoice, type AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { roleText } from '@shared/template-view'
import type { AgentId } from '@shared/thread'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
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
import {
  namedModelLine,
  providerModelOrigin,
  type NamedModel,
} from '@renderer/features/agents/model-origins'
import { useModelLine } from '@renderer/features/agents/model-line'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { resolveProviderModelName } from '@renderer/features/session/composer/model-list'
import { useHostContext } from '@renderer/lib/host-features'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { itemKey } from '@renderer/features/marketplace/model'
import { openPublishFolder } from '@renderer/features/marketplace/publish-flow'
import { loadKettuRoles } from '@renderer/stores/kettu-roles'
import {
  preparePublishUserRole,
  setMarketRoleEnabled,
  uninstallMarketRole,
} from '@renderer/stores/market-templates'
import {
  closeSettings,
  openMarketplace,
  openSettingsItem,
  useViewStore,
} from '@renderer/stores/view'
import { ControlError, MiddlePath, Pill, SetButton, SettingSwitch } from '../controls'
import type { GroupDef, RowDef, SectionDef } from '../model'
import { modelName } from '../model-picker-options'
import { PlaceAction } from '../places'
import { lazyPart } from '@renderer/components/lazy-part'
import { EmptyRow, ItemLine, Notice, PageHeader, PendingCard, RowLine, Thing } from '../rows'

const RoleEditorPage = lazyPart(() =>
  import('./role-editor').then((m) => ({ default: m.RoleEditorPage })),
)
import {
  ROLE_EDITOR_ITEM_NEW,
  ROLE_STARTER_TEMPLATES,
  roleCopyItem,
  roleEditItem,
  roleTemplateItem,
} from './role-templates'
import './roles.css'

function resolveRoleModel(
  agent: string | undefined,
  model: string | undefined,
  context: {
    options: Partial<Record<AgentId, AgentOptions>>
    providers: readonly ModelProvider[]
    configs: Partial<Record<AgentId, AgentProvidersConfig>>
    agentsById: Partial<Record<AgentId, AgentStatus>>
    officialLabel: string
  },
): NamedModel | null {
  if (!model) return null
  if (agent) {
    const agentId = agent as AgentId
    const named = modelName(context.options[agentId], model, {
      agentId,
      providers: context.providers,
      config: context.configs[agentId],
      account: context.agentsById[agentId]?.account,
      officialLabel: context.officialLabel,
    })
    if (named) return named
  }
  const decoded = decodeProviderModelChoice(model)
  if (decoded) {
    const entry = context.providers
      .find((provider) => provider.id === decoded.providerId)
      ?.models.find((item) => item.id === decoded.modelId)
    return {
      origin: providerModelOrigin(context.providers, decoded),
      name: resolveProviderModelName(decoded.modelId, entry?.name),
    }
  }
  return { origin: null, name: model }
}

function renderRoleMetaPills(
  role: EditableKettuRole,
  hostId: string | null,
  labels: {
    followCurrent: string
    needsSkills: (items: string) => string
    needsMcp: (items: string) => string
    levelName: (value: string) => string
    namedModel: (agent: string | undefined, model: string | undefined) => NamedModel | null
    modelLine: (model: NamedModel, effort: string | null) => string
  },
) {
  const { agent, model, effort } = role.suggests
  const agentLabel = agent ? agentName(agent as Parameters<typeof agentName>[0], hostId) : null
  const named = labels.namedModel(agent, model)
  const effortLabel = effort ? labels.levelName(effort) : null
  const configParts = [
    agentLabel || agent,
    named ? labels.modelLine(named, effortLabel) : effortLabel,
  ].filter(Boolean)
  return (
    <div className="kro-row__meta">
      <Pill>{configParts.length > 0 ? configParts.join(' · ') : labels.followCurrent}</Pill>
      {role.needs.skills.length > 0 && (
        <Pill>{labels.needsSkills(role.needs.skills.join(', '))}</Pill>
      )}
      {role.needs.mcp.length > 0 && <Pill>{labels.needsMcp(role.needs.mcp.join(', '))}</Pill>}
    </div>
  )
}

export type RolesHostState =
  | {
      hostId: string | null
      status: 'ready'
      roles: EditableKettuRole[]
      rolesDir: string | null
      occupiedSlugs?: string[]
      error: null
    }
  | {
      hostId: string | null
      status: 'error'
      roles: []
      rolesDir: null
      error: string
    }

export interface RolesViewState {
  status: 'loading' | 'ready' | 'error'
  roles: EditableKettuRole[]
  rolesDir: string | null
  occupiedSlugs?: string[]
  error: string | null
}

/** Resolves the roles view for `hostId`, discarding any state belonging to another host. */
export function resolveRolesViewState(
  state: RolesHostState | null,
  hostId: string | null,
  active: boolean,
): RolesViewState {
  if (state !== null && state.hostId === hostId) {
    return state.status === 'ready'
      ? {
          status: 'ready',
          roles: state.roles,
          rolesDir: state.rolesDir,
          ...(state.occupiedSlugs ? { occupiedSlugs: state.occupiedSlugs } : {}),
          error: null,
        }
      : { status: 'error', roles: [], rolesDir: null, error: state.error }
  }
  return {
    status: active ? 'loading' : 'ready',
    roles: [],
    rolesDir: null,
    error: null,
  }
}

export function useRolesSection(): SectionDef {
  const { t, i18n } = useTranslation(['settings', 'common'])
  const levelName = useLevelName()
  const line = useModelLine()
  const onHost = useHostContext()
  const scope = useHostScope()
  const { hostId, request } = scope
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { providers, configs } = useHostModelProviders(hostId)
  const agentsById = scope.useAgentsStore((s) => s.byId)
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'roles')
  const [hostState, setHostState] = useState<RolesHostState | null>(null)
  const [actionError, setActionError] = useState<{
    hostId: string | null
    message: string
  } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{
    hostId: string | null
    role: EditableKettuRole
  } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const loadSeqRef = useRef(0)
  const hostIdRef = useRef(hostId)

  const view = resolveRolesViewState(hostState, hostId, active)
  const { roles, rolesDir } = view
  const loading = view.status === 'loading'
  const unavailable = view.status === 'error'
  const loadError = view.error
  const error = actionError?.hostId === hostId ? actionError.message : null
  const activeDeleteTarget =
    view.status === 'ready' && deleteTarget?.hostId === hostId ? deleteTarget.role : null

  const refresh = useCallback(
    async (clearError = false) => {
      const seq = ++loadSeqRef.current
      if (clearError) {
        setHostState((prev) => (prev?.hostId === hostId && prev.status === 'error' ? null : prev))
      }
      try {
        const result = await request('roles.listEditable', undefined)
        if (loadSeqRef.current !== seq || hostIdRef.current !== hostId) return
        setHostState({
          hostId,
          status: 'ready',
          roles: result.roles,
          rolesDir: result.rolesDir,
          ...(result.occupiedSlugs ? { occupiedSlugs: result.occupiedSlugs } : {}),
          error: null,
        })
        setActionError(null)
        setDeleteTarget((prev) => (prev?.hostId === hostId ? prev : null))
      } catch (err: unknown) {
        if (loadSeqRef.current !== seq || hostIdRef.current !== hostId) return
        setHostState({
          hostId,
          status: 'error',
          roles: [],
          rolesDir: null,
          error: errorMessage(err),
        })
        setActionError(null)
        setDeleteTarget(null)
      }
    },
    [hostId, request],
  )

  useEffect(() => {
    hostIdRef.current = hostId
    const seq = ++loadSeqRef.current
    if (!active) return
    let alive = true
    void request('roles.listEditable', undefined)
      .then((result) => {
        if (!alive || loadSeqRef.current !== seq || hostIdRef.current !== hostId) return
        setHostState({
          hostId,
          status: 'ready',
          roles: result.roles,
          rolesDir: result.rolesDir,
          ...(result.occupiedSlugs ? { occupiedSlugs: result.occupiedSlugs } : {}),
          error: null,
        })
        setActionError(null)
        setDeleteTarget((prev) => (prev?.hostId === hostId ? prev : null))
      })
      .catch((err: unknown) => {
        if (!alive || loadSeqRef.current !== seq || hostIdRef.current !== hostId) return
        setHostState({
          hostId,
          status: 'error',
          roles: [],
          rolesDir: null,
          error: errorMessage(err),
        })
        setActionError(null)
        setDeleteTarget(null)
      })
    return () => {
      alive = false
      loadSeqRef.current += 1
    }
  }, [active, hostId, request])

  const handleConfirmDelete = async () => {
    if (!activeDeleteTarget || deleting) return
    const target = activeDeleteTarget
    const targetHostId = hostId
    setDeleting(true)
    setActionError(null)
    try {
      await request('roles.delete', { slug: target.slug })
      if (hostIdRef.current !== targetHostId) return
      setDeleteTarget(null)
      await refresh()
      await Promise.allSettled([
        loadKettuRoles(targetHostId),
        scope.useMarketplaceStore.getState().loadCommandsAndRoles(),
      ])
      if (hostIdRef.current === targetHostId) toast(t('roles.toast.deleted'))
    } catch (err: unknown) {
      if (hostIdRef.current !== targetHostId) return
      setActionError({ hostId: targetHostId, message: errorMessage(err) })
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  const officialLabel = t('agents.modelProviders.officialDefault')
  const metaLabels = {
    followCurrent: t('roles.followCurrent'),
    needsSkills: (items: string) => t('roles.needsSkills', { items }),
    needsMcp: (items: string) => t('roles.needsMcp', { items }),
    levelName,
    modelLine: (model: NamedModel, effort: string | null) => namedModelLine(line, model, effort),
    namedModel: (agent: string | undefined, model: string | undefined) =>
      resolveRoleModel(agent, model, {
        options,
        providers,
        configs,
        agentsById,
        officialLabel,
      }),
  }
  const userRoles = roles.filter((r) => r.origin.kind === 'user')
  const marketRoles = roles.filter((r) => r.origin.kind === 'marketplace')
  const pluginRoles = roles.filter((r) => r.origin.kind === 'plugin')

  const handlePublishUserRole = async (role: EditableKettuRole) => {
    try {
      const res = await preparePublishUserRole(hostId, role.slug)
      if (res.warnings.length > 0) {
        toast(t('roles.publishWarnings'), undefined, {
          tone: 'warning',
          description: res.warnings[0],
        })
      }
      closeSettings()
      openPublishFolder({ path: res.folder, draftId: null })
    } catch (err: unknown) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    }
  }

  const handleToggleMarketRole = async (listingId: string, enabled: boolean) => {
    try {
      await setMarketRoleEnabled(hostId, listingId, enabled)
      await refresh()
    } catch (err: unknown) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    }
  }

  const handleUninstallMarketRole = async (listingId: string) => {
    try {
      await uninstallMarketRole(hostId, listingId)
      await refresh()
      toast(t('roles.toast.uninstalled'))
    } catch (err: unknown) {
      toast(errorMessage(err), undefined, { tone: 'warning' })
    }
  }

  const hero = (
    <div className="kro-head">
      <PageHeader id="settings-roles" title={t('sections.roles')}>
        {t('pages.roles', onHost)}
      </PageHeader>
      <div className="kro-head__actions">
        <SetButton
          variant="secondary"
          icon={<Icon icon={Store01Icon} size={14} />}
          onClick={() => {
            closeSettings()
            openMarketplace({ tab: 'templates' })
          }}
        >
          {t('roles.actions.getFromMarketplace')}
        </SetButton>
        {!isWeb && hostId === null && rolesDir && (
          <SetButton
            variant="secondary"
            icon={<Icon icon={Folder01Icon} size={14} />}
            onClick={() => void scope.api.showItem(rolesDir)}
          >
            {t('roles.actions.openFolder')}
          </SetButton>
        )}
        <SetButton
          variant="primary"
          disabled={loading || unavailable}
          icon={<Icon icon={Add01Icon} size={14} />}
          onClick={() => openSettingsItem('roles', ROLE_EDITOR_ITEM_NEW)}
        >
          {t('roles.actions.new')}
        </SetButton>
      </div>
    </div>
  )

  const base: Pick<SectionDef, 'id' | 'title' | 'description' | 'icon' | 'hero' | 'itemPage'> = {
    id: 'roles',
    title: t('sections.roles'),
    description: t('pages.roles', onHost),
    icon: UserStar01Icon,
    hero,
    itemPage: (item: string) => (
      <RoleEditorPage
        key={hostId ?? 'local'}
        item={item}
        roles={roles}
        occupiedSlugs={view.occupiedSlugs}
        onChanged={refresh}
      />
    ),
  }

  const confirmDialog = (
    <AlertDialog
      protected
      surface="confirm"
      open={activeDeleteTarget !== null}
      onOpenChange={(open) => {
        if (!open) setDeleteTarget(null)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('roles.deleteConfirm.title', { title: activeDeleteTarget?.title ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>{t('roles.deleteConfirm.description')}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleting}
            onClick={() => void handleConfirmDelete()}
          >
            {t('roles.deleteConfirm.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  if (loading || unavailable) {
    return {
      ...base,
      rows: [
        { id: 'roles-custom', setting: 'agents.user-roles', searchOnly: true, render: () => null },
      ],
      footer: (
        <>
          {loading ? (
            <PendingCard label={t('sections.roles')} />
          ) : (
            <Notice
              variant="error"
              className="k-pending"
              title={loadError}
              action={
                <SetButton
                  icon={<Icon icon={RefreshIcon} size={14} />}
                  onClick={() => void refresh(true)}
                >
                  {t('common:actions.retry')}
                </SetButton>
              }
            />
          )}
          {confirmDialog}
        </>
      ),
    }
  }

  const customGroup: GroupDef = {
    id: 'roles-custom',
    label: t('roles.groups.custom'),
    count: userRoles.length,
    description: t('roles.custom.description'),
  }
  const marketGroup: GroupDef = {
    id: 'roles-marketplace',
    label: t('roles.groups.marketplace'),
    count: marketRoles.length,
    description: t('roles.marketplace.description'),
  }
  const pluginGroup: GroupDef = {
    id: 'roles-plugins',
    label: t('roles.groups.plugins'),
    count: pluginRoles.length,
    description: t('roles.plugins.description'),
  }

  const rows: RowDef[] = [
    {
      id: 'roles-custom',
      setting: 'agents.user-roles',
      group: customGroup,
      layout: 'custom',
      render: () =>
        userRoles.length === 0 ? (
          <div className="kro-empty">
            <EmptyRow title={t('roles.custom.empty')} />
            <div className="kro-empty__templates">
              <span className="kro-empty__tpl-label">{t('roles.custom.templates')}</span>
              {ROLE_STARTER_TEMPLATES.map((tpl) => (
                <SetButton
                  key={tpl.key}
                  variant="secondary"
                  size="md"
                  icon={<Icon icon={Add01Icon} size={14} />}
                  onClick={() => openSettingsItem('roles', roleTemplateItem(tpl.key))}
                >
                  {t(tpl.titleKey)}
                </SetButton>
              ))}
            </div>
          </div>
        ) : (
          <div className="kro-list">
            {userRoles.map((role) => (
              <div key={role.ref} className="k-row" data-item-row={roleEditItem(role.slug)}>
                <RowLine
                  text={
                    <Thing
                      mark={<Icon icon={UserStar01Icon} size={16} />}
                      name={
                        <>
                          <span className="k-name">{role.title}</span>
                          <MiddlePath as="code" path={role.slug} className="k-code" />
                        </>
                      }
                    >
                      {role.description && <ItemLine wrap>{role.description}</ItemLine>}
                      {renderRoleMetaPills(role, hostId, metaLabels)}
                    </Thing>
                  }
                >
                  <SetButton
                    variant="secondary"
                    size="md"
                    icon={<Icon icon={PencilEdit02Icon} size={14} />}
                    onClick={() => openSettingsItem('roles', roleEditItem(role.slug))}
                  >
                    {t('roles.actions.edit')}
                  </SetButton>
                  {!isWeb && hostId === null && role.file && <PlaceAction path={role.file} icon />}
                  <Dropdown
                    align="end"
                    items={[
                      {
                        label: t('roles.actions.publishToMarketplace'),
                        icon: Store01Icon,
                        onSelect: () => void handlePublishUserRole(role),
                      },
                      {
                        label: t('roles.actions.duplicate'),
                        icon: Copy01Icon,
                        onSelect: () => openSettingsItem('roles', roleCopyItem(role.ref)),
                      },
                      {
                        label: t('roles.actions.delete'),
                        icon: Delete02Icon,
                        danger: true,
                        divider: true,
                        onSelect: () => setDeleteTarget({ hostId, role }),
                      },
                    ]}
                    trigger={({ open, toggle }) => (
                      <SetButton
                        variant="ghost"
                        size="md"
                        aria-label={t('roles.actions.moreAria', { title: role.title })}
                        aria-haspopup="menu"
                        aria-expanded={open}
                        icon={<Icon icon={MoreHorizontalIcon} size={15} />}
                        onClick={toggle}
                      />
                    )}
                  />
                </RowLine>
              </div>
            ))}
          </div>
        ),
    },
    ...(marketRoles.length > 0
      ? [
          {
            id: 'roles-marketplace',
            setting: 'roles.marketplace' as const,
            group: marketGroup,
            layout: 'custom' as const,
            render: () => (
              <div className="kro-list">
                {marketRoles.map((role) => {
                  const text = roleText(role, i18n.language)
                  const origin = role.origin.kind === 'marketplace' ? role.origin : null
                  return (
                    <div key={role.ref} className="k-row" data-item-row={roleCopyItem(role.ref)}>
                      <RowLine
                        text={
                          <Thing
                            mark={<Icon icon={UserStar01Icon} size={16} />}
                            name={
                              <>
                                <span className="k-name">{text.name}</span>
                                {origin && (
                                  <Pill>
                                    @{origin.handle} · v{origin.version}
                                  </Pill>
                                )}
                                <MiddlePath as="code" path={role.ref} className="k-code" />
                              </>
                            }
                          >
                            {text.description && <ItemLine wrap>{text.description}</ItemLine>}
                            {renderRoleMetaPills(role, hostId, metaLabels)}
                          </Thing>
                        }
                      >
                        {origin && (
                          <SettingSwitch
                            label={text.name}
                            checked={role.enabled !== false}
                            onChange={(next) => void handleToggleMarketRole(origin.listingId, next)}
                          />
                        )}
                        <Dropdown
                          align="end"
                          items={[
                            ...(origin && origin.handle !== 'local'
                              ? [
                                  {
                                    label: t('roles.actions.viewInMarketplace'),
                                    icon: Store01Icon,
                                    onSelect: () => {
                                      closeSettings()
                                      openMarketplace({
                                        item: itemKey({ kind: 'community', id: origin.listingId }),
                                        tab: 'templates',
                                      })
                                    },
                                  },
                                ]
                              : []),
                            {
                              label: t('roles.actions.copyAsCustom'),
                              icon: Copy01Icon,
                              onSelect: () => openSettingsItem('roles', roleCopyItem(role.ref)),
                            },
                            ...(origin
                              ? [
                                  {
                                    label: t('roles.actions.uninstall'),
                                    icon: Delete02Icon,
                                    danger: true,
                                    divider: true,
                                    onSelect: () =>
                                      void handleUninstallMarketRole(origin.listingId),
                                  },
                                ]
                              : []),
                          ]}
                          trigger={({ open, toggle }) => (
                            <SetButton
                              variant="ghost"
                              size="md"
                              aria-label={t('roles.actions.moreAria', { title: text.name })}
                              aria-haspopup="menu"
                              aria-expanded={open}
                              icon={<Icon icon={MoreHorizontalIcon} size={15} />}
                              onClick={toggle}
                            />
                          )}
                        />
                      </RowLine>
                    </div>
                  )
                })}
              </div>
            ),
          },
        ]
      : []),
    {
      id: 'roles-plugins',
      setting: 'roles.plugins',
      group: pluginGroup,
      layout: 'custom',
      render: () =>
        pluginRoles.length === 0 ? (
          <EmptyRow title={t('roles.plugins.empty')} />
        ) : (
          <div className="kro-list">
            {pluginRoles.map((role) => (
              <div key={role.ref} className="k-row" data-item-row={roleCopyItem(role.ref)}>
                <RowLine
                  text={
                    <Thing
                      mark={<Icon icon={UserStar01Icon} size={16} />}
                      name={
                        <>
                          <span className="k-name">{role.title}</span>
                          {role.origin.kind === 'plugin' && <Pill>{role.origin.title}</Pill>}
                          <MiddlePath as="code" path={role.ref} className="k-code" />
                        </>
                      }
                    >
                      {role.description && <ItemLine wrap>{role.description}</ItemLine>}
                      {renderRoleMetaPills(role, hostId, metaLabels)}
                    </Thing>
                  }
                >
                  <SetButton
                    variant="secondary"
                    size="md"
                    icon={<Icon icon={Copy01Icon} size={14} />}
                    onClick={() => openSettingsItem('roles', roleCopyItem(role.ref))}
                  >
                    {t('roles.actions.copyAsCustom')}
                  </SetButton>
                </RowLine>
              </div>
            ))}
          </div>
        ),
    },
  ]

  return {
    ...base,
    rows,
    footer: (
      <>
        <ControlError error={error} wrap />
        {confirmDialog}
      </>
    ),
  }
}
