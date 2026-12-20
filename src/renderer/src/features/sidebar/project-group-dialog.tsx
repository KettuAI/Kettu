import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { Project, ProjectGroup } from '@shared/agent-host'
import {
  createProjectGroupFlow,
  MAX_PROJECT_GROUP_NAME,
  projectGroupCollapseKey,
  validateProjectGroupName,
  type CreateProjectGroupFlow,
} from '@shared/project-groups'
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { noProjectKey, useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'
import { dissolveGroupAndCleanup } from './project-group-actions'

/**
 * Dialog for creating a new sidebar project group on `hostId`, optionally moving `assignProject`
 * into the newly created group immediately.
 */
export function CreateProjectGroupDialog({
  hostId,
  assignProject,
  open,
  onOpenChange,
}: {
  hostId: string | null
  assignProject?: Project | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const assignProjectPath = assignProject?.path ?? null
  const sessionKey = open ? `${hostId ?? ''}\0${assignProjectPath ?? ''}` : null
  const [prevSessionKey, setPrevSessionKey] = useState(sessionKey)
  if (sessionKey !== prevSessionKey) {
    setPrevSessionKey(sessionKey)
    if (sessionKey !== null) {
      setName('')
      setError(null)
      setSaving(false)
    }
  }
  const inputRef = useRef<HTMLInputElement>(null)
  const flowRef = useRef<CreateProjectGroupFlow | null>(null)

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

  useEffect(() => {
    return () => {
      const active = flowRef.current
      flowRef.current = null
      if (active) void active.cancel()
    }
  }, [open, hostId, assignProjectPath])

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && saving) return
    if (!nextOpen) {
      const active = flowRef.current
      flowRef.current = null
      if (active) void active.cancel()
    }
    onOpenChange(nextOpen)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    const checked = validateProjectGroupName(name)
    if (!checked.ok) {
      setError(
        checked.reason === 'too_long'
          ? t('projectGroup.errorTooLong', { max: MAX_PROJECT_GROUP_NAME })
          : t('projectGroup.errorEmpty'),
      )
      return
    }
    setSaving(true)
    setError(null)
    const key = noProjectKey(hostId)
    const flow =
      flowRef.current ??
      createProjectGroupFlow({
        createGroup: (groupName) => useProjectsStore.getState().createGroup(hostId, groupName),
        renameGroup: (id, groupName) =>
          useProjectsStore.getState().renameGroup(hostId, id, groupName),
        deleteGroup: (id) => useProjectsStore.getState().deleteGroup(hostId, id),
        ...(assignProjectPath !== null
          ? {
              assignProject: (groupId) =>
                useProjectsStore.getState().update(assignProjectPath, { groupId }),
              groupExists: (id) => {
                const groups = useProjectsStore.getState().projectGroups[key]
                return groups ? groups.some((group) => group.id === id) : true
              },
              isGroupEmpty: (id) =>
                !useProjectsStore
                  .getState()
                  .projects.some(
                    (project) => hostOfPath(project.path) === hostId && project.groupId === id,
                  ),
            }
          : {}),
      })
    flowRef.current = flow
    try {
      const created = await flow.submit(checked.name)
      if (flowRef.current !== flow) return
      // Ensure the newly created group starts expanded.
      const collapseKey = projectGroupCollapseKey(hostId, created.id)
      if (useViewStore.getState().collapsedProjects[collapseKey]) {
        useViewStore.setState((state) => {
          const collapsedProjects = { ...state.collapsedProjects }
          delete collapsedProjects[collapseKey]
          return { collapsedProjects }
        })
      }
      flowRef.current = null
      setSaving(false)
      onOpenChange(false)
    } catch (err) {
      if (flowRef.current !== flow) return
      setError(errorMessage(err))
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={false}>
        <form onSubmit={(event) => void submit(event)} className="contents">
          <DialogHeader>
            <DialogTitle>{t('projectGroup.createTitle')}</DialogTitle>
            {assignProject && (
              <DialogDescription>
                {t('projectGroup.createAssignHint', { project: assignProject.name })}
              </DialogDescription>
            )}
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="project-group-name-input"
              className="text-hint font-medium text-(--shell-muted)"
            >
              {t('projectGroup.nameLabel')}
            </label>
            <Input
              id="project-group-name-input"
              ref={inputRef}
              value={name}
              maxLength={MAX_PROJECT_GROUP_NAME}
              aria-invalid={error !== null || undefined}
              placeholder={t('projectGroup.namePlaceholder')}
              onChange={(event) => {
                setName(event.target.value)
                if (error) setError(null)
              }}
            />
            {error && <p className="text-small text-danger">{error}</p>}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={saving}
              onClick={() => handleOpenChange(false)}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" size="md" disabled={saving || name.trim().length === 0}>
              {t('projectGroup.createConfirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Confirmation dialog before dissolving a non-empty project group. Explicitly reassures the user
 * that all projects and sessions stay untouched and simply move back to top-level.
 */
export function DissolveProjectGroupDialog({
  hostId,
  group,
  projectCount,
  open,
  onOpenChange,
}: {
  hostId: string | null
  group: ProjectGroup
  projectCount: number
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['sidebar', 'common'])

  const confirm = async () => {
    onOpenChange(false)
    await dissolveGroupAndCleanup(hostId, group)
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('projectGroup.dissolveTitle', { name: group.name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('projectGroup.dissolveBody', { count: projectCount })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => void confirm()}>
            {t('projectGroup.dissolveConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
