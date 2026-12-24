// Temporary, removed before the merge: starts real programs with the environment of this branch
// and notes what reaches a proxy that only records and tunnels.
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { AgentId } from '@shared/thread'
import { HostNetwork } from '../../src/agent-host/network'
import { readOsProxyBypass } from '../../src/agent-host/proxy-resolve'
import { EnvironmentService } from '../../src/agent-host/shell-env'

const win = process.platform === 'win32'
const say = console.log.bind(console)
console.log = (...parts: unknown[]): void => { say(...parts); appendFileSync(process.env.PROBE_OUT!, `${parts.join(' ')}\n`) }
console.error = (...parts: unknown[]): void => console.log(...parts.map((p) => (p instanceof Error ? p.stack : p)))
const onRunner = process.env.GITHUB_ACTIONS === 'true'
const base = process.env.PROBE_DATA!
const platform = process.platform as 'darwin' | 'win32' | 'linux'
const port = (process as unknown as { parentPort: NodeJS.EventEmitter & { postMessage(m: unknown): void } }).parentPort
const calls = new Map<number, (proxy: string) => void>()
let nextCall = 0
port.on('message', ({ data }: { data: { id: number; proxy: string } }) => {
  calls.get(data.id)?.(data.proxy)
  calls.delete(data.id)
})
const resolveSystemProxy = (url: string): Promise<string> =>
  new Promise((done) => {
    calls.set(++nextCall, done)
    port.postMessage({ id: nextCall, url })
  })

const home = mkdtempSync(path.join(base, 'home-'))
const claudeDir = path.join(home, 'claude')
const codexDir = path.join(home, 'codex')
for (const dir of [claudeDir, codexDir]) mkdirSync(dir)
const kept = win
  ? ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData', 'SystemDrive', 'windir']
  : ['PATH', 'TMPDIR', 'LANG']
const baseEnv: Record<string, string> = Object.fromEntries(
  kept.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])),
)
Object.assign(baseEnv, {
  HOME: home,
  USERPROFILE: home,
  CLAUDE_CONFIG_DIR: claudeDir,
  CODEX_HOME: codexDir,
  npm_config_cache: path.join(home, 'npm'),
  GIT_TERMINAL_PROMPT: '0',
})

const services: string[] = []
const env = new EnvironmentService({
  platform,
  nodeRuntime: { command: process.execPath, env: {} },
  baseEnv,
  resolve: async () => ({ env: baseEnv, source: 'inherited', shell: null, durationMs: 0, warning: null }),
  probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
})
new HostNetwork({ env, platform, resolveSystemProxy, systemBypass: () => readOsProxyBypass(platform), services: () => services })

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))
const show = (from: Record<string, string | undefined>): string =>
  JSON.stringify(Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'].map((n) => [n, from[n]])))

interface Recorder { port: number; asked: string[]; close(): void }
async function recorder(): Promise<Recorder> {
  const asked: string[] = []
  const sockets = new Set<net.Socket>()
  const server = http.createServer((req, res) => {
    asked.push(`GET ${req.url}`)
    res.writeHead(502).end()
  })
  server.on('connection', (s) => { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)) })
  server.on('connect', (req, client: net.Socket) => {
    asked.push(`CONNECT ${req.url}`)
    const [host, p] = req.url!.split(':')
    const up = net.connect(Number(p), host, () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n')
      up.pipe(client).pipe(up)
    })
    up.on('error', () => client.destroy())
    client.on('error', () => up.destroy())
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { port: (server.address() as AddressInfo).port, asked, close: () => { server.close(); for (const s of sockets) s.destroy() } }
}

const run = (command: string, args: string[], extra: Record<string, string>, agentId: AgentId | undefined, input?: string, until?: (out: string) => boolean) =>
  new Promise<{ code: number | null; ms: number; out: string }>((done) => {
    const from = Date.now()
    const child = spawn(command, args, { cwd: home, shell: win, windowsHide: true, env: { ...env.agentEnv(agentId), ...extra } as NodeJS.ProcessEnv })
    let out = ''
    let ended = false
    const end = (code: number | null): void => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      done({ code, ms: Date.now() - from, out })
    }
    const stop = (): void => {
      if (win && child.pid) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* gone */ } }
      else child.kill('SIGKILL')
      end(null)
    }
    const timer = setTimeout(stop, 60_000)
    const more = (chunk: Buffer): void => { out += chunk; if (until?.(out)) setTimeout(stop, 200) }
    child.stdout.on('data', more)
    child.stderr.on('data', more)
    child.on('error', (error) => { out += error.message; end(null) })
    child.on('close', end)
    if (input !== undefined) child.stdin.write(input)
    else child.stdin.end()
  })

