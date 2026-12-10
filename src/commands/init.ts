import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  inspectStarcodeLayout,
  scanLegacyAuthority,
} from '../context/layout.js';
import { parseSchemaManifest } from '../context/manifest.js';
import { validateClaudeCodeSettings } from '../installers/claude-code.js';
import { installStarcodeCore } from '../installers/common.js';
import { STARCODE_CURSOR_RULE_FILES } from '../installers/cursor.js';
import { MODE_NAMES } from '../installers/mode-skills.js';
import { isPlatformPresent } from '../installers/platform-status.js';
import {
  type PlatformName,
  getPlatformInstaller,
  getPlatformInstallers,
} from '../installers/registry.js';
import {
  type V3UnsafeAdapterPath,
  V3_ADAPTER_VERSION,
  assertV3AdapterInstallable,
  inspectUnsafeV3AdapterPaths,
  inspectV3Adapter,
  replaceUnsafeV3AdapterSymlinks,
  writeThroughResolvedPath,
} from '../installers/v3-adapter.js';
import { detectTeamStatus } from '../system/detect-team.js';
import { detectSystemDeps } from '../system/detect.js';
import {
  checkPreviousGovernance,
  discoverProjectDocuments,
} from '../system/document-onboarding.js';
import {
  type InitLocale,
  type InitPrompter,
  createTerminalPrompter,
  detectInitLocale,
  detectPlatformHints,
  parsePlatformSelection,
} from '../system/init-onboarding.js';
import {
  detectProjectProfile,
  hasProjectEvidence,
  primaryUiLibrary,
} from '../system/project-profile.js';
import { scanAesthetics } from '../system/scan-aesthetics.js';
import type { UpgradePrompter } from '../system/upgrade-onboarding.js';
import { ALL_AGENTS } from '../templates/agents/index.js';
import { VERSION } from '../version.js';
import { upgrade } from './upgrade.js';
import { initializeV3Project } from './v3-init.js';

/**
 * 退出码契约见 docs/workflows.md。
 */
export const EXIT_OK = 0;
export const EXIT_ALREADY_INITIALIZED = 1;
export const EXIT_NOT_A_PROJECT_DIR = 2;
export const EXIT_USER_CANCEL = 3;
export const EXIT_NETWORK_ERROR = 4;
export const EXIT_INIT_FAILED = 5;

const DEFAULT_INIT_PLATFORM: PlatformName = 'claude-code';

/**
 * starcode state 文件的内容。
 *
 * 字段命名采用 camelCase（JSON 输出），与 docs/12-lifecycle.md
 * 的 SessionStart hook 读取逻辑（json_get "currentMode"）保持一致。
 *
 * MVP-2 新增字段（currentTask / currentWorkflowMode / skippedSteps /
 * teamModeAutoDetected / contributors）支持 /star /starba 流程和团队检测。
 */
export interface StarcodeState {
  version: string;
  currentMode: 'solo' | 'star' | 'mamba' | 'starteam' | 'starps';
  lastMode: 'solo' | 'star' | 'mamba' | 'starteam' | 'starps';
  /** Initial/default adapter platform. Installed platforms live in config.json. */
  platform: PlatformName;
  initializedAt: string;
  techStack: string;
  uiLibrary: string;
  // MVP-2: workflow 状态
  currentTask: string | null;
  currentWorkflowMode: 'star' | 'mamba' | 'starteam' | null;
  skippedSteps: string[];
  /** Confirmed /star plan currently being implemented in lightweight solo mode. */
  activeSoloPlan: { taskId: string; planVersion: number } | null;
  // MVP-2: 团队检测
  teamModeAutoDetected: boolean;
  contributors: number;
  /** Whether init started from an empty directory rather than detected project files. */
  projectMode?: 'generic' | 'detected';
}

export interface InitOptions {
  dryRun?: boolean;
  json?: boolean;
  /** Injectable existing-project update menu. */
  upgradePrompter?: UpgradePrompter;
  /** --force: 覆盖已有配置 */
  force?: boolean;
  /** --yes: 跳过通用项目确认；CI 仍需显式指定平台 */
  yes?: boolean;
  /** --team / --no-team: 强制启用/禁用团队模式（MVP-2）*/
  team?: boolean;
  /** First initialization only; explicit opt-in, separate scopes. */
  sharedPrivacy?: boolean;
  /** --style <name>: 指定审美风格（MVP-2）*/
  style?: string;
  /** --platform <platform>: initial adapter platform (MVP-3) */
  platform?: string;
  /** --empty: allow a safe, empty directory to become a generic project. */
  empty?: boolean;
  /** --lang <locale>: onboarding language (zh-CN or en). */
  lang?: string;
  /** Explicitly use the greenfield V3 initialization journal. */
  v3?: boolean;
  /** Explicit compatibility escape hatch for the legacy initializer. */
  legacy?: boolean;
  /** Internal marker for the public CLI entry point. */
  fromCli?: boolean;
  /** Internal CLI flag controlling prompts, never the storage authority. */
  interactive?: boolean;
  /** Injectable prompt adapter for terminal and tests. */
  prompter?: InitPrompter;
}

/** Both API and CLI use the journaled V3 layout unless legacy is explicit. */
export function resolveInitAuthority(options: InitOptions): 'legacy' | 'v3' {
  if (options.legacy) return 'legacy';
  return 'v3';
}

/**
 * `starcode init` 命令（完整版）。
 *
 * 职责见 docs/12-lifecycle.md：
 * 1. 检测可选系统依赖（git）
 * 2. 检测中立 project profile（类型、语言、框架与验证能力）
 * 3. 创建 8 个文件/目录（.starcode/ + .claude/）
 * 4. 支持 --force / --yes / --team / --style 参数
 *
 * MVP-1 实现范围：
 * - ✅ 跨平台可选依赖检测 + 安全降级
 * - ✅ 跨常见生态的保守 project profile 检测
 * - ✅ 创建 8 个文件
 * - ✅ --force / --yes 参数
 * - ✅ --team / --no-team / --style 参数（MVP-2）
 * - ✅ 空目录确认与多平台交互选择
 *
 * @param rootDir 目标项目根目录，默认 process.cwd()
 * @param options CLI 参数
 * @returns 退出码（见上方常量）
 */
