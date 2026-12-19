import { describe, expect, it } from 'bun:test'
import { FirefoxBidiTransport } from '../firefoxBidiTransport'
import { redactSensitiveHeaders } from '../security'
import type { WebSocketLike } from '../wsTransport'

type BidiRecord = Record<string, unknown>
type Responder = (method: string, params: BidiRecord) => BidiRecord

class FakeBidiWebSocket implements WebSocketLike {
  readyState = 0
  autoRespond = true
  readonly commands: Array<{ id: number; method: string; params: BidiRecord }> = []
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(private readonly responder: Responder) {}

  send(data: string): void {
    const command = JSON.parse(data) as {
      id: number
      method: string
      params: BidiRecord
    }
    this.commands.push(command)
    if (!this.autoRespond) return
    queueMicrotask(() => {
      try {
        this.emit('message', {
          data: JSON.stringify({
            id: command.id,
            type: 'success',
            result: this.responder(command.method, command.params),
          }),
        })
      } catch (error) {
        this.emit('message', {
          data: JSON.stringify({
            id: command.id,
            type: 'error',
            error: 'invalid argument',
            message: error instanceof Error ? error.message : String(error),
          }),
        })
      }
    })
  }

  close(): void {
    this.readyState = 3
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  emit(type: string, event: unknown = {}): void {
    if (type === 'open') this.readyState = 1
    if (type === 'close') this.readyState = 3
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  emitBidiEvent(method: string, params: BidiRecord): void {
    this.emit('message', {
      data: JSON.stringify({ type: 'event', method, params }),
    })
  }
}

const stringValue = (value: string): BidiRecord => ({ type: 'string', value })
const nullValue = (): BidiRecord => ({ type: 'null' })
const nodeValue = (sharedId: string): BidiRecord => ({
  type: 'node',
  sharedId,
  value: null,
})
const arrayValue = (items: BidiRecord[], handle?: string): BidiRecord => ({
  type: 'array',
  ...(handle ? { handle } : {}),
  value: items,
})
const objectValue = (
  entries: Record<string, BidiRecord>,
  handle?: string,
): BidiRecord => ({
  type: 'object',
  ...(handle ? { handle } : {}),
  value: Object.entries(entries).map(([key, value]) => [key, value]),
})
const success = (result: BidiRecord): BidiRecord => ({ type: 'success', result })

async function createConnectedTransport(
  extraResponder: Responder = () => ({}),
): Promise<{ socket: FakeBidiWebSocket; transport: FirefoxBidiTransport }> {
  const responder: Responder = (method, params) => {
    if (method === 'session.new') {
      return { capabilities: { browserName: 'firefox', browserVersion: '162.0.1' } }
    }
    if (method === 'session.subscribe') return {}
    if (method === 'browsingContext.getTree') {
      return { contexts: [{ context: 'context-1', url: 'about:blank', children: [] }] }
    }
    return extraResponder(method, params)
  }
  const socket = new FakeBidiWebSocket(responder)
  const transport = new FirefoxBidiTransport({
    wsUrl: 'ws://127.0.0.1:45678/session',
    defaultCommandTimeoutMs: 1_000,
    webSocketFactory: () => socket,
  })
  const connecting = transport.connect()
  socket.emit('open')
  await connecting
  return { socket, transport }
}

describe('browserUse/firefoxBidiTransport', () => {
  it('connects a BiDi session and maps targets, navigation, screenshots, and input', async () => {
    const { socket, transport } = await createConnectedTransport((method, params) => {
      if (method === 'script.evaluate' && params.expression === 'document.title || ""') {
        return success(stringValue('Fixture title'))
      }
      if (method === 'browsingContext.navigate') {
        return { navigation: 'navigation-1', url: params.url }
      }
      if (method === 'browsingContext.captureScreenshot') return { data: 'c2NyZWVuc2hvdA==' }
      return {}
    })

    const version = await transport.send<{ product?: string }>('Browser.getVersion')
    expect(version.product).toBe('Firefox/162.0.1')
    const subscription = socket.commands.find(command => command.method === 'session.subscribe')
    expect(subscription?.params.events).toContain('network.fetchError')
    expect(subscription?.params.events).not.toContain('network.fetchingError')

    const targets = await transport.send<{
      targetInfos: Array<{ targetId: string; title: string }>
    }>('Target.getTargets')
    expect(targets.targetInfos).toEqual([
      {
        targetId: 'context-1',
        type: 'page',
        title: 'Fixture title',
        url: 'about:blank',
        attached: false,
      },
    ])
    expect(await transport.send('Target.attachToTarget', { targetId: 'context-1' })).toEqual({
      sessionId: 'context-1',
    })

    const navigation = await transport.send(
      'Page.navigate',
      { url: 'http://127.0.0.1:8080/fixture' },
      { sessionId: 'context-1' },
    )
    expect(navigation).toEqual({ frameId: 'context-1', loaderId: 'navigation-1' })
    await transport.send(
      'Page.captureScreenshot',
      { format: 'jpeg', quality: 70 },
      { sessionId: 'context-1' },
    )
    const screenshot = socket.commands.find(command => command.method === 'browsingContext.captureScreenshot')
    expect(screenshot?.params.format).toEqual({ type: 'image/jpeg', quality: 0.7 })

    await transport.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x: 20.4, y: 30.5 },
      { sessionId: 'context-1' },
    )
    await transport.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', button: 'left', x: 20, y: 30 },
      { sessionId: 'context-1' },
    )
    await transport.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', button: 'left', x: 20, y: 30 },
      { sessionId: 'context-1' },
    )
    await transport.send('Input.insertText', { text: 'Hi' }, { sessionId: 'context-1' })
    const pointerActions = socket.commands
      .filter(command => command.method === 'input.performActions')
      .flatMap(command => (command.params.actions as BidiRecord[])[0]?.actions as BidiRecord[])
    expect(pointerActions.slice(0, 3)).toEqual([
      { type: 'pointerMove', x: 20, y: 31, duration: 0, origin: 'viewport' },
      { type: 'pointerDown', button: 0 },
      { type: 'pointerUp', button: 0 },
    ])
    expect(pointerActions.slice(3)).toEqual([
      { type: 'keyDown', value: 'H' },
      { type: 'keyUp', value: 'H' },
      { type: 'keyDown', value: 'i' },
      { type: 'keyUp', value: 'i' },
    ])
    await transport.close()
  })

  it('keeps nested object properties and accessibility DOM nodes referenceable', async () => {
    const { transport } = await createConnectedTransport((method, params) => {
      if (method !== 'script.evaluate' && method !== 'script.callFunction') return {}
      if (method === 'script.evaluate' && params.expression === 'fixture-object') {
        return success(objectValue({}, 'root-1'))
      }
      if (method === 'script.evaluate' && String(params.expression).includes('MAX_NODES = 600')) {
        return success(arrayValue([
          objectValue({
            nodeId: stringValue('root'),
            parentId: stringValue(''),
            role: stringValue('RootWebArea'),
            name: stringValue('Fixture'),
            element: nullValue(),
            properties: objectValue({}),
          }),
          objectValue({
            nodeId: stringValue('button'),
            parentId: stringValue('root'),
            role: stringValue('button'),
            name: stringValue('Go'),
            element: nodeValue('button-shared'),
            properties: objectValue({ disabled: { type: 'boolean', value: false } }),
          }),
        ]))
      }
      if (method === 'script.callFunction') {
        const declaration = String(params.functionDeclaration)
        if (declaration.includes('Object.getOwnPropertyNames')) {
          return success(arrayValue([stringValue('candidates'), stringValue('title')]))
        }
        if (declaration === 'function(name) { return this[name]; }') {
          const args = params.arguments as BidiRecord[]
          if (args[0]?.value === 'candidates') {
            return success(arrayValue([nodeValue('candidate-shared')], 'array-1'))
          }
          return success(stringValue('Fixture title'))
        }
      }
      throw new Error(`Unexpected script command: ${method}`)
    })

    const evaluated = await transport.send<{
      result: { objectId: string }
    }>('Runtime.evaluate', { expression: 'fixture-object', returnByValue: false }, {
      sessionId: 'context-1',
    })
    const properties = await transport.send<{
      result: Array<{ name: string; value?: { objectId?: string; value?: unknown } }>
    }>('Runtime.getProperties', { objectId: evaluated.result.objectId, ownProperties: true }, {
      sessionId: 'context-1',
    })
    expect(properties.result[0]?.name).toBe('candidates')
    expect(properties.result[0]?.value?.objectId).toBe('array-1')
    expect(properties.result[1]).toMatchObject({
      name: 'title',
      value: { type: 'string', value: 'Fixture title' },
    })

    const accessibility = await transport.send<{
      nodes: Array<{
        nodeId: string
        parentId?: string
        backendDOMNodeId?: number
        childIds?: string[]
      }>
    }>('Accessibility.getFullAXTree', undefined, { sessionId: 'context-1' })
    expect(accessibility.nodes[0]?.childIds).toEqual(['button'])
    expect(accessibility.nodes[1]?.parentId).toBe('root')
    expect(accessibility.nodes[1]?.backendDOMNodeId).toBeGreaterThan(0)
    const resolved = await transport.send<{
      object: { objectId: string }
    }>('DOM.resolveNode', { backendNodeId: accessibility.nodes[1]?.backendDOMNodeId }, {
      sessionId: 'context-1',
    })
    expect(resolved.object.objectId).toBe('button-shared')
    await transport.close()
  })

  it('maps BiDi events and rejects pending commands on unexpected disconnect', async () => {
    const { socket, transport } = await createConnectedTransport()
    const events: Array<{ method: string; params: BidiRecord; sessionId?: string }> = []
    const disconnects: string[] = []
    transport.onEvent((method, params, sessionId) => {
      events.push({ method, params, sessionId })
    })
    transport.onDisconnect(reason => disconnects.push(reason))

    socket.emitBidiEvent('network.responseCompleted', {
      context: 'context-1',
      request: { request: 'request-1' },
      response: {
        status: 200,
        statusText: 'OK',
        headers: [
          { name: 'Content-Type', value: stringValue('text/plain') },
          { name: 'Set-Cookie', value: stringValue('session=secret') },
        ],
      },
    })
    socket.emitBidiEvent('network.fetchError', {
      context: 'context-1',
      request: { request: 'request-1' },
      errorText: 'NS_ERROR_FAILURE',
    })
    socket.emitBidiEvent('browsingContext.userPromptOpened', {
      context: 'context-1',
      type: 'alert',
      message: 'Fixture alert',
    })
    expect(events.map(event => event.method)).toEqual([
      'Network.responseReceived',
      'Network.loadingFailed',
      'Page.javascriptDialogOpening',
    ])
    expect(events.every(event => event.sessionId === 'context-1')).toBe(true)
    const response = events[0]?.params.response as {
      headers?: Record<string, string>
    }
    expect(redactSensitiveHeaders(response.headers)).toEqual({
      'Content-Type': 'text/plain',
    })

    socket.autoRespond = false
    const pending = transport.send('Page.reload', {}, {
      sessionId: 'context-1',
      timeoutMs: 5_000,
    })
    socket.emit('close', { reason: 'browser exited' })
    await expect(pending).rejects.toThrow('browser exited')
    expect(disconnects).toEqual(['browser exited'])
    expect(transport.isConnected()).toBe(false)
    socket.emit('close', { reason: 'duplicate' })
    expect(disconnects).toEqual(['browser exited'])
    await transport.close()
  })
})
