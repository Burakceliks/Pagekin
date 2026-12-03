import { useCallback, useState, useEffect, useEffectEvent, useId, useLayoutEffect, useRef } from 'react'
import { Save, Settings2, Zap, Eye, EyeOff, ChevronDown, RotateCcw } from 'lucide-react'
import { useLLMStore } from '../../stores/llm-store'
import type { DiscoveredModel, ModelDiscoveryErrorCode, ModelProfile } from '../../shared/ipc-channels'
import { LOW_VRAM_EMBEDDING_OPTIONS, normalizeEmbeddingOptions } from '../../shared/embedding-options'
import type { ModelCapabilities, ProviderPreset } from '../../shared/provider-presets'
import { hasRequiredApiKey, isLocalModelEndpoint, parseHttpEndpoint, resolveModelProfileBudgetCapabilities } from '../../shared/provider-presets'
import { applyModelProfileSelection, clearContextWindowOverride, DEFAULT_GENERATION_OUTPUT_TOKENS, MODEL_VALUE_SOURCE_LABELS, modelCapabilitySource, resolveContextWindow } from '../../shared/model-profile-draft'
import { Button } from '../ui/Button'
import { Input } from '../ui/Input'
import { Label } from '../ui/Label'
import { NativeSelect } from '../ui/NativeSelect'
import { cn } from '../../lib/utils'
import { currentInterfaceLocale, useLocaleStore } from '../../stores/locale-store'
import { failureText, resultFailure } from '../../i18n/app-errors'
import type { Failure } from '../../shared/failure'
import { ModelReasoningOverrideSettings, ModelCapabilitySources, ProjectCreativeStrategySettings } from './ReasoningPolicySettings'
import { openModelProviderResource } from './model-provider-resource'
import { ModelNameField } from './ModelNameField'
import { SETTINGS_FIELD } from './settings-field'

/** 停止输入 base_url 或 API Key 这么久之后自动获取模型列表。 */
const AUTO_DISCOVERY_DELAY_MS = 500

const DISCOVERY_NOTICES: Record<ModelDiscoveryErrorCode, readonly [string, string]> = {
  auth: ['鉴权失败：请检查 API Key。手工模型 ID 仍可使用。', 'Authentication failed. Check the API key. Manual model IDs remain available.'],
  unsupported: ['该端点不支持标准模型列表接口。请继续手工填写模型 ID。', 'This endpoint does not support the standard model-list API. Continue with a manual model ID.'],
  network: ['网络请求失败，请检查端点或网络后重试。手工模型 ID 仍可使用。', 'The network request failed. Check the endpoint or network and retry. Manual model IDs remain available.'],
  proxy: ['连不上「网络代理」里设置的代理。请检查「主机地址」和「端口」，打开代理软件，或关掉「启用代理」。手工模型 ID 仍可使用。', 'Could not reach the proxy set in Network proxy. Check the Host and Port, start your proxy app, or turn off Use a proxy. Manual model IDs remain available.'],
  invalid_response: ['端点返回了无法识别的模型列表。请继续手工填写模型 ID。', 'The endpoint returned an invalid model list. Continue with a manual model ID.'],
  no_models: ['端点没有返回任何模型。请继续手工填写模型 ID。', 'The endpoint returned no models. Continue with a manual model ID.'],
  no_suitable_models: ['端点返回的模型都不适合当前用途。请继续手工填写模型 ID。', 'None of the endpoint models fit this purpose. Continue with a manual model ID.'],
}

type ModelDiscoveryState =
  | { status: 'idle' }
  /** 手动刷新时旧列表留在原处（暂不可点），拿到结果再替换。 */
  | { status: 'loading', previous: DiscoveredModel[] }
  | { status: 'loaded', models: DiscoveredModel[] }
  | { status: 'failed', errorCode: ModelDiscoveryErrorCode }

