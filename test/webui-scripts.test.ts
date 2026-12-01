import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const publicDir = fileURLToPath(new URL('../src/webui/public/', import.meta.url));

function scripts(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? scripts(path) : entry.name.endsWith('.js') ? [path] : [];
  });
}

// Most page modules import preact through the browser's import map, so no test imports them;
// one syntax error in any of them leaves the whole management page blank.
test('every browser script of the management page parses', () => {
  const files = scripts(publicDir);
  assert.ok(files.length > 5);
  for (const file of files) {
    try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); }
    catch (error: any) { assert.fail(`${file}\n${error.stderr}`); }
  }
});

test('Apps page replaces legacy plugins.js and removes raw adapters editor from config.js', () => {
  assert.equal(existsSync(join(publicDir, 'pages/plugins.js')), false, 'legacy pages/plugins.js must be removed');
  assert.equal(existsSync(join(publicDir, 'pages/apps.js')), true, 'pages/apps.js must exist');

  const mainSrc = readFileSync(join(publicDir, 'main.js'), 'utf8');
  assert.match(mainSrc, /import\s+\{\s*AppsPage\s*\}\s+from\s+'\.\/pages\/apps\.js'/);
  assert.doesNotMatch(mainSrc, /pages\/plugins\.js/);
  assert.match(mainSrc, /head === 'plugins'/, 'legacy #plugins bookmarks must redirect to #apps');

  const appsSrc = readFileSync(join(publicDir, 'pages/apps.js'), 'utf8');
  assert.doesNotMatch(appsSrc, /driver\s*===\s*['"]snowluma['"]/, 'tool permissions must never hardcode driver === snowluma');
  assert.match(appsSrc, /\/api\/apps\/\$\{encodeURIComponent\(instance\.appId\)\}\/catalog/);
  assert.match(appsSrc, /\/api\/apps\/instances/);
  assert.match(appsSrc, /\/api\/apps\/reload/);

  const configSrc = readFileSync(join(publicDir, 'pages/config.js'), 'utf8');
  assert.doesNotMatch(configSrc, /path:\s*['"]adapters['"]/, 'legacy raw adapters JSON editor must be removed from config.js');
  assert.match(configSrc, /appsDirectory/);
  assert.match(configSrc, /appsDataDirectory/);
  assert.match(configSrc, /appReloadTimeoutMs/);
  assert.match(configSrc, /#\/apps/);
});
