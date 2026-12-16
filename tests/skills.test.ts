import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACCEPTED_STATE_NARRATIVE_GUIDANCE } from '../src/context/accepted-state-narrative-guidance.js';
import { installClaudeCode } from '../src/installers/claude-code.js';
import { renderModeSkill } from '../src/installers/mode-skills.js';
import { SOLO_SKILL } from '../src/templates/inline.js';
import {
  MAMBA_SKILL,
  MVP2_SKILLS,
  STARPS_SKILL,
  STARSOLO_SKILL,
  STARTEAM_SKILL,
  STAR_SKILL,
  renderSkill,
} from '../src/templates/skills/index.js';

describe('mvp-2 skills', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'starcode-skills-'));
  });
  afterEach(async () =>
    rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  );

  it('ships the redesigned command set without man8', () => {
    expect(MVP2_SKILLS.map((skill) => skill.name).sort()).toEqual([
      'star',
      'starba',
      'starps',
      'starsolo',
      'starteam',
    ]);
  });

  it('defines a progressive 9-step star workflow', () => {
    expect(STAR_SKILL.body).toMatch(/Step 1:/);
    expect(STAR_SKILL.body).toMatch(/Step 9:/);
    expect(STAR_SKILL.body).toMatch(/requirements\.md/);
    expect(STAR_SKILL.body).toMatch(/只要计划/);
    expect(STAR_SKILL.body).toMatch(/--parent-task/);
    expect(STAR_SKILL.body).toMatch(/2–3 个可行方案/);
    expect(STAR_SKILL.body).toMatch(/project-profile\.json/);
    expect(STAR_SKILL.body).toMatch(/workflow create star/);
    expect(STAR_SKILL.body).toMatch(/workflow update/);
    expect(STAR_SKILL.body).toMatch(/--plan-version/);
    expect(STAR_SKILL.body).toMatch(/confirm-manual/);
    expect(STAR_SKILL.body).toMatch(/workflow update <taskId> --step 4/);
    expect(STAR_SKILL.body).toMatch(/Plan Coach 先返回/);
    expect(STAR_SKILL.body).toMatch(/不得直接.*metadata\.json/);
    expect(STAR_SKILL.body).toMatch(/review-scope\.md/);
    expect(STAR_SKILL.body).toMatch(/定向审查/);
    expect(STAR_SKILL.body).toMatch(/一轮修复/);
    expect(STAR_SKILL.body).toMatch(/workflow review/);
    expect(STAR_SKILL.body).toMatch(/不用固定轮数/);
    expect(STAR_SKILL.body).toMatch(/不限制每批数量/);
    expect(STAR_SKILL.body).not.toMatch(/最多询问 4 个/);
    expect(STAR_SKILL.body).toMatch(/workflow requirements/);
    expect(STAR_SKILL.body).toMatch(/requirements\.json/);
    expect(STAR_SKILL.body).toMatch(/hybrid/);
    expect(STAR_SKILL.body).toMatch(/coverage/);
    expect(STAR_SKILL.body).toMatch(/--exit-code/);
    expect(STAR_SKILL.body).toMatch(/review <taskId> skip --reason/);
    expect(STAR_SKILL.body).toMatch(/Step 9 重跑全部 required/);
    expect(STAR_SKILL.body).toMatch(/workflow handoff/);
    expect(STAR_SKILL.body).toMatch(/workflow decide/);
    expect(STAR_SKILL.body).toMatch(/所有代码变更都必须走正式工作流/);
    expect(STAR_SKILL.body).toMatch(/开工回执/);
    expect(STAR_SKILL.body).toMatch(/Current Behavior Evidence/);
    expect(STAR_SKILL.body).toMatch(/Candidate Semantic Owner/);
    expect(STAR_SKILL.body).toMatch(/Source of Truth/);
    expect(STAR_SKILL.body).toMatch(/Historical \/ Compatibility Impact/);
    expect(STAR_SKILL.body).toMatch(/complexity bearer/);
    expect(STAR_SKILL.body).toMatch(/一个 recommendation/);
    expect(STAR_SKILL.body).toMatch(/拒绝其他方向的主要理由/);
    expect(STAR_SKILL.body).toMatch(/简单任务.*只列一个方向/);
    expect(STAR_SKILL.body).toMatch(/stop conditions/);
    expect(STAR_SKILL.body).toMatch(/Domain Matrix/);
    expect(STAR_SKILL.body).toMatch(/shared\/context\/glossary\.json/);
    expect(STAR_SKILL.body).toMatch(/context glossary add/);
    expect(STAR_SKILL.body).toMatch(/不得未经确认写入术语表/);
    expect(STAR_SKILL.body).toContain('NEEDS_REALIGNMENT');
    expect(STAR_SKILL.body).toContain('STARCODE_REFRAME_REQUIRED');
    expect(STAR_SKILL.body).toMatch(/不得调用通用.*workflow update.*blocked/);
    expect(STAR_SKILL.body).toMatch(/发现只产生建议权，不产生执行权/);
    expect(STAR_SKILL.body).toMatch(/repository_fact.*domain_hypothesis/);
    expect(STAR_SKILL.body).toMatch(/domain_hypothesis.*聚焦问题/);
    expect(STAR_SKILL.body).toMatch(/范围或行为.*confirmedScope/);
    expect(STAR_SKILL.body).toMatch(/技术选择.*technicalDecisions/);
    expect(STAR_SKILL.body).toMatch(/明确排除.*excludedScope/);
    expect(STAR_SKILL.body).toMatch(/未接受.*自动塞入.*excludedScope/);
    expect(STAR_SKILL.body).toMatch(/implementationScope/);
    expect(STAR_SKILL.body).toContain('document-bound delivery');
    expect(STAR_SKILL.body).toContain('review_incomplete');
    expect(STAR_SKILL.body).toContain('observation surface');
    expect(STAR_SKILL.body).toContain('verificationSurfaces');
    expect(STAR_SKILL.body).toContain('自述');
    expect(STAR_SKILL.body).toContain('finalization blockers');
    expect(STAR_SKILL.body).toContain('repo-relative path 或 glob');
    expect(STAR_SKILL.body).toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(
      countOccurrences(STAR_SKILL.body, ACCEPTED_STATE_NARRATIVE_GUIDANCE),
    ).toBe(1);
    expect(STAR_SKILL.body).toMatch(/task-owned diff/);
    expect(STAR_SKILL.body).toMatch(/excludedScope.*失败验证.*blocker/);
    expect(STAR_SKILL.body).toContain('delete-first');
    expect(STAR_SKILL.body).toContain('800/1200');
    expect(STAR_SKILL.body).toContain('负向失效');
    expect(STAR_SKILL.body).toContain('点破原宣称与事实差异');
  });

  it('requires governed execution for every change including a solo handoff', () => {
    expect(SOLO_SKILL).toMatch(/只做一次/);
    expect(SOLO_SKILL).toMatch(/本次 diff/);
    expect(SOLO_SKILL).toContain('所有代码变更都必须先建立或恢复正式工作流');
    expect(SOLO_SKILL).toContain('完成正式审查');
    expect(SOLO_SKILL).toMatch(/最窄/);
    expect(SOLO_SKILL).not.toMatch(/自审发现 3 个以上问题/);
    expect(SOLO_SKILL).toMatch(/activeSoloPlan/);
    expect(SOLO_SKILL).toMatch(/不重新规划/);
    expect(SOLO_SKILL).toMatch(/handoff <taskId> --complete/);
    for (const signal of [
      /平台入口或流程不一致/,
      /semantic owner 不清/,
      /source of truth.*不清/,
      /status、contract、policy.*语义会变化/,
      /scope、架构、成本或验收.*跨文件\/跨模块/,
      /历史兼容/,
      /迁移、跨平台/,
      /团队协调证据/,
    ]) {
      expect(SOLO_SKILL).toMatch(signal);
    }
    expect(SOLO_SKILL).toMatch(/不自动改变 mode/);
    expect(SOLO_SKILL).toContain('NEEDS_REALIGNMENT');
    expect(SOLO_SKILL).toContain('STARCODE_REFRAME_REQUIRED');
    expect(SOLO_SKILL).toMatch(/这是只读诊断/);
    expect(SOLO_SKILL).toContain('Never use emoji as interface icons');
    expect(SOLO_SKILL).toContain(
      'Emoji remain allowed inside user-authored content',
    );
    expect(SOLO_SKILL).toContain('never fall back to emoji');
    expect(SOLO_SKILL).toContain('present 2-3 distinct product-appropriate');
    expect(SOLO_SKILL).toContain('do not count as a selected visual direction');
    expect(SOLO_SKILL).not.toContain('发现只产生建议权，不产生执行权');
    expect(SOLO_SKILL).toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(
      countOccurrences(SOLO_SKILL, ACCEPTED_STATE_NARRATIVE_GUIDANCE),
    ).toBe(1);
  });

  it('defines starba diagnosis and real browser validation boundaries', () => {
    expect(MAMBA_SKILL.body).toMatch(/diagnosis\.md/);
    expect(MAMBA_SKILL.body).toMatch(/mamba-report\.md/);
    expect(MAMBA_SKILL.body).toMatch(/Playwright/);
    expect(MAMBA_SKILL.body).toMatch(/snapshot/);
    expect(MAMBA_SKILL.body).toMatch(/manual_test_required/);
    expect(MAMBA_SKILL.body).toMatch(/profile 确认 Web UI/);
    expect(MAMBA_SKILL.body).toMatch(/workflow create starba/);
    expect(MAMBA_SKILL.body).toMatch(/--parent-task/);
    expect(MAMBA_SKILL.body).toMatch(
      /currentMode\/currentTask\/currentWorkflowMode/,
    );
    expect(MAMBA_SKILL.body).toMatch(/workflow update/);
    expect(MAMBA_SKILL.body).toMatch(/--status in_progress/);
    expect(MAMBA_SKILL.body).toMatch(/不得自动恢复父任务/);
    expect(MAMBA_SKILL.body).toMatch(/unrelated active workflow/);
    expect(MAMBA_SKILL.body).toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(
      countOccurrences(MAMBA_SKILL.body, ACCEPTED_STATE_NARRATIVE_GUIDANCE),
    ).toBe(1);
    expect(MAMBA_SKILL.body).toMatch(
      /no_repro.*blocked\/manual_test_required.*失败验证.*负向或权限结果/,
    );
    expect(MAMBA_SKILL.body).toContain('proximate');
    expect(MAMBA_SKILL.body).toContain('可证伪观察');
    expect(MAMBA_SKILL.body).toContain('反伪装检查');
    expect(MAMBA_SKILL.body).toContain('点破原宣称与事实差异');
  });

  it('keeps starteam and starsolo workflow constraints', () => {
    expect(STARTEAM_SKILL.body).toMatch(/Step 1-9/);
    expect(STARTEAM_SKILL.body).toMatch(/handoff\.md/);
    expect(STARSOLO_SKILL.body).toMatch(/abandoned/);
    expect(STARPS_SKILL.body).toMatch(/Preseason/);
    expect(STARSOLO_SKILL.body).toMatch(/starba/);
    expect(STARSOLO_SKILL.body).toMatch(/workflow show/);
    expect(STARSOLO_SKILL.body).toMatch(/workflow update.*abandoned/);
    expect(STARSOLO_SKILL.body).toMatch(/completed\/abandoned/);
    expect(STARSOLO_SKILL.body).toMatch(/不要先清空 state/);
    expect(STARTEAM_SKILL.body).toMatch(/workflow create starteam/);
    expect(STARTEAM_SKILL.body).toMatch(/planVersion/);
    expect(STARTEAM_SKILL.body).toMatch(/shared\/context\/glossary\.json/);
    expect(STARSOLO_SKILL.body).toMatch(/shared\/context\/glossary\.json/);
    expect(STARTEAM_SKILL.body).toMatch(/发现只产生建议权，不产生执行权/);
    expect(STARSOLO_SKILL.body).not.toContain('发现只产生建议权，不产生执行权');
    expect(STARTEAM_SKILL.body).toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(
      countOccurrences(STARTEAM_SKILL.body, ACCEPTED_STATE_NARRATIVE_GUIDANCE),
    ).toBe(1);
    expect(STARTEAM_SKILL.body).toMatch(/task-owned diff/);
    expect(STARTEAM_SKILL.body).toMatch(/rejected\/cancelled.*reason/);
  });

  it('keeps non-Claude mode files on the same validated workflow contract', () => {
    const star = renderModeSkill('star', '/');
    expect(star).toContain('present 2-3 distinct product-appropriate');
    expect(star).toContain('then wait for the user to choose');
    expect(star).toContain('directly for scoped UI fixes');
    expect(star).toMatch(/workflow create star/);
    expect(star).toMatch(/Step 1/);
    expect(star).toMatch(/Step 9/);
    expect(star).toMatch(/--plan-version/);
    expect(star).toMatch(/Never edit metadata\.json directly/);
    expect(star).toMatch(/review-scope\.md/);
    expect(star).toMatch(/targeted review/);
    expect(star).toMatch(/one remediation round/);
    expect(star).toMatch(/workflow review/);
    expect(star).toMatch(/Current Behavior Evidence/);
    expect(star).toMatch(/complexity bearer/);
    expect(star).toMatch(/exactly one recommendation/);
    expect(star).toMatch(/rejection reasons/);
    expect(star).toMatch(/one real direction/);
    expect(star).toMatch(/Domain Matrix/);
    expect(star).toContain('NEEDS_REALIGNMENT');
    expect(star).toContain('STARCODE_REFRAME_REQUIRED');
    expect(star).toMatch(/Do not call generic workflow update/);
    expect(star).toContain(
      'Discovery produces evidence and recommendations, never execution authority.',
    );
    expect(star).toMatch(/implementation scope/);
    expect(star).not.toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(star).toMatch(/task-owned diff/);
    expect(star).toMatch(/excluded scope, failed verification, blockers/);

    const starba = renderModeSkill('starba', '/');
    expect(starba).toMatch(/workflow create starba/);
    expect(starba).toMatch(/currentWorkflowMode to mamba/);
    expect(starba).toMatch(/--parent-task/);
    expect(starba).toMatch(/diagnosis\.md/);
    expect(starba).toMatch(/mamba-report\.md/);
    expect(starba).toMatch(/manual_test_required/);
    expect(starba).toMatch(/production writes require explicit approval/);
    expect(starba).toMatch(/--status in_progress/);
    expect(starba).toMatch(/Never auto-resume manual_test_required/);
    expect(starba).toMatch(/unrelated active workflow/);
    expect(starba).not.toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(starba).toMatch(
      /observed final state.*no_repro.*blocked\/manual_test_required.*failed validation/,
    );

    const starteam = renderModeSkill('starteam', '/');
    expect(starteam).toMatch(/Step 1 through Step 9/);
    expect(starteam).toMatch(/linked starba child/);
    expect(starteam).toContain(
      'Discovery produces evidence and recommendations, never execution authority.',
    );
    expect(starteam).not.toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(starteam).toMatch(/task-owned diff/);
    expect(starteam).toMatch(
      /formal rejected or cancelled handoff states and reasons/,
    );

    const starsolo = renderModeSkill('starsolo', '/');
    expect(starsolo).toMatch(/workflow show/);
    expect(starsolo).toMatch(/active children before their\s+parent/);
    expect(starsolo).toMatch(/semantic owner or source of truth is unclear/);
    expect(starsolo).toContain('NEEDS_REALIGNMENT');
    expect(starsolo).toContain('STARCODE_REFRAME_REQUIRED');
    expect(starsolo).toMatch(/This is read-only/);
    expect(starsolo).not.toContain(
      'Discovery produces evidence and recommendations, never execution authority.',
    );
  });

  it('renders skill frontmatter', () => {
    const rendered = renderSkill(MAMBA_SKILL);
    expect(rendered).toContain('name: starba');
    expect(rendered).toContain('# starcode · /starba');
  });

  it('installs the redesigned Claude skills', async () => {
    await installClaudeCode(dir, { techStack: [], uiLibrary: null });
    const solo = await readFile(
      path.join(dir, '.claude', 'skills', 'solo', 'SKILL.md'),
      'utf-8',
    );
    expect(solo).toContain('Never use emoji as interface icons');
    expect(solo).toContain('Emoji remain allowed inside user-authored content');
    expect(solo).toContain('present 2-3 distinct product-appropriate');
    expect(solo).toContain(ACCEPTED_STATE_NARRATIVE_GUIDANCE);
    expect(countOccurrences(solo, ACCEPTED_STATE_NARRATIVE_GUIDANCE)).toBe(1);
    for (const skill of MVP2_SKILLS) {
      const content = await readFile(
        path.join(dir, '.claude', 'skills', skill.name, 'SKILL.md'),
        'utf-8',
      );
      expect(content).toContain(`name: ${skill.name}`);
    }
  });
});

function countOccurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}
