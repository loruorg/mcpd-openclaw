import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const OPENCLAW = join(ROOT, 'node_modules/.bin/openclaw')
const TOKEN = 'test-token'

export interface Result {
  code: number
  output: string
}

function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeout = 120_000,
): Promise<Result> {
  return new Promise((done) => {
    execFile(command, args, { env, cwd, timeout, maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      done({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        output: `${stdout}${stderr}`,
      })
    })
  })
}

async function must(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<string> {
  const { code, output } = await run(command, args, env, cwd)
  if (code !== 0) throw new Error(`${command} ${args.join(' ')} ended with ${code}:\n${output}`)
  return output
}

/** The package as npm would publish it. */
export async function pack(): Promise<{ file: string; remove: () => void }> {
  const folder = mkdtempSync(join(tmpdir(), 'openclaw-mcpd-pack-'))
  const output = await must('npm', ['pack', '--silent', '--pack-destination', folder], process.env, ROOT)
  return {
    file: join(folder, output.trim().split('\n').at(-1) ?? ''),
    remove: () => rmSync(folder, { recursive: true }),
  }
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer()
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => done(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

export interface HomeOptions {
  plugin: string
  model: string
  config: Record<string, unknown>
  openclaw?: Record<string, unknown>
}

/** An OpenClaw of its own: home folder, config, workspace, and the plugin installed as a user does it. */
export class Home {
  readonly folder = mkdtempSync(join(tmpdir(), 'openclaw-mcpd-'))
  readonly log = join(this.folder, 'gateway.log')
  #env: NodeJS.ProcessEnv = {}
  #port = 0
  #gateway: ChildProcess | undefined

  static async create({ plugin, model, config, openclaw }: HomeOptions): Promise<Home> {
    const home = new Home()
    home.#port = await freePort()
    const workspace = join(home.folder, 'workspace')
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'a.txt'), 'alpha\n')
    writeFileSync(join(workspace, 'b.txt'), 'beta\n')
    const file = join(home.folder, 'openclaw.json')
    const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
    const one = { input: ['text'], contextWindow: 200_000, maxTokens: 4096, cost }
    const settings = {
      gateway: { mode: 'local', port: home.#port, bind: 'loopback', auth: { mode: 'token', token: TOKEN } },
      agents: {
        defaults: {
          workspace,
          skipBootstrap: true,
          model: { primary: 'stub/stub-large', fallbacks: ['stub/stub-small'] },
        },
      },
      models: {
        mode: 'merge',
        providers: {
          stub: {
            baseUrl: `${model}/v1`,
            apiKey: 'stub',
            api: 'openai-completions',
            models: [
              { id: 'stub-large', name: 'Stub large', ...one },
              { id: 'stub-small', name: 'Stub small', ...one },
            ],
          },
        },
      },
      ...openclaw,
    }
    writeFileSync(file, JSON.stringify(settings))
    const { MCPD_ENDPOINT: _endpoint, MCPD_API_KEY: _key, MCPD_PROJECT: _project, ...inherited } = process.env
    home.#env = {
      ...inherited,
      HOME: home.folder,
      npm_config_cache: process.env.npm_config_cache ?? join(process.env.HOME ?? '', '.npm'),
      npm_config_prefer_offline: 'true',
      OPENCLAW_STATE_DIR: join(home.folder, 'state'),
      OPENCLAW_CONFIG_PATH: file,
      OPENCLAW_GATEWAY_TOKEN: TOKEN,
      OPENCLAW_DISABLE_BONJOUR: '1',
      NO_COLOR: '1',
    }
    await home.#must('plugins', 'install', `npm-pack:${plugin}`, '--force', '--accept-capabilities')
    const installed = JSON.parse(readFileSync(file, 'utf8')) as { plugins: { entries: { mcpd: object } } }
    Object.assign(installed.plugins.entries.mcpd, { config })
    writeFileSync(file, JSON.stringify(installed))
    return home
  }

  #must(...args: string[]): Promise<string> {
    return must(OPENCLAW, args, this.#env, this.folder)
  }

  /** One turn, through the Gateway or, with `--local`, in the process of the command. */
  agent(session: string, message: string, ...more: string[]): Promise<Result> {
    const args = ['agent', '--agent', 'main', '--session-key', session, '--message', message, ...more]
    return run(OPENCLAW, args, this.#env, this.folder)
  }

  call(method: string, params: Record<string, unknown>): Promise<string> {
    const url = `ws://127.0.0.1:${this.#port}`
    return this.#must(
      'gateway',
      'call',
      method,
      '--token',
      TOKEN,
      '--url',
      url,
      '--params',
      JSON.stringify(params),
    )
  }

  async start(): Promise<void> {
    const gateway = spawn(OPENCLAW, ['gateway', 'run', '--port', String(this.#port)], {
      env: this.#env,
      cwd: this.folder,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.#gateway = gateway
    const log = createWriteStream(this.log)
    gateway.stdout?.pipe(log)
    gateway.stderr?.pipe(log)
    for (let n = 0; n < 480; n++) {
      const ready = await fetch(`http://127.0.0.1:${this.#port}/readyz`).catch(() => undefined)
      if (ready?.ok) return
      if (gateway.exitCode !== null) break
      await new Promise((done) => setTimeout(done, 250))
    }
    throw new Error(`the Gateway did not start:\n${readFileSync(this.log, 'utf8').slice(-4000)}`)
  }

  async stop(): Promise<void> {
    const gateway = this.#gateway
    this.#gateway = undefined
    if (!gateway || gateway.exitCode !== null) return
    const gone = new Promise((done) => gateway.once('exit', done))
    gateway.kill('SIGTERM')
    await gone
  }

  /** What the plugin wrote to the log of the Gateway. */
  warnings(): string[] {
    return readFileSync(this.log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('[plugins] mcpd: '))
  }

  async remove(): Promise<void> {
    await this.stop()
    rmSync(this.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

export async function until<T>(
  find: () => T | undefined | false,
  what: string,
  timeout = 120_000,
): Promise<T> {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const found = find()
    if (found) return found
    await new Promise((done) => setTimeout(done, 100))
  }
  throw new Error(`waited ${timeout / 1000} s for ${what}`)
}