export async function init(
  rootDir: string = process.cwd(),
  options: InitOptions = {},
): Promise<number> {
  try {
    await checkPreviousGovernance(rootDir);
  } catch (error) {
    printV3InitError(error);
    return EXIT_INIT_FAILED;
  }
  if (options.dryRun) {
    try {
      if (options.v3 && options.legacy)
        throw new Error('STARCODE_INIT_CONFLICTING_AUTHORITY');
      const documents = await discoverProjectDocuments(rootDir);
      console.log(
        JSON.stringify(
          {
            dryRun: true,
            authority: resolveInitAuthority(options),
            entryInstallation: {
              status: 'preview',
              platforms: options.platform ?? 'none',
            },
            documentAccess: documents,
            governance: { status: 'not_modified' },
          },
          null,
          2,
        ),
      );
      return EXIT_OK;
    } catch (error) {
      printV3InitError(error);
      return EXIT_INIT_FAILED;
    }
  }
  if (options.v3 && options.legacy) {
    console.error('✗  --v3 and --legacy cannot be used together.');
    return EXIT_INIT_FAILED;
  }
  const authority = resolveInitAuthority(options);
  const starcodeDir = path.join(rootDir, '.starcode');
  const stateFile = path.join(starcodeDir, 'state.json');
  const v3SchemaFile = path.join(starcodeDir, 'schema.json');
  const wasInitialized = await pathExists(stateFile);
  let mutationSnapshots: FileSnapshot[] = [];
  let directorySnapshots: DirectorySnapshot[] = [];
  const locale = detectInitLocale(options.lang);
  if (!locale) {
    console.error(`✗  Unsupported init language: ${options.lang}`);
    console.error('   Supported values: zh-CN, en');
    return EXIT_INIT_FAILED;
  }

  if (authority === 'legacy' && (await pathExists(v3SchemaFile))) {
    console.error(
      '✗  starcode authority is already present; refusing to create legacy state.json.',
    );
    console.error(
      '   Use `starcode status` or `starcode install <platform>` to inspect or repair this project.',
    );
    return EXIT_INIT_FAILED;
  }

  // 1. 幂等检查
  if (wasInitialized && authority === 'legacy') {
    if (!options.force) {
      console.log(
        localize(
          locale,
          'ℹ️  starcode 已经初始化。',
          'ℹ️  starcode already initialized.',
        ),
      );
      console.log(`   ${stateFile}`);
      console.log(
        localize(
          locale,
          '   运行 `starcode init --force` 重新安装。',
          '   Run `starcode init --force` to reinstall.',
        ),
      );
      return EXIT_ALREADY_INITIALIZED;
    }
    // --force: 继续，覆盖已有配置
    console.log(
      localize(
        locale,
        '⚠️  正在使用 --force 重新安装...',
        '⚠️  Reinstalling with --force...',
      ),
    );
  }

  // 2. 校验目标目录存在
  if (!(await pathExists(rootDir))) {
    console.error(
      localize(
        locale,
        `✗  目标目录不存在：${rootDir}`,
        `✗  Target directory does not exist: ${rootDir}`,
      ),
    );
    return EXIT_NOT_A_PROJECT_DIR;
  }

  if (authority === 'legacy' && options.sharedPrivacy !== undefined) {
    console.error(
      'Privacy initialization options require journaled starcode initialization.',
    );
    return EXIT_INIT_FAILED;
  }

  if (authority === 'v3') {
    if (options.fromCli) {
      const projectBoundaryExit = await validateV3CliProjectBoundary(
        rootDir,
        options,
        locale,
        wasInitialized,
      );
      if (projectBoundaryExit !== null) return projectBoundaryExit;
    }
    return initializeV3(rootDir, options);
  }

  // 2.1 校验是项目目录（git、manifest 或源码证据）。空目录可明确作为通用项目初始化。
  const genericSafety = await canInitializeGenericProject(rootDir);
  if (!genericSafety.ok && genericSafety.reason === 'unsafe') {
    printNotProjectDirectory(rootDir, locale, 'unsafe');
    return EXIT_NOT_A_PROJECT_DIR;
  }
  const isGitRepo = await pathExists(path.join(rootDir, '.git'));
  const hasEvidence = await hasProjectEvidence(rootDir);
  let isGenericProject = false;

  if (!isGitRepo && !hasEvidence) {
    if (
      !genericSafety.ok &&
      !(wasInitialized && genericSafety.reason === 'nonempty')
    ) {
      printNotProjectDirectory(rootDir, locale, genericSafety.reason);
      return EXIT_NOT_A_PROJECT_DIR;
    }
    if (!wasInitialized) {
      const prompter =
        options.prompter ??
        (options.interactive ? createTerminalPrompter() : null);
      const confirmed =
        options.empty || options.yes
          ? true
          : prompter
            ? await prompter.confirmGenericProject({ rootDir, locale })
            : false;
      if (!confirmed) {
        if (options.interactive) {
          console.log(
            locale === 'zh-CN' ? '已取消初始化。' : 'Initialization cancelled.',
          );
          return EXIT_USER_CANCEL;
        }
        printNotProjectDirectory(rootDir, locale, 'empty');
        return EXIT_NOT_A_PROJECT_DIR;
      }
    }
    isGenericProject = true;
  }

  try {
    // 3. 检测系统依赖
    console.log(
      localize(
        locale,
        '✓  检测系统依赖...',
        '✓  Checking system dependencies...',
      ),
    );
    const deps = await detectSystemDeps();

    if (!deps.git) {
      console.log(
        localize(
          locale,
          '⚠️  未找到 Git（可选）。团队自动检测将使用 solo 默认值。',
          '⚠️  Git not found (optional). Team auto-detection will use solo defaults.',
        ),
      );
    } else {
      console.log('   git ✓');
    }

    // 4. 检测项目类型
    console.log(
      localize(locale, '✓  检测项目类型...', '✓  Detecting project type...'),
    );
    const profile = await detectProjectProfile(rootDir);
    const profileStack = [...profile.languages, ...profile.frameworks];
    const techStackStr = profileStack.join(' + ') || 'Unknown';
    const uiLibrary = primaryUiLibrary(profile);
    const uiLibraryStr = uiLibrary || 'None';

    if (profileStack.length > 0) {
      console.log(`   ${techStackStr}`);
      if (uiLibrary) {
        console.log(`   UI: ${uiLibraryStr}`);
      }
    } else if (hasEvidence) {
      console.log(
        localize(
          locale,
          '   已发现项目源码，未识别到框架依赖',
          '   Project source found; no known framework dependencies',
        ),
      );
    } else {
      console.log(
        localize(
          locale,
          '   （未发现已识别的 manifest，项目画像置信度较低）',
          '   (No recognized manifest found; profile confidence is low)',
        ),
      );
    }

    const existingPlatform = wasInitialized
      ? await readExistingInitPlatform(stateFile)
      : null;
    const existingConfig = wasInitialized
      ? await readExistingInitPreferences(starcodeDir)
      : { platforms: [], minimalByPlatform: {} };
    const recoverablePlatforms =
      wasInitialized && existingConfig.platforms.length === 0
        ? await detectManagedInitPlatforms(rootDir)
        : [];
    const forceReinstallPlatforms =
      options.force && options.platform === undefined
        ? existingConfig.platforms.length > 0
          ? existingConfig.platforms
          : recoverablePlatforms
        : [];
    const platformHints = await detectPlatformHints(rootDir);
    const selectedPlatforms = await selectInitPlatforms({
      option:
        options.platform ??
        (forceReinstallPlatforms.length > 0
          ? forceReinstallPlatforms.join(',')
          : undefined),
      existingPlatform,
      hints: platformHints,
      interactive: options.interactive,
      prompter: options.prompter,
      locale,
      yes: options.yes,
    });
    if (!selectedPlatforms) {
      console.error(
        locale === 'zh-CN'
          ? '✗  未选择平台。请重新运行并选择平台，或使用 --platform codex,cursor / --platform all。'
          : '✗  No platform selected. Choose one interactively or pass --platform codex,cursor / --platform all.',
      );
      return EXIT_INIT_FAILED;
    }
    if (selectedPlatforms.length === 0) {
      console.error('✗  No platform selected.');
      return EXIT_INIT_FAILED;
    }
    const firstPlatform = selectedPlatforms[0];
    if (!firstPlatform) {
      console.error('✗  No platform selected.');
      return EXIT_INIT_FAILED;
    }
    const installers = selectedPlatforms.map(getPlatformInstaller);
    if (installers.some((installer) => !installer)) {
      console.error(`✗  Unsupported platform: ${options.platform}`);
      return EXIT_INIT_FAILED;
    }
    const typedInstallers = installers.filter(
      (installer): installer is NonNullable<typeof installer> =>
        installer !== null,
    );
    const onlyPlatformHint =
      platformHints.length === 1 ? platformHints[0] : null;
    const detectedPrimary =
      onlyPlatformHint && selectedPlatforms.includes(onlyPlatformHint)
        ? onlyPlatformHint
        : null;
    const primaryPlatform =
      existingPlatform && selectedPlatforms.includes(existingPlatform)
        ? existingPlatform
        : (detectedPrimary ?? firstPlatform);

    const managedFiles = getInitManagedFilePaths(rootDir, selectedPlatforms);
    mutationSnapshots = await snapshotFiles(managedFiles);
    directorySnapshots = await snapshotDirectories(managedFiles, [
      path.join(starcodeDir, 'workflows'),
      path.join(starcodeDir, 'preseason-reports'),
    ]);

    // 4.1 检测多人协作（MVP-2）
    const team = await detectTeamStatus(rootDir);
    const platformMinimal = Object.fromEntries(
      selectedPlatforms.map((platform) => [
        platform,
        existingConfig.minimalByPlatform[platform] ?? false,
      ]),
    ) as Partial<Record<PlatformName, boolean>>;
    const existingTeamMode =
      existingConfig.forceTeamMode === true
        ? 'on'
        : (existingConfig.teamMode ?? 'auto');
    const teamModeEnabled =
      options.team ??
      (existingTeamMode === 'on'
        ? true
        : existingTeamMode === 'off'
          ? false
          : team.isTeam);
    if (options.team === true) {
      console.log(
        localize(
          locale,
          '   团队模式：强制开启（--team）',
          '   team: forced on (--team)',
        ),
      );
    } else if (options.team === false) {
      console.log(
        localize(
          locale,
          '   团队模式：强制关闭（--no-team）',
          '   team: forced off (--no-team)',
        ),
      );
    } else if (team.isTeam) {
      console.log(
        localize(
          locale,
          `   团队模式：${team.contributors} 位贡献者（可使用 /starteam）`,
          `   team: ${team.contributors} contributors (/starteam available)`,
        ),
      );
    }

    const state: StarcodeState = {
      version: VERSION,
      currentMode: 'solo',
      lastMode: 'solo',
      platform: primaryPlatform,
      initializedAt: new Date().toISOString(),
      techStack: techStackStr,
      uiLibrary: uiLibraryStr,
      currentTask: null,
      currentWorkflowMode: null,
      skippedSteps: [],
      activeSoloPlan: null,
      teamModeAutoDetected: teamModeEnabled,
      contributors: team.contributors,
      projectMode: isGenericProject ? 'generic' : 'detected',
    };

    // 5. 预检用户 Claude Code settings，避免坏 JSON 导致半初始化。
    if (selectedPlatforms.includes('claude-code')) {
      await validateClaudeCodeSettings(rootDir);
    }

    // 6. 创建平台无关的 .starcode/ 基础文件。
    await installStarcodeCore(rootDir);

    // 7. 创建 .starcode/state.json。静态平台 adapter 会读取它生成规则。
    await fs.mkdir(starcodeDir, { recursive: true });
    const stateContent = `${JSON.stringify(state, null, 2)}\n`;
    await fs.writeFile(stateFile, stateContent, 'utf-8');
    await fs.writeFile(
      path.join(starcodeDir, 'project-profile.json'),
      `${JSON.stringify(profile, null, 2)}\n`,
      'utf-8',
    );

    await updateConfigOptions(
      starcodeDir,
      {
        forceTeamMode:
          options.team === undefined && wasInitialized
            ? undefined
            : options.team === true,
        teamMode:
          options.team === undefined && wasInitialized
            ? undefined
            : options.team === true
              ? 'on'
              : options.team === false
                ? 'off'
                : 'auto',
        defaultStyle:
          options.style === undefined && wasInitialized
            ? undefined
            : (options.style ?? null),
        platforms: selectedPlatforms,
        platformOptions: {
          ...Object.fromEntries(
            selectedPlatforms.map((platform) => [
              platform,
              { minimal: platformMinimal[platform] ?? false },
            ]),
          ),
        },
      },
      wasInitialized,
    );

    // 8. 审美扫描（profile 确认 UI 资产时才扫）。必须早于静态平台规则生成。
    let styleLine = localize(
      locale,
      '  .starcode/aesthetics/        # style-tokens.json（空）',
      '  .starcode/aesthetics/        # style-tokens.json (empty)',
    );
    if (profile.uiAssets === 'detected') {
      console.log(
        localize(
          locale,
          '✓  扫描审美 token...',
          '✓  Scanning design tokens...',
        ),
      );
      const tokens = await scanAesthetics(rootDir, uiLibrary);
      const tokensPath = path.join(
        starcodeDir,
        'aesthetics',
        'style-tokens.json',
      );
      await fs.writeFile(
        tokensPath,
        `${JSON.stringify(tokens, null, 2)}\n`,
        'utf-8',
      );

      if (tokens.matchLevel === 'high') {
        const colorCount = Object.keys(tokens.colors).length;
        const fontCount = Object.keys(tokens.fonts).length;
        console.log(
          localize(
            locale,
            `   ${colorCount} 个颜色，${fontCount} 个字体（匹配度：高）`,
            `   ${colorCount} colors, ${fontCount} fonts (match: high)`,
          ),
        );
        styleLine = localize(
          locale,
          `  .starcode/aesthetics/        # style-tokens.json（${colorCount} 个颜色）`,
          `  .starcode/aesthetics/        # style-tokens.json (${colorCount} colors)`,
        );
      } else if (tokens.matchLevel === 'low') {
        console.log(
          localize(
            locale,
            '   已检测到 UI 资源，未找到可复用 token（匹配度：低）',
            '   UI assets detected; no reusable tokens found (match: low)',
          ),
        );
        styleLine = localize(
          locale,
          '  .starcode/aesthetics/        # style-tokens.json（低匹配）',
          '  .starcode/aesthetics/        # style-tokens.json (low match)',
        );
      } else {
        console.log(
          localize(
            locale,
            '   未找到设计 token（无匹配）',
            '   No design tokens found (match: none)',
          ),
        );
        styleLine = localize(
          locale,
          '  .starcode/aesthetics/        # style-tokens.json（无 token）',
          '  .starcode/aesthetics/        # style-tokens.json (no tokens)',
        );
      }
    }

    // 9. 安装平台适配。
    for (const installer of typedInstallers) {
      console.log(
        localize(
          locale,
          `✓  安装 ${installer.displayName} 适配器...`,
          `✓  Installing ${installer.displayName} adapter...`,
        ),
      );
      await installer.install(rootDir, {
        techStack: profileStack,
        uiLibrary,
        projectProfile: profile,
        minimal: platformMinimal[installer.name] ?? false,
        force: options.force,
      });
    }

    // 10. 完成
    console.log('');
    console.log(
      localize(locale, '✓  starcode 初始化完成。', '✓  starcode initialized.'),
    );
    console.log('');
    console.log(localize(locale, '已创建：', 'Created:'));
    console.log(
      localize(
        locale,
        '  .starcode/state.json         # 项目状态',
        '  .starcode/state.json         # project state',
      ),
    );
    console.log(
      localize(
        locale,
        '  .starcode/project-profile.json # 检测到的项目事实',
        '  .starcode/project-profile.json # detected project facts',
      ),
    );
    console.log(
      localize(
        locale,
        '  .starcode/config.json        # 配置',
        '  .starcode/config.json        # configuration',
      ),
    );
    console.log(
      localize(
        locale,
        '  .starcode/hooks/             # SessionStart + UserPromptSubmit',
        '  .starcode/hooks/             # SessionStart + UserPromptSubmit',
      ),
    );
    console.log(styleLine);
    console.log('  .starcode/logs/              # hooks.log');
    for (const platform of selectedPlatforms)
      printPlatformCreatedFiles(platform, locale);
    console.log('');
    console.log(localize(locale, '下一步：', 'Next:'));
    console.log(
      localize(
        locale,
        '  starcode status              # 显示项目状态',
        '  starcode status              # Show project state',
      ),
    );
    if (selectedPlatforms.includes('claude-code')) {
      console.log(
        localize(
          locale,
          '  （重启 Claude Code 以加载 hooks）',
          '  (Restart Claude Code to load hooks)',
        ),
      );
    }
    if (selectedPlatforms.includes('codex')) {
      console.log(
        localize(
          locale,
          '  （如果 skills 未出现，请重启 ChatGPT 桌面应用或 Codex 会话）',
          '  (If skills do not appear, restart the ChatGPT desktop app or Codex session)',
        ),
      );
    }

    return EXIT_OK;
  } catch (err) {
    await restoreFiles(mutationSnapshots);
    await removeNewEmptyDirectories(directorySnapshots);
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      localize(
        locale,
        `✗  starcode 初始化失败：${msg}`,
        `✗  starcode init failed: ${msg}`,
      ),
    );
    return EXIT_INIT_FAILED;
  }
}

