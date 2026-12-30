import { createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Turns an id into a stand-in that is always the same for that id and cannot be turned back. */
export type Alias = (prefix: string, value: string) => string

const KEY_BYTES = 32

/** A session key names the chat it belongs to, except the key of the main session and of a sub-agent. */
const SESSION_KEY = /\bagent:[^\s:"'`]+:(?!main\b|subagent:)[^\s"'`,;|<>()[\]{}\\]+/g

/** Puts the stand-ins into a text: for each session key in it, and for the ids that a run is known to have. */
export function mask(text: string, alias: Alias, ids: ReadonlyMap<string, string>): string {
  let masked = text.replace(SESSION_KEY, (key) => alias('chat', key))
  for (const [id, standIn] of ids) masked = masked.replaceAll(id, standIn)
  return masked
}

/**
 * A chat id is often a phone number, and a plain hash of a phone number is found by trying them all.
 * So the hash is keyed, and the key stays in OpenClaw's state folder.
 */
export function createAlias(stateDir: string, warn: (line: string) => void): Alias {
  const key = readKey(stateDir, warn)
  return (prefix, value) => `${prefix}_${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`
}

function readKey(stateDir: string, warn: (line: string) => void): Buffer {
  const folder = join(stateDir, 'mcpd')
  const file = join(folder, 'alias.key')
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    try {
      writeFileSync(file, randomBytes(KEY_BYTES), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const key = readFileSync(file)
    if (key.length === KEY_BYTES) return key
    throw new Error(`${file} must hold ${KEY_BYTES} bytes. Delete it, and the plugin makes a new one`)
  } catch (error) {
    warn(
      `chats and users get new stand-ins after a restart: ${error instanceof Error ? error.message : String(error)}`,
    )
    return randomBytes(KEY_BYTES)
  }
}
