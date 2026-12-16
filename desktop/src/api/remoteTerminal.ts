import { getBaseUrl } from './client'
import { requestRemoteWsTicket } from './websocket'
import { useSessionStore } from '../stores/sessionStore'
import type {
  TerminalExitPayload,
  TerminalOutputPayload,
  TerminalSpawnResult,
} from './terminal'

type TerminalSpawnInput = {
  cols: number
  rows: number
  cwd?: string
  requestId?: string
  sessionId?: string
}

type Unlisten = () => void

type RemoteSession = {
  sessionId: number
  requestId: string
  socket: WebSocket | null
  started: boolean
  exitEmitted: boolean
  openAttempts: number
  openTimer: ReturnType<typeof setTimeout> | null
  startTimer: ReturnType<typeof setTimeout> | null
  resolveSpawn: ((result: TerminalSpawnResult) => void) | null
  rejectSpawn: ((error: Error) => void) | null
}

const SOCKET_OPEN_TIMEOUT_MS = 5_000
const MAX_SOCKET_OPEN_ATTEMPTS = 2
const TERMINAL_START_TIMEOUT_MS = 10_000
// Keep renderer-owned IDs separate from the native IPC process-local counters.
const FIRST_REMOTE_SESSION_ID = 1_000_000_000

const sessions = new Map<number, RemoteSession>()
const sessionsByRequestId = new Map<string, RemoteSession>()
const outputHandlers = new Set<(payload: TerminalOutputPayload) => void>()
const exitHandlers = new Set<(payload: TerminalExitPayload) => void>()
let nextSessionId = FIRST_REMOTE_SESSION_ID

function buildRemoteTerminalWebSocketUrl(ticket: string) {
  const url = new URL(getBaseUrl())
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported remote terminal server protocol: ${url.protocol}`)
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/ws/terminal`
  url.search = ''
  url.hash = ''
  url.searchParams.set('ticket', ticket)
  return url.toString()
}

function isCurrentSession(session: RemoteSession) {
  return sessions.get(session.sessionId) === session
}

function clearSessionTimers(session: RemoteSession) {
  if (session.openTimer !== null) clearTimeout(session.openTimer)
  if (session.startTimer !== null) clearTimeout(session.startTimer)
  session.openTimer = null
  session.startTimer = null
}

function closeSocket(session: RemoteSession) {
  const socket = session.socket
  session.socket = null
  if (!socket) return
  socket.onopen = null
  socket.onmessage = null
  socket.onerror = null
  socket.onclose = null
  if (socket.readyState !== WebSocket.CLOSED) {
    try {
      socket.close()
    } catch {
      // A connecting socket can already be closing when a timeout wins.
    }
  }
}

function cleanupSession(session: RemoteSession) {
  clearSessionTimers(session)
  if (sessions.get(session.sessionId) === session) sessions.delete(session.sessionId)
  if (sessionsByRequestId.get(session.requestId) === session) {
    sessionsByRequestId.delete(session.requestId)
  }
  session.resolveSpawn = null
  session.rejectSpawn = null
  closeSocket(session)
}

function rejectSpawn(session: RemoteSession, error: Error) {
  const reject = session.rejectSpawn
  session.resolveSpawn = null
  session.rejectSpawn = null
  reject?.(error)
}

function emitExit(session: RemoteSession, code: number, signal: string | null = null) {
  if (session.exitEmitted) return
  session.exitEmitted = true
  const payload: TerminalExitPayload = {
    requestId: session.requestId,
    session_id: session.sessionId,
    code,
    signal,
  }
  for (const handler of exitHandlers) {
    try {
      handler(payload)
    } catch {
      // One terminal view must not prevent other views from seeing the exit.
    }
  }
}

function failSession(session: RemoteSession, error: Error, notifyExit: boolean) {
  if (!isCurrentSession(session)) return
  rejectSpawn(session, error)
  if (notifyExit) emitExit(session, 1)
  cleanupSession(session)
}