async function initializeV3(
  rootDir: string,
  options: InitOptions,
): Promise<number> {
  if (options.force) {
    console.error(
      '✗  --force is not supported for journaled starcode initialization.',
    );
    return EXIT_INIT_FAILED;
  }
  if (options.style !== undefined) {
    console.error('✗  --style is only supported by `starcode init --legacy`.');
    console.error(
      '   starcode detects project facts; run `starcode refresh-style` after initialization to refresh local style tokens.',
    );
    return EXIT_INIT_FAILED;
  }
  const schemaPath = path.join(rootDir, '.starcode', 'schema.json');
  let existingV3 = false;
  let registeredAdapters = new Set<PlatformName>();
  if (await pathExists(schemaPath)) {
    try {
      const manifest = parseSchemaManifest(
        JSON.parse(await fs.readFile(schemaPath, 'utf8')),
      );
      if (manifest.activationState !== 'v3_active') {
        throw new Error(
          `STARCODE_V3_INIT_UNAVAILABLE_DURING_${manifest.activationState.toUpperCase()}`,
        );
      }
      existingV3 = true;
      registeredAdapters = new Set(
        Object.keys(manifest.managedAdapters) as PlatformName[],
      );
      if (options.platform === undefined) {
        if (
          options.fromCli &&
          options.interactive &&
          !options.yes &&
          (!options.prompter || options.upgradePrompter)
        ) {
          return upgrade(rootDir, {
            interactive: true,
            initializedMenu: true,
            lang: options.lang,
            prompter: options.upgradePrompter,
          });
        }
        console.log('ℹ️  starcode is already initialized.');
        console.log(
          '   Privacy choices are preserved; use `starcode privacy` commands to change them.',
        );
        return EXIT_ALREADY_INITIALIZED;
      }
    } catch (error) {
      printV3InitError(error);
      return EXIT_INIT_FAILED;
    }
  } else if ((await scanLegacyAuthority(rootDir)).authorityPresent) {
    printV3InitError(new Error('STARCODE_LEGACY_AUTHORITY_PRESENT'));
    return EXIT_INIT_FAILED;
  }
  const selectedPlatforms =
    options.platform !== undefined
      ? parsePlatformSelection(options.platform)
      : options.fromCli
        ? await selectInitPlatforms({
            existingPlatform: null,
            hints: await detectPlatformHints(rootDir),
            interactive: options.interactive,
            prompter: options.prompter,
            locale: detectInitLocale(options.lang) ?? 'en',
            yes: options.yes,
          })
        : [];
  if (selectedPlatforms === null) {
    console.error(
      options.platform === undefined
        ? '✗  No platform selected. Choose one interactively or pass --platform <name>.'
        : `✗  Unsupported platform selection: ${options.platform}`,
    );
    console.error('   Use one or more supported platform names, or all.');
    return EXIT_INIT_FAILED;
  }
  let scratchBackup: string | null = null;
  try {
    let sharedPrivacy = options.sharedPrivacy ?? false;
    if (
      !existingV3 &&
      options.interactive &&
      !options.yes &&
      options.sharedPrivacy === undefined
    ) {
      const prompter = options.prompter ?? createTerminalPrompter();
      const selection = await prompter.selectPrivacyProtection?.({
        locale: detectInitLocale(options.lang) ?? 'en',
        sharedPrivacy: options.sharedPrivacy,
      });
      if (selection === null) return EXIT_USER_CANCEL;
      if (selection !== undefined) {
        sharedPrivacy = options.sharedPrivacy ?? selection.sharedPrivacy;
      }
    }
    if (!existingV3) {
      const unsafeExit = await resolveUnsafeInitAdapterPaths(
        rootDir,
        options,
        selectedPlatforms,
      );
      if (unsafeExit !== null) return unsafeExit;
    }
    if (
      existingV3 &&
      selectedPlatforms.some((platform) => !registeredAdapters.has(platform))
    ) {
      throw new Error(
        'STARCODE_ADAPTER_REGISTRATION_REQUIRED: run `starcode adapter upgrade --platform <platform> --dry-run`, then confirm that operation with an active session.',
      );
    }
    for (const platform of selectedPlatforms) {
      await assertV3AdapterInstallable(rootDir, platform);
    }
    if (existingV3) {
      const statuses = await Promise.all(
        selectedPlatforms.map((platform) =>
          inspectV3Adapter(rootDir, platform),
        ),
      );
      if (statuses.some((status) => !status.ready)) {
        throw new Error(
          'STARCODE_ADAPTER_REPAIR_REQUIRED: run `starcode adapter status --json`, then preview and confirm the required platform upgrade with an active session.',
        );
      }
      console.log('ℹ️  starcode is already initialized.');
      return EXIT_ALREADY_INITIALIZED;
    }
    // Last pre-flight check before the journaled initializer: a `.starcode`
    // that holds only non-Continuity scratch is moved aside here, so the
    // initializer itself keeps its strict never-touch-existing-target rule.
    const scratch = await resolveScratchStarcodeTarget(rootDir, options);
    if (scratch.exit !== null) return scratch.exit;
    scratchBackup = scratch.backupPath;
    const result = await initializeV3Project({
      projectRoot: rootDir,
      managedAdapters: Object.fromEntries(
        selectedPlatforms.map((platform) => [platform, V3_ADAPTER_VERSION]),
      ),
      teamPolicy:
        options.team === undefined ? 'auto' : options.team ? 'on' : 'off',
      sharedPrivacy,
    });
    console.log('✓  Initialized starcode project.');
    console.log(
      `   Shared enhanced privacy: ${sharedPrivacy ? 'enabled' : 'disabled'}.`,
    );
    console.log(`   workspace: ${result.runtime.workspaceId}`);
    console.log(`   operation: ${result.journal.operationId}`);
    console.log(
      `   Document access: ${result.documents.documents.length} original paths mapped.${result.documents.truncated ? ' Scan budget reached; see remaining ranges in .starcode/local/document-map.json.' : ''}`,
    );
    console.log(
      `   Layers: entry installation ${selectedPlatforms.length ? 'ready' : 'not selected'}; document access ready; governance ready; progress initialization follows.`,
    );
    if (scratchBackup !== null) {
      await restoreScratchBackup(rootDir, scratchBackup);
    }
    if (options.team !== undefined) {
      console.log(
        `   team policy: ${options.team ? 'on (--team)' : 'off (--no-team)'}`,
      );
    }
    if (selectedPlatforms.length === 0) {
      console.log(
        '   No platform bootstrap selected. Run `starcode adapter upgrade --platform <platform> --dry-run`, then confirm that operation with an active session.',
      );
    } else {
      console.log(`   starcode bootstrap: ${selectedPlatforms.join(', ')}`);
    }
    let progressReadiness: { status: string; code?: string } = {
      status: 'pending',
    };
    try {
      const { bindProjectProgress } = await import(
        '../context/project-progress-storage.js'
      );
      const { notifyCommittedProgress } = await import(
        '../runtime/project-progress-events.js'
      );
      await bindProjectProgress(rootDir);
      progressReadiness = await notifyCommittedProgress(rootDir, {
        full: true,
        reason: 'initialization',
      });
    } catch (error) {
      const code =
        error instanceof Error && /^STARCODE_[A-Z_]+$/.test(error.message)
          ? error.message
          : 'STARCODE_PROGRESS_INITIALIZATION_FAILED';
      progressReadiness = { status: 'needs_attention', code };
      console.error(
        `Project initialized; progress page needs attention (${code}).`,
      );
    }
    const report = {
      schemaVersion: 1,
      authority: 'v3',
      entryInstallation: {
        status: selectedPlatforms.length ? 'ready' : 'not_selected',
        platforms: selectedPlatforms,
      },
      documentAccess: {
        status: 'mapped_originals',
        count: result.documents.documents.length,
        map: '.starcode/local/document-map.json',
        truncated: result.documents.truncated,
        continuationHint: result.documents.continuationHint,
        skipped: result.documents.skipped,
      },
      progress: progressReadiness,
      governance: { status: 'ready', workspaceId: result.runtime.workspaceId },
    };
    await fs.writeFile(
      path.join(rootDir, '.starcode/local/onboarding-report.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
    console.log(
      `   Readiness report: .starcode/local/onboarding-report.json (progress=${progressReadiness.status}).`,
    );
    return EXIT_OK;
  } catch (error) {
    if (scratchBackup !== null) {
      console.error(
        `   Previous .starcode scratch was preserved at ${path.relative(rootDir, scratchBackup)}.`,
      );
    }
    printV3InitError(error);
    return EXIT_INIT_FAILED;
  }
}

/**
 * Interactive greenfield init: when a fixed adapter target is a symlink,
 * offer a clean exit, replacing the link with a regular file that preserves
 * the resolved content, or — when every link resolves to an in-root regular
 * file — keeping the link and writing through it (CLAUDE.md -> AGENTS.md).
 * Non-interactive runs keep the links: the installable assertion accepts
 * exactly those write-through links and refuses everything else.
 */
async function resolveUnsafeInitAdapterPaths(
  rootDir: string,
  options: InitOptions,
  selectedPlatforms: PlatformName[],
): Promise<number | null> {
  const prompter =
    options.prompter ?? (options.interactive ? createTerminalPrompter() : null);
  if (!prompter) return null;
  const locale = detectInitLocale(options.lang) ?? 'en';
  const found: V3UnsafeAdapterPath[] = [];
  const seen = new Set<string>();
  for (const platform of selectedPlatforms) {
    for (const entry of await inspectUnsafeV3AdapterPaths(rootDir, platform)) {
      if (seen.has(entry.target)) continue;
      seen.add(entry.target);
      found.push(entry);
    }
  }
  const fixable = found.filter(
    (entry) => entry.kind === 'symlink' && entry.finalTarget,
  );
  if (fixable.length === 0) return null;
  const writeThroughAvailable =
    found.length > 0 &&
    (
      await Promise.all(
        found.map((entry) =>
          writeThroughResolvedPath(path.resolve(rootDir), entry.target),
        ),
      )
    ).every((resolved) => resolved !== null);

  const choice = await prompter.resolveUnsafeAdapterPaths({
    locale,
    paths: found.map(({ relative, resolvedTo }) => ({ relative, resolvedTo })),
    writeThroughAvailable,
  });
  if (choice === 'exit') {
    console.log(
      locale === 'zh-CN' ? '已取消初始化。' : 'Initialization cancelled.',
    );
    return EXIT_USER_CANCEL;
  }
  if (choice === 'write-through') {
    console.log(
      locale === 'zh-CN'
        ? 'ℹ️  保留符号链接，starcode 将读写其解析目标。'
        : 'ℹ️  Keeping the symbolic link(s); starcode reads and writes the resolved target.',
    );
    return null;
  }
  await replaceUnsafeV3AdapterSymlinks(fixable);
  return null;
}

const SCRATCH_BACKUP_PREFIX = '.starcode.preinit-scratch-';

/**
 * Interactive greenfield init: a `.starcode` that holds only non-Continuity
 * scratch (release artifacts, other-tool backups) must never block a fresh
 * initialization.  Interactive callers choose to move it aside; non-
 * interactive callers get a descriptive refusal.  An empty `.starcode` is
 * removed silently — nothing exists to preserve.  Real authority still
 * refuses later inside the journaled initializer.
 */
async function resolveScratchStarcodeTarget(
  rootDir: string,
  options: InitOptions,
): Promise<{ exit: number | null; backupPath: string | null }> {
  const inspection = await inspectStarcodeLayout(rootDir);
  if (!inspection.v3ScratchOnly) {
    return { exit: null, backupPath: null };
  }
  const starcodeRoot = path.join(rootDir, '.starcode');
  if (inspection.v3TargetEntries.length === 0) {
    await fs.rmdir(starcodeRoot);
    console.log(
      'ℹ️  Removed an empty .starcode directory before initialization.',
    );
    return { exit: null, backupPath: null };
  }
  const prompter =
    options.prompter ?? (options.interactive ? createTerminalPrompter() : null);
  if (!prompter) {
    throw new Error('STARCODE_V3_SCRATCH_TARGET_REQUIRES_CHOICE');
  }
  const locale = detectInitLocale(options.lang) ?? 'en';
  const choice = prompter.resolveScratchStarcodeTarget
    ? await prompter.resolveScratchStarcodeTarget({
        locale,
        entries: inspection.v3TargetEntries,
      })
    : 'exit';
  if (choice !== 'relocate') {
    console.log(
      locale === 'zh-CN' ? '已取消初始化。' : 'Initialization cancelled.',
    );
    return { exit: EXIT_USER_CANCEL, backupPath: null };
  }
  const backupPath = path.join(
    rootDir,
    `${SCRATCH_BACKUP_PREFIX}${randomUUID()}`,
  );
  await fs.rename(starcodeRoot, backupPath);
  console.log(
    `ℹ️  Moved non-Continuity .starcode scratch aside: ${path.relative(rootDir, backupPath)}`,
  );
  return { exit: null, backupPath };
}

/**
 * Best-effort restore after a successful init: the previous scratch keeps its
 * old home under `.starcode/local/`, anything else lands in
 * `local/preinit-scratch/`.  Name collisions stay in the backup; a leftover
 * backup is reported, never deleted.
 */
async function restoreScratchBackup(
  rootDir: string,
  backupPath: string,
): Promise<void> {
  const localTarget = path.join(rootDir, '.starcode', 'local');
  const leftover = path.relative(rootDir, backupPath);
  try {
    await fs.mkdir(localTarget, { recursive: true });
    const entries = await fs.readdir(backupPath, { withFileTypes: true });
    for (const entry of entries) {
      const source = path.join(backupPath, entry.name);
      if (entry.isDirectory() && entry.name === 'local') {
        for (const child of await fs.readdir(source)) {
          const destination = path.join(localTarget, child);
          if (await pathExists(destination)) continue;
          await fs.rename(path.join(source, child), destination);
        }
      } else {
        const preinitScratch = path.join(localTarget, 'preinit-scratch');
        await fs.mkdir(preinitScratch, { recursive: true });
        const destination = path.join(preinitScratch, entry.name);
        if (await pathExists(destination)) continue;
        await fs.rename(source, destination);
      }
    }
    await fs.rmdir(path.join(backupPath, 'local')).catch(() => undefined);
    await fs.rmdir(backupPath).catch(() => undefined);
    if (await pathExists(backupPath)) {
      console.warn(
        `⚠️  Could not fully restore previous scratch; it remains at ${leftover}.`,
      );
    } else {
      console.log(
        'ℹ️  Restored previous .starcode scratch into .starcode/local/.',
      );
    }
  } catch {
    console.warn(
      `⚠️  Failed to restore previous .starcode scratch; it remains at ${leftover}.`,
    );
  }
}

function printV3InitError(error: unknown): void {
  const message =
    error instanceof Error ? error.message : 'starcode initialization failed';
  console.error(`✗  ${message}`);
  if (message === 'STARCODE_LEGACY_AUTHORITY_PRESENT') {
    console.error('   Run `starcode migrate context --dry-run` instead.');
  }
  if (message === 'STARCODE_V3_TARGET_EXISTS') {
    console.error(
      '   `.starcode` already exists with Continuity authority content; refusing to overwrite it.',
    );
    console.error(
      '   For an initialized project, use `starcode adapter status` / `starcode adapter upgrade`; otherwise inspect `.starcode` first.',
    );
  }
  if (message === 'STARCODE_V3_SCRATCH_TARGET_REQUIRES_CHOICE') {
    console.error(
      '   `.starcode` holds only non-Continuity scratch (release artifacts, other-tool backups).',
    );
    console.error(
      '   Run init interactively to move it aside, or remove/rename the directory yourself.',
    );
  }
}

async function updateConfigOptions(
  starcodeDir: string,
  patch: {
    forceTeamMode?: boolean;
    teamMode?: 'auto' | 'on' | 'off';
    defaultStyle?: string | null;
    platforms: PlatformName[];
    platformOptions: Partial<Record<PlatformName, { minimal: boolean }>>;
  },
  preserveInstalledPlatforms: boolean,
): Promise<void> {
  const configPath = path.join(starcodeDir, 'config.json');
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(await fs.readFile(configPath, 'utf-8')) as Record<
      string,
      unknown
    >;
  } catch {
    // installClaudeCode normally writes config.json; keep init robust if it did not.
  }
  const existingPlatforms = Array.isArray(config.platforms)
    ? config.platforms.filter(
        (platform): platform is string => typeof platform === 'string',
      )
    : [];
  const existingPlatformOptions = isRecord(config.platformOptions)
    ? config.platformOptions
    : {};
  const definedPatch = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  );
  const mergedPatch = preserveInstalledPlatforms
    ? {
        ...definedPatch,
        platforms: Array.from(
          new Set([...existingPlatforms, ...patch.platforms]),
        ),
        platformOptions: {
          ...existingPlatformOptions,
          ...patch.platformOptions,
        },
      }
    : definedPatch;
  await fs.writeFile(
    configPath,
    `${JSON.stringify({ ...config, ...mergedPatch }, null, 2)}\n`,
    'utf-8',
  );
}

