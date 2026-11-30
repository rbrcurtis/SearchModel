import { search } from '../core/SearchService';
import { resolveIndexName } from '../core/indexName';
async function processConcurrently(items, concurrency, processor) {
    const queue = [...items];
    const running = [];
    while (queue.length > 0 || running.length > 0) {
        while (running.length < concurrency && queue.length > 0) {
            const item = queue.shift();
            const promise = processor(item).then(() => {
                const idx = running.indexOf(promise);
                if (idx !== -1)
                    running.splice(idx, 1);
            });
            running.push(promise);
        }
        if (running.length > 0) {
            await Promise.race(running);
        }
    }
}
export async function walkIndex(ModelClass, terms, callback, options = {}) {
    const { concurrency = 10 } = options;
    const indexName = resolveIndexName(ModelClass.indexName);
    const size = 100;
    let lastId = null;
    while (true) {
        const queryTerms = lastId ? [...terms, `id:{${lastId} TO *}`] : terms;
        const results = await search.query(indexName, queryTerms, {
            limit: size,
            sort: 'id.keyword',
        });
        if (results.hits.length === 0) {
            break;
        }
        const instances = results.hits.map((hit) => ModelClass.fromJSON(hit));
        lastId = instances[instances.length - 1].id;
        await processConcurrently(instances, concurrency, callback);
        if (results.hits.length < size) {
            break;
        }
    }
}
//# sourceMappingURL=walkIndex.js.map