// Git remote inspection + dual-push engine.
// All git calls go through DSH's subprocess service (no shell, no token handling).
// Credentials stay with the user's own git credential helper / SSH config.

import { resolve, join } from 'node:path';
import { stat } from 'node:fs/promises';

const MAX = 1024 * 1024;

/** Remove any credential-looking material before a string reaches the model. */
export function maskSecrets(text) {
  if (typeof text !== 'string') return text;
  return text
    // scheme://user:pass@host  ->  scheme://***@host
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+):([^@\s]+)@/g, '$1***@')
    // scheme://token@host (no colon) -> scheme://***@host
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1***@')
    // GitHub/Gitee PAT-like tokens anywhere else
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '***');
}

async function runGit(ctx, args, cwd, signal) {
  const subprocess = ctx.subprocess ?? ctx.get?.('subprocess');
  if (!subprocess || typeof subprocess.spawn !== 'function') {
    throw new Error('subprocess 服务不可用，无法执行 git 命令');
  }
  const handle = subprocess.spawn({
    argv: ['git', ...args],
    cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: MAX },
      stderr: { maxBytes: MAX },
    },
    graceMs: 8000,
    signal,
    // Never let git pop an interactive credential prompt (stdin is ignored).
    env: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' },
  });
  const outcome = await handle.done;
  const stdout = handle.collected.stdout?.readFrom(0)?.text ?? '';
  const stderr = handle.collected.stderr?.readFrom(0)?.text ?? '';
  return {
    ok: outcome.exitCode === 0,
    exitCode: outcome.exitCode,
    stdout: maskSecrets(stdout.trim()),
    stderr: maskSecrets(stderr.trim()),
  };
}

// Mirror hosts: when a push to one of these fails (typically unreachable),
// retry directly against the canonical host. Keys are mirror domains, values
// are the direct (canonical) domains. Extend as needed, e.g.
//   MIRROR_HOSTS.set('hub.fastgit', 'github.com')
const MIRROR_HOSTS = new Map([
  ['kkgithub.com', 'github.com'],
]);

/**
 * Given a remote URL, return the direct URL on the canonical host when the
 * host is a known mirror; otherwise null. Handles https:// with optional
 * embedded credentials and git@host:path / ssh://git@host URLs.
 */
export function directUrlFor(remoteUrl) {
  if (typeof remoteUrl !== 'string' || remoteUrl.trim() === '') return null;
  let m = remoteUrl.match(/^https?:\/\/([^/]+)(\/.*)?$/i);
  if (m) {
    const authority = m[1];
    const host = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
    const canonical = MIRROR_HOSTS.get(host.toLowerCase());
    if (!canonical) return null;
    const creds = authority.includes('@') ? authority.slice(0, authority.lastIndexOf('@') + 1) : '';
    return `${remoteUrl.slice(0, remoteUrl.indexOf('://') + 3)}${creds}${canonical}${m[2] ?? ''}`;
  }
  m = remoteUrl.match(/^(?:ssh:\/\/)?git@([^:/]+):(.*)$/i);
  if (m) {
    const canonical = MIRROR_HOSTS.get(m[1].toLowerCase());
    return canonical ? `git@${canonical}:${m[2]}` : null;
  }
  m = remoteUrl.match(/^ssh:\/\/([^/]+)\/(.+)$/i);
  if (m) {
    const authority = m[1];
    const host = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
    const canonical = MIRROR_HOSTS.get(host.toLowerCase());
    if (!canonical) return null;
    const creds = authority.includes('@') ? authority.slice(0, authority.lastIndexOf('@') + 1) : '';
    return `ssh://${creds}${canonical}/${m[2]}`;
  }
  return null;
}

/** Resolve and validate that a path is a git work tree. */
export async function validateRepo(repoPath) {
  if (typeof repoPath !== 'string' || repoPath.trim() === '') {
    throw new Error('请提供本地 git 仓库路径。');
  }
  const abs = resolve(repoPath.trim());
  let st;
  try {
    st = await stat(join(abs, '.git'));
  } catch {
    throw new Error(`不是 git 仓库（缺少 .git）: ${abs}`);
  }
  if (!st.isDirectory() && !st.isFile()) {
    throw new Error(`无效的 .git: ${abs}`);
  }
  return abs;
}

