// Pure ACP v2 wire-format serializers for prompt content blocks and MCP servers.

import path from 'node:path'
import type {
  ContentBlock,
  McpServer as AcpV2McpServer,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { McpServer, PromptBlock } from '../../connection'
import { base64Size, fileBaseName } from '../../replayed-content'

/** Converts Kettu prompt blocks into ACP v2 content blocks. */
export function v2ContentBlocks(prompt: readonly PromptBlock[], agy = false): ContentBlock[] {
  return prompt.map((block): ContentBlock => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text }
      case 'image':
        return {
          type: 'image',
          mimeType: block.mimeType,
          data: block.data,
          ...(block.uri !== undefined ? { uri: block.uri } : {}),
        }
      case 'audio':
        return {
          type: 'audio',
          mimeType: block.mimeType,
          data: block.data,
        }
      case 'resource_link':
        return {
          type: 'resource_link',
          uri: block.uri,
          name: block.name,
          ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
          ...(block.size !== undefined ? { size: block.size } : {}),
        }
      case 'resource':
        if ('text' in block.resource) {
          return {
            type: 'resource',
            resource: {
              uri: block.resource.uri,
              mimeType: block.resource.mimeType,
              text: block.resource.text,
            },
          }
        }
        // Downgrade binary blob resources (e.g. PDF/video) to resource links for agy so
        // OpenAI-wire-protocol models do not reject inline data and poison the session history.
        if (agy && block.resource.uri !== '') {
          return {
            type: 'resource_link',
            uri: block.resource.uri,
            name: fileBaseName(block.resource.uri),
            ...(block.resource.mimeType ? { mimeType: block.resource.mimeType } : {}),
            size: base64Size(block.resource.blob),
          }
        }
        return {
          type: 'resource',
          resource: {
            uri: block.resource.uri,
            mimeType: block.resource.mimeType,
            blob: block.resource.blob,
          },
        }
    }
  })
}

/**
 * Converts Kettu's MCP servers into ACP v2's tagged union form.
 * Drops legacy SSE servers (removed in v2), deduplicates names, and enforces absolute stdio paths.
 */
export function v2McpServers(
  servers: readonly McpServer[] | undefined,
  supported: { stdio: boolean; http: boolean },
): AcpV2McpServer[] {
  const result: AcpV2McpServer[] = []
  const seen = new Set<string>()
  for (const server of servers ?? []) {
    if (seen.has(server.name)) continue
    if (server.type === 'stdio') {
      if (!supported.stdio || !path.isAbsolute(server.command)) continue
      seen.add(server.name)
      result.push({
        type: 'stdio',
        name: server.name,
        command: server.command,
        ...(server.args.length > 0 ? { args: [...server.args] } : {}),
        ...(server.env.length > 0
          ? { env: server.env.map(({ name, value }) => ({ name, value })) }
          : {}),
      })
    } else if (server.type === 'http') {
      if (!supported.http) continue
      seen.add(server.name)
      result.push({
        type: 'http',
        name: server.name,
        url: server.url,
        ...(server.headers.length > 0
          ? { headers: server.headers.map(({ name, value }) => ({ name, value })) }
          : {}),
      })
    }
  }
  return result
}
