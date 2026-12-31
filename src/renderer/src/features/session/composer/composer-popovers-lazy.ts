import { lazyPart, lazySoon } from '@renderer/components/lazy-part'

export const HostFilePickerDialog = lazySoon(() =>
  import('./host-file-picker-dialog').then((module) => ({ default: module.HostFilePickerDialog })),
)

export const HostFolderDialog = lazySoon(() =>
  import('@renderer/features/session/new-session/host-folder-dialog').then((module) => ({
    default: module.HostFolderDialog,
  })),
)

export const GitHubRefFooter = lazyPart(() =>
  import('./github-ref-popover').then((m) => ({ default: m.GitHubRefFooter })),
)
export const GitHubRefHeading = lazyPart(() =>
  import('./github-ref-popover').then((m) => ({ default: m.GitHubRefHeading })),
)
export const GitHubRefItem = lazyPart(() =>
  import('./github-ref-popover').then((m) => ({ default: m.GitHubRefItem })),
)

export const BrowseHostsMentionItem = lazyPart(() =>
  import('./mention-hosts').then((m) => ({ default: m.BrowseHostsMentionItem })),
)
export const HostBrowseHeader = lazyPart(() =>
  import('./mention-hosts').then((m) => ({ default: m.HostBrowseHeader })),
)
export const HostMentionItem = lazyPart(() =>
  import('./mention-hosts').then((m) => ({ default: m.HostMentionItem })),
)

export const ArtifactBrowseHeader = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.ArtifactBrowseHeader })),
)
export const ArtifactMentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.ArtifactMentionItem })),
)
export const AssignModelEntryItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.AssignModelEntryItem })),
)
export const BrowseArtifactsMentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.BrowseArtifactsMentionItem })),
)
export const BrowseFilesMentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.BrowseFilesMentionItem })),
)
export const BrowseSessionsMentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.BrowseSessionsMentionItem })),
)
export const BrowserTabMentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.BrowserTabMentionItem })),
)
export const MentionDivider = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.MentionDivider })),
)
export const MentionFooter = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.MentionFooter })),
)
export const MentionHeading = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.MentionHeading })),
)
export const MentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.MentionItem })),
)
export const ModelCandidateMentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.ModelCandidateMentionItem })),
)
export const PluginGroupHeading = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.PluginGroupHeading })),
)
export const PluginGroupNote = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.PluginGroupNote })),
)
export const PluginItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.PluginItem })),
)
export const ProjectSessionMentionItem = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.ProjectSessionMentionItem })),
)
export const SessionBrowseHeader = lazyPart(() =>
  import('./mention-popover').then((m) => ({ default: m.SessionBrowseHeader })),
)
