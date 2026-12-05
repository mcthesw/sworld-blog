import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { executePublish, getPublishStatus } from "./lib/publish-git.mjs"

const { values } = parseArgs({
  options: {
    mode: { type: "string" },
    workspace: { type: "string" },
    root: { type: "string" },
    stage: { type: "string" },
    id: { type: "string", multiple: true },
    stdin: { type: "boolean", default: false },
    fingerprint: { type: "string" },
    "manifest-hash": { type: "string" },
  },
})

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const result = (data) => console.log("SWORLD_RESULT " + JSON.stringify(data))

function readStdinJson() {
  if (!values.stdin) return null
  const raw = readFileSync(0, "utf8").trim()
  if (!raw) return null
  return JSON.parse(raw)
}

function inside(parent, child) {
  const r = relative(parent, child)
  return !r || (!r.startsWith(".." + sep) && r !== ".." && !isAbsolute(r))
}

function requireWorkspaceAndRoot() {
  const root = resolve(values.root || "D:/Coding/temp/sworld-publisher")
  const workspace = values.workspace && resolve(values.workspace)
  if (!workspace || !existsSync(join(workspace, "data"))) throw new Error("需要有效的思源工作区")
  if (inside(repo, root) || inside(workspace, root) || inside(root, repo) || inside(root, workspace)) {
    throw new Error("预览目录必须与仓库、思源工作区相互独立")
  }
  return { root, workspace }
}

function cli(workspace, ...args) {
  return execFileSync("siyuan", [...args, "--workspace", workspace, "-f", "json", "-v", "off"], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
}

function readPublishedIdsViaCli(workspace) {
  const ids = JSON.parse(
    cli(
      workspace,
      "sql",
      "select b.id from blocks b where b.type = 'd' and b.id in (select block_id from attributes where name = 'custom-publish' and value = 'true')",
      "--limit",
      "10000",
    ),
  ).map((doc) => doc.id)
  if (!ids.length) return []
  const nativeAttrs = {}
  for (let i = 0; i < ids.length; i += 200) {
    Object.assign(nativeAttrs, JSON.parse(cli(workspace, "attr", "batch-get", "--ids", ids.slice(i, i + 200).join(","))))
  }
  return ids.filter((id) => nativeAttrs[id]?.["custom-publish"] === "true")
}

function readPublishedIdsFromSnapshot(snapshot, expectedWorkspace) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("缺少思源快照数据")
  if (resolve(snapshot.workspace).toLowerCase() !== resolve(expectedWorkspace).toLowerCase()) {
    throw new Error("快照工作区与当前思源窗口不一致")
  }
  const attrs = snapshot.attrs ?? {}
  return (snapshot.docs ?? [])
    .map((doc) => doc.id)
    .filter((id) => attrs[id]?.["custom-publish"] === "true")
}

function runQuartzBuild(contentDir, outputDir) {
  const child = spawnSync(
    process.execPath,
    [join(repo, "quartz/bootstrap-cli.mjs"), "build", "-d", contentDir, "-o", outputDir, "--concurrency", "1"],
    { cwd: repo, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  )
  if (child.stdout) process.stdout.write(child.stdout)
  if (child.stderr) process.stderr.write(child.stderr)
  if (child.error || child.status !== 0) throw child.error ?? new Error(`quartz build 失败（${child.status}）`)
}

function digestBuffer(buf) {
  return createHash("sha256").update(buf).digest("hex")
}

function inventory(dir) {
  const entries = {}
  function walk(folder) {
    if (!existsSync(folder)) return
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`不支持符号链接：${file}`)
      if (entry.isDirectory()) walk(file)
      else entries[relative(dir, file).split(sep).join("/")] = digestBuffer(readFileSync(file))
    }
  }
  walk(dir)
  return entries
}

function same(a, b) {
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v)
}

function computeManifestHash(data) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        repo: data.repo,
        workspace: data.workspace,
        mode: data.mode,
        published: data.published,
        before: data.before,
        writes: data.writes,
        removes: data.removes,
      }),
    )
    .digest("hex")
    .slice(0, 16)
}

