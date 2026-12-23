#!/usr/bin/env bun
/**
 * Long-running Teron call monitor.
 *
 * Logs in with 1-2 accounts in real browsers (fake camera/mic), optionally joins a call,
 * and records for hours: HTTP probes, WebSocket drops, failed/5xx requests, console errors
 * and WebRTC stats (state, RTT, loss, jitter, bitrate). Optionally polls the server over SSH.
 * Output: JSONL events + periodic and final summary in the output directory.
 *
 * See README.md for usage.
 */
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'

const run = promisify(execFile)

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: process.env.TERON_URL ?? 'https://teron.app' },
    workspace: { type: 'string', default: process.env.TERON_WORKSPACE },
    room: { type: 'string', default: 'Sala de reunião 3' },
    // Where to go to be in a call. Invite/meeting link or a workbench URL. Both accounts open it.
    'call-url': { type: 'string', default: process.env.TERON_CALL_URL },
    hours: { type: 'string', default: '4' },
    'probe-interval': { type: 'string', default: '30' },
    'stats-interval': { type: 'string', default: '5' },
    ssh: { type: 'string', default: process.env.TERON_SSH }, // e.g. "simint"
    out: { type: 'string', default: 'monitor-out' },
    headed: { type: 'boolean', default: false },
    share: { type: 'boolean', default: false }, // account #1 tries to share screen (best effort)
    chromium: { type: 'string', default: process.env.CHROMIUM_PATH }
  }
})

// TERON_ACCOUNTS="email1:pass1,email2:pass2" (split on first ':' only)
const accounts = (process.env.TERON_ACCOUNTS ?? '')
  .split(',')
  .filter(Boolean)
  .map((a) => {
    const i = a.indexOf(':')
    return { email: a.slice(0, i), password: a.slice(i + 1) }
  })
if (accounts.length === 0 || accounts.length > 2) {
  console.error('Set TERON_ACCOUNTS="email:password[,email:password]" (1 or 2 accounts)')
  process.exit(2)
}

