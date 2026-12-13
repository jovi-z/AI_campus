import type { CostRow, CostSettings, CostSummary, CostTotals } from '../shared/costs'
import { element, labelled } from './controls'

const number = (n: number) => n.toLocaleString('zh-CN')
const money = (n: number) => n > 0 && n < 0.000001 ? '< ¥0.000001'
  : '¥' + n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 6 })

function metric(label: string, value: number, limit: number | null, warnAt: number, format: (n: number) => string) {
  const box = document.createElement('div')
  const total = document.createElement('strong'), caption = document.createElement('small')
  total.textContent = format(value)
  box.append(label, total, caption)
  if (limit == null) {
    caption.textContent = '未设预算'
  } else {
    const meter = document.createElement('progress')
    meter.setAttribute('aria-label', label + '占预算比例')
    meter.max = limit
    meter.value = value
    const percent = value * 100 / limit
    meter.classList.toggle('warn', percent >= warnAt)
    caption.textContent = '预算 ' + format(limit) + ' · ' + number(Math.floor(percent)) + '%'
    box.append(meter)
  }
  return box
}

function tokenText(row: CostTotals) {
  return 'Token 输入 ' + number(row.inputTokens) + ' / 输出 ' + number(row.outputTokens)
    + ' · 失败 ' + number(row.failed) + ' · 重试 ' + number(row.retries)
}

function priceInput(value: number | null) {
  const field = document.createElement('input')
  field.type = 'number'
  field.inputMode = 'decimal'
  field.min = '0'
  field.max = '1000000'
  field.step = '0.000001'
  field.placeholder = '未定价'
  field.value = String(value ?? '')
  return field
}

const key = ({ providerId, model }: Pick<CostRow, 'providerId' | 'model'>) => JSON.stringify([providerId, model])
const numeric = (field: HTMLInputElement) => field.value === '' ? null : field.valueAsNumber

/** Usage refreshes independently of the editable rates. Never overwrite a draft on a poll. */
export function costEditor(signal: AbortSignal) {
  const form = element<HTMLFormElement>('team-budget')
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement
  const prices = new Map<string, { input: HTMLInputElement; output: HTMLInputElement }>()
  const stats = new Map<string, HTMLElement>()
  let draft: CostSettings | undefined
  let dirty = false
  form.addEventListener('input', () => { dirty = true }, { signal })

  function load({ settings, rows }: CostSummary) {
    dirty = false
    draft = settings
    for (const name of ['budgetCny', 'callBudget', 'warnPercent'] as const) field(name).value = String(settings[name] ?? '')
    prices.clear()
    stats.clear()
    const list = element('team-prices')
    list.replaceChildren()
    if (!rows.length) list.textContent = '本月暂无模型服务。'
    for (const row of rows) {
      const li = document.createElement('li'), title = document.createElement('strong'), usage = document.createElement('p')
      title.textContent = [row.name, row.model, row.configured ? '' : '历史用量'].filter(Boolean).join(' · ')
      li.append(title, usage)
      stats.set(key(row), usage)
      const rate = settings.prices.find(price => key(price) === key(row))
      if (rate) {
        const input = priceInput(rate.inputCny), output = priceInput(rate.outputCny)
        prices.set(key(row), { input, output })
        const fields = document.createElement('div')
        fields.className = 'team-grid'
        fields.append(labelled('输入单价', input), labelled('输出单价', output))
        li.append(fields)
      }
      list.append(li)
    }
  }

  function show(summary: CostSummary) {
    const { settings, totals, rows } = summary
    const unknown = totals.missingUsage + totals.unpriced
    element('team-month').textContent = summary.month + ' · 全组用量（北京时间）'
    element('team-totals').replaceChildren(
      metric(unknown ? '已计价部分估算' : '预估费用', totals.estimatedCny, settings.budgetCny, settings.warnPercent, money),
      metric('调用次数', totals.calls, settings.callBudget, settings.warnPercent, number))
    element('team-tokens').textContent = tokenText(totals)
    element('team-unknown').textContent = !unknown ? '' :
      '有 ' + number(unknown) + ' 次调用未计入估算，包含 ' + number(totals.unpriced) + ' 次未定价、'
      + number(totals.missingUsage) + ' 次用量不完整。建议同时设置次数提醒。'

    if (!dirty && (draft?.revision !== settings.revision || rows.length !== stats.size || rows.some(r => !stats.has(key(r))))) {
      load(summary)
    }
    const conflict = draft?.revision !== settings.revision
    element('team-conflict').hidden = !conflict
    element<HTMLButtonElement>('team-apply').disabled = conflict
    for (const row of rows) {
      const usage = stats.get(key(row))
      if (!usage) continue
      const missing = row.missingUsage + row.unpriced
      usage.textContent = number(row.calls) + ' 次 · 估算 ' + money(row.estimatedCny)
        + (missing ? '（未计 ' + number(missing) + ' 次）' : '') + '\n' + tokenText(row)
    }
  }

  function read(): CostSettings {
    if (!draft) throw new Error('请先载入预算设置。')
    return {
      revision: draft.revision,
      budgetCny: numeric(field('budgetCny')), callBudget: numeric(field('callBudget')), warnPercent: field('warnPercent').valueAsNumber,
      prices: draft.prices.map(price => {
        const { input, output } = prices.get(key(price))!
        const inputCny = numeric(input), outputCny = numeric(output)
        if ((inputCny == null) !== (outputCny == null)) {
          const missing = inputCny == null ? input : output
          missing.focus()
          throw new Error('输入和输出单价需同时填写，或同时留空。')
        }
        return { ...price, inputCny, outputCny }
      }),
    }
  }
  return { show, read, reset() { dirty = false; draft = undefined } }
}
