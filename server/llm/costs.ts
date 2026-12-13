import { randomUUID } from 'node:crypto'
import type { CostPrice, CostRow, CostSettings, CostSummary, CostTotals } from '../../src/shared/costs'
import { readState, writeState } from '../stateFiles'
import type { LlmProviderConfig, PublicLlmConfig } from './config'

type Provider = Pick<LlmProviderConfig, 'id' | 'name' | 'model'>
type Registry = Pick<PublicLlmConfig, 'revision' | 'providers'>
type LedgerRow = Omit<CostRow, 'configured'>
interface Ledger {
  settings: CostSettings
  months: Record<string, LedgerRow[]>
}

const filename = 'team-costs.json'
const shanghai = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', timeZone: 'Asia/Shanghai' })
const sameModel = (p: Provider) => (entry: Pick<CostRow, 'model' | 'providerId'>) =>
  entry.providerId === p.id && entry.model === p.model

function zero(): CostTotals {
  return { calls: 0, retries: 0, failed: 0, inputTokens: 0, outputTokens: 0, missingUsage: 0, unpriced: 0, estimatedCny: 0 }
}

// More precision than a cent is needed for a single small completion. Only
// round off floating-point residue, not individual requests to displayed cents.
const amount = (n: number) => Number(n.toFixed(12))

function price(value: unknown, budget = false) {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || Number(value.toFixed(6)) !== value ||
      (budget ? value <= 0 || value > 1e9 : value < 0 || value > 1e6)) {
    throw new Error(budget ? '金额预算需大于 0，最多 6 位小数，上限 10 亿元。' : '每百万 Token 单价需在 0 到 100 万元之间，最多 6 位小数。')
  }
  return value
}

function parse(input: unknown, expected: CostSettings): CostSettings {
  const { revision, prices, warnPercent, callBudget, budgetCny } = (input ?? {}) as Partial<CostSettings>
  if (revision !== expected.revision) throw new Error('预算或模型配置已更新，请刷新后再编辑。')
  if (typeof warnPercent !== 'number' || !Number.isInteger(warnPercent) || warnPercent < 1 || warnPercent > 100) {
    throw new Error('提醒比例需为 1 至 100 的整数。')
  }
  if (callBudget !== null && (typeof callBudget !== 'number' || !Number.isInteger(callBudget) ||
      callBudget < 1 || callBudget > 1e9)) throw new Error('每月请求预算需为 1 至 10 亿的整数。')
  if (!Array.isArray(prices) || prices.length !== expected.prices.length) throw new Error('模型单价列表与当前服务不匹配。')
  const validated = expected.prices.map(({ providerId, model }) => {
    const rate = prices.find(p => p?.providerId === providerId && p?.model === model)
    if (!rate) throw new Error('请为当前模型填写单价或将两项单价都留空。')
    const inputCny = price(rate.inputCny), outputCny = price(rate.outputCny)
    if ((inputCny === null) !== (outputCny === null)) throw new Error('请同时填写输入和输出单价，或将这两项都留空。')
    return { providerId, model, inputCny, outputCny }
  })
  // Only copy validated numbers and identifiers from the server's own catalogue.
  return { revision: randomUUID(), prices: validated, warnPercent, callBudget, budgetCny: price(budgetCny, true) }
}

function tokens(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1e9 ? value : undefined
}

function account(row: LedgerRow, usage: unknown, rate?: CostPrice) {
  if (!usage || typeof usage !== 'object') return
  const info = usage as Record<string, unknown>
  const input = tokens(info.prompt_tokens ?? info.input_tokens)
  const output = tokens(info.completion_tokens ?? info.output_tokens)
  row.inputTokens += input ?? 0
  row.outputTokens += output ?? 0
  if (input === undefined || output === undefined) return
  row.missingUsage--
  if (rate?.inputCny == null || rate.outputCny == null) row.unpriced++
  else row.estimatedCny = amount(row.estimatedCny + (input * rate.inputCny + output * rate.outputCny) / 1e6)
}

/** Independent of the simulation clock, run epoch, saved worlds and recordings. */
export class TeamCosts {
  private ledger: Ledger
  private pendingWrite = false

  constructor(private readonly stateDir: string | null, private readonly now = () => Date.now()) {
    this.ledger = readState<Ledger>(stateDir, filename) ?? {
      settings: { revision: randomUUID(), warnPercent: 80, budgetCny: null, callBudget: null, prices: [] },
      months: {},
    }
  }

  private settings(config: Registry): CostSettings {
    const saved = this.ledger.settings
    return { ...saved, revision: saved.revision + '/' + (config.revision ?? ''),
      prices: config.providers.map(p => {
        const rate = saved.prices.find(sameModel(p))
        return { providerId: p.id, model: p.model, inputCny: rate?.inputCny ?? null, outputCny: rate?.outputCny ?? null }
      }) }
  }

  update(input: unknown, config: Registry) {
    const settings = parse(input, this.settings(config))
    try { writeState(this.stateDir, filename, { ...this.ledger, settings }) }
    catch { throw new Error('无法保存预算设置，请检查服务器存储。') }
    this.ledger.settings = settings
    this.pendingWrite = false
    return this.summary(config)
  }

  private persist() {
    // A storage failure must never cause an otherwise successful, billable
    // request to be retried. Keep the totals in memory and warn the team.
    try {
      writeState(this.stateDir, filename, this.ledger)
      this.pendingWrite = false
    } catch { this.pendingWrite = true }
  }

  /** Capture the month and prices at dispatch. A crash leaves the attempt
   * visible with missing usage instead of silently losing a provider call. */
  begin(provider: Provider, retry: boolean) {
    const month = shanghai.format(this.now())
    const rows = this.ledger.months[month] ??= []
    const rate = this.ledger.settings.prices.find(sameModel(provider))
    let row = rows.find(sameModel(provider))
    if (!row) {
      row = { ...zero(), providerId: provider.id, name: provider.name, model: provider.model }
      rows.push(row)
    }
    row.calls++
    if (retry) row.retries++
    row.missingUsage++
    this.persist()
    let completed = false
    return (failed: boolean, usage?: unknown) => {
      if (completed) return
      completed = true
      if (failed) row.failed++
      account(row, usage, rate)
      this.persist()
    }
  }

  summary(config: Registry): CostSummary {
    const month = shanghai.format(this.now())
    const settings = this.settings(config)
    const charged = this.ledger.months[month] ?? []
    const rows: CostRow[] = config.providers.map(p => ({
      ...zero(), ...charged.find(sameModel(p)), providerId: p.id, name: p.name, model: p.model, configured: true,
    }))
    for (const entry of charged) {
      if (!config.providers.some(p => sameModel(p)(entry))) rows.push({ ...entry, configured: false })
    }
    const totals = zero()
    for (const row of charged) {
      for (const field of Object.keys(totals) as (keyof CostTotals)[]) totals[field] += row[field]
    }
    totals.estimatedCny = amount(totals.estimatedCny)
    const alerts: string[] = []
    function check(label: string, value: number, limit: number | null) {
      if (limit === null) return
      if (value >= limit) alerts.push('本月' + label + '已达到预算上限。')
      else if (value >= amount(limit * settings.warnPercent / 100)) alerts.push('本月' + label + '已达到预算的 ' + settings.warnPercent + '%。')
    }
    check('预估费用', totals.estimatedCny, settings.budgetCny)
    check('请求次数', totals.calls, settings.callBudget)
    if (this.pendingWrite) alerts.push('费用统计暂未保存到磁盘，重启后可能丢失部分记录。')
    return { month, settings, rows, totals, alerts }
  }
}
