import { SearchModel } from '../core/SearchModel'
import { search } from '../core/SearchService'
import { resolveIndexName } from '../core/indexName'

async function processConcurrently<T>(
  items: T[],
  concurrency: number,
  processor: (item: T) => Promise<void>
): Promise<void> {
  const queue = [...items]
  const running: Promise<void>[] = []

  while (queue.length > 0 || running.length > 0) {
    // Fill up to concurrency limit
    while (running.length < concurrency && queue.length > 0) {
      const item = queue.shift()!
      const promise = processor(item).then(() => {
        const idx = running.indexOf(promise)
        if (idx !== -1) running.splice(idx, 1)
      })
      running.push(promise)
    }

    // Wait for at least one to finish
    if (running.length > 0) {
      await Promise.race(running)
    }
  }
}

export async function walkIndex<T extends { id: string }>(
  ModelClass: (new (data?: Partial<T>) => T) & { indexName: string; fromJSON(data: any): T },
  terms: string[],
  callback: (hit: T) => Promise<void>,
  options: { concurrency?: number } = {}
): Promise<void> {
  const { concurrency = 10 } = options
  const indexName = resolveIndexName(ModelClass.indexName)
  const size = 100
  let lastId: string | null = null

  while (true) {
    const queryTerms: string[] = lastId ? [...terms, `id:{${lastId} TO *}`] : terms

    const results = await search.query(indexName, queryTerms, {
      limit: size,
      sort: 'id.keyword',
    })

    if (results.hits.length === 0) {
      break
    }

    const instances: T[] = results.hits.map((hit) => ModelClass.fromJSON(hit))
    lastId = instances[instances.length - 1].id

    await processConcurrently(instances, concurrency, callback)

    if (results.hits.length < size) {
      break
    }
  }
}
