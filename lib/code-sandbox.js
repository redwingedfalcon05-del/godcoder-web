'use strict';

// Server-side code sandbox for testing model-generated snippets.
//
// Resource caps (cgroup v2 via a systemd user scope):
//   - 2 GB memory max (MemoryMax)
//   - 0.5 CPU (CPUQuota=50%)
//   - 25 s hard wall (RuntimeMaxSec) + our own 30 s kill switch
//
// Defense layers (deterrence, not a hostile-code boundary — true isolation
// would need a VM/gVisor):
//   - Node permission model: filesystem limited to the scratch dir;
//     child_process / workers / WASI denied
//   - network surfaces (fetch/WebSocket/EventSource) replaced by throwers
//     via an --import shim loaded before the user code
//   - environment scrubbed (no app secrets, no API keys reach the child)
//   - stdout/stderr capped; scratch dir removed after every run

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const LIMITS = Object.freeze({
  memoryMax: '2G',
  cpuQuota: '50%',
  runtimeMaxSec: 25,
  wallTimeoutMs: 30_000,
  maxCodeBytes: 64 * 1024,
  maxOutputBytes: 64 * 1024,
});

class SandboxLimitError extends Error {
  constructor(message) { super(message); this.name = 'SandboxLimitError'; }
}

const SHIM = `
'use strict';
// Loaded via --import before user code: disable network surfaces (best effort).
for (const name of ['fetch', 'WebSocket', 'EventSource']) {
  try { delete globalThis[name]; } catch (_) {}
  globalThis[name] = function blocked() {
    throw new Error('Network access is disabled in the sandbox.');
  };
}
`;

const RUNNER = `
'use strict';
// Executes the user snippet with a console shim and output cap.
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const codePath = process.argv[2];
const code = fs.readFileSync(codePath, 'utf8');

let out = '';
const CAP = ${LIMITS.maxOutputBytes - 64};
function emit(chunk) {
  out += chunk;
  if (out.length > CAP) {
    process.stdout.write(out.slice(0, CAP) + '\\n[output truncated]\\n');
    process.exit(0);
  }
}
const fmt = (a) => {
  try { return typeof a === 'string' ? a : util.inspect(a, { depth: 4, colors: false }); }
  catch (_) { return String(a); }
};
const log = (...args) => emit(args.map(fmt).join(' ') + '\\n');
const shim = { log, info: log, warn: log, error: log, debug: log, table: log, trace: log, assert: log };

let flushed = false;
function flush() {
  if (!flushed && out.length > 0) { flushed = true; process.stdout.write(out); }
}
try {
  const fn = new Function('console', '"use strict";\\n' + code);
  fn(shim);
} catch (err) {
  process.stderr.write((err && err.stack) ? err.stack + '\\n' : String(err) + '\\n');
  process.exitCode = 1;
}
// Flush after all sync work, microtasks, and pending timers have run.
process.on('beforeExit', flush);
process.on('SIGTERM', () => { flush(); process.exit(0); });
`;

function systemdRunAvailable() {
  // Cheap, synchronous probe result is cached by the caller; here we just
  // check the binary exists.
  try {
    fs.accessSync('/usr/bin/systemd-run', fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

async function runSandboxed(code) {
  if (typeof code !== 'string') throw new SandboxLimitError('Code must be a string.');
  if (Buffer.byteLength(code, 'utf8') > LIMITS.maxCodeBytes) {
    throw new SandboxLimitError(`Code too large (max ${Math.floor(LIMITS.maxCodeBytes / 1024)} KB).`);
  }

  const scratch = path.join(os.tmpdir(), 'godcoder-sandbox', crypto.randomBytes(8).toString('hex'));
  await fsp.mkdir(scratch, { recursive: true, mode: 0o700 });
  const started = Date.now();

  const args = [
    '--user', '--scope', '-q',
    '-p', `MemoryMax=${LIMITS.memoryMax}`,
    '-p', `CPUQuota=${LIMITS.cpuQuota}`,
    '-p', `RuntimeMaxSec=${LIMITS.runtimeMaxSec}`,
  ];
  const useCgroup = systemdRunAvailable();
  const nodeArgs = [
    '--permission',
    `--allow-fs-read=${scratch}`,
    '--import', path.join(scratch, 'shim.mjs'),
    path.join(scratch, 'runner.js'),
    path.join(scratch, 'code.js'),
  ];
  const command = useCgroup ? 'systemd-run' : 'node';
  const fullArgs = useCgroup ? [...args, 'node', ...nodeArgs] : nodeArgs;

  try {
    await fsp.writeFile(path.join(scratch, 'shim.mjs'), SHIM, { mode: 0o600 });
    await fsp.writeFile(path.join(scratch, 'runner.js'), RUNNER, { mode: 0o600 });
    await fsp.writeFile(path.join(scratch, 'code.js'), code, { mode: 0o600 });

    // systemd-run --user needs the user bus; everything else stays scrubbed
    // so no app secrets (SESSION_SECRET, TAVILY_API_KEY, ...) reach the sandbox.
    const uid = typeof os.userInfo === 'function' ? os.userInfo().uid : process.getuid();
    const sandboxEnv = { PATH: '/usr/bin:/bin', HOME: scratch, TMPDIR: scratch, LANG: 'C.UTF-8' };
    if (useCgroup) {
      sandboxEnv.XDG_RUNTIME_DIR = `/run/user/${uid}`;
      sandboxEnv.DBUS_SESSION_BUS_ADDRESS = `unix:path=/run/user/${uid}/bus`;
    }
    const child = spawn(command, fullArgs, {
      cwd: scratch,
      env: sandboxEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) {}
    }, LIMITS.wallTimeoutMs);

    const result = await new Promise((resolve) => {
      child.stdout.on('data', (d) => { stdout = (stdout + d).slice(0, LIMITS.maxOutputBytes * 2); });
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(0, LIMITS.maxOutputBytes * 2); });
      child.on('error', (err) => resolve({ exitCode: -1, error: err.message }));
      child.on('close', (codeExit, signal) => resolve({ exitCode: codeExit, signal }));
    });
    clearTimeout(timer);

    return {
      ok: result.exitCode === 0 && !timedOut,
      stdout: stdout.slice(0, LIMITS.maxOutputBytes),
      stderr: result.error ? `Sandbox error: ${result.error}` : stderr.slice(0, LIMITS.maxOutputBytes),
      exitCode: result.exitCode,
      timedOut,
      durationMs: Date.now() - started,
      cgroup: useCgroup,
      limits: { memoryMax: LIMITS.memoryMax, cpuQuota: LIMITS.cpuQuota, wallTimeoutMs: LIMITS.wallTimeoutMs },
    };
  } finally {
    fsp.rm(scratch, { recursive: true, force: () => {} }).catch(() => {});
  }
}

module.exports = { runSandboxed, SandboxLimitError, LIMITS };
