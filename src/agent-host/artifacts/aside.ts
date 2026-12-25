// Which of Kettu's own tools a side chat that only looks may call. Its list names them all, since
// that is the start of the prompt its session's cache holds; the others are refused when called.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { GUIDE_TOOL } from '../guide/guide'
import { SKILL_TOOL_NAMES } from '../marketplace/skill-tools'
import { SUGGEST_TOOL } from '../next-message'
import { PLAN_TOOL } from '../plan-tool'
import { SIDE_STOPPED } from '../sessions/side-gate'
import { FIND_TOOL } from '../tool-gateway'

/** Those that change nothing beside the ones that say so: they only plan or explain. */
const LOOKING_TOOLS: ReadonlySet<string> = new Set([
  PLAN_TOOL,
  SUGGEST_TOOL,
  GUIDE_TOOL,
  FIND_TOOL,
  ...SKILL_TOOL_NAMES,
])

/** What a side chat that only looks gets for a tool that does more; null to go on. */
export function refusedAside(name: string, tools: readonly Tool[]): CallToolResult | null {
  if (LOOKING_TOOLS.has(name)) return null
  if (tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint === true) return null
  return { content: [{ type: 'text', text: SIDE_STOPPED }], isError: true }
}
