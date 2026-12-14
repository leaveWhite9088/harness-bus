import { RULES_IN_PROMPT, defineDriver, packageDir } from '../shared/index.mjs';

const PKG = '@bytedance/doubao-cli';

function parseDoubaoStatus(stdout, stderr, text = `${stdout}\n${stderr}`) {
  if (/\b(?:login_required|not\s+logged\s*in)\b|当前未登录|未登录|请运行\s*`?doubao login`?/i.test(text)) {
    return { state: 'unauthenticated', detail: '该 CLI 自报未登录，请运行 "doubao login" 扫码登录' };
  }
  if (/登录成功|已通过验证|\blogged\s*in\b/i.test(text)) {
    return { state: 'authenticated', detail: '该 CLI 自报已登录（豆包账号已验证）' };
  }
  return { state: 'unknown', detail: '该 CLI 的状态输出无法判读登录态' };
}

export default defineDriver('doubao', {
  auth: {
    status: { parse: parseDoubaoStatus },
  },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return {
      cmd: install.node,
      args: [`${dir}/scripts/run.cjs`, 'acp', 'serve', '--yolo'],
      env: { DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
      missing,
    };
  },

  rules() {
    return RULES_IN_PROMPT;
  },
});
