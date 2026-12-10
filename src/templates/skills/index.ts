export { STAR_SKILL } from './star.js';
export { MAMBA_SKILL } from './mamba.js';
export { STARPS_SKILL } from './starps.js';
export { STARSOLO_SKILL } from './starsolo.js';
export { STARTEAM_SKILL } from './starteam.js';

import { MAMBA_SKILL } from './mamba.js';
import { STAR_SKILL } from './star.js';
import { STARPS_SKILL } from './starps.js';
import { STARSOLO_SKILL } from './starsolo.js';
import { STARTEAM_SKILL } from './starteam.js';

/**
 * Skill 规格（用于生成 .claude/skills/<name>/SKILL.md）。
 *
 * skill 文件是纯 markdown（Claude Code 加载后按指令执行）。
 * name 是命令名（如 star → \`/star\`）。
 */
export interface SkillSpec {
  /** 命令名，不含前缀 /，也是文件名中段（starcode-<name>.md） */
  name: string;
  /** 一句话描述，告诉 Claude 这个 skill 是干什么的 */
  description: string;
  /** 完整 prompt markdown（Claude 加载后照着执行） */
  body: string;
}

/** 所有 MVP-2 skill（不含 solo，solo 由 inline.ts 提供） */
export const MVP2_SKILLS: SkillSpec[] = [
  STAR_SKILL,
  MAMBA_SKILL,
  STARTEAM_SKILL,
  STARPS_SKILL,
  STARSOLO_SKILL,
];

/**
 * 渲染 skill 为 .claude/skills/<name>/SKILL.md 的内容。
 *
 * Claude Code 通过目录名注册 /<name>，SKILL.md frontmatter 提供菜单描述。
 */
export function renderSkill(spec: SkillSpec): string {
  return `---\nname: ${spec.name}\ndescription: ${JSON.stringify(spec.description)}\n---\n\n${spec.body}\n`;
}