const HELLO = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } })}\n`
const tail = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(-220)

const clients: Record<string, (local?: string) => Promise<{ started: boolean; ms: number; out: string }>> = {
  claude: async (local) => {
    const r = await run('claude', ['-p', 'hi', '--output-format', 'stream-json', '--verbose'], { ANTHROPIC_API_KEY: 'sk-ant-fake', CLAUDE_CODE_MAX_RETRIES: '0', ...(local ? { ANTHROPIC_BASE_URL: local } : {}) }, 'claude-code')
    return { ...r, started: r.out.includes('"subtype":"init"') }
  },
  codex: async (local) => {
    writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-fake' }))
    writeFileSync(path.join(codexDir, 'config.toml'), local ? `model_provider = "x"\n[model_providers.x]\nname = "x"\nbase_url = "${local}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n` : '')
    const r = await run('codex', ['exec', '--json', '--skip-git-repo-check', 'hi'], {}, 'codex', undefined, (out) => /turn\.failed/.test(out))
    return { ...r, started: r.out.includes('thread.started') }
  },
  npx: async (local) => {
    // Each time with a cache of its own, so npx has to fetch the package.
    const cache = mkdtempSync(path.join(home, 'npx-'))
    const r = await run('npx', ['-y', '@modelcontextprotocol/server-memory'], { npm_config_cache: cache, npm_config_fetch_retries: '0', ...(local ? { npm_config_registry: `${local}/` } : {}) }, undefined, HELLO, (out) => out.includes('"serverInfo"'))
    return { ...r, started: r.out.includes('"serverInfo"') }
  },
  git: async (local) => {
    const repo = mkdtempSync(path.join(home, 'repo-'))
    execFileSync('git', ['init', '-q', repo])
    const r = await run('git', ['-C', repo, 'fetch', '--depth', '1', local ? `${local}/a.git` : 'https://github.com/octocat/Hello-World.git'], {}, undefined)
    return { ...r, started: r.code === 0 }
  },
}

const sys = {
  on(p: number, bypass: string[]): void {
    if (win) {
      const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
      execFileSync('reg', ['add', key, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', `127.0.0.1:${p}`, '/f'])
      execFileSync('reg', ['add', key, '/v', 'ProxyOverride', '/t', 'REG_SZ', '/d', bypass.join(';'), '/f'])
      execFileSync('reg', ['add', key, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '1', '/f'])
      return
    }
    for (const kind of ['webproxy', 'securewebproxy']) execFileSync('sudo', ['networksetup', `-set${kind}`, this.service(), '127.0.0.1', String(p)])
    execFileSync('sudo', ['networksetup', '-setproxybypassdomains', this.service(), ...bypass])
  },
  off(): void {
    if (win) execFileSync('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f'])
    else for (const kind of ['webproxystate', 'securewebproxystate']) execFileSync('sudo', ['networksetup', `-set${kind}`, this.service(), 'off'])
  },
  service(): string {
    const device = /interface: (\S+)/.exec(execFileSync('route', ['-n', 'get', 'default'], { encoding: 'utf8' }))![1]
    const list = execFileSync('networksetup', ['-listnetworkserviceorder'], { encoding: 'utf8' })
    return new RegExp(`\\(\\d+\\) (.+)\\n\\(.*Device: ${device}\\)`).exec(list)![1]!
  },
}

const problems: string[] = []
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) problems.push(what)
}

async function time(label: string, n: number): Promise<void> {
  const took: number[] = []
  for (let i = 0; i < n; i++) {
    await sleep(1_050)
    const from = performance.now()
    await env.ready()
    took.push(performance.now() - from)
  }
  took.sort((a, b) => a - b)
  console.log(`wait before a start, ${label}: median ${took[n >> 1]!.toFixed(1)} ms, most ${took[n - 1]!.toFixed(1)} ms (n=${n})`)
}

function names(): void {
  const lines = ['box.example.test', 'solo.outside.test', 'other.outside.test', 'intranetbox', 'knownbox'].map((n) => `127.0.0.1 ${n}`).join('\n')
  if (win) appendFileSync('C:\\Windows\\System32\\drivers\\etc\\hosts', `\r\n${lines.replaceAll('\n', '\r\n')}\r\n`)
  else execFileSync('sudo', ['tee', '-a', '/etc/hosts'], { input: `\n${lines}\n`, stdio: ['pipe', 'ignore', 'inherit'] })
}

