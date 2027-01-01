// @ts-check
// Runs inside the privileged isolated container (`--privileged --network=none`).
// Creates 5 isolated Linux network namespaces (`ns-wan`, `ns-nat-a`, `ns-nat-b`, `ns-host`,
// `ns-client`), verifies RFC 3489 kernel NAT filtering packet-by-packet, and runs the selected
// WebRTC P2P NAT hole-punching matrix and fault-recovery scenarios.

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    suite: { type: 'string', default: 'all' },
    filter: { type: 'string', default: '' },
    out: { type: 'string', default: '' },
    bundle: { type: 'string', default: '/opt/lab-mount/lab-bundle.mjs' },
    native: { type: 'boolean', default: false },
  },
})

const suite = values.suite ?? 'all'
const filter = (values.filter ?? '').toLowerCase()
const isNative = Boolean(values.native)
const RUN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kettu-nat-lab-'))

const BUNDLE_SRC = values.bundle ?? '/opt/lab-mount/lab-bundle.mjs'
const BUNDLE = isNative ? path.join(RUN_DIR, 'lab-bundle.mjs') : '/opt/lab/lab-bundle.mjs'
fs.copyFileSync(BUNDLE_SRC, BUNDLE)
if (isNative) {
  const candidateNodeModules = [
    path.join(path.dirname(path.resolve(BUNDLE_SRC)), 'node_modules'),
    path.resolve(process.cwd(), 'node_modules'),
    path.resolve(import.meta.dirname, '../../node_modules'),
  ].find((candidate) => fs.existsSync(candidate))
  if (candidateNodeModules) {
    fs.symlinkSync(fs.realpathSync(candidateNodeModules), path.join(RUN_DIR, 'node_modules'), 'dir')
  }
}

const SOCK_WAN = path.join(RUN_DIR, 'wan.sock')
const SOCK_HOST = path.join(RUN_DIR, 'host.sock')
const SOCK_CLIENT = path.join(RUN_DIR, 'client.sock')

/** @param {string} cmd */
function sh(cmd) {
  return execFileSync('sh', ['-e', '-c', cmd], { encoding: 'utf8' }).trim()
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let rpcSeq = 1
/**
 * @param {string} sockPath
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @returns {Promise<any>}
 */
function rpc(sockPath, method, params = {}) {
  const id = rpcSeq++
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(sockPath)
    let buf = ''
    const timer = setTimeout(() => {
      conn.destroy()
      reject(new Error(`RPC timeout: ${sockPath} ${method}`))
    }, 25_000)
    conn.setEncoding('utf8')
    conn.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    conn.once('connect', () => {
      conn.write(`${JSON.stringify({ id, method, ...params })}\n`)
    })
    conn.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        clearTimeout(timer)
        conn.end()
        const parsed = JSON.parse(buf.slice(0, nl))
        if (parsed.ok) resolve(parsed.result)
        else reject(new Error(parsed.error || 'RPC failed'))
      }
    })
  })
}

/** @param {string} sockPath */
async function waitForSocket(sockPath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const listening = await new Promise((resolve) => {
      const probe = net.createConnection(sockPath)
      probe.once('connect', () => {
        probe.end()
        resolve(true)
      })
      probe.once('error', () => {
        probe.destroy()
        resolve(false)
      })
    })
    if (listening) return
    await sleep(60)
  }
  throw new Error(`Socket listener did not start: ${sockPath}`)
}

/**
 * @template T
 * @param {() => Promise<T | null | false | undefined>} fn
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
async function waitFor(fn, timeoutMs = 12_000, intervalMs = 80) {
  const deadline = Date.now() + timeoutMs
  /** @type {unknown} */
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await sleep(intervalMs)
  }
  throw lastErr instanceof Error ? lastErr : new Error('waitFor timed out')
}

/**
 * @param {string} ns
 * @param {string} args
 */
function nsip(ns, args) {
  return `nsenter --net=/var/run/netns/${ns} ip ${args}`
}

