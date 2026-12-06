// dsh-git-dualpush — Host-only Agent tool plugin.
// Turns the Gitee<->GitHub dual-push workflow into a status -> plan ->
// confirm-gated push flow. Uses the user's own git credential helper / SSH;
// the plugin never sees or stores tokens.

import { randomUUID } from 'node:crypto';
import { buildPlan, pushRemotes, repoStatus } from './git.js';

export const name = 'dsh-git-dualpush';
export const inject = ['tools', 'subprocess'];

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args, value) => [
    { type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value) },
  ],
};
const textResult = (text) => ({ text });

const GUIDANCE = `本机已安装 dsh-git-dualpush 插件（Git 双推工具）。当用户提到「双推 / 同时推送 Gitee 和 GitHub / 同步仓库到两个远端 / 查看仓库远端」时：
- 先调用 repo_push_status（只读）查看某个本地 git 仓库的分支、HEAD、是否有未提交改动，以及各远端的 URL（密码/令牌已自动打码）。
- 需要推送时用 repo_push_plan 生成方案：传 repoPath 与 remoteNames（如 ["origin","gitee"]），返回 confirmToken。此步不联网、不修改任何东西。
- 必须把方案展示给用户并取得明确同意后，才调用 repo_push_apply 传 confirmToken 与 confirm:true。令牌 10 分钟有效、单次使用、绑定方案中的远端与分支。
- 该插件只做 git push，不建仓、不克隆、不删除任何文件；凭据完全依赖本机已配置的 git credential helper 或 SSH key，插件不接收也不存储令牌。
- 镜像回退：若某远端主机是已知镜像（如 kkgithub.com → github.com）且推送失败（镜像不通），插件会自动改推直连地址（https://github.com/...）一次，并把回退结果一并汇报；直连同样失败才记为失败。
- 若用户要的是「从 Gitee 批量搬运到 GitHub」，那属于迁移流程，不在本插件范围内，请用普通工具处理。`;

