const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const simulate = `
docker() {
  if [[ "$1 $2" == 'compose version' ]]; then return 0; fi
  if [[ "$1" == inspect ]]; then
    if [[ "$4" == postgres && -n "$FAIL_POSTGRES" ]]; then echo exited; else echo healthy; fi
    return 0
  fi
  [[ "$1 $2" == 'compose --project-directory' && "$3" == "$PWD" ]] || return 1
  [[ "$4" == -f && "$5" == "$PWD/compose.yaml" ]] || return 1
  shift 5
  if [[ -n "$USE_OVERRIDE" ]]; then
    [[ "$1" == -f && "$2" == "$PWD/compose.override.yaml" ]] || return 1
    shift 2
  fi
  printf '%s\\n' "$*" >> calls
  case "$1" in
    config) [[ -z "$FAIL_CONFIG" ]] ;;
    ps) if [[ "$2" == --all ]]; then echo "$4"; fi ;;
    pull|run|up|logs) return 0 ;;
    *) return 1 ;;
  esac
}
source "$1"
`;

function rollout(context, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friberg-update-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'deployment directory');
  const script = options.installed ? 'update.sh' : 'deploy/update.sh';
  fs.mkdirSync(path.join(dir, 'deploy'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '../deploy/update.sh'), path.join(dir, script));
  fs.writeFileSync(path.join(dir, 'compose.yaml'), '');
  if (options.override) fs.writeFileSync(path.join(dir, 'compose.override.yaml'), '');
  const result = spawnSync(process.platform === 'win32' ? 'sh' : 'bash', ['-c', simulate, 'test', `deployment directory/${script}`], {
    cwd: root, encoding: 'utf8', env: {
      ...process.env, USE_OVERRIDE: options.override ? '1' : '', FAIL_CONFIG: options.invalid ? '1' : '',
      FAIL_POSTGRES: options.unhealthy ? '1' : '', PRUNE_OLD_IMAGES: '0', UPDATE_HEALTH_TIMEOUT_SECONDS: '5',
    },
  });
  assert.ifError(result.error);
  assert.equal(fs.existsSync(path.join(dir, '.update.lock')), false);
  assert.equal(result.status, options.invalid || options.unhealthy ? 1 : 0, result.stdout + result.stderr);
  return fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split(/\r?\n/);
}

for (const override of [false, true]) {
  test(`rolling update uses the same Compose files throughout (override=${override})`, context => {
    const calls = rollout(context, { override, installed: !override });
    assert.deepEqual(calls, [
      'config --quiet', 'ps --all -q app-1', 'ps --all -q app-2', 'pull migrate app-1 app-2',
      'ps --all -q postgres', 'run --rm --no-deps migrate',
      'up -d --no-deps --force-recreate app-1', 'ps --all -q app-1',
      'up -d --no-deps --force-recreate app-2', 'ps --all -q app-2', 'ps app-1 app-2',
    ]);
  });
}

test('invalid overrides stop before pulling or replacing containers', context => {
  assert.deepEqual(rollout(context, { override: true, invalid: true }), ['config --quiet']);
});

test('unhealthy PostgreSQL stops the update before migration', context => {
  const calls = rollout(context, { override: true, unhealthy: true });
  assert.equal(calls.at(-1), 'logs --no-color --tail 100 postgres');
  assert.ok(!calls.some(call => /^(run|up) /.test(call)));
});
