import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..');
const WORKSPACE_ROOT = path.resolve(DESKTOP_DIR, '../..');
const STAGE_DIR = path.join(DESKTOP_DIR, '.stage');

/** 解析命令行参数（支持 --skip-rebuild / --rebuild-sharp / --arch=<arch> / --platform=<platform>） */
function parseCliArgs(argv) {
  let skipRebuild = false;
  let rebuildSharp = false;
  let arch = process.arch;
  let platform = process.platform;

  for (const arg of argv) {
    if (arg === '--skip-rebuild') {
      skipRebuild = true;
    } else if (arg === '--rebuild-sharp') {
      rebuildSharp = true;
    } else if (arg.startsWith('--arch=')) {
      const value = arg.slice('--arch='.length).trim();
      if (value) arch = value;
    } else if (arg.startsWith('--platform=')) {
      const value = arg.slice('--platform='.length).trim();
      if (value) platform = value;
    }
  }

  return { skipRebuild, rebuildSharp, arch, platform };
}

/** 校验前置构建产物已齐备，缺失时立即 Fail-Fast */
function assertPrerequisites() {
  const required = [
    path.join(DESKTOP_DIR, 'dist/main/index.js'),
    path.join(DESKTOP_DIR, 'dist/preload/index.cjs'),
    path.join(DESKTOP_DIR, 'dist/utility/server-host.js'),
    path.join(WORKSPACE_ROOT, 'apps/web/dist/index.html'),
    path.join(WORKSPACE_ROOT, 'apps/server/dist/app.js'),
  ];
  const missing = required.filter((filePath) => !fs.existsSync(filePath));
  if (missing.length > 0) {
    throw new Error(
      `打包前置产物缺失，请先执行 pnpm build：\n${missing.map((m) => `  - ${m}`).join('\n')}`,
    );
  }
}

/** 运行 pnpm deploy 将 @cutdesk/desktop 生产依赖独立部署至 .stage（自动兼容 pnpm 10 --legacy 要求） */
function runPnpmDeploy() {
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const baseArgs = ['--filter', '@cutdesk/desktop', 'deploy', '--prod', STAGE_DIR];

  console.log('[stage-build] 正在执行 pnpm deploy --prod...');
  const firstAttempt = spawnSync(pnpmCmd, baseArgs, {
    cwd: WORKSPACE_ROOT,
    encoding: 'utf8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
  });

  if (firstAttempt.status === 0) {
    if (firstAttempt.stdout && firstAttempt.stdout.trim()) {
      console.log(firstAttempt.stdout.trim());
    }
    return;
  }

  const combinedErr = `${firstAttempt.stdout ?? ''}\n${firstAttempt.stderr ?? ''}`;
  const needsLegacy =
    combinedErr.includes('--legacy') || combinedErr.includes('inject-workspace-packages');

  if (!needsLegacy) {
    throw new Error(`pnpm deploy 失败（exit=${String(firstAttempt.status)}）：\n${combinedErr}`);
  }

  // pnpm 10 未启用 inject-workspace-packages 时，显式回退至 --legacy 部署独立依赖树
  console.log('[stage-build] 检测到 pnpm 10 workspace 策略，切换 --legacy 模式重试...');
  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  const legacyAttempt = spawnSync(
    pnpmCmd,
    ['--filter', '@cutdesk/desktop', 'deploy', '--prod', '--legacy', STAGE_DIR],
    {
      cwd: WORKSPACE_ROOT,
      encoding: 'utf8',
      stdio: 'inherit',
      shell: process.platform === 'win32',
    },
  );
  if (legacyAttempt.status !== 0) {
    throw new Error(`pnpm deploy --legacy 失败（exit=${String(legacyAttempt.status)}）。`);
  }
}

