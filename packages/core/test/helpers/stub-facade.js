// @ts-check
/** 不涉及后端的路由测试用：外观层的任何操作被调用都直接失败。 */
const fail = async () => { throw new Error('这个测试不应当访问后端') }

/** @type {import('../../src/backend.js').Backend} */
export const unusedFacade = {
  directories: fail, createDirectory: fail, registerWorkspace: fail,
  workspaces: fail, sessions: fail, models: fail, permissionPresets: fail, thinkingLevels: fail, messages: fail, usage: fail, plan: fail, image: fail,
  createSession: fail, prompt: fail, fork: fail, cancel: fail, selectModel: fail, setPermissionPreset: fail, setThinkingLevel: fail, answerAttention: fail,
}
