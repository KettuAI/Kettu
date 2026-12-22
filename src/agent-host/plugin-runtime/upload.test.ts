import { describe, expect, it } from 'vitest'
import { pluginCallWaitMs } from '@shared/plugin-host'
import type { HttpRequest, HttpTransport } from './network'
import { OutboundFiles, type OutboundFile, type OutboundFileRef } from './outbound-files'
import { networkUpload } from './upload'

const PLUGIN = 'p111111111111'
const OTHER = 'p222222222222'

const report: OutboundFile = {
  name: 'report.pdf',
  mimeType: 'application/pdf',
  kind: 'file',
  bytes: new Uint8Array([0, 255, 13, 10, 7]),
}

function setup(permissions = ['network:api.example.com']) {
  const files = new OutboundFiles()
  const sent: { custom: boolean; request: HttpRequest }[] = []
  const transport =
    (custom: boolean): HttpTransport =>
    async (request) => {
      sent.push({ custom, request })
      return { status: 200, headers: {}, body: '{"ok":true}' }
    }
  const call = networkUpload(transport(false), {
    files,
    customOrigins: () => ['http://10.0.0.5:8080'],
    customTransport: transport(true),
  })
  // As the client calls it, so a call that throws at once is a rejection too.
  const upload = async (input: unknown, pluginId = PLUGIN) =>
    call.run({ pluginId, permissions }, [input])
  const lend = <T>(use: (ref: OutboundFileRef) => Promise<T>) =>
    files.lend(PLUGIN, [report], ([ref]) => use(ref!))
  return { files, sent, upload, lend }
}

const URL_OK = 'https://api.example.com/files'

describe('handles of files lent to a plugin', () => {
  it('works for its own plugin, more than once, until the hook is done', async () => {
    const { files, upload, lend } = setup()
    let handle = ''
    await lend(async (ref) => {
      handle = ref.handle
      expect(ref).toEqual({
        handle,
        name: 'report.pdf',
        size: 5,
        mimeType: 'application/pdf',
        kind: 'file',
      })
      await upload({ url: URL_OK, file: { handle } })
      await upload({ url: URL_OK, file: { handle } })
      await expect(upload({ url: URL_OK, file: { handle } }, OTHER)).rejects.toThrow('unknown')
    })
    expect(files.read(PLUGIN, handle)).toBeNull()
    await expect(upload({ url: URL_OK, file: { handle } })).rejects.toThrow('unknown')
  })

  it('ends with a hook that failed or ran out of time', async () => {
    const { files, lend } = setup()
    let handle = ''
    const failed = lend(async (ref) => {
      handle = ref.handle
      throw new Error('timed out')
    })
    await expect(failed).rejects.toThrow('timed out')
    expect(files.read(PLUGIN, handle)).toBeNull()
  })
})

describe('network.upload', () => {
  it('sends a form with the text parts and the file as they are', async () => {
    const { sent, upload, lend } = setup()
    const answer = await lend(({ handle }) =>
      upload({
        url: URL_OK,
        headers: { Authorization: 'Bearer t' },
        file: { handle, field: 'document', name: '\u62a5\u544a "1".pdf' },
        fields: { chat_id: '42' },
      }),
    )
    expect(answer).toEqual({ status: 200, headers: {}, body: '{"ok":true}' })
    const { request } = sent[0]!
    expect(request.method).toBe('POST')
    expect(request.headers.authorization).toBe('Bearer t')
    const form = await new Response(request.body as Uint8Array<ArrayBuffer>, {
      headers: { 'content-type': request.headers['content-type']! },
    }).formData()
    expect(form.get('chat_id')).toBe('42')
    const file = form.get('document') as File
    expect(file.name).toBe('\u62a5\u544a "1".pdf')
    expect(file.type).toBe('application/pdf')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(report.bytes)
  })

  it('sends the bytes alone without a form field', async () => {
    const { sent, upload, lend } = setup()
    await lend(({ handle }) => upload({ url: URL_OK, method: 'PUT', file: { handle } }))
    expect(sent[0]!.request).toMatchObject({
      method: 'PUT',
      headers: { 'content-type': 'application/pdf' },
      body: report.bytes,
    })
  })

  it('reaches only what network.fetch may reach', async () => {
    const domainOnly = setup()
    const custom = setup(['network:api.example.com', 'network.custom'])
    for (const url of [
      'https://evil.example.org/x',
      'http://api.example.com/x',
      'https://api.example.com:8443/x',
      'https://user:pw@api.example.com/x',
      'http://10.0.0.5:8080/x',
    ]) {
      await expect(
        domainOnly.lend(({ handle }) => domainOnly.upload({ url, file: { handle } })),
        url,
      ).rejects.toThrow()
    }
    expect(domainOnly.sent).toEqual([])
    await custom.lend(({ handle }) =>
      custom.upload({ url: 'http://10.0.0.5:8080/x', file: { handle } }),
    )
    expect(custom.sent.map((item) => item.custom)).toEqual([true])
    await expect(
      custom.lend(({ handle }) =>
        custom.upload({ url: 'http://10.0.0.5:9090/x', file: { handle } }),
      ),
    ).rejects.toThrow()
  })

  it('refuses headers and options it does not send as given', async () => {
    const { sent, upload, lend } = setup()
    for (const input of [
      { method: 'GET' },
      { headers: { host: 'evil.example.org' } },
      { fields: { a: '1' } },
      { file: { field: 'f' }, headers: { 'content-type': 'text/plain' } },
      { file: { contentType: 'text/plain\r\nx: 1' } },
      { file: { field: 'f' }, fields: { a: 1 } },
      { timeoutMs: 600_000 },
    ]) {
      await expect(
        lend(({ handle }) =>
          upload({ url: URL_OK, ...input, file: { handle, ...(input.file ?? {}) } }),
        ),
        JSON.stringify(input),
      ).rejects.toThrow()
    }
    expect(sent).toEqual([])
  })

  it('is waited for as long as its own timeout', () => {
    expect(pluginCallWaitMs('network.upload', [{ url: URL_OK }])).toBe(65_000)
    expect(pluginCallWaitMs('network.upload', [{ url: URL_OK, timeoutMs: 40_000 }])).toBe(45_000)
  })
})
