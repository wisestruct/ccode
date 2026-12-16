import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { startServer, stopServerRuntimeForShutdown } from '../index.js'
import { H5AccessService } from '../services/h5AccessService.js'
import { clearFilesystemAccessRootsForTests } from '../services/filesystemAccessRoots.js'
import { ServerAdminAuthService } from '../services/serverAdminAuthService.js'
import { serverPairingService, serverWsTicketService } from '../services/serverPairingService.js'
import {
  getServerCapabilities,
  SERVER_MODE_ENV,
  WORKSPACE_ROOTS_ENV,
} from '../services/serverRuntimeMode.js'

let tempRoot = ''
let server: ReturnType<typeof startServer> | null = null
let baseUrl = ''
let wsBaseUrl = ''
let admin: Awaited<ReturnType<ServerAdminAuthService['createToken']>>
let revoker: Awaited<ReturnType<ServerAdminAuthService['createToken']>>
const sockets = new Set<WebSocket>()
const savedEnv: Record<string, string | undefined> = {}
const envKeys = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_H5_DIST_DIR',
  'HOME',
  'USERPROFILE',
  'NODE_ENV',
  SERVER_MODE_ENV,
  WORKSPACE_ROOTS_ENV,
  'SERVER_AUTH_REQUIRED',
  'CC_HAHA_SERVER_ADMIN_TOKEN',
  'CC_HAHA_SERVER_AUTO_BOOTSTRAP',
  'CC_HAHA_LOCAL_ACCESS_TOKEN',
  'CC_HAHA_PET_ACCESS_TOKEN',
  'CC_HAHA_TRUSTED_RENDERER_ORIGIN',
  'ANTHROPIC_API_KEY',
  'SHELL',
]

beforeEach(async () => {
  for (const key of envKeys) savedEnv[key] = process.env[key]
  serverPairingService.clear()
  serverWsTicketService.clear()
  clearFilesystemAccessRootsForTests()
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-terminal-route-'))
  const configDir = path.join(tempRoot, '.claude')
  const workspace = path.join(tempRoot, 'workspace')
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(workspace, { recursive: true })

  process.env.HOME = tempRoot
  process.env.USERPROFILE = tempRoot
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.CLAUDE_H5_DIST_DIR = path.join(tempRoot, 'missing-h5-dist')
  process.env.NODE_ENV = 'test'
  process.env[SERVER_MODE_ENV] = 'remote'
  process.env[WORKSPACE_ROOTS_ENV] = workspace
  process.env.CC_HAHA_SERVER_AUTO_BOOTSTRAP = '0'
  delete process.env.CC_HAHA_SERVER_ADMIN_TOKEN
  delete process.env.SERVER_AUTH_REQUIRED
  delete process.env.CC_HAHA_LOCAL_ACCESS_TOKEN
  delete process.env.CC_HAHA_PET_ACCESS_TOKEN
  delete process.env.CC_HAHA_TRUSTED_RENDERER_ORIGIN
  delete process.env.ANTHROPIC_API_KEY
  process.env.SHELL = '/bin/sh'

  const auth = new ServerAdminAuthService()
  admin = await auth.createToken('terminal-admin')
  revoker = await auth.createToken('terminal-revoker')
  server = startServer(0, '127.0.0.1')
  baseUrl = `http://127.0.0.1:${server.port}`
  wsBaseUrl = `ws://127.0.0.1:${server.port}`
})

afterEach(async () => {
  for (const socket of sockets) {
    try { socket.close() } catch {}
  }
  sockets.clear()
  await stopServerRuntimeForShutdown({ waitForCli: false })
  server?.stop(true)
  server = null
  serverPairingService.clear()
  serverWsTicketService.clear()
  clearFilesystemAccessRootsForTests()
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function issueTicket(headers: Record<string, string> = {}): Promise<string> {
  const response = await fetch(`${baseUrl}/api/server-auth/ws-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${admin.token}`, ...headers },
  })
  expect(response.status).toBe(200)
  const body = await response.json() as { ticket: string }
  return body.ticket
}

async function openTerminal(ticket: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  const socket = new WebSocket(
    `${wsBaseUrl}/ws/terminal?ticket=${encodeURIComponent(ticket)}`,
    { headers },
  )
  sockets.add(socket)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out opening terminal WebSocket')), 5_000)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('Terminal WebSocket failed to open'))
    })
  })
  return socket
}