function closeSession(session: RemoteSession, reason: string) {
  if (!isCurrentSession(session)) return
  const socket = session.socket
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify({ type: 'close' }))
    } catch {
      // Closing the socket below is sufficient when the control frame cannot send.
    }
  }
  rejectSpawn(session, new Error(reason))
  cleanupSession(session)
}

function requestSessionForMessage(session: RemoteSession, message: Record<string, unknown>) {
  if (typeof message.requestId !== 'string') return null
  const target = sessionsByRequestId.get(message.requestId)
  return target === session ? target : null
}

function handleStarted(session: RemoteSession, message: Record<string, unknown>) {
  if (session.started || typeof message.shell !== 'string' || typeof message.cwd !== 'string') return
  session.started = true
  if (session.startTimer !== null) clearTimeout(session.startTimer)
  session.startTimer = null
  const resolve = session.resolveSpawn
  session.resolveSpawn = null
  session.rejectSpawn = null
  resolve?.({
    session_id: session.sessionId,
    shell: message.shell,
    cwd: message.cwd,
  })
  if (session.exitEmitted) cleanupSession(session)
}

function handleExit(session: RemoteSession, message: Record<string, unknown>) {
  emitExit(
    session,
    typeof message.code === 'number' ? message.code : 1,
    typeof message.signal === 'string' ? message.signal : null,
  )
  // Keep startup correlated if output/exit arrived before started. The normal
  // close path or the bounded start timeout will clean up if started never comes.
  if (session.started) cleanupSession(session)
}

function handleServerMessage(session: RemoteSession, event: MessageEvent) {
  if (typeof event.data !== 'string') return
  let message: Record<string, unknown>
  try {
    const parsed = JSON.parse(event.data) as unknown
    if (!parsed || typeof parsed !== 'object') return
    message = parsed as Record<string, unknown>
  } catch {
    return
  }

  if (message.type === 'error') {
    if (typeof message.requestId === 'string' && requestSessionForMessage(session, message) !== session) return
    const error = new Error(typeof message.message === 'string' ? message.message : 'Remote terminal failed.')
    failSession(session, error, session.started)
    return
  }

  if (requestSessionForMessage(session, message) !== session) return
  switch (message.type) {
    case 'started':
      handleStarted(session, message)
      break
    case 'output':
      if (typeof message.data !== 'string') return
      for (const handler of outputHandlers) {
        try {
          handler({
            requestId: session.requestId,
            session_id: session.sessionId,
            data: message.data,
          })
        } catch {
          // Isolate independent terminal views.
        }
      }
      break
    case 'exit':
      handleExit(session, message)
      break
  }
}

function openSocket(session: RemoteSession, input: TerminalSpawnInput, ticket: string) {
  const socket = new WebSocket(buildRemoteTerminalWebSocketUrl(ticket))
  session.openAttempts += 1
  session.socket = socket
  const handleSocketOpen = () => {
    if (!isCurrentSession(session) || session.socket !== socket || session.started || session.startTimer !== null) return
    if (session.openTimer !== null) clearTimeout(session.openTimer)
    session.openTimer = null
    session.startTimer = setTimeout(() => {
      failSession(session, new Error('Timed out starting the remote terminal.'), false)
    }, TERMINAL_START_TIMEOUT_MS)
    try {
      // A reconnect belongs to its terminal's owning chat, not whichever chat
      // happens to be active when the replacement socket finishes opening.
      const owner = input.sessionId
        ? useSessionStore.getState().sessions.find((session) => session.id === input.sessionId)
        : undefined
      const cwd = owner?.workDir || owner?.projectPath || input.cwd
      socket.send(JSON.stringify({
        type: 'start',
        requestId: session.requestId,
        cols: input.cols,
        rows: input.rows,
        ...(cwd ? { cwd } : {}),
      }))
    } catch (error) {
      failSession(session, error instanceof Error ? error : new Error(String(error)), false)
    }
  }
  session.openTimer = setTimeout(() => {
    if (!isCurrentSession(session) || session.socket !== socket) return
    // A stalled renderer can queue the open event behind this timer even
    // though the network handshake has already completed. Do not discard that
    // healthy socket; the PTY has not started, so it is safe to begin here.
    if (socket.readyState === WebSocket.OPEN) {
      handleSocketOpen()
      return
    }
    if (session.openAttempts < MAX_SOCKET_OPEN_ATTEMPTS) {
      // No start frame has been sent, so replacing only this stalled handshake
      // cannot reconnect or duplicate a live shell. A fresh ticket also avoids
      // reusing one near its single-use expiry after a slow network attempt.
      clearSessionTimers(session)
      closeSocket(session)
      void connect(session, input)
      return
    }
    failSession(session, new Error('Timed out opening the remote terminal connection.'), false)
  }, SOCKET_OPEN_TIMEOUT_MS)

  socket.onopen = handleSocketOpen
  socket.onmessage = (event) => {
    if (!isCurrentSession(session) || session.socket !== socket) return
    handleServerMessage(session, event)
  }
  socket.onerror = () => {
    // Browsers follow a failed socket with close, which carries no useful error
    // detail. The open/start timers also bound implementations that do not.
  }
  socket.onclose = () => {
    if (!isCurrentSession(session) || session.socket !== socket) return
    failSession(session, new Error('Remote terminal connection closed.'), true)
  }
}