const base = args.url!.replace(/\/$/, '')
const endAt = Date.now() + Number(args.hours) * 3600_000
const outDir = join(args.out!, new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(outDir, { recursive: true })
const eventsFile = join(outDir, 'events.jsonl')

const counts = new Map<string, number>()
function log (kind: string, who: string, data: Record<string, unknown> = {}, bad = true): void {
  const ev = { t: new Date().toISOString(), kind, who, ...data }
  appendFileSync(eventsFile, JSON.stringify(ev) + '\n')
  if (bad) {
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
    console.log(`[${ev.t}] ${who} ${kind} ${JSON.stringify(data).slice(0, 200)}`)
  }
}

// ---------- HTTP probes (no browser) ----------
async function timed (name: string, f: () => Promise<Response>, okStatus: (s: number) => boolean = (s) => s < 400): Promise<void> {
  const t0 = performance.now()
  try {
    const r = await f()
    const ms = Math.round(performance.now() - t0)
    const ok = okStatus(r.status)
    log(ok ? 'probe.ok' : 'probe.bad', 'http', { name, status: r.status, ms }, !ok)
    if (ok && ms > 3000) log('probe.slow', 'http', { name, ms })
  } catch (e: any) {
    log('probe.error', 'http', { name, error: String(e?.cause?.code ?? e?.message ?? e), ms: Math.round(performance.now() - t0) })
  }
}

async function httpProbes (): Promise<void> {
  const cfgRes = await fetch(`${base}/config.json`, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
  const cfg: any = await cfgRes?.json().catch(() => undefined)
  const t = AbortSignal.timeout.bind(AbortSignal, 10_000)
  await Promise.all([
    timed('front', async () => await fetch(base, { signal: t() })),
    timed('config.json', async () => await fetch(`${base}/config.json`, { signal: t() })),
    ...(cfg?.ACCOUNTS_URL !== undefined
      ? [timed('accounts', async () => await fetch(cfg.ACCOUNTS_URL, { signal: t() }), (s) => s < 500)]
      : []),
    ...(cfg?.LIVEKIT_WS !== undefined
      ? [timed('livekit', async () => await fetch(String(cfg.LIVEKIT_WS).replace(/^ws/, 'http'), { signal: t() }))]
      : []),
    ...(cfg?.LOVE_ENDPOINT !== undefined
      ? [timed('love', async () => await fetch(`${cfg.LOVE_ENDPOINT}/getToken`, { method: 'POST', signal: t() }), (s) => s < 500)]
      : [])
  ])
}

// ---------- Server side over SSH (optional, read-only) ----------
let lkSince = new Date().toISOString()
async function serverProbe (host: string): Promise<void> {
  const script = [
    `echo LOAD $(cut -d' ' -f1 /proc/loadavg)`,
    `echo DISK $(df --output=pcent / | tail -1 | tr -dc 0-9)`,
    `echo LK_STATE $(docker inspect -f '{{.State.Status}}' teron-livekit-1)`,
    `docker logs --since '${lkSince}' teron-livekit-1 2>&1 | grep -oE 'reason": "[A-Z_]+"|error reading data channel|NEGOTIATE_FAILED' | sort | uniq -c | sed 's/^/LK /'`,
    `docker logs --since 5m teron-transactor-1 2>&1 | grep -c 'session hang' | sed 's/^/HANG /'`
  ].join('; ')
  lkSince = new Date().toISOString()
  try {
    const { stdout } = await run('ssh', ['-o', 'ConnectTimeout=25', '-o', 'BatchMode=yes', host, script], { timeout: 60_000 })
    const lk: Record<string, number> = {}
    const m: Record<string, string> = {}
    for (const line of stdout.split('\n')) {
      const x = line.match(/^LK\s+(\d+)\s+(.*)$/)
      if (x !== null) lk[x[2]] = Number(x[1])
      else {
        const [k, ...v] = line.split(' ')
        if (k !== '') m[k] = v.join(' ')
      }
    }
    const disk = Number(m.DISK)
    const bad = Number(m.LOAD) > 12 || disk >= 90 || m.LK_STATE !== 'running' || Number(m.HANG) > 3
    log('server', 'ssh', { load: Number(m.LOAD), diskPct: disk, livekit: m.LK_STATE, hang5m: Number(m.HANG), lk }, bad)
    for (const [k, n] of Object.entries(lk)) {
      if (/DUPLICATE_IDENTITY|NEGOTIATE_FAILED|PEER_CONNECTION_DISCONNECTED|data channel/.test(k)) log('server.livekit', 'ssh', { event: k, n })
    }
  } catch (e: any) {
    log('server.error', 'ssh', { error: String(e?.message ?? e).slice(0, 150) })
  }
}

// ---------- Browser clients ----------
// Wrap RTCPeerConnection to keep every instance reachable for stats sampling.
const initScript = `
(() => {
  const Orig = window.RTCPeerConnection
  if (!Orig || window.__pcs) return
  window.__pcs = []
  window.RTCPeerConnection = function (...a) {
    const pc = new Orig(...a)
    window.__pcs.push(pc)
    return pc
  }
  window.RTCPeerConnection.prototype = Orig.prototype
})()
`

interface Client { name: string, page: Page, ctx: BrowserContext, last: Map<string, { bytes: number, ts: number }>, inCall: boolean }

async function login (c: Client, acc: { email: string, password: string }): Promise<void> {
  const { page } = c
  await page.goto(`${base}/entrar`, { waitUntil: 'load', timeout: 60_000 })
  const email = page.locator('input[name=email]')
  const pass = page.locator('input[name=current-password]')
  await email.waitFor({ state: 'visible', timeout: 60_000 })
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {})
  // Switch to password mode first (the toggle may re-render the form), then fill and verify.
  if (!(await pass.isVisible())) await page.getByTestId('auth-method-toggle').click()
  await pass.waitFor({ state: 'visible', timeout: 15_000 })
  // Typing before hydration gets wiped by React: retry until the values stick.
  let stuck = false
  for (let attempt = 0; attempt < 8 && !stuck; attempt++) {
    await email.fill(acc.email)
    await pass.fill(acc.password)
    await page.waitForTimeout(1000)
    stuck = (await email.inputValue()) === acc.email && (await pass.inputValue()) === acc.password
  }
  const submit = page.getByTestId('auth-submit')
  try {
    if (!stuck) throw new Error('fields did not keep their value')
    await page.waitForFunction(() => !(document.querySelector('[data-testid=auth-submit]') as HTMLButtonElement | null)?.disabled, undefined, { timeout: 10_000 })
  } catch {
    throw new Error(`login not ready at ${page.url()} (email kept: ${(await email.inputValue()) !== ''}, password kept: ${(await pass.inputValue()) !== ''})`)
  }
  await submit.click()
  // Login ends in a full navigation to /workbench/<ws>; with several workspaces a list shows first.
  const wsButton = page.getByTestId('auth-workspace').filter({ hasText: args.workspace ?? 'simintermediacoes' }).first()
  const reached = await Promise.race([
    page.waitForURL((u) => u.pathname.startsWith('/workbench'), { timeout: 60_000 }).then(() => 'workbench'),
    wsButton.waitFor({ state: 'visible', timeout: 60_000 }).then(() => 'list')
  ]).catch(() => undefined)
  if (reached === 'list') {
    await wsButton.click()
    await page.waitForURL((u) => u.pathname.startsWith('/workbench'), { timeout: 60_000 })
  } else if (reached === undefined) {
    throw new Error(`login did not reach workbench, stuck at ${page.url()}`)
  }
  // Let the workbench finish loading so the session is fully stored before navigating elsewhere.
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {})
  log('login.ok', c.name, {}, false)
}