function upgradeRequest(query = '', headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/ws/terminal${query}`, {
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      ...headers,
    },
  })
}

function waitForClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for terminal WebSocket close')), 5_000)
    socket.addEventListener('close', event => {
      clearTimeout(timer)
      resolve({ code: event.code, reason: event.reason })
    })
  })
}

function waitForMessage(socket: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage)
      reject(new Error(`Timed out waiting for terminal ${type} message`))
    }, 5_000)
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>
      if (message.type !== type) return
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      resolve(message)
    }
    socket.addEventListener('message', onMessage)
  })
}

describe('remote terminal WebSocket routing and authorization', () => {
  test('advertises remote-only capability and accepts a same-origin web-admin single-use ticket', async () => {
    expect(getServerCapabilities({ serverMode: 'local', env: {} }).remoteTerminal).toBe(false)
    expect(getServerCapabilities({ serverMode: 'remote', env: {} }).remoteTerminal).toBe(true)
    const status = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${admin.token}`, Origin: 'file://' },
    })
    expect(status.status).toBe(200)
    expect((await status.json() as { capabilities: { remoteTerminal: boolean } }).capabilities.remoteTerminal).toBe(true)

    const webAdminHeaders = {
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
      'X-Forwarded-For': '203.0.113.40',
    }
    const ticket = await issueTicket(webAdminHeaders)
    const socket = await openTerminal(ticket, webAdminHeaders)
    expect(socket.readyState).toBe(WebSocket.OPEN)
    expect((await upgradeRequest(`?ticket=${encodeURIComponent(ticket)}`, webAdminHeaders)).status).toBe(403)
    socket.close()
  })

  test('closes a live terminal with 4001 when its admin token is revoked', async () => {
    const headers = { Origin: 'file://', 'X-Forwarded-For': '203.0.113.41' }
    const ticket = await issueTicket(headers)
    const socket = await openTerminal(ticket, headers)
    const closed = waitForClose(socket)
    const response = await fetch(`${baseUrl}/api/server-auth/tokens/${admin.record.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${revoker.token}`, Origin: 'file://' },
    })
    expect(response.status).toBe(200)
    expect(await closed).toEqual({ code: 4001, reason: 'Admin token revoked' })
  })

  test('requires a ticket in remote mode instead of long-lived query or bearer credentials', async () => {
    expect((await upgradeRequest()).status).toBe(401)
    expect((await upgradeRequest(`?token=${encodeURIComponent(admin.token)}`, {
      Origin: 'file://', 'X-Forwarded-For': '203.0.113.42',
    })).status).toBe(403)
    expect((await upgradeRequest(`?localToken=${encodeURIComponent(admin.token)}`, {
      Origin: 'file://', 'X-Forwarded-For': '203.0.113.42',
    })).status).toBe(403)
    expect((await upgradeRequest('', {
      Authorization: `Bearer ${admin.token}`,
      Origin: 'file://',
      'X-Forwarded-For': '203.0.113.42',
    })).status).toBe(401)

    const ticket = await issueTicket()
    expect((await upgradeRequest(`?ticket=${encodeURIComponent(ticket)}`, {
      Authorization: `Bearer ${admin.token}`,
      Origin: 'https://attacker.example',
      'X-Forwarded-For': '203.0.113.42',
    })).status).toBe(403)
  })

  test('allows native file and null origins only with an authenticated remote-desktop ticket', async () => {
    for (const origin of ['file://', 'null']) {
      const headers = { Origin: origin, 'X-Forwarded-For': '203.0.113.43' }
      const ticket = await issueTicket(headers)
      const socket = await openTerminal(ticket, headers)
      expect(socket.readyState).toBe(WebSocket.OPEN)
      socket.close()
    }
    expect((await upgradeRequest('', {
      Origin: 'file://', 'X-Forwarded-For': '203.0.113.43',
    })).status).toBe(403)
  })

  test('rejects valid H5, pet, and legacy SDK-query credentials at the terminal route', async () => {
    process.env.CC_HAHA_PET_ACCESS_TOKEN = 'pet-terminal-fixture'
    expect((await upgradeRequest('', {
      Authorization: 'Bearer pet-terminal-fixture',
      'X-Forwarded-For': '203.0.113.44',
    })).status).toBe(403)

    const h5 = new H5AccessService()
    const enabled = await h5.enable()
    const phoneOrigin = 'https://phone.terminal.fixture'
    await h5.updateSettings({ allowedOrigins: [phoneOrigin] })
    expect((await upgradeRequest('', {
      Authorization: `Bearer ${enabled.token}`,
      Origin: phoneOrigin,
      'X-Forwarded-For': '203.0.113.44',
    })).status).toBe(403)

    expect((await upgradeRequest('?token=internal-sdk-token', {
      Origin: 'file://', 'X-Forwarded-For': '203.0.113.44',
    })).status).toBe(403)
  })

  test.skipIf(process.platform === 'win32')('carries native PTY input, output, resize, and exit through an authenticated WebSocket', async () => {
    const headers = { Origin: 'file://', 'X-Forwarded-For': '203.0.113.45' }
    const socket = await openTerminal(await issueTicket(headers), headers)
    const cwd = path.join(tempRoot, 'workspace')
    const messages: Record<string, unknown>[] = []
    socket.addEventListener('message', event => {
      messages.push(JSON.parse(String(event.data)) as Record<string, unknown>)
    })

    const started = waitForMessage(socket, 'started')
    socket.send(JSON.stringify({
      type: 'start', requestId: 'route-native-smoke', cols: 80, rows: 24, cwd,
    }))
    expect(await started).toMatchObject({ requestId: 'route-native-smoke', shell: '/bin/sh', cwd })

    socket.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
    const exited = waitForMessage(socket, 'exit')
    socket.send(JSON.stringify({
      type: 'input',
      data: "printf '__CC_TERMINAL_ROUTE_OK__\\n'\nstty size\nexit 9\n",
    }))
    expect(await exited).toMatchObject({ requestId: 'route-native-smoke', code: 9, signal: null })
    const output = messages.filter(message => message.type === 'output').map(message => message.data).join('')
    expect(output).toContain('__CC_TERMINAL_ROUTE_OK__')
    expect(output).toContain('40 120')
  })
})
