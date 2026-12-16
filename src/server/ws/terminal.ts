import * as path from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { isWithinRegisteredFilesystemRoot } from '../services/filesystemAccessRoots.js'

export const TERMINAL_LIMITS = {
  frameBytes: 96 * 1024,
  inputBytes: 64 * 1024,
  requestIdBytes: 128,
  cwdBytes: 4096,
  maxCols: 512,
  maxRows: 256,
  bufferedBytes: 256 * 1024,
  earlyOutputBytes: 64 * 1024,
} as const

export type TerminalSocket = {
  send(data: string): unknown
  close(code?: number, reason?: string): unknown
  getBufferedAmount?: () => number
}

export type TerminalPty = {
  write(data: string): unknown
  resize(cols: number, rows: number): unknown
  close(): unknown
}

export type TerminalProcess = {
  terminal: TerminalPty | null
  exited: Promise<number>
  exitCode: number | null
  signalCode: string | null
  kill(signal?: string | number): unknown
}

export type TerminalSpawnOptions = {
  cmd: string[]
  cwd: string
  env: Record<string, string>
  terminal: {
    cols: number
    rows: number
    name: string
    data(terminal: TerminalPty, data: Uint8Array): void
    exit(terminal: TerminalPty, code: number): void
  }
}

export type TerminalSpawn = (options: TerminalSpawnOptions) => TerminalProcess

type TerminalServerMessage =
  | { type: 'started'; requestId: string; shell: string; cwd: string }
  | { type: 'output'; requestId: string; data: string }
  | { type: 'exit'; requestId: string; code: number | null; signal: string | null }
  | { type: 'error'; requestId?: string; message: string }

export type TerminalSocketHandlerOptions = {
  spawn?: TerminalSpawn
  env?: NodeJS.ProcessEnv
  cwd?: string
  shell?: string
  platform?: NodeJS.Platform
  realpath?: (cwd: string) => Promise<string>
  stat?: (cwd: string) => Promise<{ isDirectory(): boolean }>
  isWithinFilesystemRoot?: (cwd: string) => boolean
  maxBufferedBytes?: number
}

type CloseOptions = {
  closeSocket: boolean
  kill: boolean
  code?: number
  reason?: string
}

const activeServices = new Set<TerminalService>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys)
  return Object.keys(value).every(key => allowed.has(key))
}

function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= TERMINAL_LIMITS.requestIdBytes
}

function isValidDimension(value: unknown, maximum: number): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= maximum
}

