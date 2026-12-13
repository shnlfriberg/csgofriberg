const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname, join, relative } = require('node:path');

const entries = {
  'index.js': 'server/src/index.js',
  'maintenance.js': 'server/src/maintenance.js',
  'db/createAdmin.js': 'server/src/db/createAdmin.js',
  'db/migrate.js': 'server/src/db/migrate.js',
  'db/runSeed.js': 'server/src/db/runSeed.js',
  'location/importBank.js': 'games/location/server/importBank.js',
};

for (const [entry, target] of Object.entries(entries)) {
  const output = join('dist', entry);
  const request = relative(dirname(output), join('dist', target)).replaceAll('\\', '/');
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `require('./${request}');\n`);
}
