'use strict';

// Unit tests for the code sandbox (lib/code-sandbox.js).
// Runaway-process and cgroup-kill behavior is intentionally not tested here
// (it takes 25 s); it was verified manually.

const assert = require('node:assert/strict');
const { runSandboxed, SandboxLimitError } = require('../lib/code-sandbox');

let passed = 0;
async function test(name, fn) {
  process.stdout.write(`- ${name}\n`);
  try {
    await fn();
    passed += 1;
    console.log('  ok');
  } catch (err) {
    console.log('  FAILED: ' + name);
    throw err;
  }
}

(async () => {
  console.log('Code sandbox tests');

  await test('rejects non-string and oversized code', async () => {
    await assert.rejects(() => runSandboxed(42), SandboxLimitError);
    await assert.rejects(() => runSandboxed('x'.repeat(70 * 1024)), SandboxLimitError);
  });

  await test('captures console output (sync, async, and errors)', async () => {
    const r = await runSandboxed('console.log("one"); console.log(2 + 2);');
    assert.equal(r.ok, true);
    assert.match(r.stdout, /one/);
    assert.match(r.stdout, /4/);

    const a = await runSandboxed('Promise.resolve().then(() => console.log("async-ok"));');
    assert.match(a.stdout, /async-ok/);

    const e = await runSandboxed('throw new Error("boom-marker");');
    assert.equal(e.ok, false);
    assert.equal(e.exitCode, 1);
    assert.match(e.stderr, /boom-marker/);
  });

  await test('blocks filesystem reads outside the scratch dir', async () => {
    const r = await runSandboxed('try { require("node:fs").readFileSync("/etc/shadow"); console.log("LEAK"); } catch (e) { console.log("BLOCKED"); }');
    assert.doesNotMatch(r.stdout, /LEAK/);
    assert.match(r.stdout, /BLOCKED/);
  });

  await test('blocks network access', async () => {
    const r = await runSandboxed('try { fetch("http://127.0.0.1:1/"); console.log("NET-OK"); } catch (e) { console.log("NET-BLOCKED"); }');
    assert.doesNotMatch(r.stdout, /NET-OK/);
    assert.match(r.stdout, /NET-BLOCKED/);
  });

  await test('caps runaway output with a truncation marker', async () => {
    const r = await runSandboxed('console.log("x".repeat(200000));');
    assert.ok(r.stdout.length <= 64 * 1024);
    assert.match(r.stdout, /truncated/);
  });

  console.log(`\n${passed} sandbox tests passed.`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
