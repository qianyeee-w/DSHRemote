// @ts-check
/**
 * 一条请求是局域网连接还是非局域网连接（经中继）。**判断只在这里**（ADR 0016 预留设计）：
 * 以后加 IPv6 直连等公网连接时，同样在这里标记，非局域网连接不提供配对接口（protocol.md 1.1）。
 *
 * 判断依据是连接从哪个服务对象进来，不看对方地址、请求头或中继给出的任何信息：
 * 局域网端口上的 HTTPS 服务收到的都是局域网连接（包括经 Tailscale、VPN 直接连过来的），
 * 中继隧道交给 createRelayServer 的连接由它标记为非局域网连接。
 */

/** @type {WeakSet<import('node:http').IncomingMessage>} */
const nonLan = new WeakSet()

/** 由非局域网的服务对象调用，标记它收到的请求。 @param {import('node:http').IncomingMessage} req */
export function markNonLan(req) {
  nonLan.add(req)
}

/** @param {import('node:http').IncomingMessage} req */
export function isLanRequest(req) {
  return !nonLan.has(req)
}
