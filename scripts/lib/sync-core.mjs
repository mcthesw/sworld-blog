import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { basename, join } from "node:path"
import { prepareResources } from "./resources.mjs"
import { safeRelativePath } from "./publish-output.mjs"
import { toIsoDate } from "./dates.mjs"
import { rewriteReferences } from "./references.mjs"

const blockedPaths = [/^\/daily note\//]
const esc = (s) => s.replace(/'/g, "''")

export function createCliSource({ workspace: configuredWorkspace } = {}) {
  const workspaceArgs = configuredWorkspace ? ["--workspace", configuredWorkspace] : []
  let running = 0
  const waiting = []
  async function slot() {
    if (running >= 8) await new Promise((resume) => waiting.push(resume))
    running++
  }
  function release() {
    running--
    waiting.shift()?.()
  }

  async function cli(args) {
    await slot()
    try {
      return await new Promise((done, fail) =>
        execFile(
          "siyuan",
          [...args, "-v", "off", ...workspaceArgs],
          { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
          (error, stdout) => (error ? fail(error) : done(stdout)),
        ),
      )
    } finally {
      release()
    }
  }

  const siyuan = (...cmd) => cli([...cmd, "-f", "json"])
  const sql = async (stmt) => JSON.parse(await siyuan("sql", stmt, "--limit", "10000"))

  async function batchGet(command, ids) {
    if (!ids.length) return {}
    const chunks = []
    for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200))
    const parts = await Promise.all(chunks.map((chunk) => siyuan(...command, "--ids", chunk.join(","))))
    const found = Object.assign({}, ...parts.map((part) => JSON.parse(part)))
    for (const id of ids) if (found[id] === undefined) throw new Error(`读取思源块失败：${id}`)
    return found
  }

  let resolvedWorkspace
  return {
    async getWorkspace() {
      resolvedWorkspace ??= JSON.parse(await siyuan("workspace", "info")).path
      return resolvedWorkspace
    },
    async listDocs(selectedIds) {
      const where = selectedIds.length
        ? `b.id in (${selectedIds.map((id) => `'${esc(id)}'`).join(",")})`
        : `b.id in (select block_id from attributes where name = 'custom-publish' and value = 'true')`
      const found = await sql(
        `select b.id, b.content as title, b.hpath, b.created, b.updated from blocks b where b.type = 'd' and ${where}`,
      )
      for (const id of selectedIds) {
        if (!found.some((doc) => doc.id === id)) throw new Error(`找不到指定文档：${id}`)
      }
      return found
    },
    getAttrs: (ids) => batchGet(["attr", "batch-get"], ids),
    getKramdowns: (ids) => batchGet(["block", "batch-kramdown"], ids),
    async getRoots(blockIds) {
      const rootOf = new Map()
      for (let i = 0; i < blockIds.length; i += 200) {
        const batch = blockIds.slice(i, i + 200)
        const rows = await sql(
          `select id, root_id from blocks where id in (${batch.map((id) => `'${esc(id)}'`).join(",")})`,
        )
        for (const row of rows ?? []) rootOf.set(row.id, row.root_id)
      }
      return rootOf
    },
    async getBacklinkRows(docId) {
      return (
        (await sql(
          `select b.id, b.root_id, b.parent_id, b.type, b.created, p.type as parent_type, p.created as parent_created, (select a.value from attributes a where a.block_id = b.root_id and a.name like 'custom-dailynote-%' limit 1) as dailynote from blocks b left join blocks p on p.id = b.parent_id where b.root_id != '${esc(docId)}' and b.id in (select block_id from refs where def_block_root_id = '${esc(docId)}') order by b.created desc`,
        )) ?? []
      )
    },
  }
}

export function createSnapshotSource(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || typeof snapshot.workspace !== "string" || !snapshot.workspace) {
    throw new Error("思源快照缺少有效工作区路径")
  }
  const docs = Array.isArray(snapshot.docs) ? snapshot.docs : []
  const attrs = snapshot.attrs && typeof snapshot.attrs === "object" ? snapshot.attrs : {}
  const kramdowns = snapshot.kramdowns && typeof snapshot.kramdowns === "object" ? snapshot.kramdowns : {}
  const roots = snapshot.roots && typeof snapshot.roots === "object" ? snapshot.roots : {}
  const backlinks = snapshot.backlinks && typeof snapshot.backlinks === "object" ? snapshot.backlinks : {}

  return {
    async getWorkspace() {
      return snapshot.workspace
    },
    async listDocs(selectedIds) {
      if (!selectedIds.length) return docs
      const byId = new Map(docs.map((doc) => [doc.id, doc]))
      return selectedIds.map((id) => {
        const found = byId.get(id)
        if (!found) throw new Error(`找不到指定文档：${id}`)
        return found
      })
    },
    async getAttrs(ids) {
      const result = {}
      for (const id of ids) {
        if (attrs[id] === undefined || attrs[id] === null || typeof attrs[id] !== "object") {
          throw new Error(`读取思源块属性失败：${id}`)
        }
        result[id] = attrs[id]
      }
      return result
    },
    async getKramdowns(ids) {
      const result = {}
      for (const id of ids) {
        if (typeof kramdowns[id] !== "string") throw new Error(`读取思源块失败：${id}`)
        result[id] = kramdowns[id]
      }
      return result
    },
    async getRoots(blockIds) {
      const map = new Map()
      for (const id of blockIds) {
        if (typeof roots[id] === "string") map.set(id, roots[id])
      }
      return map
    },
    async getBacklinkRows(docId) {
      return Array.isArray(backlinks[docId]) ? backlinks[docId] : []
    },
  }
}

