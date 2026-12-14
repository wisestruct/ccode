// @vitest-environment-options { "url": "http://10.2.5.121:3456/" }
import { beforeEach, describe, expect, it, vi } from 'vitest'

const clientMocks = vi.hoisted(() => ({
  setBaseUrl: vi.fn(),
  setAuthToken: vi.fn(),
  postVerify: vi.fn(),
}))

const connectionStoreMocks = vi.hoisted(() => ({
  connectWebAdmin: vi.fn(),
}))

vi.mock('../stores/serverConnectionStore', () => ({
  useServerConnectionStore: {
    getState: () => connectionStoreMocks,
  },
}))

vi.mock('../api/client', () => ({
  api: { post: clientMocks.postVerify },
  getDefaultBaseUrl: () => 'http://127.0.0.1:3456',
  hasExplicitDefaultBaseUrl: () => false,
  setAuthToken: clientMocks.setAuthToken,
  setBaseUrl: clientMocks.setBaseUrl,
}))

import {
  H5ConnectionRequiredError,
  H5_SERVER_URL_STORAGE_KEY,
  H5_TOKEN_STORAGE_KEY,
  WEB_ADMIN_TOKEN_STORAGE_KEY,
  initializeDesktopServerUrl,
  saveAndVerifyWebAdminConnection,
} from './desktopRuntime'
import { getActiveServerMode, setActiveServerMode } from './serverModeState'
import { isWebAdminSession, setWebAdminSession } from './webAdminSessionState'

function mockWebAdminResponses() {
  globalThis.fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ status: 'ok' }))
    .mockResolvedValueOnce(Response.json({
      status: 'ok',
      serverMode: 'remote',
      authKind: 'web-admin',
    })) as typeof fetch
}

