import { join } from 'node:path';
import { environmentCredential, type CredentialReader } from '../credentials.js';
import {
  appCredentials,
  createConfigAppRegistry,
  resolveDefaultGalleryDirectory,
  type Config,
  type NormalizedAppInstanceConfig,
} from '../config.js';
import { Store } from '../store.js';
import { createTools } from '../tools.js';
import { contextIdentity } from '../brain.js';
import { EmbeddingClient, SemanticRecall } from '../recall.js';
import { AppHost, createAppInstanceSync, createDisabledAppInstance, type AppRuntimeInstance } from '../app-host.js';
import { createBuiltinAppRegistrations } from '../apps/index.js';
import { modelReadiness } from '../model.js';

const offline = () => { throw new Error('Offline inspection takes no action.'); };

/**
 * Build, offline, the tools a configuration would start with: which built-in apps it enables,
 * whether external apps are enabled (without ever executing external code, ADR-0020),
 * and which working context identity it would continue.
 */
export function inspectConfig(config: Config, credential: CredentialReader = environmentCredential) {
  const store = new Store(':memory:');
  let host: AppHost | undefined;
  try {
    host = new AppHost([]);
    const recall = config.embedding.enabled
      ? new SemanticRecall(config, store, new EmbeddingClient(config.embedding, fetch, credential), () => host!.knownEmojiNames())
      : undefined;
    const registry = createConfigAppRegistry(config.appsDirectory);
    const builtinDefs = new Map(
      createBuiltinAppRegistrations({
        store,
        host,
        semantics: recall,
        embedding: config.embedding,
        defaultGalleryDir: () => resolveDefaultGalleryDirectory(config),
        timeZone: config.timeZone,
        actionsPerHour: config.limits.actionsPerHour,
      }).map(reg => [reg.manifest.id, reg]),
    );

    const planned = new Map<string, NormalizedAppInstanceConfig>();
    for (const [instanceId, entry] of Object.entries(config.apps)) {
      planned.set(instanceId, entry);
    }
    for (const regEntry of registry.list()) {
      if (!regEntry.traits.multiInstance && regEntry.manifest.defaultEnabled === true && !planned.has(regEntry.id)) {
        planned.set(regEntry.id, {
          app: regEntry.id,
          enabled: true,
          tools: { allow: '*', deny: [] },
          settings: structuredClone(regEntry.manifest.defaults ?? {}),
        });
      }
    }

    let hasExternalApps = false;
    const instances: AppRuntimeInstance[] = [];
    for (const [instanceId, entry] of planned) {
      const regEntry = registry.get(entry.app);
      if (!regEntry) continue;
      if (regEntry.origin === 'external') {
        if (entry.enabled) hasExternalApps = true;
        continue;
      }
      const dataDirectory = join(config.appsDataDirectory, instanceId);
      const account = regEntry.traits.account && entry.accountId
        ? { platform: regEntry.traits.account.platform, accountId: entry.accountId }
        : undefined;
      if (!entry.enabled) {
        instances.push(
          createDisabledAppInstance({
            instanceId,
            manifest: regEntry.manifest,
            traits: regEntry.traits,
            essential: entry.essential,
            account,
            dataDirectory,
          }),
        );
        continue;
      }
      const builtinReg = builtinDefs.get(regEntry.id);
      if (!builtinReg) continue;
      const definition = typeof builtinReg.definition === 'function' ? builtinReg.definition() : builtinReg.definition;
      if (definition && typeof (definition as Promise<unknown>).then === 'function') {
        throw new Error(`Built-in app "${regEntry.id}" definition must be synchronous for offline inspection.`);
      }
      instances.push(
        createAppInstanceSync({
          definition: definition as Exclude<typeof definition, Promise<unknown>>,
          instanceId,
          traits: regEntry.traits,
          essential: entry.essential,
          enabled: true,
          account,
          tokenEnv: entry.tokenEnv,
          settings: entry.settings,
          permissions: entry.tools,
          directory: builtinReg.directory ?? config.appsDirectory,
          dataDirectory,
          store,
          credential,
          host,
          activate: false,
        }),
      );
    }

    host.install(instances);
    const tools = createTools(config, store, offline, recall, host);
    const currentTools = tools.current();
    const enabled = host.enabledIds();
    const instanceTools = Object.fromEntries(instances.map(instance => [instance.instanceId, instance.listToolNames()]));
    return {
      identities: [contextIdentity(config, tools)],
      plugins: enabled,
      apps: enabled,
      hasExternalApps,
      tools: currentTools.map(tool => tool.name),
      instanceTools,
      credentials: appCredentials(config, credential, registry),
      activityPrompts: host.activityPrompts(new Set(currentTools.map(tool => tool.name))),
      platformNotes: host.platformNotes(),
      models: modelReadiness(config, credential),
    };
  } finally {
    void host?.stop().catch(() => {});
    store.close();
  }
}
