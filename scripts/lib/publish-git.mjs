import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parse } from "yaml"

function runGit(repo, args, { allowFail = false } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    }
  } catch (error) {
    if (allowFail) {
      return {
        ok: false,
        stdout: error.stdout?.toString?.() ?? "",
        stderr: error.stderr?.toString?.() ?? error.message,
      }
    }
    throw error
  }
}

function parseFrontmatter(text) {
  const head = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1]
  if (!head) return {}
  try {
    return parse(head) ?? {}
  } catch {
    return {}
  }
}

function readPageMeta(repo, relPath, action) {
  let text = ""
  if (action === "remove") {
    const old = runGit(repo, ["show", `HEAD:${relPath}`], { allowFail: true })
    if (old.ok) text = old.stdout
  } else {
    const abs = join(repo, relPath)
    if (existsSync(abs)) text = readFileSync(abs, "utf8")
  }
  const fm = parseFrontmatter(text)
  return {
    title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : relPath,
    source: fm.source === "siyuan" ? "siyuan" : "manual",
    siyuanId: typeof fm["siyuan-id"] === "string" ? fm["siyuan-id"] : undefined,
  }
}

function fileHash(repo, relPath) {
  const abs = join(repo, relPath)
  if (!existsSync(abs)) return "deleted"
  return createHash("sha256").update(readFileSync(abs)).digest("hex")
}

function parsePorcelainZ(raw) {
  const tokens = raw.split("\0")
  const entries = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    const xy = token.slice(0, 2)
    const path1 = token.slice(3)
    const x = xy[0], y = xy[1]
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const path2 = tokens[++i]
      // In porcelain -z, path1 is destination, path2 is source.
      if (path2) entries.push({ xy: "D ", path: path2 })
      entries.push({ xy: "A ", path: path1 })
    } else {
      entries.push({ xy, path: path1 })
    }
  }
  return entries
}

function hasGitOperationInProgress(gitDir) {
  return [
    "MERGE_HEAD",
    "REBASE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
  ].some((name) => existsSync(join(gitDir, name)))
}

function inspectAheadCommits(repo, baseRef) {
  // Single git call for all ahead commits: commit header separated by \x1e, fields by \x1f, paths by \0.
  const logRes = runGit(
    repo,
    ["log", "--reverse", "--name-only", "-z", "--format=%x1e%H%x1f%P%x1f%s%x1f", `${baseRef}..HEAD`],
    { allowFail: true },
  )
  if (!logRes.ok) {
    return { safe: false, reason: "ahead-check-failed", message: "无法检查本地待推送提交历史", commits: [] }
  }
  const chunks = logRes.stdout.split("\x1e").filter(Boolean)
  const commits = []
  for (const chunk of chunks) {
    const parts = chunk.split("\x1f")
    if (parts.length < 4) continue
    const [sha, parentsRaw, subject, rest] = parts
    const parents = parentsRaw.trim().split(/\s+/).filter(Boolean)
    if (parents.length > 1) {
      return {
        safe: false,
        reason: "unsafe-ahead-commits",
        message: "本地存在未推送的合并提交，请先在 Git 中手工处理推送",
        commits: [],
      }
    }
    const changed = rest
      .replace(/^\r?\n/, "")
      .split("\0")
      .map((item) => item.replace(/^\r?\n/, ""))
      .filter(Boolean)
    if (!changed.length || changed.some((file) => !file.startsWith("content/"))) {
      return {
        safe: false,
        reason: "unsafe-ahead-commits",
        message: "本地存在包含非 content/ 文件的未推送提交，请先在 Git 中处理推送",
        commits: [],
      }
    }
    commits.push({ sha, shortSha: sha.slice(0, 7), subject })
  }
  return { safe: true, commits }
}

function isConflictCode(xy) {
  return xy.includes("U") || xy === "AA" || xy === "DD"
}

function buildStatusResult(partial) {
  return {
    state: "unavailable",
    canPublish: false,
    reason: undefined,
    message: "",
    fingerprint: "",
    head: "",
    worktree: { pages: [], resourceCount: 0, hash: "", files: [] },
    ahead: { count: 0, commits: [] },
    target: { remote: "origin", branch: "main" },
    ...partial,
  }
}

