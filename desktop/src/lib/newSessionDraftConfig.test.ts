import { beforeEach, describe, expect, it } from 'vitest'
import { startNewSessionDraftFromActiveSession } from './newSessionDraftConfig'
import {
  DRAFT_RUNTIME_SELECTION_KEY,
  useSessionRuntimeStore,
} from '../stores/sessionRuntimeStore'
import { useSessionStore } from '../stores/sessionStore'
import { useUIStore } from '../stores/uiStore'
import type { SessionListItem } from '../types/session'

function session(id: string, extra: Partial<SessionListItem> = {}): SessionListItem {
  return {
    id,
    title: id,
    createdAt: '2026-05-07T00:00:00.000Z',
    modifiedAt: '2026-05-07T00:00:00.000Z',
    messageCount: 1,
    projectPath: '/workspace/project',
    projectRoot: '/workspace/project',
    workDir: '/workspace/project',
    workDirExists: true,
    ...extra,
  }
}

describe('startNewSessionDraftFromActiveSession', () => {
  beforeEach(() => {
    localStorage.removeItem('cc-haha-session-runtime')
    useSessionStore.setState({ sessions: [], activeSessionId: null })
    useSessionRuntimeStore.setState({ selections: {} })
    useUIStore.setState({ newSessionDraft: null })
  })

  it('seeds a fresh draft with the active session mode and runtime', () => {
    useSessionStore.setState({
      sessions: [session('source', { permissionMode: 'bypassPermissions' })],
      activeSessionId: 'source',
    })
    useSessionRuntimeStore.getState().setSelection('source', {
      providerId: 'provider-kimi',
      modelId: 'Kimi-K3.1-Pro',
      effortLevel: 'max',
    })

    startNewSessionDraftFromActiveSession('/workspace/next')

    expect(useUIStore.getState().newSessionDraft).toMatchObject({
      workDir: '/workspace/next',
      hasContent: false,
      permissionMode: 'bypassPermissions',
    })
    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toMatchObject({
      providerId: 'provider-kimi',
      modelId: 'Kimi-K3.1-Pro',
      effortLevel: 'max',
    })
  })

  it('refreshes automatically inherited runtime and mode after switching sessions', () => {
    useSessionStore.setState({
      sessions: [
        session('source-a', { permissionMode: 'plan' }),
        session('source-b', { permissionMode: 'bypassPermissions' }),
      ],
      activeSessionId: 'source-a',
    })
    useSessionRuntimeStore.getState().setSelection('source-a', {
      providerId: 'provider-a',
      modelId: 'model-a',
      effortLevel: 'max',
    })
    useSessionRuntimeStore.getState().setSelection('source-b', {
      providerId: 'openai-official',
      modelId: 'model-b',
      effortLevel: 'high',
      openAIFastMode: true,
    })

    startNewSessionDraftFromActiveSession('/workspace/next')
    const revision = useUIStore.getState().newSessionDraft?.revision
    expect(useUIStore.getState().newSessionDraft?.permissionMode).toBe('plan')
    useSessionStore.setState({ activeSessionId: 'source-b' })
    startNewSessionDraftFromActiveSession('/workspace/next')

    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toMatchObject({
      providerId: 'openai-official',
      modelId: 'model-b',
      effortLevel: 'high',
      openAIFastMode: true,
    })
    expect(useUIStore.getState().newSessionDraft).toMatchObject({
      revision,
      hasContent: false,
      permissionMode: 'bypassPermissions',
    })
  })

  it('keeps a runtime explicitly picked after automatic inheritance', () => {
    useSessionStore.setState({
      sessions: [session('source-a'), session('source-b')],
      activeSessionId: 'source-a',
    })
    useSessionRuntimeStore.getState().setSelection('source-a', {
      providerId: 'provider-a',
      modelId: 'model-a',
    })
    useSessionRuntimeStore.getState().setSelection('source-b', {
      providerId: 'provider-b',
      modelId: 'model-b',
    })
    startNewSessionDraftFromActiveSession('/workspace/next')
    const revision = useUIStore.getState().newSessionDraft?.revision

    useSessionRuntimeStore.getState().setSelection(DRAFT_RUNTIME_SELECTION_KEY, {
      providerId: 'provider-draft',
      modelId: 'draft-model',
    })
    useSessionStore.setState({ activeSessionId: 'source-b' })
    startNewSessionDraftFromActiveSession('/workspace/next')

    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toMatchObject({
      providerId: 'provider-draft',
      modelId: 'draft-model',
    })
    expect(useUIStore.getState().newSessionDraft?.revision).toBe(revision)
  })

  it('refreshes a stale persisted runtime when no draft composer survives', () => {
    useSessionStore.setState({
      sessions: [session('source-b')],
      activeSessionId: 'source-b',
    })
    useSessionRuntimeStore.getState().setSelection('source-b', {
      providerId: 'provider-b',
      modelId: 'model-b',
      effortLevel: 'high',
    })
    // A page reload drops the memory-only composer but retains this old entry.
    // It must not be mistaken for a pick in a draft that no longer exists.
    useSessionRuntimeStore.getState().setSelection(DRAFT_RUNTIME_SELECTION_KEY, {
      providerId: 'provider-a',
      modelId: 'model-a',
      effortLevel: 'max',
    })

    startNewSessionDraftFromActiveSession('/workspace/next')

    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toMatchObject({
      providerId: 'provider-b',
      modelId: 'model-b',
      effortLevel: 'high',
    })
  })

  it('allows an automatically created initial draft to inherit the first session opened', () => {
    // ContentRouter creates the initial composer before restored sessions are
    // active. Its restored runtime is not a user pick in a live composer.
    useSessionRuntimeStore.getState().setSelection(DRAFT_RUNTIME_SELECTION_KEY, {
      providerId: 'provider-kimi',
      modelId: 'Kimi-K3.1-Pro',
      effortLevel: 'max',
    })
    startNewSessionDraftFromActiveSession()
    useSessionStore.setState({
      sessions: [session('source-gpt')],
      activeSessionId: 'source-gpt',
    })
    useSessionRuntimeStore.getState().setSelection('source-gpt', {
      providerId: 'provider-gpt',
      modelId: 'gpt-6.3-astra',
      effortLevel: 'xhigh',
    })

    startNewSessionDraftFromActiveSession('/workspace/next')

    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toMatchObject({
      providerId: 'provider-gpt',
      modelId: 'gpt-6.3-astra',
      effortLevel: 'xhigh',
    })
  })

  it('keeps a retained draft and its own picks when reopening for another project', () => {
    useUIStore.setState({
      newSessionDraft: { workDir: '/workspace/old', revision: 7, hasContent: false, permissionMode: 'plan' },
    })
    useSessionRuntimeStore.getState().setSelection(DRAFT_RUNTIME_SELECTION_KEY, {
      providerId: 'provider-draft',
      modelId: 'draft-model',
    })
    useSessionStore.setState({
      sessions: [session('source', { permissionMode: 'bypassPermissions' })],
      activeSessionId: 'source',
    })
    useSessionRuntimeStore.getState().setSelection('source', {
      providerId: 'provider-kimi',
      modelId: 'Kimi-K3.1-Pro',
      effortLevel: 'max',
    })

    startNewSessionDraftFromActiveSession('/workspace/next')

    // An empty retained draft moves projects and refreshes the inherited mode,
    // while a runtime explicitly picked in it remains untouched.
    expect(useUIStore.getState().newSessionDraft).toMatchObject({
      workDir: '/workspace/next',
      revision: 7,
      permissionMode: 'bypassPermissions',
    })
    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toMatchObject({
      providerId: 'provider-draft',
      modelId: 'draft-model',
    })
  })

  it('opens a Settings-default draft when there is no active session', () => {
    startNewSessionDraftFromActiveSession()

    expect(useUIStore.getState().newSessionDraft).toMatchObject({
      workDir: '',
      hasContent: false,
    })
    expect(useUIStore.getState().newSessionDraft?.permissionMode).toBeUndefined()
    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toBeUndefined()
  })

  it('falls back to list runtime metadata and ignores the default mode', () => {
    useSessionStore.setState({
      sessions: [session('source-meta', {
        permissionMode: 'default',
        runtimeProviderId: 'provider-kimi',
        runtimeModelId: 'Kimi-K3.1-Pro',
        effortLevel: 'high',
      })],
      activeSessionId: 'source-meta',
    })

    startNewSessionDraftFromActiveSession()

    expect(useUIStore.getState().newSessionDraft?.permissionMode).toBeUndefined()
    expect(useSessionRuntimeStore.getState().selections[DRAFT_RUNTIME_SELECTION_KEY]).toMatchObject({
      providerId: 'provider-kimi',
      modelId: 'Kimi-K3.1-Pro',
      effortLevel: 'high',
    })
  })
})