function parseRemotes(text) {
  const map = new Map();
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (!m) continue;
    const [, name, url, type] = m;
    if (!map.has(name)) map.set(name, { name, fetch: null, push: null });
    map.get(name)[type] = maskSecrets(url);
  }
  return [...map.values()];
}

/** Read-only snapshot of a repo's remotes and current state. */
export async function repoStatus(ctx, repoPath, signal) {
  const cwd = await validateRepo(repoPath);
  const [br, remotesRaw, statusRaw, head] = await Promise.all([
    runGit(ctx, ['branch', '--show-current'], cwd, signal),
    runGit(ctx, ['remote', '-v'], cwd, signal),
    runGit(ctx, ['status', '--porcelain'], cwd, signal),
    runGit(ctx, ['rev-parse', '--short', 'HEAD'], cwd, signal),
  ]);
  const remotes = parseRemotes(remotesRaw.stdout);
  const dirty = statusRaw.stdout.split('\n').filter((l) => l.trim() !== '').length;
  const branch = br.stdout || '(detached HEAD)';
  return {
    path: cwd,
    branch,
    head: head.stdout || '',
    dirty,
    remotes,
  };
}

/** Validate a dual-push plan (no network, no mutation). */
export async function buildPlan(ctx, repoPath, remoteNames, signal) {
  const names = Array.isArray(remoteNames) ? remoteNames.filter((n) => typeof n === 'string' && n.trim()) : [];
  if (names.length === 0) throw new Error('请提供要推送的远端名列表（remoteNames）。');
  const unique = [...new Set(names.map((n) => n.trim()))];

  const st = await repoStatus(ctx, repoPath, signal);
  if (st.branch.startsWith('(')) {
    throw new Error('当前处于 detached HEAD，无法确定推送分支。请先 checkout 到一个分支。');
  }
  const known = new Set(st.remotes.map((r) => r.name));
  const unknown = unique.filter((n) => !known.has(n));
  if (unknown.length > 0) {
    throw new Error(
      `未知远端: ${unknown.join(', ')}。可用远端: ${[...known].join(', ') || '(无)'}`
    );
  }
  const noPush = unique.filter((n) => !st.remotes.find((r) => r.name === n)?.push);
  if (noPush.length > 0) {
    throw new Error(`远端缺少 push URL: ${noPush.join(', ')}`);
  }

  return {
    path: st.path,
    branch: st.branch,
    head: st.head,
    dirty: st.dirty,
    remotes: unique,
  };
}

/** Execute pushes to each planned remote, in order. */
export async function pushRemotes(ctx, plan, signal) {
  const results = [];
  for (const name of plan.remotes) {
    if (signal?.aborted) throw new Error('PUSH_ABORTED');
    const refspec = `${plan.branch}:${plan.branch}`;
    const r = await runGit(ctx, ['push', name, refspec], plan.path, signal);
    const entry = {
      remote: name,
      ok: r.ok,
      exitCode: r.exitCode,
      detail: [r.stdout, r.stderr].filter(Boolean).join('\n').trim().slice(0, 2000),
      fallback: null,
    };
    // Mirror unreachable: retry once directly against the canonical host.
    if (!r.ok) {
      const urlRes = await runGit(ctx, ['remote', 'get-url', name], plan.path, signal);
      const direct = directUrlFor(urlRes.stdout);
      if (direct) {
        const f = await runGit(ctx, ['push', direct, refspec], plan.path, signal);
        entry.fallback = {
          attempted: true,
          url: maskSecrets(direct),
          ok: f.ok,
          exitCode: f.exitCode,
          detail: [f.stdout, f.stderr].filter(Boolean).join('\n').trim().slice(0, 2000),
        };
        if (f.ok) entry.ok = true;
      }
    }
    results.push(entry);
  }
  return {
    path: plan.path,
    branch: plan.branch,
    results,
    pushed: results.filter((r) => r.ok).map((r) => r.remote),
    failed: results.filter((r) => !r.ok).map((r) => r.remote),
  };
}
