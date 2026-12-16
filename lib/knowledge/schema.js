/**
 * Schemastery 适配层。
 *
 * 正式运行时使用插件依赖里的 @deepseek-ai/schemastery（DSH 设置页需要它生成的 schema，
 * 才能把 Config 暴露为可编辑的命名空间）。只在依赖确实不可用时退回最小实现，
 * 覆盖 default / min / max / role / volatile / union / object 以及 Standard Schema 验证。
 */
let Schema;
try {
    Schema = (await import('@deepseek-ai/schemastery')).default;
}
catch {
    Schema = createFallbackSchema();
}
export default Schema;

function createFallbackSchema() {
    const node = (type) => {
        const field = {
            type,
            defaultValue: undefined,
            default(value) { field.defaultValue = value; return field; },
        };
        field.volatile = field.min = field.max = field.role = () => field;
        return field;
    };
    return {
        boolean: () => node('boolean'),
        string: () => node('string'),
        number: () => node('number'),
        union: () => node('union'),
        object(shape) {
            const build = (input = {}) => {
                const value = { ...input };
                for (const [key, field] of Object.entries(shape)) {
                    if (!(key in value) && field.defaultValue !== undefined)
                        value[key] = field.defaultValue;
                }
                return value;
            };
            build.meta = { kind: 'object' };
            // Cordis 4 validates every plugin Config through Standard Schema (`config['~standard'].validate`).
            // The fallback must expose the same interface or DSH refuses to activate the plugin.
            build['~standard'] = {
                version: 1,
                vendor: 'dsh-wechat-kb-fallback',
                validate(input) {
                    if (input == null)
                        input = {};
                    if (typeof input !== 'object' || Array.isArray(input))
                        return { issues: [{ message: 'config must be an object' }] };
                    return { value: build(input) };
                },
            };
            return build;
        },
    };
}
