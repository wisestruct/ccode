import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  ServerAdminAuthService,
  getServerAuthFilePath,
} from './serverAdminAuthService.js'

const STARTUP_TOKEN_ID = 'system:startup'

describe('ServerAdminAuthService startup token rotation', () => {
  let tempRoot: string
  let auth: ServerAdminAuthService

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-haha-startup-token-'))
    auth = new ServerAdminAuthService({
      CLAUDE_CONFIG_DIR: tempRoot,
      CC_HAHA_SERVER_AUTO_BOOTSTRAP: '0',
    })
  })

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true })
  })

  test('rotates one dedicated token while preserving manual tokens and plaintext-free storage', async () => {
    const manual = await auth.createToken('workstation')
    const sameNameManual = await auth.createToken('startup')

    const first = await auth.rotateStartupToken()
    expect(first.record.id).toBe(STARTUP_TOKEN_ID)
    expect(first.record.name).toBe('startup')
    expect(await auth.validateToken(first.token)).toBe(true)

    const second = await auth.rotateStartupToken()
    expect(second.token).not.toBe(first.token)
    expect(await auth.validateToken(first.token)).toBe(false)
    expect(await auth.validateToken(second.token)).toBe(true)
    expect(await auth.validateToken(manual.token)).toBe(true)
    expect(await auth.validateToken(sameNameManual.token)).toBe(true)

    const { tokens } = await auth.listTokens()
    expect(tokens).toHaveLength(3)
    expect(tokens.filter(record => record.id === STARTUP_TOKEN_ID)).toHaveLength(1)
    expect(tokens.find(record => record.id === manual.record.id)?.tokenHash).toBe(manual.record.tokenHash)
    expect(tokens.find(record => record.id === sameNameManual.record.id)?.tokenHash).toBe(sameNameManual.record.tokenHash)

    const raw = await fs.readFile(getServerAuthFilePath({ CLAUDE_CONFIG_DIR: tempRoot }), 'utf8')
    expect(raw).toContain(second.record.tokenHash)
    for (const token of [manual.token, sameNameManual.token, first.token, second.token]) {
      expect(raw).not.toContain(token)
    }
  })

  test('serializes concurrent rotations so only one startup token remains valid', async () => {
    const rotations = await Promise.all([
      auth.rotateStartupToken(),
      auth.rotateStartupToken(),
      auth.rotateStartupToken(),
    ])

    const valid = await Promise.all(rotations.map(result => auth.validateToken(result.token)))
    expect(valid.filter(Boolean)).toHaveLength(1)

    const { tokens } = await auth.listTokens()
    expect(tokens.filter(record => record.id === STARTUP_TOKEN_ID)).toHaveLength(1)
    const raw = await fs.readFile(getServerAuthFilePath({ CLAUDE_CONFIG_DIR: tempRoot }), 'utf8')
    for (const result of rotations) expect(raw).not.toContain(result.token)
  })
})