/** 在 .stage/node_modules（含 pnpm .pnpm 虚拟存储）中定位指定包的全部真实目录（严格限定在 .stage 内） */
function findStagedPackageDirs(packageName) {
  const realStageRoot = fs.realpathSync(STAGE_DIR);
  const results = new Set();
  const segments = packageName.split('/');

  const tryRecord = (candidate) => {
    if (!fs.existsSync(candidate)) return;
    const resolved = fs.realpathSync(candidate);
    const rel = path.relative(realStageRoot, resolved);
    // 安全红线：严禁越出 .stage 触碰根 Workspace node_modules
    if (rel.startsWith('..') || path.isAbsolute(rel)) return;
    results.add(resolved);
  };

  const nmDir = path.join(STAGE_DIR, 'node_modules');
  tryRecord(path.join(nmDir, ...segments));

  const pnpmStoreDir = path.join(nmDir, '.pnpm');
  if (fs.existsSync(pnpmStoreDir)) {
    for (const entry of fs.readdirSync(pnpmStoreDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      tryRecord(path.join(pnpmStoreDir, entry.name, 'node_modules', ...segments));
    }
  }

  return Array.from(results);
}

/** 同步前端静态产物、桌面端编译产物及服务端运行期必需资产至 .stage */
function copyRuntimeAssets() {
  const webDistSrc = path.join(WORKSPACE_ROOT, 'apps/web/dist');
  const webDistDst = path.join(STAGE_DIR, 'web-dist');
  fs.rmSync(webDistDst, { recursive: true, force: true });
  fs.cpSync(webDistSrc, webDistDst, { recursive: true, force: true });

  const desktopDistSrc = path.join(DESKTOP_DIR, 'dist');
  const desktopDistDst = path.join(STAGE_DIR, 'dist');
  fs.rmSync(desktopDistDst, { recursive: true, force: true });
  fs.cpSync(desktopDistSrc, desktopDistDst, { recursive: true, force: true });

  // 确保 SQLite 自动迁移目录与 Colab 云端引导脚本在生产依赖树中完整存在（先清旧再拷避免 pnpm 硬链接触发 EEXIST）
  const migrationsSrc = path.join(WORKSPACE_ROOT, 'apps/server/dist/db/migrations');
  const migrationsFallbackSrc = path.join(WORKSPACE_ROOT, 'apps/server/src/db/migrations');
  const resolvedMigrationsSrc = fs.existsSync(migrationsSrc)
    ? migrationsSrc
    : migrationsFallbackSrc;

  const colabAssetsSrc = path.join(WORKSPACE_ROOT, 'apps/server/dist/colab/assets');
  const colabAssetsFallbackSrc = path.join(WORKSPACE_ROOT, 'apps/server/src/colab/assets');
  const resolvedColabAssetsSrc = fs.existsSync(colabAssetsSrc)
    ? colabAssetsSrc
    : colabAssetsFallbackSrc;

  const syncDirectory = (srcDir, dstDir) => {
    if (!fs.existsSync(srcDir)) return;
    if (fs.existsSync(dstDir) && fs.realpathSync(srcDir) === fs.realpathSync(dstDir)) return;
    fs.rmSync(dstDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dstDir), { recursive: true });
    fs.cpSync(srcDir, dstDir, { recursive: true, force: true });
  };

  for (const serverPkgDir of findStagedPackageDirs('@cutdesk/server')) {
    const migrationsDst = path.join(serverPkgDir, 'dist/db/migrations');
    syncDirectory(resolvedMigrationsSrc, migrationsDst);
    const journalPath = path.join(migrationsDst, 'meta/_journal.json');
    if (!fs.existsSync(journalPath)) {
      throw new Error(`迁移元数据缺失，无法完成打包：${journalPath}`);
    }
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    for (const entry of journal.entries ?? []) {
      const sqlFile = path.join(migrationsDst, `${entry.tag}.sql`);
      if (!fs.existsSync(sqlFile)) {
        throw new Error(`迁移脚本缺失（journal=${entry.tag}）：${sqlFile}`);
      }
    }

    const colabAssetsDst = path.join(serverPkgDir, 'dist/colab/assets');
    syncDirectory(resolvedColabAssetsSrc, colabAssetsDst);
  }

  // 确保内置技能目录随 @cutdesk/skills 一并落盘
  const skillsBuiltinSrc = path.join(WORKSPACE_ROOT, 'packages/skills/builtin');
  if (fs.existsSync(skillsBuiltinSrc)) {
    for (const skillsPkgDir of findStagedPackageDirs('@cutdesk/skills')) {
      syncDirectory(skillsBuiltinSrc, path.join(skillsPkgDir, 'builtin'));
    }
  }
}

