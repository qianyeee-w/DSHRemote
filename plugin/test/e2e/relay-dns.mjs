// @ts-check
/**
 * 只用于中继的端到端测试（relay-e2e.mjs）：用 node --import 预加载进 dsh web 进程，
 * 把测试用的中继域名 relay.test 及其子域名解析到 127.0.0.1，其他域名照常解析。
 * 这样插件代码里不需要任何测试用的开关；TLS 的 SNI 和指纹校验和真实环境完全一样。
 */
import dns from 'node:dns'

/** @type {any} */
const original = dns.lookup
const TEST_DOMAIN = /(^|\.)relay\.test$/i

/** @type {any} */
const patched = function lookup(/** @type {string} */ hostname, /** @type {any} */ options, /** @type {any} */ callback) {
  if (typeof options === 'function') { callback = options; options = {} }
  if (TEST_DOMAIN.test(hostname)) {
    if (options?.all) process.nextTick(callback, null, [{ address: '127.0.0.1', family: 4 }])
    else process.nextTick(callback, null, '127.0.0.1', 4)
    return
  }
  return original.call(dns, hostname, options, callback)
}
dns.lookup = patched