export function getPublishStatus(repoPath) {
  const repo = resolve(repoPath)
  // Fast path: resolve gitDir, HEAD, and origin/main in one git invocation.
  const refs = runGit(repo, ["rev-parse", "--git-dir", "HEAD", "refs/remotes/origin/main"], { allowFail: true })
  let gitDir, headSha, originMainSha
  if (refs.ok) {
    const lines = refs.stdout.trim().split(/\r?\n/)
    gitDir = resolve(repo, lines[0])
    headSha = lines[1]
    originMainSha = lines[2]
  } else {
    const gitDirRes = runGit(repo, ["rev-parse", "--git-dir"], { allowFail: true })
    if (!gitDirRes.ok) {
      return buildStatusResult({ state: "unavailable", reason: "not-git-repo", message: "当前仓库目录不是有效的 Git 仓库" })
    }
    gitDir = resolve(repo, gitDirRes.stdout.trim())
    if (hasGitOperationInProgress(gitDir)) {
      return buildStatusResult({
        state: "blocked",
        reason: "git-in-progress",
        message: "仓库存在未完成的合并、变基或冲突，请先在 Git 中处理",
      })
    }
    const headRes = runGit(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowFail: true })
    if (!headRes.ok) {
      return buildStatusResult({ state: "blocked", reason: "no-head", message: "仓库尚未有初始提交，无法自动发布" })
    }
    headSha = headRes.stdout.trim()
    const remoteRes = runGit(repo, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], { allowFail: true })
    if (!remoteRes.ok) {
      return buildStatusResult({
        state: "blocked",
        reason: "missing-remote-main",
        message: "缺少 origin/main 引用，请先在 Git 中同步远端",
        head: headSha,
      })
    }
    originMainSha = remoteRes.stdout.trim()
  }

  if (hasGitOperationInProgress(gitDir)) {
    return buildStatusResult({
      state: "blocked",
      reason: "git-in-progress",
      message: "仓库存在未完成的合并、变基或冲突，请先在 Git 中处理",
      head: headSha,
    })
  }

  let aheadCommits = []
  if (headSha !== originMainSha) {
    const countsRes = runGit(repo, ["rev-list", "--left-right", "--count", "refs/remotes/origin/main...HEAD"], {
      allowFail: true,
    })
    if (!countsRes.ok) {
      return buildStatusResult({
        state: "blocked",
        reason: "behind-or-diverged",
        message: "无法比较本地分支与 origin/main，请先在 Git 中同步",
        head: headSha,
      })
    }
    const [behindCount, aheadCount] = countsRes.stdout.trim().split(/\s+/).map(Number)
    if (behindCount > 0) {
      return buildStatusResult({
        state: "blocked",
        reason: "behind-or-diverged",
        message: "本地分支不包含 origin/main 的最新提交，请先同步后再发布",
        head: headSha,
      })
    }
    if (aheadCount > 0) {
      const aheadInfo = inspectAheadCommits(repo, "refs/remotes/origin/main")
      if (!aheadInfo.safe) {
        return buildStatusResult({
          state: "blocked",
          reason: aheadInfo.reason,
          message: aheadInfo.message,
          head: headSha,
        })
      }
      aheadCommits = aheadInfo.commits
    }
  }

  // Single git status checks repo-wide conflicts and expands untracked files under content/.
  const statusRes = runGit(repo, ["status", "--porcelain=v1", "-uall", "-z"], { allowFail: true })
  if (!statusRes.ok) {
    return buildStatusResult({ state: "unavailable", reason: "status-failed", message: "读取 Git 状态失败", head: headSha })
  }
  const allEntries = parsePorcelainZ(statusRes.stdout)
  if (allEntries.some((entry) => isConflictCode(entry.xy))) {
    return buildStatusResult({
      state: "blocked",
      reason: "git-conflict",
      message: "仓库存在未解决的 Git 冲突，请先处理后再发布",
      head: headSha,
    })
  }

  const contentEntries = allEntries.filter((entry) => entry.path.replace(/\\/g, "/").startsWith("content/"))
  const stagedAdds = contentEntries
    .filter((entry) => entry.xy !== "??" && entry.xy.includes("A"))
    .map((entry) => entry.path.replace(/\\/g, "/"))
  const existingInHead = new Set()
  if (stagedAdds.length) {
    const treeRes = runGit(repo, ["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ...stagedAdds], { allowFail: true })
    if (treeRes.ok) {
      for (const file of treeRes.stdout.split("\0").filter(Boolean)) existingInHead.add(file)
    }
  }

  const fileMap = new Map()
  for (const entry of contentEntries) {
    const relPath = entry.path.replace(/\\/g, "/")
    const existsOnDisk = existsSync(join(repo, relPath))
    let action
    if (!existsOnDisk) {
      action = "remove"
    } else if (entry.xy === "??") {
      action = "add"
    } else if (entry.xy.includes("A")) {
      action = existingInHead.has(relPath) ? "update" : "add"
    } else {
      action = "update"
    }
    fileMap.set(relPath, { file: relPath, action, hash: fileHash(repo, relPath) })
  }

  const files = [...fileMap.values()].sort((a, b) => a.file.localeCompare(b.file))
  const pages = []
  let resourceCount = 0
  for (const item of files) {
    const inner = item.file.slice("content/".length)
    if (inner.endsWith(".md") && !inner.startsWith("assets/")) {
      const meta = readPageMeta(repo, item.file, item.action)
      pages.push({
        file: inner,
        action: item.action,
        title: meta.title,
        source: meta.source,
        siyuanId: meta.siyuanId,
      })
    } else {
      resourceCount++
    }
  }

  const worktreeHash = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16)
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        headSha,
        originMainSha,
        ahead: aheadCommits.map((c) => c.sha),
        worktreeHash,
      }),
    )
    .digest("hex")
    .slice(0, 16)

  const worktree = { pages, resourceCount, hash: worktreeHash, files: files.map(({ file, action }) => ({ file, action })) }
  const ahead = { count: aheadCommits.length, commits: aheadCommits }

  if (files.length > 0) {
    return buildStatusResult({
      state: "ready",
      canPublish: true,
      message: "本地有待发布到云端的内容变更",
      fingerprint,
      head: headSha,
      worktree,
      ahead,
    })
  }
  if (ahead.count > 0) {
    return buildStatusResult({
      state: "push-pending",
      canPublish: true,
      message: `本地有 ${ahead.count} 个内容提交待推送到云端`,
      fingerprint,
      head: headSha,
      worktree,
      ahead,
    })
  }
  return buildStatusResult({
    state: "clean",
    canPublish: false,
    message: "本地内容与云端已同步",
    fingerprint,
    head: headSha,
    worktree,
    ahead,
  })
}

