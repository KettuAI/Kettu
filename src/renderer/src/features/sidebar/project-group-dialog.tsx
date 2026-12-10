import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { Project, ProjectGroup } from '@shared/agent-host'
import {
  MAX_PROJECT_GROUP_NAME,
  projectGroupCollapseKey,
  validateProjectGroupName,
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
import { useProjectsStore } from '@renderer/stores/projects'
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
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setName('')
      setError(null)
      setSaving(false)
    }
  }
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [open])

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
    try {
      const store = useProjectsStore.getState()
      const created = await store.createGroup(hostId, checked.name)
      if (assignProject) {
        await store.update(assignProject.path, { groupId: created.id })
      }
      // Ensure the newly created group starts expanded.
      const collapseKey = projectGroupCollapseKey(hostId, created.id)
      if (useViewStore.getState().collapsedProjects[collapseKey]) {
        useViewStore.setState((state) => {
          const collapsedProjects = { ...state.collapsedProjects }
          delete collapsedProjects[collapseKey]
          return { collapsedProjects }
        })
      }
      onOpenChange(false)
    } catch (err) {
      setError(errorMessage(err))
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-3.5 px-5.5 sm:max-w-96">
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3.5">
          <DialogHeader>
            <DialogTitle>{t('projectGroup.createTitle')}</DialogTitle>
            {assignProject && (
              <DialogDescription className="text-small text-tertiary">
                {t('projectGroup.createAssignHint', { project: assignProject.name })}
              </DialogDescription>
            )}
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Input
              ref={inputRef}
              value={name}
              maxLength={MAX_PROJECT_GROUP_NAME}
              aria-label={t('projectGroup.nameLabel')}
              aria-invalid={error !== null || undefined}
              placeholder={t('projectGroup.namePlaceholder')}
              onChange={(event) => {
                setName(event.target.value)
                if (error) setError(null)
              }}
            />
            {error && <p className="text-small text-danger">{error}</p>}
          </div>
          <DialogFooter className="pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={saving || name.trim().length === 0}>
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
      <AlertDialogContent className="gap-3.5 px-5.5 data-[size=default]:sm:max-w-105">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('projectGroup.dissolveTitle', { name: group.name })}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogDescription className="text-small text-tertiary">
          {t('projectGroup.dissolveBody', { count: projectCount })}
        </AlertDialogDescription>
        <AlertDialogFooter className="pt-1">
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={() => void confirm()}>
            {t('projectGroup.dissolveConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