function targetPath(doc, attrs) {
  const permalink = attrs["custom-permalink"]?.replace(/^\/|\/$/g, "")
  if (permalink) return permalink
  const date = toIsoDate(doc.created)
  const abbrlink =
    attrs["custom-abbrlink"] || createHash("sha1").update(doc.id).digest("hex").slice(0, 8)
  return `${date.slice(0, 4)}/${date.slice(5, 7)}/${abbrlink}`
}

function cleanKramdown(raw, warnings) {
  return raw
    .replace(/\r\n/g, "\n")
    // 整行 IAL 连同换行一起删除，否则相邻列表项之间会留下空行变成松散列表。
    .replace(/^[ \t]*\{:[^}\n]*\}[ \t]*(?:\n|$)/gm, "")
    .replace(/\{:[^}\n]*\}/g, "")
    .replace(/[\u200b\u200d\ufeff]/g, "")
    .replace(/^[　]+/gm, "")
    .replace(/(!\[[^\]]*\]\([^)]*\))(?=!\[)/g, "$1\n\n")
    .replace(/\{\{[^}]*\}\}/g, () => {
      warnings.push("嵌入块已移除")
      return ""
    })
    .replace(/(^|\s)#([^#\s][^#\n]*?)#(?=\s|$)/g, "$1$2")
}

function stripSelfReference(markdown, docId) {
  const selfRef = new RegExp(
    String.raw`(?:\(\(${docId}(?:\s+(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"))?\s*\)\)|\[(?:\\.|[^\]\\])*\]\(siyuan://blocks/${docId}(?:[/?#][^\s)]*)?\))[ \t:：·]*`,
    "g",
  )
  return markdown.replace(selfRef, "")
}

function normalizeBacklinkEntry(markdown, containerType) {
  if (containerType === "i") {
    const lines = markdown.split("\n")
    const marker = lines[0].match(/^\s*(?:[*+-]|\d+\.)\s+/)?.[0] ?? ""
    lines[0] = lines[0].slice(marker.length)
    const indent = new RegExp(`^ {1,${Math.max(marker.length, 1)}}`)
    for (let i = 1; i < lines.length; i++) {
      lines[i] = lines[i].replace(indent, "")
    }
    return lines.join("\n").trim()
  }
  return markdown.trim()
}

