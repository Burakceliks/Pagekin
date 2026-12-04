import { afterEach, expect, it, vi } from 'vitest'
import { toolRegistry } from '../../services/agent/tool-registry'
import { useMCPStore } from '../mcp-store'

afterEach(() => {
  vi.unstubAllGlobals()
  toolRegistry.unregister('mcp__library__lookup')
  useMCPStore.setState({ tools: [] })
})

it('工具调用只返回通用码时，说明 MCP 工具调用失败', async () => {
  vi.stubGlobal('window', { aiNovelAPI: { invoke: vi.fn().mockResolvedValue({
    success: false, failure: { code: 'IPC_HANDLER_FAILED' },
  }) } })
  useMCPStore.setState({ tools: [{ name: 'lookup', serverId: 'library', description: '查询', inputSchema: {} }] })
  useMCPStore.getState().registerMCPToolsToRegistry()

  const result = await toolRegistry.get('mcp__library__lookup')!.execute({})
  expect(result.error).toBe('MCP 工具调用失败')
})
