import { Mock } from 'vitest'
import { id } from '../../utils/id'

async function freshSearch() {
  vi.resetModules()
  const mod = await import('../SearchService')
  ;(mod.search as any)._resetConfig()
  return mod.search
}

describe('SearchService basic auth transport', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv, ELASTICSEARCH_URL: 'https://search.example.com' }
    delete process.env.ELASTICSEARCH_USERNAME
    delete process.env.ELASTICSEARCH_PASSWORD
    delete process.env.ELASTICSEARCH_AWS_SERVICE
    delete process.env.AWS_REGION
    global.fetch = vi.fn() as Mock
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('sends Basic authorization when username and password are set', async () => {
    process.env.ELASTICSEARCH_USERNAME = 'elastic'
    process.env.ELASTICSEARCH_PASSWORD = 'secret'
    const search = await freshSearch()
    ;(global.fetch as Mock).mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })

    await search.searchRequest('GET', `/test-index/_doc/${id()}`)

    const headers = (global.fetch as Mock).mock.calls[0][1].headers
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from('elastic:secret').toString('base64')}`
    )
  })

  it.each(['ELASTICSEARCH_USERNAME', 'ELASTICSEARCH_PASSWORD'])(
    'rejects basic auth when %s is missing',
    async (missingName) => {
      process.env.ELASTICSEARCH_USERNAME = 'elastic'
      process.env.ELASTICSEARCH_PASSWORD = 'secret'
      delete process.env[missingName]
      const search = await freshSearch()

      await expect(search.searchRequest('GET', `/test-index/_doc/${id()}`)).rejects.toThrow(
        'ELASTICSEARCH_USERNAME and ELASTICSEARCH_PASSWORD must both be set'
      )
    }
  )

  it('rejects configuring both basic auth and AWS SigV4', async () => {
    process.env.ELASTICSEARCH_USERNAME = 'elastic'
    process.env.ELASTICSEARCH_PASSWORD = 'secret'
    process.env.ELASTICSEARCH_AWS_SERVICE = 'es'
    process.env.AWS_REGION = 'us-east-1'
    const search = await freshSearch()

    await expect(search.searchRequest('GET', `/test-index/_doc/${id()}`)).rejects.toThrow(
      'Set either ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD or ELASTICSEARCH_AWS_SERVICE, not both'
    )
  })
})
