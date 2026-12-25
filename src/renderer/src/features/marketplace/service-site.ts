// Where a remote server is, as a person would say it.

import type { McpSpec } from '@shared/marketplace'
import { urlHost } from '@shared/marketplace-item'

/** Names in front of a service's own address that say nothing to a person. */
const FRONT = /^(www|mcp|api|app|remote|server)\.(?=[^.]+\.[^.]+)/i

/** The service a remote server belongs to: `linear.app` for `mcp.linear.app`; null for a local one. */
export function serviceSite(spec: McpSpec | null | undefined): string | null {
  if (spec?.type !== 'http') return null
  const host = urlHost(spec.url)
  return host ? host.replace(FRONT, '') : null
}

/** Whether an address is this computer's own, such as an app that serves its tools locally. */
export function isHere(spec: McpSpec | null | undefined): boolean {
  if (spec?.type !== 'http') return false
  const host = urlHost(spec.url)
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
}

/** Whether getting a server is a connection: it runs elsewhere, and nothing is downloaded. */
export const isLinked = (spec: McpSpec): boolean => spec.type !== 'stdio'
