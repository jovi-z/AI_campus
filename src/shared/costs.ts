/** Prices in RMB per million tokens. A blank pair means unknown, 0 is an explicit free rate. */
export interface CostPrice {
  providerId: string
  model: string
  inputCny: number | null
  outputCny: number | null
}

export interface CostSettings {
  revision: string
  budgetCny: number | null
  callBudget: number | null
  warnPercent: number
  prices: CostPrice[]
}

export interface CostTotals {
  /** All HTTP attempts, including tool fallback requests, provider errors and retries. */
  calls: number
  retries: number
  failed: number
  inputTokens: number
  outputTokens: number
  /** Attempts without a complete input/output token breakdown. */
  missingUsage: number
  /** Attempts with a breakdown but no price at request time. */
  unpriced: number
  /** Sum for priced attempts only. */
  estimatedCny: number
}

export interface CostRow extends CostTotals {
  providerId: string
  model: string
  name: string
  configured: boolean
}

export interface CostSummary {
  month: string
  settings: CostSettings
  totals: CostTotals
  /** Includes currently registered models with no calls, plus this month's removed models. */
  rows: CostRow[]
  /** Budget notifications suitable for display outside the panel. */
  alerts: string[]
}