function setupTopology() {
  if (isNative) {
    // Isolate /etc/hosts and mount a private tmpfs over /run inside this user+mount namespace so
    // non-root runs succeed even when /var/run/netns does not exist on the host OS.
    const tmpHosts = path.join(RUN_DIR, 'hosts')
    fs.copyFileSync('/etc/hosts', tmpHosts)
    fs.appendFileSync(tmpHosts, '\n203.0.113.10 relay.kettu.lab\n203.0.113.11 sg.relay.kettu.lab\n')
    sh(`
      mount --bind "${tmpHosts}" /etc/hosts
      mount -t tmpfs tmpfs /run
      mkdir -p /run/netns
    `)
  } else {
    fs.appendFileSync(
      '/etc/hosts',
      '\n203.0.113.10 relay.kettu.lab\n203.0.113.11 sg.relay.kettu.lab\n',
    )
  }
  sh(`
    mkdir -p /var/run/netns
    for ns in ns-wan ns-nat-a ns-nat-b ns-host ns-client; do
      touch /var/run/netns/$ns
      unshare --net=/var/run/netns/$ns true
      nsenter --net=/var/run/netns/$ns ip link set lo up
    done

    ${nsip('ns-wan', 'link add br-wan type bridge')}
    ${nsip('ns-wan', 'addr add 203.0.113.10/24 dev br-wan')}
    ${nsip('ns-wan', 'addr add 203.0.113.11/24 dev br-wan')}
    ${nsip('ns-wan', 'link set br-wan up')}

    ip link add veth-na-wan type veth peer name veth-wan-na
    ip link set veth-na-wan netns ns-nat-a
    ip link set veth-wan-na netns ns-wan
    ${nsip('ns-wan', 'link set veth-wan-na master br-wan')}
    ${nsip('ns-wan', 'link set veth-wan-na up')}
    ${nsip('ns-nat-a', 'addr add 203.0.113.2/24 dev veth-na-wan')}
    ${nsip('ns-nat-a', 'link set veth-na-wan up')}
    ${nsip('ns-nat-a', 'route add default via 203.0.113.10')}

    ip link add veth-nb-wan type veth peer name veth-wan-nb
    ip link set veth-nb-wan netns ns-nat-b
    ip link set veth-wan-nb netns ns-wan
    ${nsip('ns-wan', 'link set veth-wan-nb master br-wan')}
    ${nsip('ns-wan', 'link set veth-wan-nb up')}
    ${nsip('ns-nat-b', 'addr add 203.0.113.3/24 dev veth-nb-wan')}
    ${nsip('ns-nat-b', 'link set veth-nb-wan up')}
    ${nsip('ns-nat-b', 'route add default via 203.0.113.10')}

    ip link add eth0-h type veth peer name veth-na-lan
    ip link set eth0-h netns ns-host
    ip link set veth-na-lan netns ns-nat-a
    ${nsip('ns-host', 'link set eth0-h name eth0')}
    ${nsip('ns-nat-a', 'addr add 10.10.1.1/24 dev veth-na-lan')}
    ${nsip('ns-nat-a', 'link set veth-na-lan up')}
    ${nsip('ns-host', 'addr add 10.10.1.2/24 dev eth0')}
    ${nsip('ns-host', 'link set eth0 up')}
    ${nsip('ns-host', 'route add default via 10.10.1.1')}

    ip link add eth0-c type veth peer name veth-nb-lan
    ip link set eth0-c netns ns-client
    ip link set veth-nb-lan netns ns-nat-b
    ${nsip('ns-client', 'link set eth0-c name eth0')}
    ${nsip('ns-nat-b', 'addr add 10.10.2.1/24 dev veth-nb-lan')}
    ${nsip('ns-nat-b', 'link set veth-nb-lan up')}
    ${nsip('ns-client', 'addr add 10.10.2.2/24 dev eth0')}
    ${nsip('ns-client', 'link set eth0 up')}
    ${nsip('ns-client', 'route add default via 10.10.2.1')}

    nsenter --net=/var/run/netns/ns-nat-a sysctl -qw net.ipv4.ip_forward=1
    nsenter --net=/var/run/netns/ns-nat-b sysctl -qw net.ipv4.ip_forward=1
  `)
}

let iptBin = 'iptables'
function detectIptables() {
  try {
    sh('nsenter --net=/var/run/netns/ns-nat-a iptables -L -n >/dev/null 2>&1')
    iptBin = 'iptables'
  } catch {
    iptBin = 'iptables-legacy'
  }
}

/**
 * Configures Linux kernel Netfilter rules on a NAT gateway namespace:
 * - `full-cone`: EIM + Endpoint-Independent Filtering
 * - `restricted-cone`: EIM + Address-Dependent Filtering (`xt_recent`)
 * - `port-restricted-cone`: EIM + Address-and-Port-Dependent Filtering (`nf_conntrack`)
 * - `symmetric`: Endpoint-Dependent Mapping (`MASQUERADE --random-fully`) + APDF
 * - `udp-blocked`: Drops all forwarded UDP packets
 *
 * @param {string} ns
 * @param {string} wanDev
 * @param {string} lanDev
 * @param {string} lanHostIp
 * @param {string} peerWanIp
 * @param {'full-cone' | 'restricted-cone' | 'port-restricted-cone' | 'symmetric' | 'udp-blocked'} mode
 */
