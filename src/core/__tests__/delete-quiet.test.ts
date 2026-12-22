import 'reflect-metadata'
import type { Mocked } from 'vitest'
import { SearchModel } from '../SearchModel'
import type { DeleteEvent } from '../SearchModel'
import { StringType } from '../../decorators'
import { search } from '../SearchService'
import { id } from '../../utils/id'

vi.mock('../SearchService', async () => {
  const actual = await vi.importActual('../SearchService')
  return {
    ...actual,
    search: {
      searchRequest: vi.fn(),
      query: vi.fn(),
      getById: vi.fn(),
    },
  }
})

const mockedSearch = search as Mocked<typeof search>

class QuietModel extends SearchModel<QuietModel> {
  static readonly indexName = 'quiet-index'

  @StringType({ required: true })
  name!: string

  events: DeleteEvent[] = []

  protected async beforeDelete(event: DeleteEvent): Promise<void> {
    this.events.push(event)
  }

  protected async afterDelete(event: DeleteEvent): Promise<void> {
    this.events.push(event)
  }
}

describe('delete quiet option', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedSearch.searchRequest.mockReset()
    mockedSearch.searchRequest.mockResolvedValue({ result: 'deleted' })
  })

  it('waits for refresh by default', async () => {
    const model = new QuietModel({ id: id(), name: 'test' })

    await model.delete()

    expect(mockedSearch.searchRequest).toHaveBeenCalledWith(
      'DELETE',
      `/quiet-index/_doc/${model.id}?refresh=wait_for`
    )
  })

  it('passes quiet to hooks without waiting for refresh', async () => {
    const model = new QuietModel({ id: id(), name: 'test' })

    await model.delete({ quiet: true })

    expect(mockedSearch.searchRequest).toHaveBeenCalledWith(
      'DELETE',
      `/quiet-index/_doc/${model.id}`
    )
    expect(model.events.map((event) => event.quiet)).toEqual([true, true])
  })
})