async function startClient (index: number, acc: { email: string, password: string }): Promise<Client> {
  const name = `user${index + 1}`
  const browser = await chromium.launch({
    headless: !args.headed,
    executablePath: args.chromium,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--auto-select-desktop-capture-source=Entire screen',
      '--auto-select-tab-capture-source-by-title=Teron',
      '--autoplay-policy=no-user-gesture-required'
    ]
  })
  const ctx = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(initScript)
  const page = await ctx.newPage()
  const c: Client = { name, page, ctx, last: new Map(), inCall: false }

  page.on('websocket', (ws) => {
    const u = ws.url().replace(/token=[^&]+/, 'token=…').slice(0, 120)
    ws.on('close', () => log('ws.close', name, { url: u }))
    ws.on('socketerror', (e) => log('ws.error', name, { url: u, error: e }))
  })
  page.on('requestfailed', (r) => {
    const f = r.failure()?.errorText ?? ''
    if (f.includes('ERR_ABORTED')) return
    log('request.failed', name, { url: r.url().slice(0, 120), error: f })
  })
  page.on('response', (r) => {
    if (r.status() >= 500 || r.status() === 429) log('http.' + r.status(), name, { url: r.url().slice(0, 120) })
  })
  page.on('pageerror', (e) => log('page.error', name, { error: e.message.slice(0, 200) }))
  page.on('console', (m) => {
    const txt = m.text()
    if (m.type() === 'error' && /livekit|webrtc|ice|rtc|signal|reconnect|disconnect|room/i.test(txt)) {
      log('console.error', name, { text: txt.slice(0, 200) })
    }
  })
  page.on('crash', () => log('page.crash', name))

  await login(c, acc)
  return c
}