async function legacyChanges(before, after, stage) {
  const { parse } = await import("yaml")
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .filter((file) => before[file] !== after[file])
    .map((file) => {
      let title
      if (file.endsWith(".md")) {
        const source = join(after[file] ? stage : repo, "content", file)
        const head = readFileSync(source, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
        title = head && parse(head)?.title
      }
      return { file, title, action: !after[file] ? "remove" : !before[file] ? "add" : "update" }
    })
}

function stageData(root, workspace) {
  if (!values.stage) throw new Error("缺少预览批次")
  const stage = resolve(values.stage)
  if (dirname(stage) !== root || !/^batch-/.test(relative(root, stage))) throw new Error("无效的预览批次路径")
  const data = JSON.parse(readFileSync(join(stage, "batch.json"), "utf8"))
  if (data.repo !== repo || data.workspace !== workspace) throw new Error("预览批次与当前仓库或工作区不一致")
  return { stage, data }
}

if (values.mode === "status") {
  result(getPublishStatus(repo))
} else if (values.mode === "publish") {
  const payload = readStdinJson()
  result(
    executePublish(repo, {
      expectedFingerprint: values.fingerprint || payload?.expectedFingerprint,
      allowedSiyuanIds: payload?.allowedSiyuanIds,
    }),
  )
} else if (values.mode === "prepare") {
  const { root, workspace } = requireWorkspaceAndRoot()
  const [{ planPublishOutput, safeRelativePath }, { createCliSource, createSnapshotSource, syncDocuments }] =
    await Promise.all([import("./lib/publish-output.mjs"), import("./lib/sync-core.mjs")])
  const snapshot = readStdinJson()
  let published, source
  if (snapshot) {
    published = readPublishedIdsFromSnapshot(snapshot, workspace)
    source = createSnapshotSource(snapshot)
  } else {
    const actualWorkspace = resolve(JSON.parse(cli(workspace, "workspace", "info")).path)
    if (actualWorkspace.toLowerCase() !== workspace.toLowerCase()) throw new Error("CLI 与思源窗口的工作区不一致")
    published = readPublishedIdsViaCli(workspace)
    source = createCliSource({ workspace })
  }
  if (!published.length) throw new Error("尚未设置允许公开的文章，请先保存公开设置；未公开文章可单独预览")

  const contentDir = join(repo, "content")
  const before = inventory(contentDir)
  const { documents } = await syncDocuments({ source, content: contentDir, selectedIds: published })
  const plan = planPublishOutput({ content: contentDir, documents, selected: false, retireLegacy: true })

  const desired = new Map()
  const titles = new Map()
  for (const page of plan.planned) {
    const rel = safeRelativePath(relative(contentDir, page.file).split(sep).join("/"))
    desired.set(rel, Buffer.from(page.text, "utf8"))
    titles.set(rel, page.frontmatter.title)
  }
  for (const [file, buf] of plan.assets) {
    const rel = safeRelativePath(relative(contentDir, file).split(sep).join("/"))
    desired.set(rel, buf)
  }

  const removeSet = new Set()
  for (const page of plan.removed) {
    const rel = safeRelativePath(relative(contentDir, page.file).split(sep).join("/"))
    if (!desired.has(rel) && before[rel]) {
      removeSet.add(rel)
      titles.set(rel, page.frontmatter.title)
    }
  }
  for (const file of plan.staleAssets) {
    const rel = safeRelativePath(relative(contentDir, file).split(sep).join("/"))
    if (!desired.has(rel) && before[rel]) removeSet.add(rel)
  }

  mkdirSync(root, { recursive: true })
  const stage = mkdtempSync(join(root, "batch-"))
  try {
    const filesDir = join(stage, "files")
    mkdirSync(filesDir, { recursive: true })
    const writes = {}
    const diff = []
    for (const [rel, buf] of [...desired.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const hash = digestBuffer(buf)
      if (before[rel] === hash) continue
      writes[rel] = hash
      const target = join(filesDir, rel)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, buf)
      diff.push({ file: rel, title: titles.get(rel), action: before[rel] ? "update" : "add" })
    }
    const removes = [...removeSet].sort()
    for (const rel of removes) {
      diff.push({ file: rel, title: titles.get(rel), action: "remove" })
    }
    diff.sort((a, b) => a.file.localeCompare(b.file))

    const pages = plan.finalPages
      .filter((page) => page.frontmatter?.source === "siyuan")
      .map((page) => ({
        id: page.frontmatter["siyuan-id"],
        title: page.frontmatter.title,
        path: relative(contentDir, page.file).split(sep).join("/").slice(0, -3),
      }))
    const data = {
      format: "diff",
      repo,
      workspace,
      mode: "prepare",
      published,
      before,
      writes,
      removes,
      changes: diff,
      pages,
    }
    data.manifestHash = computeManifestHash(data)
    writeFileSync(join(stage, "batch.json"), JSON.stringify(data, null, 2))
    result({
      stage,
      mode: "prepare",
      manifestHash: data.manifestHash,
      published,
      changes: diff,
      pages,
    })
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
} else if (values.mode === "preview") {
  const { root, workspace } = requireWorkspaceAndRoot()
  const ids = values.id ?? []
  if (ids.some((id) => !/^\d{14}-[a-z0-9]{7}$/.test(id))) throw new Error("无效的思源文档 ID")
  if (!ids.length) throw new Error("请先选择要预览的文档")
  const [{ publishOutput }, { createCliSource, createSnapshotSource, syncDocuments }, { parse }] =
    await Promise.all([import("./lib/publish-output.mjs"), import("./lib/sync-core.mjs"), import("yaml")])
  const snapshot = readStdinJson()
  let published, source
  if (snapshot) {
    published = readPublishedIdsFromSnapshot(snapshot, workspace)
    source = createSnapshotSource(snapshot)
  } else {
    const actualWorkspace = resolve(JSON.parse(cli(workspace, "workspace", "info")).path)
    if (actualWorkspace.toLowerCase() !== workspace.toLowerCase()) throw new Error("CLI 与思源窗口的工作区不一致")
    published = readPublishedIdsViaCli(workspace)
    source = createCliSource({ workspace })
  }
  const selected = [...new Set([...published, ...ids])]
  const before = inventory(join(repo, "content"))
  mkdirSync(root, { recursive: true })
  const stage = mkdtempSync(join(root, "batch-"))
  try {
    const stageContent = join(stage, "content")
    cpSync(join(repo, "content"), stageContent, { recursive: true })
    const { documents } = await syncDocuments({ source, content: stageContent, selectedIds: selected })
    publishOutput({ content: stageContent, documents, selected: false, retireLegacy: true, dryRun: false })
    runQuartzBuild(stageContent, join(stage, "public"))
    const after = inventory(stageContent)
    const diff = await legacyChanges(before, after, stage)
    const pages = Object.keys(after)
      .filter((file) => file.endsWith(".md"))
      .flatMap((file) => {
        const text = readFileSync(join(stageContent, file), "utf8")
        const head = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
        const fm = head && parse(head)
        return fm?.source === "siyuan" ? [{ id: fm["siyuan-id"], title: fm.title, path: file.slice(0, -3) }] : []
      })
    const data = { repo, workspace, mode: "preview", published, before, after, changes: diff, pages }
    writeFileSync(join(stage, "batch.json"), JSON.stringify(data, null, 2))
    result({ stage, mode: "preview", published, changes: diff, pages })
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
} else if (values.mode === "apply") {
  const { root, workspace } = requireWorkspaceAndRoot()
  const { stage, data } = stageData(root, workspace)
  if (data.mode !== "prepare") throw new Error("未公开文章的预览不能写入网站目录；请先检查公开列表")
  const payload = readStdinJson()
  const published = Array.isArray(payload?.published) ? payload.published : readPublishedIdsViaCli(workspace)
  if (!published.length || !data.pages?.length) {
    throw new Error("公开列表或快照为空，不能导出空站点；请设置公开文章后重新检查")
  }
  if (JSON.stringify([...published].sort()) !== JSON.stringify([...data.published].sort())) {
    throw new Error("公开列表已变化，请重新检查")
  }
  if (!same(data.before, inventory(join(repo, "content")))) {
    throw new Error("网站内容已变化，请重新检查后再导出")
  }

  const { safeRelativePath } = await import("./lib/publish-output.mjs")
  let appliedCount = 0
  if (data.format === "diff") {
    const expectedManifest = computeManifestHash(data)
    if (data.manifestHash !== expectedManifest || (values["manifest-hash"] && values["manifest-hash"] !== expectedManifest)) {
      throw new Error("批次清单校验失败，请重新检查后再导出")
    }
    if (!same(data.writes, inventory(join(stage, "files")))) {
      throw new Error("预览文件已变化，请重新检查")
    }
    const removes = (data.removes ?? []).map((rel) => safeRelativePath(rel))
    const writes = Object.keys(data.writes ?? {}).map((rel) => safeRelativePath(rel))
    for (const rel of removes) {
      const target = join(repo, "content", rel)
      if (existsSync(target)) rmSync(target)
    }
    for (const rel of writes) {
      const target = join(repo, "content", rel)
      mkdirSync(dirname(target), { recursive: true })
      cpSync(join(stage, "files", rel), target)
    }
    appliedCount = removes.length + writes.length
  } else {
    if (!same(data.after, inventory(join(stage, "content")))) throw new Error("预览文件已变化，请重新检查")
    const diff = await legacyChanges(data.before, data.after, stage)
    for (const change of diff.filter((item) => item.action !== "remove")) {
      const target = join(repo, "content", safeRelativePath(change.file))
      mkdirSync(dirname(target), { recursive: true })
      cpSync(join(stage, "content", change.file), target)
    }
    for (const change of diff.filter((item) => item.action === "remove")) {
      rmSync(join(repo, "content", safeRelativePath(change.file)))
    }
    appliedCount = diff.length
  }
  result({ applied: true, count: appliedCount, publishStatus: getPublishStatus(repo) })
} else if (values.mode === "serve") {
  const { root, workspace } = requireWorkspaceAndRoot()
  const { stage } = stageData(root, workspace)
  const { default: handler } = await import("serve-handler")
  const server = createServer((request, response) => {
    if (request.headers.host !== `127.0.0.1:${server.address().port}`) {
      response.statusCode = 403
      response.end("Local preview only")
      return
    }
    response.setHeader("Cache-Control", "no-store")
    handler(request, response, { public: join(stage, "public"), cleanUrls: true, directoryListing: false }).catch(() => {
      response.statusCode = 500
      response.end("Preview error")
    })
  })
  server.listen(0, "127.0.0.1", () => result({ url: `http://127.0.0.1:${server.address().port}` }))
} else {
  throw new Error("mode 必须是 status、preview、prepare、apply、publish 或 serve")
}