const PROVIDER_OPTIONS: ReadonlyArray<{ provider: ModelProfile['provider'], label: readonly [string, string] }> = [
  { provider: 'openai', label: ['OpenAI', 'OpenAI'] },
  { provider: 'novelai', label: ['NovelAI', 'NovelAI'] },
  { provider: 'deepseek', label: ['DeepSeek', 'DeepSeek'] },
  { provider: 'gemini', label: ['Google Gemini', 'Google Gemini'] },
  { provider: 'xai', label: ['xAI(Grok)', 'xAI(Grok)'] },
  { provider: 'siliconflow', label: ['SiliconFlow', 'SiliconFlow'] },
  { provider: 'ollama', label: ['Ollama（本地）', 'Ollama (local)'] },
  { provider: 'bigmodel', label: ['BigModel（智谱）', 'BigModel (Zhipu)'] },
  { provider: 'bigmodel-anthropic', label: ['BigModel（智谱 Anthropic）', 'BigModel (Zhipu Anthropic)'] },
  { provider: 'custom', label: ['自定义', 'Custom'] },
]

type ModelUsage = 'generation' | 'embedding' | 'rerank'

const modelUsage = (model: ModelProfile): ModelUsage =>
  model.purposes.includes('rerank') ? 'rerank' : model.purposes.includes('embedding') ? 'embedding' : 'generation'

const readsLocalWindow = (model: ModelProfile) => model.protocol === 'openai' && isLocalModelEndpoint(model)

function windowLookupIdentity(model: ModelProfile): string | null {
  if (!model.modelName.trim() || modelUsage(model) !== 'generation') return null
  return JSON.stringify([model.id, model.provider, model.protocol, model.baseUrl, model.apiKey, model.modelName])
}

interface WindowLookup {
  identity: string | null
  modelName: string
  active: boolean
  fetchesList: boolean
  delayMs: number
}

type WindowRead = number | 'unavailable' | 'pending'

function windowLookupFor(model: ModelProfile, fetchesList: boolean, delayMs: number): WindowLookup {
  const identity = windowLookupIdentity(model)
  return { identity, modelName: model.modelName, active: identity !== null, fetchesList, delayMs }
}

function settleWindow(local: boolean, read: WindowRead, listed: number | null, listMissesModel: boolean): WindowRead {
  if (!local) return listed ?? (listMissesModel ? 'unavailable' : 'pending')
  return read === 'unavailable' ? listed ?? read : read
}

/** 候选列表里显示的模型：刷新期间沿用旧列表，还没拉到时为空。 */
function shownModels(state: ModelDiscoveryState): DiscoveredModel[] {
  if (state.status === 'loaded') return state.models
  if (state.status === 'loading') return state.previous
  return []
}

