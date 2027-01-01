import type { ComponentProps } from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { attachHostFiles, attachHostFolder } from './attachments'
import { HostFilePickerDialog, HostFolderDialog } from './composer-popovers-lazy'
import type { ArtifactPickerPopover as ArtifactPickerPopoverType } from './artifact-picker-popover'
import type { DelegateAgentPickerPopover as DelegateAgentPickerPopoverType } from './delegate-picker-popover'
import type {
  ModelAssignPopover as ModelAssignPopoverType,
  ModelChipModePopover as ModelChipModePopoverType,
} from './model-assign-picker'

const LazyModelAssignPopover = lazyPart(() =>
  import('./model-assign-picker').then((module) => ({ default: module.ModelAssignPopover })),
)

const LazyModelChipModePopover = lazyPart(() =>
  import('./model-assign-picker').then((module) => ({ default: module.ModelChipModePopover })),
)

const LazyArtifactPickerPopover = lazyPart(() =>
  import('./artifact-picker-popover').then((m) => ({ default: m.ArtifactPickerPopover })),
)

const LazyDelegateAgentPickerPopover = lazyPart(() =>
  import('./delegate-picker-popover').then((m) => ({ default: m.DelegateAgentPickerPopover })),
)

export function ModelAssignPopover(props: ComponentProps<typeof ModelAssignPopoverType>) {
  return (
    <PartBoundary>
      <LazyModelAssignPopover {...props} />
    </PartBoundary>
  )
}

export function ModelChipModePopover(props: ComponentProps<typeof ModelChipModePopoverType>) {
  return (
    <PartBoundary>
      <LazyModelChipModePopover {...props} />
    </PartBoundary>
  )
}

export function ArtifactPickerPopover(props: ComponentProps<typeof ArtifactPickerPopoverType>) {
  if (!props.open) return null
  return (
    <PartBoundary>
      <LazyArtifactPickerPopover {...props} />
    </PartBoundary>
  )
}

export function DelegateAgentPickerPopover(
  props: ComponentProps<typeof DelegateAgentPickerPopoverType>,
) {
  if (!props.open) return null
  return (
    <PartBoundary>
      <LazyDelegateAgentPickerPopover {...props} />
    </PartBoundary>
  )
}

export function HostAttachmentDialogs({
  draft,
  hostId,
  remoteHostName,
  initialRemoteFolder,
  initialRemoteFileFolder,
  maxSelect,
  remoteFolderPickerMounted,
  remoteFolderPickerOpen,
  setRemoteFolderPickerOpen,
  remoteFilePickerMounted,
  remoteFilePickerOpen,
  setRemoteFilePickerOpen,
  onLimitError,
  onFocus,
}: {
  draft: string
  hostId: string | null
  remoteHostName: string | undefined
  initialRemoteFolder: string | undefined
  initialRemoteFileFolder: string | undefined
  maxSelect: number
  remoteFolderPickerMounted: boolean
  remoteFolderPickerOpen: boolean
  setRemoteFolderPickerOpen: (open: boolean) => void
  remoteFilePickerMounted: boolean
  remoteFilePickerOpen: boolean
  setRemoteFilePickerOpen: (open: boolean) => void
  onLimitError: (left: number) => void
  onFocus: () => void
}) {
  return (
    <>
      {remoteFolderPickerMounted && (
        <PartBoundary>
          <HostFolderDialog
            hostId={hostId}
            open={remoteFolderPickerOpen}
            onOpenChange={setRemoteFolderPickerOpen}
            pickOnly
            purpose="attach"
            initialFolder={initialRemoteFolder}
            onOpened={async (pickedPath) => {
              await attachHostFolder(draft, pickedPath, hostId, remoteHostName)
              setRemoteFolderPickerOpen(false)
              requestAnimationFrame(onFocus)
            }}
          />
        </PartBoundary>
      )}
      {remoteFilePickerMounted && (
        <PartBoundary>
          <HostFilePickerDialog
            hostId={hostId}
            open={remoteFilePickerOpen}
            onOpenChange={setRemoteFilePickerOpen}
            initialFolder={initialRemoteFileFolder}
            maxSelect={maxSelect}
            onAttach={(pickedFiles) => {
              const left = attachHostFiles(draft, pickedFiles, hostId, remoteHostName)
              onLimitError(left)
              setRemoteFilePickerOpen(false)
              requestAnimationFrame(onFocus)
            }}
          />
        </PartBoundary>
      )}
    </>
  )
}
