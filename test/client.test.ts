import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connect } from '../src/client.ts'
import { createAlias } from '../src/identity.ts'
import { readSettings } from '../src/settings.ts'
import { costOf, usageOf } from '../src/usage.ts'

const span = (n: number) => ({
  traceId: 'a'.repeat(32),
  spanId: n.toString(16).padStart(16, '0'),
  kind: 'agent_run' as const,
  name: 'openclaw',
  status: 'ok' as const,
  startTime: '2027-01-05T10:00:00.000Z',
  receivedAt: '2027-01-05T10:00:00.000Z',
  isRoot: true,
  isEvent: false,
  correlation: { project: 'default' },
})

async function against(listener: RequestListener, run: (endpoint: string) => Promise<void>): Promise<void> {
  const server = createServer(listener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('the config wins over the environment', () => {
  const env = { MCPD_ENDPOINT: 'http://env', MCPD_API_KEY: 'env', MCPD_CAPTURE_PAYLOADS: 'false' }
  assert.deepEqual(readSettings({ endpoint: 'http://config', content: true }, env), {
    endpoint: 'http://config',
    apiKey: 'env',
    content: true,
  })
  assert.deepEqual(readSettings(undefined, env), { endpoint: 'http://env', apiKey: 'env', content: false })
  assert.deepEqual(readSettings({ endpoint: ' ' }, {}), { content: true })
})

test('a wrong key gives one line that names the setting', async () => {
  const lines: string[] = []
  await against(
    (_request, response) => response.writeHead(401).end('{}'),
    async (endpoint) => {
      const { client, close } = connect({ endpoint, apiKey: 'wrong', content: true }, '1', (line) =>
        lines.push(line),
      )
      for (let n = 1; n <= 20; n++) client.record(span(n))
      await close()
    },
  )
  assert.equal(lines.length, 1)
  assert.match(lines[0] ?? '', /refused the key.*plugins\.entries\.mcpd\.config\.apiKey/)
})

test('a daemon that never answers does not hold OpenClaw back', async () => {
  const lines: string[] = []
  await against(
    () => {},
    async (endpoint) => {
      const { client, close } = connect({ endpoint, content: true }, '1', (line) => lines.push(line))
      client.record(span(1))
      const before = performance.now()
      await close()
      assert.ok(performance.now() - before < 3_500)
    },
  )
})

test('a daemon that is down gives one line', async () => {
  const lines: string[] = []
  const { client, close } = connect({ endpoint: 'http://127.0.0.1:1', content: true }, '1', (line) =>
    lines.push(line),
  )
  for (let n = 1; n <= 20; n++) client.record(span(n))
  await close()
  assert.equal(lines.length, 1)
  assert.match(lines[0] ?? '', /no answer from http:\/\/127\.0\.0\.1:1/)
})

test('a stand-in is stable, and its key is private to the user', () => {
  const folder = mkdtempSync(join(tmpdir(), 'openclaw-mcpd-'))
  const lines: string[] = []
  const warn = (line: string) => lines.push(line)
  try {
    const first = createAlias(folder, warn)('user', '+15550100')
    assert.match(first, /^user_[0-9a-f]{16}$/)
    assert.equal(createAlias(folder, warn)('user', '+15550100'), first)
    const key = join(folder, 'mcpd', 'alias.key')
    assert.equal(statSync(key).mode & 0o077, 0)
    assert.equal(readFileSync(key).length, 32)
    assert.deepEqual(lines, [])
    writeFileSync(key, 'short')
    assert.notEqual(createAlias(folder, warn)('user', '+15550100'), first)
    assert.equal(lines.length, 1)
  } finally {
    rmSync(folder, { recursive: true })
  }
})

test('no tokens and no price are not zero', () => {
  assert.equal(usageOf({ input: 0, output: 0 }), undefined)
  assert.equal(usageOf(undefined), undefined)
  assert.equal(costOf({ cost: { total: 0 } }), undefined)
  assert.equal(costOf({}), undefined)
})
