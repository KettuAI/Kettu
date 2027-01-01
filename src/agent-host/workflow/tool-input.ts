// How the workflow tools read their arguments and answer.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

type ErrorCode = 'invalid' | 'not_allowed' | 'not_found' | 'timeout' | 'cancelled'

export class WorkflowToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'WorkflowToolError'
  }
}

export function failure(error: WorkflowToolError): CallToolResult {
  return {
    content: [{ type: 'text', text: error.message }],
    structuredContent: { code: error.code, message: error.message },
    isError: true,
  }
}

export function objectOf(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new WorkflowToolError('invalid', 'The arguments must be an object.')
  }
  const extra = Object.keys(input).find((key) => !allowed.includes(key))
  if (extra !== undefined) throw new WorkflowToolError('invalid', `Unknown argument ${extra}.`)
  return input as Record<string, unknown>
}

export function text(o: Record<string, unknown>, key: string, max: number, required: boolean) {
  const value = o[key]
  if (value === undefined || value === null) {
    if (required) throw new WorkflowToolError('invalid', `${key} is required.`)
    return null
  }
  if (typeof value !== 'string') throw new WorkflowToolError('invalid', `${key} must be a string.`)
  if (value.length > max) throw new WorkflowToolError('invalid', `${key} is longer than ${max}.`)
  if (required && value.trim() === '') throw new WorkflowToolError('invalid', `${key} is empty.`)
  return value
}

export function result(
  text: string,
  structured: Record<string, unknown>,
  error = false,
): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
    ...(error ? { isError: true } : {}),
  }
}
