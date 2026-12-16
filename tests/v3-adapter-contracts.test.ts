import {
  link,
  lstat,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextSessionNew } from '../src/commands/context.js';
import { install } from '../src/commands/install.js';
import { listPlatforms } from '../src/commands/list-platforms.js';
import { refreshProject } from '../src/commands/refresh-project.js';
import { type V3StatusResult, status } from '../src/commands/status.js';
import { teamIdentityCreate } from '../src/commands/team.js';
import {
  EXIT_V3_AUTHORITY_PROTECTED,
  uninstall,
} from '../src/commands/uninstall.js';
import { ACCEPTED_STATE_NARRATIVE_GUIDANCE } from '../src/context/accepted-state-narrative-guidance.js';
import { parseSchemaManifest } from '../src/context/manifest.js';
import { upgradeV3Adapters } from '../src/installers/adapter-upgrade.js';
import type { PlatformName } from '../src/installers/registry.js';
import { REVIEW_GUIDANCE } from '../src/installers/review-guidance.js';
import {
  V3_ADAPTER_PLATFORMS,
  V3_ADAPTER_VERSION,
  V3_MODE_NAMES,
  applyV3AdapterFilePlan,
  inspectUnsafeV3AdapterPaths,
  inspectV3Adapter,
  installV3Adapter,
  planV3AdapterUpgradeFiles,
  readV3AdapterFilePlanContent,
  removeV3Adapter,
  replaceUnsafeV3AdapterSymlinks,
  stageV3Adapter,
  v3ModeEntryPath,
} from '../src/installers/v3-adapter.js';
import { init } from './helpers/legacy-init.js';

