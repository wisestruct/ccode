import { getDesktopHost } from '../lib/desktopHost'
import { useServerConnectionStore } from '../stores/serverConnectionStore'

export type TerminalSpawnResult = {
  session_id: number
  shell: string
  cwd: string
}

export type TerminalOutputPayload = {
  requestId?: string
  session_id: number
  data: string
}

export type TerminalExitPayload = {
  requestId?: string
  session_id: number
  code: number
  signal?: string | null
}

type Unlisten = () => void

function getTerminalHost() {
  const host = getDesktopHost()
  if (!host.capabilities.terminal) {
    throw new Error('Terminal is available in the desktop app runtime.')
  }
  return host.terminal
}

type TerminalBackend = 'native' | 'remote'

const sessionOwners = new Map<number, TerminalBackend>()
const pendingSpawnIds = new Set<string>()
const exitedDuringSpawn = new Set<string>()
let requestCounter = 0

function trackSessionOwner(
  backend: TerminalBackend,
  requestId: string | undefined,
  spawn: Promise<TerminalSpawnResult>,
): Promise<TerminalSpawnResult> {
  if (requestId) {
    pendingSpawnIds.add(requestId)
    exitedDuringSpawn.delete(requestId)
  }
  return spawn.then((result) => {
    if (requestId) pendingSpawnIds.delete(requestId)
    const exitedEarly = requestId ? exitedDuringSpawn.delete(requestId) : false
    if (!exitedEarly) sessionOwners.set(result.session_id, backend)
    return result
  }, (error) => {
    if (requestId) {
      pendingSpawnIds.delete(requestId)
      exitedDuringSpawn.delete(requestId)
    }
    throw error
  })
}

function shouldUseRemoteTerminal() {
  const state = useServerConnectionStore.getState()
  return state.activeMode === 'remote' && state.capabilities.remoteTerminal
}

function getOperationBackend(sessionId: number): TerminalBackend {
  return sessionOwners.get(sessionId) ?? (shouldUseRemoteTerminal() ? 'remote' : 'native')
}

function withRemoteTerminal<T>(operation: (api: typeof import('./remoteTerminal').remoteTerminalApi) => Promise<T>) {
  return import('./remoteTerminal').then(({ remoteTerminalApi }) => operation(remoteTerminalApi))
}

type RemoteTerminalApi = typeof import('./remoteTerminal').remoteTerminalApi

type EventSubscriber<Payload> = (handler: (payload: Payload) => void) => Promise<Unlisten>

async function subscribeToBothBackends<Payload>(
  handler: (payload: Payload) => void,
  subscribeNative: EventSubscriber<Payload> | null,
  subscribeRemote: (api: RemoteTerminalApi) => EventSubscriber<Payload>,
): Promise<Unlisten> {
  const nativeUnlistenPromise = subscribeNative?.(handler) ?? Promise.resolve(null)
  const remoteUnlistenPromise = withRemoteTerminal((api) => subscribeRemote(api)(handler))
  const [nativeResult, remoteResult] = await Promise.allSettled([nativeUnlistenPromise, remoteUnlistenPromise])
  const nativeUnlisten = nativeResult.status === 'fulfilled' ? nativeResult.value : null
  const remoteUnlisten = remoteResult.status === 'fulfilled' ? remoteResult.value : null
  if (nativeResult.status === 'rejected') {
    nativeUnlisten?.()
    remoteUnlisten?.()
    throw nativeResult.reason
  }
  if (remoteResult.status === 'rejected') {
    nativeUnlisten?.()
    remoteUnlisten?.()
    throw remoteResult.reason
  }
  return () => {
    nativeUnlisten?.()
    remoteUnlisten?.()
  }
}

export const terminalApi = {
  isAvailable: () => shouldUseRemoteTerminal() || (
    useServerConnectionStore.getState().activeMode !== 'remote' && getDesktopHost().capabilities.terminal
  ),

  spawn(input: { cols: number; rows: number; cwd?: string; requestId?: string; sessionId?: string }): Promise<TerminalSpawnResult> {
    if (useServerConnectionStore.getState().activeMode === 'remote') {
      if (!shouldUseRemoteTerminal()) {
        throw new Error('The connected server does not support an embedded remote terminal.')
      }
      const requestId = input.requestId || `terminal-request-${++requestCounter}`
      return trackSessionOwner(
        'remote',
        requestId,
        withRemoteTerminal((api) => api.spawn({ ...input, requestId })),
      )
    }

    const host = getTerminalHost()
    // The Web renderer can hot-update before the native preload/main process.
    // Old strict IPC validators reject newly added keys, even optional ones.
    const { sessionId: _sessionId, ...nativeInput } = input
    const { requestId: _requestId, ...legacyInput } = nativeInput
    const spawn = host.supportsStartupCorrelation ? host.spawn(nativeInput) : host.spawn(legacyInput)
    return trackSessionOwner('native', input.requestId, spawn)
  },

  write(sessionId: number, data: string) {
    if (getOperationBackend(sessionId) === 'remote') {
      return withRemoteTerminal((api) => api.write(sessionId, data))
    }
    return getTerminalHost().write(sessionId, data)
  },

  resize(sessionId: number, cols: number, rows: number) {
    if (getOperationBackend(sessionId) === 'remote') {
      return withRemoteTerminal((api) => api.resize(sessionId, cols, rows))
    }
    return getTerminalHost().resize(sessionId, cols, rows)
  },

  kill(sessionId: number) {
    const backend = getOperationBackend(sessionId)
    sessionOwners.delete(sessionId)
    if (backend === 'remote') {
      return withRemoteTerminal((api) => api.kill(sessionId))
    }
    return getTerminalHost().kill(sessionId)
  },

  onOutput(handler: (payload: TerminalOutputPayload) => void): Promise<Unlisten> {
    const host = getDesktopHost()
    return subscribeToBothBackends(
      handler,
      host.capabilities.terminal ? (listener) => host.terminal.onOutput(listener) : null,
      (api) => api.onOutput,
    )
  },

  onExit(handler: (payload: TerminalExitPayload) => void): Promise<Unlisten> {
    const host = getDesktopHost()
    return subscribeToBothBackends<TerminalExitPayload>(
      (payload) => {
        const owned = sessionOwners.delete(payload.session_id)
        if (!owned && payload.requestId && pendingSpawnIds.has(payload.requestId)) {
          exitedDuringSpawn.add(payload.requestId)
        }
        handler(payload)
      },
      host.capabilities.terminal ? (listener) => host.terminal.onExit(listener) : null,
      (api) => api.onExit,
    )
  },

  getBashPath() {
    return getTerminalHost().getBashPath()
  },

  setBashPath(path: string | null) {
    return getTerminalHost().setBashPath(path)
  },
}
