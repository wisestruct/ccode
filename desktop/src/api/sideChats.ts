import { api } from '@/api/client'
import type { PermissionMode, ReasoningEffortLevel } from '@/types/settings'

export type SideChatSession = {
  sessionId: string
  parentSessionId: string
  workDir: string
  title: string
  ephemeral: true
  permissionMode?: PermissionMode
  runtimeProviderId?: string | null
  runtimeModelId?: string
  effortLevel?: ReasoningEffortLevel
}
function createSideChatId(): string {
  // randomUUID is unavailable when the desktop web UI is served over LAN HTTP.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const sideChatsApi = {
  create(parentSessionId: string) {
    return api.post<SideChatSession>(`/api/sessions/${encodeURIComponent(parentSessionId)}/side-chats`, { sideChatId: createSideChatId() })
  },
  discard(parentSessionId: string, sideChatId: string) {
    return api.delete(`/api/sessions/${encodeURIComponent(parentSessionId)}/side-chats/${encodeURIComponent(sideChatId)}`)
  },
}
