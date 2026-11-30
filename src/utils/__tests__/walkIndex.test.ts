import 'reflect-metadata'
import { Mock } from 'vitest'
import { SearchModel } from '../../core/SearchModel'
import { StringType, NumberType } from '../../decorators'
import { id } from '../id'
import { walkIndex } from '../walkIndex'

const testIndexName = `walk_index_test_${id()}`

class WalkIndexTestModel extends SearchModel<WalkIndexTestModel> {
  static readonly indexName = testIndexName

  @StringType({ required: true })
  name!: string

  @NumberType({ required: true })
  value!: number
}

describe('walkIndex', () => {
  beforeAll(async () => {
    await (WalkIndexTestModel as any).createIndex()
  })

  afterAll(async () => {
    try {
      const { search } = await import('../../core/SearchService')
      await search.searchRequest('DELETE', `/${testIndexName}`)
    } catch (err) {
    }
  })

  it('should walk through all 100 documents', async () => {
    // Create 100 documents
    const ids: string[] = []
    for (let i = 0; i < 100; i++) {
      const doc = await WalkIndexTestModel.create({
        name: `test1-doc-${i}`,
        value: i,
      })
      ids.push(doc.id)
    }

    // Wait for Elasticsearch to index all documents
    await new Promise((resolve) => setTimeout(resolve, 3000))

    // Track which documents were touched
    const touched = new Set<string>()

    // Walk through all documents
    await walkIndex(WalkIndexTestModel as any, ['*'], async (instance: WalkIndexTestModel) => {
      if (instance.name.startsWith('test1-doc-')) {
        touched.add(instance.id)
      }
    })

    // Verify all 100 documents were touched
    expect(touched.size).toBe(100)

    // Verify each document was touched exactly once
    for (const docId of ids) {
      expect(touched.has(docId)).toBe(true)
    }
  }, 120000)

  it('should process documents with custom concurrency', async () => {
    // Create 50 documents for concurrency test
    const ids: string[] = []
    for (let i = 0; i < 50; i++) {
      const doc = await WalkIndexTestModel.create({
        name: `test2-concurrency-${i}`,
        value: i + 1000,
      })
      ids.push(doc.id)
    }

    // Wait for indexing
    await new Promise((resolve) => setTimeout(resolve, 2000))

    // Track concurrent executions
    let currentlyRunning = 0
    let maxConcurrent = 0
    const touched = new Set<string>()

    await walkIndex(
      WalkIndexTestModel as any,
      ['*'],
      async (instance: WalkIndexTestModel) => {
        if (instance.name.startsWith('test2-concurrency-')) {
          currentlyRunning++
          maxConcurrent = Math.max(maxConcurrent, currentlyRunning)
          touched.add(instance.id)

          // Simulate some async work
          await new Promise((resolve) => setTimeout(resolve, 10))

          currentlyRunning--
        }
      },
      { concurrency: 5 }
    )

    // Verify all documents were processed
    expect(touched.size).toBe(50)

    // Verify concurrency was respected (should be <= 5)
    expect(maxConcurrent).toBeLessThanOrEqual(5)
    expect(maxConcurrent).toBeGreaterThan(1) // Should have some concurrency
  }, 60000)

  it('should handle empty results on fresh index', async () => {
    // Create a new model class with a new index
    const freshIndexName = `walk_index_fresh_${id()}`

    class FreshTestModel extends SearchModel<FreshTestModel> {
      static readonly indexName = freshIndexName

      @StringType({ required: true })
      name!: string
    }

    await (FreshTestModel as any).createIndex()

    const touched: string[] = []
    await walkIndex(FreshTestModel as any, ['*'], async (instance: FreshTestModel) => {
      touched.push(instance.id)
    })

    expect(touched.length).toBe(0)
  })

  it('should allow modifications during walk', async () => {
    // Create test documents
    const docs = []
    for (let i = 0; i < 10; i++) {
      const doc = await WalkIndexTestModel.create({
        name: `test4-modify-${i}`,
        value: 200 + i,
      })
      docs.push(doc)
    }

    // Wait for indexing
    await new Promise((resolve) => setTimeout(resolve, 2000))

    // Modify each document during walk
    await walkIndex(WalkIndexTestModel as any, ['*'], async (instance: WalkIndexTestModel) => {
      if (instance.name.startsWith('test4-modify-')) {
        instance.value = instance.value * 2
        await instance.save()
      }
    })

    // Wait for updates to be indexed
    await new Promise((resolve) => setTimeout(resolve, 2000))

    // Verify modifications
    for (const doc of docs) {
      const updated = await WalkIndexTestModel.getById(doc.id)
      expect(updated?.value).toBe(doc.value * 2)
    }
  }, 60000)
})

