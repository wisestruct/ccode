import { afterEach, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { sideChatsApi } from './sideChats'
vi.mock('@/api/client', () => ({ api: { post: vi.fn(), delete: vi.fn() } }))
afterEach(() => vi.unstubAllGlobals())
it('uses an independent idempotency id and encodes both parent and child path components', () => {
  sideChatsApi.create('parent/one')
  expect(api.post).toHaveBeenCalledWith('/api/sessions/parent%2Fone/side-chats', { sideChatId: expect.stringMatching(/^[a-f0-9-]{36}$/) })
  sideChatsApi.discard('parent/one', 'side-child/two')
  expect(api.delete).toHaveBeenCalledWith('/api/sessions/parent%2Fone/side-chats/side-child%2Ftwo')
})
it('creates a v4 id when randomUUID is unavailable on LAN HTTP', () => {
  vi.stubGlobal('crypto', {
    getRandomValues: (bytes: Uint8Array) => {
      bytes.fill(0)
      return bytes
    },
  })
  sideChatsApi.create('parent')
  expect(api.post).toHaveBeenLastCalledWith('/api/sessions/parent/side-chats', {
    sideChatId: '00000000-0000-4000-8000-000000000000',
  })
})