/** 模型编辑表单 */
export function ModelForm({
  model, onChange, onSave, onCancel, saving, presets,
}: {
  model: ModelProfile
  onChange: (m: ModelProfile) => void
  onSave: () => void
  onCancel: () => void
  saving: boolean
  purposeOptions: ModelProfile['purposes']
  /** 服务商预设（来自 BUILTIN_PRESETS 常量） */
  presets: ProviderPreset[]
}) {
  const text = useLocaleStore(s => s.text)
  const [showKey, setShowKey] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const saveHintId = useId()

  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ success: boolean, failure?: Failure } | null>(null)
  const testFailure = testResult && !testResult.success ? failureText(currentInterfaceLocale(), resultFailure(testResult)) : ''
  const testConnection = useLLMStore(s => s.testConnection)
  const discoverModels = useLLMStore(s => s.discoverModels)
  const discoverLocalContextWindow = useLLMStore(s => s.discoverLocalContextWindow)
  const [discovery, setDiscovery] = useState<ModelDiscoveryState>({ status: 'idle' })
  const [lastListedModels, setLastListedModels] = useState<DiscoveredModel[]>([])
  const discoveryRevision = useRef(0)
  const recordListedModels = useCallback((revision: number, models: DiscoveredModel[]) => {
    if (discoveryRevision.current === revision) setLastListedModels(models)
  }, [])
  const currentDiscoveryConfig = useRef({
    id: model.id,
    provider: model.provider,
    protocol: model.protocol,
    baseUrl: model.baseUrl,
    apiKey: model.apiKey,
  })

  useLayoutEffect(() => {
    currentDiscoveryConfig.current = {
      id: model.id,
      provider: model.provider,
      protocol: model.protocol,
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
    }
  }, [model.apiKey, model.baseUrl, model.id, model.protocol, model.provider])

  const latestModel = useRef<ModelProfile | null>(model)
  useLayoutEffect(() => {
    latestModel.current = model
    return () => { latestModel.current = null }
  })

  const autoDiscoveryTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    discoveryRevision.current += 1
    window.clearTimeout(autoDiscoveryTimer.current)
  }, [])

  const canDiscover = (config: Pick<ModelProfile, 'provider' | 'baseUrl' | 'apiKey'>) =>
    parseHttpEndpoint(config.baseUrl) !== null && hasRequiredApiKey(config)

  /** 端点配置一改，旧列表作废；停止输入后用新配置自动再取一次。 */
  const invalidateDiscovery = () => {
    discoveryRevision.current += 1
    setDiscovery({ status: 'idle' })
    setLastListedModels([])
    window.clearTimeout(autoDiscoveryTimer.current)
    autoDiscoveryTimer.current = window.setTimeout(() => {
      if (canDiscover(currentDiscoveryConfig.current)) void handleDiscoverModels()
    }, AUTO_DISCOVERY_DELAY_MS)
  }

  const usage = modelUsage(model)
  const isGeneration = usage === 'generation'
  const embeddingOptions = normalizeEmbeddingOptions(model.embeddingOptions)
  // 将预设数组转换为以 provider 为键的 Map 方便查找
  const presetMap = new Map(presets.map((p) => [p.provider, p]))
  const preset = presetMap.get(model.provider)
  const providerOptions = PROVIDER_OPTIONS.filter(({ provider }) => usage === 'rerank'
    ? provider === 'custom' || Boolean(presetMap.get(provider)?.rerankModels?.length)
    : usage === 'generation' || provider !== 'bigmodel-anthropic')

  const setRetrievalModelName = (modelName: string) => {
    if (modelName === model.modelName) return
    const capabilities = preset?.embeddingModelCapabilities?.[modelName]
    onChange(capabilities
      ? { ...model, modelName, maxTokens: capabilities.maxOutputTokens, capabilities: { ...capabilities }, capabilitySources: undefined }
      : { ...model, modelName, capabilities: undefined, capabilitySources: undefined })
  }

  /** 更新单个字段 */
  const up = <K extends keyof ModelProfile>(key: K, val: ModelProfile[K]) => {
    if (key === 'provider' || key === 'protocol' || key === 'baseUrl' || key === 'apiKey') {
      invalidateDiscovery()
    }
    if (!isGeneration && key === 'modelName') {
      setRetrievalModelName(val as string)
      return
    }
    onChange(isGeneration && ['modelName', 'baseUrl', 'protocol', 'provider'].includes(key)
      ? applyModelProfileSelection(model, { [key]: val }) : { ...model, [key]: val })
  }

  const currentCapabilities: ModelCapabilities = {
    contextWindowTokens: model.capabilities?.contextWindowTokens ?? null,
    maxOutputTokens: model.capabilities?.maxOutputTokens ?? model.maxTokens,
    reasoning: model.capabilities?.reasoning ?? false,
    structuredOutput: model.capabilities?.structuredOutput ?? false,
    usage: model.capabilities?.usage ?? false,
  }
  const providerOutputLimit = resolveModelProfileBudgetCapabilities(model)?.maxOutputTokens
  const outputLimits = [model.maxTokens, currentCapabilities.maxOutputTokens, providerOutputLimit]
    .filter((value): value is number => Number.isSafeInteger(value) && Number(value) > 0)
  const effectiveOutputLimit = outputLimits.length ? Math.min(...outputLimits) : null

  const updateCapabilities = (next: Partial<ModelCapabilities>) => {
    const capabilities = { ...currentCapabilities, ...next }
    const capabilitySources: NonNullable<ModelProfile['capabilitySources']> = {}
    for (const key of Object.keys(currentCapabilities) as Array<keyof ModelCapabilities>) {
      capabilitySources[key] = key in next ? 'manual' : modelCapabilitySource(model, key)
    }
    onChange({ ...model, capabilities, capabilitySources })
  }

  const resetAdvancedSettings = () => {
    const defaultMaxOutputTokens = Math.min(providerOutputLimit ?? DEFAULT_GENERATION_OUTPUT_TOKENS, DEFAULT_GENERATION_OUTPUT_TOKENS)
    const capabilitySources: NonNullable<ModelProfile['capabilitySources']> = {}
    for (const key of Object.keys(currentCapabilities) as Array<keyof ModelCapabilities>) {
      capabilitySources[key] = modelCapabilitySource(model, key)
    }
    onChange({
      ...model,
      temperature: 0.7,
      maxTokens: defaultMaxOutputTokens,
      capabilities: { ...currentCapabilities, maxOutputTokens: providerOutputLimit ?? DEFAULT_GENERATION_OUTPUT_TOKENS },
      capabilitySources: { ...capabilitySources, maxOutputTokens: providerOutputLimit === undefined ? 'unknown' : 'preset' },
      reasoningOverride: 'auto',
      reasoningMapping: undefined,
    })
  }

  /** 切换服务商：从预设填 baseUrl 与协议；模型名与 Key 清空，旧服务商的 Key 不会被自动拉取发给新端点。 */
  const handleProviderChange = (provider: ModelProfile['provider']) => {
    const p = presetMap.get(provider)
    invalidateDiscovery()
    const selection = {
      provider,
      protocol: (p?.protocol ?? 'openai') as ModelProfile['protocol'],
      baseUrl: p?.baseUrl ?? '',
      apiKey: '',
      modelName: usage === 'rerank' ? p?.rerankModels?.[0] ?? '' : '',
    }
    onChange(isGeneration ? applyModelProfileSelection(model, selection) : { ...model, ...selection, capabilities: undefined, capabilitySources: undefined })
  }

  const readContextWindow = useEffectEvent(async (target: ModelProfile, fetchesList: boolean): Promise<WindowRead | DiscoveredModel[]> => {
    if (readsLocalWindow(target)) return await discoverLocalContextWindow(target).catch(() => null) ?? 'unavailable'
    if (!fetchesList || discovery.status === 'loading' || discovery.status === 'loaded' || !canDiscover(target)) return 'pending'
    const { provider, protocol, baseUrl, apiKey, purposes } = target
    const result = await discoverModels({ provider, protocol, baseUrl, apiKey, purposes })
    return result.success ? result.models : 'pending'
  })

  const applySettledWindow = useEffectEvent((tokens: WindowRead) => {
    const current = latestModel.current
    if (!current || tokens === 'pending') return
    const next = tokens !== 'unavailable'
      ? { ...applyModelProfileSelection(current, {}, { contextWindowTokens: tokens }), maxTokens: current.maxTokens }
      : modelCapabilitySource(current, 'contextWindowTokens') === 'endpoint' ? clearContextWindowOverride(current) : current
    if (next.capabilities?.contextWindowTokens === current.capabilities?.contextWindowTokens
      && modelCapabilitySource(next, 'contextWindowTokens') === modelCapabilitySource(current, 'contextWindowTokens')) return
    onChange(next)
  })

  const windowIdentity = windowLookupIdentity(model)
  const [windowLookup, setWindowLookup] = useState<WindowLookup>({ ...windowLookupFor(model, false, AUTO_DISCOVERY_DELAY_MS), active: false })
  const [windowRead, setWindowRead] = useState<{ lookup: WindowLookup, tokens: WindowRead } | null>(null)
  if (windowLookup.identity !== windowIdentity) setWindowLookup(windowLookupFor(model, windowLookup.modelName !== model.modelName, AUTO_DISCOVERY_DELAY_MS))
  const requestWindowLookup = (target: ModelProfile) => setWindowLookup(windowLookupFor(target, true, 0))

  useEffect(() => {
    const target = latestModel.current
    if (!windowLookup.active || !target) return
    let superseded = false
    const timer = window.setTimeout(() => {
      const revision = discoveryRevision.current
      void readContextWindow(target, windowLookup.fetchesList).catch((): WindowRead => 'pending').then(read => {
        if (superseded) return
        if (Array.isArray(read)) recordListedModels(revision, read)
        else setWindowRead({ lookup: windowLookup, tokens: read })
      })
    }, windowLookup.delayMs)
    return () => {
      superseded = true
      window.clearTimeout(timer)
    }
  }, [windowLookup, recordListedModels])

  const listedModel = lastListedModels.find(candidate => candidate.value === model.modelName)
  const listedWindow = listedModel?.capabilities?.contextWindowTokens ?? null
  const settledWindow = windowLookup.active
    ? settleWindow(readsLocalWindow(model), windowRead?.lookup === windowLookup ? windowRead.tokens : 'pending', listedWindow, lastListedModels.length > 0 && !listedModel)
    : 'pending'
  useEffect(() => { applySettledWindow(settledWindow) }, [windowLookup, settledWindow])

  const handleModelSelect = ({ value, capabilities }: DiscoveredModel) => {
    if (!isGeneration) {
      setRetrievalModelName(value)
      return
    }
    const selected = applyModelProfileSelection(model, { modelName: value }, capabilities)
    onChange(selected)
    if (readsLocalWindow(selected)) requestWindowLookup(selected)
  }

  const handleContextWindowInput = (raw: string) => {
    const parsed = Number(raw)
    const tokens = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
    if (tokens !== null || !isGeneration) {
      updateCapabilities({ contextWindowTokens: tokens })
      return
    }
    const declared = readsLocalWindow(model) ? undefined : listedWindow ?? undefined
    onChange(clearContextWindowOverride(model, declared))
    if (declared === undefined) requestWindowLookup(model)
  }

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    const result = await testConnection(model)
    setTestResult(result)
    setTesting(false)
    setTimeout(() => setTestResult(null), 3000)
  }

  const handleDiscoverModels = async () => {
    window.clearTimeout(autoDiscoveryTimer.current)
    const requestRevision = discoveryRevision.current + 1
    discoveryRevision.current = requestRevision
    // 自动获取从定时器里调用，这次渲染的 model 可能已经落后于表单，请求参数只读 ref。
    const requestConfig = { ...currentDiscoveryConfig.current }
    const isCurrentRequest = () => {
      const current = currentDiscoveryConfig.current
      return discoveryRevision.current === requestRevision
        && current.id === requestConfig.id
        && current.provider === requestConfig.provider
        && current.protocol === requestConfig.protocol
        && current.baseUrl === requestConfig.baseUrl
        && current.apiKey === requestConfig.apiKey
    }
    setDiscovery(current => ({ status: 'loading', previous: shownModels(current) }))
    try {
      const result = await discoverModels({
        provider: requestConfig.provider,
        protocol: requestConfig.protocol,
        baseUrl: requestConfig.baseUrl,
        apiKey: requestConfig.apiKey,
        purposes: model.purposes,
      })
      if (!isCurrentRequest()) return
      if (result.success) recordListedModels(requestRevision, result.models)
      setDiscovery(result.success
        ? { status: 'loaded', models: result.models }
        : { status: 'failed', errorCode: result.reason })
    } catch {
      if (isCurrentRequest()) setDiscovery({ status: 'failed', errorCode: 'network' })
    }
  }

  const handleModelListOpen = () => {
    if (discovery.status === 'idle' && canDiscover(model)) void handleDiscoverModels()
  }

  const modelNameStatus = (): { tone: 'muted' | 'error', text: string } | null => {
    if (discovery.status === 'loading') return { tone: 'muted', text: text('正在获取端点模型列表…', 'Fetching the endpoint model list…') }
    if (discovery.status === 'failed') return { tone: 'error', text: text(...DISCOVERY_NOTICES[discovery.errorCode]) }
    if (discovery.status === 'loaded') {
      return { tone: 'muted', text: text(`已从端点获取 ${discovery.models.length} 个模型。`, `Fetched ${discovery.models.length} models from the endpoint.`) }
    }
    if (canDiscover(model)) return null
    return isLocalModelEndpoint(model)
      ? { tone: 'muted', text: text('填写 base_url 后获取模型列表。', 'Enter the base_url to fetch the model list.') }
      : { tone: 'muted', text: text('填写 base_url 和 API Key 后获取模型列表。', 'Enter the base_url and API key to fetch the model list.') }
  }

  const contextWindow = isGeneration ? resolveContextWindow(model) : null
  const keyMissing = !hasRequiredApiKey(model)
  const missingForSave = [
    !model.baseUrl.trim() && 'base_url',
    keyMissing && 'API Key',
    !model.modelName.trim() && text('模型名称', 'model name'),
  ].filter((field): field is string => Boolean(field))

  return (
    <div
      className="rounded-[var(--radius-panel)] p-5 space-y-4"
      style={{ border: '1.5px solid var(--accent)', backgroundColor: 'var(--paper)' }}
    >
      <h3 className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>
        {model.name ? text(`编辑：${model.name}`, `Edit: ${model.name}`) : text('新建模型配置', 'New model configuration')}
      </h3>

      {/* 显示名称 */}
      <div>
        <Label>{text('显示名称', 'Display name')}</Label>
        <Input className={SETTINGS_FIELD}
          value={model.name}
          onChange={(e) => up('name', e.target.value)}
          placeholder={text('如：DeepSeek 主力 / GPT-4o 备用', 'e.g. DeepSeek primary / GPT-4o backup')}
        />
      </div>

      {/* 服务商 + 协议 */}
      <div className={usage === 'rerank' ? undefined : 'grid grid-cols-2 gap-3'}>
        <div>
          <Label>{text('服务商', 'Provider')}</Label>
          <NativeSelect className={SETTINGS_FIELD}
            value={model.provider}
            onChange={(e) => handleProviderChange(e.target.value as ModelProfile['provider'])}
          >
            {providerOptions.map(({ provider, label }) => <option key={provider} value={provider}>{text(...label)}</option>)}
          </NativeSelect>
        </div>
        {usage !== 'rerank' && (
          <div>
            <Label>{text('调用协议', 'Protocol')}</Label>
            <NativeSelect className={SETTINGS_FIELD}
              value={model.protocol}
              onChange={(e) => up('protocol', e.target.value as ModelProfile['protocol'])}
            >
              <option value="openai">OpenAI</option>
              <option value="gemini">Gemini</option>
              {isGeneration && <option value="anthropic">Anthropic</option>}
            </NativeSelect>
          </div>
        )}
      </div>

      {/* Base URL */}
      <div>
        <Label>{text('base_url', 'base_url')}</Label>
        <Input className={SETTINGS_FIELD}
          value={model.baseUrl}
          onChange={(e) => up('baseUrl', e.target.value)}
          placeholder="https://api.openai.com"
        />
        {model.provider !== 'custom' && (
          <p className="text-xs mt-1" style={{ color: 'var(--ink-3)' }}>
            {text(`已自动填入 ${model.provider} 官方地址，如使用中转地址可手动修改`, `The official ${model.provider} URL was filled automatically. Edit it when using a gateway.`)}
          </p>
        )}
      </div>

      {/* API Key */}
      <div>
        <Label>{text('API Key', 'API Key')}</Label>
        <div className="relative">
          <Input
            type={showKey ? 'text' : 'password'}
            value={model.apiKey}
            onChange={(e) => up('apiKey', e.target.value)}
            placeholder={isLocalModelEndpoint(model) ? text('本地部署可留空', 'Optional for local deployment') : 'sk-...'}
            className={cn("pr-9", SETTINGS_FIELD)}
          />
          <button
            type="button"
            onClick={() => setShowKey(!showKey)}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--ink-3)] hover:text-[var(--ink)] transition-colors"
          >
            {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>
      </div>

      <ModelNameField
        value={model.modelName}
        placeholder={text('从列表选择，或直接输入模型名称', 'Pick from the list or type a model name')}
        candidates={shownModels(discovery)}
        refreshing={discovery.status === 'loading'}
        status={modelNameStatus()}
        onInput={(value) => up('modelName', value)}
        onSelect={handleModelSelect}
        onOpen={handleModelListOpen}
        onRefresh={() => { if (canDiscover(model)) void handleDiscoverModels() }}
      />

      {usage === 'embedding' && model.provider === 'siliconflow' && model.modelName === 'BAAI/bge-m3' && (
        <div className="rounded-lg p-3 space-y-2" style={{ border: '1px solid var(--rule)', backgroundColor: 'var(--sunken)' }}>
          <p className="text-xs" style={{ color: 'var(--ink-2)' }}>
            {text('BAAI/bge-m3 目前在 SiliconFlow 免费，实名认证后可用，有固定速率限制。', 'BAAI/bge-m3 is currently free on SiliconFlow. Verification is required; fixed rate limits still apply.')}
          </p>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            <button type="button" onClick={() => void openModelProviderResource('siliconflow-invite', text)} className="text-[var(--accent)] hover:underline">
              {text('邀请注册链接', 'Invitation registration link')}
            </button>
            <button type="button" onClick={() => void openModelProviderResource('siliconflow-console', text)} className="text-[var(--accent)] hover:underline">
              {text('官方控制台', 'Official console')}
            </button>
            <button type="button" onClick={() => void openModelProviderResource('siliconflow-docs', text)} className="text-[var(--accent)] hover:underline">
              {text('官方文档', 'Official documentation')}
            </button>
          </div>
        </div>
      )}

      {usage !== 'rerank' && (
        <div>
          <div className="flex items-baseline justify-between gap-3">
            <Label>{text('上下文窗口', 'Context Window')}</Label>
            {contextWindow && (
              <span className="text-xs text-[var(--ink-3)]" data-context-window-source={contextWindow.source}>
                {text(...MODEL_VALUE_SOURCE_LABELS[contextWindow.source])}
              </span>
            )}
          </div>
          <Input className={SETTINGS_FIELD}
            aria-label={text('上下文窗口', 'Context Window')}
            type="number"
            min={0}
            value={contextWindow?.source === 'learned' ? contextWindow.tokens : model.capabilities?.contextWindowTokens ?? ''}
            placeholder={contextWindow ? String(contextWindow.tokens) : text('可选', 'Optional')}
            onChange={(e) => handleContextWindowInput(e.target.value)}
          />
        </div>
      )}

      {isGeneration && (
        <ProjectCreativeStrategySettings />
      )}
      {isGeneration && <ModelCapabilitySources model={model} />}

      {isGeneration && (
        <div className="rounded-lg border border-[var(--rule)]" data-model-advanced-settings>
          <button
            type="button"
            aria-label={text('高级设置', 'Advanced settings')}
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen(open => !open)}
            className="flex w-full items-center gap-2 p-3 text-left"
          >
            <Settings2 size={14} style={{ color: 'var(--accent)' }} />
            <span className="flex-1">
              <span className="block text-xs font-medium text-[var(--ink)]">
                {text('高级设置', 'Advanced settings')}
              </span>
              <span className="mt-0.5 block text-[0.7rem] text-[var(--ink-3)]">
                {text('仅作用于当前模型；未调整时使用产品与服务商默认行为。', 'Applies only to this model. Unchanged values use product and provider defaults.')}
              </span>
            </span>
            <ChevronDown size={14} className={cn(advancedOpen && 'rotate-180')} />
          </button>

          {advancedOpen && (
            <div className="space-y-4 border-t border-[var(--rule)] p-3">
              <div className="flex items-center justify-between gap-3">
                <p className="text-[0.7rem] text-[var(--ink-3)]">
                  {text('这些值随当前模型保存，连接测试和生成会读取已保存配置。', 'These values are saved with this model and used by connection tests and generation.')}
                </p>
                <Button type="button" size="sm" variant="secondary" onClick={resetAdvancedSettings}>
                  <RotateCcw size={12} />
                  {text('恢复默认值', 'Restore defaults')}
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>{text('温度', 'Temperature')}</Label>
                  <Input className={SETTINGS_FIELD}
                    aria-label={text('温度', 'Temperature')}
                    type="number" min={0} max={2} step={0.1}
                    value={model.temperature}
                    onChange={(e) => up('temperature', (e.target.value === '' ? '' : parseFloat(e.target.value)) as number)}
                    onBlur={() => {
                      const value = Number(model.temperature)
                      if (Number.isNaN(value)) up('temperature', 0.7)
                    }}
                  />
                  <p className="mt-1 text-[0.7rem] text-[var(--ink-3)]">
                    {text('模型级采样偏好；固定温度模型不会收到此参数。', 'Model-level sampling preference. Fixed-temperature models do not receive this parameter.')}
                  </p>
                </div>
                <div>
                  <Label>{text('最大输出 Tokens', 'Max output tokens')}</Label>
                  <Input className={SETTINGS_FIELD}
                    aria-label={text('最大输出 Tokens', 'Max output tokens')}
                    type="number"
                    min={0}
                    value={model.maxTokens}
                    onChange={(e) => up('maxTokens', e.target.value === '' ? 0 : parseInt(e.target.value) || 0)}
                  />
                  <p className="mt-1 text-[0.7rem] text-[var(--ink-3)]">
                    {text('作者设置的单次输出限制；实际请求仍受模型容量与任务预算约束。', 'Your per-response limit; model capacity and task budgets still apply.')}
                  </p>
                </div>
                <div>
                  <Label>{text('模型输出容量', 'Model output capacity')}</Label>
                  <Input className={SETTINGS_FIELD} aria-label={text('模型输出容量', 'Model output capacity')} type="number" min={1}
                    value={currentCapabilities.maxOutputTokens}
                    onChange={event => updateCapabilities({ maxOutputTokens: Number(event.target.value) })} />
                </div>
              </div>
              <p className="text-xs text-[var(--ink-2)]" data-effective-output-limit={effectiveOutputLimit}>
                {effectiveOutputLimit === null
                  ? text('还没有有效输出额度。请填写最大输出 Tokens 后再生成。',
                    'No effective output allowance yet. Fill in Max output tokens before generating.')
                  : text(`当前有效输出额度为 ${effectiveOutputLimit.toLocaleString()}，取你的设置、模型输出容量和已知服务商上限中最小的。新开始的生成每次请求最多发这么多；旧版本开始的运行可能按 32,768 封顶。`,
                    `Effective output allowance: ${effectiveOutputLimit.toLocaleString()}. It is the lowest of your setting, the model output capacity, and a known provider limit. New generations send at most this much per request; runs started by an older version may be capped at 32,768.`)}
              </p>
              <ModelReasoningOverrideSettings model={model} onModelChange={onChange} />
            </div>
          )}
        </div>
      )}

      {usage === 'embedding' && (
        <div className="space-y-3 rounded-lg p-3" style={{ border: '1px solid var(--rule)', backgroundColor: 'var(--sunken)' }}>
          <div className="flex items-start justify-between gap-3">
            <div>
              <Label className="mb-0">{text('向量化高级参数', 'Embedding advanced settings')}</Label>
              <p className="text-xs mt-1" style={{ color: 'var(--ink-3)' }}>
                {text('按当前向量模型保存。降低批量数可减少本地显存占用；不会影响生成模型。', 'Saved with this embedding model. Lower batches reduce local VRAM use and do not affect generation models.')}
              </p>
            </div>
            <Button type="button" size="sm" variant="secondary" onClick={() => up('embeddingOptions', LOW_VRAM_EMBEDDING_OPTIONS)}>
              {text('应用低显存推荐', 'Use low-VRAM preset')}
            </Button>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <Label>{text('分块字符数', 'Chunk characters')}</Label>
              <Input className={SETTINGS_FIELD} type="number" min={100} max={4000} value={embeddingOptions.chunkSize}
                onChange={(e) => up('embeddingOptions', normalizeEmbeddingOptions({ ...embeddingOptions, chunkSize: Number(e.target.value) }))} />
            </div>
            <div>
              <Label>{text('重叠字符数', 'Overlap characters')}</Label>
              <Input className={SETTINGS_FIELD} type="number" min={0} max={embeddingOptions.chunkSize - 1} value={embeddingOptions.chunkOverlap}
                onChange={(e) => up('embeddingOptions', normalizeEmbeddingOptions({ ...embeddingOptions, chunkOverlap: Number(e.target.value) }))} />
            </div>
            <div>
              <Label>{text('请求批量', 'Request batch')}</Label>
              <Input className={SETTINGS_FIELD} type="number" min={1} max={50} value={embeddingOptions.batchSize}
                onChange={(e) => up('embeddingOptions', normalizeEmbeddingOptions({ ...embeddingOptions, batchSize: Number(e.target.value) }))} />
            </div>
          </div>
        </div>
      )}

      {missingForSave.length > 0 && (
        <p id={saveHintId} className="text-xs" style={{ color: 'var(--ink-3)' }}>
          {text(`保存前还需填写：${missingForSave.join('、')}。`, `Fill in before saving: ${missingForSave.join(', ')}.`)}
        </p>
      )}
      <div className="flex items-center gap-2 pt-1">
        <Button
          variant="secondary"
          size="sm"
          onClick={handleTest}
          disabled={testing || missingForSave.length > 0}
        >
          <Zap size={13} />
          {testing ? text('测试中...', 'Testing...') : text('测试连接', 'Test connection')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          className="flex-1"
          onClick={onSave}
          disabled={saving || missingForSave.length > 0}
          aria-describedby={missingForSave.length > 0 ? saveHintId : undefined}
        >
          <Save size={13} />
          {saving ? text('保存中...', 'Saving...') : text('保存配置', 'Save configuration')}
        </Button>
        <Button variant="text" size="sm" onClick={onCancel}>{text('取消', 'Cancel')}</Button>
      </div>
      {testResult && (
        <div className={`text-xs p-2 rounded ${testResult.success ? 'bg-green-500/10 text-[var(--ok)] border border-green-500/20' : 'bg-red-500/10 text-[var(--danger)] border border-red-500/20'} break-all`}>
          {testResult.success
            ? text('连接成功', 'Connection succeeded')
            : text(`连接失败：${testFailure}`, `Connection failed: ${testFailure}`)}
        </div>
      )}
    </div>
  )
}