async function readExistingInitPreferences(starcodeDir: string): Promise<{
  platforms: PlatformName[];
  forceTeamMode?: boolean;
  teamMode?: 'auto' | 'on' | 'off';
  minimalByPlatform: Partial<Record<PlatformName, boolean>>;
}> {
  try {
    const config = JSON.parse(
      await fs.readFile(path.join(starcodeDir, 'config.json'), 'utf-8'),
    ) as Record<string, unknown>;
    const preferences: {
      platforms: PlatformName[];
      forceTeamMode?: boolean;
      teamMode?: 'auto' | 'on' | 'off';
      minimalByPlatform: Partial<Record<PlatformName, boolean>>;
    } = {
      platforms: Array.isArray(config.platforms)
        ? config.platforms.filter(
            (platform): platform is PlatformName =>
              typeof platform === 'string' &&
              getPlatformInstaller(platform) !== null,
          )
        : [],
      minimalByPlatform: {},
    };
    if (typeof config.forceTeamMode === 'boolean') {
      preferences.forceTeamMode = config.forceTeamMode;
    }
    if (
      config.teamMode === 'auto' ||
      config.teamMode === 'on' ||
      config.teamMode === 'off'
    ) {
      preferences.teamMode = config.teamMode;
    }
    if (isRecord(config.platformOptions)) {
      for (const platform of preferences.platforms) {
        const platformOptions = config.platformOptions[platform];
        if (isRecord(platformOptions) && platformOptions.minimal === true) {
          preferences.minimalByPlatform[platform] = true;
        }
      }
    }
    return preferences;
  } catch {
    return { platforms: [], minimalByPlatform: {} };
  }
}

