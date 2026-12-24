// Temporary, removed before the merge: the main process's half, as src/main/index.ts has it.
import { app, session, utilityProcess } from 'electron'
import path from 'node:path'

app.setPath('userData', process.env.PROBE_DATA!)
void app.whenReady().then(async () => {
  const system = session.fromPartition('kettu-system-proxy', { cache: false })
  const ready = system.setProxy({ mode: 'system' })
  const host = utilityProcess.fork(path.join(__dirname, 'host.cjs'), [], { stdio: 'inherit' })
  host.on('message', (message: { id: number; url?: string; block?: number }) => {
    if (message.block) {
      const end = Date.now() + message.block
      while (Date.now() < end);
      return
    }
    void ready
      .then(() => system.resolveProxy(message.url!))
      .then((proxy) => host.postMessage({ id: message.id, proxy }))
  })
  host.on('exit', (code) => app.exit(code))
})
