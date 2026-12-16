import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const protocolMocks = vi.hoisted(() => ({
  baseUrl: 'https://example.test/cloud/',
  requestRemoteWsTicket: vi.fn(),
}))

vi.mock('./client', () => ({
  getBaseUrl: () => protocolMocks.baseUrl,
}))

const sessionMocks = vi.hoisted(() => ({
  sessions: [] as Array<{ id: string; workDir: string | null; projectPath: string }>,
  activeSessionId: null as string | null,
}))

vi.mock('../stores/sessionStore', () => ({
  useSessionStore: { getState: () => sessionMocks },
}))

vi.mock('./websocket', () => ({
  requestRemoteWsTicket: protocolMocks.requestRemoteWsTicket,
}))

import { remoteTerminalApi } from './remoteTerminal'

class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: MockWebSocket[] = []

  readonly url: string
  readyState = MockWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  sent: string[] = []
  closeCalls = 0

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.closeCalls += 1
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.()
  }

  serverOpen() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }

  serverMessage(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent)
  }

  serverClose() {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.()
  }

  messages() {
    return this.sent.map((data) => JSON.parse(data) as Record<string, unknown>)
  }
}

async function flushTicket() {
  await Promise.resolve()
  await Promise.resolve()
}

async function startSession(requestId = 'request-1') {
  const spawning = remoteTerminalApi.spawn({ requestId, cols: 120, rows: 32, cwd: '/workspace' })
  await flushTicket()
  const socket = MockWebSocket.instances.at(-1)!
  socket.serverOpen()
  socket.serverMessage({ type: 'started', requestId, shell: '/bin/bash', cwd: '/workspace' })
  const result = await spawning
  return { socket, result }
}

