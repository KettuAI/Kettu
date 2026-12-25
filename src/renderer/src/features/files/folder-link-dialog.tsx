// Says where a link out of the project leads, and adds that folder to the project the way the
// project's settings do.

import { useState } from 'react'
import { Folder01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isLinkChangedError } from '@shared/files'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogList, DialogListItem, DialogSub } from '@renderer/components/ui/dialog-parts'
import { validateAdditionalFolder } from '@renderer/features/project-settings/folders-model'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { revealFolder } from '@renderer/stores/files'
import {
  explainFolderLink,
  useFolderLinkStore,
  type FolderLinkAsk,
} from '@renderer/stores/folder-link'
import { useResolvedHostLabel } from '@renderer/stores/hosts'
import {
  findProjectForPath,
  projectFolders,
  projectOwnsPath,
  useProjectsStore,
} from '@renderer/stores/projects'
import { nameOf } from './paths'

const close = () => useFolderLinkStore.setState({ ask: null })

/** Mounted once for the window. */
export function FolderLinkDialog() {
  const ask = useFolderLinkStore((s) => s.ask)
  // What it showed stays while it closes.
  const [shown, setShown] = useState(ask)
  if (ask && ask !== shown) setShown(ask)
  return (
    <Dialog open={ask !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent size="confirm" showCloseButton={false}>
        {shown && (
          <FolderLinkCard
            key={`${shown.root}\0${shown.link.path}\0${shown.link.target}`}
            ask={shown}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function FolderLinkCard({ ask }: { ask: FolderLinkAsk }) {
  const { t } = useTranslation(['files', 'common'])
  const { projectPath, root, link, changed } = ask
  const { add, target } = link
  const hostId = hostOfPath(root)
  const hostName = useResolvedHostLabel(hostId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sharing = useProjectsStore(
    (s) => s.projects.find((p) => projectOwnsPath(p, onHost(hostId, target)))?.name,
  )

  const show = (folder: string) => {
    close()
    revealFolder(projectPath, '', {
      fromPanel: true,
      root: hostId === null ? folder : onHost(hostId, folder),
    })
  }

  const addFolder = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const { projects, update } = useProjectsStore.getState()
      const project = findProjectForPath(projects, root)
      if (!project) throw new Error(t('folderLink.noProject'))
      const folders = projectFolders(project)
      const check = validateAdditionalFolder(target, project, folders)
      if (!check.ok) throw new Error(t('folderLink.unavailable'))
      await update(project.path, {
        folders: [...folders, check.path],
        folderLink: { projectPath: root, path: link.path, target },
      })
      show(target)
    } catch (failure) {
      if (isLinkChangedError(failure)) {
        if (!(await explainFolderLink(projectPath, root, link.path, true))) {
          setError(errorMessage(failure))
        }
      } else {
        setError(errorMessage(failure))
      }
    } finally {
      setBusy(false)
    }
  }

  const note =
    add.state === 'added'
      ? t('folderLink.added')
      : add.state === 'other-project'
        ? t('folderLink.otherProject', { name: add.name })
        : add.state === 'restricted'
          ? t('folderLink.restricted')
          : add.state === 'no-project'
            ? t('folderLink.noProject')
            : sharing
              ? t('folderLink.addHintShared', { name: sharing })
              : t('folderLink.addHint')

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('folderLink.title', { name: nameOf(link.path) })}</DialogTitle>
        <DialogDescription>
          {changed
            ? t('folderLink.changed')
            : hostId !== null
              ? t('folderLink.descriptionHost', { host: hostName })
              : t('folderLink.description')}
        </DialogDescription>
      </DialogHeader>
      <DialogList>
        <DialogListItem icon={Folder01Icon} mono className="[&>span]:whitespace-normal">
          <span dir="ltr" data-selectable="" data-link-target="" className="break-all">
            {target}
          </span>
        </DialogListItem>
      </DialogList>
      <DialogSub>{note}</DialogSub>
      {error && (
        <p role="alert" className="m-0 text-small wrap-anywhere text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button size="md" variant="outline" disabled={busy} onClick={close}>
          {add.state === 'ok' ? t('common:actions.cancel') : t('common:actions.close')}
        </Button>
        {add.state === 'ok' && (
          <Button size="md" disabled={busy} onClick={() => void addFolder()}>
            {t('folderLink.add')}
          </Button>
        )}
        {add.state === 'added' && (
          <Button size="md" onClick={() => show(add.within)}>
            {t('folderLink.show')}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