describe('walkIndex index prefix', () => {
  const originalEnv = process.env

  class PrefixWalkModel extends SearchModel<PrefixWalkModel> {
    static readonly indexName = 'prompt'

    @StringType({ required: true })
    name!: string
  }

  beforeEach(() => {
    process.env = { ...originalEnv, ELASTICSEARCH_URL: 'http://localhost:9200', ES_INDEX_PREFIX: 'agents_' }
    global.fetch = vi.fn() as Mock
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('queries the prefixed index and never the unprefixed name', async () => {
    ;(global.fetch as Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ hits: { total: { value: 0 }, hits: [] } }),
    })

    await walkIndex(PrefixWalkModel as any, ['*'], async () => {})

    const paths = (global.fetch as Mock).mock.calls.map((call) =>
      String(call[0]).replace('http://localhost:9200', '')
    )
    expect(paths).toContain('/agents_prompt/_search')
    expect(paths.some((p) => p.startsWith('/prompt/'))).toBe(false)
  })
})

describe('walkIndex paging', () => {
  const originalFetch = global.fetch
  const originalEnv = process.env

  class PagingWalkModel extends SearchModel<PagingWalkModel> {
    static readonly indexName = 'paging_walk'

    @StringType({ required: true })
    name!: string
  }

  const pageOf = (size: number) =>
    Array.from({ length: size }, () => ({ _id: id(), _source: { id: id(), name: 'row' } })).map(
      (hit) => ({ ...hit, _source: { ...hit._source, id: hit._id } })
    )

  beforeEach(() => {
    process.env = { ...originalEnv, ELASTICSEARCH_URL: 'http://localhost:9200' }
  })

  afterEach(() => {
    process.env = originalEnv
    global.fetch = originalFetch
  })

  it('processes each page before fetching the next and resumes after the last id', async () => {
    const pages = [pageOf(100), pageOf(100), pageOf(7)]
    const events: string[] = []
    const requestedQueries: string[][] = []
    let fetched = 0

    global.fetch = vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body))
      requestedQueries.push(body.query.bool.must.map((m: any) => m.query_string.query))
      events.push(`fetch:${fetched}`)
      const hits = pages[fetched++] ?? []
      return {
        ok: true,
        status: 200,
        json: async () => ({ hits: { total: { value: 207 }, hits } }),
      }
    }) as Mock

    await walkIndex(PagingWalkModel as any, ['*'], async (instance: PagingWalkModel) => {
      events.push(`process:${instance.id}`)
    })

    const firstProcess = events.findIndex((e) => e.startsWith('process:'))
    expect(events.indexOf('fetch:1')).toBeGreaterThan(firstProcess)

    const lastOfFirstPage = events.lastIndexOf(`process:${pages[0][99]._id}`)
    expect(events.indexOf('fetch:1')).toBeGreaterThan(lastOfFirstPage)
    expect(events.indexOf('fetch:2')).toBeGreaterThan(events.lastIndexOf(`process:${pages[1][99]._id}`))

    expect(requestedQueries[0]).toEqual(['*'])
    expect(requestedQueries[1]).toEqual(['*', `id:{${pages[0][99]._id} TO *}`])
    expect(requestedQueries[2]).toEqual(['*', `id:{${pages[1][99]._id} TO *}`])
    expect(fetched).toBe(3)
    expect(events.filter((e) => e.startsWith('process:'))).toHaveLength(207)
  })

  it('does not mutate the caller terms array', async () => {
    const pages = [pageOf(100), pageOf(3)]
    let fetched = 0
    global.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ hits: { total: { value: 103 }, hits: pages[fetched++] ?? [] } }),
    })) as Mock

    const terms = ['*']
    await walkIndex(PagingWalkModel as any, terms, async () => {})

    expect(terms).toEqual(['*'])
  })
})