async function readExistingInitPlatform(
  stateFile: string,
): Promise<PlatformName | null> {
  try {
    const state = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as {
      platform?: unknown;
    };
    return typeof state.platform === 'string' &&
      getPlatformInstaller(state.platform)
      ? (state.platform as PlatformName)
      : null;
  } catch {
    return null;
  }
}

async function detectManagedInitPlatforms(
  rootDir: string,
): Promise<PlatformName[]> {
  const detected = await Promise.all(
    getPlatformInstallers().map(async (platform) => ({
      name: platform.name,
      present: await isPlatformPresent(rootDir, platform.name),
    })),
  );
  return detected
    .filter((platform) => platform.present)
    .map(({ name }) => name);
}

async function selectInitPlatforms(input: {
  option?: string;
  existingPlatform: PlatformName | null;
  hints: PlatformName[];
  interactive?: boolean;
  prompter?: InitPrompter;
  locale: InitLocale;
  yes?: boolean;
}): Promise<PlatformName[] | null> {
  if (input.option !== undefined) {
    return parsePlatformSelection(input.option);
  }
  // Preserve the historical direct-function API and force reinstall behavior.
  if (input.existingPlatform) return [input.existingPlatform];
  if (input.yes && input.interactive !== undefined) {
    return input.hints.length === 1 ? input.hints : null;
  }
  if (input.interactive) {
    const prompter = input.prompter ?? createTerminalPrompter();
    return prompter.selectPlatforms({
      locale: input.locale,
      detected: input.hints,
    });
  }
  if (input.interactive === false) {
    // A non-interactive CLI must be deterministic. A single runtime hint is safe;
    // otherwise require --platform rather than silently installing Claude Code.
    return input.hints.length === 1 ? input.hints : null;
  }
  return [DEFAULT_INIT_PLATFORM];
}

