import type {
  CdpEventListener,
  CdpSendOptions,
  CdpTransport,
} from './types'
import type {
  WebSocketConstructor,
  WebSocketLike,
} from './wsTransport'

type BidiValue = Record<string, unknown>
type BidiReference = { handle: string } | { sharedId: string }
type BidiTarget = { context: string; sandbox?: string }

interface PendingCommand {
  method: string
  resolve: (result: BidiValue) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  abortCleanup?: () => void
}

interface ContextState {
  context: string
  url: string
  navigation: string
  entries: Array<{ id: number; navigation: string; url: string }>
  currentIndex: number
  pendingHistoryIndex?: number
  reloadPending?: boolean
}

export interface FirefoxBidiTransportOptions {
  wsUrl: string
  connectTimeoutMs?: number
  defaultCommandTimeoutMs?: number
  webSocketFactory?: (url: string) => WebSocketLike
}

const WS_OPEN = 1
const BIDI_EVENTS = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.navigationStarted',
  'browsingContext.domContentLoaded',
  'browsingContext.load',
  'browsingContext.userPromptOpened',
  'browsingContext.userPromptClosed',
  'log.entryAdded',
  'network.beforeRequestSent',
  'network.responseCompleted',
  'network.fetchError',
]

const SPECIAL_KEYS: Record<string, string> = {
  Enter: '\uE007',
  Tab: '\uE004',
  Escape: '\uE00C',
  Esc: '\uE00C',
  Backspace: '\uE003',
  Delete: '\uE017',
  ArrowUp: '\uE012',
  ArrowDown: '\uE013',
  ArrowLeft: '\uE014',
  ArrowRight: '\uE015',
  Home: '\uE011',
  End: '\uE010',
  PageUp: '\uE00E',
  PageDown: '\uE00F',
  Shift: '\uE008',
  Control: '\uE009',
  Alt: '\uE00A',
  Meta: '\uE03D',
}

const FIREFOX_ACCESSIBILITY_TREE_EXPRESSION = `(() => {
  const MAX_NODES = 600
  const EXCLUDED_SELECTOR = '[data-workspace-browser-zoom="true"], [data-cc-haha-browser-cursor="true"], [data-preview-agent], [data-cc-preview-agent], #__preview_agent_root, #__cc_haha_preview_agent__'
  const NAME_FROM_CONTENT_ROLES = new Set(['button', 'link', 'heading', 'option', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio'])
  const clean = value => String(value || '').replace(/\\s+/g, ' ').trim()
  const nodes = [{ nodeId: 'ff-ax-root', parentId: '', role: 'RootWebArea', name: document.title || '', element: null, properties: {} }]

  function roleFor(el) {
    const explicit = clean(el.getAttribute('role')).split(' ')[0]
    if (explicit) return explicit === 'text' ? 'statictext' : explicit
    const tag = el.tagName.toLowerCase()
    if (tag === 'a' && el.hasAttribute('href')) return 'link'
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox'
    if (tag === 'option') return 'option'
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'nav') return 'navigation'
    if (tag === 'main') return 'main'
    if (tag === 'header') return 'banner'
    if (tag === 'footer') return 'contentinfo'
    if (tag === 'aside') return 'complementary'
    if (tag === 'form') return 'form'
    if (tag === 'dialog') return 'dialog'
    if (tag === 'img') return 'img'
    if (tag === 'ul' || tag === 'ol') return 'list'
    if (tag === 'li') return 'listitem'
    if (tag === 'table') return 'table'
    if (tag === 'tr') return 'row'
    if (tag === 'th') return 'columnheader'
    if (tag === 'article') return 'article'
    if (tag === 'section') return 'region'
    if (el.tabIndex >= 0 || typeof el.onclick === 'function') return 'button'
    return 'generic'
  }

  function accessibleName(el, role) {
    const ariaLabel = clean(el.getAttribute('aria-label'))
    if (ariaLabel) return ariaLabel
    const labelledBy = clean(el.getAttribute('aria-labelledby'))
    if (labelledBy) {
      const label = labelledBy.split(' ').map(id => clean(document.getElementById(id)?.textContent)).filter(Boolean).join(' ')
      if (label) return label
    }
    if (el.labels) {
      const label = Array.from(el.labels).map(item => clean(item.textContent)).filter(Boolean).join(' ')
      if (label) return label
    }
    const alt = clean(el.getAttribute('alt'))
    if (alt) return alt
    const placeholder = clean(el.getAttribute('placeholder'))
    if (placeholder) return placeholder
    const title = clean(el.getAttribute('title'))
    if (title) return title
    if (role === 'button' && el.tagName.toLowerCase() === 'input') {
      return clean(el.value || el.getAttribute('type') || 'button')
    }
    if (NAME_FROM_CONTENT_ROLES.has(role)) return clean(el.textContent)
    return ''
  }

  function ariaBoolean(el, name, nativeValue) {
    const raw = el.getAttribute(name)
    if (raw === 'true') return true
    if (raw === 'false') return false
    return typeof nativeValue === 'boolean' ? nativeValue : undefined
  }

  function visitText(node, parentId, parentRole) {
    if (NAME_FROM_CONTENT_ROLES.has(parentRole)) return
    const text = clean(node.nodeValue)
    if (!text || text.length < 2 || text.length > 160 || nodes.length >= MAX_NODES) return
    nodes.push({
      nodeId: 'ff-ax-' + nodes.length,
      parentId,
      role: 'statictext',
      name: text,
      element: null,
      properties: {},
    })
  }

  function visitElement(el, parentId) {
    if (nodes.length >= MAX_NODES) return
    const tag = el.tagName.toLowerCase()
    if (['script', 'style', 'noscript', 'template', 'path'].includes(tag)) return
    if (el.getAttribute('aria-hidden') === 'true' || (tag === 'input' && el.type === 'hidden')) return
    if (el.matches?.(EXCLUDED_SELECTOR) || el.closest?.(EXCLUDED_SELECTOR)) return
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return

    const role = roleFor(el)
    const properties = {
      disabled: ariaBoolean(el, 'aria-disabled', Boolean(el.disabled)),
      checked: ariaBoolean(el, 'aria-checked', typeof el.checked === 'boolean' && role === 'checkbox' || role === 'radio' ? el.checked : undefined),
      expanded: ariaBoolean(el, 'aria-expanded', undefined),
      selected: ariaBoolean(el, 'aria-selected', tag === 'option' ? el.selected : undefined),
    }
    if (/^h[1-6]$/.test(tag)) properties.level = Number(tag[1])
    const item = {
      nodeId: 'ff-ax-' + nodes.length,
      parentId,
      role,
      name: accessibleName(el, role),
      element: el,
      value: ['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton'].includes(role) && typeof el.value === 'string' ? el.value : undefined,
      properties,
    }
    nodes.push(item)
    const currentId = item.nodeId
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) visitText(child, currentId, role)
      else if (child.nodeType === Node.ELEMENT_NODE) visitElement(child, currentId)
      if (nodes.length >= MAX_NODES) break
    }
    if (el.shadowRoot?.mode === 'open' && nodes.length < MAX_NODES) {
      for (const child of el.shadowRoot.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) visitText(child, currentId, role)
        else if (child.nodeType === Node.ELEMENT_NODE) visitElement(child, currentId)
      }
    }
  }

  if (document.documentElement) visitElement(document.documentElement, 'ff-ax-root')
  return nodes
})()`