async function go(): Promise<void> {
  await env.ready()
  console.log('at the start:', show(env.agentEnv('claude-code')))
  if (!onRunner) {
    // On a person's computer nothing is changed and nothing is asked of the network.
    const r = await run(process.execPath, ['-e', '"process.stdout.write(JSON.stringify(process.env))"'].map((a) => (win ? a : a.replace(/^"|"$/g, ''))), { ELECTRON_RUN_AS_NODE: '1' }, 'codex')
    console.log('in a program:', show(JSON.parse(r.out)))
    await time('this computer as it is', 15)
    port.postMessage({ block: 2_000 })
    await sleep(1_050)
    const from = performance.now()
    await env.ready()
    console.log(`with main busy for 2 s: ${(performance.now() - from).toFixed(0)} ms, then`, show(env.agentEnv('codex')))
    return
  }
  names()
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)!.address
  await time('no system proxy', 15)
  const [first, second] = [await recorder(), await recorder()]
  const bypass = ['*.example.test', 'solo.outside.test', ...(win ? ['192.168.*', '<local>'] : ['192.168.0.0/16'])]
  console.log('bypass list of the system:', bypass.join(' '))
  sys.on(first.port, bypass)
  await sleep(6_000)
  await env.ready()
  console.log('with the system proxy:', show(env.agentEnv('claude-code')))
  check(env.agentEnv().HTTPS_PROXY === `http://127.0.0.1:${first.port}`, 'the system proxy is found')
  check(env.agentEnv().NO_PROXY!.includes('.example.test'), "the system's exceptions are in NO_PROXY")
  await time('a system proxy', 15)

  const wants: Record<string, RegExp> = { claude: /CONNECT api\.anthropic\.com/, codex: /CONNECT (?:api\.openai|chatgpt)\.com/, npx: /CONNECT registry\.npmjs\.org/, git: /CONNECT github\.com/ }
  for (const [name, start] of Object.entries(clients)) {
    first.asked.length = 0
    await env.ready()
    const r = await start()
    console.log(`${name}: ${r.ms} ms, proxy asked: ${[...new Set(first.asked)].join(', ')} | ${tail(r.out)}`)
    check(wants[name]!.test(first.asked.join('\n')), `${name} goes through the system proxy`)
    check(r.started, `${name} starts with the system proxy`)
  }

  const hits: string[] = []
  const local = http.createServer((req, res) => { hits.push(req.url!); res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"type":"invalid_request_error","message":"no"}}') })
  await new Promise<void>((done) => local.listen(0, '0.0.0.0', done))
  const localPort = (local.address() as AddressInfo).port
  services.push(`http://${lan}:${localPort}`, `http://knownbox:${localPort}`)
  for (const host of ['127.0.0.1', lan]) {
    const place = host === lan ? 'the local network' : 'this computer'
    for (const [name, start] of Object.entries(clients)) {
      first.asked.length = 0
      hits.length = 0
      await env.ready()
      await start(`http://${host}:${localPort}`)
      check(hits.length > 0 && !first.asked.join().includes(`:${localPort}`), `${name} reaches a service on ${place} directly (${hits.length} requests)`)
    }
  }

  // These names are in the hosts file of the runner, so each reaches this computer once asked.
  for (const [name, direct] of [['box.example.test', true], ['solo.outside.test', true], ['other.outside.test', false], ['intranetbox', null], ['knownbox', true]] as const) {
    for (const [client, start] of Object.entries(clients)) {
      first.asked.length = 0
      hits.length = 0
      await env.ready()
      await start(`http://${name}:${localPort}`)
      const proxied = first.asked.join().includes(`${name}:${localPort}`)
      const line = `${client} asks for ${name}: ${proxied ? 'through the proxy' : 'not through the proxy'}, ${hits.length} direct requests`
      if (direct === null) console.log(`note ${line}`)
      else check(direct ? !proxied && hits.length > 0 : proxied && hits.length === 0, line)
    }
  }

  sys.on(second.port, ['*.example.test'])
  await sleep(6_000)
  await env.ready()
  first.asked.length = 0
  const moved = await clients.git!()
  check(moved.started && second.asked.length > 0 && first.asked.length === 0, 'a program started after a change uses the new proxy')

  second.close()
  first.close()
  await env.ready()
  console.log('proxy program gone, system setting left:', show(env.agentEnv()))
  for (const [name, start] of Object.entries(clients)) {
    await env.ready()
    const r = await start()
    console.log(`  ${name}: started ${r.started}, ${r.ms} ms, code ${r.code} | ${tail(r.out)}`)
    if (name === 'claude' || name === 'codex') check(r.started, `${name} still starts with a dead proxy`)
  }
  sys.off()
  await sleep(6_000)
  await env.ready()
  check(env.agentEnv().HTTPS_PROXY === undefined, 'no proxy once the system setting is off')
  for (const [name, start] of Object.entries(clients)) {
    await env.ready()
    const r = await start()
    check(r.started, `${name} starts directly, ${r.ms} ms | ${tail(r.out)}`)
  }
}

void go().then(
  () => { console.log(problems.length ? `FAILED: ${problems.join('; ')}` : 'ALL OK'); process.exit(problems.length ? 1 : 0) },
  (error) => { console.error(error); process.exit(1) },
)
void readFileSync