async function canInitializeGenericProject(
  rootDir: string,
): Promise<{ ok: true } | { ok: false; reason: 'unsafe' | 'nonempty' }> {
  const resolved = path.resolve(rootDir);
  if (
    resolved === path.parse(resolved).root ||
    resolved === path.resolve(os.homedir())
  ) {
    return { ok: false, reason: 'unsafe' };
  }
  try {
    const entries = await fs.readdir(resolved);
    const meaningfulEntries = entries.filter(
      (entry) => !['.DS_Store', 'Thumbs.db', '.gitkeep'].includes(entry),
    );
    return meaningfulEntries.length === 0
      ? { ok: true }
      : { ok: false, reason: 'nonempty' };
  } catch {
    return { ok: false, reason: 'unsafe' };
  }
}

/** Preserve the original CLI's project-boundary and empty-directory consent. */
async function validateV3CliProjectBoundary(
  rootDir: string,
  options: InitOptions,
  locale: InitLocale,
  legacyInitialized: boolean,
): Promise<number | null> {
  const genericSafety = await canInitializeGenericProject(rootDir);
  if (!genericSafety.ok && genericSafety.reason === 'unsafe') {
    printNotProjectDirectory(rootDir, locale, 'unsafe');
    return EXIT_NOT_A_PROJECT_DIR;
  }
  const isGitRepo = await pathExists(path.join(rootDir, '.git'));
  const hasEvidence = await hasProjectEvidence(rootDir);
  if (isGitRepo || hasEvidence) return null;

  const inspection = await inspectStarcodeLayout(rootDir);
  const v3Initialized =
    inspection.v3AuthorityPathsPresent.includes('schema.json');
  const legacyAuthorityPresent =
    legacyInitialized || inspection.legacy.authorityPresent;
  // A scratch-only `.starcode` is not a project manifest, but it is exactly
  // the state the scratch resolution flow owns; let it through to that flow
  // instead of mislabeling the directory as foreign.
  const scratchOnlyStarcode = inspection.v3ScratchOnly;
  if (
    !genericSafety.ok &&
    !(
      (legacyAuthorityPresent || v3Initialized || scratchOnlyStarcode) &&
      genericSafety.reason === 'nonempty'
    )
  ) {
    printNotProjectDirectory(rootDir, locale, genericSafety.reason);
    return EXIT_NOT_A_PROJECT_DIR;
  }
  if (legacyAuthorityPresent || v3Initialized || scratchOnlyStarcode) {
    return null;
  }

  const prompter =
    options.prompter ?? (options.interactive ? createTerminalPrompter() : null);
  const confirmed =
    options.empty || options.yes
      ? true
      : prompter
        ? await prompter.confirmGenericProject({ rootDir, locale })
        : false;
  if (!confirmed) {
    printNotProjectDirectory(rootDir, locale, 'empty');
    return EXIT_NOT_A_PROJECT_DIR;
  }
  return null;
}

