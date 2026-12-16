import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { browserHost } from '../lib/desktopHost/browserHost'

const remoteTerminalMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  write: vi.fn(),
  resize: vi.fn(),
  kill: vi.fn(),
  onOutput: vi.fn(),
  onExit: vi.fn(),
  closeAll: vi.fn(),
}))

vi.mock('./remoteTerminal', () => ({
  remoteTerminalApi: remoteTerminalMocks,
}))

describe('terminalApi desktop host bridge', () => {
  beforeEach(() => {
    vi.resetModules()
    Reflect.deleteProperty(window, 'desktopHost')
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    Reflect.deleteProperty(window, '__TAURI__')
    remoteTerminalMocks.spawn.mockReset().mockResolvedValue({
      session_id: 1_000_000_000,
      shell: '/bin/bash',
      cwd: '/remote/project',
    })
    remoteTerminalMocks.write.mockReset().mockResolvedValue(undefined)
    remoteTerminalMocks.resize.mockReset().mockResolvedValue(undefined)
    remoteTerminalMocks.kill.mockReset().mockResolvedValue(undefined)
    remoteTerminalMocks.onOutput.mockReset().mockResolvedValue(vi.fn())
    remoteTerminalMocks.onExit.mockReset().mockResolvedValue(vi.fn())
    remoteTerminalMocks.closeAll.mockReset()
  })

  afterEach(() => {
    Reflect.deleteProperty(window, 'desktopHost')
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    Reflect.deleteProperty(window, '__TAURI__')
  })

  it('routes terminal commands through an injected desktop host', async () => {
    const spawn = vi.fn().mockResolvedValue({
      session_id: 9,
      shell: '/bin/zsh',
      cwd: '/tmp/project',
    })
    const write = vi.fn().mockResolvedValue(undefined)
    const resize = vi.fn().mockResolvedValue(undefined)
    const kill = vi.fn().mockResolvedValue(undefined)
    const onOutput = vi.fn().mockResolvedValue(() => {})
    const onExit = vi.fn().mockResolvedValue(() => {})
    const getBashPath = vi.fn().mockResolvedValue('/bin/bash')
    const setBashPath = vi.fn().mockResolvedValue(undefined)

    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        terminal: true,
      },
      terminal: {
        spawn,
        write,
        resize,
        kill,
        onOutput,
        onExit,
        getBashPath,
        setBashPath,
      },
    }

    const { terminalApi } = await import('./terminal')
    const outputHandler = vi.fn()
    const exitHandler = vi.fn()

    await expect(terminalApi.spawn({ cols: 80, rows: 24, cwd: '/tmp/project' })).resolves.toEqual({
      session_id: 9,
      shell: '/bin/zsh',
      cwd: '/tmp/project',
    })
    await terminalApi.write(9, 'ls\n')
    await terminalApi.resize(9, 100, 30)
    await terminalApi.kill(9)
    await terminalApi.onOutput(outputHandler)
    await terminalApi.onExit(exitHandler)
    await expect(terminalApi.getBashPath()).resolves.toBe('/bin/bash')
    await terminalApi.setBashPath('/opt/bash')

    expect(terminalApi.isAvailable()).toBe(true)
    expect(spawn).toHaveBeenCalledWith({ cols: 80, rows: 24, cwd: '/tmp/project' })
    // New hot renderer must remain usable with an older, strict native preload.
    spawn.mockClear()
    await terminalApi.spawn({ cols: 80, rows: 24, requestId: 'early-event' })
    expect(spawn).toHaveBeenCalledWith({ cols: 80, rows: 24 })
    window.desktopHost.terminal.supportsStartupCorrelation = true
    await terminalApi.spawn({ cols: 80, rows: 24, requestId: 'early-event', sessionId: 'session-a' })
    expect(spawn).toHaveBeenLastCalledWith({ cols: 80, rows: 24, requestId: 'early-event' })
    expect(write).toHaveBeenCalledWith(9, 'ls\n')
    expect(resize).toHaveBeenCalledWith(9, 100, 30)
    expect(kill).toHaveBeenCalledWith(9)
    expect(onOutput).toHaveBeenCalledWith(outputHandler)
    expect(onExit).toHaveBeenCalledTimes(1)
    const exitPayload = { session_id: 9, code: 0 }
    onExit.mock.calls[0]![0](exitPayload)
    expect(exitHandler).toHaveBeenCalledWith(exitPayload)

    expect(setBashPath).toHaveBeenCalledWith('/opt/bash')
  })

  it('uses the remote backend only when the active remote server advertises it', async () => {
    const { terminalApi } = await import('./terminal')
    const { useServerConnectionStore } = await import('../stores/serverConnectionStore')
    useServerConnectionStore.setState({
      activeMode: 'remote',
      capabilities: { ...useServerConnectionStore.getState().capabilities, remoteTerminal: false },
    })

    expect(terminalApi.isAvailable()).toBe(false)
    expect(() => terminalApi.spawn({ cols: 80, rows: 24 })).toThrow('does not support')

    useServerConnectionStore.setState({
      capabilities: { ...useServerConnectionStore.getState().capabilities, remoteTerminal: true },
    })
    await expect(terminalApi.spawn({ requestId: 'remote-start', sessionId: 'session-a', cols: 80, rows: 24 })).resolves.toEqual({
      session_id: 1_000_000_000,
      shell: '/bin/bash',
      cwd: '/remote/project',
    })
    expect(terminalApi.isAvailable()).toBe(true)
    expect(remoteTerminalMocks.spawn).toHaveBeenCalledWith({
      requestId: 'remote-start', sessionId: 'session-a', cols: 80, rows: 24,
    })
    await terminalApi.onOutput(vi.fn())
    await terminalApi.onExit(vi.fn())
    expect(remoteTerminalMocks.onOutput).toHaveBeenCalledTimes(1)
    expect(remoteTerminalMocks.onExit).toHaveBeenCalledTimes(1)
  })

  it('pins each session to its owner across local and remote profile changes', async () => {
    const native = {
      spawn: vi.fn().mockResolvedValue({ session_id: 9, shell: '/bin/zsh', cwd: '/local' }),
      write: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      onOutput: vi.fn().mockResolvedValue(vi.fn()),
      onExit: vi.fn().mockResolvedValue(vi.fn()),
      getBashPath: vi.fn().mockResolvedValue(null),
      setBashPath: vi.fn().mockResolvedValue(undefined),
    }
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: { ...browserHost.capabilities, terminal: true },
      terminal: native,
    }
    const { terminalApi } = await import('./terminal')
    const { useServerConnectionStore } = await import('../stores/serverConnectionStore')
    useServerConnectionStore.setState({ activeMode: 'local' })
    await terminalApi.spawn({ cols: 80, rows: 24 })

    useServerConnectionStore.setState({
      activeMode: 'remote',
      capabilities: { ...useServerConnectionStore.getState().capabilities, remoteTerminal: true },
    })
    await terminalApi.spawn({ cols: 80, rows: 24, requestId: 'remote-owned' })
    await terminalApi.write(9, 'local\n')
    await terminalApi.write(1_000_000_000, 'remote\n')
    useServerConnectionStore.setState({ activeMode: 'local' })
    await terminalApi.resize(1_000_000_000, 100, 30)
    await terminalApi.kill(9)
    await terminalApi.kill(1_000_000_000)

    expect(native.write).toHaveBeenCalledWith(9, 'local\n')
    expect(remoteTerminalMocks.write).toHaveBeenCalledWith(1_000_000_000, 'remote\n')
    expect(native.write).not.toHaveBeenCalledWith(1_000_000_000, expect.anything())
    expect(remoteTerminalMocks.resize).toHaveBeenCalledWith(1_000_000_000, 100, 30)
    expect(native.kill).toHaveBeenCalledWith(9)
    expect(remoteTerminalMocks.kill).toHaveBeenCalledWith(1_000_000_000)
  })

  it('removes remote owners after exit and kill, including an exit before spawn settles', async () => {
    const nativeKill = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      capabilities: { ...browserHost.capabilities, terminal: true },
      terminal: { ...browserHost.terminal, kill: nativeKill },
    }
    let signalExit!: (payload: { requestId: string; session_id: number; code: number }) => void
    remoteTerminalMocks.onExit.mockImplementation((handler) => {
      signalExit = handler
      return Promise.resolve(vi.fn())
    })
    const { terminalApi } = await import('./terminal')
    const { useServerConnectionStore } = await import('../stores/serverConnectionStore')
    useServerConnectionStore.setState({
      activeMode: 'remote',
      capabilities: { ...useServerConnectionStore.getState().capabilities, remoteTerminal: true },
    })
    await terminalApi.onExit(vi.fn())

    await terminalApi.spawn({ requestId: 'remote-finished', cols: 80, rows: 24 })
    signalExit({ requestId: 'remote-finished', session_id: 1_000_000_000, code: 0 })
    useServerConnectionStore.setState({ activeMode: 'local' })
    await terminalApi.kill(1_000_000_000)
    await terminalApi.kill(1_000_000_000)

    let finishEarlySpawn!: (result: { session_id: number; shell: string; cwd: string }) => void
    remoteTerminalMocks.spawn.mockReturnValueOnce(new Promise((resolve) => {
      finishEarlySpawn = resolve
    }))
    useServerConnectionStore.setState({ activeMode: 'remote' })
    const earlySpawn = terminalApi.spawn({ requestId: 'remote-early-exit', cols: 80, rows: 24 })
    signalExit({ requestId: 'remote-early-exit', session_id: 1_000_000_001, code: 9 })
    finishEarlySpawn({ session_id: 1_000_000_001, shell: '/bin/sh', cwd: '/remote/project' })
    await earlySpawn
    useServerConnectionStore.setState({ activeMode: 'local' })
    await terminalApi.kill(1_000_000_001)

    expect(nativeKill.mock.calls).toEqual([[1_000_000_000], [1_000_000_000], [1_000_000_001]])
    expect(remoteTerminalMocks.kill).not.toHaveBeenCalled()
  })

  it('unsubscribes the successful backend when subscribing to the other backend fails', async () => {
    const remoteOutputUnlisten = vi.fn()
    const nativeExitUnlisten = vi.fn()
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      capabilities: { ...browserHost.capabilities, terminal: true },
      terminal: {
        ...browserHost.terminal,
        onOutput: vi.fn().mockRejectedValue(new Error('native output unavailable')),
        onExit: vi.fn().mockResolvedValue(nativeExitUnlisten),
      },
    }
    remoteTerminalMocks.onOutput.mockResolvedValue(remoteOutputUnlisten)
    remoteTerminalMocks.onExit.mockRejectedValue(new Error('remote exit unavailable'))
    const { terminalApi } = await import('./terminal')

    await expect(terminalApi.onOutput(vi.fn())).rejects.toThrow('native output unavailable')
    await expect(terminalApi.onExit(vi.fn())).rejects.toThrow('remote exit unavailable')

    expect(remoteOutputUnlisten).toHaveBeenCalledTimes(1)
    expect(nativeExitUnlisten).toHaveBeenCalledTimes(1)
  })

  it('getBashPath remains a native-only operation in remote terminal mode', async () => {
    const getBashPath = vi.fn().mockResolvedValue('/bin/bash')
    const setBashPath = vi.fn().mockResolvedValue(undefined)
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: { ...browserHost.capabilities, terminal: true },
      terminal: { ...browserHost.terminal, getBashPath, setBashPath },
    }
    const { terminalApi } = await import('./terminal')
    const { useServerConnectionStore } = await import('../stores/serverConnectionStore')
    useServerConnectionStore.setState({
      activeMode: 'remote',
      capabilities: { ...useServerConnectionStore.getState().capabilities, remoteTerminal: true },
    })

    await expect(terminalApi.getBashPath()).resolves.toBe('/bin/bash')
    await terminalApi.setBashPath('/opt/bash')
    expect(getBashPath).toHaveBeenCalled()
    expect(setBashPath).toHaveBeenCalledWith('/opt/bash')
    expect(remoteTerminalMocks.spawn).not.toHaveBeenCalled()
  })

  it('keeps terminal unavailable in browser fallback', async () => {
    const { terminalApi } = await import('./terminal')

    expect(terminalApi.isAvailable()).toBe(false)
    expect(() => terminalApi.spawn({ cols: 80, rows: 24 })).toThrow(
      'Terminal is available in the desktop app runtime.',
    )
  })
})
