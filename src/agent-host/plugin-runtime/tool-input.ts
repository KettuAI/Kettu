// What the checks of a plugin's tool call read its arguments with.

export type ToolInput = Readonly<Record<string, unknown>>

/** The objects of a list a tool takes; the tool itself refuses anything else in it. */
export function entries(value: unknown): ToolInput[] {
  return Array.isArray(value)
    ? value.filter((item): item is ToolInput => typeof item === 'object' && item !== null)
    : []
}

export function need(permissions: readonly string[], permission: string, what: string): void {
  if (permissions.includes(permission)) return
  throw new Error(`${what} needs the permission "${permission}", which this plugin does not have`)
}
