"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.search = exports.VersionConflictError = exports.SearchError = void 0;
require("dotenv/config");
const logging_1 = require("../utils/logging");
const indexName_1 = require("./indexName");
const encodeDocumentId_1 = require("../utils/encodeDocumentId");
const signature_v4_1 = require("@smithy/signature-v4");
const sha256_js_1 = require("@aws-crypto/sha256-js");
const credential_provider_node_1 = require("@aws-sdk/credential-provider-node");
class SearchError extends Error {
    constructor(message, statusCode, response) {
        super(message);
        this.statusCode = statusCode;
        this.response = response;
        this.name = 'SearchError';
    }
}
exports.SearchError = SearchError;
class VersionConflictError extends SearchError {
    constructor(message, currentVersion, attemptedVersion) {
        super(message, 409);
        this.currentVersion = currentVersion;
        this.attemptedVersion = attemptedVersion;
        this.name = 'VersionConflictError';
    }
}
exports.VersionConflictError = VersionConflictError;
class SearchService {
    getConfig() {
        if (!this.config) {
            if (!process.env.ELASTICSEARCH_URL) {
                throw new Error('ELASTICSEARCH_URL environment variable is required');
            }
            this.config = {
                baseUrl: process.env.ELASTICSEARCH_URL,
                maxRetries: 3,
                baseDelayMs: 1000,
                maxDelayMs: 30000,
            };
        }
        return this.config;
    }
    getSigningConfig() {
        if (this.signingConfig === undefined) {
            const service = process.env.ELASTICSEARCH_AWS_SERVICE;
            if (!service) {
                this.signingConfig = null;
            }
            else {
                const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
                if (!region) {
                    throw new Error('AWS_REGION environment variable is required when ELASTICSEARCH_AWS_SERVICE is set');
                }
                this.signingConfig = { service, region };
            }
        }
        return this.signingConfig;
    }
    async signedFetch(url, options) {
        const username = process.env.ELASTICSEARCH_USERNAME;
        const password = process.env.ELASTICSEARCH_PASSWORD;
        if (Boolean(username) !== Boolean(password)) {
            throw new SearchError('ELASTICSEARCH_USERNAME and ELASTICSEARCH_PASSWORD must both be set for basic auth');
        }
        const signingConfig = this.getSigningConfig();
        if (username && signingConfig) {
            throw new SearchError('Set either ELASTICSEARCH_USERNAME/ELASTICSEARCH_PASSWORD or ELASTICSEARCH_AWS_SERVICE, not both');
        }
        if (username) {
            return fetch(url, {
                ...options,
                headers: {
                    ...(options.headers ?? {}),
                    Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
                },
            });
        }
        if (!signingConfig) {
            return fetch(url, options);
        }
        const parsed = new URL(url);
        const signer = new signature_v4_1.SignatureV4({
            service: signingConfig.service,
            region: signingConfig.region,
            credentials: (0, credential_provider_node_1.defaultProvider)(),
            sha256: sha256_js_1.Sha256,
        });
        const headers = {
            ...(options.headers ?? {}),
            host: parsed.host,
        };
        const signed = await signer.sign({
            method: (options.method ?? 'GET').toUpperCase(),
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port ? Number(parsed.port) : undefined,
            path: parsed.pathname,
            query: Object.fromEntries(parsed.searchParams.entries()),
            headers,
            body: options.body,
        });
        return fetch(url, { ...options, headers: signed.headers });
    }
    _resetConfig() {
        this.config = undefined;
        this.signingConfig = undefined;
    }
    async delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
    calculateDelay({ attempt, baseDelayMs, maxDelayMs, }) {
        const exponentialDelay = baseDelayMs * Math.pow(2, attempt - 1);
        const jitter = Math.random() * 0.1 * exponentialDelay;
        return Math.min(exponentialDelay + jitter, maxDelayMs);
    }
    async executeRequest(method, path, data, attempt = 1) {
        const config = this.getConfig();
        const url = `${config.baseUrl}${path.startsWith('/') ? '' : '/'}${path}`;
        const options = {
            method: method.toUpperCase(),
            headers: {
                'Content-Type': 'application/json',
            },
        };
        if (data && !['GET', 'HEAD'].includes(method.toUpperCase())) {
            options.body = JSON.stringify(data);
        }
        (0, logging_1.debug)('elasticsearch', `[search.executeRequest] Making HTTP request`, {
            url,
            method,
            body: options.body,
            headers: options.headers,
        });
        try {
            const response = await this.signedFetch(url, options);
            (0, logging_1.debug)('elasticsearch', `[search.executeRequest] Got HTTP response`, {
                status: response.status,
                statusText: response.statusText,
                ok: response.ok,
            });
            if (response.status === 429 && attempt <= config.maxRetries) {
                const delayMs = this.calculateDelay({
                    attempt,
                    maxRetries: config.maxRetries,
                    baseDelayMs: config.baseDelayMs,
                    maxDelayMs: config.maxDelayMs,
                });
                (0, logging_1.logWarn)(`Rate limited (429). Retrying in ${delayMs}ms... (attempt ${attempt}/${config.maxRetries})`);
                await this.delay(delayMs);
                return this.executeRequest(method, path, data, attempt + 1);
            }
            if (!response.ok) {
                const errorBody = await response.text();
                if (response.status === 409) {
                    let currentVersion;
                    let attemptedVersion;
                    try {
                        const errorData = JSON.parse(errorBody);
                        const error = errorData.error;
                        if (error && error.reason) {
                            const versionMatch = error.reason.match(/current version \[(\d+)\].*version \[(\d+)\]/);
                            if (versionMatch) {
                                currentVersion = parseInt(versionMatch[1], 10);
                                attemptedVersion = parseInt(versionMatch[2], 10);
                            }
                        }
                    }
                    catch {
                    }
                    throw new VersionConflictError('Document version conflict: another process has modified this document', currentVersion, attemptedVersion);
                }
                const isExpectedError = response.status === 404 ||
                    (response.status === 400 &&
                        errorBody.includes('resource_already_exists_exception'));
                if (isExpectedError) {
                    (0, logging_1.log)('Elasticsearch expected response:', {
                        status: `${response.status} ${response.statusText}`,
                        url,
                        method,
                        responsePreview: errorBody.substring(0, 200),
                    });
                }
                else {
                    (0, logging_1.logError)('Elasticsearch Error Details:', {
                        status: `${response.status} ${response.statusText}`,
                        url,
                        method,
                        response: errorBody,
                        requestBody: data && !['GET', 'HEAD'].includes(method.toUpperCase())
                            ? JSON.stringify(data, null, 2)
                            : undefined,
                    });
                }
                throw new SearchError(`Search request failed: ${response.status} ${response.statusText}`, response.status, errorBody);
            }
            return await response.json();
        }
        catch (error) {
            if (error instanceof SearchError) {
                throw error;
            }
            if (attempt <= config.maxRetries) {
                const delayMs = this.calculateDelay({
                    attempt,
                    maxRetries: config.maxRetries,
                    baseDelayMs: config.baseDelayMs,
                    maxDelayMs: config.maxDelayMs,
                });
                (0, logging_1.logWarn)(`Request failed: ${error}. Retrying in ${delayMs}ms... (attempt ${attempt}/${config.maxRetries})`);
                await this.delay(delayMs);
                return this.executeRequest(method, path, data, attempt + 1);
            }
            throw new SearchError(`Search request failed after ${config.maxRetries} retries: ${error}`, undefined, error);
        }
    }
    async searchRequest(method, path, data) {
        return this.executeRequest(method, path, data);
    }
    async query(ModelClass, terms, options = {}) {
        let indexName;
        let isModelClass = false;
        if (typeof ModelClass === 'string') {
            indexName = ModelClass;
        }
        else {
            isModelClass = true;
            if (!ModelClass.indexName) {
                throw new SearchError(`IndexName not defined for ${ModelClass.name}`);
            }
            indexName = (0, indexName_1.resolveIndexName)(ModelClass.indexName);
        }
        const { limit = 1000, sort, page } = options;
        const searchBody = {
            query: {
                bool: {
                    must: terms.map((term) => ({
                        query_string: {
                            query: term,
                            default_operator: 'AND',
                        },
                    })),
                },
            },
            size: limit,
        };
        if (sort) {
            if (Array.isArray(sort)) {
                searchBody.sort = sort;
            }
            else {
                let fieldName = sort;
                let sortOrder = 'asc';
                if (sort.includes(':')) {
                    const [field, order] = sort.split(':');
                    fieldName = field;
                    sortOrder = order === 'desc' ? 'desc' : 'asc';
                }
                searchBody.sort = [{ [fieldName]: { order: sortOrder } }];
            }
        }
        if (page && page > 1) {
            searchBody.from = (page - 1) * limit;
        }
        try {
            const response = await this.searchRequest('POST', `/${indexName}/_search`, searchBody);
            (0, logging_1.debug)('elasticsearch', 'query response', response);
            const total = response.hits?.total?.value ?? response.hits?.total ?? 0;
            (0, logging_1.debug)('elasticsearch', 'total', total);
            if (isModelClass) {
                const hits = response.hits?.hits?.map((hit) => ModelClass.fromJSON({
                    id: hit._id,
                    ...hit._source,
                })) || [];
                return { hits, total };
            }
            else {
                const hits = response.hits?.hits?.map((hit) => hit._source) || [];
                return { hits, total };
            }
        }
        catch (error) {
            if (error instanceof SearchError && error.statusCode === 404) {
                (0, logging_1.debug)('search', `Index ${indexName} not found (404), returning empty results`);
                return { hits: [], total: 0 };
            }
            throw error;
        }
    }
    async getById(ModelClass, id) {
        if (!ModelClass.indexName) {
            throw new SearchError(`IndexName not defined for ${ModelClass.name}`);
        }
        const indexName = (0, indexName_1.resolveIndexName)(ModelClass.indexName);
        try {
            const response = await this.searchRequest('GET', `/${indexName}/_doc/${(0, encodeDocumentId_1.encodeDocumentId)(id)}`);
            if (response.found) {
                return ModelClass.fromJSON({
                    id: response._id,
                    ...response._source,
                    version: response._version ?? response._source?.version,
                });
            }
            return null;
        }
        catch (error) {
            if (error instanceof SearchError && error.statusCode === 404) {
                (0, logging_1.debug)('search', `Document ${id} not found in index ${indexName} (404), returning null`);
                return null;
            }
            throw error;
        }
    }
}
exports.search = new SearchService();
//# sourceMappingURL=SearchService.js.map