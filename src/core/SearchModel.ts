import 'reflect-metadata'
import {
  search as searchService,
  SearchError,
  VersionConflictError,
} from './SearchService'
import {
  getFieldMetadata,
  FieldMetadata,
  StringType,
  DateType,
  NumberType,
  PRIVATE_STORAGE,
} from '../decorators'
import { resolveIndexName } from './indexName'
import { encodeDocumentId } from '../utils/encodeDocumentId'
import { id } from '../utils/id'
import { ValidationError } from '../errors/ValidationError'
import { logError, logWarn, debug } from '../utils/logging'

export interface SearchOptions {
  limit?: number
  sort?: string | Record<string, unknown>[]
  page?: number
}

export interface SaveEvent {
  updated: string[]
  meta?: Record<string, unknown>
}

export interface DeleteEvent {
  /** Caller-supplied context (e.g. the acting user), as on SaveEvent. */
  meta?: Record<string, unknown>
  quiet?: boolean
}

export interface SaveOptions {
  wait?: boolean
  createOnly?: boolean
  meta?: Record<string, unknown>
}

export interface DeleteOptions {
  wait?: boolean
  requireFound?: boolean
  quiet?: boolean
  /** Passed to `beforeDelete` / `afterDelete` as `event.meta`. */
  meta?: Record<string, unknown>
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    const bArr = b as unknown[]
    if (a.length !== bArr.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], bArr[i])) return false
    }
    return true
  }
  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj)
  const bKeys = Object.keys(bObj)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((k) => valuesEqual(aObj[k], bObj[k]))
}

function snapshotValue(value: unknown): unknown {
  if (Array.isArray(value)) return [...value]
  return value
}

function stringifyMapLeaves(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(stringifyMapLeaves)
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stringifyMapLeaves(v)
    }
    return out
  }
  return String(value)
}

export abstract class SearchModel<T extends SearchModel<T>> {
  static readonly indexName: string

  private _changedFields: Map<string, unknown> = new Map()

  private _isNewDocument: boolean = true

  @StringType({ required: true, default: () => id() })
  public id!: string

  @DateType({ required: true, default: () => new Date() })
  public createdAt!: Date

  @DateType({ required: true, default: () => new Date() })
  public updatedAt!: Date

  @NumberType({ required: true, default: () => 1 })
  public version!: number

  /**
   * @deprecated Prefer recordFieldChange, which records the original value
   * so afterSave can report from/to. Marks a field as changed with an
   * unknown (undefined) original value.
   */
  protected markFieldChanged(fieldName: string): void {
    if (['createdAt', 'updatedAt', 'version'].includes(fieldName)) return
    if (!this._changedFields.has(fieldName)) {
      this._changedFields.set(fieldName, undefined)
    }
  }

  /**
   * Records a field change against its original value.
   * Called by property setters and the array mutation proxy.
   * - First change: stores the original (pre-change) value.
   * - Change back to the original value: removes the field so it is
   *   no longer considered dirty.
   */
  protected recordFieldChange(fieldName: string, next: unknown, prev: unknown): void {
    if (['createdAt', 'updatedAt', 'version'].includes(fieldName)) return
    if (valuesEqual(next, prev)) return
    if (this._changedFields.has(fieldName)) {
      if (valuesEqual(this._changedFields.get(fieldName), next)) {
        this._changedFields.delete(fieldName)
      }
      return
    }
    this._changedFields.set(fieldName, snapshotValue(prev))
  }

  protected getChangedFields(): string[] {
    return Array.from(this._changedFields.keys())
  }

