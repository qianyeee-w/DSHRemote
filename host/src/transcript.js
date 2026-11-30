// @ts-check
/**
 * 每个会话的消息和轮次记录（ACP 没有「读历史」接口，host 自己记，docs/plans/host.md 第 4 节）。
 *
 * - `<数据目录>/sessions/<sessionId>.jsonl`：一行一条，`{ m: 消息 }` 或 `{ t: 轮次 }`。同一条消息（工具从运行到完成）
 *   和同一轮（开始、结束）会写多次，读的时候后写的替换先写的，位置按第一次出现的顺序。
 * - `<数据目录>/images/<sha256>.<扩展名>`：用户发的图片，按内容寻址；读图片接口只读这个会话的消息里出现过的。
 * - POSIX 上目录 0700、文件 0600，和 core 的状态文件一致。最后一行写了一半（崩溃）时丢掉这一行。
 */
import { appendFile, mkdir, readFile, writeFile, rename, chmod } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'

const IS_WINDOWS = process.platform === 'win32'
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const IMAGE_ID = /^[0-9a-f]{64}$/
const EXT = /** @type {Record<string, string>} */ ({ 'image/png': 'png', 'image/jpeg': 'jpg' })
/** 内存里最多缓存几个会话的记录 */
const CACHE_LIMIT = 50

/**
 * @typedef {object} Loaded
 * @property {import('./session.js').Message[]} messages
 * @property {Map<string, number>} index 消息 id → 在 messages 里的位置
 * @property {Map<number, import('./session.js').Turn>} turns
 */

export class TranscriptStore {
  #dir
  /** @type {Map<string, Loaded>} */
  #cache = new Map()
  /** @type {Map<string, Promise<void>>} 每个会话的写入按顺序排队 */
  #writes = new Map()

  /** @param {string} dataDir */
  constructor(dataDir) {
    this.#dir = dataDir
  }

  static async open(/** @type {string} */ dataDir) {
    for (const sub of ['sessions', 'images']) {
      await mkdir(join(dataDir, sub), { recursive: true, mode: 0o700 })
      if (!IS_WINDOWS) await chmod(join(dataDir, sub), 0o700)
    }
    return new TranscriptStore(dataDir)
  }

  /** @param {string} sessionId */
  #file(sessionId) {
    if (!SESSION_ID.test(sessionId)) throw new Error('会话 id 格式不对')
    return join(this.#dir, 'sessions', `${sessionId}.jsonl`)
  }

  /** @param {string} sessionId @returns {Promise<Loaded>} */
  async #load(sessionId) {
    const cached = this.#cache.get(sessionId)
    if (cached) {
      this.#cache.delete(sessionId)
      this.#cache.set(sessionId, cached)
      return cached
    }
    /** @type {Loaded} */
    const loaded = { messages: [], index: new Map(), turns: new Map() }
    let text = ''
    try { text = await readFile(this.#file(sessionId), 'utf8') } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
    }
    for (const line of text.split('\n')) {
      if (line === '') continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      apply(loaded, entry)
    }
    this.#cache.set(sessionId, loaded)
    while (this.#cache.size > CACHE_LIMIT) {
      const oldest = this.#cache.keys().next().value
      if (oldest === undefined) break
      this.#cache.delete(oldest)
    }
    return loaded
  }

