import type { SkillSpec } from './index.js';

/** Legacy entry for governed handoff and explicit cancellation. */
export const STARSOLO_SKILL: SkillSpec = {
  name: 'starsolo',
  description:
    'Continue a governed handoff or explicitly cancel a legacy task.',
  body: `# starcode · /starsolo

所有代码变更都必须走正式工作流。存在 \`.starcode/shared/context/glossary.json\` 时优先使用其中术语。
先运行 \`starcode workflow show <taskId> --json\`，不要先清空 state。
已有明确交接时，保留原计划、范围、验证、审查和交付要求。没有交接时按 /star 建立或恢复正式任务。只读问题可直接回答。
仅在用户明确要求放弃现有 legacy 任务时适用下列取消协议。取消不授权实施。
- **当前 task 已是 completed/abandoned**：不要尝试把终态改成 abandoned；直接清理 state。若它是关联 starba 且父任务仍 active，先展示父任务并按下一条确认是否一并放弃。
- **当前在 active /star /starba /starteam 流程中**：用 AskUserQuestion 问用户：
  \`\`\`
  AskUserQuestion({
    questions: [{
      question: "当前在 <mode> workflow 中（task: <taskId>）。切回 solo 会放弃这个 workflow，确认？",
      header: "Confirm",
      options: [
        { label: "确认切回 solo", description: "workflow 标记为 abandoned" },
        { label: "取消", description: "保持当前模式" }
      ],
      multiSelect: false
    }]
  })
  \`\`\`
  用户确认后：
  - 先用 \`starcode workflow show <taskId> --json\` 检查父子关系和 activeChildren。
  - 若存在活跃子任务或当前是带 parentTaskId 的 starba，明确说明将放弃的 workflow 链；先逐个用 CLI 标记子任务 abandoned，再标记父/当前任务 abandoned。
  - 所有 metadata 状态都必须通过 \`starcode workflow update <taskId> --status abandoned\` 更新；CLI 拒绝时停止，不得直接 Edit 绕过。
  - 成功后再更新 state.json 切回 solo；CLI 会同步清理 Active Plans。

收到触发立即检查状态，保留未完成任务。`,
};
