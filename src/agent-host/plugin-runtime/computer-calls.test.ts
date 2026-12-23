import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createExec } from '../git/exec'
import { createGitService } from '../git/service'
import { createPluginDomains } from '../host/plugin-domains'
import { pluginClient } from '../testing/plugin-host'
import { pluginParts } from '../testing/plugin-parts'
import type { PluginActivityFact } from './activity'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A plugin's real script behind the real gate, on the real parts of the host. */
async function setup(source: string, permissions: string[]) {
  const runner = createExec(() => process.env)
  const user = await pluginParts({ exec: runner.exec })
  const domains = createPluginDomains(() => user.parts)
  const facts: PluginActivityFact[] = []
  const { client, host } = pluginClient({
    functions: domains.calls,
    activity: { record: (_id, fact) => facts.push(fact) },
    onStatus: (statuses, dropped = []) => {
      for (const { id, state } of statuses) if (state !== 'active') domains.stopped(id)
      for (const id of dropped) domains.stopped(id)
    },
  })
  const git = createGitService({ env: process.env, log: () => {} }, { exec: runner.exec })
  Object.assign(user.parts, {
    git,
    pluginHost: client,
    tell: (id: string, name: string, payload: unknown) =>
      void client.deliverEvent(id, name, payload).catch(() => {}),
  })
  cleanups.push(
    () => runner.killAll(),
    () => git.dispose(),
    () => domains.dispose(),
    () => {
      client.stop()
      host.stop()
    },
  )
  host.scripts.set('/p.js', source)
  client.register({ id: 'p', scriptPath: '/p.js', activation: ['command.go'] }, permissions)
  const lines = () =>
    host.logs.filter((line) => line.startsWith('p info ')).map((line) => line.slice(7))
  const until = async (text: string): Promise<string> => {
    for (let n = 0; n < 400; n++) {
      const found = lines().find((line) => line.startsWith(text))
      if (found) return found.slice(text.length)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`${text} was not logged:\n${host.logs.join('\n')}`)
  }
  return { ...user, client, host, facts, until, lines }
}

describe("a plugin's script", () => {
  it('works on the files of a project, runs a program and commits what it changed', async () => {
    const node = JSON.stringify(process.execPath)
    const { client, until, project, facts } = await setup(
      `
      const app = { project: 'app' }
      kettu.on('files.changed', (event) => console.log('CHANGED ' + JSON.stringify(event.paths)))
      kettu.on('process.output', (event) => console.log('OUTPUT ' + event.text.trim()))
      kettu.on('process.exit', (event) => console.log('EXIT ' + event.exitCode))
      async function go() {
        await kettu.call('files.watch', app)
        const before = await kettu.call('files.read', { ...app, path: 'readme.md' })
        await kettu.call('files.write', {
          ...app, path: 'readme.md', text: before.text + 'more\\n', version: before.version,
        })
        const run = await kettu.call('process.run', {
          ...app,
          command: ${node},
          args: ['-e', 'process.stdout.write(require("fs").readFileSync("readme.md"))'],
        })
        console.log('RUN ' + JSON.stringify(run.stdout))
        await kettu.call('process.start', {
          ...app, command: ${node}, args: ['-e', 'console.log("working"); process.exitCode = 2'],
        })
        const { files } = await kettu.call('git.changes', app)
        console.log('FILES ' + files.map((file) => file.path))
        for (const [name, options] of [
          ['files.read', { path: '/etc/hosts' }],
          ['files.read', { ...app, path: '../outside/x' }],
          ['git.commit', { ...app, message: 'no' }],
        ]) {
          await kettu.call(name, options).then(
            () => console.log('REACHED ' + name),
            (error) => console.log('REFUSED ' + error.message),
          )
        }
        console.log('DONE')
      }
      go().catch((error) => console.log('FAILED ' + error.message))
      `,
      ['files.read', 'files.write', 'process.run', 'git.read'],
    )
    await writeFile(path.join(project, 'readme.md'), 'hello\n')
    await createExec(() => process.env).exec('git', ['init', '-q'], {
      cwd: project,
      timeoutMs: 10_000,
    })
    await client.activate('p', 'command.go')
    expect(await until('RUN ')).toBe(JSON.stringify('hello\nmore\n'))
    expect(await until('FILES ')).toBe('readme.md')
    expect(await until('OUTPUT ')).toBe('working')
    expect(await until('EXIT ')).toBe('2')
    expect(JSON.parse(await until('CHANGED '))).toContain('readme.md')
    await until('DONE')
    expect(await until('REFUSED A path outside')).toMatch(/files\.anywhere/)
    expect(await until('REFUSED path must')).toMatch(/\.\./)
    expect(await until('REFUSED "git.commit"')).toMatch(/git\.write/)
    expect(await readFile(path.join(project, 'readme.md'), 'utf8')).toBe('hello\nmore\n')
    expect(facts.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(['file-read', 'file-write', 'command']),
    )
  })

  it('takes what it started with it when it is turned off', async () => {
    const { client, until, project, parts } = await setup(
      `
      kettu.call('process.start', {
        project: 'app',
        command: ${JSON.stringify(process.execPath)},
        args: ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'],
      })
      kettu.on('process.output', (event) => console.log('PID ' + event.text.trim()))
      `,
      ['process.run'],
    )
    await mkdir(path.join(project, 'src'))
    await client.activate('p', 'command.go')
    const pid = Number(await until('PID '))
    expect(() => process.kill(pid, 0)).not.toThrow()
    client.unregister('p')
    for (let n = 0; n < 400; n++) {
      try {
        process.kill(pid, 0)
      } catch {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(() => process.kill(pid, 0)).toThrow()
    expect(parts.pluginHost.loaded('p')).toBe(false)
  })
})
