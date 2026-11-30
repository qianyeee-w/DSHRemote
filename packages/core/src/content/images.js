// @ts-check
/**
 * App 发来的图片（protocol.md 第 4 节「图片」，ADR 0014），DSH 插件和 host 共用：格式、张数、大小、文件头的校验，读出宽高。
 */

/** @param {unknown} value @returns {value is Record<string, any>} */
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 每条消息最多几张 */
export const MAX_IMAGES = 4
/** 单张解码后最多多少字节 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024
/** App 能发的格式（手机压缩后只有这两种） */
const SEND_TYPES = new Set(['image/jpeg', 'image/png'])
/** 标准 base64 的字符，填充只在末尾。用简单的字符类：带分组重复的正则在几 MB 的输入上会耗尽调用栈 */
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/
/** 协议里的图片 id：图片内容的 SHA-256（64 位小写十六进制） */
export const IMAGE_ID = /^[0-9a-f]{64}$/

/** 校验失败：路由转成 400 BAD_REQUEST，message 不带图片内容 */
export class ImageInputError extends Error {}

/** @param {Buffer} bytes @param {string} mediaType */
export function hasSignature(bytes, mediaType) {
  if (mediaType === 'image/png') return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  if (mediaType === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  return false
}

/**
 * 校验 App 发来的 images，转换成 `{ type: 'image', mediaType, data }`（DSH 和 ACP 的图片内容块都是这个形状）。没有 images 时返回空数组。
 * 只检查格式、张数、大小和文件头；图片能不能解码由 agent 校验。
 * @param {unknown} images
 * @returns {{ type: 'image', mediaType: string, data: string }[]}
 */
export function parseOutgoingImages(images) {
  if (images === undefined) return []
  if (!Array.isArray(images)) throw new ImageInputError('images 必须是数组')
  if (images.length > MAX_IMAGES) throw new ImageInputError(`每条消息最多 ${MAX_IMAGES} 张图片`)
  return images.map((image, index) => {
    const n = index + 1
    if (!isObject(image)) throw new ImageInputError(`第 ${n} 张图片格式不对`)
    if (typeof image.mediaType !== 'string' || !SEND_TYPES.has(image.mediaType)) throw new ImageInputError(`第 ${n} 张图片只能是 JPEG 或 PNG`)
    const data = image.data
    // 先按长度粗筛，避免对超大字符串跑正则
    if (typeof data !== 'string' || data.length === 0 || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
      throw new ImageInputError(`第 ${n} 张图片为空或超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB`)
    }
    if (data.length % 4 !== 0 || !BASE64_CHARS.test(data)) throw new ImageInputError(`第 ${n} 张图片不是合法的 base64`)
    const bytes = Buffer.from(data, 'base64')
    // Buffer.from 会悄悄跳过不规范的部分（例如填充之前多余的位），解回去再编码一次必须原样相同
    if (bytes.toString('base64') !== data) throw new ImageInputError(`第 ${n} 张图片不是合法的 base64`)
    if (bytes.length > MAX_IMAGE_BYTES) throw new ImageInputError(`第 ${n} 张图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB`)
    if (!hasSignature(bytes, image.mediaType)) throw new ImageInputError(`第 ${n} 张图片的内容和格式不符`)
    return { type: 'image', mediaType: image.mediaType, data }
  })
}

/**
 * 读出 PNG、JPEG 的宽高。文件头不对或找不到尺寸时返回 undefined。
 * @param {Buffer} bytes @param {string} mediaType
 * @returns {{ width: number, height: number } | undefined}
 */
export function imageSize(bytes, mediaType) {
  if (!hasSignature(bytes, mediaType)) return undefined
  if (mediaType === 'image/png') {
    if (bytes.length < 24 || bytes.toString('latin1', 12, 16) !== 'IHDR') return undefined
    return positive(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  }
  // JPEG：跳过各段，找到 SOFn（C0–CF，除去 C4 DHT、C8 JPG、CC DAC）
  let i = 2
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return undefined
    const marker = /** @type {number} */ (bytes[i + 1])
    if (marker === 0xff) { i++; continue }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    const length = bytes.readUInt16BE(i + 2)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return positive(bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5))
    }
    if (length < 2) return undefined
    i += 2 + length
  }
  return undefined
}

/** @param {number} width @param {number} height */
const positive = (width, height) => (width > 0 && height > 0 ? { width, height } : undefined)
