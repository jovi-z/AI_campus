export interface EmbeddingProvider {
  readonly model: string
  embed(texts: readonly string[]): Promise<number[][]>
}

export interface OpenAiEmbeddingOptions {
  apiKey: string
  baseUrl: string
  model: string
  timeoutMs?: number
  maxCacheEntries?: number
}

/**
 * Optional OpenAI-compatible /embeddings client with in-memory LRU cache.
 * Zero external dependencies; gracefully unused unless CAMPUS_EMBEDDING_API_KEY is configured.
 */
export class OpenAiEmbeddingProvider implements EmbeddingProvider {
  readonly model: string
  private readonly apiKey: string
  private readonly endpoint: string
  private readonly timeoutMs: number
  private readonly maxCacheEntries: number
  private readonly cache = new Map<string, number[]>()

  constructor(options: OpenAiEmbeddingOptions) {
    this.apiKey = options.apiKey
    this.model = options.model
    this.endpoint = options.baseUrl.replace(/\/+$/, '') + '/embeddings'
    this.timeoutMs = options.timeoutMs ?? 4000
    this.maxCacheEntries = options.maxCacheEntries ?? 1000
  }

  get cacheSize(): number {
    return this.cache.size
  }

  async embed(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    const results: Array<number[] | undefined> = new Array(texts.length)
    const missingTexts: string[] = []
    const missingIndices: number[] = []

    for (let i = 0; i < texts.length; i++) {
      const key = texts[i]
      const hit = this.cache.get(key)
      if (hit) {
        // Refresh LRU order
        this.cache.delete(key)
        this.cache.set(key, hit)
        results[i] = hit
      } else {
        missingTexts.push(key)
        missingIndices.push(i)
      }
    }

    if (missingTexts.length > 0) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.timeoutMs)
      try {
        const res = await fetch(this.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            input: missingTexts,
          }),
          signal: controller.signal,
        })
        if (!res.ok) {
          throw new Error(`Embedding HTTP ${res.status}`)
        }
        const payload = (await res.json()) as { data?: Array<{ index: number; embedding: number[] }> }
        if (!Array.isArray(payload.data) || payload.data.length !== missingTexts.length) {
          throw new Error('Invalid embedding response payload')
        }
        for (const item of payload.data) {
          const origIdx = missingIndices[item.index]
          const vec = item.embedding
          results[origIdx] = vec
          this.setCache(missingTexts[item.index], vec)
        }
      } finally {
        clearTimeout(timer)
      }
    }

    return results.map(vec => {
      if (!vec) throw new Error('Missing embedding vector')
      return vec
    })
  }

  private setCache(key: string, vec: number[]) {
    if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(key, vec)
  }
}

let cachedProviderKey = ''
let cachedProvider: EmbeddingProvider | undefined

export function createEmbeddingProviderFromEnv(env: Record<string, string | undefined> = process.env): EmbeddingProvider | undefined {
  const apiKey = env.CAMPUS_EMBEDDING_API_KEY?.trim()
  if (!apiKey) return undefined
  const baseUrl = env.CAMPUS_EMBEDDING_BASE_URL?.trim() || 'https://api.siliconflow.cn/v1'
  const model = env.CAMPUS_EMBEDDING_MODEL?.trim() || 'BAAI/bge-m3'
  const key = `${baseUrl}|${model}|${apiKey}`
  if (cachedProvider && cachedProviderKey === key) return cachedProvider
  cachedProviderKey = key
  cachedProvider = new OpenAiEmbeddingProvider({ apiKey, baseUrl, model })
  return cachedProvider
}
