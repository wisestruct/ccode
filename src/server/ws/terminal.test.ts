import { afterEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  closeAllTerminalServices,
  createTerminalSocketHandler,
  TERMINAL_LIMITS,
  type TerminalProcess,
  type TerminalPty,
  type TerminalSocket,
  type TerminalSocketHandler,
  type TerminalSocketHandlerOptions,
  type TerminalSpawnOptions,
} from './terminal.js'

type SentMessage = {
  type: string
  requestId?: string
  [key: string]: unknown
}

class FakeSocket implements TerminalSocket {
  readonly sent: SentMessage[] = []
  readonly closeCalls: Array<{ code?: number; reason?: string }> = []
  bufferedAmount = 0
  sendError: Error | null = null

  send(data: string): void {
    if (this.sendError) throw this.sendError
    this.sent.push(JSON.parse(data) as SentMessage)
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
  }

  getBufferedAmount(): number {
    return this.bufferedAmount
  }
}

class FakePty implements TerminalPty {
  readonly writes: string[] = []
  readonly resizes: Array<{ cols: number; rows: number }> = []
  closeCalls = 0
  writeError: Error | null = null
  resizeError: Error | null = null

  write(data: string): void {
    if (this.writeError) throw this.writeError
    this.writes.push(data)
  }

  resize(cols: number, rows: number): void {
    if (this.resizeError) throw this.resizeError
    this.resizes.push({ cols, rows })
  }

  close(): void {
    this.closeCalls += 1
  }
}

class FakeProcess implements TerminalProcess {
  readonly terminal = new FakePty()
  readonly exited: Promise<number>
  exitCode: number | null = null
  signalCode: string | null = null
  readonly killCalls: Array<string | number | undefined> = []
  private resolveExited!: (code: number) => void
  private rejectExited!: (error: Error) => void

  constructor() {
    this.exited = new Promise<number>((resolve, reject) => {
      this.resolveExited = resolve
      this.rejectExited = reject
    })
  }

  kill(signal?: string | number): void {
    this.killCalls.push(signal)
  }

  exit(code: number, signal: string | null = null): void {
    this.signalCode = signal
    this.exitCode = signal ? null : code
    this.resolveExited(code)
  }

  fail(error: Error): void {
    this.rejectExited(error)
  }
}

type Harness = {
  handler: TerminalSocketHandler
  socket: FakeSocket
  processes: FakeProcess[]
  spawnCalls: TerminalSpawnOptions[]
  start(frame?: Record<string, unknown>): Promise<void>
  message(frame: unknown): Promise<void>
}

const handlers: TerminalSocketHandler[] = []

function createHarness(options: TerminalSocketHandlerOptions = {}): Harness {
  const socket = new FakeSocket()
  const processes: FakeProcess[] = []
  const spawnCalls: TerminalSpawnOptions[] = []
  const handler = createTerminalSocketHandler({
    cwd: '/server/cwd',
    shell: '/fixture/sh',
    env: { PATH: '/fixture/bin', LANG: 'C.UTF-8' },
    realpath: async cwd => cwd,
    stat: async () => ({ isDirectory: () => true }),
    isWithinFilesystemRoot: () => true,
    ...options,
    spawn: options.spawn ?? (spawnOptions => {
      const proc = new FakeProcess()
      processes.push(proc)
      spawnCalls.push(spawnOptions)
      return proc
    }),
  })
  handlers.push(handler)
  handler.open(socket)
  return {
    handler,
    socket,
    processes,
    spawnCalls,
    start: (frame = {}) => handler.message(socket, JSON.stringify({
      type: 'start', requestId: 'request-1', cols: 80, rows: 24, ...frame,
    })),
    message: frame => handler.message(socket, typeof frame === 'string' ? frame : JSON.stringify(frame)),
  }
}

function startFrame(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'start', requestId: 'request-1', cols: 80, rows: 24, ...overrides }
}

async function settle(): Promise<void> {
  await Bun.sleep(0)
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for terminal message')
    await Bun.sleep(10)
  }
}

