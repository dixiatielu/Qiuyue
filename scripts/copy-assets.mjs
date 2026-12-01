import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

for (const dir of ['prompts', 'webui/public']) {
  cpSync(new URL(`../src/${dir}/`, import.meta.url), new URL(`../dist/${dir}/`, import.meta.url), { recursive: true });
}

const legacyTelegramLicense = new URL('../src/adapters/telegram/LICENSE', import.meta.url);
if (existsSync(legacyTelegramLicense)) {
  cpSync(legacyTelegramLicense, new URL('../dist/adapters/telegram/LICENSE', import.meta.url));
}

function copyAppStaticAssets(srcDir, distDir) {
  if (!existsSync(srcDir)) return;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const distPath = join(distDir, entry.name);
    if (entry.isDirectory()) {
      copyAppStaticAssets(srcPath, distPath);
    } else if (entry.isFile() && (entry.name.endsWith('.json') || entry.name === 'LICENSE')) {
      mkdirSync(dirname(distPath), { recursive: true });
      cpSync(srcPath, distPath);
    }
  }
}

copyAppStaticAssets(
  fileURLToPath(new URL('../src/apps', import.meta.url)),
  fileURLToPath(new URL('../dist/apps', import.meta.url)),
);
