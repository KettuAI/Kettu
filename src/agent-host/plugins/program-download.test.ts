import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { tempFolder } from '../testing/temp'
import { downloadProgram } from './program-download'

const URL_ = 'https://github.com/bea/pulse/releases/download/v1/pulse'
const ASSET = 'https://release-assets.githubusercontent.com/github-production-release-asset/1'
const DATA = Buffer.from('the program')
const program = {
  url: URL_,
  sha256: createHash('sha256').update(DATA).digest('hex'),
  size: DATA.length,
}

const to = (location: string, status = 302): Response =>
  new Response(null, { status, headers: { location } })
const file = (data: Buffer = DATA, headers: Record<string, string> = {}): Response =>
  new Response(new Uint8Array(data), { headers })

async function run(answers: Record<string, () => Response>, wanted = program) {
  const target = path.join(await tempFolder('kettu-download-'), 'pulse')
  const asked: { url: string; init: RequestInit | undefined }[] = []
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    asked.push({ url, init })
    const answer = answers[url]
    if (!answer) throw new Error(`Nobody should ask for ${url}`)
    return answer()
  }) as unknown as typeof fetch
  const done = downloadProgram(wanted, target, { fetch: fetcher, stallMs: 200 })
  return { target, asked, done }
}

describe('downloading a program', () => {
  it('follows GitHub to where it keeps the file, and says nothing of the user', async () => {
    const { target, asked, done } = await run({ [URL_]: () => to(ASSET), [ASSET]: () => file() })
    await done
    expect(await readFile(target)).toEqual(DATA)
    expect(asked.map(({ url }) => url)).toEqual([URL_, ASSET])
    for (const { init } of asked) {
      expect(init?.redirect).toBe('manual')
      expect(Object.keys(init?.headers ?? {}).sort()).toEqual(['accept', 'user-agent'])
    }
  })

  it('goes nowhere else, wherever it is sent', async () => {
    for (const elsewhere of [
      'https://evil.example/pulse',
      'http://release-assets.githubusercontent.com/pulse',
      'https://release-assets.githubusercontent.com.evil.example/pulse',
      'https://release-assets.githubusercontent.com:8443/pulse',
      'https://user:pass@release-assets.githubusercontent.com/pulse',
      'https://raw.githubusercontent.com/bea/pulse/main/pulse',
      'http://127.0.0.1/pulse',
      'file:///etc/passwd',
      '',
    ]) {
      const { target, asked, done } = await run({ [URL_]: () => to(elsewhere) })
      await expect(done, elsewhere).rejects.toThrow(/takes no program from|no longer counts/)
      expect(asked).toHaveLength(1)
      expect(existsSync(target)).toBe(false)
    }
    // Neither does a second hop.
    const second = await run({
      [URL_]: () => to(ASSET),
      [ASSET]: () => to('https://evil.example/pulse'),
    })
    await expect(second.done).rejects.toThrow(/evil\.example/)
    const round = await run({ [URL_]: () => to(ASSET), [ASSET]: () => to(ASSET) })
    await expect(round.done).rejects.toThrow(/takes no program from/)
    expect(round.asked.length).toBeLessThan(8)
  })

  it('refuses a repository that was renamed, and says what its author has to do', async () => {
    const moved = 'https://github.com/bea/pulse-two/releases/download/v1/pulse'
    const { done } = await run({ [URL_]: () => to(moved, 301) })
    await expect(done).rejects.toThrow(/publish a version with the new address/)
  })

  it('keeps nothing of a file that is not the one it was told of', async () => {
    const other = Buffer.from('THE PROGRAM')
    const cases: [string, Response][] = [
      ['another content', file(other)],
      ['more', file(Buffer.concat([DATA, DATA]))],
      ['less', file(DATA.subarray(1))],
      ['another length', file(DATA, { 'content-length': '3' })],
      ['nothing', file(Buffer.alloc(0))],
    ]
    for (const [what, answer] of cases) {
      const { target, done } = await run({ [URL_]: () => answer })
      await expect(done, what).rejects.toThrow(/SHA-256/)
      expect(existsSync(target), what).toBe(false)
    }
  })

  it('stops reading at the size, however much comes', async () => {
    let sent = 0
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 64
        controller.enqueue(new Uint8Array(64))
      },
    })
    const { done } = await run({ [URL_]: () => new Response(endless) })
    await expect(done).rejects.toThrow(/SHA-256/)
    expect(sent).toBeLessThan(1024)
  })

  it('gives up on one that stops coming, and names what the server said', async () => {
    const stuck = await run({ [URL_]: () => new Response(new ReadableStream({})) })
    await expect(stuck.done).rejects.toThrow(/stopped coming/)
    expect(existsSync(stuck.target)).toBe(false)
    const gone = await run({ [URL_]: () => new Response('no', { status: 404 }) })
    await expect(gone.done).rejects.toThrow(/no file at/)
    const down = await run({ [URL_]: () => new Response('no', { status: 503 }) })
    await expect(down.done).rejects.toThrow(/503/)
  })
})
