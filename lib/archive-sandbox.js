'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const LIMITS = Object.freeze({
  maxCompressedBytes: 1024 * 1024 * 1024,
  maxExtractedBytes: 5 * 1024 * 1024 * 1024,
  maxFiles: 100000,
  maxPerFileBytes: 1024 * 1024 * 1024,
  maxDepth: 32,
  timeoutMs: 10 * 60 * 1000,
});

const SUPPORTED = new Set(['.zip', '.7z', '.tar', '.tgz', '.tar.gz', '.tbz', '.tbz2', '.tar.bz2', '.txz', '.tar.xz', '.gz']);

class ArchiveLimitError extends Error {
  constructor(message) { super(message); this.name = 'ArchiveLimitError'; }
}

function formatName(name) {
  const lower = String(name || '').toLowerCase();
  if (/\.tar\.gz$/.test(lower) || lower.endsWith('.tgz')) return 'tar.gz';
  if (/\.tar\.bz2$/.test(lower) || lower.endsWith('.tbz') || lower.endsWith('.tbz2')) return 'tar.bz2';
  if (/\.tar\.xz$/.test(lower) || lower.endsWith('.txz')) return 'tar.xz';
  if (lower.endsWith('.tar')) return 'tar';
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.7z')) return '7z';
  if (lower.endsWith('.gz')) return 'gzip';
  return '';
}

function safeArchiveName(name) {
  const base = path.basename(String(name || '').replace(/[\\]/g, '/')).slice(0, 255);
  if (!base || base === '.' || base === '..') throw new ArchiveLimitError('Archive name is invalid.');
  const type = formatName(base);
  if (!type) throw new ArchiveLimitError('Archive format is not supported.');
  return { base, type };
}

function run(command, args, { timeoutMs, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new ArchiveLimitError('Archive extraction timed out and was stopped.'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (stdout.length < maxBuffer) stdout += chunk.toString('utf8', 0, maxBuffer - stdout.length); });
    child.stderr.on('data', (chunk) => { if (stderr.length < maxBuffer) stderr += chunk.toString('utf8', 0, maxBuffer - stderr.length); });
    child.on('error', (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); });
    child.on('close', (code) => { if (settled) return; settled = true; clearTimeout(timer); if (code === 0) resolve({ stdout, stderr }); else reject(new Error((stderr || stdout).slice(0, 500) || `Extractor exited with code ${code}.`)); });
  });
}

async function scanArchiveMembers(archivePath) {
  const { stdout } = await run('/usr/lib/7zip/7z', ['l', '-slt', '-ba', archivePath], { timeoutMs: 60 * 1000 });
  for (const line of String(stdout).split(/\r?\n/)) {
    const match = /^Path\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const member = match[1].replace(/\\/g, '/');
    if (member.includes('\0') || member.startsWith('/') || member.startsWith('\\') || member.split('/').includes('..')) {
      throw new ArchiveLimitError('Archive contains a traversal path and extraction was stopped.');
    }
  }
}

async function verifyExtractedTree(root) {
  const realRoot = await fsp.realpath(root);
  const walk = async (dir, depth) => {
    if (depth > LIMITS.maxDepth) throw new ArchiveLimitError('Archive nesting depth exceeds the limit and extraction was stopped.');
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new ArchiveLimitError('Symbolic links are not allowed in extracted archives.');
      if (entry.isDirectory()) {
        const realFull = await fsp.realpath(full);
        if (realFull !== realRoot && !realFull.startsWith(realRoot + path.sep)) {
          throw new ArchiveLimitError('Archive path escaped the sandbox and extraction was stopped.');
        }
        await walk(full, depth + 1);
      }
    }
  };
  await walk(root, 0);
}

async function dirSizeAndCount(root) {
  let total = 0;
  let files = 0;
  const walk = async (dir, depth) => {
    if (depth > LIMITS.maxDepth) throw new ArchiveLimitError('Archive nesting depth exceeds the limit and extraction was stopped.');
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new ArchiveLimitError('Symbolic links are not allowed in extracted archives.');
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) {
        files += 1;
        if (files > LIMITS.maxFiles) throw new ArchiveLimitError(`File count exceeds ${LIMITS.maxFiles} and extraction was stopped.`);
        const st = await fsp.stat(full);
        if (st.size > LIMITS.maxPerFileBytes) throw new ArchiveLimitError(`A file exceeds ${LIMITS.maxPerFileBytes} bytes and extraction was stopped.`);
        total += st.size;
        if (total > LIMITS.maxExtractedBytes) throw new ArchiveLimitError('The 5 GB extracted-size limit was reached and extraction was stopped.');
      } else {
        throw new ArchiveLimitError('Special files are not allowed in extracted archives.');
      }
    }
  };
  await walk(root, 0);
  return { total, files };
}

async function extractArchive(buffer, uploadName) {
  const { base, type } = safeArchiveName(uploadName);
  if (!Buffer.isBuffer(buffer) || buffer.length > LIMITS.maxCompressedBytes) {
    throw new ArchiveLimitError('Compressed archive exceeds the 1 GB upload limit.');
  }
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'gcw-archive-'));
  await fsp.chmod(tempRoot, 0o700);
  const archivePath = path.join(tempRoot, base);
  const outputDir = path.join(tempRoot, 'out');
  await fsp.mkdir(outputDir, { mode: 0o700 });
  await fsp.writeFile(archivePath, buffer, { mode: 0o600 });
  try {
    await scanArchiveMembers(archivePath);
    const args = type === 'zip'
      ? ['x', '-y', '-bd', `-o${outputDir}`, archivePath]
      : ['x', '-y', '-bd', `-o${outputDir}`, archivePath];
    await run('bwrap', [
      '--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--bind', tempRoot, tempRoot, '--chdir', tempRoot,
      '/usr/lib/7zip/7z', ...args,
    ], { timeoutMs: LIMITS.timeoutMs });

    await verifyExtractedTree(outputDir);
    const stats = await dirSizeAndCount(outputDir);
    return {
      tempRoot,
      outputDir,
      archivePath,
      type,
      bytesExtracted: stats.total,
      fileCount: stats.files,
      cleanup: async () => { await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); },
    };
  } catch (err) {
    await fsp.rm(tempRoot, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    throw err;
  }
}

module.exports = { LIMITS, SUPPORTED, formatName, safeArchiveName, extractArchive, ArchiveLimitError };