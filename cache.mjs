// Keeps each of Six's results as its own entry in GitHub's cache, which deletes
// the entries that nobody uses. Six asks this server, on this machine only, for
// one action at a time. main.mjs starts it, and post.mjs waits for its uploads.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs'
import { mkdir, open, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'

// Change this if the meaning of an entry changes. Six's keys cover its own changes.
const version = createHash('sha256').update('setup-six result v1').digest('hex')
// GitHub takes 200 new entries a minute from a repository, which other jobs share.
const minute = 60_000
const perMinute = 180
// Six first asks for this much of a result, which says what its files are. The
// index is one entry that holds these starts, so that a run need not look up
// every result: GitHub limits the lookups of a repository.
const head = 64 * 1024
// GitHub deletes what no run looks up, so each result is looked up once a day.
const fresh = 24 * 60 * 60_000
// A new index is worth its space once a run had to look up this many results.
const worthwhile = 100

class Refused extends Error {
  constructor(status, wait) {
    super(`GitHub's cache answered ${status}`)
    this.status = status
    this.wait = wait
  }
}

async function check(response) {
  if (response.ok) return response
  await response.body?.cancel()
  throw new Refused(response.status, Number(response.headers.get('retry-after')) || 0)
}

export async function start({ results, token, scratch, secret, writable, job, log = console.log }) {
  await mkdir(scratch, { recursive: true })
  const counts = { found: 0, missed: 0, saved: 0, failed: 0 }
  // Six can ask for the start of a result and later for all of it.
  const counted = new Set()
  const links = new Map()
  const uploads = []
  const starts = new Map()
  const used = new Set()
  let learned = 0
  // When each of the last uploads starts, the newest last.
  const starting = []
  let limitedUntil = 0

  async function call(method, body) {
    const url = new URL(`/twirp/github.actions.results.api.v1.CacheService/${method}`, results)
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) })
    return (await check(response)).json()
  }

  async function find(name) {
    const known = links.get(name)
    // GitHub's links work for 10 minutes.
    if (known && Date.now() < known.until) return known.link
    if (Date.now() < limitedUntil) return
    const until = Date.now() + 5 * 60_000
    // The cache also matches the start of a key.
    const found = await call('GetCacheEntryDownloadURL', { key: name, restore_keys: [], version })
    if (!found.ok || found.matched_key !== name) return
    links.set(name, { link: found.signed_download_url, until })
    return found.signed_download_url
  }

  async function loadIndex() {
    try {
      const found = await call('GetCacheEntryDownloadURL', { key: `${job}-`, restore_keys: [`${job}-`], version })
      if (!found.ok) return
      const response = await check(await fetch(found.signed_download_url, { signal: AbortSignal.timeout(30_000) }))
      const all = Buffer.from(await response.arrayBuffer())
      let at = all.indexOf('\n') + 1
      for (const [name, time, size] of JSON.parse(all.subarray(0, at))) {
        if (at + size > all.length) throw new Error('it is cut off')
        if (Date.now() - time < fresh) starts.set(name, { time, bytes: all.subarray(at, at + size) })
        at += size
      }
    } catch (error) {
      starts.clear()
      log(`cannot use the index: ${error.message}`)
    }
  }

  async function saveIndex() {
    if (!writable || learned < worthwhile) return
    const kept = [...used].filter((name) => starts.has(name)).map((name) => [name, starts.get(name)])
    const list = kept.map(([name, { time, bytes }]) => [name, time, bytes.length])
    const file = `${scratch}/${randomUUID()}`
    await writeFile(file, Buffer.concat([Buffer.from(`${JSON.stringify(list)}\n`), ...kept.map(([, { bytes }]) => bytes)]))
    await save(`${job}-${randomUUID()}`, file).catch((error) => log(`cannot save the index: ${error.message}`))
  }

  /** Notes the start of a result that GitHub has. */
  async function learn(name, file) {
    const handle = await open(file)
    try {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(head), 0, head, 0)
      starts.set(name, { time: Date.now(), bytes: buffer.subarray(0, bytesRead) })
      used.add(name)
      learned++
    } finally {
      await handle.close()
    }
  }

  /** Returns the status of the answer, whose body is then in `file`. */
  async function download(name, range, file) {
    const link = await find(name)
    if (!link) return 404
    const response = await check(await fetch(link, { headers: range ? { range } : {} }))
    await pipeline(Readable.fromWeb(response.body), createWriteStream(file))
    return response.status
  }

  function count(name, what) {
    if (!counted.has(name)) counts[what]++
    counted.add(name)
  }

  async function save(name, file) {
    const made = await call('CreateCacheEntry', { key: name, version })
    // Another job has saved it, or this one may not.
    if (!made.ok) return false
    const { size } = await stat(file)
    const headers = { 'x-ms-blob-type': 'BlockBlob', 'x-ms-version': '2021-12-02', 'content-type': 'application/octet-stream' }
    await check(await fetch(made.signed_upload_url, { method: 'PUT', headers, body: await openAsBlob(file) }))
    const done = await call('FinalizeCacheEntryUpload', { key: name, size_bytes: String(size), version })
    if (!done.ok) throw new Error(`GitHub's cache did not keep ${name}`)
    return true
  }

  async function upload(name, file) {
    try {
      for (let attempt = 0; ; attempt++) {
        const last = starting.at(-1) ?? 0
        const room = starting.length < perMinute ? 0 : starting.shift() + minute
        const next = Math.max(Date.now(), last, room, limitedUntil)
        starting.push(next)
        await sleep(Math.max(0, next - Date.now()))
        try {
          if (await save(name, file)) {
            counts.saved++
            await learn(name, file)
          }
          return
        } catch (error) {
          if (error.status === 429) limitedUntil = Date.now() + Math.max(error.wait, 5) * 1000
          if (attempt === 2 || (error.status < 500 && error.status !== 429)) throw error
        }
      }
    } catch (error) {
      counts.failed++
      log(`cannot save ${name}: ${error.message}`)
    } finally {
      await rm(file, { force: true })
    }
  }

  async function answer(request, response) {
    const [, path, kind, key = ''] = request.url.split('/')
    if (path !== secret) return response.writeHead(404).end()
    if (request.method === 'POST' && kind === 'finish') {
      const limit = AbortSignal.timeout(10 * 60_000)
      await Promise.race([Promise.all(uploads).then(saveIndex), new Promise((resolve) => limit.addEventListener('abort', resolve))])
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(counts), () => server.emit('finished'))
      return
    }
    if (kind !== 'actions' || !/^[0-9a-f]{64}$/.test(key)) return response.writeHead(404).end()
    const name = `six-${key}`
    const file = `${scratch}/${randomUUID()}`
    if (request.method === 'PUT') {
      await pipeline(request, createWriteStream(file))
      if (writable) uploads.push(upload(name, file))
      else await rm(file, { force: true })
      return response.writeHead(201).end()
    }
    if (request.method !== 'GET') return response.writeHead(405).end()
    const { range } = request.headers
    const peek = range === `bytes=0-${head - 1}`
    await index
    const start = starts.get(name)
    // A start that is shorter than Six asked for is all there is.
    if (start && (peek || start.bytes.length < head)) {
      count(name, 'found')
      used.add(name)
      return response.writeHead(range ? 206 : 200, { 'content-length': start.bytes.length }).end(start.bytes)
    }
    let size, body
    try {
      const status = await download(name, range, file)
      if (status === 404) {
        starts.delete(name)
        count(name, 'missed')
        return response.writeHead(404).end()
      }
      count(name, 'found')
      if (!start) await learn(name, file)
      size = (await stat(file)).size
      body = createReadStream(file)
      response.writeHead(status, { 'content-length': size })
      await pipeline(body, response)
    } catch (error) {
      // Six hangs up once it has the last byte, which can be before the stream ends.
      if (body && body.bytesRead === size) return
      if (error.status === 429) limitedUntil = Date.now() + Math.max(error.wait, 5) * 1000
      log(`cannot restore ${name}: ${error.message}`)
      if (!response.headersSent) response.writeHead(502).end()
      else response.destroy()
    } finally {
      await rm(file, { force: true })
    }
  }

  const server = createServer((request, response) =>
    answer(request, response).catch((error) => {
      log(error.message)
      if (!response.headersSent) response.writeHead(500)
      response.end()
    }),
  )
  server.requestTimeout = 0
  const index = loadIndex()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, url: `http://127.0.0.1:${server.address().port}/${secret}`, counts }
}

if (process.argv[2] === 'serve') {
  const { ACTIONS_RESULTS_URL, ACTIONS_RUNTIME_TOKEN, ACTIONS_CACHE_MODE = '', GITHUB_WORKFLOW, GITHUB_JOB, RUNNER_OS, RUNNER_ARCH, SCRATCH, SECRET } = process.env
  const writable = !['read', 'none'].includes(ACTIONS_CACHE_MODE.trim().toLowerCase())
  // Jobs differ in what they build, so each has its own index.
  const job = `index-${createHash('sha256').update(JSON.stringify([GITHUB_WORKFLOW, GITHUB_JOB, RUNNER_OS, RUNNER_ARCH])).digest('hex')}`
  const { server, url } = await start({ results: ACTIONS_RESULTS_URL, token: ACTIONS_RUNTIME_TOKEN, scratch: SCRATCH, secret: SECRET, writable, job })
  server.on('finished', () => process.exit(0))
  process.send(url)
  process.disconnect()
}