afterEach(() => {
  for (const handler of handlers.splice(0)) handler.closeAll()
  closeAllTerminalServices()
})

describe('terminal socket protocol', () => {
  test('starts one server-owned PTY and handles input, resize, and idempotent close', async () => {
    const env = { PATH: '/fixture/bin', HOME: '/fixture/home', LANG: 'en_US.UTF-8', FIXTURE: 'server-only' }
    const harness = createHarness({ env })
    await harness.start()
    const proc = harness.processes[0]!
    const spawn = harness.spawnCalls[0]!

    expect(spawn.cmd).toEqual(['/fixture/sh'])
    expect(spawn.cwd).toBe('/server/cwd')
    expect(spawn.env).toMatchObject({
      PATH: '/fixture/bin', HOME: '/fixture/home', FIXTURE: 'server-only',
      SHELL: '/fixture/sh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
    })
    expect(spawn.terminal).toMatchObject({ cols: 80, rows: 24, name: 'xterm-256color' })
    expect(harness.socket.sent).toEqual([{ type: 'started', requestId: 'request-1', shell: '/fixture/sh', cwd: '/server/cwd' }])

    await harness.message({ type: 'input', data: 'printf ok\r' })
    await harness.message({ type: 'resize', cols: 120, rows: 40 })
    expect(proc.terminal.writes).toEqual(['printf ok\r'])
    expect(proc.terminal.resizes).toEqual([{ cols: 120, rows: 40 }])

    await harness.message({ type: 'close' })
    await harness.message({ type: 'close' })
    harness.handler.close(harness.socket)
    harness.handler.closeAll()
    expect(proc.killCalls).toEqual([undefined])
    expect(proc.terminal.closeCalls).toBe(1)
    expect(harness.socket.closeCalls).toEqual([{ code: 1000, reason: 'Terminal closed' }])
  })

  test('uses server shell fallbacks and forces a UTF-8 locale', async () => {
    const posix = createHarness({ shell: undefined, env: { SHELL: '/fixture/zsh', LC_ALL: 'C' } })
    await posix.start()
    expect(posix.spawnCalls[0]!.cmd).toEqual(['/fixture/zsh'])
    expect(posix.spawnCalls[0]!.env.LC_ALL).toBe('C.UTF-8')

    const sh = createHarness({ shell: undefined, env: { SHELL: 'relative/sh' } })
    await sh.start({ requestId: 'request-2' })
    expect(sh.spawnCalls[0]!.cmd).toEqual(['/bin/sh'])

    const win = createHarness({ shell: undefined, platform: 'win32', env: { ComSpec: 'C:\\Windows\\cmd.exe' } })
    await win.start({ requestId: 'request-3' })
    expect(win.spawnCalls[0]!.cmd).toEqual(['C:\\Windows\\cmd.exe'])
  })

  test('does not let start frames select shell, argv, environment, or extra fields', async () => {
    for (const extra of [
      { shell: '/bin/evil' },
      { argv: ['-c', 'id'] },
      { env: { FIXTURE: 'client-controlled' } },
      { sessionId: 'other-session' },
    ]) {
      const harness = createHarness()
      await harness.message(startFrame(extra))
      expect(harness.spawnCalls).toHaveLength(0)
      expect(harness.socket.sent.at(-1)).toMatchObject({ type: 'error', message: 'Invalid terminal start frame' })
      expect(harness.socket.closeCalls[0]?.code).toBe(1008)
    }
  })

  test('orders early output and a real exit after started without killing the exited process', async () => {
    let proc!: FakeProcess
    const harness = createHarness({
      spawn: options => {
        proc = new FakeProcess()
        options.terminal.data(proc.terminal, new TextEncoder().encode('early'))
        proc.exit(7)
        return proc
      },
    })
    await harness.start()
    await settle()

    expect(harness.socket.sent.map(message => message.type)).toEqual(['started', 'output', 'exit'])
    expect(harness.socket.sent[1]).toMatchObject({ requestId: 'request-1', data: 'early' })
    expect(harness.socket.sent[2]).toMatchObject({ requestId: 'request-1', code: 7, signal: null })
    expect(proc.killCalls).toHaveLength(0)
    expect(proc.terminal.closeCalls).toBe(1)
    expect(harness.socket.closeCalls).toEqual([{ code: 1000, reason: 'Terminal exited' }])
  })

  test('reports a signal as a null exit code', async () => {
    const harness = createHarness()
    await harness.start()
    const proc = harness.processes[0]!
    proc.exit(143, 'SIGTERM')
    await settle()
    expect(harness.socket.sent.at(-1)).toEqual({ type: 'exit', requestId: 'request-1', code: null, signal: 'SIGTERM' })
    expect(harness.socket.closeCalls[0]?.code).toBe(1000)
  })

  test('does not confuse PTY EOF with process exit and preserves split UTF-8', async () => {
    const harness = createHarness()
    await harness.start()
    const proc = harness.processes[0]!
    const options = harness.spawnCalls[0]!
    options.terminal.exit(proc.terminal, 0)
    await settle()
    expect(harness.socket.sent.some(message => message.type === 'exit')).toBe(false)

    const encoded = new TextEncoder().encode('终端')
    for (const byte of encoded) options.terminal.data(proc.terminal, Uint8Array.of(byte))
    expect(harness.socket.sent.filter(message => message.type === 'output').map(message => message.data).join('')).toBe('终端')
    expect(harness.socket.sent.some(message => typeof message.data === 'string' && message.data.includes('\uFFFD'))).toBe(false)

    proc.exit(0)
    await settle()
    expect(harness.socket.sent.at(-1)).toMatchObject({ type: 'exit', code: 0 })
  })

  test('canonicalizes an explicit cwd and enforces registered roots', async () => {
    const allowed = createHarness({ realpath: async () => '/canonical/work' })
    await allowed.start({ cwd: '/symlink/work' })
    expect(allowed.spawnCalls[0]!.cwd).toBe('/canonical/work')

    const cases: Array<{ cwd: unknown; options?: TerminalSocketHandlerOptions; closeCode: number }> = [
      { cwd: 'relative/path', closeCode: 1008 },
      { cwd: '/bad\0path', closeCode: 1008 },
      { cwd: '/file', options: { stat: async () => ({ isDirectory: () => false }) }, closeCode: 1008 },
      { cwd: '/outside', options: { isWithinFilesystemRoot: () => false }, closeCode: 1008 },
      { cwd: '/missing', options: { realpath: async () => { throw new Error('missing fixture') } }, closeCode: 1008 },
    ]
    for (const entry of cases) {
      const harness = createHarness(entry.options)
      await harness.start({ cwd: entry.cwd })
      expect(harness.spawnCalls).toHaveLength(0)
      expect(harness.socket.sent.at(-1)?.type).toBe('error')
      expect(harness.socket.closeCalls[0]?.code).toBe(entry.closeCode)
    }
  })

  test('rejects malformed frames, dimensions, identifiers, and oversized input', async () => {
    const invalidFrames: unknown[] = [
      '{', null, [], {},
      startFrame({ requestId: '' }),
      startFrame({ requestId: 'x'.repeat(TERMINAL_LIMITS.requestIdBytes + 1) }),
      startFrame({ requestId: '界'.repeat(43) }),
      startFrame({ cols: 0 }), startFrame({ cols: 1.5 }), startFrame({ cols: TERMINAL_LIMITS.maxCols + 1 }),
      startFrame({ rows: 0 }), startFrame({ rows: 1.5 }), startFrame({ rows: TERMINAL_LIMITS.maxRows + 1 }),
      startFrame({ cwd: '' }), startFrame({ cwd: 'x'.repeat(TERMINAL_LIMITS.cwdBytes + 1) }),
      { type: 'input', data: 'before start' },
      { type: 'unknown' },
    ]
    for (const frame of invalidFrames) {
      const harness = createHarness()
      await harness.message(frame)
      expect(harness.spawnCalls).toHaveLength(0)
      expect(harness.socket.sent.at(-1)?.type).toBe('error')
      expect(harness.socket.closeCalls).toHaveLength(1)
    }

    const largeInput = createHarness()
    await largeInput.start()
    await largeInput.message({ type: 'input', data: 'x'.repeat(TERMINAL_LIMITS.inputBytes + 1) })
    expect(largeInput.processes[0]!.terminal.writes).toHaveLength(0)
    expect(largeInput.socket.closeCalls[0]?.code).toBe(1009)

    const largeFrame = createHarness()
    await largeFrame.message(' '.repeat(TERMINAL_LIMITS.frameBytes + 1))
    expect(largeFrame.socket.sent.at(-1)).toMatchObject({ type: 'error', message: 'Terminal frame is too large' })
    expect(largeFrame.socket.closeCalls[0]?.code).toBe(1009)
  })

  test('rejects a second start and invalid running frames without spawning again', async () => {
    const harness = createHarness()
    await harness.start()
    await harness.start({ requestId: 'request-2' })
    expect(harness.spawnCalls).toHaveLength(1)
    expect(harness.socket.sent.at(-1)).toMatchObject({ type: 'error', requestId: 'request-1', message: 'A terminal can only be started once per connection' })
    expect(harness.processes[0]!.killCalls).toHaveLength(1)

    for (const frame of [
      { type: 'input', data: 'ok', extra: true },
      { type: 'resize', cols: 80, rows: 24, extra: true },
      { type: 'close', requestId: 'not-allowed' },
    ]) {
      const running = createHarness()
      await running.start()
      await running.message(frame)
      expect(running.spawnCalls).toHaveLength(1)
      expect(running.socket.sent.at(-1)?.type).toBe('error')
      expect(running.processes[0]!.killCalls).toHaveLength(1)
    }
  })

  test('bounds early output and fails closed', async () => {
    let proc!: FakeProcess
    const harness = createHarness({
      spawn: options => {
        proc = new FakeProcess()
        options.terminal.data(proc.terminal, new Uint8Array(TERMINAL_LIMITS.earlyOutputBytes + 1))
        return proc
      },
    })
    await harness.start()
    expect(harness.socket.sent.some(message => message.type === 'started')).toBe(false)
    expect(harness.socket.sent.at(-1)).toMatchObject({ type: 'error', message: 'Terminal produced too much output during startup' })
    expect(harness.socket.closeCalls[0]?.code).toBe(1013)
    expect(proc.killCalls).toHaveLength(1)
    expect(proc.terminal.closeCalls).toBe(1)
  })

  test('enforces socket backpressure with error, close, and process cleanup', async () => {
    const harness = createHarness({ maxBufferedBytes: 1_024 })
    await harness.start()
    const proc = harness.processes[0]!
    harness.socket.bufferedAmount = 1_025
    harness.spawnCalls[0]!.terminal.data(proc.terminal, new TextEncoder().encode('output'))
    expect(harness.socket.sent.at(-1)).toMatchObject({ type: 'error', message: 'Terminal socket backpressure limit exceeded' })
    expect(harness.socket.closeCalls[0]?.code).toBe(1013)
    expect(proc.killCalls).toHaveLength(1)
    expect(proc.terminal.closeCalls).toBe(1)
  })

  test('closes and kills on input, resize, spawn, and process failures', async () => {
    const write = createHarness()
    await write.start()
    write.processes[0]!.terminal.writeError = new Error('write fixture')
    await write.message({ type: 'input', data: 'x' })
    expect(write.socket.sent.at(-1)).toMatchObject({ type: 'error', message: 'Terminal input failed: write fixture' })
    expect(write.socket.closeCalls[0]?.code).toBe(1011)

    const resize = createHarness()
    await resize.start()
    resize.processes[0]!.terminal.resizeError = new Error('resize fixture')
    await resize.message({ type: 'resize', cols: 80, rows: 24 })
    expect(resize.socket.closeCalls[0]?.code).toBe(1011)

    const spawn = createHarness({ spawn: () => { throw new Error('spawn fixture') } })
    await spawn.start()
    expect(spawn.socket.sent.at(-1)).toMatchObject({ type: 'error', message: 'Unable to start terminal: spawn fixture' })
    expect(spawn.socket.closeCalls[0]?.code).toBe(1011)

    const exited = createHarness()
    await exited.start()
    exited.processes[0]!.fail(new Error('exited fixture'))
    await settle()
    expect(exited.socket.sent.at(-1)).toMatchObject({ type: 'error', message: 'Terminal process failed: exited fixture' })
    expect(exited.processes[0]!.killCalls).toHaveLength(1)
  })

  test('does not spawn when disconnected while resolving cwd', async () => {
    let resolveRealpath!: (cwd: string) => void
    const harness = createHarness({ realpath: () => new Promise<string>(resolve => { resolveRealpath = resolve }) })
    const starting = harness.start({ cwd: '/pending' })
    harness.handler.close(harness.socket)
    resolveRealpath('/pending')
    await starting
    expect(harness.spawnCalls).toHaveLength(0)
    expect(harness.socket.closeCalls).toHaveLength(0)
  })

  test('cleans up a reentrant close during spawn without sending started', async () => {
    const socket = new FakeSocket()
    const proc = new FakeProcess()
    let handler!: TerminalSocketHandler
    handler = createTerminalSocketHandler({
      cwd: '/server/cwd', shell: '/fixture/sh',
      spawn: () => {
        handler.close(socket)
        return proc
      },
    })
    handlers.push(handler)
    handler.open(socket)
    await handler.message(socket, JSON.stringify(startFrame()))
    expect(harnessMessages(socket)).toEqual([])
    expect(proc.killCalls).toHaveLength(1)
    expect(proc.terminal.closeCalls).toBe(1)
  })

  test('closeAll and global shutdown are idempotent across multiple connections', async () => {
    const first = createHarness()
    const second = createHarness()
    await first.start()
    await second.start({ requestId: 'request-2' })
    const firstProc = first.processes[0]!
    const secondProc = second.processes[0]!

    closeAllTerminalServices()
    closeAllTerminalServices()
    first.handler.closeAll()
    second.handler.closeAll()
    for (const harness of [first, second]) {
      expect(harness.socket.closeCalls).toEqual([{ code: 1001, reason: 'Server shutting down' }])
    }
    expect(firstProc.killCalls).toHaveLength(1)
    expect(secondProc.killCalls).toHaveLength(1)
    expect(firstProc.terminal.closeCalls).toBe(1)
    expect(secondProc.terminal.closeCalls).toBe(1)
  })
})

