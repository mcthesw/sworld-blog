// 把思源中标记为公开的文档同步为 Quartz 内容。只读取思源，不写入思源。
//
// 用法：
//   node scripts/sync-siyuan.mjs                 同步所有 custom-publish=true 的文档
//   node scripts/sync-siyuan.mjs --dry-run       只打印计划，不写文件
//   node scripts/sync-siyuan.mjs --id <docId> [--id <otherId> ...] [--attr custom-xxx=value ...]
//                                                隔离预览指定文档及其互链，可临时覆盖属性
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { publishOutput } from "./lib/publish-output.mjs"
import { createCliSource, syncDocuments } from "./lib/sync-core.mjs"

const { values } = parseArgs({
  options: {
    "dry-run": { type: "boolean", default: false },
    snapshot: { type: "boolean", default: false },
    id: { type: "string", multiple: true },
    attr: { type: "string", multiple: true },
  },
})
const dryRun = values["dry-run"]
const selectedIds = values.id ?? []
const attrOverrides = Object.fromEntries(
  (values.attr ?? []).map((entry) => {
    const separator = entry.indexOf("=")
    if (separator < 1) throw new Error("--attr 需要 key=value")
    return [entry.slice(0, separator), entry.slice(separator + 1)]
  }),
)
const content = resolve("content")
const source = createCliSource({ workspace: process.env.SIYUAN_WORKSPACE })
const { documents } = await syncDocuments({ source, content, selectedIds, attrOverrides })
publishOutput({
  content,
  documents,
  selected: selectedIds.length > 0 && !values.snapshot,
  retireLegacy: values.snapshot,
  dryRun,
})