export async function syncDocuments({ source, content, selectedIds = [], attrOverrides = {} }) {
  const workspace = await source.getWorkspace()
  const listed = (await source.listDocs(selectedIds)).filter((doc) => {
    if (!blockedPaths.some((r) => r.test(doc.hpath))) return true
    console.warn(`跳过（路径不允许公开）：${doc.hpath}`)
    return false
  })
  const nativeAttrs = await source.getAttrs(listed.map((doc) => doc.id))
  const docs = listed.map((doc) => {
    const attrs = selectedIds.length ? { ...nativeAttrs[doc.id], ...attrOverrides } : nativeAttrs[doc.id]
    return { doc, attrs, path: safeRelativePath(decodeURIComponent(targetPath(doc, attrs))) }
  })
  const published = new Map(
    docs.map(({ doc, attrs, path }) => [doc.id, { path, title: attrs["custom-title"] || doc.title }]),
  )

  async function collectBacklinks(docId, warnings) {
    const rows = await source.getBacklinkRows(docId)
    const seen = new Set()
    const entries = []
    for (const row of rows) {
      if (published.has(row.root_id)) continue
      const useParent = row.parent_type === "i" || row.parent_type === "b"
      const entryId = useParent ? row.parent_id : row.id
      if (!entryId || seen.has(entryId)) continue
      seen.add(entryId)
      entries.push({ row, useParent, entryId })
    }
    const raws = entries.length ? await source.getKramdowns(entries.map(({ entryId }) => entryId)) : {}
    const byDate = new Map()
    for (const { row, useParent, entryId } of entries) {
      const created = (useParent ? row.parent_created : row.created) || row.created
      const cleaned = normalizeBacklinkEntry(
        stripSelfReference(cleanKramdown(raws[entryId], warnings), docId),
        useParent ? row.parent_type : row.type,
      )
      if (!cleaned) continue
      const day = /^\d{8}$/.test(row.dailynote ?? "") ? row.dailynote : null
      const date = day
        ? `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`
        : toIsoDate(created).slice(0, 10)
      byDate.set(date, [...(byDate.get(date) ?? []), cleaned])
    }
    return [...byDate]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([date, list]) => `### ${date}\n\n${list.join("\n\n")}`)
      .join("\n\n")
  }

  const warningLists = docs.map(() => [])
  const docKramdowns = docs.length ? await source.getKramdowns(docs.map(({ doc }) => doc.id)) : {}
  const markdowns = await Promise.all(
    docs.map(async ({ doc, attrs }, index) => {
      const warnings = warningLists[index]
      const md = cleanKramdown(docKramdowns[doc.id], warnings)
      if (attrs["custom-backlinks"] !== "true") return md
      return [md.trim(), await collectBacklinks(doc.id, warnings)].filter(Boolean).join("\n\n")
    }),
  )

  const refIds = [...new Set(markdowns.flatMap((text) => text.match(/\d{14}-[a-z0-9]{7}/g) ?? []))]
  const rootOf = refIds.length ? await source.getRoots(refIds) : new Map()
  const rootId = (blockId) => rootOf.get(blockId)

  const documents = []
  for (let index = 0; index < docs.length; index++) {
    const item = docs[index]
    const warnings = warningLists[index]
    const { doc, attrs, path } = item
    const id = basename(path)
    let md = rewriteReferences(markdowns[index], path, (ref) => published.get(rootId(ref)))
    const privateLinks = (md.match(/\]\([^\n)]*not-public\)/g) ?? []).length
    if (privateLinks) warnings.push(privateLinks + " 处私人或缺失引用：保留文字，链接到统一提示页")

    const titleImage = attrs["title-img"]?.match(
      /background-image:\s*url\(\s*(?:"([^"]+)"|'([^']+)'|([^\s)]+))\s*\)/,
    )
    let cover = titleImage?.[1] ?? titleImage?.[2] ?? titleImage?.[3]
    if (cover && !/^(assets\/|https?:\/\/)/i.test(cover)) cover = undefined
    const resources = await prepareResources({
      markdown: md,
      cover,
      path,
      id,
      workspace,
      cacheDir: join(content, "assets", id),
      warnings,
    })
    md = resources.markdown
    cover = resources.cover

    for (const m of md.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)) warnings.push(`疑似邮箱：${m[0]}`)
    for (const m of md.matchAll(
      /\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+(?:\.\d+)?\b/g,
    ))
      warnings.push(`疑似内网地址：${m[0]}`)

    const num = (v) => (v ? Number(v) : undefined)
    const frontmatter = {
      title: attrs["custom-title"] || doc.title,
      date: toIsoDate(attrs["custom-date"] || doc.created),
      updated: toIsoDate(doc.updated),
      type: attrs["custom-type"],
      featured: attrs["custom-featured"] === "true" ? true : undefined,
      status: attrs["custom-status"],
      score: num(attrs["custom-score"]),
      description: attrs["custom-description"],
      cover,
      abbrlink: id,
      comments: attrs["custom-comments"] === "false" ? false : undefined,
      source: "siyuan",
      "siyuan-id": doc.id,
    }
    const body = md
      .replace(/^[ \t]+$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
    for (const warning of new Set(warnings)) console.warn(`  ⚠ ${warning}`)
    documents.push({ ...item, body, frontmatter, assets: resources.assets, id })
  }

  return { documents, workspace }
}