function asRecord(value: unknown): BidiValue {
  return typeof value === 'object' && value !== null
    ? value as BidiValue
    : {}
}

function remoteItems(remote: BidiValue): BidiValue[] {
  return Array.isArray(remote.value)
    ? remote.value.map(asRecord)
    : []
}

function remoteProperty(remote: BidiValue, name: string): BidiValue {
  for (const entry of Array.isArray(remote.value) ? remote.value : []) {
    if (!Array.isArray(entry) || entry.length !== 2 || entry[0] !== name) continue
    return asRecord(entry[1])
  }
  return {}
}

function localValue(remote: BidiValue): unknown {
  const type = remote.type
  if (
    type === 'string' || type === 'number' || type === 'boolean' ||
    type === 'bigint'
  ) {
    return remote.value
  }
  if (type === 'null') return null
  if (type === 'undefined') return undefined
  if (type === 'array') return remoteItems(remote).map(localValue)
  if (type === 'object') {
    const result: Record<string, unknown> = {}
    for (const entry of Array.isArray(remote.value) ? remote.value : []) {
      if (!Array.isArray(entry) || entry.length !== 2) continue
      const key = typeof entry[0] === 'string'
        ? entry[0]
        : String(localValue(asRecord(entry[0])))
      result[key] = localValue(asRecord(entry[1]))
    }
    return result
  }
  if (type === 'date') return remote.value
  return remote.value
}

function inputText(key: string): string {
  return SPECIAL_KEYS[key] ?? key
}

function pointerButton(button: unknown): number {
  return button === 'right' ? 2 : button === 'middle' ? 1 : 0
}

/**
 * Presents the Browser Use engine's CDP-shaped transport over WebDriver BiDi.
 * BiDi browsing context ids double as CDP target/session ids; no fake extra
 * target process is created for a tab.
 */
export class FirefoxBidiTransport implements CdpTransport {
  readonly kind = 'chrome' as const
  readonly wsUrl: string

  private ws: WebSocketLike | null = null
  private connected = false
  private closed = false
  private disconnectNotified = false
  private nextId = 1
  private nextBackendNodeId = 1
  private nextWorldId = 1
  private capabilities: BidiValue = {}
  private readonly pending = new Map<number, PendingCommand>()
  private readonly eventListeners = new Set<CdpEventListener>()
  private readonly disconnectListeners = new Set<(reason: string) => void>()
  private readonly contexts = new Map<string, ContextState>()
  private readonly activeContextIds = new Set<string>()
  private readonly objectRefs = new Map<string, BidiReference>()
  private readonly objectGroups = new Map<string, Set<string>>()
  private readonly backendByObjectId = new Map<string, number>()
  private readonly refByBackendId = new Map<number, BidiReference>()
  private readonly worlds = new Map<number, BidiTarget>()
  private readonly connectTimeoutMs: number
  private readonly defaultCommandTimeoutMs: number
  private readonly webSocketFactory: (url: string) => WebSocketLike

  constructor(options: FirefoxBidiTransportOptions) {
    this.wsUrl = options.wsUrl
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000
    this.defaultCommandTimeoutMs = options.defaultCommandTimeoutMs ?? 30_000
    this.webSocketFactory = options.webSocketFactory ?? ((url: string) => {
      const WsCtor = globalThis.WebSocket as unknown as WebSocketConstructor | undefined
      if (!WsCtor) throw new Error('Global WebSocket is not available in this runtime')
      return new WsCtor(url)
    })
  }

