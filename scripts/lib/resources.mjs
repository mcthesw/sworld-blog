import { readFileSync } from "node:fs"
import { join, extname } from "node:path"
import { createHash } from "node:crypto"
import { unified } from "unified"
import remarkParse from "remark-parse"
import { visit } from "unist-util-visit"
import { safeRelativePath } from "./publish-output.mjs"
import { relativeLink } from "./references.mjs"

const parser = unified().use(remarkParse)
const raster = /\.(?:png|jpe?g|webp|gif|avif|tiff?)$/i
let sharpPromise

async function loadSharp() {
  sharpPromise ??= import("sharp").then((mod) => mod.default)
  return sharpPromise
}

// cacheDir 是上一次导出该文章资源的目录。输出文件名带有原图哈希，同名文件即由同一张原图转换而来，
// 可直接复用；转换参数变化时需清空 content/assets 才会重新编码。
export async function websiteAsset(name, input, cacheDir) {
  if (!raster.test(name)) return { name, data: input, image: false }
  const fingerprint = createHash("sha256").update(input).digest("hex").slice(0, 12)
  // Quartz 发布时把资源文件名转为小写，封面等 frontmatter 路径不会被它改写，故在此统一小写。
  const outputName = `${name.slice(0, -extname(name).length).toLowerCase()}-${fingerprint}.webp`
  if (cacheDir) {
    try { return { name: outputName, data: readFileSync(join(cacheDir, outputName)), image: true } }
    catch { /* 没有缓存则重新转换 */ }
  }
  // libvips does not decode APNG animation; failing is preferable to losing frames.
  if (/\.png$/i.test(name)) {
    for (let offset = 8; offset + 12 <= input.length;) {
      if (input.toString("ascii", offset + 4, offset + 8) === "acTL")
        throw new Error(`APNG 暂不支持，请先转为动画 WebP：${name}`)
      offset += input.readUInt32BE(offset) + 12
    }
  }
  const sharp = await loadSharp()
  const metadata = await sharp(input, { animated: true }).metadata()
  let data = input
  if (metadata.format !== "webp" || metadata.width > 2560 || metadata.exif || metadata.xmp || metadata.icc) {
    let pipeline = sharp(input, { animated: true })
    if (!(metadata.pages > 1)) pipeline = pipeline.autoOrient()
    data = await pipeline.resize({ width: 2560, withoutEnlargement: true })
      .webp({ quality: 85, alphaQuality: 100, effort: 4 }).toBuffer()
  }
  return { name: outputName, data, image: true }
}

export async function prepareResources({ markdown, cover, path, id, workspace, cacheDir, warnings }) {
  const nodes = []
  visit(parser.parse(markdown), (node) => {
    if (node.type === "html" && /\b(?:src|href)\s*=\s*["']assets\//i.test(node.value))
      throw new Error("请将 HTML 本地资源改为 Markdown 图片或链接")
    if (["image", "link", "definition"].includes(node.type) && node.url.startsWith("assets/")) nodes.push(node)
    if (node.type === "image" && /^https?:\/\//i.test(node.url)) warnings.push("外链图片未压缩；如需 WebP，请先保存为思源资源")
  })
  const urls = new Set(nodes.map((node) => node.url))
  if (cover?.startsWith("assets/")) urls.add(cover)
  else if (cover) warnings.push("外链题头图未压缩；如需 WebP，请先保存为思源资源")
  const urlList = [...urls]
  const inputs = urlList.map((url) => {
    const name = safeRelativePath(decodeURIComponent(url.slice(7)))
    try {
      return { url, name, input: readFileSync(join(workspace, "data", "assets", name)) }
    } catch (error) {
      throw new Error(`缺少资源或无法读取：${name}`, { cause: error })
    }
  })
  // 限制图片编码并发为 2，既加速多张新截图转换，又避免内存和 CPU 抖动。
  const converted = new Array(inputs.length)
  let nextIndex = 0
  async function worker() {
    while (nextIndex < inputs.length) {
      const current = nextIndex++
      const { name, input } = inputs[current]
      try {
        converted[current] = await websiteAsset(name, input, cacheDir)
      } catch (error) {
        throw new Error(`图片转换失败：${name}：${error.message}`, { cause: error })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, inputs.length) }, () => worker()))
  const mapping = new Map()
  const assets = []
  for (let i = 0; i < inputs.length; i++) {
    const { url, input } = inputs[i]
    const result = converted[i]
    const output = safeRelativePath(result.name)
    const previous = assets.find((asset) => asset.name === output)
    if (previous && !previous.data.equals(result.data)) throw new Error(`资源名称冲突：${output}`)
    if (!previous) assets.push({ ...result, inputBytes: input.length })
    mapping.set(url, `assets/${id}/${output.split("/").map(encodeURIComponent).join("/")}`)
  }
  const replacements = nodes.map((node) => {
    const source = markdown.slice(node.position.start.offset, node.position.end.offset)
    const from = node.type === "definition" ? source.indexOf("]:") + 2
      : node.type === "link" && node.children.length
        ? node.children.at(-1).position.end.offset - node.position.start.offset
        : source.indexOf("](") + 2
    const offset = source.indexOf(node.url, from)
    if (offset < 0) throw new Error(`无法定位资源链接：${node.url}`)
    return { start: node.position.start.offset + offset, end: node.position.start.offset + offset + node.url.length, url: relativeLink(path, mapping.get(node.url)) }
  })
  for (const replacement of replacements.sort((a, b) => b.start - a.start))
    markdown = markdown.slice(0, replacement.start) + replacement.url + markdown.slice(replacement.end)
  return { markdown, cover: mapping.has(cover) ? `/${mapping.get(cover)}` : cover, assets }
}
