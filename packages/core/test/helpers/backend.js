// @ts-check
/** 和具体 agent 无关的测试用后端描述：断言路由、实时流、配对页原样使用后端提供的字段和文字。 */

export const TEST_PLUGIN_VERSION = '9.9.9-test'

/** @type {import('../../src/backend.js').BackendDescriptor} */
export const TEST_BACKEND = Object.freeze({
  info: () => ({ agent: { name: 'test', version: '1.0.0' } }),
  unavailable: Object.freeze({
    code: 'TEST_UNAVAILABLE',
    message: '测试后端暂时不可用',
    streamMessage: '测试后端暂时不可用，请稍后重连',
    closeReason: 'test unavailable',
  }),
})

/** @type {import('../../src/backend.js').BackendView} */
export const TEST_VIEW = Object.freeze({ label: '测试后端', versionText: '1.0.0', state: 'ready' })