describe('remoteTerminalApi', () => {
  const unlisteners: Array<() => void> = []

  beforeEach(() => {
    MockWebSocket.instances = []
    sessionMocks.sessions = []
    sessionMocks.activeSessionId = null
    protocolMocks.baseUrl = 'https://example.test/cloud/'
    protocolMocks.requestRemoteWsTicket.mockReset()
    protocolMocks.requestRemoteWsTicket.mockResolvedValue('one-time-ticket')
    vi.stubGlobal('WebSocket', MockWebSocket)
  })

  afterEach(() => {
    remoteTerminalApi.closeAll()
    unlisteners.splice(0).forEach((unlisten) => unlisten())
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('uses a ticket-only baseUrl-aware socket and correlates early output and exit', async () => {
    const output = vi.fn()
    const exit = vi.fn()
    unlisteners.push(await remoteTerminalApi.onOutput(output))
    unlisteners.push(await remoteTerminalApi.onExit(exit))
    const spawning = remoteTerminalApi.spawn({ requestId: 'early-start', cols: 100, rows: 30 })
    await flushTicket()

    expect(MockWebSocket.instances).toHaveLength(1)
    const socket = MockWebSocket.instances[0]!
    expect(socket.url).toBe('wss://example.test/cloud/ws/terminal?ticket=one-time-ticket')
    expect(socket.url).not.toContain('cch_srv_')
    expect(socket.url).not.toContain('token=')
    socket.serverOpen()
    expect(socket.messages()).toEqual([{
      type: 'start', requestId: 'early-start', cols: 100, rows: 30,
    }])

    socket.serverMessage({ type: 'output', requestId: 'early-start', data: 'early output' })
    socket.serverMessage({ type: 'exit', requestId: 'early-start', code: 23, signal: 'SIGTERM' })
    socket.serverMessage({ type: 'started', requestId: 'early-start', shell: '/bin/zsh', cwd: '/tmp/project' })
    const result = await spawning

    expect(result.session_id).toEqual(expect.any(Number))
    expect(result).toMatchObject({ shell: '/bin/zsh', cwd: '/tmp/project' })
    expect(output).toHaveBeenCalledWith({
      requestId: 'early-start', session_id: result.session_id, data: 'early output',
    })
    expect(exit).toHaveBeenCalledWith({
      requestId: 'early-start', session_id: result.session_id, code: 23, signal: 'SIGTERM',
    })
  })

  it('sends input and resize, then closes a killed session exactly once', async () => {
    const { socket, result } = await startSession('control-messages')

    await remoteTerminalApi.write(result.session_id, 'pwd\n')
    await remoteTerminalApi.resize(result.session_id, 80, 24)
    await remoteTerminalApi.kill(result.session_id)
    await remoteTerminalApi.kill(result.session_id)

    expect(socket.messages()).toEqual([
      { type: 'start', requestId: 'control-messages', cols: 120, rows: 32, cwd: '/workspace' },
      { type: 'input', data: 'pwd\n' },
      { type: 'resize', cols: 80, rows: 24 },
      { type: 'close' },
    ])
    expect(socket.closeCalls).toBe(1)
    expect(MockWebSocket.instances).toHaveLength(1)
    await expect(remoteTerminalApi.write(result.session_id, 'ignored')).rejects.toThrow('not active')
  })

  it('reports an abnormal close as exit without reconnecting', async () => {
    const exit = vi.fn()
    unlisteners.push(await remoteTerminalApi.onExit(exit))
    const { result } = await startSession('abnormal-close')

    MockWebSocket.instances[0]!.serverClose()

    expect(exit).toHaveBeenCalledWith({
      requestId: 'abnormal-close', session_id: result.session_id, code: 1, signal: null,
    })
    expect(protocolMocks.requestRemoteWsTicket).toHaveBeenCalledTimes(1)
    expect(MockWebSocket.instances).toHaveLength(1)
    await remoteTerminalApi.kill(result.session_id)
    expect(protocolMocks.requestRemoteWsTicket).toHaveBeenCalledTimes(1)
  })

  it('rejects startup when no one-time ticket is available without opening a socket', async () => {
    protocolMocks.requestRemoteWsTicket.mockResolvedValue(null)

    await expect(remoteTerminalApi.spawn({ cols: 80, rows: 24 })).rejects.toThrow('ticket')
    expect(MockWebSocket.instances).toHaveLength(0)
  })

  it('rejects a server start error and removes socket handlers', async () => {
    const spawning = remoteTerminalApi.spawn({ requestId: 'start-error', cols: 80, rows: 24 })
    const failure = expect(spawning).rejects.toThrow('shell is unavailable')
    await flushTicket()
    const socket = MockWebSocket.instances[0]!
    socket.serverOpen()
    socket.serverMessage({ type: 'error', requestId: 'start-error', message: 'shell is unavailable' })

    await failure
    expect(socket.onmessage).toBeNull()
    expect(socket.onclose).toBeNull()
    expect(socket.closeCalls).toBe(1)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('generates a correlation ID when HTTP crypto has no randomUUID', async () => {
    vi.stubGlobal('crypto', {})
    const spawning = remoteTerminalApi.spawn({ cols: 80, rows: 24 })
    await flushTicket()
    const socket = MockWebSocket.instances[0]!
    socket.serverOpen()
    const start = socket.messages()[0]!
    expect(start.requestId).toEqual(expect.any(String))
    socket.serverMessage({
      type: 'started',
      requestId: start.requestId,
      shell: '/bin/sh',
      cwd: '/workspace',
    })

    await expect(spawning).resolves.toMatchObject({ shell: '/bin/sh' })
  })

  it('bounds both socket opening and terminal startup', async () => {
    vi.useFakeTimers()
    const opening = remoteTerminalApi.spawn({ requestId: 'open-timeout', cols: 80, rows: 24 })
    const openingFailure = expect(opening).rejects.toThrow('opening')
    await flushTicket()
    await vi.advanceTimersByTimeAsync(10_000)
    await openingFailure

    const starting = remoteTerminalApi.spawn({ requestId: 'start-timeout', cols: 80, rows: 24 })
    const startingFailure = expect(starting).rejects.toThrow('starting')
    await flushTicket()
    const socket = MockWebSocket.instances[2]!
    socket.serverOpen()
    await vi.advanceTimersByTimeAsync(10_000)
    await startingFailure
    expect(protocolMocks.requestRemoteWsTicket).toHaveBeenCalledTimes(3)
  })

  it('retries one stalled opening with a fresh ticket before starting any shell', async () => {
    vi.useFakeTimers()
    const spawning = remoteTerminalApi.spawn({ requestId: 'retry-open', cols: 80, rows: 24 })
    await flushTicket()
    const stalled = MockWebSocket.instances[0]!

    await vi.advanceTimersByTimeAsync(5_000)
    await flushTicket()

    expect(protocolMocks.requestRemoteWsTicket).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(stalled.closeCalls).toBe(1)
    const retry = MockWebSocket.instances[1]!
    retry.serverOpen()
    expect(retry.messages()).toEqual([{
      type: 'start', requestId: 'retry-open', cols: 80, rows: 24,
    }])
    retry.serverMessage({ type: 'started', requestId: 'retry-open', shell: '/bin/sh', cwd: '/workspace' })
    await expect(spawning).resolves.toMatchObject({ session_id: expect.any(Number) })

    stalled.serverMessage({ type: 'started', requestId: 'retry-open', shell: '/bin/zsh', cwd: '/tmp' })
    stalled.serverClose()
    expect(retry.readyState).toBe(MockWebSocket.OPEN)
  })

  it('refreshes retry cwd from the owning session instead of the active session', async () => {
    vi.useFakeTimers()
    sessionMocks.sessions = [
      { id: 'session-a', workDir: '/session/a/before', projectPath: '/project/a' },
      { id: 'session-b', workDir: '/active/session/b', projectPath: '/project/b' },
    ]
    const spawning = remoteTerminalApi.spawn({
      requestId: 'retry-cwd', sessionId: 'session-a', cwd: '/session/a/before', cols: 80, rows: 24,
    })
    await flushTicket()
    expect(MockWebSocket.instances).toHaveLength(1)

    sessionMocks.activeSessionId = 'session-b'
    sessionMocks.sessions = [
      { id: 'session-a', workDir: '/session/a/after', projectPath: '/project/a' },
      { id: 'session-b', workDir: '/active/session/b/changed', projectPath: '/project/b' },
    ]
    await vi.advanceTimersByTimeAsync(5_000)
    await flushTicket()

    const retry = MockWebSocket.instances[1]!
    retry.serverOpen()
    expect(retry.messages()).toEqual([{
      type: 'start', requestId: 'retry-cwd', cols: 80, rows: 24, cwd: '/session/a/after',
    }])
    retry.serverMessage({
      type: 'started', requestId: 'retry-cwd', shell: '/bin/sh', cwd: '/session/a/after',
    })
    await expect(spawning).resolves.toMatchObject({ cwd: '/session/a/after' })
  })

  it('starts when the socket is already open before its delayed open event', async () => {
    vi.useFakeTimers()
    const spawning = remoteTerminalApi.spawn({ requestId: 'delayed-open', cols: 80, rows: 24 })
    await flushTicket()
    const socket = MockWebSocket.instances[0]!
    socket.readyState = MockWebSocket.OPEN
    await vi.advanceTimersByTimeAsync(10_000)

    expect(socket.messages()).toEqual([{
      type: 'start', requestId: 'delayed-open', cols: 80, rows: 24,
    }])
    socket.serverMessage({ type: 'started', requestId: 'delayed-open', shell: '/bin/sh', cwd: '/workspace' })
    await expect(spawning).resolves.toMatchObject({ session_id: expect.any(Number) })
    socket.serverOpen()
    expect(socket.sent).toHaveLength(1)
    expect(protocolMocks.requestRemoteWsTicket).toHaveBeenCalledTimes(1)
  })

  it('closeAll rejects pending startup and prevents a late ticket from opening a socket', async () => {
    let resolveTicket!: (ticket: string) => void
    protocolMocks.requestRemoteWsTicket.mockReturnValue(new Promise<string>((resolve) => {
      resolveTicket = resolve
    }))
    const spawning = remoteTerminalApi.spawn({ requestId: 'late-ticket', cols: 80, rows: 24 })
    const failure = expect(spawning).rejects.toThrow('server connection changed')

    remoteTerminalApi.closeAll()
    resolveTicket('late-ticket')
    await failure
    await flushTicket()

    expect(MockWebSocket.instances).toHaveLength(0)
  })
})