function printNotProjectDirectory(
  rootDir: string,
  locale: InitLocale,
  reason: 'unsafe' | 'nonempty' | 'empty',
): void {
  if (locale === 'zh-CN') {
    console.error(`✗  当前目录不是可初始化的项目目录：${rootDir}`);
    if (reason === 'unsafe') {
      console.error('   为避免误写，不能在 Home 目录或磁盘根目录初始化。');
    } else if (reason === 'nonempty') {
      console.error(
        '   未识别到顶层项目清单、源码文件或源码目录。请先进入实际项目根目录。',
      );
    } else {
      console.error(
        '   未发现 .git 或项目文件。交互终端中可确认通用项目，或使用 --empty。',
      );
    }
    return;
  }
  console.error(`✗  Not a project directory: ${rootDir}`);
  if (reason === 'unsafe') {
    console.error(
      '   Refusing to initialize a home directory or filesystem root.',
    );
  } else if (reason === 'nonempty') {
    console.error(
      '   No top-level manifest, source file, or source directory was detected.',
    );
  } else {
    console.error(
      '   No .git or recognized project manifest found. Use an interactive terminal or --empty for a new project.',
    );
  }
}

interface FileSnapshot {
  filePath: string;
  content: string | null;
}

interface DirectorySnapshot {
  dirPath: string;
  existed: boolean;
}