export function apply(ctx) {
  let tools;
  try {
    tools = ctx.get?.('tools');
  } catch {
    tools = undefined;
  }
  if (!tools || typeof tools.register !== 'function') return;

  const plans = new Map();
  const TTL = 10 * 60 * 1000;
  const prune = () => {
    const now = Date.now();
    for (const [t, p] of plans) if (now > p.expiresAt || p.used) plans.delete(t);
  };

  const disposers = [];
  const register = (def) => disposers.push(tools.register(def));

  register({
    name: 'repo_push_status',
    description:
      '只读查看本地 git 仓库的推送状态：当前分支、HEAD、是否有未提交改动，以及各远端名称与 URL（令牌已打码）。不联网、不修改任何文件。',
    parameters: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: '本地 git 仓库路径（包含 .git 的目录）。',
        },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const st = await repoStatus(ctx, args?.repoPath, exec.signal);
      const lines = [
        `仓库: ${st.path}`,
        `分支: ${st.branch}`,
        `HEAD: ${st.head}`,
        `未提交改动: ${st.dirty === 0 ? '无' : `${st.dirty} 项`}`,
        '',
        '远端:',
        ...(st.remotes.length
          ? st.remotes.map(
              (r) =>
                `- ${r.name}  fetch=${r.fetch || '(无)'}  push=${r.push || '(无)'}`
            )
          : ['- (无远端)']),
      ];
      return textResult(lines.join('\n'));
    },
  });

  register({
    name: 'repo_push_plan',
    description:
      '生成双推方案并返回 confirmToken（不联网、不推送）。传 repoPath 与要推送的远端名列表 remoteNames；校验远端是否存在、是否有 push URL、当前是否 detached HEAD。方案必须经用户确认后凭 confirmToken 调用 repo_push_apply。',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '本地 git 仓库路径。' },
        remoteNames: {
          type: 'array',
          items: { type: 'string' },
          description: '要推送的远端名列表，如 ["origin","gitee"]。',
        },
      },
      required: ['repoPath', 'remoteNames'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const plan = await buildPlan(ctx, args?.repoPath, args?.remoteNames, exec.signal);
      prune();
      const token = randomUUID();
      plans.set(token, {
        plan,
        createdAt: Date.now(),
        expiresAt: Date.now() + TTL,
        used: false,
      });
      const lines = [
        `仓库: ${plan.path}`,
        `分支: ${plan.branch} (HEAD ${plan.head})`,
        `未提交改动: ${plan.dirty === 0 ? '无' : `${plan.dirty} 项（push 不会带上这些改动）`}`,
        '',
        `方案：依次推送到 ${plan.remotes.length} 个远端：`,
        ...plan.remotes.map((r, i) => `  ${i + 1}. ${r}`),
        '',
        `confirmToken: ${token}`,
        '令牌 10 分钟内有效、仅限本方案、只能使用一次。',
        '请先向用户展示此方案并取得同意，再调用 repo_push_apply 传 confirmToken 与 confirm:true。',
      ];
      return textResult(lines.join('\n'));
    },
  });

  register({
    name: 'repo_push_apply',
    description:
      '执行双推。必须提供 repo_push_plan 返回的 confirmToken，且 confirm 必须为 true；否则拒绝执行。令牌绑定方案中的远端与分支，一次使用后立即失效。凭据使用本机 git 已配置的 credential helper 或 SSH key，插件不接收令牌。若镜像远端（如 kkgithub.com）推送失败，会自动改推直连地址（github.com）一次并一并汇报。',
    parameters: {
      type: 'object',
      properties: {
        confirmToken: { type: 'string', description: 'repo_push_plan 返回的确认令牌。' },
        confirm: {
          type: 'boolean',
          description: '用户已明确同意该方案时为 true；缺失或 false 时仅返回提示，不推送。',
        },
      },
      required: ['confirmToken', 'confirm'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const token = typeof args?.confirmToken === 'string' ? args.confirmToken.trim() : '';
      if (!token) throw new Error('缺少 confirmToken：请先调用 repo_push_plan 生成方案。');
      prune();
      const entry = plans.get(token);
      if (!entry) throw new Error('confirmToken 无效、已过期或已使用，请重新调用 repo_push_plan。');
      if (args?.confirm !== true) {
        return textResult(
          '未执行。检测到 confirm 不为 true：请先把方案展示给用户，取得明确同意后，带 confirm:true 再调用。'
        );
      }
      entry.used = true;
      plans.delete(token);

      const result = await pushRemotes(ctx, entry.plan, exec.signal);
      const lines = [
        `推送完成：分支 ${result.branch}`,
        `成功: ${result.pushed.length ? result.pushed.join(', ') : '(无)'}`,
        `失败: ${result.failed.length ? result.failed.join(', ') : '(无)'}`,
        '',
        ...result.results.map((r) => {
          let line = `- ${r.remote}: ${r.ok ? 'OK' : `失败(exit ${r.exitCode})`}`;
          if (r.detail) line += `\n    ${r.detail.split('\n').join('\n    ')}`;
          if (r.fallback?.attempted) {
            line += `\n    镜像不通，已直连回退 → ${r.fallback.url}${r.fallback.ok ? '（成功）' : `（失败 exit ${r.fallback.exitCode}）`}`;
            if (r.fallback.detail) line += `\n    ${r.fallback.detail.split('\n').join('\n    ')}`;
          }
          return line;
        }),
      ];
      return textResult(lines.join('\n'));
    },
  });

  try {
    const section = ctx.get?.('systemPrompt')?.section?.({
      name: 'plugin:dsh-git-dualpush',
      order: 64,
      text: GUIDANCE,
    });
    if (typeof section === 'function') ctx.effect(() => section, 'dsh-git-dualpush: guidance');
  } catch {
    // optional
  }

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {}
    }
    plans.clear();
  };
}
