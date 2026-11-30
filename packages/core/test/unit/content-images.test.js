// @ts-check
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { imageSize } from '../../src/content/images.js'

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** @param {number} w @param {number} h */
function png(w, h) {
  const b = Buffer.alloc(33)
  Buffer.from(PNG_SIG).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b
}

/** SOI、一个 APP0 段、一个 DHT 段（C4，不是尺寸），然后 SOF2。 @param {number} w @param {number} h */
function jpeg(w, h) {
  const app0 = [0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46]
  const dht = [0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]
  const sof = [0xff, 0xc2, 0x00, 0x0b, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x01, 0x01, 0x11, 0x00]
  return Buffer.from([0xff, 0xd8, ...app0, ...dht, ...sof, 0xff, 0xd9])
}

test('读出 PNG、JPEG 的宽高', () => {
  assert.deepEqual(imageSize(png(1280, 720), 'image/png'), { width: 1280, height: 720 })
  assert.deepEqual(imageSize(jpeg(640, 480), 'image/jpeg'), { width: 640, height: 480 })
})

test('【反向】文件头和格式不符、截断、尺寸为 0 时返回 undefined', () => {
  assert.equal(imageSize(png(10, 10), 'image/jpeg'), undefined)
  assert.equal(imageSize(jpeg(10, 10), 'image/png'), undefined)
  assert.equal(imageSize(png(10, 10).subarray(0, 20), 'image/png'), undefined)
  assert.equal(imageSize(jpeg(10, 10).subarray(0, 12), 'image/jpeg'), undefined)
  assert.equal(imageSize(png(0, 10), 'image/png'), undefined)
  assert.equal(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00]), 'image/jpeg'), undefined)
})