  async connect(): Promise<void> {
    if (this.connected) return
    if (this.closed) throw new Error('Firefox BiDi transport is already closed')
    const ws = this.webSocketFactory(this.wsUrl)
    this.ws = ws

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) {
          try { ws.close() } catch {}
          reject(error)
        } else {
          resolve()
        }
      }
      const timer = setTimeout(() => {
        finish(new Error(`Timed out connecting to Firefox BiDi after ${this.connectTimeoutMs}ms`))
      }, this.connectTimeoutMs)
      ws.addEventListener('open', () => finish())
      ws.addEventListener('error', event => {
        const message = asRecord(event).message
        const error = new Error(typeof message === 'string' ? message : 'Firefox BiDi WebSocket error')
        if (!settled) finish(error)
        else this.handleDisconnect(error.message)
      })
      ws.addEventListener('close', event => {
        const reason = String(asRecord(event).reason || 'socket closed')
        if (!settled) finish(new Error(`Firefox BiDi closed before open: ${reason}`))
        else this.handleDisconnect(reason)
      })
      ws.addEventListener('message', event => this.handleMessage(event))
    })

    try {
      const session = await this.rawSend('session.new', { capabilities: {} }, { timeoutMs: this.connectTimeoutMs })
      this.capabilities = asRecord(session.capabilities)
      await this.rawSend('session.subscribe', { events: BIDI_EVENTS }, { timeoutMs: this.connectTimeoutMs })
      await this.refreshContexts()
      this.connected = true
    } catch (error) {
      await this.close()
      throw error
    }
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.ws?.readyState === WS_OPEN
  }

  onEvent(listener: CdpEventListener): () => void {
    this.eventListeners.add(listener)
    return () => { this.eventListeners.delete(listener) }
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener)
    return () => { this.disconnectListeners.delete(listener) }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    options: CdpSendOptions = {},
  ): Promise<T> {
    if (!this.isConnected()) throw new Error(`Firefox BiDi transport not connected (cannot send ${method})`)
    if (options.signal?.aborted) throw new Error(`CDP command ${method} aborted`)

    switch (method) {
      case 'Browser.getVersion':
        return {
          product: `Firefox/${String(this.capabilities.browserVersion ?? '')}`,
          protocolVersion: 'WebDriver BiDi',
        } as T
      case 'Target.getTargets':
        return { targetInfos: await this.getTargetInfos(options) } as T
      case 'Target.createTarget': {
        const created = await this.rawSend('browsingContext.create', { type: 'tab' }, options)
        const context = String(created.context ?? '')
        this.ensureContext(context)
        if (typeof params.url === 'string' && params.url && params.url !== 'about:blank') {
          await this.navigate(context, params.url, options)
        }
        return { targetId: context } as T
      }
      case 'Target.attachToTarget': {
        const context = String(params.targetId ?? '')
        this.ensureContext(context)
        return { sessionId: context } as T
      }
      case 'Target.activateTarget': {
        const context = String(params.targetId ?? '')
        await this.rawSend('browsingContext.activate', { context }, options)
        this.activeContextIds.add(context)
        return {} as T
      }
      case 'Target.closeTarget':
        await this.rawSend('browsingContext.close', {
          context: String(params.targetId ?? ''),
          promptUnload: false,
        }, options)
        return { success: true } as T
      case 'Page.enable':
      case 'DOM.enable':
      case 'Runtime.enable':
      case 'Network.enable':
      case 'Log.enable':
      case 'Page.startScreencast':
      case 'Page.stopScreencast':
      case 'Page.screencastFrameAck':
        return {} as T
      case 'Page.bringToFront':
        await this.rawSend('browsingContext.activate', { context: this.contextFor(options) }, options)
        return {} as T
      case 'Page.navigate':
        return await this.navigate(this.contextFor(options), String(params.url ?? ''), options) as T
      case 'Page.reload': {
        const context = this.contextFor(options)
        const state = this.ensureContext(context)
        state.reloadPending = true
        const result = await this.rawSend('browsingContext.reload', { context, wait: 'none' }, options)
        this.recordNavigation(context, String(result.navigation ?? ''), String(result.url ?? ''))
        return result as T
      }
      case 'Page.getNavigationHistory': {
        const state = this.ensureContext(this.contextFor(options))
        return {
          currentIndex: state.currentIndex,
          entries: state.entries.map(entry => ({ id: entry.id, url: entry.url })),
        } as T
      }
      case 'Page.navigateToHistoryEntry': {
        const context = this.contextFor(options)
        const state = this.ensureContext(context)
        const index = state.entries.findIndex(entry => entry.id === params.entryId)
        if (index < 0) throw new Error(`Unknown Firefox history entry: ${String(params.entryId)}`)
        state.pendingHistoryIndex = index
        const result = await this.rawSend('browsingContext.traverseHistory', {
          context,
          delta: index - state.currentIndex,
        }, options)
        state.currentIndex = index
        state.pendingHistoryIndex = undefined
        if (result.url) state.url = String(result.url)
        return result as T
      }
      case 'Page.getFrameTree': {
        const state = this.ensureContext(this.contextFor(options))
        return {
          frameTree: {
            frame: { id: state.context, loaderId: state.navigation, url: state.url },
          },
        } as T
      }
      case 'Page.captureScreenshot': {
        const format = params.format === 'png' ? 'image/png' : 'image/jpeg'
        const result = await this.rawSend('browsingContext.captureScreenshot', {
          context: this.contextFor(options),
          format: {
            type: format,
            ...(format === 'image/jpeg' && typeof params.quality === 'number'
              ? { quality: params.quality / 100 }
              : {}),
          },
        }, options)
        return { data: result.data } as T
      }
      case 'Page.getLayoutMetrics': {
        const value = await this.evaluateValue(this.contextFor(options), `(() => {
          const vv = window.visualViewport
          return {
            width: window.innerWidth,
            height: window.innerHeight,
            clientWidth: document.documentElement.clientWidth,
            clientHeight: document.documentElement.clientHeight,
            pageX: vv?.pageX ?? window.scrollX,
            pageY: vv?.pageY ?? window.scrollY,
            offsetX: vv?.offsetLeft ?? 0,
            offsetY: vv?.offsetTop ?? 0,
            scale: vv?.scale ?? 1
          }
        })()`, options)
        const metrics = asRecord(value)
        const viewport = {
          clientWidth: metrics.clientWidth,
          clientHeight: metrics.clientHeight,
        }
        const visual = {
          pageX: metrics.pageX,
          pageY: metrics.pageY,
          offsetX: metrics.offsetX,
          offsetY: metrics.offsetY,
          scale: metrics.scale,
        }
        return {
          cssLayoutViewport: viewport,
          layoutViewport: viewport,
          cssVisualViewport: visual,
          visualViewport: visual,
        } as T
      }
      case 'Runtime.evaluate':
        return await this.evaluate(params, options) as T
      case 'Runtime.callFunctionOn':
        return await this.callFunction(params, options) as T
      case 'Runtime.getProperties':
        return await this.getProperties(params, options) as T
      case 'Runtime.releaseObjectGroup': {
        const group = String(params.objectGroup ?? '')
        const handles = [...(this.objectGroups.get(group) ?? [])]
        this.objectGroups.delete(group)
        if (handles.length > 0) {
          await this.rawSend('script.disown', {
            target: this.scriptTarget(options),
            handles,
          }, options).catch(() => {})
        }
        return {} as T
      }
      case 'Page.addScriptToEvaluateOnNewDocument': {
        const result = await this.rawSend('script.addPreloadScript', {
          functionDeclaration: `() => { ${String(params.source ?? '')} }`,
          contexts: [this.contextFor(options)],
          ...(typeof params.worldName === 'string' ? { sandbox: params.worldName } : {}),
        }, options)
        return { identifier: result.script } as T
      }
      case 'Page.removeScriptToEvaluateOnNewDocument':
        await this.rawSend('script.removePreloadScript', { script: params.identifier }, options)
        return {} as T
      case 'Page.createIsolatedWorld': {
        const id = this.nextWorldId++
        const target = {
          context: this.contextFor(options),
          sandbox: String(params.worldName ?? `cc-haha-${id}`),
        }
        this.worlds.set(id, target)
        return { executionContextId: id } as T
      }
      case 'DOM.describeNode': {
        const objectId = String(params.objectId ?? '')
        return { node: { backendNodeId: this.backendNodeId(objectId) } } as T
      }
      case 'DOM.resolveNode': {
        const id = Number(params.backendNodeId)
        const ref = this.refByBackendId.get(id)
        if (!ref) throw new Error(`Unknown Firefox DOM node: ${id}`)
        const objectId = 'handle' in ref ? ref.handle : ref.sharedId
        return { object: { objectId } } as T
      }
      case 'DOM.getContentQuads': {
        const ref = this.refByBackendId.get(Number(params.backendNodeId))
        if (!ref) return { quads: [] } as unknown as T
        const value = await this.callFunctionValue(ref, `function() {
          const r = this.getBoundingClientRect()
          return [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom]
        }`, [], options)
        return { quads: Array.isArray(value) ? [value] : [] } as T
      }
      case 'DOM.getNodeForLocation': {
        const result = await this.evaluateRaw(`document.elementFromPoint(${Number(params.x) - 0} - window.scrollX, ${Number(params.y) - 0} - window.scrollY)`, options, false)
        const objectId = this.registerObject(result.result)
        return { backendNodeId: objectId ? this.backendNodeId(objectId) : undefined } as T
      }
      case 'DOM.focus': {
        const ref = this.refByBackendId.get(Number(params.backendNodeId))
        if (!ref) return {} as T
        await this.callFunctionValue(ref, 'function() { this.focus(); }', [], options)
        return {} as T
      }
      case 'DOM.scrollIntoViewIfNeeded': {
        const ref = this.refByBackendId.get(Number(params.backendNodeId))
        if (!ref) return {} as T
        await this.callFunctionValue(ref, `function() {
          this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        }`, [], options)
        return {} as T
      }
      case 'Accessibility.getFullAXTree':
        return await this.getFullAccessibilityTree(options) as T
      case 'Input.dispatchMouseEvent':
        await this.dispatchMouse(params, options)
        return {} as T
      case 'Input.dispatchKeyEvent':
        await this.dispatchKey(params, options)
        return {} as T
      case 'Input.insertText':
        await this.insertText(String(params.text ?? ''), options)
        return {} as T
      case 'Page.handleJavaScriptDialog':
        await this.rawSend('browsingContext.handleUserPrompt', {
          context: this.contextFor(options),
          accept: params.accept !== false,
          ...(typeof params.promptText === 'string' ? { userText: params.promptText } : {}),
        }, options)
        return {} as T
      default:
        throw new Error(`Firefox BiDi does not support CDP command ${method}`)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.rejectAll(new Error('Firefox BiDi transport closed'))
    const ws = this.ws
    this.ws = null
    try { ws?.close(1000, 'normal closure') } catch {}
  }

  private contextFor(options: CdpSendOptions): string {
    const context = options.sessionId ?? ''
    if (!context) throw new Error('Firefox BiDi command requires a tab sessionId')
    return context
  }

  private scriptTarget(options: CdpSendOptions): BidiTarget {
    if (typeof options.sessionId !== 'string') throw new Error('Firefox script command requires a tab sessionId')
    return { context: options.sessionId }
  }

  private targetForParams(params: BidiValue, options: CdpSendOptions): BidiTarget {
    return typeof params.contextId === 'number'
      ? this.worlds.get(params.contextId) ?? this.scriptTarget(options)
      : this.scriptTarget(options)
  }

  private async rawSend<T = BidiValue>(
    method: string,
    params: BidiValue,
    options: CdpSendOptions = {},
  ): Promise<T> {
    const ws = this.ws
    if (this.closed || !ws || ws.readyState !== WS_OPEN) {
      throw new Error(`Firefox BiDi socket is not open (cannot send ${method})`)
    }
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? this.defaultCommandTimeoutMs
    return new Promise<T>((resolve, reject) => {
      const entry: PendingCommand = {
        method,
        resolve: result => resolve(result as T),
        reject,
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          entry.abortCleanup?.()
          reject(new Error(`Firefox BiDi command "${method}" timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }
      if (options.signal) {
        const abort = () => {
          this.pending.delete(id)
          if (entry.timer) clearTimeout(entry.timer)
          entry.abortCleanup?.()
          reject(new Error(`Firefox BiDi command "${method}" aborted`))
        }
        options.signal.addEventListener('abort', abort, { once: true })
        entry.abortCleanup = () => options.signal?.removeEventListener('abort', abort)
      }
      this.pending.set(id, entry)
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        entry.abortCleanup?.()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private async refreshContexts(options: CdpSendOptions = {}): Promise<void> {
    const result = await this.rawSend('browsingContext.getTree', {}, options)
    const roots = Array.isArray(result.contexts) ? result.contexts.map(asRecord) : []
    for (const context of roots) this.ensureContext(String(context.context ?? ''), String(context.url ?? ''))
  }

  private ensureContext(context: string, url = ''): ContextState {
    if (!context) throw new Error('Firefox BiDi response did not include a browsing context')
    const existing = this.contexts.get(context)
    if (existing) {
      if (url) existing.url = url
      return existing
    }
    const state: ContextState = {
      context,
      url: url || 'about:blank',
      navigation: `initial-${context}`,
      entries: [{ id: 1, navigation: `initial-${context}`, url: url || 'about:blank' }],
      currentIndex: 0,
    }
    this.contexts.set(context, state)
    return state
  }

  private recordNavigation(context: string, navigation: string, url: string): void {
    const state = this.ensureContext(context)
    const current = state.entries[state.currentIndex]
    if (state.pendingHistoryIndex !== undefined) {
      state.currentIndex = state.pendingHistoryIndex
      state.pendingHistoryIndex = undefined
    } else if (navigation && current?.navigation !== navigation && !state.reloadPending) {
      state.entries.splice(state.currentIndex + 1)
      state.entries.push({
        id: Math.max(0, ...state.entries.map(entry => entry.id)) + 1,
        navigation: navigation || `navigation-${state.entries.length + 1}`,
        url: url || state.url,
      })
      state.currentIndex = state.entries.length - 1
    }
    state.reloadPending = false
    if (navigation) state.navigation = navigation
    if (url) state.url = url
    const entry = state.entries[state.currentIndex]
    if (entry) {
      if (navigation) entry.navigation = navigation
      if (url) entry.url = url
    }
  }

  private async navigate(context: string, url: string, options: CdpSendOptions): Promise<BidiValue> {
    const result = await this.rawSend('browsingContext.navigate', {
      context,
      url,
      wait: 'none',
    }, options)
    this.recordNavigation(context, String(result.navigation ?? ''), url)
    return {
      frameId: context,
      loaderId: result.navigation,
      ...(result.errorText ? { errorText: result.errorText } : {}),
    }
  }

  private async getTargetInfos(options: CdpSendOptions): Promise<BidiValue[]> {
    const result = await this.rawSend('browsingContext.getTree', {}, options)
    const contexts = Array.isArray(result.contexts) ? result.contexts.map(asRecord) : []
    return Promise.all(contexts.map(async item => {
      const context = String(item.context ?? '')
      const state = this.ensureContext(context, String(item.url ?? ''))
      const title = await this.evaluateValue(context, 'document.title || ""', { timeoutMs: 2_000 })
        .catch(() => '')
      return {
        targetId: context,
        type: 'page',
        title: typeof title === 'string' ? title : '',
        url: state.url,
        attached: this.activeContextIds.has(context),
      }
    }))
  }

  private objectReference(remote: BidiValue): BidiReference | null {
    if (remote.type === 'node' && typeof remote.sharedId === 'string') {
      return { sharedId: remote.sharedId }
    }
    if (typeof remote.handle === 'string') return { handle: remote.handle }
    if (typeof remote.sharedId === 'string') return { sharedId: remote.sharedId }
    return null
  }

  private registerObject(remote: BidiValue, objectGroup?: string): string | undefined {
    const ref = this.objectReference(remote)
    if (!ref) return undefined
    const objectId = 'handle' in ref ? ref.handle : ref.sharedId
    this.objectRefs.set(objectId, ref)
    if (remote.type === 'node') this.backendNodeId(objectId)
    if (objectGroup && 'handle' in ref) {
      const handles = this.objectGroups.get(objectGroup) ?? new Set<string>()
      handles.add(ref.handle)
      this.objectGroups.set(objectGroup, handles)
    }
    return objectId
  }

  private backendNodeId(objectId: string): number | undefined {
    if (!objectId || !this.objectRefs.has(objectId)) return undefined
    const existing = this.backendByObjectId.get(objectId)
    if (existing) return existing
    const ref = this.objectRefs.get(objectId)!
    const id = this.nextBackendNodeId++
    this.backendByObjectId.set(objectId, id)
    this.refByBackendId.set(id, ref)
    return id
  }

  private cdpRemote(remote: BidiValue, returnByValue: boolean, objectGroup?: string): BidiValue {
    const objectId = this.registerObject(remote, objectGroup)
    const primitive = ['string', 'number', 'boolean', 'bigint', 'null', 'undefined'].includes(String(remote.type))
    return {
      type: ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(String(remote.type))
        ? remote.type
        : 'object',
      ...(remote.type === 'node' ? { subtype: 'node' } : {}),
      ...(returnByValue || primitive ? { value: localValue(remote) } : {}),
      ...(objectId ? { objectId } : {}),
      ...(remote.type === 'node' ? { description: 'Node' } : {}),
    }
  }

  private scriptTargetForParams(params: BidiValue, options: CdpSendOptions): BidiTarget {
    return this.targetForParams(params, options)
  }

  private async evaluateRaw(
    expression: string,
    options: CdpSendOptions,
    returnByValue: boolean,
    params: BidiValue = {},
  ): Promise<BidiValue> {
    const result = await this.rawSend('script.evaluate', {
      expression,
      target: this.scriptTargetForParams(params, options),
      awaitPromise: params.awaitPromise === true,
      resultOwnership: returnByValue ? 'none' : 'root',
      serializationOptions: { maxObjectDepth: 8, maxDomDepth: 0 },
      ...(typeof params.objectGroup === 'string' ? { userActivation: false } : {}),
    }, options)
    if (result.type === 'exception') {
      return { exceptionDetails: asRecord(result.exceptionDetails), result: asRecord(result.result) }
    }
    return result
  }

  private async evaluate(params: BidiValue, options: CdpSendOptions): Promise<BidiValue> {
    const returnByValue = params.returnByValue === true
    const result = await this.evaluateRaw(String(params.expression ?? ''), options, returnByValue, params)
    return {
      result: this.cdpRemote(asRecord(result.result), returnByValue, String(params.objectGroup ?? '') || undefined),
      ...(result.exceptionDetails ? { exceptionDetails: result.exceptionDetails } : {}),
    }
  }

  private toBidiArgument(argument: BidiValue): BidiValue {
    if (typeof argument.objectId === 'string') {
      const ref = this.objectRefs.get(argument.objectId)
      if (ref) return ref
    }
    if ('value' in argument) {
      const value = argument.value
      if (value === null) return { type: 'null' }
      if (value === undefined) return { type: 'undefined' }
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return { type: typeof value, value }
      }
      if (Array.isArray(value)) {
        return {
          type: 'array',
          value: value.map(item => this.toBidiArgument({ value: item })),
        }
      }
      if (typeof value === 'object') {
        return {
          type: 'object',
          value: Object.entries(value).map(([key, item]) => [key, this.toBidiArgument({ value: item })]),
        }
      }
    }
    if (argument.unserializableValue === 'NaN') return { type: 'number', value: 'NaN' }
    return { type: 'undefined' }
  }

  private async callFunctionRaw(
    ref: BidiReference,
    declaration: string,
    args: BidiValue[],
    options: CdpSendOptions,
    returnByValue: boolean,
    objectGroup?: string,
  ): Promise<BidiValue> {
    const result = await this.rawSend('script.callFunction', {
      functionDeclaration: declaration,
      this: ref,
      arguments: args,
      target: this.scriptTarget(options),
      awaitPromise: true,
      resultOwnership: returnByValue ? 'none' : 'root',
      serializationOptions: { maxObjectDepth: 8, maxDomDepth: 0 },
    }, options)
    if (result.type === 'exception') throw new Error(JSON.stringify(result.exceptionDetails))
    return { result: this.cdpRemote(asRecord(result.result), returnByValue, objectGroup) }
  }

  private async callFunction(params: BidiValue, options: CdpSendOptions): Promise<BidiValue> {
    const objectId = String(params.objectId ?? '')
    const ref = this.objectRefs.get(objectId)
    if (!ref) throw new Error(`Unknown Firefox script object: ${objectId}`)
    return this.callFunctionRaw(
      ref,
      String(params.functionDeclaration ?? ''),
      (Array.isArray(params.arguments) ? params.arguments.map(asRecord) : []).map(value => this.toBidiArgument(value)),
      options,
      params.returnByValue === true,
      String(params.objectGroup ?? '') || undefined,
    )
  }

  private async callFunctionValue(
    ref: BidiReference,
    declaration: string,
    args: BidiValue[],
    options: CdpSendOptions,
  ): Promise<unknown> {
    const result = await this.callFunctionRaw(ref, declaration, args, options, true)
    return asRecord(result.result).value
  }

  private async evaluateValue(context: string, expression: string, options: CdpSendOptions): Promise<unknown> {
    const result = await this.evaluateRaw(expression, { ...options, sessionId: context }, true)
    return localValue(asRecord(result.result))
  }

  private async getProperties(params: BidiValue, options: CdpSendOptions): Promise<BidiValue> {
    const objectId = String(params.objectId ?? '')
    const ref = this.objectRefs.get(objectId)
    if (!ref) return { result: [] }
    const names = await this.callFunctionValue(
      ref,
      'function() { return Object.getOwnPropertyNames(this); }',
      [],
      options,
    )
    if (!Array.isArray(names)) return { result: [] }
    // BiDi only guarantees a handle for the root result. Fetch each property as
    // a root value so nested arrays, objects, and DOM nodes remain referenceable.
    const properties: BidiValue[] = []
    for (const name of names) {
      if (typeof name !== 'string') continue
      const property = await this.callFunctionRaw(
        ref,
        'function(name) { return this[name]; }',
        [{ type: 'string', value: name }],
        options,
        false,
      )
      properties.push({
        name,
        value: property.result,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return { result: properties }
  }

  private async getFullAccessibilityTree(options: CdpSendOptions): Promise<BidiValue> {
    const raw = await this.evaluateRaw(FIREFOX_ACCESSIBILITY_TREE_EXPRESSION, options, true)
    if (raw.exceptionDetails) {
      throw new Error(`Firefox accessibility scan failed: ${JSON.stringify(raw.exceptionDetails)}`)
    }
    const rawNodes = remoteItems(asRecord(raw.result))
    const nodes: BidiValue[] = []
    const childIds = new Map<string, string[]>()
    for (const [index, rawNode] of rawNodes.entries()) {
      const nodeId = String(localValue(remoteProperty(rawNode, 'nodeId')) ?? `ff-ax-${index}`)
      const parentId = String(localValue(remoteProperty(rawNode, 'parentId')) ?? '')
      if (parentId) {
        const siblings = childIds.get(parentId) ?? []
        siblings.push(nodeId)
        childIds.set(parentId, siblings)
      }
      const element = remoteProperty(rawNode, 'element')
      const objectId = element.type === 'node' ? this.registerObject(element) : undefined
      const backendNodeId = objectId ? this.backendNodeId(objectId) : undefined
      const role = String(localValue(remoteProperty(rawNode, 'role')) ?? 'generic')
      const name = String(localValue(remoteProperty(rawNode, 'name')) ?? '')
      const value = localValue(remoteProperty(rawNode, 'value'))
      const rawProperties = asRecord(localValue(remoteProperty(rawNode, 'properties')))
      nodes.push({
        nodeId,
        ...(parentId ? { parentId } : {}),
        role: { type: 'role', value: role },
        name: { type: 'computedString', value: name },
        ...(value !== undefined ? { value: { value } } : {}),
        ...(backendNodeId ? { backendDOMNodeId: backendNodeId } : {}),
        frameId: this.contextFor(options),
        properties: Object.entries(rawProperties)
          .filter(([, propertyValue]) => propertyValue !== undefined)
          .map(([propertyName, propertyValue]) => ({
            name: propertyName,
            value: {
              type: typeof propertyValue === 'number' ? 'integer' : typeof propertyValue,
              value: propertyValue,
            },
          })),
      })
    }
    for (const node of nodes) {
      node.childIds = childIds.get(String(node.nodeId)) ?? []
    }
    return { nodes }
  }

  private async dispatchMouse(params: BidiValue, options: CdpSendOptions): Promise<void> {
    const type = String(params.type ?? '')
    const context = this.contextFor(options)
    if (type === 'mouseWheel') {
      await this.rawSend('input.performActions', {
        context,
        actions: [{
          type: 'wheel',
          id: 'cc-haha-wheel',
          actions: [{
            type: 'scroll',
            x: Number(params.x ?? 0),
            y: Number(params.y ?? 0),
            deltaX: Number(params.deltaX ?? 0),
            deltaY: Number(params.deltaY ?? 0),
            duration: 0,
            origin: 'viewport',
          }],
        }],
      }, options)
      return
    }
    let action: BidiValue
    if (type === 'mousePressed' || type === 'mouseReleased') {
      action = {
        type: type === 'mousePressed' ? 'pointerDown' : 'pointerUp',
        button: pointerButton(params.button),
      }
    } else {
      action = {
        type: 'pointerMove',
        x: Math.round(Number(params.x ?? 0)),
        y: Math.round(Number(params.y ?? 0)),
        duration: 0,
        origin: 'viewport',
      }
    }
    await this.rawSend('input.performActions', {
      context,
      actions: [{
        type: 'pointer',
        id: 'cc-haha-mouse',
        parameters: { pointerType: 'mouse' },
        actions: [action],
      }],
    }, options)
  }

  private async dispatchKey(params: BidiValue, options: CdpSendOptions): Promise<void> {
    const type = String(params.type ?? '')
    if (type === 'char') return
    const key = String(params.key ?? '')
    if (!key) return
    await this.rawSend('input.performActions', {
      context: this.contextFor(options),
      actions: [{
        type: 'key',
        id: 'cc-haha-keyboard',
        actions: [{
          type: type === 'keyUp' ? 'keyUp' : 'keyDown',
          value: inputText(key),
        }],
      }],
    }, options)
  }

  private async insertText(text: string, options: CdpSendOptions): Promise<void> {
    const actions = Array.from(text).flatMap(value => [
      { type: 'keyDown', value },
      { type: 'keyUp', value },
    ])
    if (actions.length === 0) return
    await this.rawSend('input.performActions', {
      context: this.contextFor(options),
      actions: [{ type: 'key', id: 'cc-haha-keyboard', actions }],
    }, options)
  }

  private emit(method: string, params: BidiValue, sessionId?: string): void {
    for (const listener of this.eventListeners) {
      try { listener(method, params, sessionId) } catch {}
    }
  }

  private handleMessage(event: unknown): void {
    const data = asRecord(event).data ?? event
    let text: string
    if (typeof data === 'string') {
      text = data
    } else if (data instanceof ArrayBuffer) {
      text = new TextDecoder().decode(data)
    } else if (ArrayBuffer.isView(data)) {
      text = new TextDecoder().decode(data)
    } else {
      return
    }
    let message: BidiValue
    try { message = asRecord(JSON.parse(text)) } catch { return }
    if (typeof message.id === 'number') {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.abortCleanup?.()
      if (message.type === 'error') {
        entry.reject(new Error(`Firefox BiDi error (${entry.method}): ${String(message.error ?? 'unknown')}: ${String(message.message ?? '')}`))
      } else {
        entry.resolve(asRecord(message.result))
      }
      return
    }
    if (message.type !== 'event' || typeof message.method !== 'string') return
    this.handleBidiEvent(message.method, asRecord(message.params))
  }

  private handleBidiEvent(method: string, params: BidiValue): void {
    const context = typeof params.context === 'string' ? params.context : undefined
    if (method === 'browsingContext.navigationStarted' && context) {
      const navigation = String(params.navigation ?? '')
      const url = String(params.url ?? '')
      this.recordNavigation(context, navigation, url)
      this.emit('Page.frameNavigated', {
        frame: { id: context, loaderId: navigation, url },
      }, context)
      return
    }
    if (
      (method === 'browsingContext.domContentLoaded' || method === 'browsingContext.load') && context
    ) {
      const url = String(params.url ?? '')
      const navigation = String(params.navigation ?? '')
      this.recordNavigation(context, navigation, url)
      this.emit(
        method === 'browsingContext.load' ? 'Page.loadEventFired' : 'Page.domContentEventFired',
        { timestamp: Number(params.timestamp ?? Date.now()) / 1000 },
        context,
      )
      return
    }
    if (method === 'browsingContext.contextCreated' && context) {
      this.ensureContext(context, String(params.url ?? ''))
      this.emit('Target.targetCreated', {
        targetInfo: { targetId: context, type: 'page', url: String(params.url ?? '') },
      })
      return
    }
    if (method === 'browsingContext.contextDestroyed' && context) {
      this.contexts.delete(context)
      this.emit('Target.targetDestroyed', { targetId: context })
      this.emit('Target.detachedFromTarget', { sessionId: context, targetId: context }, context)
      return
    }
    if (method === 'browsingContext.userPromptOpened' && context) {
      this.emit('Page.javascriptDialogOpening', {
        type: params.type,
        message: params.message,
        ...(params.defaultValue !== undefined ? { defaultPrompt: params.defaultValue } : {}),
        hasBrowserHandler: true,
      }, context)
      return
    }
    if (method === 'browsingContext.userPromptClosed' && context) {
      this.emit('Page.javascriptDialogClosed', {}, context)
      return
    }
    if (method === 'log.entryAdded') {
      const entry = asRecord(params.entry)
      const source = asRecord(entry.source)
      const sessionId = typeof source.context === 'string' ? source.context : context
      this.emit('Runtime.consoleAPICalled', {
        type: entry.level ?? 'log',
        args: [{ value: typeof entry.text === 'string' ? entry.text : '' }],
      }, sessionId)
      if (entry.type === 'javascript') this.emit('Log.entryAdded', { entry }, sessionId)
      return
    }
    if (method === 'network.beforeRequestSent') {
      const request = asRecord(params.request)
      const requestId = String(request.request ?? '')
      this.emit('Network.requestWillBeSent', {
        requestId,
        type: asRecord(params.initiator).type,
        request: {
          url: request.url,
          method: request.method,
          headers: this.headerRecord(request.headers),
        },
      }, context)
      return
    }
    if (method === 'network.responseCompleted') {
      const response = asRecord(params.response)
      this.emit('Network.responseReceived', {
        requestId: String(asRecord(params.request).request ?? ''),
        response: {
          ...response,
          headers: this.headerRecord(response.headers),
        },
      }, context)
      return
    }
    if (method === 'network.fetchError') {
      this.emit('Network.loadingFailed', {
        requestId: String(asRecord(params.request).request ?? ''),
        errorText: params.errorText,
      }, context)
    }
  }

  private headerRecord(value: unknown): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const item of Array.isArray(value) ? value.map(asRecord) : []) {
      if (typeof item.name !== 'string') continue
      headers[item.name] = String(localValue(asRecord(item.value)) ?? '')
    }
    return headers
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.abortCleanup?.()
      entry.reject(error)
    }
    this.pending.clear()
  }

  private handleDisconnect(reason: string): void {
    if (this.closed || this.disconnectNotified) return
    this.disconnectNotified = true
    this.connected = false
    this.rejectAll(new Error(`Firefox BiDi disconnected: ${reason}`))
    for (const listener of this.disconnectListeners) {
      try { listener(reason) } catch {}
    }
  }
}