describe('native Web Server administrator authentication', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setWebAdminSession(false)
    vi.useRealTimers()
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.history.replaceState({}, '', '/')
    Reflect.deleteProperty(window, 'desktopHost')
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__')
    Reflect.deleteProperty(window, '__TAURI__')
    setActiveServerMode('local')
  })

  it('authenticates the same-origin desktop with an administrator token instead of H5', async () => {
    window.localStorage.setItem(H5_SERVER_URL_STORAGE_KEY, window.location.origin)
    window.localStorage.setItem(H5_TOKEN_STORAGE_KEY, 'old-h5-token')
    window.sessionStorage.setItem(WEB_ADMIN_TOKEN_STORAGE_KEY, 'old-admin-token')
    window.history.replaceState({}, '', '/?token=web-admin-token&keep=yes#workspace')
    mockWebAdminResponses()

    await expect(initializeDesktopServerUrl()).resolves.toBe(window.location.origin)

    expect(clientMocks.setBaseUrl).toHaveBeenLastCalledWith(window.location.origin)
    expect(clientMocks.setAuthToken).toHaveBeenLastCalledWith('web-admin-token')
    expect(globalThis.fetch).toHaveBeenCalledWith(`${window.location.origin}/api/status`, {
      method: 'POST',
      cache: 'no-store',
      headers: { Authorization: 'Bearer web-admin-token' },
      signal: undefined,
    })
    expect(clientMocks.postVerify).not.toHaveBeenCalled()
    expect(window.sessionStorage.getItem(WEB_ADMIN_TOKEN_STORAGE_KEY)).toBe('web-admin-token')
    expect(isWebAdminSession()).toBe(true)
    expect(connectionStoreMocks.connectWebAdmin).toHaveBeenCalledTimes(1)
    expect(connectionStoreMocks.connectWebAdmin).toHaveBeenCalledWith(expect.objectContaining({ authKind: 'web-admin' }))
    expect(window.localStorage.getItem(H5_TOKEN_STORAGE_KEY)).toBe('old-h5-token')
    expect(connectionStoreMocks.connectWebAdmin).toHaveBeenCalledWith(expect.objectContaining({ serverMode: 'remote' }))
    expect(window.location.pathname).toBe('/')
    expect(window.location.search).toBe('?keep=yes')
    expect(window.location.hash).toBe('#workspace')
  })

  it('restores the administrator token from tab-scoped storage on refresh', async () => {
    window.sessionStorage.setItem(WEB_ADMIN_TOKEN_STORAGE_KEY, 'remembered-admin-token')
    mockWebAdminResponses()

    await expect(initializeDesktopServerUrl()).resolves.toBe(window.location.origin)

    expect(globalThis.fetch).toHaveBeenCalledWith(`${window.location.origin}/api/status`, {
      method: 'POST',
      cache: 'no-store',
      headers: { Authorization: 'Bearer remembered-admin-token' },
      signal: undefined,
    })
    expect(clientMocks.postVerify).not.toHaveBeenCalled()
    expect(connectionStoreMocks.connectWebAdmin).toHaveBeenCalledWith(expect.objectContaining({ serverMode: 'remote' }))
  })

  it('rejects a remote-desktop response instead of granting browser desktop UI', async () => {
    window.sessionStorage.setItem(WEB_ADMIN_TOKEN_STORAGE_KEY, 'valid-desktop-token')
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'ok' }))
      .mockResolvedValueOnce(Response.json({
        status: 'ok', serverMode: 'remote', authKind: 'remote-desktop',
      })) as typeof fetch

    await expect(initializeDesktopServerUrl()).rejects.toMatchObject({
      connectionKind: 'admin',
      reason: 'verify-failed',
    } satisfies Partial<H5ConnectionRequiredError>)
    expect(isWebAdminSession()).toBe(false)
    expect(connectionStoreMocks.connectWebAdmin).not.toHaveBeenCalled()
    expect(window.sessionStorage.getItem(WEB_ADMIN_TOKEN_STORAGE_KEY)).toBe('valid-desktop-token')
  })

  it('forgets a rejected administrator token without touching H5 pairing', async () => {
    window.localStorage.setItem(H5_TOKEN_STORAGE_KEY, 'valid-h5-token')
    window.sessionStorage.setItem(WEB_ADMIN_TOKEN_STORAGE_KEY, 'revoked-admin-token')
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'ok' }))
      .mockResolvedValueOnce(new Response(null, { status: 401 })) as typeof fetch

    await expect(initializeDesktopServerUrl()).rejects.toMatchObject({
      name: 'H5ConnectionRequiredError',
      connectionKind: 'admin',
      reason: 'invalid-token',
      message: 'The administrator token is invalid.',
    } satisfies Partial<H5ConnectionRequiredError>)

    expect(window.sessionStorage.getItem(WEB_ADMIN_TOKEN_STORAGE_KEY)).toBeNull()
    expect(window.localStorage.getItem(H5_TOKEN_STORAGE_KEY)).toBe('valid-h5-token')
    expect(clientMocks.setAuthToken).toHaveBeenLastCalledWith(null)
    expect(clientMocks.postVerify).not.toHaveBeenCalled()
  })

  it('requests an administrator token without making an H5 verification request', async () => {
    mockWebAdminResponses()

    await expect(initializeDesktopServerUrl()).rejects.toMatchObject({
      name: 'H5ConnectionRequiredError',
      connectionKind: 'admin',
      reason: 'missing-token',
    } satisfies Partial<H5ConnectionRequiredError>)

    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    expect(clientMocks.postVerify).not.toHaveBeenCalled()
    expect(getActiveServerMode()).toBe('local')
  })

  it('verifies a submitted administrator token without changing the desktop URL', async () => {
    window.history.replaceState({}, '', '/?keep=yes#workspace')
    mockWebAdminResponses()

    await expect(saveAndVerifyWebAdminConnection('  submitted-admin-token  ')).resolves.toBeUndefined()

    expect(clientMocks.setBaseUrl).toHaveBeenLastCalledWith(window.location.origin)
    expect(clientMocks.setAuthToken).toHaveBeenLastCalledWith('submitted-admin-token')
    expect(window.sessionStorage.getItem(WEB_ADMIN_TOKEN_STORAGE_KEY)).toBe('submitted-admin-token')
    expect(window.location.search).toBe('?keep=yes')
    expect(window.location.hash).toBe('#workspace')
    expect(clientMocks.postVerify).not.toHaveBeenCalled()
    expect(connectionStoreMocks.connectWebAdmin).toHaveBeenCalledWith(expect.objectContaining({ serverMode: 'remote' }))
  })

  it('keeps the saved administrator token during a transient verification failure', async () => {
    window.sessionStorage.setItem(WEB_ADMIN_TOKEN_STORAGE_KEY, 'previous-admin-token')
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'ok' }))
      .mockRejectedValueOnce(new TypeError('Network unavailable')) as typeof fetch

    await expect(saveAndVerifyWebAdminConnection('previous-admin-token')).rejects.toMatchObject({
      connectionKind: 'admin',
      reason: 'verify-failed',
    } satisfies Partial<H5ConnectionRequiredError>)

    expect(window.sessionStorage.getItem(WEB_ADMIN_TOKEN_STORAGE_KEY)).toBe('previous-admin-token')
    expect(clientMocks.setAuthToken).toHaveBeenLastCalledWith(null)
    expect(getActiveServerMode()).toBe('local')
  })

  it('keeps explicit H5 query tokens on the existing pairing path', async () => {
    window.history.replaceState({}, '', '/?h5Token=qr-token&keep=yes')
    globalThis.fetch = vi.fn().mockResolvedValue(Response.json({ status: 'ok' })) as typeof fetch
    clientMocks.postVerify.mockResolvedValueOnce({ ok: true })

    await expect(initializeDesktopServerUrl()).resolves.toBe(window.location.origin)

    expect(clientMocks.postVerify).toHaveBeenCalledWith('/api/h5-access/verify')
    expect(window.localStorage.getItem(H5_TOKEN_STORAGE_KEY)).toBe('qr-token')
    expect(window.sessionStorage.getItem(WEB_ADMIN_TOKEN_STORAGE_KEY)).toBeNull()
    expect(window.location.search).toBe('?keep=yes')
  })
})
