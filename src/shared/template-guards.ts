// Zero-dependency runtime guards for Bot template and Role template extension entries.
// Kept separate from `bot-templates.ts` so lightweight entrypoints (such as the tray window)
// importing `thread.ts` never bundle the YAML parser.

/** Validates the `suggestedTools` field of an `ExtensionInstallPreview`. */
export function isTemplateSuggestedTools(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  const okList = (v: unknown) =>
    v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'))
  return okList(rec.skills) && okList(rec.mcp)
}

/** Validates template-specific `ExtensionRestore` variants (`remove_bot_template`, `uninstall_role`, `role_enabled`). */
export function isTemplateExtensionRestore(value: Record<string, unknown>): boolean {
  if (value.kind === 'remove_bot_template') return typeof value.templateId === 'string'
  if (value.kind === 'uninstall_role') return typeof value.roleId === 'string'
  if (value.kind === 'role_enabled') {
    return (
      typeof value.roleId === 'string' &&
      typeof value.from === 'boolean' &&
      typeof value.to === 'boolean'
    )
  }
  return false
}

/** Validates reply-card `ExtensionRestore` variants (`uninstall_card`, `card_enabled`). */
export function isCardExtensionRestore(value: Record<string, unknown>): boolean {
  if (value.kind === 'uninstall_card') {
    return (
      typeof value.cardRef === 'string' &&
      value.cardRef.length > 0 &&
      typeof value.installedAt === 'number' &&
      Number.isFinite(value.installedAt)
    )
  }
  if (value.kind === 'card_enabled') {
    return (
      typeof value.cardRef === 'string' &&
      value.cardRef.length > 0 &&
      typeof value.installedAt === 'number' &&
      Number.isFinite(value.installedAt) &&
      typeof value.from === 'boolean' &&
      typeof value.to === 'boolean'
    )
  }
  return false
}