// An auth link (/entrar?mode=auth&token=...&navigateUrl=...) would switch the session to the token's
// account, so only its navigateUrl destination is used, after logging in with our own accounts.
function resolveCallUrl (raw: string): string {
  try {
    const u = new URL(raw, base)
    const nav = u.searchParams.get('navigateUrl')
    if (nav === null) return u.toString()
    const d = JSON.parse(decodeURIComponent(nav)) as { path: string[], query?: Record<string, string>, fragment?: string }
    const dest = new URL(`${base}/${d.path.map(encodeURIComponent).join('/')}`)
    for (const [k, v] of Object.entries(d.query ?? {})) dest.searchParams.set(k, v)
    if (d.fragment !== undefined && d.fragment !== '') dest.hash = d.fragment
    return dest.toString()
  } catch {
    return raw
  }
}

async function joinCall (c: Client): Promise<void> {
  if (args['call-url'] === undefined && args.workspace === undefined) return
  // Workspace url segment: --workspace, or taken from the call link path (/workbench/<workspace>/...)
  const ws = args.workspace ?? new URL(resolveCallUrl(args['call-url']!)).pathname.split('/')[2]
  const url = `${base}/workbench/${ws}/love`
  await c.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  // Floor view: click the room card, then "Iniciar reunião" (first one in) or "Participar da reunião".
  // The room name can also appear outside the card (and the floor re-renders when people move),
  // so try every visible match until the room page shows its button.
  const action = c.page.getByRole('button', { name: /iniciar reuni|participar da reuni|start meeting|join meeting/i }).first()
  const matches = c.page.getByText(args.room!, { exact: true })
  await matches.first().waitFor({ state: 'visible', timeout: 60_000 })
  let label: string | undefined
  for (let attempt = 0; attempt < 4 && label === undefined; attempt++) {
    const count = await matches.count()
    await matches.nth(attempt % Math.max(count, 1)).click({ timeout: 10_000 }).catch(() => {})
    label = await action.innerText({ timeout: 10_000 }).catch(() => undefined)
  }
  if (label === undefined) {
    const screenshot = join(outDir, `${c.name}-no-join-button.png`)
    await c.page.screenshot({ path: screenshot }).catch(() => {})
    const buttons = (await c.page.getByRole('button').allInnerTexts().catch(() => [])).map((t) => t.trim()).filter(Boolean)
    log('call.error', c.name, { error: 'no start/join button found', url: c.page.url(), screenshot, buttons })
    return
  }
  await action.click()
  c.inCall = true
  log('call.join', c.name, { room: args.room, button: label.trim() }, false)
  await c.page.waitForTimeout(5000)
}

async function shareScreen (c: Client): Promise<void> {
  try {
    await c.page.getByRole('button', { name: /^(share|compartilhar)$/i }).first().click({ timeout: 15_000 })
    log('share.start', c.name, {}, false)
  } catch (e: any) {
    log('share.error', c.name, { error: String(e.message).slice(0, 150) })
  }
}