export function executePublish(repoPath, { expectedFingerprint, allowedSiyuanIds } = {}) {
  const repo = resolve(repoPath)
  const initial = getPublishStatus(repo)
  if (!initial.canPublish) {
    throw new Error(initial.message || "content/ 没有需要发布的变更")
  }
  if (expectedFingerprint && initial.fingerprint !== expectedFingerprint) {
    throw new Error("待发布内容在确认后已发生变化，请刷新状态后重新确认")
  }

  if (Array.isArray(allowedSiyuanIds)) {
    const allowed = new Set(allowedSiyuanIds)
    for (const page of initial.worktree.pages) {
      if (page.action !== "remove" && page.source === "siyuan" && page.siyuanId && !allowed.has(page.siyuanId)) {
        throw new Error(`待发布页面「${page.title}」已取消公开许可，请先重新检查并导出到本地`)
      }
    }
  }

  runGit(repo, ["fetch", "origin", "main"])
  const afterFetch = getPublishStatus(repo)
  if (!afterFetch.canPublish) {
    throw new Error(afterFetch.message || "远端状态已变化，无法自动发布")
  }
  if (afterFetch.head !== initial.head || afterFetch.worktree.hash !== initial.worktree.hash) {
    throw new Error("待发布内容在同步远端期间发生变化，请重新确认后再发布")
  }

  let committed = false
  if (afterFetch.worktree.files.length > 0) {
    // 只提交 content/，仓库里其他未提交的修改保持原样。
    runGit(repo, ["add", "-A", "--", "content"])
    runGit(repo, ["commit", "-m", "content: publish from siyuan", "--", "content"])
    committed = true
    const postCommit = inspectAheadCommits(repo, "refs/remotes/origin/main")
    if (!postCommit.safe) {
      throw new Error("刚创建的提交包含意外变更，已停止推送；请在 Git 中检查")
    }
  }

  runGit(repo, ["push", "origin", "HEAD:main"])
  const commit = runGit(repo, ["rev-parse", "--short", "HEAD"]).stdout.trim()
  return {
    published: true,
    commit,
    committed,
    pushed: true,
    status: getPublishStatus(repo),
  }
}