  /**
   * Returns a copy of { fieldName: originalValue } for every currently
   * changed field. Intended for use in afterSave: the internal map is
   * cleared after the hook runs, so the returned copy is safe to keep.
   */
  public getOriginalValues(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [name, value] of this._changedFields) {
      out[name] = value
    }
    return out
  }

  protected clearChangedFields(): void {
    this._changedFields.clear()
  }

  public isNew(): boolean {
    return this._isNewDocument
  }

  protected async beforeSave(event: SaveEvent): Promise<boolean> {
    return true
  }

  protected async afterSave(event: SaveEvent): Promise<void> {
  }

  protected async beforeDelete(event: DeleteEvent): Promise<void> {
  }

  protected async afterDelete(event: DeleteEvent): Promise<void> {
  }

  constructor(data?: Partial<T>) {
    const fieldMetadata = getFieldMetadata(this.constructor.prototype)
    const processedData = { ...(data as any) }

    for (const field of fieldMetadata) {
      const value = processedData[field.propertyKey]

      if (value !== undefined && value !== null) {
        if (field.type === 'date' && typeof value === 'string') {
          processedData[field.propertyKey] = new Date(value)
        }

        if (field.type === 'dateOnly') {
          if (value instanceof Date) {
            processedData[field.propertyKey] = value.toISOString().split('T')[0]
          } else if (typeof value === 'string' && value.includes('T')) {
            processedData[field.propertyKey] = value.split('T')[0]
          }
        }

        if (field.type === 'stringMap' && typeof value === 'string') {
          try {
            processedData[field.propertyKey] = JSON.parse(value)
          } catch {
            processedData[field.propertyKey] = value
          }
        }
      }
    }

    delete processedData._model

    for (const [key, value] of Object.entries(processedData)) {
      ;(this as any)[key] = value
    }

    if ((data as any)?.id && (data as any)?.version) {
      this._isNewDocument = false
      this._changedFields.clear()
    }
  }

  static fromJSON<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T,
    properties: Partial<T>
  ): T {
    if (properties instanceof this) {
      return properties
    }
    return new this(properties)
  }

  static generateMapping<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T & { constructor: typeof SearchModel }
  ): Record<string, any> {
    const fieldMetadata = getFieldMetadata(this.prototype)

    const properties: Record<string, any> = {}

    for (const field of fieldMetadata) {
      if (field.type === 'stringMap') continue

      const fieldName = field.propertyKey
      const shouldBeKeyword =
        /ids?$/i.test(fieldName) && field.type === 'string'

      if (shouldBeKeyword) {
        const keywordField: FieldMetadata = {
          ...field,
          type: 'keyword',
        }
        properties[field.propertyKey] =
          SearchModel.getElasticsearchFieldType(keywordField)
      } else {
        properties[field.propertyKey] =
          SearchModel.getElasticsearchFieldType(field)
      }
    }

    properties._model = { type: 'keyword' }

    return {
      mappings: {
        properties,
      },
    }
  }

  public static getElasticsearchFieldType(field: FieldMetadata): any {
    const { type, options } = field

    switch (type) {
      case 'string':
        if (options && (options as any).keyword === false) {
          return { type: 'text' }
        }
        return { type: 'text', fields: { keyword: { type: 'keyword' } } }
      case 'keyword':
        return { type: 'keyword', fields: { keyword: { type: 'keyword' } } }
      case 'number':
        return { type: 'double' }
      case 'date':
        return { type: 'date' }
      case 'dateOnly':
        return { type: 'date', format: 'strict_date' }
      case 'boolean':
        return { type: 'boolean' }
      case 'stringArray':
        return { type: 'text', fields: { keyword: { type: 'keyword' } } }
      case 'object':
        if (options && 'properties' in options && options.properties) {
          return {
            type: 'object',
            properties: this.buildObjectMapping(options.properties),
          }
        }
        return { type: 'object', enabled: false }
      case 'objectArray':
        if (options && 'properties' in options && options.properties) {
          const useNested = options.nested === true
          return {
            type: useNested ? 'nested' : 'object',
            properties: this.buildObjectMapping(options.properties),
          }
        }
        return { type: 'object', enabled: false }
      case 'stringMap':
        return { type: 'text', fields: { keyword: { type: 'keyword' } } }
      case 'geoPoint':
        return { type: 'geo_point' }
      case 'vector': {
        const dimension = (options as any)?.dimension
        if (!Number.isInteger(dimension) || dimension <= 0) {
          throw new Error(
            `Vector field '${field.propertyKey}' dimension must be a positive integer`
          )
        }
        return { type: 'knn_vector', dimension }
      }
      default:
        return { type: 'text' }
    }
  }

  public static buildObjectMapping(
    properties: Record<string, any>
  ): Record<string, any> {
    const mapping: Record<string, any> = {}

    for (const [propKey, propDef] of Object.entries(properties)) {
      if (propDef.type === 'stringMap') continue

      const shouldBeKeyword =
        /ids?$/i.test(propKey) && propDef.type === 'string'

      if (shouldBeKeyword) {
        mapping[propKey] = this.getElasticsearchFieldType({
          propertyKey: propKey,
          type: 'keyword',
          options: propDef.options,
        })
      } else {
        mapping[propKey] = this.getElasticsearchFieldType({
          propertyKey: propKey,
          type: propDef.type,
          options: propDef.options,
        })
      }
    }

    return mapping
  }

  static async getMapping<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T & { constructor: typeof SearchModel }
  ): Promise<Record<string, any>> {
    return SearchModel.generateMapping.call(this as any).mappings
  }

  static async updateFieldMapping<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T & { constructor: typeof SearchModel },
    fieldName: string
  ): Promise<boolean> {
    if (!(this as any).indexName) {
      throw new Error(`IndexName not defined for ${this.name}`)
    }

    const mapping = await SearchModel.getMapping.call(this as any)
    const fieldMapping = mapping.properties[fieldName]
    if (!fieldMapping) {
      throw new Error(`Field '${fieldName}' not defined for ${this.name}`)
    }

    const indexName = resolveIndexName((this as any).indexName)
    const response = await searchService.searchRequest(
      'PUT',
      `/${indexName}/_mapping`,
      { properties: { [fieldName]: fieldMapping } }
    )

    return response.acknowledged === true
  }

  static async createIndex<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T & { constructor: typeof SearchModel }
  ): Promise<void> {
    if (!(this as any).indexName) {
      throw new Error(`IndexName not defined for ${this.name}`)
    }
    const indexName = resolveIndexName((this as any).indexName)

    debug(
      'elasticsearch',
      `🔧 Creating index '${indexName}' with mappings...`,
      { indexName }
    )

    try {
      const mapping = SearchModel.generateMapping.call(this as any)

      const indexConfig = {
        settings: {
          number_of_shards: 1,
          number_of_replicas: 0,
          index: {
            mapping: {
              total_fields: {
                limit: 2000,
              },
            },
          },
        },
        ...mapping,
      }

      await searchService.searchRequest('PUT', `/${indexName}`, indexConfig)
      debug('elasticsearch', `✅ Index '${indexName}' created successfully`, {
        indexName,
      })
    } catch (error) {
      if (
        error instanceof SearchError &&
        (error.message.includes('resource_already_exists_exception') ||
          (error.response &&
            error.response.includes('resource_already_exists_exception')))
      ) {
        debug(
          'search',
          `Index '${indexName}' already exists, skipping creation`,
          {
            indexName,
          }
        )
      } else {
        logError(`Failed to create index '${indexName}'`, error, { indexName })
        throw error
      }
    }
  }

  static async create<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T,
    properties: Partial<T>,
    options: SaveOptions = {}
  ): Promise<T> {
    const now = new Date()

    const instance = new this({
      ...properties,
      createdAt: now,
      updatedAt: now,
      version: 1,
    })

    await instance.save(options)
    return instance
  }

  static async find<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T,
    terms: string[] = [],
    options: SearchOptions = {}
  ): Promise<T[]> {
    if (!(this as any).indexName) {
      throw new Error(`IndexName not defined for ${this.name}`)
    }

    try {
      const response: { hits: T[]; total: number } = await searchService.query(
        this as any,
        terms,
        options
      )
      return response.hits
    } catch (error) {
      if (error instanceof SearchError) {
        throw new Error(`Failed to find ${this.name}: ${error.message}`)
      }
      throw error
    }
  }

  static async findWithTotal<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T,
    terms: string[] = [],
    options: SearchOptions = {}
  ): Promise<{ hits: T[]; total: number }> {
    if (!(this as any).indexName) {
      throw new Error(`IndexName not defined for ${this.name}`)
    }
    try {
      return await searchService.query(this as any, terms, options)
    } catch (error) {
      if (error instanceof SearchError) {
        throw new Error(`Failed to find ${this.name}: ${error.message}`)
      }
      throw error
    }
  }

  static async findOne<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T,
    terms: string[]
  ): Promise<T | null> {
    const results = await (this as any).find(terms, { limit: 1 })
    return results.length > 0 ? results[0] : null
  }

  static async getById<T extends SearchModel<T>>(
    this: new (data?: Partial<T>) => T,
    id: string
  ): Promise<T | null> {
    return await searchService.getById(this as any, id)
  }

  private applyDefaults(): void {
    const fieldMetadata = getFieldMetadata(this.constructor.prototype)
    const storage = (this as any)[PRIVATE_STORAGE] || {}

    for (const field of fieldMetadata) {
      const value =
        storage[field.propertyKey] ?? (this as any)[field.propertyKey]

      if (value === undefined && field.options?.default) {
        const defaultValue = field.options.default()
        if (!(this as any)[PRIVATE_STORAGE]) {
          Object.defineProperty(this, PRIVATE_STORAGE, {
            value: {},
            writable: false,
            enumerable: false,
            configurable: false,
          })
        }
        ;(this as any)[PRIVATE_STORAGE][field.propertyKey] = defaultValue
      }
    }
  }

  private validateRequiredFields(): void {
    const fieldMetadata = getFieldMetadata(this.constructor.prototype)
    const storage = (this as any)[PRIVATE_STORAGE] || {}

    for (const field of fieldMetadata) {
      const value =
        storage[field.propertyKey] ?? (this as any)[field.propertyKey]

      if (field.options?.required && (value === undefined || value === null)) {
        throw new ValidationError({
          [field.propertyKey]: `Required field '${field.propertyKey}' is missing`,
        })
      }
    }
  }

  public validate(): void {
    this.applyDefaults()
    this.validateRequiredFields()
  }

  public async save(options: SaveOptions = {}): Promise<this> {
    debug(
      'search',
      `[SearchModel.save] Starting save for ${this.constructor.name} (ID: ${this.id})`,
      {
        options,
      }
    )
    if (!(this.constructor as any).indexName) {
      throw new Error(`IndexName not defined for ${this.constructor.name}`)
    }
    const indexName = resolveIndexName((this.constructor as any).indexName)

    const wait = options.wait ?? false
    const createOnly = options.createOnly ?? false

    if (createOnly && !this._isNewDocument) {
      throw new Error('createOnly can only be used for new documents')
    }

    const changedFields = this.getChangedFields()
    const saveEvent: SaveEvent = { updated: changedFields, meta: options.meta }

    const canSave = await this.beforeSave(saveEvent)
    if (!canSave) {
      logWarn(
        `[SearchModel.save] Before save hook returned false for ${this.constructor.name} (ID: ${this.id})`
      )
      return this
    }

    this.applyDefaults()

    this.validateRequiredFields()

    const now = new Date()

    const currentVersion = this.version

    debug(
      'search',
      `[SearchModel.save] Starting save for ${this.constructor.name} (ID: ${this.id})`,
      {
        isNewDocument: this._isNewDocument,
        currentVersionBeforeChanges: currentVersion,
        changedFields,
      }
    )

    if (this._isNewDocument) {
      this.createdAt = now
      this.version = 1
      debug('search', `[SearchModel.save] New document - setting version to 1`)
    } else {
      this.version += 1
      debug(
        'search',
        `[SearchModel.save] Existing document - incrementing version from ${currentVersion} to ${this.version}`
      )
    }
    this.updatedAt = now

    const document = this.toSearch()

    debug(
      'search',
      `[SearchModel.save] About to send request to Elasticsearch`,
      {
        indexName,
        documentId: this.id,
        versionInDocument: this.version,
        originalVersion: currentVersion,
        willUseVersionCheck: !this._isNewDocument,
        versionToSend: this._isNewDocument ? undefined : this.version,
      }
    )

    try {
      const refreshParam = wait ? '?refresh=wait_for' : ''
      const operation = createOnly ? '_create' : '_doc'
      const url = `/${indexName}/${operation}/${encodeDocumentId(this.id)}${refreshParam}`

      const result = await searchService.searchRequest('PUT', url, document)

      if (result && result._version) {
        this.version = result._version
        debug(
          'search',
          `[SearchModel.save] Updated version from ES response: ${result._version}`
        )
      }

      await this.afterSave(saveEvent)

      this._isNewDocument = false

      this.clearChangedFields()

      debug(
        'search',
        `[SearchModel.save] Save successful for ${this.constructor.name} (ID: ${this.id})`
      )
      return this
    } catch (error) {
      if (error instanceof VersionConflictError) {
        const versionInfo =
          error.currentVersion && error.attemptedVersion
            ? ` Current version in DB: ${error.currentVersion}, Attempted version: ${error.attemptedVersion}, Our version before save: ${currentVersion}`
            : ` Our version before save: ${currentVersion}`

        throw new Error(
          `Version conflict saving ${this.constructor.name} (ID: ${this.id}): ${error.message}.${versionInfo}. Please reload and try again.`
        )
      }
      if (error instanceof SearchError) {
        throw new Error(
          `Failed to save ${this.constructor.name}: ${error.message}`
        )
      }
      throw error
    }
  }

  public async delete(options: DeleteOptions = {}): Promise<void> {
    if (!options.quiet) options.wait = true
    const { wait = false, requireFound = false, meta, quiet } = options

    if (!this.id) {
      throw new Error('Cannot delete document without ID')
    }

    if (!(this.constructor as any).indexName) {
      throw new Error(`IndexName not defined for ${this.constructor.name}`)
    }
    const indexName = resolveIndexName((this.constructor as any).indexName)

    const deleteEvent: DeleteEvent = { meta, quiet }

    await this.beforeDelete(deleteEvent)

    try {
      const refreshParam = wait ? '?refresh=wait_for' : ''

      const result = await searchService.searchRequest(
        'DELETE',
        `/${indexName}/_doc/${encodeDocumentId(this.id)}${refreshParam}`
      )

      if (requireFound && result?.result !== 'deleted') {
        throw new Error(`${this.constructor.name} ${this.id} was not found for deletion`)
      }

      await this.afterDelete(deleteEvent)
    } catch (error) {
      if (error instanceof SearchError) {
        if (error.statusCode === 404 && !requireFound) return
        throw new Error(
          `Failed to delete ${this.constructor.name}: ${error.message}`
        )
      }
      throw error
    }
  }

  public toJSON(): any {
    return this.redactVectorFields(this.toSearch())
  }

  /**
   * Return the current field values as a plain object (Object.prototype
   * prototype, no class methods or change tracking). Values are the live
   * runtime values: Dates stay Dates, nested objects are shared by reference.
   * Fields with undefined values are omitted.
   */
  public toPlain(): T {
    const data: Record<string, any> = {}
    for (const field of getFieldMetadata(this.constructor.prototype)) {
      const value = (this as any)[field.propertyKey]
      if (value !== undefined) {
        data[field.propertyKey] = value
      }
    }
    return data as T
  }

  private redactVectorFields(document: Record<string, any>): Record<string, any> {
    const fieldMetadata = getFieldMetadata(this.constructor.prototype)
    const redacted = { ...document }

    for (const field of fieldMetadata) {
      if (field.type !== 'vector') continue
      if (!(field.propertyKey in redacted)) continue

      const value = redacted[field.propertyKey]
      const dimensions = Array.isArray(value)
        ? value.length
        : (field.options as { dimension?: number } | undefined)?.dimension
      redacted[field.propertyKey] = `[vector: ${dimensions} dimensions]`
    }

    return redacted
  }

  private transformObjectValue(
    value: any,
    properties: Record<string, any>
  ): any {
    if (!value || typeof value !== 'object') return value

    const transformed: Record<string, any> = {}

    for (const [propKey, propDef] of Object.entries(properties)) {
      const propValue = value[propKey]

      if (propValue !== undefined) {
        transformed[propKey] = this.transformFieldValue(
          propValue,
          propDef.type,
          propDef.options
        )
      }
    }

    return transformed
  }

  private transformFieldValue(
    value: any,
    type: string,
    options: any = {}
  ): any {
    if (value === undefined || value === null) return value

    switch (type) {
      case 'date':
        return value instanceof Date ? value.toISOString() : value
      case 'dateOnly':
        if (value instanceof Date) {
          return value.toISOString().split('T')[0]
        }
        if (typeof value === 'string' && value.includes('T')) {
          return value.split('T')[0]
        }
        return value
      case 'string':
      case 'keyword':
        let stringValue = String(value)
        if (options.trim) stringValue = stringValue.trim()
        if (options.lowerCase) stringValue = stringValue.toLowerCase()
        if (options.upperCase) stringValue = stringValue.toUpperCase()
        return stringValue
      case 'number':
        return Number(value)
      case 'boolean':
        return Boolean(value)
      case 'stringArray':
        return Array.isArray(value) ? value.map(String) : []
      case 'object':
        if (options.properties) {
          return this.transformObjectValue(value, options.properties)
        }
        return value
      case 'objectArray':
        if (Array.isArray(value) && options.properties) {
          return value.map((item) =>
            this.transformObjectValue(item, options.properties)
          )
        }
        return Array.isArray(value) ? value : []
      case 'stringMap':
        return stringifyMapLeaves(value)
      case 'geoPoint':
        return { lat: Number(value.lat), lon: Number(value.lon) }
      default:
        return value
    }
  }

  public toString(): string {
    return JSON.stringify(this.toJSON())
  }

  public update(data: Record<string, any>): this {
    const fieldMetadata = getFieldMetadata(this.constructor.prototype)
    const validFields = new Set(fieldMetadata.map((field) => field.propertyKey))

    for (const [key, value] of Object.entries(data)) {
      if (validFields.has(key)) {
        ;(this as any)[key] = value
      }
    }

    return this
  }

  public toSearch(): Record<string, any> {
    const fieldMetadata = getFieldMetadata(this.constructor.prototype)
    const storage = (this as any)[PRIVATE_STORAGE] || {}
    const doc: Record<string, any> = {}

    for (const field of fieldMetadata) {
      let value = storage[field.propertyKey] ?? (this as any)[field.propertyKey]
      const options = field.options || {}

      if (value !== undefined) {
        value = this.transformFieldValue(value, field.type, options)

        if (options.transform) {
          value = options.transform(value)
        }

        doc[field.propertyKey] = value
      }
    }

    doc._model = this.constructor.name

    return doc
  }
}
