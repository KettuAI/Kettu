// Pure helpers for selecting, then removing, the last visible composer attachment on empty-box Backspace
// and checking composer attachment capacity before restoring queued attachments.

import { ATTACHMENT_LIMIT } from './attachments'

export interface KeyedAttachment {
  key: string
}

export interface BackspaceAttachmentKey {
  key: string
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

export interface EmptyBackspaceAttachmentInput<T extends KeyedAttachment> {
  event: BackspaceAttachmentKey
  text: string
  /** Current editor selection when available; must be collapsed at offset 0. */
  selection?: { from: number; to: number } | null
  disabled?: boolean
  /** True when any completion list, picker, or modal dialog owned by the prompt box is open. */
  popoverOpen: boolean
  /** True while an IME composition session is active, supplementing `event.isComposing`. */
  composing?: boolean
  attachments: readonly T[]
  /** Keys represented by inline chips in the text, which are omitted from the attachment tray. */
  hidden?: ReadonlySet<string>
}

/** Returns the last attachment visible in the tray, skipping inline-chip-backed hidden keys. */
export function lastVisibleComposerAttachment<T extends KeyedAttachment>(
  attachments: readonly T[],
  hidden?: ReadonlySet<string>,
): T | null {
  for (let i = attachments.length - 1; i >= 0; i--) {
    const item = attachments[i]!
    if (!hidden?.has(item.key)) return item
  }
  return null
}

/**
 * Picks the last visible attachment a Backspace in an empty prompt box is about, or returns null
 * when the key must not touch an attachment.
 */
export function resolveEmptyBackspaceAttachment<T extends KeyedAttachment>({
  event,
  text,
  selection = null,
  disabled = false,
  popoverOpen,
  composing = false,
  attachments,
  hidden,
}: EmptyBackspaceAttachmentInput<T>): T | null {
  if (disabled) return null
  if (event.key !== 'Backspace') return null
  // Ignore key-repeat events so holding Backspace to clear text stops cleanly before attachments.
  if (event.repeat) return null
  if (composing || event.isComposing || event.keyCode === 229) return null
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null
  if (popoverOpen) return null
  if (text.length !== 0) return null
  if (selection !== null && (selection.from !== 0 || selection.to !== 0)) return null
  return lastVisibleComposerAttachment(attachments, hidden)
}

export type BackspaceAttachmentStep<T> =
  /** The first press selects the attachment; a second one on it removes it. */
  | { kind: 'select' | 'remove'; attachment: T }
  /** A held key's repeats, which neither remove an attachment nor drop the selection. */
  | { kind: 'hold' }
  /** Any other key, which drops the selection and does what it always does. */
  | { kind: 'clear' }

/** What a key pressed in the prompt box does to its attachments, `selected` being the picked one. */
export function backspaceAttachmentStep<T extends KeyedAttachment>(
  input: EmptyBackspaceAttachmentInput<T> & { selected: string | null },
): BackspaceAttachmentStep<T> {
  const { event, selected } = input
  if (selected !== null && event.key === 'Backspace' && event.repeat) return { kind: 'hold' }
  const attachment = resolveEmptyBackspaceAttachment(input)
  if (!attachment) return { kind: 'clear' }
  return { kind: attachment.key === selected ? 'remove' : 'select', attachment }
}

/**
 * Lets one press of Backspace or Delete in the attachment row remove one attachment, however long
 * it is held. Removing moves the focus, to the next attachment or to the text, so the repeats of
 * that press are held off wherever they arrive.
 */
export class AttachmentRemovalKey {
  private held: string | null = null

  /** What a key does in the row: `hold` for a repeat, null for a key that removes nothing. */
  press(event: Pick<BackspaceAttachmentKey, 'key' | 'repeat'>): 'remove' | 'hold' | null {
    if (event.key !== 'Backspace' && event.key !== 'Delete') return null
    if (event.repeat) return 'hold'
    this.held = event.key
    return 'remove'
  }