function harnessMessages(socket: FakeSocket): SentMessage[] {
  return socket.sent
}

test.skipIf(process.platform === 'win32')('native PTY smoke returns shell output and the real exit code', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-terminal-native-'))
  const socket = new FakeSocket()
  const handler = createTerminalSocketHandler({
    cwd: tempRoot,
    shell: '/bin/sh',
    env: { PATH: '/usr/bin:/bin', HOME: tempRoot, LANG: 'C.UTF-8' },
  })
  handlers.push(handler)
  try {
    handler.open(socket)
    await handler.message(socket, JSON.stringify({
      type: 'start', requestId: 'native-smoke', cols: 80, rows: 24,
    }))
    expect(socket.sent[0]).toMatchObject({ type: 'started', cwd: tempRoot, shell: '/bin/sh' })
    await handler.message(socket, JSON.stringify({
      type: 'input', data: "printf 'native-smoke-output\\n'\nexit 7\n",
    }))
    await waitFor(() => socket.sent.some(message => message.type === 'exit'))
    const output = socket.sent.filter(message => message.type === 'output').map(message => message.data).join('')
    expect(output).toContain('native-smoke-output')
    expect(socket.sent.at(-1)).toMatchObject({ type: 'exit', requestId: 'native-smoke', code: 7, signal: null })
  } finally {
    handler.closeAll()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})
