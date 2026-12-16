// Settings › Roles host section: manage custom roles (`marketplace/roles/*.md`) and copy plugin roles.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Add01Icon,
  Copy01Icon,
  Delete02Icon,
  Folder01Icon,
  PencilEdit02Icon,
  RefreshIcon,
  UserStar01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { EditableKettuRole } from '@shared/agent-host'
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
import { useHostContext } from '@renderer/lib/host-features'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadKettuRoles } from '@renderer/stores/kettu-roles'
import { openSettingsItem, useViewStore } from '@renderer/stores/view'
import { CONFIRM, ControlError, SetButton } from '../controls'
import type { GroupDef, RowDef, SectionDef } from '../model'
import { PlaceAction } from '../places'
import { Notice, PendingCard } from '../rows'
import { RoleEditorPage } from './role-editor'
import {
  ROLE_EDITOR_ITEM_NEW,
  ROLE_STARTER_TEMPLATES,
  roleCopyItem,
  roleEditItem,
  roleTemplateItem,
} from './role-templates'
import './roles.css'

function renderRoleMetaPills(
  role: EditableKettuRole,
  hostId: string | null,
  labels: {
    followCurrent: string
    needsSkills: (items: string) => string
    needsMcp: (items: string) => string
  },
) {
  const { agent, model, effort } = role.suggests
  const agentLabel = agent ? agentName(agent as Parameters<typeof agentName>[0], hostId) : null
  const configParts = [agentLabel || agent, model, effort].filter(Boolean)
  return (
    <div className="kro-row__meta">
      <span className={configParts.length > 0 ? 'kro-pill' : 'kro-pill kro-pill--muted'}>
        {configParts.length > 0 ? configParts.join(' · ') : labels.followCurrent}
      </span>
      {role.needs.skills.length > 0 && (
        <span className="kro-pill">{labels.needsSkills(role.needs.skills.join(', '))}</span>
      )}
      {role.needs.mcp.length > 0 && (
        <span className="kro-pill">{labels.needsMcp(role.needs.mcp.join(', '))}</span>
      )}
    </div>
  )
}

export type RolesHostState =
  | {
      hostId: string | null
      status: 'ready'
      roles: EditableKettuRole[]
      rolesDir: string | null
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
      ? { status: 'ready', roles: state.roles, rolesDir: state.rolesDir, error: null }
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
  const { t } = useTranslation(['settings', 'common'])
  const onHost = useHostContext()
  const scope = useHostScope()
  const { hostId, request } = scope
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

  const metaLabels = {
    followCurrent: t('roles.followCurrent'),
    needsSkills: (items: string) => t('roles.needsSkills', { items }),
    needsMcp: (items: string) => t('roles.needsMcp', { items }),
  }
  const userRoles = roles.filter((r) => r.origin.kind === 'user')
  const pluginRoles = roles.filter((r) => r.origin.kind === 'plugin')

  const hero = (
    <header className="kro-head">
      <div className="kro-head__row">
        <h1 className="ui-as-page-title">{t('sections.roles')}</h1>
        <span className="kro-head__end">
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
        </span>
      </div>
      <p className="kro-head__sub">{t('pages.roles', onHost)}</p>
    </header>
  )

  const base: Pick<SectionDef, 'id' | 'title' | 'description' | 'icon' | 'hero' | 'itemPage'> = {
    id: 'roles',
    title: t('sections.roles'),
    description: t('pages.roles', onHost),
    icon: UserStar01Icon,
    hero,
    itemPage: (item: string) => (
      <RoleEditorPage key={hostId ?? 'local'} item={item} roles={roles} onChanged={refresh} />
    ),
  }

  const confirmDialog = (
    <AlertDialog
      open={activeDeleteTarget !== null}
      onOpenChange={(open) => {
        if (!open) setDeleteTarget(null)
      }}
    >
      <AlertDialogContent className={CONFIRM}>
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
            <p className="kro-empty__text">{t('roles.custom.empty')}</p>
            <div className="kro-empty__templates">
              <span className="kro-empty__tpl-label">{t('roles.custom.templates')}</span>
              {ROLE_STARTER_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.key}
                  type="button"
                  className="kro-tpl-btn"
                  onClick={() => openSettingsItem('roles', roleTemplateItem(tpl.key))}
                >
                  <Icon icon={Add01Icon} size={12} />
                  <span>{t(tpl.titleKey)}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="kro-list">
            {userRoles.map((role) => (
              <div key={role.ref} className="kro-row" data-item-row={roleEditItem(role.slug)}>
                <div className="kro-row__main">
                  <span className="kro-row__icon" aria-hidden="true">
                    <Icon icon={UserStar01Icon} size={16} />
                  </span>
                  <div className="kro-row__body">
                    <div className="kro-row__title-line">
                      <span className="kro-row__title">{role.title}</span>
                      <code className="kro-row__slug">{role.slug}</code>
                    </div>
                    {role.description && <p className="kro-row__desc">{role.description}</p>}
                    {renderRoleMetaPills(role, hostId, metaLabels)}
                  </div>
                </div>
                <div className="kro-row__actions">
                  <SetButton
                    variant="secondary"
                    size="sm"
                    icon={<Icon icon={PencilEdit02Icon} size={13} />}
                    onClick={() => openSettingsItem('roles', roleEditItem(role.slug))}
                  >
                    {t('roles.actions.edit')}
                  </SetButton>
                  {!isWeb && hostId === null && role.file && <PlaceAction path={role.file} icon />}
                  <SetButton
                    variant="ghost"
                    size="sm"
                    aria-label={t('roles.actions.deleteAria', { title: role.title })}
                    icon={<Icon icon={Delete02Icon} size={14} />}
                    onClick={() => setDeleteTarget({ hostId, role })}
                  />
                </div>
              </div>
            ))}
          </div>
        ),
    },
    {
      id: 'roles-plugins',
      setting: 'roles.plugins',
      group: pluginGroup,
      layout: 'custom',
      render: () =>
        pluginRoles.length === 0 ? (
          <div className="kro-quiet-empty">{t('roles.plugins.empty')}</div>
        ) : (
          <div className="kro-list">
            {pluginRoles.map((role) => (
              <div key={role.ref} className="kro-row" data-item-row={roleCopyItem(role.ref)}>
                <div className="kro-row__main">
                  <span className="kro-row__icon kro-row__icon--plugin" aria-hidden="true">
                    <Icon icon={UserStar01Icon} size={16} />
                  </span>
                  <div className="kro-row__body">
                    <div className="kro-row__title-line">
                      <span className="kro-row__title">{role.title}</span>
                      {role.origin.kind === 'plugin' && (
                        <span className="kro-row__origin">{role.origin.title}</span>
                      )}
                      <code className="kro-row__slug">{role.ref}</code>
                    </div>
                    {role.description && <p className="kro-row__desc">{role.description}</p>}
                    {renderRoleMetaPills(role, hostId, metaLabels)}
                  </div>
                </div>
                <div className="kro-row__actions">
                  <SetButton
                    variant="secondary"
                    size="sm"
                    icon={<Icon icon={Copy01Icon} size={13} />}
                    onClick={() => openSettingsItem('roles', roleCopyItem(role.ref))}
                  >
                    {t('roles.actions.copyAsCustom')}
                  </SetButton>
                </div>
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
