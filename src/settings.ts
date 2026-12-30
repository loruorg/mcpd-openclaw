/** The plugin's config, as `plugins.entries.mcpd.config` holds it. Each field wins over its variable. */
export interface Settings {
  /** Where mcpd is. `MCPD_ENDPOINT`, or http://localhost:4317. */
  endpoint?: string
  /** An ingest key. `MCPD_API_KEY`. */
  apiKey?: string
  /** The mcpd project. `MCPD_PROJECT`, or `default`. */
  project?: string
  /** `false` leaves prompts, answers and tool data out. `MCPD_CAPTURE_PAYLOADS`. */
  content: boolean
}

/** OpenClaw has checked the config against the schema of the manifest before the plugin sees it. */
export function readSettings(
  config: Record<string, unknown> | undefined,
  env: Record<string, string | undefined>,
): Settings {
  const text = (name: 'endpoint' | 'apiKey' | 'project', variable: string) => {
    const value = config?.[name]
    const chosen = (typeof value === 'string' ? value.trim() : '') || env[variable]?.trim()
    return chosen ? { [name]: chosen } : {}
  }
  const content = config?.content
  return {
    ...text('endpoint', 'MCPD_ENDPOINT'),
    ...text('apiKey', 'MCPD_API_KEY'),
    ...text('project', 'MCPD_PROJECT'),
    content:
      typeof content === 'boolean'
        ? content
        : !/^(0|false|no|off)$/i.test(env.MCPD_CAPTURE_PAYLOADS?.trim() ?? ''),
  }
}
