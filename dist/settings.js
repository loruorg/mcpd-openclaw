/** OpenClaw has checked the config against the schema of the manifest before the plugin sees it. */
export function readSettings(config, env) {
    const text = (name, variable) => {
        const value = config?.[name];
        const chosen = (typeof value === 'string' ? value.trim() : '') || env[variable]?.trim();
        return chosen ? { [name]: chosen } : {};
    };
    const content = config?.content;
    return {
        ...text('endpoint', 'MCPD_ENDPOINT'),
        ...text('apiKey', 'MCPD_API_KEY'),
        ...text('project', 'MCPD_PROJECT'),
        content: typeof content === 'boolean'
            ? content
            : !/^(0|false|no|off)$/i.test(env.MCPD_CAPTURE_PAYLOADS?.trim() ?? ''),
    };
}