  /** @param {string} sessionId @param {unknown} entry */
  async #append(sessionId, entry) {
    const file = this.#file(sessionId)
    const loaded = await this.#load(sessionId)
    apply(loaded, entry)
    const previous = this.#writes.get(sessionId) ?? Promise.resolve()
    const next = previous.then(() => appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 }))
    this.#writes.set(sessionId, next.catch(() => {}))
    await next
  }

  /** @param {string} sessionId @param {import('./session.js').Message} message */
  putMessage(sessionId, message) { return this.#append(sessionId, { m: message }) }

  /** @param {string} sessionId @param {import('./session.js').Turn} turn */
  putTurn(sessionId, turn) { return this.#append(sessionId, { t: { ...turn } }) }

  /**
   * 历史分页（protocol.md 第 4 节「历史分页」）：从最新的往前翻。cursor 是这一页第一条消息的位置（不透明，App 不解析）。
   * @param {string} sessionId @param {{ before?: string | undefined, limit?: number | undefined }} options
   * @returns {Promise<{ messages: import('./session.js').Message[], hasMore: boolean, cursor: string | null, turns: import('./session.js').Turn[] } | undefined>}
   *   cursor 格式不对时返回 undefined
   */
  async page(sessionId, options) {
    const { messages, turns } = await this.#load(sessionId)
    const limit = options.limit ?? 50
    let end = messages.length
    if (options.before !== undefined) {
      if (!/^(0|[1-9][0-9]{0,8})$/.test(options.before)) return undefined
      end = Math.min(Number(options.before), messages.length)
    }
    const start = Math.max(0, end - limit)
    const page = messages.slice(start, end)
    const numbers = [...new Set(page.map((m) => m.turn).filter((t) => t !== undefined))].sort((a, b) => /** @type {number} */ (a) - /** @type {number} */ (b))
    return {
      messages: page,
      hasMore: start > 0,
      cursor: start > 0 ? String(start) : null,
      turns: numbers.map((n) => turns.get(/** @type {number} */ (n))).filter((t) => t !== undefined),
    }
  }

  /** 这一轮还没结束就退出了（host 重启）：返回这些轮次，调用方记为 interrupted。 @param {string} sessionId */
  async unfinishedTurns(sessionId) {
    const { turns } = await this.#load(sessionId)
    return [...turns.values()].filter((t) => t.endedAt === undefined)
  }

  /**
   * 这张图片在这个会话的消息里出现过时，返回它的格式；没有出现过（包括属于别的会话）时返回 undefined。
   * @param {string} sessionId @param {string} imageId @returns {Promise<string | undefined>}
   */
  async imageType(sessionId, imageId) {
    if (!IMAGE_ID.test(imageId)) return undefined
    const { messages } = await this.#load(sessionId)
    for (const m of messages) {
      if (m.role !== 'user') continue
      const part = m.parts.find((p) => p.type === 'image' && p.id === imageId)
      if (part) return typeof part.mediaType === 'string' ? part.mediaType : undefined
    }
    return undefined
  }

  /**
   * 保存一张图片，返回它的 id（内容的 SHA-256）。已经存过时不再写。
   * @param {Buffer} bytes @param {string} mediaType
   */
  async saveImage(bytes, mediaType) {
    const ext = EXT[mediaType]
    if (!ext) throw new Error('不支持的图片格式')
    const id = createHash('sha256').update(bytes).digest('hex')
    const target = join(this.#dir, 'images', `${id}.${ext}`)
    try {
      await readFile(target)
    } catch {
      const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`
      await writeFile(temp, bytes, { mode: 0o600 })
      await rename(temp, target)
    }
    return id
  }

  /** @param {string} imageId @param {string} mediaType @returns {Promise<Buffer | undefined>} */
  async readImage(imageId, mediaType) {
    const ext = EXT[mediaType]
    if (!ext || !IMAGE_ID.test(imageId)) return undefined
    try { return await readFile(join(this.#dir, 'images', `${imageId}.${ext}`)) } catch { return undefined }
  }
}

/** @param {Loaded} loaded @param {any} entry */
function apply(loaded, entry) {
  if (entry && typeof entry === 'object' && entry.m && typeof entry.m.id === 'string') {
    const at = loaded.index.get(entry.m.id)
    if (at === undefined) {
      loaded.index.set(entry.m.id, loaded.messages.length)
      loaded.messages.push(entry.m)
    } else {
      loaded.messages[at] = entry.m
    }
  } else if (entry && typeof entry === 'object' && entry.t && typeof entry.t.turn === 'number') {
    loaded.turns.set(entry.t.turn, entry.t)
  }
}