function configureNat(ns, wanDev, lanDev, lanHostIp, peerWanIp, mode) {
  let prerouting = ':'
  let udpBlock = ':'
  let forwardLanToWan = `${iptBin} -A FORWARD -i ${lanDev} -o ${wanDev} -j ACCEPT`
  let forwardWanToLan = `${iptBin} -A FORWARD -i ${wanDev} -o ${lanDev} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`
  let masquerade = `${iptBin} -t nat -A POSTROUTING -o ${wanDev} -j MASQUERADE`

  if (mode === 'full-cone') {
    prerouting = `${iptBin} -t nat -A PREROUTING -i ${wanDev} -p udp -j DNAT --to-destination ${lanHostIp}`
    forwardWanToLan = `
      ${iptBin} -A FORWARD -i ${wanDev} -o ${lanDev} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
      ${iptBin} -A FORWARD -i ${wanDev} -o ${lanDev} -p udp -d ${lanHostIp} -j ACCEPT
    `
  } else if (mode === 'restricted-cone') {
    prerouting = `${iptBin} -t nat -A PREROUTING -i ${wanDev} -p udp -j DNAT --to-destination ${lanHostIp}`
    forwardLanToWan = `
      ${iptBin} -A FORWARD -i ${lanDev} -o ${wanDev} -p udp -m recent --name cone_allow --rdest --set -j ACCEPT
      ${iptBin} -A FORWARD -i ${lanDev} -o ${wanDev} -j ACCEPT
    `
    forwardWanToLan = `
      ${iptBin} -A FORWARD -i ${wanDev} -o ${lanDev} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
      ${iptBin} -A FORWARD -i ${wanDev} -o ${lanDev} -p udp -d ${lanHostIp} -m recent --name cone_allow --rsource --rcheck --seconds 120 -j ACCEPT
    `
  } else if (mode === 'symmetric') {
    masquerade = `
      ${iptBin} -t nat -A POSTROUTING -o ${wanDev} -p udp -j MASQUERADE --random-fully
      ${iptBin} -t nat -A POSTROUTING -o ${wanDev} ! -p udp -j MASQUERADE
    `
  } else if (mode === 'udp-blocked') {
    udpBlock = `${iptBin} -A FORWARD -p udp -j DROP`
  }

  sh(`
    nsenter --net=/var/run/netns/${ns} sh -e -c '
      ${iptBin} -F
      ${iptBin} -t nat -F
      ${iptBin} -t mangle -F
      if [ -f /proc/net/xt_recent/cone_allow ]; then echo / > /proc/net/xt_recent/cone_allow; fi
      ${iptBin} -P INPUT ACCEPT
      ${iptBin} -P OUTPUT ACCEPT
      ${iptBin} -P FORWARD DROP

      ${iptBin} -A INPUT -i ${wanDev} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
      ${iptBin} -A INPUT -i ${wanDev} -j DROP
      ${iptBin} -A FORWARD -i ${lanDev} -o ${wanDev} -p icmp --icmp-type destination-unreachable -j DROP

      ${udpBlock}
      ${prerouting}
      ${forwardLanToWan}
      ${forwardWanToLan}
      ${masquerade}

      ${iptBin} -t mangle -A POSTROUTING -o ${wanDev} -p udp -d ${peerWanIp}
      ${iptBin} -t mangle -A PREROUTING -i ${wanDev} -p udp -s ${peerWanIp}
    '
  `)
}

/** @param {string} ns */
function readDirectWanUdpCounters(ns) {
  const outTx = sh(
    `nsenter --net=/var/run/netns/${ns} ${iptBin} -t mangle -L POSTROUTING -v -n -x | awk 'NR==3 {print $1, $2}'`,
  )
  const outRx = sh(
    `nsenter --net=/var/run/netns/${ns} ${iptBin} -t mangle -L PREROUTING -v -n -x | awk 'NR==3 {print $1, $2}'`,
  )
  const [txPkts = 0, txBytes = 0] = outTx.split(/\s+/).map(Number)
  const [rxPkts = 0, rxBytes = 0] = outRx.split(/\s+/).map(Number)
  return { txPkts, txBytes, rxPkts, rxBytes }
}

