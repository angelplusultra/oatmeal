import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export interface DownloadFile {
  url: string
  dest: string
  size?: number | null
  /** Hex SHA-256 to check the download against. */
  sha256?: string
}

/** Attempts per file. A failed attempt resumes from what's already on disk, so retries are cheap. */
const ATTEMPTS = 5
/** Give up on a connection that sends nothing for this long, and retry. */
const STALL_MS = 60_000

/**
 * Downloads files to disk (via a `.part` file, renamed on success), skipping files that already exist
 * with the expected size. A dropped or stalled connection is retried, resuming the `.part` file with an
 * HTTP Range request, and so does the next call after a failure. Files with a `sha256` are checked before
 * they're kept. Reports cumulative progress across the whole set.
 */
export async function downloadFiles(
  files: DownloadFile[],
  onProgress: (p: { file: string; loaded: number; total: number | null }) => void,
): Promise<void> {
  const total = files.every((f) => typeof f.size === 'number') ? files.reduce((s, f) => s + (f.size ?? 0), 0) : null
  let completed = 0
  let lastReport = 0
  for (const file of files) {
    const name = path.basename(file.dest)
    if (isComplete(file)) {
      completed += file.size ?? fs.statSync(file.dest).size
      continue
    }
    fs.mkdirSync(path.dirname(file.dest), { recursive: true })
    const part = `${file.dest}.part`
    for (let attempt = 1; ; attempt++) {
      try {
        await fetchToPart(file, part, (loaded) => {
          const now = Date.now()
          if (now - lastReport > 200) {
            lastReport = now
            onProgress({ file: name, loaded: completed + loaded, total })
          }
        })
        break
      } catch (error) {
        if (error instanceof FatalDownloadError || attempt >= ATTEMPTS) {
          throw new Error(`Download failed for ${name}: ${error instanceof Error ? error.message : error}`)
        }
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt))
      }
    }
    const size = fs.statSync(part).size
    if (typeof file.size === 'number' && size !== file.size) {
      fs.rmSync(part, { force: true })
      throw new Error(`Download of ${name} was incomplete`)
    }
    if (file.sha256 && (await sha256(part)) !== file.sha256) {
      fs.rmSync(part, { force: true })
      throw new Error(`Download of ${name} is corrupt (checksum mismatch)`)
    }
    fs.renameSync(part, file.dest)
    completed += size
    onProgress({ file: name, loaded: completed, total })
  }
}

/** An error retrying won't fix (the server refused the file). */
class FatalDownloadError extends Error {}

/** Fetches the rest of `file` into `part`, resuming after whatever `part` already holds. */
async function fetchToPart(file: DownloadFile, part: string, onLoaded: (bytes: number) => void): Promise<void> {
  let have = fs.existsSync(part) ? fs.statSync(part).size : 0
  if (typeof file.size === 'number') {
    if (have === file.size) return
    if (have > file.size) {
      fs.rmSync(part)
      have = 0
    }
  }
  const abort = new AbortController()
  let stall = setTimeout(() => abort.abort(new Error('the connection stalled')), STALL_MS)
  try {
    const res = await fetch(file.url, {
      headers: have ? { Range: `bytes=${have}-` } : {},
      signal: abort.signal,
    })
    if (!res.ok || !res.body) {
      const message = `HTTP ${res.status}`
      // Client errors won't change on a retry; server errors and rate limits might.
      throw res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
        ? new FatalDownloadError(message)
        : new Error(message)
    }
    // A server that ignores Range sends the whole file again: start over.
    const append = have > 0 && res.status === 206
    let loaded = append ? have : 0
    const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>)
    body.on('data', (chunk: Buffer) => {
      loaded += chunk.length
      clearTimeout(stall)
      stall = setTimeout(() => abort.abort(new Error('the connection stalled')), STALL_MS)
      onLoaded(loaded)
    })
    await pipeline(body, fs.createWriteStream(part, { flags: append ? 'a' : 'w' }))
  } finally {
    clearTimeout(stall)
  }
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

export function isComplete(file: DownloadFile): boolean {
  if (!fs.existsSync(file.dest)) return false
  return typeof file.size !== 'number' || fs.statSync(file.dest).size === file.size
}
