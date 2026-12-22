// `network.upload`: sends a file Kettu lent the plugin to an address `network.fetch` could reach,
// as a multipart form or as the request's whole body. The script names the file by its handle and
// never sees the bytes.

import { PLUGIN_UPLOAD_TIMEOUT_MS } from '@shared/plugin-host'
import type { PluginApiCall } from './call'
import {
  customHttpTransport,
  FETCH_REQUEST_BYTES,
  pluginTarget,
  readTimeout,
  requestBytes,
  sentHeaders,
  type HttpTransport,
} from './network'
import type { OutboundFile, OutboundFiles } from './outbound-files'

const METHODS = ['POST', 'PUT'] as const
const MAX_FIELDS = 50
const FIELD_NAME_CHARS = 200
const FILE_NAME_CHARS = 255
const CONTENT_TYPE = /^[\w.+-]+\/[\w.+-]+(?:;[\x20-\x7e]*)?$/

export interface NetworkUploadOptions {
  /** The files lent to plugins, which the call's handle names one of. */
  files: OutboundFiles
  /** User-configured origins from `url` settings for plugins holding `network.custom`. */
  customOrigins?: (pluginId: string) => readonly string[]
  /** Transport used for `network.custom` origins (allows http/custom ports/private hosts). */
  customTransport?: HttpTransport
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalText(value: unknown, what: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value === '' || value.length > max) {
    throw new Error(`${what} must be text of 1 to ${max} characters`)
  }
  return value
}

function formFields(value: unknown): [string, string][] {
  if (value === undefined) return []
  if (!isRecord(value) || Object.keys(value).length > MAX_FIELDS) {
    throw new Error(`fields must be an object of at most ${MAX_FIELDS} strings`)
  }
  let size = 0
  return Object.entries(value).map(([name, text]) => {
    if (name === '' || name.length > FIELD_NAME_CHARS || typeof text !== 'string') {
      throw new Error(`The field "${name.slice(0, 100)}" is not a name and a string`)
    }
    size += Buffer.byteLength(name) + Buffer.byteLength(text)
    if (size > FETCH_REQUEST_BYTES) {
      throw new Error(`The fields are larger than ${FETCH_REQUEST_BYTES / 1024} KB`)
    }
    return [name, text]
  })
}

async function multipart(
  fields: [string, string][],
  field: string,
  name: string,
  type: string,
  file: OutboundFile,
): Promise<{ type: string; body: Uint8Array }> {
  const form = new FormData()
  for (const [key, text] of fields) form.append(key, text)
  form.append(field, new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type }), name)
  const encoded = new Response(form)
  return {
    type: encoded.headers.get('content-type')!,
    body: new Uint8Array(await encoded.arrayBuffer()),
  }
}

export function networkUpload(
  transport: HttpTransport,
  options: NetworkUploadOptions,
): PluginApiCall {
  return {
    permission: 'network',
    async run({ pluginId, permissions, record }, [input]) {
      if (!isRecord(input)) throw new Error('network.upload takes an object')
      const { url, custom } = pluginTarget(input.url, pluginId, permissions, options.customOrigins)
      const method = input.method === undefined ? 'POST' : String(input.method).toUpperCase()
      if (!(METHODS as readonly string[]).includes(method)) {
        throw new Error(`The method must be one of ${METHODS.join(', ')}`)
      }
      const timeoutMs = readTimeout(input.timeoutMs, PLUGIN_UPLOAD_TIMEOUT_MS)
      const given = sentHeaders(input.headers)
      if (!isRecord(input.file)) throw new Error('file must be an object with a handle')
      const field = optionalText(input.file.field, 'file.field', FIELD_NAME_CHARS)
      const name = optionalText(input.file.name, 'file.name', FILE_NAME_CHARS)
      const type = optionalText(input.file.contentType, 'file.contentType', 200)
      if (type !== undefined && !CONTENT_TYPE.test(type)) {
        throw new Error('file.contentType is not a content type')
      }
      const fields = formFields(input.fields)
      if (field === undefined && fields.length > 0) {
        throw new Error('fields go only with a form, which file.field names the file in')
      }
      if (field !== undefined && given['content-type'] !== undefined) {
        throw new Error('The header "content-type" of a form is set by Kettu')
      }
      const file = options.files.read(pluginId, input.file.handle)
      if (!file) {
        throw new Error('The file handle is unknown, or the event it came with is already done')
      }
      const sent =
        field === undefined
          ? { type: type ?? given['content-type'] ?? file.mimeType, body: file.bytes }
          : await multipart(fields, field, name ?? file.name, type ?? file.mimeType, file)
      const active = custom ? (options.customTransport ?? customHttpTransport) : transport
      const headers = {
        'user-agent': 'Kettu',
        'accept-encoding': 'identity',
        ...given,
        'content-type': sent.type,
      }
      record?.({
        kind: 'network',
        target: url.host,
        sent: requestBytes(url, headers) + sent.body.byteLength,
      })
      const response = await active({
        url,
        method,
        headers,
        body: sent.body,
        signal: AbortSignal.timeout(timeoutMs),
      })
      record?.({
        kind: 'network',
        target: url.host,
        count: 0,
        received: Buffer.byteLength(response.body),
      })
      return response
    },
  }
}