  /** Whether a key that reached the text is still the press that removed an attachment. */
  holds(event: Pick<BackspaceAttachmentKey, 'key' | 'repeat'>): boolean {
    if (!event.repeat) this.held = null
    return this.held !== null && this.held === event.key
  }
}

/** Puts a removed item back at its old place, or at the end of a list that got shorter since. */
export function putBackAt<T extends KeyedAttachment>(
  items: readonly T[],
  item: T,
  index: number,
): T[] {
  if (items.some((other) => other.key === item.key)) return [...items]
  const at = Math.min(Math.max(0, index), items.length)
  return [...items.slice(0, at), item, ...items.slice(at)]
}

const HOST_PATH_PREFIX = 'kettu-host:'
const HOST_PATH_QUALIFIED = /^kettu-host:([0-9a-f]{32}):([\s\S]+)$/

export type RemoteHostPathResult =
  { ok: true; path: string } | { ok: false; reason: 'empty' | 'host_mismatch' }

export type RemoteFolderPathResult = RemoteHostPathResult

/**
 * Enforces the cross-host path boundary before attaching an existing file or folder on a remote
 * (or web-connected) host:
 * - When `targetHostId` is a remote host id (desktop controlling a paired host), `rawPath` MUST
 *   carry that exact `kettu-host:<hostId>:` qualifier; local unqualified paths and other hosts'
 *   paths are rejected so controlling-device paths can never leak to a remote session.
 * - When `targetHostId` is null (web client talking to its connected host), `rawPath` MUST be
 *   an unqualified non-empty host path.
 */
export function resolveRemoteHostAttachmentPath(
  rawPath: string,
  targetHostId: string | null,
): RemoteHostPathResult {
  if (rawPath.trim().length === 0) return { ok: false, reason: 'empty' }
  if (rawPath.startsWith(HOST_PATH_PREFIX)) {
    const match = HOST_PATH_QUALIFIED.exec(rawPath)
    if (!match) return { ok: false, reason: 'host_mismatch' }
    const [, pathHostId, unqualified] = match
    if (targetHostId === null || pathHostId !== targetHostId) {
      return { ok: false, reason: 'host_mismatch' }
    }
    if (unqualified!.trim().length === 0) return { ok: false, reason: 'empty' }
    return { ok: true, path: unqualified! }
  }
  if (targetHostId !== null) return { ok: false, reason: 'host_mismatch' }
  return { ok: true, path: rawPath }
}

/** Enforces the cross-host folder boundary before attaching a remote (or web-connected) host folder. */
export function resolveRemoteFolderAttachmentPath(
  folderPath: string,
  targetHostId: string | null,
): RemoteFolderPathResult {
  return resolveRemoteHostAttachmentPath(folderPath, targetHostId)
}

/** Enforces the cross-host file boundary before attaching a remote (or web-connected) host file. */
export function resolveRemoteFileAttachmentPath(
  filePath: string,
  targetHostId: string | null,
): RemoteHostPathResult {
  return resolveRemoteHostAttachmentPath(filePath, targetHostId)
}

const ATTACHMENT_ADD_ACTION_IDS: ReadonlySet<string> = new Set([
  'files',
  'remote-files',
  'folder',
  'screenshot',
])

/**
 * Reports whether a composer `+` menu row creates a draft attachment (files, photos, folders, or
 * browser screenshots) rather than inserting text or a text-serialized reference.
 */
export function isAttachmentAddAction(id: string): boolean {
  return ATTACHMENT_ADD_ACTION_IDS.has(id)
}

/**
 * Removes attachment-creating rows (and any sections that become empty) from the composer `+` menu
 * when the current launch mode accepts text only.
 */
export function filterAddSectionsForAttachmentPolicy<
  TRow extends { id: string },
  TSection extends { rows: readonly TRow[] },
>(sections: readonly TSection[], attachmentsDisabled: boolean): TSection[] {
  if (!attachmentsDisabled) return [...sections]
  const filtered: TSection[] = []
  for (const section of sections) {
    const rows = section.rows.filter((row) => !isAttachmentAddAction(row.id))
    if (rows.length > 0) {
      filtered.push({ ...section, rows })
    }
  }
  return filtered
}

export interface ComposerPastePolicyInput {
  /** True when the active composer mode accepts text only and disallows file/image attachments. */
  attachmentsDisabled: boolean
  /** True when the desktop clipboard bridge accepted files copied from the OS file manager. */
  hasDiskFiles?: boolean
  /** True when clipboardData.files carries more than one file (e.g. multiple copied images). */
  hasMultipleFiles?: boolean
  /** True when clipboardData.files carries at least one non-image file (e.g. PDF, DOCX, folder). */
  hasNonImageFiles?: boolean
  /** True when pastedImages extracted image files to attach (excludes spreadsheet image+table). */
  hasPastedImages?: boolean
  /** True when clipboard carries Kettu's structured inline quote payload. */
  hasClipboardQuotes?: boolean
  /** True when plain text exceeds the long-paste attachment threshold. */
  hasLongText?: boolean
}

export type ComposerPasteAction =
  | 'attach-disk-files'
  | 'attach-images'
  | 'insert-quotes'
  | 'attach-long-text'
  | 'reject-attachments'
  | 'allow-text'

/**
 * Decides how a composer paste event is handled. In text-only mode, file and image pastes are
 * rejected instead of creating draft attachments, while long plain text and spreadsheet text
 * fall through as normal text paste.
 */
export function resolveComposerPasteAction({
  attachmentsDisabled,
  hasDiskFiles = false,
  hasMultipleFiles = false,
  hasNonImageFiles = false,
  hasPastedImages = false,
  hasClipboardQuotes = false,
  hasLongText = false,
}: ComposerPastePolicyInput): ComposerPasteAction {
  if (attachmentsDisabled) {
    if (hasDiskFiles || hasMultipleFiles || hasNonImageFiles || hasPastedImages) {
      return 'reject-attachments'
    }
    if (hasClipboardQuotes) return 'insert-quotes'
    return 'allow-text'
  }
  if (hasDiskFiles) return 'attach-disk-files'
  if (hasPastedImages) return 'attach-images'
  if (hasClipboardQuotes) return 'insert-quotes'
  if (hasLongText) return 'attach-long-text'
  return 'allow-text'
}

/**
 * Returns the attachment keys hidden from the tray because inline chips represent them, or
 * undefined in text-only mode so any carried-over draft attachments stay visible and removable.
 */
export function resolveVisibleAttachmentHiddenKeys(
  hidden: ReadonlySet<string> | undefined,
  attachmentsDisabled: boolean,
): ReadonlySet<string> | undefined {
  return attachmentsDisabled ? undefined : hidden
}

/**
 * Returns how many queued attachments would exceed `limit` when merged into a draft that already
 * holds `existingCount` attachments. Returns 0 when the queued message carries no attachments or
 * all of them fit within `limit`.
 */
export function queuedAttachmentOverflow(
  existingCount: number,
  incomingCount: number,
  limit = ATTACHMENT_LIMIT,
): number {
  if (incomingCount <= 0) return 0
  const safeExisting = Math.max(0, existingCount)
  const total = safeExisting + incomingCount
  return total > limit ? total - limit : 0
}
