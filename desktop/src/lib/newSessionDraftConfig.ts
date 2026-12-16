import {
  DRAFT_RUNTIME_SELECTION_KEY,
  useSessionRuntimeStore,
} from '../stores/sessionRuntimeStore'
import { useSessionStore } from '../stores/sessionStore'
import { useUIStore } from '../stores/uiStore'
import type { PermissionMode } from '../types/settings'
import { resolveInheritedRuntimeSelection } from './runtimeSelection'

/**
 * Opens the new-session composer with the configuration of the session the
 * user is looking at. Call before clearing the active session/tab.
 *
 * A retained draft keeps explicit picks held by the composer and runtime store.
 * Automatic values advance with the active session without remounting it.
 */
export function startNewSessionDraftFromActiveSession(workDir?: string): void {
  const { activeSessionId, sessions } = useSessionStore.getState()
  const activeSession = activeSessionId
    ? sessions.find((session) => session.id === activeSessionId)
    : undefined
  const runtimeSelection = resolveInheritedRuntimeSelection(
    activeSession,
    activeSessionId ? useSessionRuntimeStore.getState().selections[activeSessionId] : undefined,
  )
  const uiStore = useUIStore.getState()
  const runtimeStore = useSessionRuntimeStore.getState()
  // A newly created initial composer has no live user picks either. Re-seed its
  // persisted value only to mark it inherited, so the next active session can
  // replace it even when the router created the draft before sessions loaded.
  const selectionToInherit = runtimeSelection ?? (!uiStore.newSessionDraft
    ? runtimeStore.selections[DRAFT_RUNTIME_SELECTION_KEY]
    : undefined)
  // The draft composer is memory-only. Without it, a persisted draft runtime is
  // stale state from an earlier page, not a user pick that must be retained.
  if (selectionToInherit && (!uiStore.newSessionDraft || runtimeStore.canInheritDraftSelection())) {
    runtimeStore.inheritDraftSelection(selectionToInherit)
  }
  const permissionMode = activeSession?.permissionMode && activeSession.permissionMode !== 'default'
    ? activeSession.permissionMode as PermissionMode
    : undefined
  uiStore.startNewSessionDraft(workDir, activeSession ? { permissionMode } : undefined)
}