describe('V3 adapter bootstrap integration', () => {
  let root: string;

  beforeEach(async () => {
    root = path.join(
      tmpdir(),
      `starcode-v3-adapter-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(root, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('keeps the V3 adapter schema and original mode surface unchanged', () => {
    expect(V3_ADAPTER_VERSION).toBe('3');
    expect(V3_ADAPTER_PLATFORMS).toHaveLength(8);
    expect(V3_MODE_NAMES).toEqual([
      'starba',
      'star',
      'starteam',
      'starps',
      'starsolo',
    ]);
  });

  it('uses V3 status and bootstrap-only adapters without creating legacy authority', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await init(root, { v3: true, platform: 'codex' })).toBe(0);
      await expect(
        readFile(path.join(root, '.starcode', 'state.json'), 'utf8'),
      ).rejects.toThrow();
      const agents = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
      expect(agents).toContain('# starcode bootstrap');
      expect(agents).toContain('starcode context show --purpose orient');
      expect(agents).not.toContain('.starcode/state.json');
      expect(agents).not.toContain('currentMode');

      logs.mockClear();
      expect(await status(root, { json: true })).toBe(0);
      const result = JSON.parse(
        String(logs.mock.calls.at(-1)?.[0]),
      ) as V3StatusResult;
      expect(result).toMatchObject({
        authority: 'v3',
        runtime: { binding: 'ready' },
        adapters: {
          codex: {
            installed: true,
            ready: true,
            capabilities: { sessionIdentity: 'explicit-required' },
          },
          cursor: { installed: false },
        },
        sessionEvidence: {
          ready: false,
          missingPlatforms: expect.arrayContaining(['codex']),
        },
      });
      expect(result.activation.managedAdapters.codex).toBe('3');

      logs.mockClear();
      expect(await status(root, {})).toBe(0);
      const textOutput = logs.mock.calls.flat().join('\n');
      expect(textOutput).toContain('Session evidence: explicit required');
      expect(textOutput).toContain('codex');
      expect(textOutput).not.toContain('explicit required ()');

      expect(
        await teamIdentityCreate(root, {
          name: 'Adapter Maintainer',
          json: true,
        }),
      ).toBe(0);
      expect(
        await contextSessionNew(root, { client: 'fixture', json: true }),
      ).toBe(0);
      const sessionId = (
        JSON.parse(String(logs.mock.calls.at(-1)?.[0])) as {
          session: { sessionId: string };
        }
      ).session.sessionId;
      const preview = await upgradeV3Adapters({
        projectRoot: root,
        platforms: ['cursor'],
        dryRun: true,
      });
      expect(
        await install(root, 'cursor', {
          confirm: true,
          operationId: preview.operationId,
          session: sessionId,
          client: 'fixture',
        }),
      ).toBe(0);
      const cursorRule = await readFile(
        path.join(root, '.cursor', 'rules', 'starcode-continuity.mdc'),
        'utf8',
      );
      expect(cursorRule).toContain('# starcode bootstrap');
      expect(
        parseSchemaManifest(
          JSON.parse(
            await readFile(path.join(root, '.starcode', 'schema.json'), 'utf8'),
          ),
        ).managedAdapters,
      ).toMatchObject({ codex: '3', cursor: '3' });
      await expect(
        readFile(path.join(root, '.starcode', 'config.json'), 'utf8'),
      ).rejects.toThrow();
    } finally {
      logs.mockRestore();
      errors.mockRestore();
    }
  });

  it.each(V3_ADAPTER_PLATFORMS)(
    'applies the common V3 bootstrap contract for %s',
    async (platform: PlatformName) => {
      await init(root, { v3: true });

      const installed = await installV3Adapter(root, platform);
      expect(installed).toMatchObject({
        installed: true,
        ready: true,
        version: '3',
        capabilities: {
          sessionIdentity: 'explicit-required',
          sessionHook: false,
          promptHook: false,
        },
      });
      const target = path.join(root, installed.target);
      const bootstrap = await readFile(target, 'utf8');
      expect(bootstrap).toContain('# starcode bootstrap');
      expect(bootstrap).toContain('starcode context show --purpose orient');
      expect(
        bootstrap.indexOf('starcode context index --purpose orient'),
      ).toBeLessThan(
        bootstrap.indexOf('starcode context show --purpose orient'),
      );
      const starEntry = await readFile(
        v3ModeEntryPath(root, platform, 'star'),
        'utf8',
      );
      expect(starEntry).toContain('format: context-index-v1');
      expect(bootstrap).not.toContain('format: context-index-v1');
      expect(bootstrap).toContain('task.workflowMode');
      expect(bootstrap).toContain('task.policyVersions');
      expect(starEntry).toContain(
        'starcode context read <ref> --version <version>',
      );
      expect(bootstrap).not.toContain(
        'starcode context read <ref> --version <version>',
      );
      expect(starEntry).toContain('after context compaction');
      expect(bootstrap).toContain(
        'after context compaction, refresh the index and re-read needed approved constraints',
      );
      expect(starEntry).toContain('--snapshot <snapshot>');
      expect(bootstrap).not.toContain('--snapshot <snapshot>');
      expect(starEntry).toContain('Default to references');
      expect(bootstrap).not.toContain('Default to references');
      expect(starEntry).toContain('relatedDocument');
      expect(bootstrap).not.toContain('relatedDocument');
      expect(bootstrap).toContain(
        'unavailable/stale/privacy error is not permission',
      );
      expect(starEntry).toContain(
        'not a verified host injection or file-write guard',
      );
      expect(bootstrap).not.toContain(
        'not a verified host injection or file-write guard',
      );
      expect(bootstrap).toContain(
        './node_modules/.bin/starcode` when it exists, otherwise use `starcode',
      );
      expect(bootstrap).toContain(
        'In every command below, `starcode` means that selected binary',
      );
      expect(bootstrap).toContain(
        'starcode context session show --session <id> --client <client> --json',
      );
      expect(bootstrap).toContain('--session <id>');
      expect(bootstrap).toContain('starcode status --brief --json');
      expect(bootstrap).toContain('starcode design context --json');
      expect(bootstrap).toContain('`guidance` and `constraints`');
      expect(bootstrap).toContain('present 2-3 distinct directions');
      expect(bootstrap).toContain(
        'without an operator-selected visual direction',
      );
      expect(bootstrap).toContain('wait for the choice');
      expect(bootstrap).toContain(
        'broad adjectives such as clean, modern or premium are not a selection',
      );
      expect(bootstrap).toContain('continue directly for scoped UI fixes');
      expect(bootstrap).toContain('Never use emoji as interface icons');
      expect(bootstrap).toContain(
        'Emoji remain allowed inside user-authored content',
      );
      expect(bootstrap).toContain('never fall back to emoji');
      expect(bootstrap).toContain('starcode secret --help');
      expect(bootstrap).toContain('never ask for real secret values in chat');
      expect(bootstrap).toContain(
        'snapshot already obtained in this conversation',
      );
      expect(bootstrap).toContain(
        'In operator-facing narration, say `starcode`',
      );
      expect(bootstrap).toContain(
        'Every code change requires a formal workflow',
      );
      expect(bootstrap).toContain('workflow create star "<task>" --delivery');
      expect(bootstrap).toContain(
        'workflow show <TaskRef> --require-execution',
      );
      expect(bootstrap).not.toContain(
        'Ordinary Solo work requires no actor identity',
      );
      expect(bootstrap).toContain(
        'Never edit code without an approved execution plan',
      );
      expect(bootstrap).toContain(
        'A supplied instruction is not automatically sound',
      );
      expect(bootstrap).toContain(
        'classify each remaining unknown as blocking, recommendable, or defaultable',
      );
      expect(bootstrap).toContain(
        'Continue when existing authorization covers the action and its factual premises remain unchanged',
      );
      expect(bootstrap).toContain(`- ${ACCEPTED_STATE_NARRATIVE_GUIDANCE}`);
      expect(bootstrap.split(ACCEPTED_STATE_NARRATIVE_GUIDANCE)).toHaveLength(
        2,
      );
      expect(bootstrap).not.toContain('starcode-progress-data');
      expect(bootstrap).not.toContain('project:engineering-execution-quality');
      expect(bootstrap).not.toContain('project:documentation-handoff-policy');
      expect(bootstrap).toContain('Pause the affected action');
      expect(bootstrap).toContain(
        'authorization reuse never invents an approval',
      );
      expect(bootstrap).toContain(
        'stop governance discovery and state creation only',
      );
      expect(bootstrap).toContain(
        'Read-only questions and local `starps` scans need no actor',
      );
      expect(bootstrap).toContain('Mutate Continuity authority only');
      expect(bootstrap).toContain(
        'Edit project code and documentation with normal tools',
      );
      expect(bootstrap).toContain('Reuse the active or supplied TaskRef');
      expect(bootstrap).toContain('Never silently downgrade a mode');
      expect(bootstrap).toContain('activeTask.workflowMode');
      expect(bootstrap).toContain('activeTask.governance.policyVersions');
      expect(bootstrap).toContain('activeTask.governance.planDecision');
      expect(bootstrap).toContain(
        '`solo_handoff` uses `starsolo` with inherited commitments',
      );
      expect(bootstrap).toContain(
        'preserve old policies and any `plan_only` decision',
      );
      expect(bootstrap).toContain(
        path
          .relative(root, v3ModeEntryPath(root, platform, 'star'))
          .split(path.sep)
          .join('/'),
      );
      expect(bootstrap).toContain(
        'explicitly asking for research, a plan, architecture, migration design, or formal acceptance authorizes the `star` planning path',
      );
      expect(bootstrap).toContain(
        'For governed task work only, if status has no `identity.actorId`',
      );
      expect(bootstrap).toContain('A Solo request cannot waive a workflow.');
      expect(bootstrap).toContain('starcode team identity create --name');
      expect(bootstrap).toContain(
        '`task: null` and `STARCODE_TASK_REQUIRED` do not make a session stale',
      );
      expect(bootstrap).toContain(
        'Do not probe workflow subcommands to work around `STARCODE_TASK_REQUIRED`',
      );
      expect(bootstrap).toContain(
        'An explicitly invoked original `star`, `starba`, `starteam`, `starps`, or `starsolo` entry supplies its authorized action',
      );
      expect(bootstrap).toContain(
        'before the operator explicitly requests task work, do not run `starcode init`, `starcode migrate`, `starcode workflow`',
      );
      expect(bootstrap).toContain(
        'an `export` inside one command tool does not persist to later command tools',
      );
      expect(bootstrap).toContain(
        'reuse any explicit session ID already returned in this conversation',
      );
      expect(bootstrap).not.toMatch(/\bV3\b/);
      expect(bootstrap).not.toContain('.starcode/state.json');
      expect(bootstrap).not.toContain('currentMode');
      expect(bootstrap).not.toContain(
        'Discovery produces evidence and recommendations, never execution authority.',
      );
      const bootstrapSessionCommands = Array.from(
        bootstrap.matchAll(/`(starcode [^`\n]*--session <id>[^`\n]*)`/g),
        (match) => match[1] ?? '',
      );
      expect(bootstrapSessionCommands.length).toBeGreaterThan(0);
      expect(
        bootstrapSessionCommands.every((command) =>
          command.includes('--client'),
        ),
      ).toBe(true);
      if (platform === 'claude-code') {
        expect(installed.target).toBe('CLAUDE.md');
        expect(bootstrap).toContain('starcode:continuity:claude:start');
      }
      if (platform === 'codex') {
        expect(installed.target).toBe('AGENTS.md');
        expect(bootstrap).toContain('starcode:continuity:codex:start');
      }
      if (platform === 'dsh') {
        expect(installed.target).toBe('AGENTS.md');
        expect(bootstrap).toContain('starcode:continuity:dsh:start');
        expect(bootstrap).toContain('--client dsh');
      }

      for (const mode of V3_MODE_NAMES) {
        const entry = await readFile(
          v3ModeEntryPath(root, platform, mode),
          'utf8',
        );
        expect(entry).toContain('## Bounded context protocol');
        expect(entry).toContain(
          'starcode context index --document <relatedDocument>',
        );
        expect(entry).toContain('read or batch item returns `relatedDocument`');
        expect(entry).toContain(
          'required global sections and dependencies before acting',
        );
        expect(entry).toContain('approved plan, full scope and checkpoint');
        expect(entry).toContain(
          'Preserve existing policy, revision, plan approval',
        );
        expect(entry).toContain('Do not refresh every tool call');
        expect(entry).not.toContain('starcode progress preview');
        expect(entry).not.toContain('without model calls');
        expect(entry).not.toContain('Never inject the HTML or full page JSON');
        expect(bootstrap).not.toContain('starcode progress preview');
        expect(bootstrap).not.toContain(
          'Never inject the HTML or full page JSON',
        );
        expect(entry).toContain('Only an older CLI without index support');
        if (
          platform === 'claude-code' ||
          platform === 'codex' ||
          platform === 'zcode' ||
          platform === 'dsh'
        ) {
          expect(entry).toContain(`name: ${mode}`);
        }
        if (platform === 'dsh') {
          expect(entry).toContain('disable-model-invocation: true');
          expect(entry).toContain('user-invocable: true');
          if (mode !== 'starps') expect(entry).toContain('--client dsh');
          expect(v3ModeEntryPath(root, platform, mode)).toContain(
            path.join('.dsh', 'skills'),
          );
        }
        const description = entry.match(/^description: "([^"]+)"$/m)?.[1];
        expect(description).toContain('starcode');
        expect(description).not.toContain('V3');
        expect(entry).toContain('# starcode mode');
        expect(entry).toContain('./node_modules/.bin/starcode` when it exists');
        expect(entry).toContain(
          'replace the literal `starcode` with that selected binary path',
        );
        expect(entry).toContain('## Enter through starcode');
        expect(entry).toContain('In operator-facing narration, say `starcode`');
        expect(entry).not.toMatch(/\bV3\b/);
        expect(entry).toContain('starcode status --brief --json');
        expect(entry).toContain(
          'snapshot already obtained in this conversation',
        );
        expect(entry).not.toContain('.starcode/state.json');
        if (mode !== 'starps') {
          const sessionCommands = Array.from(
            entry.matchAll(/`(starcode [^`\n]*--session <id>[^`\n]*)`/g),
            (match) => match[1] ?? '',
          );
          expect(sessionCommands.length).toBeGreaterThan(0);
          expect(
            sessionCommands.every((command) => command.includes('--client')),
          ).toBe(true);
        }
        if (mode !== 'star') {
          expect(entry).not.toContain('starcode-progress-data');
          expect(entry).not.toContain('project:engineering-execution-quality');
        }
        if (mode === 'star') {
          expect(entry).toContain(
            '仅用于显式启用模块交付策略的新 `/star` 任务',
          );
          expect(entry).toContain('这些任务的 Solo handoff 继承相同的交付标准');
          expect(entry).toContain('otherwise `doc/`');
          expect(entry).toContain('including an existing `docs/`');
          expect(entry).toContain('without making a duplicate');
          expect(entry).toContain('The bound plan must not exist only in chat');
          expect(entry).toContain('task-owned plan commit');
          expect(entry).toContain('For delivery policy 3 only');
          expect(entry).toContain('被忽略不代表本地不可读');
          expect(entry).toContain('Do not invent the architecture');
          expect(entry).toContain('credentials, accounts or secrets');
          expect(entry).toContain(
            'force-add private files (including ignored `架构/` or `项目接口/` files)',
          );
          expect(entry).toContain('starcode-progress-data');
          expect(entry).toContain(
            'without blocking development or guessing HTML',
          );
          expect(entry).toContain('business decisions');
          expect(entry).toContain('交付未发布');
          expect(entry).toContain('not a completed versioned delivery');
          expect(entry).toContain('优先定位并修复根因，避免治标不治本');
          expect(entry).toContain(
            '完整性校验、缓存键、证据适用性和发布溯源仍可使用哈希',
          );
          expect(entry).toContain(
            '完整 diff 审核、跨阶段恢复读回和证据适用性检查仍须执行',
          );
          expect(entry).toContain(
            'Restore the existing task and its original policy',
          );
          expect(entry).toContain('do not omit a required stage');
          expect(entry).toContain(
            'stable IDs F-1 through F-3 (zero findings is valid)',
          );
          expect(entry).toContain(
            'At material stage boundaries, waits and handoffs',
          );
          expect(entry).toContain(
            'source, dependency or relevant environment changes',
          );
          expect(entry).toContain(
            'Missing optional Skills do not erase authorization or valid evidence',
          );
          expect(entry).toContain(
            'Preserve user-required tools, exact acceptance methods and observation surfaces',
          );
          expect(entry).toContain(
            'Passing local unit tests does not establish project-level acceptance',
          );
          expect(entry).toContain(
            'unless independent review is explicitly required',
          );
          expect(entry).toContain(
            'One total review does not forbid necessary checks',
          );
          expect(entry).toContain(
            'use resolved finding IDs instead of dropping issues',
          );
          expect(entry).toContain(
            'Closing a finding never substitutes for the required renewed acceptance evidence',
          );
          expect(entry).toContain(
            'keep their current verification/review apply and completion protocol',
          );
          expect(entry).toContain('read-only project orientation');
          expect(entry).toContain(
            'without creating an actor, session, TaskRef, or workflow',
          );
          expect(entry).toContain('internal IDs and digests');
          expect(entry).toContain(
            'must contain exactly one item for each dimension',
          );
          expect(entry).toContain('platform');
          expect(entry).toContain('core_scope');
          expect(entry).toContain('technical_stack');
          expect(entry).toContain('data_and_persistence');
          expect(entry).toContain('performance');
          expect(entry).toContain('compatibility');
          expect(entry).toContain('security');
          expect(entry).toContain('"status": "confirmed"');
          expect(entry).toContain('"rationale": "..."');
          expect(entry).toContain('acceptanceCriteria');
          expect(entry).toContain('"method": "automated"');
          expect(entry).toContain('"verificationSurfaces"');
          expect(entry).toContain(
            "clears this session's active workflow pointer",
          );
          expect(entry).toContain('run a decision-readiness gate');
          expect(entry).toContain(
            'Do not ask ceremonial questions or manufacture alternatives when the request is already clear and sound.',
          );
          expect(entry).toContain(
            'Classify unresolved decisions as blocking, recommendable, or defaultable.',
          );
          expect(entry).toContain('2–3 bounded options');
          expect(entry).toContain(
            'stop before requirements finalization, explain the missing decision, ask focused questions, and wait for the user answer.',
          );
          expect(entry).toContain(
            'never turn an unverified assumption into confirmed scope or confirmed coverage.',
          );
          expect(entry).toContain(
            'workflow requirements <namespace:ULID> draft --file <requirements.json>',
          );
          expect(entry).toContain(
            'another session can resume the exact clarification state',
          );
          expect(entry).toContain(
            'summarize the resolved requirements and any remaining defaults',
          );
          expect(entry).toContain(
            'authorization reuse never invents an approval',
          );
          expect(entry).toContain('starcode context glossary add');
          expect(entry).toContain(
            'Never write to the glossary without operator confirmation.',
          );
          expect(entry).toContain('delete-first');
          expect(entry).toContain('old-path negative failure');
          expect(entry).toContain('>=800/1200 lines');
          expect(entry).toContain('stale handoff/plan claims');
          expect(entry).toContain('write-authorized');
          expect(entry).toContain(
            'in read-only mode, pinpoint the claim/record without editing',
          );
        }
        if (mode === 'starba') {
          expect(entry).toContain(
            'A standalone audit needs no actor, session, TaskRef or workflow',
          );
          expect(entry).toContain(
            'An audit of a Star task never changes it into starba',
          );
          expect(entry).toContain(
            'establish the expected behavior from reproducible evidence',
          );
          expect(entry).toContain(
            'ask one focused question and wait instead of inventing product behavior',
          );
          expect(entry).toContain('explicit but unsound fix instruction');
          expect(entry).toContain('workflow verify <namespace:ULID> apply');
          expect(entry).toContain('do not fabricate a Star plan decision');
          expect(entry).toContain('manual_test_required');
          expect(entry).toContain(
            'does not replace its parent task acceptance',
          );
          expect(entry).toContain('trace to the canonical owner');
          expect(entry).toContain('Anti-Disguise check');
          expect(entry).toContain('falsifying check');
          expect(entry).toContain('stale handoff/plan claims');
          expect(entry).toContain('write-authorized');
          expect(entry).toContain(
            'in read-only mode, pinpoint the claim/record without editing',
          );
        }
        if (mode === 'star' || mode === 'starba') {
          for (const instruction of REVIEW_GUIDANCE) {
            expect(entry).toContain(instruction);
          }
          expect(entry).not.toContain('with at most three new findings');
          expect(entry).toContain('same root cause');
          expect(entry).toContain('unverified acceptance');
        }
        if (mode === 'starps') {
          expect(entry).toContain(
            'A local scan needs no TaskRef, actor identity, or explicit session',
          );
          expect(entry).toContain(
            'do not require a TaskRef, workflow revision, actor, or session',
          );
          expect(entry).not.toContain('For every mutation, use the TaskRef');
        }
        if (mode === 'starsolo') {
          expect(entry).toContain(
            'Every code change requires a formal workflow',
          );
          expect(entry).not.toContain('Ordinary focused work needs no TaskRef');
          expect(entry).toContain('Small fixes have no exemption');
          expect(entry).toContain('required acceptance and review commitments');
          expect(entry).toContain(
            'An ineligible transition does not authorize another mode',
          );
          expect(entry).toContain(
            'workflow handoff <namespace:ULID> --complete',
          );
          expect(entry).toContain('inspect the task-owned diff');
          expect(entry).toContain('record formal verification and review');
          expect(entry).toContain(
            'Missing, failed or stale evidence blocks completion',
          );
          expect(entry).toContain('Inherited planning policy 3');
          expect(entry).toContain('before handoff --complete');
          expect(entry).toContain('Every governed handoff mutation requires');
          expect(entry).toContain(
            'assess both clarity and soundness using the project facts',
          );
          expect(entry).toContain(
            'classify the rest as blocking, recommendable, or defaultable',
          );
          expect(entry).toContain('A supplied implementation direction');
          expect(entry).toContain(
            'recommend `/star`, explain the trigger, and wait for the operator to choose',
          );
          expect(entry).toContain(
            'Detect those governance triggers after the smallest fact check needed',
          );
        }
        if (mode === 'star' || mode === 'starteam' || mode === 'starsolo') {
          expect(entry).toContain('.starcode/shared/context/glossary.json');
          expect(entry).toContain('prefer its confirmed terms');
        }
        if (mode === 'star' || mode === 'starteam') {
          expect(entry).toContain(
            'Discovery produces evidence and recommendations, never execution authority.',
          );
          expect(entry).toContain('`repository_fact`');
          expect(entry).toContain('`domain_hypothesis`');
          expect(entry).toContain(
            'an unverified domain hypothesis becomes a focused question, never a fact',
          );
          expect(entry).toContain(
            'Accepted scope or behavior findings enter `confirmedScope` and the matching `acceptanceCriteria`',
          );
          expect(entry).toContain(
            'accepted technical choices enter `technicalDecisions`',
          );
          expect(entry).toContain(
            'Only explicitly excluded behavior enters `excludedScope`',
          );
          expect(entry).toContain('`implementationScope`');
        }
        if (mode === 'star') {
          expect(entry).toContain(
            'upgraded, already-running local `star` task has no executable implementation scope',
          );
          expect(entry).toContain('exact unchanged current plan');
          expect(entry).toContain('repo-relative path or glob');
          expect(entry).toContain('"surface": "real_http"');
          expect(entry).toContain('self-declared');
          expect(entry).toContain('uncommitted outside-scope');
          expect(entry).toContain('exit code 0');
          expect(entry).toContain('review_incomplete');
          expect(entry).toContain('completion, a commit, or a PR');
          expect(entry).toContain('accepted requirements and plan');
          expect(entry).toContain(
            'observed final state after available readback',
          );
          expect(entry).toContain('task-owned diff from the bound `baseHead`');
          expect(entry).toContain(
            'Preserve failures, blockers, compatibility or migration facts',
          );
          expect(entry).toContain('report it as unverified');
        }
        if (mode === 'starteam') {
          expect(entry).toContain(
            'same decision-readiness gate as `star` before finalizing requirements',
          );
          expect(entry).toContain(
            'commit the resulting `.starcode/shared` authority changes',
          );
          expect(entry).toContain(
            '`starcode team sync push <shared:ULID> --expected-task-revision <n>`',
          );
          expect(entry).toContain(
            'with the unchanged task revision to rebind the remote code head',
          );
          expect(entry).toContain(
            'ownership conflict, or new unauthorized impact remains',
          );
          expect(entry).toContain(
            'do not leave ownership questions or partial answers only in chat history',
          );
          expect(entry).toContain('Before any handoff, commit, or PR');
          expect(entry).toContain(
            'current authoritative task and handoff state plus the task-owned diff',
          );
          expect(entry).toContain(
            'accepted requirements, the observed final state after available readback',
          );
          expect(entry).toContain(
            'Preserve failures, blockers, incomplete work, compatibility and migration facts, audit evidence',
          );
          expect(entry).toContain(
            'every formal handoff status and resolution reason',
          );
          expect(entry).toContain('mark it unverified');
        }
        if (mode === 'starsolo') {
          expect(entry).not.toContain(
            'Discovery produces evidence and recommendations, never execution authority.',
          );
          expect(entry).not.toContain(
            'Accepted scope or behavior findings enter `confirmedScope`',
          );
        }
        if (mode === 'star' || mode === 'starba' || mode === 'starteam') {
          expect(entry).toContain(`starcode workflow create ${mode}`);
          expect(entry).toContain('For every Continuity authority mutation');
          expect(entry).toContain(
            'Project code and documentation edits use normal tools',
          );
          expect(entry).toContain(
            'Continue when existing authorization covers the action',
          );
          expect(entry).toContain(
            'authorization reuse never invents an approval',
          );
        }
      }

      // Installation is an idempotent bootstrap renderer, not task authority.
      await installV3Adapter(root, platform);
      expect(await inspectV3Adapter(root, platform)).toMatchObject({
        installed: true,
        ready: true,
      });
      await expect(
        readFile(path.join(root, '.starcode', 'state.json'), 'utf8'),
      ).rejects.toThrow();

      await removeV3Adapter(root, platform);
      expect(await inspectV3Adapter(root, platform)).toMatchObject({
        installed: false,
        ready: false,
      });
      if (
        platform !== 'codex' &&
        platform !== 'zcode' &&
        platform !== 'kimi-code'
      ) {
        await expect(
          readFile(v3ModeEntryPath(root, platform, 'star'), 'utf8'),
        ).rejects.toThrow();
      }
    },
  );

  it('preserves user instructions outside the V3 managed block', async () => {
    await writeFile(path.join(root, 'AGENTS.md'), '# User instructions\n');

    expect(await init(root, { v3: true, platform: 'codex' })).toBe(0);
    expect(await init(root, { v3: true, platform: 'codex' })).toBe(1);
    const agents = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('# User instructions');
    expect(agents.match(/starcode:continuity:codex:start/g)).toHaveLength(1);
  });

  it('keeps the Claude bootstrap always loaded without replacing user memory', async () => {
    const claudeMemory = path.join(root, 'CLAUDE.md');
    await writeFile(claudeMemory, '# User project memory\n\nKeep this rule.\n');

    await installV3Adapter(root, 'claude-code');
    await installV3Adapter(root, 'claude-code');
    const installed = await readFile(claudeMemory, 'utf8');
    expect(installed).toContain('# User project memory');
    expect(installed).toContain('Keep this rule.');
    expect(installed.match(/starcode:continuity:claude:start/g)).toHaveLength(
      1,
    );

    await removeV3Adapter(root, 'claude-code');
    const removed = await readFile(claudeMemory, 'utf8');
    expect(removed).toContain('# User project memory');
    expect(removed).not.toContain('starcode:continuity:claude');
  });

  it('stages the bootstrap and every original mode entry without changing live files', async () => {
    await mkdir(path.join(root, '.starcode'), { recursive: true });

    const staged = await stageV3Adapter(root, 'cursor');

    expect(staged.modeEntries.map((entry) => entry.mode)).toEqual([
      ...V3_MODE_NAMES,
    ]);
    await expect(
      readFile(path.join(root, staged.stagingTarget), 'utf8'),
    ).resolves.toContain('# starcode bootstrap');
    for (const entry of staged.modeEntries) {
      await expect(
        readFile(path.join(root, entry.stagingTarget), 'utf8'),
      ).resolves.toContain(`# starcode mode: ${entry.mode}`);
    }
    await expect(
      readFile(path.join(root, '.cursor', 'commands', 'star.md'), 'utf8'),
    ).rejects.toThrow();
    await expect(
      readFile(
        path.join(root, '.cursor', 'rules', 'starcode-continuity.mdc'),
        'utf8',
      ),
    ).rejects.toThrow();
  });

  it('keeps shared Codex and ZCode original mode entries host-neutral', async () => {
    await init(root, { v3: true });
    await installV3Adapter(root, 'codex');
    const modePath = v3ModeEntryPath(root, 'codex', 'star');
    const afterCodex = await readFile(modePath, 'utf8');
    expect(afterCodex).toContain('--client codex');
    expect(afterCodex).toContain('--client zcode');
    const agentsAfterCodex = await readFile(
      path.join(root, 'AGENTS.md'),
      'utf8',
    );

    await installV3Adapter(root, 'zcode');
    await expect(readFile(modePath, 'utf8')).resolves.toBe(afterCodex);
    const agentsAfterZcode = await readFile(
      path.join(root, 'AGENTS.md'),
      'utf8',
    );
    expect(agentsAfterZcode).toContain('--client codex');
    expect(agentsAfterZcode).toContain('--client zcode');
    expect(agentsAfterCodex).toContain('Codex, ZCode, or Kimi Code');
  });

  it('keeps DSH mode entries isolated from shared agent skills', async () => {
    await init(root, { v3: true });
    await installV3Adapter(root, 'codex');
    const codexModePath = v3ModeEntryPath(root, 'codex', 'star');
    const codexMode = await readFile(codexModePath, 'utf8');

    await installV3Adapter(root, 'dsh');

    await expect(readFile(codexModePath, 'utf8')).resolves.toBe(codexMode);
    const dshModePath = v3ModeEntryPath(root, 'dsh', 'star');
    await expect(readFile(dshModePath, 'utf8')).resolves.toContain(
      'disable-model-invocation: true',
    );
    const agents = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('starcode:continuity:codex:start');
    expect(agents).toContain('starcode:continuity:dsh:start');

    await removeV3Adapter(root, 'dsh');
    await expect(readFile(codexModePath, 'utf8')).resolves.toBe(codexMode);
    await expect(readFile(dshModePath, 'utf8')).rejects.toThrow();
  });

  it('renders the complete plan and local reframe command contracts', async () => {
    await init(root, { v3: true, platform: 'codex' });
    const star = await readFile(v3ModeEntryPath(root, 'codex', 'star'), 'utf8');

    expect(star).toContain(
      'revise --expected-revision <n> --file <repo-relative-plan.md> --scope-file <scope.json> --session <id> --client <active-client>',
    );
    expect(star).toContain(
      'confirm --expected-revision <n> --plan-decision <plan_only|governed_execution> --session <id> --client <active-client>',
    );
    expect(star).toContain(
      'workflow reframe <namespace:ULID> --expected-revision <n> --checkpoint-id <fresh-ULID>',
    );
    expect(star).toContain('stops at Step 2 with draft requirements');
    expect(star).toContain(
      'Do not substitute plan revise, scope-change, or workflow update for reframe.',
    );
    expect(star).toContain(
      'workflow archive <namespace:ULID> show <archive-ULID> --json',
    );
    expect(star).toContain(
      'workflow checkpoint <namespace:ULID> show <checkpoint-ULID> --json',
    );
    expect(star).toContain(
      'operation repair <operation-ULID> --replacement-checkpoint-id <fresh-ULID> --session <id> --client <active-client>',
    );
    expect(star).toContain(
      'limited to that proven reframe checkpoint conflict',
    );
    expect(star).toContain(
      '--delivery --session <id> --client <active-client>',
    );
    expect(star).toContain('one total review (not one per snippet');
    expect(star).toContain('goal → implementation');
    expect(star).toContain('diff → goal');
    for (const mode of V3_MODE_NAMES.filter((mode) => mode !== 'star')) {
      const other = await readFile(
        v3ModeEntryPath(root, 'codex', mode),
        'utf8',
      );
      expect(other).not.toContain('--delivery');
      expect(other).not.toContain('starcode:plan-baseline');
    }
  });

  it('refuses to overwrite a user-authored original mode entry', async () => {
    await init(root, { v3: true });
    const modePath = v3ModeEntryPath(root, 'codex', 'star');
    await mkdir(path.dirname(modePath), { recursive: true });
    await writeFile(modePath, '# My own star skill\n');

    await expect(installV3Adapter(root, 'codex')).rejects.toThrow(
      'STARCODE_V3_MODE_ENTRY_USER_AUTHORED',
    );
    await expect(readFile(modePath, 'utf8')).resolves.toBe(
      '# My own star skill\n',
    );
    await expect(
      readFile(path.join(root, 'AGENTS.md'), 'utf8'),
    ).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a symlinked adapter parent without writing outside the project',
    async () => {
      await init(root, { v3: true });
      const outside = `${root}-outside`;
      await mkdir(outside, { recursive: true });
      try {
        await symlink(outside, path.join(root, '.agents'));

        await expect(installV3Adapter(root, 'codex')).rejects.toThrow(
          'STARCODE_ARTIFACT_PATH_UNSAFE',
        );
        await expect(
          readFile(path.join(outside, 'AGENTS.md')),
        ).rejects.toThrow();
        await expect(
          readFile(path.join(outside, 'skills', 'star', 'SKILL.md')),
        ).rejects.toThrow();
      } finally {
        await rm(outside, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'merges CLAUDE.md -> AGENTS.md into one physical plan and preserves the link',
    async () => {
      const agentsPath = path.join(root, 'AGENTS.md');
      const claudePath = path.join(root, 'CLAUDE.md');
      await writeFile(agentsPath, '# Shared user instructions\n');
      await symlink('AGENTS.md', claudePath);

      const plans = await planV3AdapterUpgradeFiles(root, [
        'claude-code',
        'codex',
      ]);
      const physicalPlans = plans.filter(
        (plan) => plan.resolvedTarget === 'AGENTS.md',
      );
      expect(physicalPlans).toHaveLength(1);
      expect(physicalPlans[0]).toMatchObject({
        target: 'agents',
        beforeContent: '# Shared user instructions\n',
        resolvedTarget: 'AGENTS.md',
        linkIdentities: [{ linkPath: 'CLAUDE.md', linkTarget: 'AGENTS.md' }],
      });
      expect(plans.some((plan) => plan.target === 'claude-skill')).toBe(false);
      const physicalPlan = physicalPlans[0];
      if (physicalPlan === undefined) {
        throw new Error('expected shared physical adapter plan');
      }

      await applyV3AdapterFilePlan(root, physicalPlan);

      expect((await lstat(claudePath)).isSymbolicLink()).toBe(true);
      const content = await readFile(agentsPath, 'utf8');
      expect(content).toContain('# Shared user instructions');
      expect(content).toContain('starcode:continuity:claude:start');
      expect(content).toContain('starcode:continuity:codex:start');
    },
  );

  it.each([
    ['regular', 'read'],
    ['regular', 'publish'],
    ['symlink', 'read'],
    ['symlink', 'publish'],
  ] as const)(
    'rejects a hardlink added after planning a %s target on %s',
    async (kind, operation) => {
      const physicalPath = path.join(root, 'AGENTS.md');
      const aliasPath = path.join(root, 'ALIAS.md');
      const before = '# Original target\n';
      await writeFile(physicalPath, before);
      if (kind === 'symlink') {
        await symlink('AGENTS.md', path.join(root, 'CLAUDE.md'));
      }
      const plans = await planV3AdapterUpgradeFiles(root, [
        kind === 'symlink' ? 'claude-code' : 'codex',
      ]);
      const plan = plans.find(
        (candidate) => candidate.beforeContent === before,
      );
      if (plan === undefined) throw new Error('expected physical adapter plan');
      await link(physicalPath, aliasPath);
      const original = await lstat(physicalPath);
      expect(original.nlink).toBe(2);

      await expect(
        operation === 'read'
          ? readV3AdapterFilePlanContent(root, plan)
          : applyV3AdapterFilePlan(root, plan),
      ).rejects.toThrow('STARCODE_V3_ADAPTER_TARGET_CONFLICT');
      for (const target of [physicalPath, aliasPath]) {
        await expect(readFile(target, 'utf8')).resolves.toBe(before);
        expect(await lstat(target)).toMatchObject({
          ino: original.ino,
          dev: original.dev,
          nlink: 2,
        });
      }
      if (kind === 'symlink') {
        expect(
          (await lstat(path.join(root, 'CLAUDE.md'))).isSymbolicLink(),
        ).toBe(true);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a journaled adapter plan after its symlink is retargeted',
    async () => {
      const agentsPath = path.join(root, 'AGENTS.md');
      const alternatePath = path.join(root, 'ALTERNATE.md');
      const claudePath = path.join(root, 'CLAUDE.md');
      await writeFile(agentsPath, '# Original target\n');
      await writeFile(alternatePath, '# Alternate target\n');
      await symlink('AGENTS.md', claudePath);
      const plans = await planV3AdapterUpgradeFiles(root, ['claude-code']);
      const plan = plans.find((candidate) => candidate.resolvedTarget);
      expect(plan).toBeDefined();
      if (plan === undefined) throw new Error('expected symlink adapter plan');

      await rm(claudePath);
      await symlink('ALTERNATE.md', claudePath);

      await expect(applyV3AdapterFilePlan(root, plan)).rejects.toThrow(
        'STARCODE_V3_ADAPTER_TARGET_CONFLICT',
      );
      await expect(readFile(agentsPath, 'utf8')).resolves.toBe(
        '# Original target\n',
      );
      await expect(readFile(alternatePath, 'utf8')).resolves.toBe(
        '# Alternate target\n',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a journaled adapter plan after its resolved target is removed',
    async () => {
      const agentsPath = path.join(root, 'AGENTS.md');
      const claudePath = path.join(root, 'CLAUDE.md');
      await writeFile(agentsPath, '# Original target\n');
      await symlink('AGENTS.md', claudePath);
      const plans = await planV3AdapterUpgradeFiles(root, ['claude-code']);
      const plan = plans.find((candidate) => candidate.resolvedTarget);
      expect(plan).toBeDefined();
      if (plan === undefined) throw new Error('expected symlink adapter plan');

      await rm(agentsPath);

      await expect(applyV3AdapterFilePlan(root, plan)).rejects.toThrow(
        'STARCODE_ARTIFACT_PATH_UNSAFE',
      );
      expect((await lstat(claudePath)).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a symlink that points outside the project during planning and replay',
    async () => {
      const agentsPath = path.join(root, 'AGENTS.md');
      const claudePath = path.join(root, 'CLAUDE.md');
      const outsidePath = `${root}-outside.md`;
      await writeFile(agentsPath, '# Original target\n');
      await symlink('AGENTS.md', claudePath);
      const plans = await planV3AdapterUpgradeFiles(root, ['claude-code']);
      const plan = plans.find((candidate) => candidate.resolvedTarget);
      expect(plan).toBeDefined();
      if (plan === undefined) throw new Error('expected symlink adapter plan');

      try {
        await writeFile(outsidePath, '# Outside target\n');
        await rm(claudePath);
        await symlink(outsidePath, claudePath);

        await expect(applyV3AdapterFilePlan(root, plan)).rejects.toThrow(
          'STARCODE_ARTIFACT_PATH_UNSAFE',
        );
        await expect(
          planV3AdapterUpgradeFiles(root, ['claude-code']),
        ).rejects.toThrow('STARCODE_ARTIFACT_PATH_UNSAFE');
        await expect(readFile(outsidePath, 'utf8')).resolves.toBe(
          '# Outside target\n',
        );
      } finally {
        await rm(outsidePath, { force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'writes through an in-repo symlinked fixed target and keeps the link',
    async () => {
      await init(root, { v3: true, platform: 'codex' });
      // Repo convention (CLAUDE.md -> AGENTS.md): the link survives and the
      // resolved file receives the managed block beside user content.
      await writeFile(
        path.join(root, 'AGENTS.md'),
        '# shared agent instructions\n',
      );
      await symlink('AGENTS.md', path.join(root, 'CLAUDE.md'));

      await expect(
        installV3Adapter(root, 'claude-code'),
      ).resolves.toMatchObject({ installed: true });
      const entry = await lstat(path.join(root, 'CLAUDE.md'));
      expect(entry.isSymbolicLink()).toBe(true);
      // Reading the link reads the resolved file, so both views agree.
      await expect(
        readFile(path.join(root, 'CLAUDE.md'), 'utf8'),
      ).resolves.toContain('# shared agent instructions');
      const resolved = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
      expect(resolved).toContain('# shared agent instructions');
      expect(resolved).toContain('starcode:continuity:claude:start');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reports an in-repo symlinked fixed target through the inspection API',
    async () => {
      await init(root, { v3: true, platform: 'codex' });
      await symlink('AGENTS.md', path.join(root, 'CLAUDE.md'));

      const found = await inspectUnsafeV3AdapterPaths(root, 'claude-code');
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        relative: 'CLAUDE.md',
        kind: 'symlink',
        finalTarget: true,
      });
      expect(found[0]?.resolvedTo?.endsWith('AGENTS.md')).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'materializes a symlinked fixed target as a regular file with preserved content',
    async () => {
      await init(root, { v3: true, platform: 'codex' });
      await writeFile(
        path.join(root, 'AGENTS.md'),
        '# shared agent instructions\n',
      );
      await symlink('AGENTS.md', path.join(root, 'CLAUDE.md'));

      const found = await inspectUnsafeV3AdapterPaths(root, 'claude-code');
      await replaceUnsafeV3AdapterSymlinks(found);

      const entry = await lstat(path.join(root, 'CLAUDE.md'));
      expect(entry.isSymbolicLink()).toBe(false);
      await expect(
        readFile(path.join(root, 'CLAUDE.md'), 'utf8'),
      ).resolves.toBe('# shared agent instructions\n');

      const status = await installV3Adapter(root, 'claude-code');
      expect(status.ready).toBe(true);
      const content = await readFile(path.join(root, 'CLAUDE.md'), 'utf8');
      expect(content).toContain('# shared agent instructions');
      expect(content).toContain('starcode:continuity:claude:start');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'leaves an escaping symlinked parent unreplaced and still rejects install',
    async () => {
      await init(root, { v3: true });
      const outside = `${root}-outside`;
      await mkdir(outside, { recursive: true });
      try {
        await symlink(outside, path.join(root, '.agents'));

        const found = await inspectUnsafeV3AdapterPaths(root, 'codex');
        expect(found.some((entry) => entry.kind === 'symlink')).toBe(true);
        await replaceUnsafeV3AdapterSymlinks(found);
        await expect(installV3Adapter(root, 'codex')).rejects.toThrow(
          'STARCODE_ARTIFACT_PATH_UNSAFE',
        );
        await expect(
          readFile(path.join(outside, 'AGENTS.md')),
        ).rejects.toThrow();
      } finally {
        await rm(outside, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      }
    },
  );

  it('retires legacy managed entrypoints when repairing an active V3 adapter', async () => {
    await init(root, { v3: true });
    const legacyCodexAlias = path.join(
      root,
      '.agents',
      'skills',
      'mamba',
      'SKILL.md',
    );
    await mkdir(path.dirname(legacyCodexAlias), { recursive: true });
    await writeFile(
      legacyCodexAlias,
      '<!-- Managed by starcode:codex-skill. Do not edit this file manually. -->\nRead `.starcode/state.json`.\n',
    );
    await writeFile(
      path.join(root, 'AGENTS.md'),
      [
        '# User instructions',
        '<!-- starcode:start -->',
        'Read `.starcode/state.json`.',
        '<!-- starcode:end -->',
        '<!-- starcode:zcode:start -->',
        'Also read `.starcode/state.json`.',
        '<!-- starcode:zcode:end -->',
      ].join('\n'),
    );
    await installV3Adapter(root, 'codex');
    const agents = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('# User instructions');
    expect(agents).not.toContain('.starcode/state.json');
    const codexAlias = await readFile(legacyCodexAlias, 'utf8');
    expect(codexAlias).toContain('# starcode mode compatibility alias');
    expect(codexAlias).toContain('public starcode mode `starba`');
    expect(codexAlias).not.toContain('.starcode/state.json');
    await removeV3Adapter(root, 'codex');
    await expect(readFile(legacyCodexAlias, 'utf8')).rejects.toThrow();

    await mkdir(path.join(root, '.cursor', 'rules'), { recursive: true });
    await writeFile(
      path.join(root, '.cursor', 'rules', 'starcode-context.mdc'),
      '<!-- Managed by starcode:cursor-rule. Do not edit this marker. -->\nRead `.starcode/state.json`.\n',
    );
    const legacyCursorAlias = path.join(
      root,
      '.cursor',
      'rules',
      'starcode-mamba.mdc',
    );
    await writeFile(
      legacyCursorAlias,
      '<!-- Managed by starcode:cursor-rule. Do not edit this marker. -->\nRead `.starcode/state.json`.\n',
    );
    await installV3Adapter(root, 'cursor');
    const cursorRule = await readFile(
      path.join(root, '.cursor', 'rules', 'starcode-context.mdc'),
      'utf8',
    );
    expect(cursorRule).toContain('alwaysApply: false');
    expect(cursorRule).not.toContain('.starcode/state.json');
    const cursorAlias = await readFile(legacyCursorAlias, 'utf8');
    expect(cursorAlias).toContain('Use the `/starba` starcode mode command.');
    expect(cursorAlias).not.toContain('.starcode/state.json');
    await removeV3Adapter(root, 'cursor');
    await expect(
      readFile(
        path.join(root, '.cursor', 'rules', 'starcode-context.mdc'),
        'utf8',
      ),
    ).rejects.toThrow();
    await expect(readFile(legacyCursorAlias, 'utf8')).rejects.toThrow();

    await mkdir(path.join(root, '.claude', 'skills', 'solo'), {
      recursive: true,
    });
    await writeFile(
      path.join(root, '.claude', 'skills', 'solo', 'SKILL.md'),
      '<!-- Managed by starcode:claude-skill. Do not edit this marker. -->\nRead `.starcode/state.json`.\n',
    );
    await mkdir(path.join(root, '.claude'), { recursive: true });
    await writeFile(
      path.join(root, '.claude', 'settings.json'),
      `${JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node ".starcode/hooks/session-start.mjs"',
                },
                { type: 'command', command: 'node user-hook.mjs' },
              ],
            },
          ],
        },
      })}\n`,
    );
    await installV3Adapter(root, 'claude-code');
    const settings = await readFile(
      path.join(root, '.claude', 'settings.json'),
      'utf8',
    );
    expect(settings).not.toContain('session-start.mjs');
    expect(settings).toContain('node user-hook.mjs');
    await expect(
      readFile(
        path.join(root, '.claude', 'skills', 'solo', 'SKILL.md'),
        'utf8',
      ),
    ).resolves.toContain('# starcode mode compatibility alias');
    await removeV3Adapter(root, 'claude-code');
    await expect(
      readFile(
        path.join(root, '.claude', 'skills', 'solo', 'SKILL.md'),
        'utf8',
      ),
    ).rejects.toThrow();
  });

  it('stages a dual-read adapter candidate without changing the live target', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await init(root, { v3: true })).toBe(0);
      const schemaPath = path.join(root, '.starcode', 'schema.json');
      const manifest = JSON.parse(await readFile(schemaPath, 'utf8'));
      await writeFile(
        schemaPath,
        `${JSON.stringify(
          {
            ...manifest,
            activationState: 'dual_read',
            activatedAt: null,
            legacyBaseline: {
              stateDigest: `sha256:${'a'.repeat(64)}`,
              workflowIndexDigest: `sha256:${'b'.repeat(64)}`,
            },
          },
          null,
          2,
        )}\n`,
      );
      const liveAgents = '# User instructions\n';
      await writeFile(path.join(root, 'AGENTS.md'), liveAgents);

      expect(await install(root, 'codex', { shadow: true })).toBe(0);
      await expect(
        readFile(path.join(root, 'AGENTS.md'), 'utf8'),
      ).resolves.toBe(liveAgents);
      await expect(
        readFile(
          path.join(
            root,
            '.starcode',
            'staging',
            'adapters',
            'continuity',
            'codex',
            'AGENTS.md',
          ),
          'utf8',
        ),
      ).resolves.toContain('# starcode bootstrap');
      expect(logs.mock.calls.flat().join(' ')).toContain(
        'staged for shadow comparison',
      );
    } finally {
      logs.mockRestore();
      errors.mockRestore();
    }
  });

  it('persists detected project facts and refreshes them without legacy state', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await mkdir(path.join(root, 'src'));
      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({ dependencies: { react: '^19.0.0' } }),
      );
      expect(await init(root, { v3: true })).toBe(0);

      const initialFacts = JSON.parse(
        await readFile(
          path.join(root, '.starcode', 'shared', 'context', 'project.json'),
          'utf8',
        ),
      );
      expect(initialFacts).toMatchObject({
        schemaVersion: 1,
        revision: 1,
        trust: 'detected',
        profile: {
          projectKind: 'web',
          languages: ['JavaScript/TypeScript'],
          frameworks: ['React'],
          sourceRoots: ['src'],
        },
      });

      await writeFile(
        path.join(root, 'package.json'),
        JSON.stringify({
          dependencies: { react: '^19.0.0', tailwindcss: '^4.0.0' },
        }),
      );
      expect(await refreshProject(root)).toBe(0);
      const refreshedFacts = JSON.parse(
        await readFile(
          path.join(root, '.starcode', 'shared', 'context', 'project.json'),
          'utf8',
        ),
      );
      expect(refreshedFacts).toMatchObject({
        revision: 2,
        profile: { frameworks: ['React', 'Tailwind CSS'] },
        uiLibrary: 'Tailwind CSS',
      });
      await expect(
        readFile(path.join(root, '.starcode', 'state.json'), 'utf8'),
      ).rejects.toThrow();
    } finally {
      logs.mockRestore();
      errors.mockRestore();
    }
  });

  it('lists and removes only V3 bootstrap files without treating V3 authority as legacy state', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await init(root, { v3: true, platform: 'codex' })).toBe(0);
      expect(await listPlatforms(root)).toBe(0);
      expect(logs.mock.calls.flat().join(' ')).toContain(
        'Available platforms (starcode bootstrap)',
      );
      expect(logs.mock.calls.flat().join(' ')).toContain('codex');

      expect(await uninstall(root, 'codex', { force: true })).toBe(0);
      await expect(
        readFile(path.join(root, 'AGENTS.md'), 'utf8'),
      ).rejects.toThrow();
      await expect(
        readFile(path.join(root, '.starcode', 'schema.json'), 'utf8'),
      ).resolves.toContain('v3_active');
      expect(await uninstall(root, undefined, { all: true })).toBe(
        EXIT_V3_AUTHORITY_PROTECTED,
      );
      expect(errors.mock.calls.flat().join('\n')).toContain(
        'context compact --dry-run',
      );
      expect(errors.mock.calls.flat().join('\n')).not.toContain(
        'archive/migration workflow',
      );
    } finally {
      logs.mockRestore();
      errors.mockRestore();
    }
  });
});
