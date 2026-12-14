import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const hostState = vi.hoisted(() => ({ isDesktop: false }))
vi.mock('@/lib/desktopHost', () => ({ getDesktopHost: () => hostState }))
vi.mock('./settings/H5Settings', () => ({ H5Settings: () => <div>h5-settings-panel</div> }))
vi.mock('./settings/ProviderSettings', () => ({ ProviderSettings: () => <div>provider-panel</div> }))
vi.mock('./McpSettings', () => ({ McpSettings: () => <div>mcp-panel</div> }))
vi.mock('./AdapterSettings', () => ({ AdapterSettings: () => <div>adapter-panel</div> }))
vi.mock('./MemorySettings', () => ({ MemorySettings: () => <div>memory-panel</div> }))
vi.mock('./TerminalSettings', () => ({ TerminalSettings: () => <div>terminal-panel</div> }))
vi.mock('./BrowserUseSettings', () => ({ BrowserUseSettings: () => <div>browser-panel</div> }))
vi.mock('./ComputerUseSettings', () => ({ ComputerUseSettings: () => <div>computer-panel</div> }))
vi.mock('./DiagnosticsSettings', () => ({ DiagnosticsSettings: () => <div>diagnostics-panel</div> }))
vi.mock('./ActivitySettings', () => ({ ActivitySettings: () => <div>activity-panel</div> }))
vi.mock('./settings/H5AccessSettings', () => ({ H5AccessSettings: () => <div>h5-access-panel</div> }))
vi.mock('./settings/GeneralSettings', () => ({ GeneralSettings: () => <div>general-panel</div> }))
vi.mock('./settings/VoiceInputSettings', () => ({ VoiceInputSettings: () => <div>voice-panel</div> }))
vi.mock('./settings/AboutSettings', () => ({ AboutSettings: () => <div>about-panel</div> }))
vi.mock('./settings/ServerConnectionSettings', () => ({ ServerConnectionSettings: () => <div>server-connection-panel</div> }))
vi.mock('../features/pets/PetSettings', () => ({ PetSettings: () => <div>pets-panel</div> }))
vi.mock('../components/settings/AgentManager', () => ({ AgentManager: () => <div>agents-panel</div> }))
vi.mock('../components/skills/SkillList', () => ({ SkillList: () => <div>skills-panel</div> }))
vi.mock('../components/skills/SkillDetail', () => ({ SkillDetail: () => <div>skill-detail-panel</div> }))
vi.mock('../components/plugins/PluginList', () => ({ PluginList: () => <div>plugins-panel</div> }))
vi.mock('../components/plugins/PluginDetail', () => ({ PluginDetail: () => <div>plugin-detail-panel</div> }))
vi.mock('../stores/skillStore', () => ({ useSkillStore: () => null }))
vi.mock('../stores/pluginStore', () => ({ usePluginStore: () => null }))

import { setWebAdminSession } from '../lib/webAdminSessionState'
import { useSettingsStore } from '../stores/settingsStore'
import { useUIStore } from '../stores/uiStore'
import { Settings } from './Settings'

describe('native Web Server desktop settings', () => {
  beforeEach(() => {
    hostState.isDesktop = false
    setWebAdminSession(false)
    useSettingsStore.setState({ locale: 'en' })
    useUIStore.setState({ activeSettingsTab: 'providers', pendingSettingsTab: null })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  })

  afterEach(() => {
    cleanup()
    setWebAdminSession(false)
  })

  it('preserves the H5 settings list for ordinary browser and desktop Electron sessions', () => {
    const { rerender } = render(<Settings />)
    expect(screen.getByText('h5-settings-panel')).toBeInTheDocument()
    hostState.isDesktop = true
    rerender(<Settings />)
    expect(screen.getByTestId('desktop-settings-root')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Server & Cloud' })).toBeInTheDocument()
  })

  it('opens actual desktop MCP, skills, plugins, agents, memory and IM panes after server verification', () => {
    setWebAdminSession(true)
    render(<Settings />)
    for (const [tab, panel] of [
      ['MCP', 'mcp-panel'],
      ['Skills', 'skills-panel'],
      ['Plugins', 'plugins-panel'],
      ['Agents', 'agents-panel'],
      ['Memory', 'memory-panel'],
      ['IM Adapters', 'adapter-panel'],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: tab }))
      expect(screen.getByText(panel)).toBeInTheDocument()
    }
    expect(screen.queryByText('h5-settings-panel')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Server & Cloud' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pets' })).not.toBeInTheDocument()
  })

  it.each(['serverConnection', 'pets'] as const)('falls back to providers for a direct %s deep link', (activeSettingsTab) => {
    setWebAdminSession(true)
    useUIStore.setState({ activeSettingsTab })
    render(<Settings />)
    expect(screen.getByText('provider-panel')).toBeInTheDocument()
    expect(useUIStore.getState().activeSettingsTab).toBe('providers')
  })

  it.each(['serverConnection', 'pets'] as const)('falls back to providers for a pending %s request', async (pendingSettingsTab) => {
    setWebAdminSession(true)
    useUIStore.setState({ pendingSettingsTab })
    render(<Settings />)
    await waitFor(() => expect(useUIStore.getState().activeSettingsTab).toBe('providers'))
    expect(useUIStore.getState().pendingSettingsTab).toBeNull()
    expect(screen.getByText('provider-panel')).toBeInTheDocument()
  })
})