let inboundSeen = new Map<string, number>()
async function sampleStats (c: Client): Promise<void> {
  let data: any[]
  try {
    data = await c.page.evaluate(async () => {
      const out: any[] = []
      for (const pc of (window as any).__pcs ?? []) {
        if (pc.connectionState === 'closed') continue
        const rows: any[] = []
        const stats = await pc.getStats()
        stats.forEach((s: any) => rows.push(s))
        out.push({ conn: pc.connectionState, ice: pc.iceConnectionState, rows })
      }
      return out
    })
  } catch (e: any) {
    log('stats.error', c.name, { error: String(e.message).slice(0, 100) })
    return
  }
  const now = Date.now()
  data.forEach((pc, i) => {
    if (pc.conn === 'failed' || pc.conn === 'disconnected' || pc.ice === 'failed' || pc.ice === 'disconnected') {
      log('rtc.state', c.name, { pc: i, conn: pc.conn, ice: pc.ice })
    }
    let rtt: number | undefined
    let lost = 0
    let jitter = 0
    let inBps = 0
    let outBps = 0
    let relay = false
    for (const r of pc.rows) {
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') rtt = r.currentRoundTripTime
      if (r.type === 'local-candidate' && r.candidateType === 'relay') relay = true
      if (r.type === 'inbound-rtp') {
        lost += r.packetsLost ?? 0
        jitter = Math.max(jitter, r.jitter ?? 0)
        inBps += rate(c, `${i}in${r.id}`, r.bytesReceived, now)
        const prev = inboundSeen.get(`${c.name}${i}${r.id}`)
        if (prev !== undefined && r.packetsReceived === prev && r.kind !== 'video') log('rtc.stalled', c.name, { pc: i, kind: r.kind })
        inboundSeen.set(`${c.name}${i}${r.id}`, r.packetsReceived)
      }
      if (r.type === 'outbound-rtp') outBps += rate(c, `${i}out${r.id}`, r.bytesSent, now)
    }
    const bad = (rtt ?? 0) > 0.4 || jitter > 0.05
    log('rtc.stats', c.name, { pc: i, conn: pc.conn, rttMs: rtt === undefined ? undefined : Math.round(rtt * 1000), lost, jitterMs: Math.round(jitter * 1000), inKbps: Math.round(inBps / 125), outKbps: Math.round(outBps / 125), relay }, bad)
  })
  if (c.inCall && data.length === 0) log('rtc.none', c.name, {})
}

function rate (c: Client, key: string, bytes: number | undefined, ts: number): number {
  const prev = c.last.get(key)
  c.last.set(key, { bytes: bytes ?? 0, ts })
  if (prev === undefined || bytes === undefined || ts <= prev.ts) return 0
  return Math.max(0, ((bytes - prev.bytes) * 8000) / (ts - prev.ts))
}

// ---------- Main ----------
const clients: Client[] = []
let stopping = false
async function finish (): Promise<void> {
  if (stopping) return
  stopping = true
  const summary = Object.fromEntries([...counts.entries()].sort())
  appendFileSync(eventsFile, JSON.stringify({ t: new Date().toISOString(), kind: 'summary', counts: summary }) + '\n')
  console.log('\n=== SUMMARY ===\n' + (Object.keys(summary).length === 0 ? 'no problems recorded' : JSON.stringify(summary, null, 2)))
  console.log(`events: ${eventsFile}`)
  await Promise.allSettled(clients.map(async (c) => await c.ctx.browser()?.close()))
  process.exit(counts.size === 0 ? 0 : 1)
}
process.on('SIGINT', () => void finish())
process.on('SIGTERM', () => void finish())

console.log(`Monitoring ${base} for ${args.hours}h with ${accounts.length} account(s). Output: ${outDir}`)
for (const [i, acc] of accounts.entries()) {
  try {
    const c = await startClient(i, acc)
    clients.push(c)
    await joinCall(c)
  } catch (e: any) {
    log('startup.error', `user${i + 1}`, { error: String(e.message).slice(0, 200) })
  }
}
if (clients.length === 0) {
  console.error('No browser client started; aborting (see startup.error above).')
  await finish()
}
if (args.share && clients[0] !== undefined) await shareScreen(clients[0])

const every = (sec: number, f: () => Promise<void>): void => {
  const tick = (): void => {
    if (stopping) return
    f().catch((e) => log('monitor.error', 'self', { error: String(e?.message ?? e).slice(0, 150) })).finally(() => setTimeout(tick, sec * 1000))
  }
  tick()
}
every(Number(args['probe-interval']), httpProbes)
every(Number(args['stats-interval']), async () => { await Promise.all(clients.map(sampleStats)) })
if (args.ssh !== undefined) every(60, async () => { await serverProbe(args.ssh!) })
every(300, async () => {
  const s = Object.fromEntries([...counts.entries()].sort())
  console.log(`[${new Date().toISOString()}] still running, problems so far: ${JSON.stringify(s)}`)
})

while (Date.now() < endAt && !stopping) await new Promise((r) => setTimeout(r, 1000))
await finish()
