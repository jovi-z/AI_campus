import type { PublicLlmConfig } from '../../server/llm/config'
import type { OpenAiCompatibleClient } from '../../server/llm/client'
import type { StudentFrame } from '../shared/protocol'
import type { WebSocketCampusBridge } from '../wsCampusBridge'
import { element, errorText, labelled, providerOptions } from './controls'

type Provider = PublicLlmConfig['providers'][number]

export function modelSettings(signal: AbortSignal, saved: (config: PublicLlmConfig) => void) {
  const dialog = element<HTMLDialogElement>('model-dialog')
  const form = element<HTMLFormElement>('model-form')
  const list = element('provider-list')
  const bindings = element('model-bindings')
  const controls = element<HTMLFieldSetElement>('model-controls')
  const concurrency = element<HTMLInputElement>('model-concurrency')
  const save = element<HTMLButtonElement>('save-models')
  const status = element('model-feedback')
  const options = { signal }
  let remote: WebSocketCampusBridge | undefined
  let students: readonly StudentFrame[] = []
  let config: PublicLlmConfig | undefined
  let providers: Provider[] = []
  // Only read the password fields when sending the update. Drafts never hold credentials.
  const keyFields = new Map<Provider, HTMLInputElement>()
  function forgetKey(provider: Provider) {
    const field = keyFields.get(provider)
    if (field) field.value = ''
    keyFields.delete(provider)
  }
  let persistedIds = new Set<string>()
  let session = 0
  const stats = element<HTMLDetailsElement>('model-stats')
  const rows = element('model-stats-rows')
  const refresh = element<HTMLButtonElement>('refresh-model-stats')
  const purpose = { plan: '日程', social: '社交', dream: '梦境', other: '其他' }
  async function loadStats() {
    if (!remote?.connected || !dialog.open || !stats.open) return
    const current = session
    refresh.disabled = true
    rows.textContent = '正在读取统计…'
    try {
      const data = await remote.request<ReturnType<OpenAiCompatibleClient['getStats']>>('/api/llm/stats')
      if (current !== session) return
      rows.replaceChildren(...data.map(row => {
        const item = document.createElement('p')
        const heading = document.createElement('strong')
        const name = students.find(s => s.id === row.studentId)?.name ?? row.studentId
        heading.textContent = `${name} · ${purpose[row.purpose]}　成功 ${row.succeeded} / ${row.calls} 次`
        const seconds = (ms: number) => (ms / 1000).toFixed(1) + ' 秒'
        item.append(heading, `平均 ${seconds(row.avgMs)} · 最长 ${seconds(row.maxMs)} · 请求 ${row.httpRequests} 次`,
          document.createElement('br'), `超时 ${row.timeouts} · 失败 ${row.failed} · 取消 ${row.cancelled} · 重试 ${row.retries}`)
        if (row.spokenReplies) item.append(document.createElement('br'), '收到普通口语 ' + row.spokenReplies + ' 次')
        if (row.issues) item.append(document.createElement('br'),
          Object.entries(row.issues).map(([reason, n]) => reason + ' ' + n + ' 次').join(' · '))
        return item
      }))
      if (!data.length) rows.textContent = '本次启动后还没有已结束的模型调用。'
    } catch (error) {
      if (current === session) rows.textContent = errorText(error)
    } finally {
      if (current === session) refresh.disabled = false
    }
  }
  stats.addEventListener('toggle', loadStats, options)
  refresh.addEventListener('click', loadStats, options)

  function unbindProvider(id: string) {
    if (!config) return
    if (config.defaultProviderId === id) config.defaultProviderId = undefined
    for (const [studentId, boundId] of Object.entries(config.studentProviders)) {
      if (boundId === id) delete config.studentProviders[studentId]
    }
  }

  function renderBindings() {
    if (!config) return
    const select = (name: string, id: string, value: string, fallback: string) => {
      const field = document.createElement('select')
      field.name = id
      providerOptions(field, providers, value, fallback)
      field.addEventListener('change', () => {
        if (!config) return
        if (!id) config.defaultProviderId = field.value || undefined
        else if (field.value) config.studentProviders[id] = field.value
        else delete config.studentProviders[id]
      })
      return labelled(name, field)
    }
    bindings.replaceChildren(select('默认服务', '', config.defaultProviderId ?? '', '本地确定性规划'),
      ...students.map(s => select(s.name, s.id, config!.studentProviders[s.id] ?? '', '跟随默认服务')))
  }

  function providerEditor(provider: Provider, expanded = false) {
    const shared = !!remote?.team
    const original = provider.baseUrl
    const details = document.createElement('details')
    details.open = expanded
    const summary = document.createElement('summary')
    summary.textContent = provider.name || '新服务'
    const fields = document.createElement('div')
    fields.className = 'provider-fields'
    function validateAddress(address: HTMLInputElement) {
      if (!shared) return
      let url: URL | undefined
      try { url = new URL(address.value) } catch { /* Native URL validation handles incomplete input. */ }
      const ok = url?.protocol === 'https:' && !url.port && !url.username && !url.password && !url.search && !url.hash
      address.setCustomValidity(url && !ok ? '请输入 HTTPS 地址，使用 443 端口，不含登录信息、参数或片段。' : '')
      const field = keyFields.get(provider)
      if (!field) return
      // A draft typed for the previous endpoint must not be sent to a different service.
      if (field.value) {
        field.value = ''
        field.setCustomValidity('')
      }
      field.required = !provider.hasApiKey || original !== url?.href.replace(/\/+$/, '')
      field.placeholder = field.required ? '请输入此地址对应的密钥（至少 8 位）' : '已配置（留空沿用）'
    }
    for (const [key, title] of [
      ['name', '服务名称'], ['model', '模型名称'], ['baseUrl', '接口地址'], ['apiKey', 'API 密钥'],
    ] as const) {
      const input = document.createElement('input')
      input.type = key === 'apiKey' ? 'password' : key === 'baseUrl' ? 'url' : 'text'
      input.autocomplete = 'off'
      input.required = key !== 'apiKey'
      if (key === 'apiKey') {
        input.spellcheck = false
        input.autocapitalize = 'none'
        input.setAttribute('autocorrect', 'off')
        input.placeholder = provider.hasApiKey ? provider.apiKeyPreview + '（留空保留）' : '本地无密钥服务可留空'
        if (shared) {
          input.minLength = 8
          input.maxLength = 2048
        }
        keyFields.set(provider, input)
      } else {
        input.value = provider[key]
      }
      if (key === 'baseUrl') input.placeholder = shared ? 'https://api.example.com/v1' : 'http://127.0.0.1:11434/v1'
      input.addEventListener('input', () => {
        if (key === 'apiKey') {
          input.setCustomValidity(shared && input.value && input.value.trim().length < 8 ? '密钥至少 8 位。' : '')
          return
        }
        provider[key] = input.value
        if (key === 'baseUrl') validateAddress(input)
        if (key === 'name') {
          summary.textContent = provider.name || '新服务'
          renderBindings()
        }
      })
      input.addEventListener('invalid', () => { details.open = true })
      const label = labelled(title, input)
      if (key === 'baseUrl' || key === 'apiKey') label.className = 'wide'
      fields.append(label)
    }
    validateAddress(fields.querySelector<HTMLInputElement>('input[type=url]')!)
    const actions = document.createElement('div')
    actions.className = 'provider-actions wide'
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'provider-delete'
    remove.textContent = '删除服务'
    remove.addEventListener('click', async () => {
      if (!config) return
      if (!persistedIds.has(provider.id)) {
        forgetKey(provider)
        providers = providers.filter(item => item.id !== provider.id)
        unbindProvider(provider.id)
        details.remove()
        renderBindings()
        status.textContent = '已移除未保存的服务草稿。'
        return
      }
      if (!remote?.connected) return
      const current = session
      controls.disabled = save.disabled = true
      status.textContent = '正在删除服务…'
      try {
        const result = await remote.request<PublicLlmConfig>('/api/llm/providers/' + encodeURIComponent(provider.id), 'DELETE',
          shared ? { revision: config.revision } : undefined)
        if (current !== session) return
        if (shared) config.revision = result.revision
        forgetKey(provider)
        persistedIds = new Set(result.providers.map(item => item.id))
        providers = providers.filter(item => item.id !== provider.id)
        unbindProvider(provider.id)
        details.remove()
        renderBindings()
        saved(result)
        status.textContent = `已删除服务「${provider.name || provider.id}」。`
      } catch (error) {
        if (current === session) status.textContent = errorText(error)
      } finally {
        if (current === session) controls.disabled = save.disabled = false
      }
    })
    actions.append(remove)
    fields.append(actions)
    details.append(summary, fields)
    return details
  }

  async function open() {
    if (!remote?.connected) return
    const current = ++session
    element('model-team-hint').hidden = element('model-limit').hidden = concurrency.disabled = !remote.team
    concurrency.required = !!remote.team
    controls.disabled = save.disabled = true
    status.textContent = '读取配置中…'
    dialog.showModal()
    try {
      const next = await remote.request<PublicLlmConfig>('/api/llm/config')
      if (current !== session) return
      config = next
      concurrency.value = String(next.maxConcurrency)
      providers = next.providers.map(item => ({ ...item }))
      persistedIds = new Set(next.providers.map(item => item.id))
      list.replaceChildren(...providers.map(p => providerEditor(p)))
      renderBindings()
      controls.disabled = save.disabled = false
      status.textContent = ''
    } catch (error) {
      if (current === session) status.textContent = errorText(error)
    }
  }

  element('open-model-settings').addEventListener('click', open, options)
  element('close-model-dialog').addEventListener('click', () => dialog.close(), options)
  function clearDrafts() {
    session++
    for (const provider of keyFields.keys()) forgetKey(provider)
    stats.open = false
    rows.replaceChildren()
    concurrency.value = ''
    status.textContent = ''
    providers = []
    persistedIds = new Set()
    config = undefined
    list.replaceChildren()
    bindings.replaceChildren()
  }
  dialog.addEventListener('close', clearDrafts, options)
  signal.addEventListener('abort', clearDrafts, { once: true })
  window.addEventListener('pagehide', () => { if (dialog.open) dialog.close() }, options)
  element('add-provider').addEventListener('click', () => {
    const provider = { id: crypto.randomUUID(), name: '', model: '', baseUrl: '', hasApiKey: false, apiKeyPreview: '' }
    providers.push(provider)
    const editor = providerEditor(provider, true)
    list.append(editor)
    editor.querySelector('input')?.focus()
    renderBindings()
  }, options)
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (!remote?.connected || !config) return
    const current = session
    controls.disabled = save.disabled = true
    status.textContent = '正在保存…'
    try {
      if (remote.team) config.maxConcurrency = concurrency.valueAsNumber
      const result = await remote.request<PublicLlmConfig>('/api/llm/config', 'PUT', {
        ...config,
        providers: providers.map(provider => {
          const apiKey = keyFields.get(provider)?.value
          return apiKey ? { ...provider, apiKey } : provider
        }),
      })
      if (current !== session) return
      saved(result)
      dialog.close()
    } catch (error) {
      if (current === session) status.textContent = errorText(error)
    } finally {
      if (current === session) controls.disabled = save.disabled = false
    }
  }, options)
  return (bridge: WebSocketCampusBridge | undefined, peers: readonly StudentFrame[]) => {
    remote = bridge
    students = peers
    element('open-model-settings').hidden = !bridge
    if (!bridge && dialog.open) dialog.close()
  }
}
