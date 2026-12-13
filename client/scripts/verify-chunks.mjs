import { readdirSync, readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const clientDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const distDir = join(clientDir, 'dist');
const assetsDir = join(distDir, 'assets');
const indexHtml = readFileSync(join(distDir, 'index.html'), 'utf8');

const ALLOWED_FIRST_SCREEN_CHUNKS = new Set(['index', 'app-core', 'vendor', 'i18n']);
const ALLOWED_NAMED_CHUNKS = new Set([
  'index',
  'vendor',
  'i18n',
  'realtime',
  'app-core',
  'feature-hubs',
  'feature-realtime',
  'feature-stats',
  'mode-classic',
  'mode-turtle-soup',
  'mode-location',
  'mode-card-link',
  'mode-timeline-sort',
  'mode-cs-chain',
  'mode-grid',
  'admin',
  'style-daily',
  'style-entertainment',
]);

function chunkNameOf(fileName) {
  const match = /^(.+?)-[A-Za-z0-9_-]{8}\.js$/.exec(fileName);
  return match ? match[1] : null;
}

const errors = [];

// 1. Verify index.html preloads ONLY allowed first-screen JS chunks
const preloadedJs = [
  ...indexHtml.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="\/assets\/([^"]+\.js)"/g),
].map((m) => m[1]);

const preloadedNames = preloadedJs.map(chunkNameOf);
for (const file of preloadedJs) {
  const name = chunkNameOf(file);
  if (!name || !ALLOWED_FIRST_SCREEN_CHUNKS.has(name)) {
    errors.push(`Forbidden first-screen JS chunk in index.html: ${file} (parsed chunk: ${name})`);
  }
}

// 2. Verify index.html CSS links: light.css and blast-*.css must start with media="not all"
const activeStylesheets = [
  ...indexHtml.matchAll(/<link\s+rel="stylesheet"[^>]*href="\/assets\/([^"]+\.css)"[^>]*>/g),
].filter((m) => !/media="not all"/.test(m[0])).map((m) => m[1]);

if (!indexHtml.includes('data-light-theme') || !indexHtml.includes('data-blast-theme')) {
  errors.push('index.html must contain both data-light-theme and data-blast-theme gated stylesheets');
}
if (indexHtml.includes('rel="preload"') || indexHtml.includes("rel = 'preload'")) {
  errors.push('index.html must not preload unused theme stylesheets');
}

// 3. Scan all emitted JS chunks & verify DAG edges
const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.js') && !f.includes('.worker-'));
const chunkImports = new Map();

for (const file of jsFiles) {
  const name = chunkNameOf(file);
  if (!name || !ALLOWED_NAMED_CHUNKS.has(name)) {
    errors.push(`Unexpected / unassigned JS chunk emitted: ${file}`);
    continue;
  }
  const code = readFileSync(join(assetsDir, file), 'utf8');
  // Static ESM imports only (import ... from "./xxx.js" or import"./xxx.js")
  const staticDeps = new Set();
  for (const match of code.matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)) {
    const depName = chunkNameOf(match[1]);
    if (depName && depName !== name) staticDeps.add(depName);
  }
  chunkImports.set(name, staticDeps);
}

// 4. Enforce strict chunk DAG invariants
const appCoreDeps = chunkImports.get('app-core') ?? new Set();
for (const dep of appCoreDeps) {
  if (!['vendor', 'i18n'].includes(dep)) {
    errors.push(`app-core must ONLY statically import vendor/i18n, found: ${dep}`);
  }
}

const hubsDeps = chunkImports.get('feature-hubs') ?? new Set();
for (const dep of hubsDeps) {
  if (dep === 'realtime' || dep === 'feature-realtime' || dep.startsWith('mode-') || dep === 'admin') {
    errors.push(`feature-hubs must not statically import ${dep}`);
  }
}

const statsDeps = chunkImports.get('feature-stats') ?? new Set();
for (const dep of statsDeps) {
  if (dep === 'realtime' || dep === 'feature-realtime' || dep.startsWith('mode-') || dep === 'admin') {
    errors.push(`feature-stats must not statically import ${dep}`);
  }
}

for (const [name, deps] of chunkImports.entries()) {
  if (!name.startsWith('mode-')) continue;
  for (const dep of deps) {
    if (dep.startsWith('mode-') && dep !== name) {
      errors.push(`Cross-mode static import detected: ${name} -> ${dep}`);
    }
    if (dep === 'admin') {
      errors.push(`Mode chunk must never import admin: ${name} -> admin`);
    }
  }
}

// 5. Check for any cycle across all chunks using DFS
const visiting = new Set();
const visited = new Set();
function checkCycle(node, trail) {
  if (visiting.has(node)) {
    errors.push(`Static chunk cycle detected: ${[...trail, node].join(' -> ')}`);
    return;
  }
  if (visited.has(node)) return;
  visiting.add(node);
  for (const dep of chunkImports.get(node) ?? []) {
    checkCycle(dep, [...trail, node]);
  }
  visiting.delete(node);
  visited.add(node);
}
for (const name of chunkImports.keys()) {
  checkCycle(name, []);
}

// Print report
const fmtKb = (bytes) => `${(bytes / 1024).toFixed(2)} kB`;
const measure = (file) => {
  const buf = readFileSync(join(assetsDir, file));
  return { raw: buf.length, gzip: gzipSync(buf).length };
};

console.log('=== Chunk Policy Report ===');
console.log('First-screen JS preloads:', preloadedNames.join(', '));
let firstScreenJsRaw = 0;
let firstScreenJsGzip = 0;
for (const f of preloadedJs) {
  const { raw, gzip } = measure(f);
  firstScreenJsRaw += raw;
  firstScreenJsGzip += gzip;
  console.log(`  [JS]  ${f.padEnd(36)} raw=${fmtKb(raw).padStart(9)}  gzip=${fmtKb(gzip).padStart(8)}`);
}
console.log(`  TOTAL first-screen JS: raw=${fmtKb(firstScreenJsRaw)}  gzip=${fmtKb(firstScreenJsGzip)}`);

console.log('First-screen active CSS (plus 1 active theme sheet):');
for (const f of activeStylesheets) {
  const { raw, gzip } = measure(f);
  console.log(`  [CSS] ${f.padEnd(36)} raw=${fmtKb(raw).padStart(9)}  gzip=${fmtKb(gzip).padStart(8)}`);
}

console.log('\nStatic chunk import graph:');
for (const [name, deps] of [...chunkImports.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`  ${name.padEnd(20)} -> ${deps.size ? [...deps].sort().join(', ') : '(none)'}`);
}

if (errors.length) {
  console.error('\nChunk policy FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log('\nChunk policy PASSED with 0 violations!');
