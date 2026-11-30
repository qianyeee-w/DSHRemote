// @ts-check
/**
 * 图片附件（protocol.md 第 4 节「图片」，ADR 0014）。
 *
 * - 发送：校验 App 发来的图片（格式、张数、大小、文件头），转换成 DSH session/prompt 的 image 内容块。
 * - 读取：DSH 的 session/attachment 不检查图片属于哪个会话，所以插件只用这个会话记录里出现过的完整引用去读。
 * - 模型能否看图：从 DSH 模型服务的 inputModalities 得出。
 */
import { MAX_IMAGES, MAX_IMAGE_BYTES, IMAGE_ID, ImageInputError, parseOutgoingImages } from '@kite/core/content/images.js'

export { MAX_IMAGES, MAX_IMAGE_BYTES, IMAGE_ID, ImageInputError, parseOutgoingImages }

/** 读回时允许的格式（电脑上发的图片还可能是 webp、gif，和 DSH 的 imageLimits 一致） */
const READ_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const ATTACHMENT_ID = /^sha256:([0-9a-f]{64})$/

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** @param {unknown} value */
const isPositiveInt = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/**
 * @typedef {object} ImagePart 消息里的一张图片（protocol.md 5.2）
 * @property {'image'} type
 * @property {string} id 64 位十六进制
 * @property {string} mediaType
 * @property {number} width
 * @property {number} height
 */

/**
 * DSH 会话记录里的图片引用 → 消息里的图片。引用不完整（DSH 以后改了格式）时返回 undefined，调用方退回占位文字。
 * @param {unknown} attachment user/message 里 image 块的 attachment
 * @returns {ImagePart | undefined}
 */
export function imagePart(attachment) {
  if (!isObject(attachment) || typeof attachment.attachmentId !== 'string') return undefined
  const match = ATTACHMENT_ID.exec(attachment.attachmentId)
  if (!match || typeof attachment.mediaType !== 'string' || !READ_TYPES.has(attachment.mediaType)) return undefined
  if (!isPositiveInt(attachment.width) || !isPositiveInt(attachment.height)) return undefined
  return { type: 'image', id: /** @type {string} */ (match[1]), mediaType: attachment.mediaType, width: attachment.width, height: attachment.height }
}

/**
 * 从一段会话记录里找出用户消息中的图片引用（和 transcript.js 显示的消息范围一致：用户亲自发的消息）。
 * @param {readonly unknown[]} records
 * @returns {Map<string, Record<string, unknown>>} 图片 id → DSH 的完整引用
 */
export function imageRefs(records) {
  /** @type {Map<string, Record<string, unknown>>} */
  const refs = new Map()
  for (const record of records) {
    if (!isObject(record) || record.type !== 'event' || !isObject(record.event) || record.event.type !== 'user/message') continue
    const data = record.event.data
    if (!isObject(data) || !isObject(data.source) || data.source.kind !== 'user' || !Array.isArray(data.content)) continue
    for (const block of data.content) {
      if (!isObject(block) || block.type !== 'image') continue
      const part = imagePart(block.attachment)
      if (part) refs.set(part.id, /** @type {Record<string, unknown>} */ (block.attachment))
    }
  }
  return refs
}

/**
 * 模型的 inputModalities → 协议里的 images：含 image 为 true，有这项但不含 image 为 false，没有这项为 undefined（不知道）。
 * @param {unknown} modalities
 * @returns {boolean | undefined}
 */
export function imagesFromModalities(modalities) {
  if (!Array.isArray(modalities)) return undefined
  return modalities.includes('image')
}

/**
 * 记住每个会话里见过的图片引用，读图片时先查这里。按会话数量限制，最久没用的先丢。
 */
export class ImageRefCache {
  /** @type {Map<string, Map<string, Record<string, unknown>>>} */
  #sessions = new Map()
  #maxSessions

  /** @param {number} [maxSessions] */
  constructor(maxSessions = 200) {
    this.#maxSessions = maxSessions
  }

  /** @param {string} sessionId @param {Map<string, Record<string, unknown>>} refs */
  add(sessionId, refs) {
    if (refs.size === 0) return
    const known = this.#sessions.get(sessionId) ?? new Map()
    for (const [id, ref] of refs) known.set(id, ref)
    this.#touch(sessionId, known)
  }

  /** @param {string} sessionId @param {string} id */
  get(sessionId, id) {
    const known = this.#sessions.get(sessionId)
    const ref = known?.get(id)
    if (known && ref) this.#touch(sessionId, known)
    return ref
  }

  /** @param {string} sessionId @param {Map<string, Record<string, unknown>>} known */
  #touch(sessionId, known) {
    this.#sessions.delete(sessionId)
    this.#sessions.set(sessionId, known)
    while (this.#sessions.size > this.#maxSessions) {
      const oldest = this.#sessions.keys().next().value
      if (oldest === undefined) break
      this.#sessions.delete(oldest)
    }
  }
}