async function verifyRfc3489FilteringSemantics() {
  const probeScript = `
    import dgram from 'node:dgram';
    const mode = process.argv[2];
    const port = Number(process.argv[3]);
    if (mode === 'inside') {
      const s = dgram.createSocket('udp4');
      s.on('message', (msg, rinfo) => {
        console.log('GOT:' + rinfo.address + ':' + rinfo.port + ':' + msg.toString());
      });
      s.bind(port, '10.10.1.2', () => {
        if (process.argv[4] === 'prime') {
          s.send(Buffer.from('prime'), 59001, '203.0.113.11');
        }
      });
      setTimeout(() => s.close(), 400);
    } else {
      const s = dgram.createSocket('udp4');
      s.bind(Number(process.argv[4]), '203.0.113.11', () => {
        s.send(Buffer.from(process.argv[5]), port, '203.0.113.2', () => s.close());
      });
    }
  `
  fs.writeFileSync('/tmp/rfc-probe.mjs', probeScript)

  /**
   * @param {'full-cone' | 'restricted-cone' | 'port-restricted-cone'} natMode
   * @param {boolean} primeFirst
   * @param {number} senderPort
   * @param {number} basePort
   */
  const testPacket = async (natMode, primeFirst, senderPort, basePort) => {
    configureNat('ns-nat-a', 'veth-na-wan', 'veth-na-lan', '10.10.1.2', '203.0.113.3', natMode)
    let out = ''
    const listener = spawn(
      'nsenter',
      [
        '--net=/var/run/netns/ns-host',
        'node',
        '/tmp/rfc-probe.mjs',
        'inside',
        String(basePort),
        primeFirst ? 'prime' : 'noprime',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    )
    listener.stdout.on('data', (c) => {
      out += c.toString()
    })
    await sleep(100)
    sh(
      `nsenter --net=/var/run/netns/ns-wan node /tmp/rfc-probe.mjs outside ${basePort} ${senderPort} ping`,
    )
    await new Promise((r) => listener.on('close', r))
    return out.includes('GOT:203.0.113.11:')
  }

  const fullUnprimed = await testPacket('full-cone', false, 59999, 44101)
  const restUnprimed = await testPacket('restricted-cone', false, 59999, 44102)
  const restDiffPort = await testPacket('restricted-cone', true, 59999, 44103)
  const portRestDiffPort = await testPacket('port-restricted-cone', true, 59999, 44104)
  const portRestSamePort = await testPacket('port-restricted-cone', true, 59001, 44105)

  const checks = {
    fullConeAllowsUncontactedIp: fullUnprimed === true,
    restrictedConeDropsUncontactedIp: restUnprimed === false,
    restrictedConeAllowsDifferentPortFromContactedIp: restDiffPort === true,
    portRestrictedConeDropsDifferentPortFromContactedIp: portRestDiffPort === false,
    portRestrictedConeAllowsExactIpAndPort: portRestSamePort === true,
  }
  if (Object.values(checks).some((v) => !v)) {
    throw new Error(`RFC 3489 kernel self-check failed: ${JSON.stringify(checks)}`)
  }
  return checks
}

/** @type {import('node:child_process').ChildProcess[]} */
const children = []
/**
 * @param {string} ns
 * @param {string} role
 * @param {string} sockPath
 */
function spawnInNetns(ns, role, sockPath) {
  const proc = spawn(
    'nsenter',
    [`--net=/var/run/netns/${ns}`, process.execPath, BUNDLE, role, sockPath],
    {
      cwd: isNative ? process.cwd() : '/opt/lab',
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  )
  children.push(proc)
  return proc
}

/**
 * @param {string[]} cands
 * @param {string} typ
 */
function extractCandidatesByType(cands, typ) {
  return cands
    .filter((c) => c.includes(` typ ${typ}`))
    .map((c) => {
      const m = /candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+\S+/.exec(c)
      return m ? `${m[1]}:${m[2]}` : c
    })
}

/**
 * @typedef {'full-cone' | 'restricted-cone' | 'port-restricted-cone' | 'symmetric'} MatrixNatMode
 * @type {Array<{ hostNat: MatrixNatMode; clientNat: MatrixNatMode; expectP2p: boolean }>}
 */
const MATRIX = [
  { hostNat: 'full-cone', clientNat: 'full-cone', expectP2p: true },
  { hostNat: 'full-cone', clientNat: 'restricted-cone', expectP2p: true },
  { hostNat: 'full-cone', clientNat: 'port-restricted-cone', expectP2p: true },
  { hostNat: 'restricted-cone', clientNat: 'restricted-cone', expectP2p: true },
  { hostNat: 'restricted-cone', clientNat: 'port-restricted-cone', expectP2p: true },
  { hostNat: 'port-restricted-cone', clientNat: 'port-restricted-cone', expectP2p: true },
  { hostNat: 'full-cone', clientNat: 'symmetric', expectP2p: true },
  { hostNat: 'symmetric', clientNat: 'full-cone', expectP2p: true },
  { hostNat: 'restricted-cone', clientNat: 'symmetric', expectP2p: true },
  { hostNat: 'symmetric', clientNat: 'restricted-cone', expectP2p: true },
  { hostNat: 'port-restricted-cone', clientNat: 'symmetric', expectP2p: false },
  { hostNat: 'symmetric', clientNat: 'port-restricted-cone', expectP2p: false },
  { hostNat: 'symmetric', clientNat: 'symmetric', expectP2p: false },
]

/** @param {string} name */
function matchesFilter(name) {
  return !filter || name.toLowerCase().includes(filter)
}

/** @type {Array<{ name: string; pass: boolean; outcome: string; ms: number; note: string; details: Record<string, unknown> }>} */
const results = []

try {
  setupTopology()
  detectIptables()
  const rfcChecks = await verifyRfc3489FilteringSemantics()
  console.log('ok   rfc3489 kernel filtering self-check (full / restricted / port-restricted)')

  configureNat(
    'ns-nat-a',
    'veth-na-wan',
    'veth-na-lan',
    '10.10.1.2',
    '203.0.113.3',
    'port-restricted-cone',
  )
  configureNat(
    'ns-nat-b',
    'veth-nb-wan',
    'veth-nb-lan',
    '10.10.2.2',
    '203.0.113.2',
    'port-restricted-cone',
  )

  spawnInNetns('ns-wan', 'wan', SOCK_WAN)
  spawnInNetns('ns-host', 'host', SOCK_HOST)
  spawnInNetns('ns-client', 'client', SOCK_CLIENT)
  await Promise.all([waitForSocket(SOCK_WAN), waitForSocket(SOCK_HOST), waitForSocket(SOCK_CLIENT)])

  const clientIdentity = await rpc(SOCK_CLIENT, 'publicKey')
  await rpc(SOCK_HOST, 'pairDevice', { devicePublicKey: clientIdentity.devicePublicKey })
  const creds = await rpc(SOCK_HOST, 'credentials')
  await waitFor(async () => {
    const m = await rpc(SOCK_WAN, 'metrics')
    return m.mainHosts.includes(creds.relayId) && m.regionalHosts.includes(creds.relayId)
  })

  if (suite === 'all' || suite === 'matrix' || suite === 'quick') {
    for (const item of MATRIX) {
      if (suite === 'quick' && !item.expectP2p) continue
      const name = `matrix: ${item.hostNat} <-> ${item.clientNat}`
      if (!matchesFilter(name)) continue

      configureNat(
        'ns-nat-a',
        'veth-na-wan',
        'veth-na-lan',
        '10.10.1.2',
        '203.0.113.3',
        item.hostNat,
      )
      configureNat(
        'ns-nat-b',
        'veth-nb-wan',
        'veth-nb-lan',
        '10.10.2.2',
        '203.0.113.2',
        item.clientNat,
      )
      await rpc(SOCK_WAN, 'resetMetrics')
      await rpc(SOCK_HOST, 'resetTracking')
      const [hostProbe, clientProbe] = await Promise.all([
        rpc(SOCK_HOST, 'probeStun'),
        rpc(SOCK_CLIENT, 'probeStun'),
      ])

      const t0 = performance.now()
      await rpc(SOCK_CLIENT, 'connect', { credentials: creds, compareAfterMs: 40 })

      if (item.expectP2p) {
        await waitFor(async () => {
          const s = await rpc(SOCK_CLIENT, 'status')
          return s.routeInfo?.online && s.routeInfo?.routeKind === 'p2p' ? s : null
        }, 12_000)
        const ms = Math.round(performance.now() - t0)
        const wanBefore = await rpc(SOCK_WAN, 'metrics')
        const ft = await rpc(SOCK_CLIENT, 'fileTransfer', { sizeBytes: 32_768 })
        const wanAfter = await rpc(SOCK_WAN, 'metrics')
        const udp = readDirectWanUdpCounters('ns-nat-b')
        const [hStat, cStat] = await Promise.all([
          rpc(SOCK_HOST, 'status'),
          rpc(SOCK_CLIENT, 'status'),
        ])
        const relayDelta = wanAfter.relayedBinaryBytes - wanBefore.relayedBinaryBytes
        const pass =
          ft.intact &&
          ft.routeKind === 'p2p' &&
          relayDelta === 0 &&
          udp.txBytes > 32_768 &&
          udp.rxBytes > 32_768
        const hSrflx = extractCandidatesByType(hStat.localCandidates, 'srflx')
        const cSrflx = extractCandidatesByType(cStat.localCandidates, 'srflx')
        const note = `${hSrflx[0] ?? '?'} <-> ${cSrflx[0] ?? '?'}, relayData=0B`
        console.log(
          `${pass ? 'ok  ' : 'FAIL'} ${name.padEnd(48)} ${String(ms).padStart(5)} ms  ${note}`,
        )
        results.push({
          name,
          pass,
          outcome: 'p2p',
          ms,
          note,
          details: {
            hostProbedNat: hostProbe.diag.nat,
            clientProbedNat: clientProbe.diag.nat,
            hostSrflx: hSrflx,
            clientSrflx: cSrflx,
            relayDataBytesDelta: relayDelta,
            directWanUdpBytes: udp.txBytes + udp.rxBytes,
          },
        })
      } else {
        const settled = await waitFor(async () => {
          const s = await rpc(SOCK_CLIENT, 'status')
          if (!s.routeInfo?.online) return null
          if (s.routeInfo.routeKind === 'p2p') return s
          if (s.connection?.p2p?.state === 'failed') return s
          return null
        }, 22_000)
        const ms = Math.round(performance.now() - t0)
        const rd = await rpc(SOCK_CLIENT, 'remoteDesktop')
        const [hStat, cStat] = await Promise.all([
          rpc(SOCK_HOST, 'status'),
          rpc(SOCK_CLIENT, 'status'),
        ])
        const pass =
          settled.routeInfo.routeKind !== 'p2p' &&
          cStat.routeInfo?.online === true &&
          rd.failedClosed === true
        const diagReason =
          cStat.connection?.p2p?.reason ?? hStat.sessions[0]?.p2p?.reason ?? 'unknown'
        const note = `relay fallback (${diagReason}), RD fail-closed`
        console.log(
          `${pass ? 'ok  ' : 'FAIL'} ${name.padEnd(48)} ${String(ms).padStart(5)} ms  ${note}`,
        )
        results.push({
          name,
          pass,
          outcome: 'relay-fallback',
          ms,
          note,
          details: {
            hostProbedNat: hostProbe.diag.nat,
            clientProbedNat: clientProbe.diag.nat,
            hostP2pDiag: hStat.sessions[0]?.p2p ?? null,
            clientP2pDiag: cStat.connection?.p2p ?? null,
            remoteDesktopFailClosed: rd,
          },
        })
      }
      await rpc(SOCK_CLIENT, 'disconnect')
    }
  }

  if (suite === 'all' || suite === 'faults' || suite === 'quick') {
    configureNat(
      'ns-nat-a',
      'veth-na-wan',
      'veth-na-lan',
      '10.10.1.2',
      '203.0.113.3',
      'port-restricted-cone',
    )
    configureNat(
      'ns-nat-b',
      'veth-nb-wan',
      'veth-nb-lan',
      '10.10.2.2',
      '203.0.113.2',
      'port-restricted-cone',
    )

    // Fault 1: Primary STUN server blackholed
    const stunName = 'fault: primary STUN blackholed failover'
    if (matchesFilter(stunName)) {
      await rpc(SOCK_WAN, 'setStunDrop', { stun1: true, stun2: false })
      await rpc(SOCK_HOST, 'resetTracking')
      const [hProbe, cProbe] = await Promise.all([
        rpc(SOCK_HOST, 'probeStun'),
        rpc(SOCK_CLIENT, 'probeStun'),
      ])
      const t0 = performance.now()
      await rpc(SOCK_CLIENT, 'connect', { credentials: creds, compareAfterMs: 40 })
      const upgraded = await waitFor(async () => {
        const s = await rpc(SOCK_CLIENT, 'status')
        return s.routeInfo?.online && s.routeInfo?.routeKind === 'p2p' ? s : null
      }, 12_000)
      const ms = Math.round(performance.now() - t0)
      await rpc(SOCK_CLIENT, 'disconnect')
      await rpc(SOCK_WAN, 'setStunDrop', { stun1: false, stun2: false })

      const pass =
        cProbe.ranked[0] === 'stun:203.0.113.11:3478' &&
        hProbe.ranked[0] === 'stun:203.0.113.11:3478' &&
        upgraded.routeInfo.routeKind === 'p2p'
      const note = `ranked[0]=${cProbe.ranked[0]}`
      console.log(
        `${pass ? 'ok  ' : 'FAIL'} ${stunName.padEnd(48)} ${String(ms).padStart(5)} ms  ${note}`,
      )
      results.push({
        name: stunName,
        pass,
        outcome: 'p2p',
        ms,
        note,
        details: { clientRanked: cProbe.ranked, hostRanked: hProbe.ranked },
      })
    }

    // Fault 2: 60 dummy virtual NIC IPs flood
    const nicName = 'fault: 60 virtual NIC private IPs (srflx quota)'
    if (matchesFilter(nicName)) {
      sh(`
        nsenter --net=/var/run/netns/ns-client sh -e -c '
          ip link add dummy0 type dummy
          ip link set dummy0 up
          for i in $(seq 1 60); do
            ip addr add 10.99.0.$i/24 dev dummy0
          done
        '
      `)
      await rpc(SOCK_HOST, 'resetTracking')
      const t0 = performance.now()
      await rpc(SOCK_CLIENT, 'connect', { credentials: creds, compareAfterMs: 40 })
      const upgraded = await waitFor(async () => {
        const s = await rpc(SOCK_CLIENT, 'status')
        return s.routeInfo?.online && s.routeInfo?.routeKind === 'p2p' ? s : null
      }, 12_000)
      const ms = Math.round(performance.now() - t0)
      sh('nsenter --net=/var/run/netns/ns-client ip link del dummy0')
      await rpc(SOCK_CLIENT, 'disconnect')

      const srflx = extractCandidatesByType(upgraded.localCandidates, 'srflx')
      const pass =
        upgraded.ipsCount === 61 && srflx.length >= 1 && upgraded.routeInfo.routeKind === 'p2p'
      const note = `${upgraded.ipsCount} NIC IPs -> srflx ${srflx[0] ?? '?'} preserved`
      console.log(
        `${pass ? 'ok  ' : 'FAIL'} ${nicName.padEnd(48)} ${String(ms).padStart(5)} ms  ${note}`,
      )
      results.push({
        name: nicName,
        pass,
        outcome: 'p2p',
        ms,
        note,
        details: { ipsCount: upgraded.ipsCount, srflx },
      })
    }

    // Fault 3: Cross-border / cross-ISP high-latency P2P (240ms via tc netem) vs fast 2ms BGP relay
    const slowP2pName = 'fault: slow P2P (240ms) keeps fast relay -> retryP2p'
    if (matchesFilter(slowP2pName)) {
      let tcAvailable = true
      /** @type {unknown} */
      let tcSetupError = null
      try {
        sh(`
          nsenter --net=/var/run/netns/ns-nat-b sh -e -c '
            tc qdisc add dev veth-nb-wan root handle 1: prio
            tc qdisc add dev veth-nb-wan parent 1:3 handle 30: netem delay 240ms
            tc filter add dev veth-nb-wan protocol ip parent 1:0 prio 3 u32 match ip dst 203.0.113.2/32 flowid 1:3
          '
        `)
      } catch (err) {
        tcAvailable = false
        tcSetupError = err
      }
      if (!tcAvailable) {
        const msg = tcSetupError instanceof Error ? tcSetupError.message : String(tcSetupError)
        const note = `tc netem unavailable: ${msg.split('\n')[0] ?? 'failed'}`
        console.log(`FAIL ${slowP2pName.padEnd(48)}     0 ms  ${note}`)
        results.push({
          name: slowP2pName,
          pass: false,
          outcome: 'tc-netem-unavailable',
          ms: 0,
          note,
          details: { error: msg },
        })
      } else {
        try {
          await rpc(SOCK_HOST, 'resetTracking')
          const t0 = performance.now()
          await rpc(SOCK_CLIENT, 'connect', { credentials: creds, compareAfterMs: 40 })
          const keptRelay = await waitFor(async () => {
            const s = await rpc(SOCK_CLIENT, 'status')
            return s.routeInfo?.online && s.connection?.p2p?.state === 'slower_than_relay'
              ? s
              : null
          }, 12_000)
          const ftViaRelay = await rpc(SOCK_CLIENT, 'fileTransfer', { sizeBytes: 16_384 })

          // Clear cross-border delay and trigger one-click retryP2p()
          sh('nsenter --net=/var/run/netns/ns-nat-b tc qdisc del dev veth-nb-wan root')
          tcAvailable = false
          await rpc(SOCK_CLIENT, 'retryP2p')
          const upgraded = await waitFor(async () => {
            const s = await rpc(SOCK_CLIENT, 'status')
            return s.routeInfo?.online && s.routeInfo?.routeKind === 'p2p' ? s : null
          }, 10_000)
          const ms = Math.round(performance.now() - t0)
          await rpc(SOCK_CLIENT, 'disconnect')

          const p2pMs = keptRelay.connection?.p2p?.p2pRtt ?? 0
          const relayMs = keptRelay.connection?.p2p?.relayRtt ?? 0
          const pass =
            keptRelay.routeInfo.onOfficialRelay === true &&
            p2pMs >= 200 &&
            relayMs < 50 &&
            ftViaRelay.viaOfficialRelay === true &&
            upgraded.routeInfo.routeKind === 'p2p'
          const note = `p2p=${p2pMs}ms > relay=${relayMs}ms kept relay -> fast retryP2p`
          console.log(
            `${pass ? 'ok  ' : 'FAIL'} ${slowP2pName.padEnd(48)} ${String(ms).padStart(5)} ms  ${note}`,
          )
          results.push({
            name: slowP2pName,
            pass,
            outcome: 'relay-kept-by-speed',
            ms,
            note,
            details: {
              p2pRttMs: p2pMs,
              relayRttMs: relayMs,
              dataLaneUsedFastRelay: ftViaRelay.viaOfficialRelay,
            },
          })
        } finally {
          if (tcAvailable) {
            try {
              sh('nsenter --net=/var/run/netns/ns-nat-b tc qdisc del dev veth-nb-wan root')
            } catch {
              // Ignore cleanup errors.
            }
          }
        }
      }
    }

    // Fault 4: Enterprise UDP block -> live unblock -> one-click retryP2p()
    const retryName = 'fault: UDP block -> unblock -> retryP2p()'
    if (suite !== 'quick' && matchesFilter(retryName)) {
      configureNat(
        'ns-nat-b',
        'veth-nb-wan',
        'veth-nb-lan',
        '10.10.2.2',
        '203.0.113.2',
        'udp-blocked',
      )
      await rpc(SOCK_HOST, 'resetTracking')
      const blockedProbe = await rpc(SOCK_CLIENT, 'probeStun')
      await rpc(SOCK_CLIENT, 'connect', { credentials: creds, compareAfterMs: 40 })
      const whileBlocked = await waitFor(async () => {
        const s = await rpc(SOCK_CLIENT, 'status')
        return s.routeInfo?.online && s.connection?.p2p?.state === 'failed' ? s : null
      }, 22_000)

      configureNat(
        'ns-nat-b',
        'veth-nb-wan',
        'veth-nb-lan',
        '10.10.2.2',
        '203.0.113.2',
        'port-restricted-cone',
      )
      const tRetry = performance.now()
      await rpc(SOCK_CLIENT, 'retryP2p')
      const recovered = await waitFor(async () => {
        const s = await rpc(SOCK_CLIENT, 'status')
        return s.routeInfo?.online && s.routeInfo?.routeKind === 'p2p' ? s : null
      }, 10_000)
      const ms = Math.round(performance.now() - tRetry)
      await rpc(SOCK_CLIENT, 'disconnect')

      const pass =
        blockedProbe.diag.nat === 'udp_blocked' &&
        whileBlocked.connection?.p2p?.reason === 'udp_blocked' &&
        recovered.p2pDiag.nat === 'cone' &&
        recovered.routeInfo.routeKind === 'p2p'
      const note = `udp_blocked -> retryP2p upgraded in ${ms} ms`
      console.log(
        `${pass ? 'ok  ' : 'FAIL'} ${retryName.padEnd(48)} ${String(ms).padStart(5)} ms  ${note}`,
      )
      results.push({
        name: retryName,
        pass,
        outcome: 'p2p-recovered',
        ms,
        note,
        details: {
          blockedReason: whileBlocked.connection?.p2p?.reason,
          recoveredNat: recovered.p2pDiag.nat,
          retryUpgradeMs: ms,
        },
      })
    }
  }

  const passed = results.filter((r) => r.pass).length
  const summary = {
    suite,
    passed,
    total: results.length,
    rfc3489Checks: rfcChecks,
    results,
  }
  if (values.out) {
    fs.writeFileSync(values.out, `${JSON.stringify(summary, null, 2)}\n`)
  }
  console.log(
    `\n${results.length > 0 && passed === results.length ? 'PASSED' : 'FAILED'}: ${passed}/${results.length} scenarios`,
  )
  if (results.length === 0 || passed !== results.length) process.exitCode = 1
} finally {
  for (const proc of children) {
    try {
      proc.kill('SIGKILL')
    } catch {
      // Ignore already exited child.
    }
  }
  try {
    fs.rmSync(RUN_DIR, { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors.
  }
}
