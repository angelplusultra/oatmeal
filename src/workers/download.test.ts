import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { downloadFiles } from './download'

const body = randomBytes(256 * 1024)
const sha256 = createHash('sha256').update(body).digest('hex')

let dir: string
let server: http.Server
let url: string
/** Ranges the server was asked for, in order ("" for a plain request). */
let requests: string[]
/** Cut the connection after this many bytes on the first request only. */
let dropFirstAfter: number | null

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oatmeal-download-'))
  requests = []
  dropFirstAfter = null
  server = http.createServer((req, res) => {
    if (req.url !== '/file') {
      res.writeHead(404).end()
      return
    }
    const range = req.headers.range ?? ''
    requests.push(range)
    const start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0)
    res.writeHead(range ? 206 : 200, { 'Content-Length': body.length - start })
    if (requests.length === 1 && dropFirstAfter !== null) {
      // Give the client time to read what was sent: destroying at once sends a reset, which can discard it.
      res.write(body.subarray(start, dropFirstAfter), () => setTimeout(() => res.destroy(), 100))
      return
    }
    res.end(body.subarray(start))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await new Promise((r) => server.close(r))
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('downloadFiles', () => {
  it('downloads and checks a file', async () => {
    const dest = path.join(dir, 'model.onnx')
    await downloadFiles([{ url: `${url}/file`, dest, size: body.length, sha256 }], () => {})
    expect(fs.readFileSync(dest).equals(body)).toBe(true)
    expect(fs.existsSync(`${dest}.part`)).toBe(false)
  })

  it('resumes after the connection drops', async () => {
    dropFirstAfter = 100_000
    const dest = path.join(dir, 'model.onnx')
    await downloadFiles([{ url: `${url}/file`, dest, size: body.length, sha256 }], () => {})
    expect(fs.readFileSync(dest).equals(body)).toBe(true)
    expect(requests[0]).toBe('')
    expect(requests[1]).toBe('bytes=100000-')
  }, 15_000)

  it('picks up a .part file left by an earlier run', async () => {
    const dest = path.join(dir, 'model.onnx')
    fs.writeFileSync(`${dest}.part`, body.subarray(0, 1000))
    await downloadFiles([{ url: `${url}/file`, dest, size: body.length, sha256 }], () => {})
    expect(requests).toEqual(['bytes=1000-'])
    expect(fs.readFileSync(dest).equals(body)).toBe(true)
  })

  it('rejects a file whose checksum does not match, and leaves nothing behind', async () => {
    const dest = path.join(dir, 'model.onnx')
    const wrong = createHash('sha256').update('other').digest('hex')
    await expect(
      downloadFiles([{ url: `${url}/file`, dest, size: body.length, sha256: wrong }], () => {}),
    ).rejects.toThrow(/checksum/)
    expect(fs.existsSync(dest)).toBe(false)
    expect(fs.existsSync(`${dest}.part`)).toBe(false)
  })

  it('does not retry a missing file', async () => {
    const dest = path.join(dir, 'model.onnx')
    await expect(downloadFiles([{ url: `${url}/missing`, dest }], () => {})).rejects.toThrow(/HTTP 404/)
  })
})