/** 精简 .stage/package.json 入口字段并清理已平铺复制的 @cutdesk/web 冗余节点 */
function finalizeStageManifest() {
  const stagePkgPath = path.join(STAGE_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(stagePkgPath, 'utf8'));
  pkg.main = 'dist/main/index.js';
  delete pkg.devDependencies;
  delete pkg.scripts;

  if (pkg.dependencies) {
    delete pkg.dependencies['@cutdesk/web'];
    for (const [depName, depVer] of Object.entries(pkg.dependencies)) {
      if (typeof depVer === 'string' && depVer.startsWith('workspace:')) {
        const depPkgPath = path.join(STAGE_DIR, 'node_modules', ...depName.split('/'), 'package.json');
        const resolvedVer = fs.existsSync(depPkgPath)
          ? JSON.parse(fs.readFileSync(depPkgPath, 'utf8')).version
          : pkg.version;
        pkg.dependencies[depName] = resolvedVer || '0.1.0';
      }
    }
  }
  const stagedWebPkg = path.join(STAGE_DIR, 'node_modules/@cutdesk/web');
  if (fs.existsSync(stagedWebPkg)) {
    fs.rmSync(stagedWebPkg, { recursive: true, force: true });
  }

  fs.writeFileSync(stagePkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

/** 读取当前工作区锁定的 Electron 版本号 */
function readElectronVersion() {
  const electronPkgPath = path.join(DESKTOP_DIR, 'node_modules/electron/package.json');
  if (!fs.existsSync(electronPkgPath)) {
    throw new Error(`未找到本地 Electron 安装包清单：${electronPkgPath}`);
  }
  const pkg = JSON.parse(fs.readFileSync(electronPkgPath, 'utf8'));
  if (!pkg.version) {
    throw new Error('无法解析 Electron 版本号。');
  }
  return pkg.version;
}

/** 仅在 .stage 目录内针对 Electron ABI 重建原生模块，绝不触碰根 Workspace node_modules */
async function rebuildNativeModulesInStage(options) {
  if (options.skipRebuild) {
    console.log('[stage-build] 已指定 --skip-rebuild，跳过 @electron/rebuild 原生编译。');
    return;
  }

  const electronVersion = readElectronVersion();
  const targetModules = options.rebuildSharp ? ['better-sqlite3', 'sharp'] : ['better-sqlite3'];
  const { rebuild } = await import('@electron/rebuild');

  let rebuiltCount = 0;
  for (const modName of targetModules) {
    for (const modDir of findStagedPackageDirs(modName)) {
      if (!fs.existsSync(path.join(modDir, 'binding.gyp'))) continue;
      // 删除宿主机编译 build 目录，避免误加载旧产物或 pnpm 硬链接回写
      fs.rmSync(path.join(modDir, 'build'), { recursive: true, force: true });
      const prebuildFile = path.join(modDir, 'prebuilds', `${options.platform}-${options.arch}.node`);
      if (modName === 'better-sqlite3' && fs.existsSync(prebuildFile)) {
        console.log(`[stage-build] 命中 better-sqlite3 N-API 预编译（${options.platform}-${options.arch}），免重建。`);
        rebuiltCount += 1;
        continue;
      }
      console.log(`[stage-build] 正在重建 Electron ${electronVersion} (${options.arch}): ${path.relative(STAGE_DIR, modDir)}`);
      await rebuild({ buildPath: modDir, projectRootPath: modDir, electronVersion, arch: options.arch, force: true });
      rebuiltCount += 1;
    }
  }

  if (rebuiltCount === 0) {
    throw new Error('未在 .stage/node_modules 中找到需要重建的 better-sqlite3 原生模块。');
  }

  // 校验 sharp N-API 预编译包存在性
  const sharpDirs = findStagedPackageDirs('sharp');
  if (sharpDirs.length === 0) {
    console.warn('[stage-build] 提示：未在 .stage/node_modules 发现 sharp 依赖。');
  }
}

/** 将原创矢量图标 icon.svg 自动渲染为 electron-builder 所需的 512x512 icon.png */
async function ensureDesktopIconPng() {
  const svgPath = path.join(DESKTOP_DIR, 'build/icon.svg');
  const pngPath = path.join(DESKTOP_DIR, 'build/icon.png');
  if (!fs.existsSync(svgPath)) {
    throw new Error(`缺失桌面端矢量源图标：${svgPath}`);
  }
  const needsRender =
    !fs.existsSync(pngPath) || fs.statSync(svgPath).mtimeMs > fs.statSync(pngPath).mtimeMs;
  if (!needsRender) return;

  const req = createRequire(path.join(WORKSPACE_ROOT, 'apps/server/package.json'));
  const sharp = req('sharp');
  await sharp(svgPath).resize(512, 512).png().toFile(pngPath);
  console.log(`[stage-build] 已渲染 512x512 桌面图标：${path.relative(WORKSPACE_ROOT, pngPath)}`);
}

/** 递归删除 .stage 真实目录树下的 *.map 死重（不跟随符号链接，杜绝越界） */
function removeSourceMapsInDir(rootDir) {
  let removed = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.map')) {
        fs.rmSync(fullPath, { force: true });
        removed += 1;
      }
    }
  }
  return removed;
}