async function connect(session: RemoteSession, input: TerminalSpawnInput) {
  try {
    const ticket = await requestRemoteWsTicket()
    if (!isCurrentSession(session)) return
    if (!ticket) {
      throw new Error('The server did not provide a remote terminal WebSocket ticket.')
    }
    openSocket(session, input, ticket)
  } catch (error) {
    failSession(session, error instanceof Error ? error : new Error(String(error)), false)
  }
}

function spawn(input: TerminalSpawnInput): Promise<TerminalSpawnResult> {
  const requestId = input.requestId || `remote-terminal-${nextSessionId}`
  if (sessionsByRequestId.has(requestId)) {
    return Promise.reject(new Error(`Remote terminal requestId is already active: ${requestId}`))
  }
  const sessionId = nextSessionId
  nextSessionId += 1

  let resolveSpawn!: (result: TerminalSpawnResult) => void
  let rejectSpawnPromise!: (error: Error) => void
  const result = new Promise<TerminalSpawnResult>((resolve, reject) => {
    resolveSpawn = resolve
    rejectSpawnPromise = reject
  })
  const session: RemoteSession = {
    sessionId,
    requestId,
    socket: null,
    started: false,
    exitEmitted: false,
    openAttempts: 0,
    openTimer: null,
    startTimer: null,
    resolveSpawn,
    rejectSpawn: rejectSpawnPromise,
  }
  sessions.set(sessionId, session)
  sessionsByRequestId.set(requestId, session)
  void connect(session, input)
  return result
}

function requireSession(sessionId: number) {
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`Remote terminal session is not active: ${sessionId}`)
  return session
}

function send(session: RemoteSession, message: Record<string, unknown>) {
  const socket = session.socket
  if (!session.started || socket?.readyState !== WebSocket.OPEN) {
    throw new Error(`Remote terminal session is not connected: ${session.sessionId}`)
  }
  socket.send(JSON.stringify(message))
}

export const remoteTerminalApi = {
  spawn,

  async write(sessionId: number, data: string) {
    send(requireSession(sessionId), { type: 'input', data })
  },

  async resize(sessionId: number, cols: number, rows: number) {
    send(requireSession(sessionId), { type: 'resize', cols, rows })
  },

  async kill(sessionId: number) {
    const session = sessions.get(sessionId)
    if (!session) return
    closeSession(session, 'Remote terminal session was closed.')
  },

  async onOutput(handler: (payload: TerminalOutputPayload) => void): Promise<Unlisten> {
    outputHandlers.add(handler)
    return () => {
      outputHandlers.delete(handler)
    }
  },

  async onExit(handler: (payload: TerminalExitPayload) => void): Promise<Unlisten> {
    exitHandlers.add(handler)
    return () => {
      exitHandlers.delete(handler)
    }
  },

  closeAll() {
    for (const session of [...sessions.values()]) {
      closeSession(session, 'Remote terminal session ended because the server connection changed.')
    }
  },
}
