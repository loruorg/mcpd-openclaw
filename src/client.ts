import { Mcpd } from 'mcpd-sdk'
import type { Settings } from './settings.ts'

/** How long OpenClaw may wait for the last spans when it stops or reloads the plugin. */
const EXIT_LIMIT_MS = 3_000

export interface Connection {
  client: Mcpd
  close: () => Promise<void>
}

export function connect(settings: Settings, version: string, warn: (line: string) => void): Connection {
  const { endpoint, apiKey, project, content } = settings
  let reported: number | undefined
  const client: Mcpd = new Mcpd({
    ...(endpoint ? { endpoint } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(project ? { project } : {}),
    capturePayloads: content,
    serviceName: 'openclaw',
    serviceVersion: version,
    // A batch is compressed on the thread that serves the Gateway, so it has to stay small.
    batchSize: 8,
    maxQueue: 1_000,
    timeoutMs: 5_000,
    flushIntervalMs: 1_000,
    flushOnExit: false,
    onError: (message, error) => {
      // One line for each outage. The next one is due when something was stored in between.
      const { exported } = client.stats()
      if (reported === exported) return
      reported = exported
      warn(error === undefined ? message : `runs are not recorded: ${reason(error, client.endpoint)}`)
    },
  })
  return {
    client,
    close: async () => {
      await client.shutdown({ timeoutMs: EXIT_LIMIT_MS })
    },
  }
}

function reason(error: unknown, endpoint: string): string {
  const status = (error as { status?: unknown } | undefined)?.status
  if (status === 401 || status === 403)
    return `${endpoint} refused the key. Set plugins.entries.mcpd.config.apiKey to an ingest key of the project.`
  if (typeof status === 'number')
    return `${endpoint} answered ${status}. ${error instanceof Error ? error.message : String(error)}`
  return `no answer from ${endpoint}. Start mcpd, or set plugins.entries.mcpd.config.endpoint to its address.`
}