function getInitManagedFilePaths(
  rootDir: string,
  platforms: PlatformName[],
): string[] {
  const files = [
    '.starcode/state.json',
    '.starcode/config.json',
    '.starcode/project-profile.json',
    '.starcode/aesthetics/style-tokens.json',
    '.starcode/hooks/session-start.mjs',
    '.starcode/hooks/user-prompt-submit.mjs',
    '.starcode/logs/hooks.log',
    '.starcode/memory/prd.md',
    '.starcode/memory/spec.md',
    '.starcode/memory/decisions.md',
  ];
  if (platforms.includes('claude-code')) {
    files.push(
      '.starcode/hooks/session-start.sh',
      '.starcode/hooks/user-prompt-submit.sh',
      '.claude/settings.json',
      '.claude/skills/man8/SKILL.md',
      '.claude/skills/mamba/SKILL.md',
      '.claude/skills/solo/SKILL.md',
      '.claude/skills/starcode-mamba.md',
      '.claude/skills/starcode-solo.md',
      '.claude/skills/starcode-man8.md',
    );
    for (const mode of MODE_NAMES) {
      files.push(
        `.claude/skills/${mode}/SKILL.md`,
        `.claude/skills/starcode-${mode}.md`,
      );
    }
    for (const agent of ALL_AGENTS) {
      files.push(`.claude/agents/${agent.name}.md`);
    }
  }
  if (platforms.includes('cursor')) {
    files.push(
      '.cursor/rules/starcode-mamba.mdc',
      '.cursor/rules/starcode-man8.mdc',
      '.cursor/commands/mamba.md',
      '.cursor/commands/man8.md',
    );
    for (const fileName of STARCODE_CURSOR_RULE_FILES) {
      files.push(`.cursor/rules/${fileName}`);
    }
    for (const mode of MODE_NAMES) {
      files.push(`.cursor/commands/${mode}.md`);
    }
  }
  if (
    platforms.includes('codex') ||
    platforms.includes('zcode') ||
    platforms.includes('kimi-code')
  ) {
    files.push(
      'AGENTS.md',
      '.agents/skills/mamba/SKILL.md',
      '.agents/skills/man8/SKILL.md',
    );
    for (const mode of MODE_NAMES) {
      files.push(`.agents/skills/${mode}/SKILL.md`);
    }
  }
  if (platforms.includes('codex')) {
    files.push('.codex/skills/mamba/SKILL.md', '.codex/skills/man8/SKILL.md');
    for (const mode of MODE_NAMES) {
      files.push(`.codex/skills/${mode}/SKILL.md`);
    }
  }
  if (platforms.includes('zcode')) {
    files.push('.zcode/skills/mamba/SKILL.md', '.zcode/skills/man8/SKILL.md');
    for (const mode of MODE_NAMES) {
      files.push(`.zcode/skills/${mode}/SKILL.md`);
    }
  }
  if (platforms.includes('qoder')) {
    files.push('AGENTS.md');
    for (const mode of MODE_NAMES) {
      files.push(`.qoder/commands/${mode}.md`);
    }
  }
  if (platforms.includes('dsh')) {
    files.push('AGENTS.md');
    for (const mode of MODE_NAMES) {
      files.push(`.dsh/skills/${mode}/SKILL.md`);
    }
  }
  if (platforms.includes('copilot')) {
    files.push(
      '.github/copilot-instructions.md',
      '.github/prompts/mamba.prompt.md',
      '.github/prompts/man8.prompt.md',
    );
    for (const mode of MODE_NAMES) {
      files.push(`.github/prompts/${mode}.prompt.md`);
    }
  }
  return [...new Set(files.map((file) => path.join(rootDir, file)))];
}

async function snapshotFiles(filePaths: string[]): Promise<FileSnapshot[]> {
  return Promise.all(
    filePaths.map(async (filePath) => {
      try {
        return { filePath, content: await fs.readFile(filePath, 'utf-8') };
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') {
          return { filePath, content: null };
        }
        throw error;
      }
    }),
  );
}

async function snapshotDirectories(
  filePaths: string[],
  additionalDirectories: string[] = [],
): Promise<DirectorySnapshot[]> {
  const directories = new Set<string>(additionalDirectories);
  for (const filePath of filePaths) {
    let current = path.dirname(filePath);
    while (current !== path.dirname(current)) {
      directories.add(current);
      current = path.dirname(current);
    }
  }
  return Promise.all(
    [...directories].map(async (dirPath) => ({
      dirPath,
      existed: await pathExists(dirPath),
    })),
  );
}

async function restoreFiles(snapshots: FileSnapshot[]): Promise<void> {
  for (const snapshot of snapshots) {
    if (snapshot.content === null) {
      await fs.rm(snapshot.filePath, { force: true });
      continue;
    }
    await fs.mkdir(path.dirname(snapshot.filePath), { recursive: true });
    await fs.writeFile(snapshot.filePath, snapshot.content, 'utf-8');
  }
}

async function removeNewEmptyDirectories(
  snapshots: DirectorySnapshot[],
): Promise<void> {
  const candidates = snapshots
    .filter((snapshot) => !snapshot.existed)
    .sort((a, b) => b.dirPath.length - a.dirPath.length);
  for (const { dirPath } of candidates) {
    try {
      await fs.rmdir(dirPath);
    } catch {
      // Preserve non-empty directories and any user files they contain.
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function printPlatformCreatedFiles(
  platform: PlatformName,
  locale: InitLocale,
): void {
  if (platform === 'claude-code') {
    console.log(
      localize(
        locale,
        '  .claude/settings.json       # hook 注册',
        '  .claude/settings.json       # hook registration',
      ),
    );
    console.log(
      localize(
        locale,
        '  .claude/skills/             # solo + MVP-2 slash skills',
        '  .claude/skills/             # solo + MVP-2 slash skills',
      ),
    );
    return;
  }
  if (platform === 'cursor') {
    console.log('  .cursor/rules/              # Cursor project rules');
    return;
  }
  if (platform === 'codex') {
    console.log('  AGENTS.md                   # Codex managed block');
    console.log('  .agents/skills/              # Codex mode skills');
    return;
  }
  if (platform === 'zcode') {
    console.log('  AGENTS.md                   # ZCode managed block');
    console.log('  .agents/skills/             # ZCode mode skills');
    return;
  }
  if (platform === 'kimi-code') {
    console.log('  AGENTS.md                   # Kimi Code managed block');
    console.log('  .agents/skills/             # Kimi Code mode skills');
    return;
  }
  if (platform === 'qoder') {
    console.log('  AGENTS.md                   # Qoder managed block');
    console.log('  .qoder/commands/            # Qoder mode commands');
    return;
  }
  if (platform === 'dsh') {
    console.log(
      '  AGENTS.md                   # DeepSeek Harness managed block',
    );
    console.log('  .dsh/skills/                # DeepSeek Harness mode skills');
    return;
  }
  console.log('  .github/copilot-instructions.md # Copilot instructions');
}

function localize(
  locale: InitLocale,
  chinese: string,
  english: string,
): string {
  return locale === 'zh-CN' ? chinese : english;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