/** 裁剪 Pi 依赖死重、非目标架构原生 prebuilds 与 quickjs-wasi 伪 .so WASM */
function pruneStagedDependencies(options) {
  const targetTriple = `${options.platform}-${options.arch}`;
  const piDeadPaths = ['dist/bundle', 'docs', 'examples', 'CHANGELOG.md', 'dist/modes/interactive/assets'];

  for (const piDir of findStagedPackageDirs('@earendil-works/pi-coding-agent')) {
    for (const rel of piDeadPaths) {
      fs.rmSync(path.join(piDir, rel), { recursive: true, force: true });
    }
    // 强校验：pi-coding-agent/dist/config.js 在模块导入期同步 readFileSync(package.json)，严禁丢失
    const pkgJson = path.join(piDir, 'package.json');
    if (!fs.existsSync(pkgJson)) {
      throw new Error(`裁剪后缺失关键清单文件：${pkgJson}`);
    }
  }

  for (const tuiDir of findStagedPackageDirs('@earendil-works/pi-tui')) {
    const nativeDir = path.join(tuiDir, 'native');
    if (!fs.existsSync(nativeDir)) continue;
    for (const entry of fs.readdirSync(nativeDir, { withFileTypes: true })) {
      const entryPath = path.join(nativeDir, entry.name);
      if (!entry.isDirectory()) {
        fs.rmSync(entryPath, { force: true });
        continue;
      }
      if (entry.name !== options.platform) {
        fs.rmSync(entryPath, { recursive: true, force: true });
        continue;
      }
      fs.rmSync(path.join(entryPath, 'src'), { recursive: true, force: true });
      const prebuildsDir = path.join(entryPath, 'prebuilds');
      if (!fs.existsSync(prebuildsDir)) continue;
      for (const pb of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
        if (pb.name !== targetTriple) {
          fs.rmSync(path.join(prebuildsDir, pb.name), { recursive: true, force: true });
        }
      }
    }
  }

  // CutDesk 禁用 codemode，移除 quickjs-wasi 伪装 .so 后缀的 WASM 防 codesign/strip 误判
  for (const qjsDir of findStagedPackageDirs('quickjs-wasi')) {
    fs.rmSync(path.join(qjsDir, 'extensions'), { recursive: true, force: true });
    fs.rmSync(path.join(qjsDir, 'quickjs.wasm'), { force: true });
  }

  const nmDir = path.join(STAGE_DIR, 'node_modules');
  const removedMaps = fs.existsSync(nmDir) ? removeSourceMapsInDir(nmDir) : 0;
  console.log(
    `[stage-build] 已完成 Pi 依赖裁剪与防雷处理（目标=${targetTriple}，清理 .map=${removedMaps} 个）`,
  );
}

/** 保持开源打包产物洁净：初始化空的 .stage/optional-seed/ 占位目录（零私有配置） */
function stageEmptyOptionalSeedDir() {
  const seedDir = path.join(STAGE_DIR, 'optional-seed');
  fs.rmSync(seedDir, { recursive: true, force: true });
  fs.mkdirSync(seedDir, { recursive: true });
  console.log('✅ CLEAN OPEN-SOURCE BUILD: optional-seed 为空（零私有配置）');
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  assertPrerequisites();
  await ensureDesktopIconPng();

  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });

  runPnpmDeploy();
  copyRuntimeAssets();
  stageEmptyOptionalSeedDir();
  finalizeStageManifest();
  pruneStagedDependencies(options);
  await rebuildNativeModulesInStage(options);

  console.log(`[stage-build] 隔离打包目录已就绪：${STAGE_DIR}`);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[stage-build] 执行失败：${message}`);
  process.exit(1);
});
