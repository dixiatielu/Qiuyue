#!/usr/bin/env node
import { Credentials, credentialPaths } from './credentials.js';
import { ui, loadUiLanguage } from './ui-language.js';
import { parseArgs } from 'node:util';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import {
  appCredentials,
  createConfigAppRegistry,
  loadConfig,
  resolveDefaultGalleryDirectory,
} from './config.js';
import { Store } from './store.js';
import { createTools, forReview } from './tools.js';
import { PiBrain } from './brain.js';
import { LifeRuntime } from './runtime.js';
import { controlCommands, handleControl, requestControl, serveControl } from './control.js';
import { errorText } from './domain.js';
import { modelReadiness, modelUse } from './model.js';
import { probeModel } from './probe.js';
import { evalModel } from './eval.js';
import { Monitor } from './monitor.js';
import { followDisplay } from './display-client.js';
import { EmbeddingClient, SemanticRecall } from './recall.js';
import { AppHost } from './app-host.js';
import { AppRegistry } from './app-registry.js';
import { AppManager, type AppReloadResult } from './app-manager.js';
import { createBuiltinAppRegistrations } from './apps/index.js';

async function main() {
  process.umask(0o077);
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'config.json' },
      cases: { type: 'string' },
      case: { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      follow: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const configPath = resolve(values.config!);
  loadUiLanguage(configPath);
  const command = values.help ? 'help' : positionals[0] ?? 'help';
  if (command === 'help') {
    console.log(ui(
      `qiuyue-digital-life\n\n  npm run dev -- <command> --config config.json\n\n  run                     Start the single daemon\n  apps migrate [--dry-run]  Migrate legacy adapters/plugins configuration and settings offline\n  identities migrate      Migrate v1 platform identities offline\n  validate                Check configuration, apps, model, and credentials (offline)\n  models [provider]       List Pi models and image support\n  models probe [role]     Probe model/gateway capabilities (main, review, or compaction)\n  models eval [role]      Run isolated behavioral regression suite (main or review; --cases <file> --case <id>)\n  status | logs | health  Inspect continuing state, logs, or runtime/memory health\n  backup [--out <dir>] [--keep <N>]  Create an online hot backup (excludes credentialsFile)\n  apps list               Inspect configured/running app instances and pending changes\n  apps status             Inspect full app manager status, discovered apps, and diagnostics\n  apps reload [ID|all]    Reload hot-reloadable app instances without restarting the daemon\n  tui                     Connect to the live terminal (exiting does not stop the daemon)\n  webui                   Serve the management web page (a process apart from the daemon)\n  logs --follow           Subscribe to live NDJSON display events\n  pause | resume          Pause or resume the digital life\n  life on | life off      Enable or disable autonomous life\n  memory search <query>   Search memories and personal notes\n  memory show <ID>        Inspect a memory and its sources\n  memory correct <ID> <content>  Correct a memory while retaining versions\n  memory retire <ID> [ID...]  Retire active habits, practices, or impressions while keeping history\n  memory forget <ID>      Preview deletion; add --yes to proceed\n  person link <A> <B>     Link two cross-platform person refs as the same person\n  person unlink <A> <B>   Remove a cross-platform person link\n  person list [ref]       List cross-platform person links (or linked refs for one person)\n  replay <cases.json>     Ask of past moments what memory a thought would have had in view (reads the database only)\n\nRestart after changing core configuration or restart-required apps. The limits.modelCallsPerDay budget follows the configured timeZone calendar day (default Asia/Shanghai).`,
      `qiuyue-digital-life\n\n  npm run dev -- <命令> --config config.json\n\n  run                     启动唯一常驻主体\n  apps migrate [--dry-run]  停机将旧版 adapters/plugins 配置与存储迁移为统一 apps 格式\n  identities migrate      停机迁移早期平台标识\n  validate                离线检查配置、应用、模型与凭据是否就绪\n  models [provider]       列出Pi模型及图片能力\n  models probe [角色]     探测模型与网关能力（main、review 或 compaction）\n  models eval [角色]      运行隔离的行为回归评测（main 或 review；支持 --cases <文件> --case <ID>）\n  status | logs | health  查看持续状态、运行记录或健康诊断\n  backup [--out <目录>] [--keep <N>]  创建在线热备份（严格排除凭据文件）\n  apps list               查看已配置/运行中的应用实例及待应用修改\n  apps status             查看完整应用管理器状态、已发现应用与诊断信息\n  apps reload [ID|all]    在不重启常驻进程的情况下热重载可热重载的应用实例\n  tui                     连接实时终端（退出不停止主体）\n  webui                   启动管理网页（独立于常驻进程）\n  logs --follow           订阅实时 NDJSON 展示事件\n  pause | resume          整体暂停/恢复\n  life on | life off      开关自主生活\n  memory search <查询>    检索记忆及个人笔记\n  memory show <ID>        查看记忆及来源\n  memory correct <ID> <内容>  修正并保留版本\n  memory retire <ID> [ID...]  停用当前习惯、惯例或印象（保留历史与来源）\n  memory forget <ID>      预览删除范围；追加 --yes 执行\n  person link <A> <B>     关联两个跨平台人物标识为同一人\n  person unlink <A> <B>   解除跨平台人物标识关联\n  person list [ref]       查看跨平台人物关联列表（或指定人物的关联组）\n  replay <cases.json>     回放过去的时刻，看当时的思考能看到哪些记忆（只读数据库）\n\n修改核心配置或需重启类应用后请重启常驻进程。limits.modelCallsPerDay 预算按配置的 timeZone 自然日计算（默认 Asia/Shanghai）。`,
    ));
    return;
  }
  if (command === 'models' && positionals[1] !== 'probe' && positionals[1] !== 'eval') {
    console.log(JSON.stringify(builtinModels().getModels(positionals[1]).map(model => ({ provider: model.provider, id: model.id, input: model.input })), null, 2));
    return;
  }
  // Before loading the configuration, so the page and offline migrations still open when configuration needs migration or repair.
  if (command === 'webui') {
    const { runWebUi } = await import('./webui/server.js');
    await runWebUi(configPath);
    return;
  }
  if (command === 'apps' && positionals[1] === 'migrate') {
    const { migrateToApps } = await import('./apps-migration.js');
    const result = await migrateToApps(configPath, {
      dryRun: values['dry-run'] === true,
      validateCandidateConfig: (_candidate, candidatePath) => {
        loadConfig(candidatePath);
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'identities' && positionals[1] === 'migrate') {
    const { migrateIdentities } = await import('./identity-migration.js');
    console.log(JSON.stringify(await migrateIdentities(configPath)));
    return;
  }
  if (values['dry-run']) throw new Error('--dry-run is only available for apps migrate.');

  const config = loadConfig(configPath);
  if (command === 'models' && positionals[1] === 'probe') {
    const role = positionals[2] ?? 'main';
    if (!['main', 'review', 'compaction'].includes(role)) {
      throw new Error(ui('models probe accepts main, review, or compaction.', 'models probe 仅支持 main、review 或 compaction。'));
    }
    const credentials = new Credentials(credentialPaths(configPath, config.credentialsFile));
    const selected = role === 'main' ? modelUse(config, 'main').thinking : role === 'review' ? modelUse(config, 'review').thinking : modelUse(config, 'main').compaction;
    const report = await probeModel(selected, { credential: credentials.get, requireVision: role !== 'compaction' });
    console.log(JSON.stringify({ role, ...report }, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === 'models' && positionals[1] === 'eval') {
    const role = positionals[2] ?? 'main';
    if (!['main', 'review'].includes(role)) {
      throw new Error(ui('models eval accepts main or review.', 'models eval 仅支持 main 或 review。'));
    }
    const credentials = new Credentials(credentialPaths(configPath, config.credentialsFile));
    const customCases = values.cases ? JSON.parse(readFileSync(resolve(values.cases), 'utf8')) : undefined;
    if (customCases !== undefined && !Array.isArray(customCases)) {
      throw new Error(ui('--cases must point to a JSON array of eval cases.', '--cases 必须指向评测用例数组 JSON 文件。'));
    }
    const caseIds = values.case ? values.case.split(',').map(id => id.trim()).filter(Boolean) : undefined;
    const report = await evalModel({
      config,
      role: role as 'main' | 'review',
      credential: credentials.get,
      ...(customCases ? { cases: customCases } : {}),
      ...(caseIds?.length ? { caseIds } : {}),
    });
    console.log(JSON.stringify({ role, ...report }, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === 'tui') {
    const { runTui } = await import('./tui.js');
    runTui(config.socket);
    return;
  }
  if (values.follow && command !== 'logs') throw new Error('--follow is only available for logs.');
  if ((values.out !== undefined || values.keep !== undefined) && command !== 'backup') throw new Error('--out and --keep are only available for backup.');
  if (command === 'logs' && values.follow) {
    let lastConnection = '';
    const stop = followDisplay(config.socket, packet => {
      if (process.stdout.writableLength > 2_000_000) {
        process.stderr.write(ui('Log output is too slow; the display subscription was disconnected.\n', '日志输出过慢，已断开展示订阅。\n'));
        finish();
        process.exitCode = 1;
        return;
      }
      process.stdout.write(JSON.stringify(packet) + '\n');
    }, (connected, message) => {
      if (message !== lastConnection) {
        lastConnection = message;
        process.stderr.write(message + '\n');
      }
    });
    const finish = () => {
      stop();
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      process.stdout.off('error', onOutputError);
    };
    const onOutputError = (error: NodeJS.ErrnoException) => {
      finish();
      if (error.code !== 'EPIPE') {
        console.error(errorText(error));
        process.exitCode = 1;
      }
    };
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    process.stdout.on('error', onOutputError);
    return;
  }
  if (command === 'replay') {
    // Offline and read-only: it neither reaches the daemon nor opens the store for writing.
    if (!positionals[1]) throw new Error(ui('replay needs the path of a cases file.', 'replay 需要样本文件的路径。'));
    const casesPath = resolve(positionals[1]);
    const { replay, cachedEmbedder } = await import('./replay.js');
    const key = new Credentials(credentialPaths(configPath, config.credentialsFile)).get;
    const embedder = cachedEmbedder(new EmbeddingClient(config.embedding, fetch, key), `${casesPath}.vectors.json`);
    console.log(JSON.stringify(await replay(config.database, config, embedder, JSON.parse(readFileSync(casesPath, 'utf8'))), null, 2));
    return;
  }
  if (command !== 'run' && command !== 'validate') {
    // A mistyped command stops here, before it reaches the daemon or opens the store.
    if (!controlCommands.includes(command)) {
      throw new Error(ui('Unknown command. Use help to view management commands.', '未知命令。使用 help 查看管理命令。'));
    }
    const controlArgs = command === 'backup'
      ? [...positionals, ...(values.out ? ['--out', resolve(values.out)] : []), ...(values.keep ? ['--keep', values.keep] : [])]
      : positionals;
    const result = await requestControl(config, { args: controlArgs, yes: values.yes }, configPath);
    if (command === 'apps' && positionals[1] === 'reload') {
      const reload = result as AppReloadResult;
      if (reload.status === 'failed') process.exitCode = 1;
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const credentials = new Credentials(credentialPaths(configPath, config.credentialsFile));
  if (command === 'validate') {
    const registry = createConfigAppRegistry(config.appsDirectory);
    const { problems, uses, warnings: modelWarnings } = modelReadiness(config, credentials.get);
    const warnings = [...modelWarnings];
    if (config.embedding.enabled && !credentials.get(config.embedding.apiKeyEnv)) {
      problems.push(ui(`Missing ${config.embedding.apiKeyEnv} for embedding.`, `缺少 embedding 所需的 ${config.embedding.apiKeyEnv}。`));
    }
    const appsCheck = appCredentials(config, credentials.get, registry);
    problems.push(...appsCheck.problems);
    warnings.push(...appsCheck.warnings);
    if (!config.embedding.enabled) {
      warnings.push(ui('embedding is disabled; thoughts will not recall memories on their own, though recall still works when asked for.', 'embedding 未启用；思考时不会自动想起记忆，主动回忆仍可用。'));
    }
    console.log(JSON.stringify({
      valid: problems.length === 0,
      problems,
      warnings,
      models: uses,
      runtime: process.version,
      apps: Object.entries(config.apps).map(([instanceId, entry]) => ({
        instanceId,
        app: entry.app,
        enabled: entry.enabled,
        ...(entry.accountId !== undefined ? { accountId: entry.accountId } : {}),
      })),
      snowlumaConfigured: Object.values(config.apps).some(entry => entry.app === 'snowluma' && entry.enabled),
    }, null, 2));
    if (problems.length) process.exitCode = 1;
    return;
  }

  const readiness = modelReadiness(config, credentials.get);
  if (readiness.problems.length) throw new Error(readiness.problems.join('\n'));

  const store = new Store(config.database, config.life.enabled, config.timeZone);
  const release = store.acquireDaemon();
  const configDir = dirname(configPath);
  let activeConfig = config;
  let runtime: LifeRuntime | undefined;
  let brain: PiBrain | undefined;
  let reviewer: PiBrain | undefined;
  const host = new AppHost([]);
  const recall = config.embedding.enabled
    ? new SemanticRecall(config, store, new EmbeddingClient(config.embedding, fetch, credentials.get), () => host.knownEmojiNames())
    : undefined;
  const registry = new AppRegistry({
    builtins: createBuiltinAppRegistrations({
      store,
      host,
      semantics: recall,
      embedding: config.embedding,
      baseDir: configDir,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(activeConfig, configDir),
      getThoughtContext: () => brain?.thought,
      timeZone: config.timeZone,
      actionsPerHour: config.limits.actionsPerHour,
    }),
    appsDirectory: config.appsDirectory,
  });
  const appManager = new AppManager({
    config,
    registry,
    host,
    store,
    readConfig: () => (activeConfig = loadConfig(configPath)),
    credential: credentials.get,
    readCredentials: () => new Credentials(credentials.paths).get,
  });
  const monitor = new Monitor(config, store, 2000, credentials.get, {
    projectors: () => host.displayProjectors(),
    previewUrl: value => host.mediaPreviewUrl(value),
  });
  let server: Awaited<ReturnType<typeof serveControl>> | undefined;
  const stopServices = async () => {
    // Thoughts and reloads end first, then what they use. A failure in one must not leave the rest, the platform connections among them, running.
    const results = [
      ...await Promise.allSettled([appManager.stop(), runtime?.stop()]),
      ...await Promise.allSettled([recall?.stop(), host.stop()]),
    ];
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, errors.map(errorText).join('; '));
  };
  try {
    brain = new PiBrain(config, store, createTools(config, store, () => brain!.thought, recall, host), undefined, monitor, recall, credentials.get);
    // Review runs beside the thoughts with tools of its own; the live view follows the thoughts, and review shows there through its trace (ADR-0012).
    reviewer = new PiBrain(config, store, forReview(createTools(config, store, () => reviewer!.thought, recall, host)), undefined, undefined, recall, credentials.get, 'review');
    runtime = new LifeRuntime(config, store, brain, reviewer);
    appManager.connect(
      runtime,
      () => {
        const changed = brain!.refreshTools();
        reviewer!.refreshTools();
        return changed;
      },
      () => brain!.activityPrompts(),
    );
    server = await serveControl(
      config.socket,
      request => handleControl(store, request, runtime, appManager, { config, configPath }),
      monitor,
    );
    // Recovery must precede live collection; perception keeps running even if paused.
    store.recover();
    await appManager.start();
    // Messages are embedded as they arrive, so recall starts listening before perception does.
    recall?.start();
    runtime.start();
    console.log(ui(`Digital life started; management socket: ${config.socket}`, `数字生命已启动；管理入口 ${config.socket}`));
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      try { await stopServices(); }
      finally {
        monitor.close();
        server!.closeClients();
        await new Promise<void>(resolve => server!.close(() => resolve()));
        release();
        store.close();
      }
    };
    const onShutdown = () => { void shutdown().catch(error => { console.error(errorText(error)); process.exitCode = 1; }); };
    process.once('SIGINT', onShutdown);
    process.once('SIGTERM', onShutdown);
  } catch (error) {
    try { await stopServices(); } catch (cleanupError) { console.error(errorText(cleanupError)); }
    finally {
      monitor.close();
      server?.closeClients();
      server?.close();
      release();
      store.close();
    }
    throw error;
  }
}

main().catch(error => { console.error(errorText(error)); process.exitCode = 1; });
