/** Run bounded workers and return results in input order. */
export async function mapConcurrent(items, limit, visit) {
    let cursor = 0;
    const results = new Array(items.length);
    await Promise.all(Array.from({ length: Math.min(items.length, limit) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            results[index] = await visit(items[index], index);
        }
    }));
    return results;
}