function resolveShell(
  configuredShell: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string {
  if (configuredShell) return configuredShell
  if (platform === 'win32') return env.ComSpec?.trim() || 'cmd.exe'
  const candidate = env.SHELL?.trim()
  return candidate && path.isAbsolute(candidate) ? candidate : '/bin/sh'
}

function terminalEnvironment(
  shell: string,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const inherited = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
  const currentLocale = inherited.LC_ALL || inherited.LANG
  const locale = currentLocale && /utf-?8/i.test(currentLocale) ? currentLocale : 'C.UTF-8'
  return {
    ...inherited,
    SHELL: shell,
    TERM: 'xterm-256color',
    LANG: locale,
    LC_ALL: locale,
  }
}

const defaultSpawn = Bun.spawn as unknown as TerminalSpawn

class TerminalService {
  readonly socket: TerminalSocket
  private readonly onClosed: (service: TerminalService) => void
  private readonly spawn: TerminalSpawn
  private readonly env: NodeJS.ProcessEnv
  private readonly serverCwd: string
  private readonly configuredShell: string | undefined
  private readonly platform: NodeJS.Platform
  private readonly realpath: (cwd: string) => Promise<string>
  private readonly stat: (cwd: string) => Promise<{ isDirectory(): boolean }>
  private readonly isWithinFilesystemRoot: (cwd: string) => boolean
  private readonly maxBufferedBytes: number
  private readonly decoder = new TextDecoder('utf-8')
  private phase: 'idle' | 'starting' | 'running' | 'closed' = 'idle'
  private requestId: string | undefined
  private proc: TerminalProcess | undefined
  private terminal: TerminalPty | undefined
  private processKilled = false
  private terminalClosed = false

  constructor(socket: TerminalSocket, options: TerminalSocketHandlerOptions, onClosed: (service: TerminalService) => void) {
    this.socket = socket
    this.onClosed = onClosed
    this.spawn = options.spawn ?? defaultSpawn
    this.env = options.env ?? process.env
    this.serverCwd = options.cwd ?? process.cwd()
    this.configuredShell = options.shell
    this.platform = options.platform ?? process.platform
    this.realpath = options.realpath ?? realpath
    this.stat = options.stat ?? stat
    this.isWithinFilesystemRoot = options.isWithinFilesystemRoot ?? isWithinRegisteredFilesystemRoot
    this.maxBufferedBytes = options.maxBufferedBytes ?? TERMINAL_LIMITS.bufferedBytes
  }

  async receive(rawMessage: string | Buffer): Promise<void> {
    if (this.phase === 'closed') return
    if (Buffer.byteLength(rawMessage) > TERMINAL_LIMITS.frameBytes) {
      this.fail('Terminal frame is too large', 1009)
      return
    }

    let parsed: unknown
    try {
      const frame = typeof rawMessage === 'string'
        ? rawMessage
        : new TextDecoder('utf-8', { fatal: true }).decode(rawMessage)
      parsed = JSON.parse(frame)
    } catch {
      this.fail('Invalid terminal JSON frame', 1008)
      return
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      this.fail('Invalid terminal frame', 1008)
      return
    }

    if (parsed.type === 'close') {
      if (!hasOnlyKeys(parsed, ['type'])) {
        this.fail('Invalid close frame', 1008, this.errorRequestId(parsed))
        return
      }
      this.closeSession({ closeSocket: true, kill: true, code: 1000, reason: 'Terminal closed' })
      return
    }

    if (parsed.type === 'start') {
      await this.start(parsed)
      return
    }

    if (this.phase !== 'running' || !this.requestId) {
      this.fail('Terminal has not started', 1008, this.errorRequestId(parsed))
      return
    }

    if (parsed.type === 'input') {
      if (!hasOnlyKeys(parsed, ['type', 'data']) || typeof parsed.data !== 'string') {
        this.fail('Invalid input frame', 1008, this.requestId)
        return
      }
      if (Buffer.byteLength(parsed.data, 'utf8') > TERMINAL_LIMITS.inputBytes) {
        this.fail('Terminal input is too large', 1009, this.requestId)
        return
      }
      try {
        this.terminal?.write(parsed.data)
      } catch (error) {
        this.fail(`Terminal input failed: ${this.errorMessage(error)}`, 1011, this.requestId)
      }
      return
    }

    if (parsed.type === 'resize') {
      if (
        !hasOnlyKeys(parsed, ['type', 'cols', 'rows']) ||
        !isValidDimension(parsed.cols, TERMINAL_LIMITS.maxCols) ||
        !isValidDimension(parsed.rows, TERMINAL_LIMITS.maxRows)
      ) {
        this.fail('Invalid terminal dimensions', 1008, this.requestId)
        return
      }
      try {
        this.terminal?.resize(parsed.cols, parsed.rows)
      } catch (error) {
        this.fail(`Terminal resize failed: ${this.errorMessage(error)}`, 1011, this.requestId)
      }
      return
    }

    this.fail(`Unknown terminal message type: ${parsed.type}`, 1008, this.requestId)
  }

  close(): void {
    this.closeSession({ closeSocket: false, kill: true })
  }

  closeSocket(): void {
    this.closeSession({ closeSocket: true, kill: true, code: 1001, reason: 'Server shutting down' })
  }

  private async start(frame: Record<string, unknown>): Promise<void> {
    const incomingRequestId = this.errorRequestId(frame)
    if (this.phase !== 'idle') {
      this.fail('A terminal can only be started once per connection', 1008, this.requestId ?? incomingRequestId)
      return
    }
    if (
      !hasOnlyKeys(frame, ['type', 'requestId', 'cols', 'rows', 'cwd']) ||
      !isValidRequestId(frame.requestId) ||
      !isValidDimension(frame.cols, TERMINAL_LIMITS.maxCols) ||
      !isValidDimension(frame.rows, TERMINAL_LIMITS.maxRows)
    ) {
      this.fail('Invalid terminal start frame', 1008, incomingRequestId)
      return
    }
    if (
      frame.cwd !== undefined &&
      (typeof frame.cwd !== 'string' || frame.cwd.length === 0 || Buffer.byteLength(frame.cwd, 'utf8') > TERMINAL_LIMITS.cwdBytes)
    ) {
      this.fail('Invalid terminal cwd', 1008, frame.requestId)
      return
    }

    this.phase = 'starting'
    this.requestId = frame.requestId
    let cwd: string
    try {
      cwd = await this.resolveCwd(frame.cwd as string | undefined)
    } catch (error) {
      this.fail(this.errorMessage(error), 1008, this.requestId)
      return
    }
    if (this.phase === 'closed') return

    const requestId = this.requestId
    const shell = resolveShell(this.configuredShell, this.platform, this.env)
    const earlyOutput: Uint8Array[] = []
    let earlyOutputBytes = 0
    let earlyOutputOverflow = false
    let spawned: TerminalProcess | undefined
    try {
      spawned = this.spawn({
        cmd: [shell],
        cwd,
        env: terminalEnvironment(shell, this.env),
        terminal: {
          cols: frame.cols,
          rows: frame.rows,
          name: 'xterm-256color',
          data: (_terminal, data) => {
            if (this.phase === 'closed') return
            if (spawned) {
              this.handleOutput(data)
              return
            }
            earlyOutputBytes += data.byteLength
            if (earlyOutputBytes > TERMINAL_LIMITS.earlyOutputBytes) {
              earlyOutputOverflow = true
              return
            }
            earlyOutput.push(data)
          },
          exit: () => {
            // PTY EOF is not a process exit. proc.exited owns the exit frame.
          },
        },
      })
      this.proc = spawned
      this.terminal = spawned.terminal
      if (!this.terminal) throw new Error('Bun.spawn did not create a PTY')
      if (this.phase === 'closed') {
        this.disposeResources(true)
        return
      }
      this.phase = 'running'

      void spawned.exited.then(
        exitResult => this.handleExit(spawned!, exitResult),
        error => {
          if (this.phase !== 'closed') this.fail(`Terminal process failed: ${this.errorMessage(error)}`, 1011, requestId)
        },
      )

      if (earlyOutputOverflow) {
        this.fail('Terminal produced too much output during startup', 1013, requestId)
        return
      }
      if (!this.send({ type: 'started', requestId, shell, cwd })) return
      for (const data of earlyOutput) {
        if (this.phase === 'closed') return
        this.handleOutput(data)
      }
    } catch (error) {
      if (this.phase === 'closed') {
        this.disposeResources(true)
        return
      }
      this.fail(`Unable to start terminal: ${this.errorMessage(error)}`, 1011, requestId)
    }
  }

  private async resolveCwd(requestedCwd: string | undefined): Promise<string> {
    if (requestedCwd === undefined) return this.serverCwd
    if (!path.isAbsolute(requestedCwd) || requestedCwd.includes('\0')) {
      throw new Error('Terminal cwd must be an absolute directory')
    }
    const canonical = await this.realpath(requestedCwd)
    if (!path.isAbsolute(canonical) || !(await this.stat(canonical)).isDirectory()) {
      throw new Error('Terminal cwd must be an existing directory')
    }
    if (!this.isWithinFilesystemRoot(canonical)) {
      throw new Error('Terminal cwd is outside the registered filesystem roots')
    }
    return canonical
  }

  private handleOutput(data: Uint8Array): void {
    if (this.phase !== 'running' || !this.requestId) return
    let decoded: string
    try {
      decoded = this.decoder.decode(data, { stream: true })
    } catch (error) {
      this.fail(`Terminal output decoding failed: ${this.errorMessage(error)}`, 1011, this.requestId)
      return
    }
    if (decoded) this.send({ type: 'output', requestId: this.requestId, data: decoded })
  }

  private handleExit(proc: TerminalProcess, exitResult: number): void {
    if (this.phase === 'closed' || this.proc !== proc || !this.requestId) return
    const requestId = this.requestId
    const signal = proc.signalCode ?? null
    const code = signal ? null : typeof proc.exitCode === 'number' ? proc.exitCode : exitResult
    const trailing = this.decoder.decode()
    if (trailing && !this.send({ type: 'output', requestId, data: trailing })) return
    if (!this.send({ type: 'exit', requestId, code, signal })) return
    this.closeSession({ closeSocket: true, kill: false, code: 1000, reason: 'Terminal exited' })
  }

  private send(message: TerminalServerMessage): boolean {
    if (this.phase === 'closed') return false
    if (this.bufferedAmount() > this.maxBufferedBytes) {
      this.congestionFailure()
      return false
    }
    try {
      this.socket.send(JSON.stringify(message))
    } catch {
      this.closeSession({ closeSocket: true, kill: true, code: 1011, reason: 'Terminal socket send failed' })
      return false
    }
    if (this.bufferedAmount() > this.maxBufferedBytes) {
      this.congestionFailure()
      return false
    }
    return this.phase !== 'closed'
  }

  private congestionFailure(): void {
    const requestId = this.requestId
    if (this.phase !== 'closed') {
      try {
        const message: TerminalServerMessage = {
          type: 'error',
          ...(requestId ? { requestId } : {}),
          message: 'Terminal socket backpressure limit exceeded',
        }
        this.socket.send(JSON.stringify(message))
      } catch {
        // The socket may already be closed.
      }
    }
    this.closeSession({ closeSocket: true, kill: true, code: 1013, reason: 'Terminal backpressure limit exceeded' })
  }

  private bufferedAmount(): number {
    try {
      const amount = this.socket.getBufferedAmount?.() ?? 0
      return Number.isFinite(amount) && amount > 0 ? amount : 0
    } catch {
      return 0
    }
  }

  private fail(message: string, closeCode: number, requestId?: string): void {
    if (this.phase === 'closed') return
    try {
      this.socket.send(JSON.stringify({
        type: 'error',
        ...(requestId ? { requestId } : {}),
        message,
      } satisfies TerminalServerMessage))
    } catch {
      // Still close and kill if the error cannot be delivered.
    }
    const reason = message.length <= 120 ? message : 'Terminal request failed'
    this.closeSession({ closeSocket: true, kill: true, code: closeCode, reason })
  }

  private closeSession(options: CloseOptions): void {
    if (this.phase === 'closed') return
    this.phase = 'closed'
    this.onClosed(this)
    this.disposeResources(options.kill)
    if (options.closeSocket) {
      try {
        this.socket.close(options.code, options.reason)
      } catch {
        // Socket close is best effort and idempotent at the service boundary.
      }
    }
  }

  private disposeResources(kill: boolean): void {
    if (kill && this.proc && !this.processKilled) {
      this.processKilled = true
      try {
        this.proc.kill()
      } catch {
        // The process may already have exited.
      }
    }
    if (this.terminal && !this.terminalClosed) {
      this.terminalClosed = true
      try {
        this.terminal.close()
      } catch {
        // The PTY may already have reached EOF.
      }
    }
  }

  private errorRequestId(frame: Record<string, unknown>): string | undefined {
    return isValidRequestId(frame.requestId) ? frame.requestId : this.requestId
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }
}

export type TerminalSocketHandler = {
  open(socket: TerminalSocket): void
  message(socket: TerminalSocket, rawMessage: string | Buffer): Promise<void>
  close(socket: TerminalSocket): void
  closeAll(): void
}

export function createTerminalSocketHandler(options: TerminalSocketHandlerOptions = {}): TerminalSocketHandler {
  const services = new Map<TerminalSocket, TerminalService>()
  return {
    open(socket) {
      const previous = services.get(socket)
      previous?.close()
      const service = new TerminalService(socket, options, ended => {
        activeServices.delete(ended)
        if (services.get(socket) === ended) services.delete(socket)
      })
      services.set(socket, service)
      activeServices.add(service)
    },
    async message(socket, rawMessage) {
      await services.get(socket)?.receive(rawMessage)
    },
    close(socket) {
      services.get(socket)?.close()
    },
    closeAll() {
      for (const service of [...services.values()]) service.closeSocket()
      services.clear()
    },
  }
}

export function closeAllTerminalServices(): void {
  for (const service of [...activeServices]) service.closeSocket()
  activeServices.clear()
}
