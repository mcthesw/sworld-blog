const { Plugin, Dialog, fetchPost, getFrontend, getActiveEditor } = require("siyuan")

const api = (url, data) => new Promise((resolve, reject) => {
  fetchPost(url, data, (response) => response.code === 0 ? resolve(response.data) : reject(new Error(response.msg || url)))
})
const esc = s => String(s).replace(/'/g, "''")
const propNames = ["description", "type", "status", "score", "featured", "backlinks"]
const switchNames = ["featured", "backlinks"]
const propTypes = { status: ["游戏", "项目"], score: ["游戏"] }
const defaults = { repo: "", node: "node", root: "D:/Coding/temp/sworld-publisher" }
const actionLabels = { add: "新增", update: "更新", remove: "撤回" }

module.exports = class SworldPublisher extends Plugin {
  async onload() {
    this.children = new Set()
    this.selected = new Set()
    this.pending = new Map()
    this.writeChain = Promise.resolve()
    this.failedWrites = new Map()
    this.expectedPublic = new Map()
    this.documents = []
    this.publishStatus = null
    this.publishStatusError = ""
    this.applyFailed = false
    this.log = ""
    this.settings = { ...defaults, ...await this.loadData("settings.json") }
    this.available = getFrontend() === "desktop" && typeof window.require === "function" && !window.siyuan.config.editor?.readOnly && !window.siyuan.isPublish
  }

  onLayoutReady() {
    if (!this.available) return
    this.addTopBar({ icon: "iconUpload", title: "网站导出", position: "right", callback: () => this.openPanel() })
  }

  onunload() {
    for (const child of this.children) this.stopChild(child)
    this.dialog?.destroy()
  }

  stopChild(child) {
    if (!child || child.exitCode !== null) return
    if (window.require("node:process").platform === "win32") {
      const killer = window.require("node:child_process").spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, shell: false, stdio: "ignore" })
      killer.on("error", () => child.kill())
    } else child.kill()
    this.children.delete(child)
  }

  status(message) {
    this.log = (this.log + message + "\n").slice(-24000)
    const output = this.dialog?.element.querySelector(".swp-log")
    if (output) { output.textContent = this.log; output.scrollTop = output.scrollHeight }
  }

  async work(task) {
    if (this.busy) return
    this.busy = true
    this.refreshButtons()
    try { await task() }
    catch (error) { this.status("错误：" + error.message); this.notice(error.message, true) }
    finally { this.busy = false; this.refreshButtons() }
  }

  enqueueWrite(key, task) {
    this.writeChain ??= Promise.resolve()
    this.failedWrites ??= new Map()
    const run = async () => {
      try {
        const value = await task()
        this.failedWrites.delete(key)
        return value
      } catch (error) {
        this.failedWrites.set(key, error)
        throw error
      }
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next.catch(() => {})
    return next
  }

  async synchronizeSource({ ignoreWriteError = false } = {}) {
    await (this.writeChain ?? Promise.resolve())
    if (!ignoreWriteError && this.failedWrites?.size) {
      const [first] = this.failedWrites.values()
      throw new Error("存在未保存成功的文章属性，已取消读取：" + (first?.message || first))
    }
    await api("/api/sqlite/flushTransaction", {})
  }

  async readCurrentPublishedIds() {
    const rows = await api("/api/query/sql", {
      stmt: "select b.id, b.hpath from blocks b where b.type = 'd' and b.id in (select block_id from attributes where name = 'custom-publish' and value = 'true') limit 10000",
    }) ?? []
    const candidates = rows.filter(doc => !/^\/daily note\//.test(doc.hpath))
    const verified = await Promise.all(candidates.map(async doc => {
      const attrs = await api("/api/attr/getBlockAttrs", { id: doc.id })
      return attrs?.["custom-publish"] === "true" ? doc.id : null
    }))
    return verified.filter(Boolean)
  }

  async collectSiyuanSnapshot(extraIds = []) {
    const workspace = window.siyuan.config.system.workspaceDir
    if (!workspace) throw new Error("无法确认当前思源工作区，停止导出")
    const extraClause = extraIds.length ? ` or b.id in (${extraIds.map(id => `'${esc(id)}'`).join(",")})` : ""
    const rows = await api("/api/query/sql", {
      stmt: `select b.id, b.content as title, b.hpath, b.created, b.updated from blocks b where b.type = 'd' and (b.id in (select block_id from attributes where name = 'custom-publish' and value = 'true')${extraClause}) limit 10000`,
    }) ?? []
    const nonDaily = rows.filter(doc => !/^\/daily note\//.test(doc.hpath))
    const extraSet = new Set(extraIds)
    const attrPairs = await Promise.all(nonDaily.map(async doc => [doc.id, await api("/api/attr/getBlockAttrs", { id: doc.id }) ?? {}]))
    const attrs = Object.fromEntries(attrPairs)
    const docs = nonDaily.filter(doc => attrs[doc.id]?.["custom-publish"] === "true" || extraSet.has(doc.id))
    const publishedIds = docs.filter(doc => attrs[doc.id]?.["custom-publish"] === "true").map(doc => doc.id)
    for (const id of extraIds) {
      if (!docs.some(doc => doc.id === id)) throw new Error(`找不到指定文档：${id}`)
    }
    const kdPairs = await Promise.all(docs.map(async doc => {
      const res = await api("/api/block/getBlockKramdown", { id: doc.id })
      if (!res || res.id !== doc.id || typeof res.kramdown !== "string") throw new Error(`读取思源块失败：${doc.id}`)
      return [doc.id, res.kramdown]
    }))
    const kramdowns = Object.fromEntries(kdPairs)
    const docIdSet = new Set(docs.map(doc => doc.id))
    const backlinkDocs = docs.filter(doc => attrs[doc.id]?.["custom-backlinks"] === "true")
    const backlinks = {}
    const backlinkEntryIds = new Set()
    await Promise.all(backlinkDocs.map(async doc => {
      const blRows = await api("/api/query/sql", {
        stmt: `select b.id, b.root_id, b.parent_id, b.type, b.created, p.type as parent_type, p.created as parent_created, (select a.value from attributes a where a.block_id = b.root_id and a.name like 'custom-dailynote-%' limit 1) as dailynote from blocks b left join blocks p on p.id = b.parent_id where b.root_id != '${esc(doc.id)}' and b.id in (select block_id from refs where def_block_root_id = '${esc(doc.id)}') order by b.created desc limit 10000`,
      }) ?? []
      backlinks[doc.id] = blRows
      for (const row of blRows) {
        if (docIdSet.has(row.root_id)) continue
        const entryId = (row.parent_type === "i" || row.parent_type === "b") ? row.parent_id : row.id
        if (entryId && kramdowns[entryId] === undefined) backlinkEntryIds.add(entryId)
      }
    }))
    if (backlinkEntryIds.size) {
      await Promise.all([...backlinkEntryIds].map(async id => {
        const res = await api("/api/block/getBlockKramdown", { id })
        if (!res || res.id !== id || typeof res.kramdown !== "string") throw new Error(`读取思源块失败：${id}`)
        kramdowns[id] = res.kramdown
      }))
    }
    const refIds = [...new Set(Object.values(kramdowns).flatMap(text => text.match(/\d{14}-[a-z0-9]{7}/g) ?? []))]
    const roots = {}
    const chunks = []
    for (let i = 0; i < refIds.length; i += 200) chunks.push(refIds.slice(i, i + 200))
    await Promise.all(chunks.map(async batch => {
      const rootRows = await api("/api/query/sql", {
        stmt: `select id, root_id from blocks where id in (${batch.map(id => `'${esc(id)}'`).join(",")}) limit 10000`,
      }) ?? []
      for (const row of rootRows) roots[row.id] = row.root_id
    }))
    return { workspace, docs, attrs, kramdowns, roots, backlinks, publishedIds }
  }

  refreshButtons() {
    if (!this.dialog) return
    const publicCount = this.documents.filter(doc => doc.published).length
    const applyReady = this.batch?.mode === "prepare" && !!this.batch.pages?.length && !!this.batch.changes?.length
    const publishReady = !this.applyFailed && !!this.publishStatus?.canPublish
    for (const button of this.dialog.element.querySelectorAll("button[data-action]")) {
      const action = button.dataset.action
      if (action === "apply") {
        button.dataset.ready = String(applyReady)
        button.classList?.toggle("b3-button--outline", !applyReady)
      }
      if (action === "publish") {
        button.dataset.ready = String(publishReady)
        button.classList?.toggle("b3-button--outline", !publishReady || applyReady)
      }
      button.disabled = this.busy
        || (action === "apply" && !applyReady)
        || (action === "publish" && !publishReady)
        || (action === "prepare" && !publicCount)
        || (action === "preview-current" && !this.currentDocument())
        || (action === "preview" && !this.selected.size)
        || (action === "save-public" && !this.pending.size)
    }
    for (const input of this.dialog.element.querySelectorAll(".swp-row input, .swp-settings input")) input.disabled = this.busy
    const permission = this.dialog.element.querySelector(".swp-current input")
    if (permission) permission.disabled = this.busy || !this.currentDocument()
    const count = this.dialog.element.querySelector(".swp-count")
    if (count) count.textContent = `${publicCount} 篇允许公开${this.pending.size ? `，${this.pending.size} 项管理设置待保存` : ""}`
  }

  currentDocument() {
    return this.documents.find(doc => doc.id === this.currentId)
  }

  notice(message, error = false) {
    this.message = message; this.messageError = error
    const output = this.dialog?.element.querySelector(".swp-notice")
    if (output) { output.textContent = message; output.dataset.error = String(error) }
    this.dialog?.element.querySelector('[data-tab="logs"]')?.classList.toggle("swp-tab-error", error)
  }

  renderCurrent() {
    if (!this.dialog) return
    const doc = this.currentDocument(), panel = this.dialog.element
    panel.querySelector(".swp-current-title").textContent = doc?.title || "未打开可发布的文章"
    panel.querySelector(".swp-current input").checked = !!doc?.published
    panel.querySelector(".swp-current-title").title = doc?.title || ""
  }

  async setCurrentPublic(enabled) {
    if (this.pending.size) throw new Error("文章管理中有未保存的设置，请先保存或刷新")
    const doc = this.currentDocument()
    if (!doc) throw new Error("没有可发布的当前文章")
    if (!enabled && !await this.ask("取消这篇文章的公开许可？下次导出时将撤回网站副本，思源原文不变")) return
    this.pending.set(doc.id, enabled)
    try { await this.savePublic(false) }
    finally { this.pending.delete(doc.id); this.renderDocuments() }
  }

  showTab(name, focus = false) {
    const panel = this.dialog.element
    for (const tab of panel.querySelectorAll("[data-tab]")) {
      const selected = tab.dataset.tab === name
      tab.setAttribute("aria-selected", String(selected)); tab.tabIndex = selected ? 0 : -1
      if (selected && focus) tab.focus()
    }
    for (const view of panel.querySelectorAll("[data-view]")) view.hidden = view.dataset.view !== name
  }

  propField(name) {
    return this.dialog.element.querySelector(`.swp-props [name="${name}"]`)
  }

  // 不适用的字段只置灰，不隐藏，避免切换类型时布局跳动。
  syncPropsEnabled() {
    const type = this.propField("type").value.trim()
    for (const name of propNames) {
      this.propField(name).disabled = !this.currentId || (propTypes[name] && !propTypes[name].includes(type))
    }
  }

  async loadProps() {
    if (!this.dialog) return
    if (!this.currentId) return this.syncPropsEnabled()
    const attrs = await api("/api/attr/getBlockAttrs", { id: this.currentId })
    for (const name of propNames) {
      const value = attrs["custom-" + name] ?? ""
      if (switchNames.includes(name)) this.propField(name).checked = value === "true"
      else this.propField(name).value = value
    }
    this.syncPropsEnabled()
    // 候选值取自已有文档，避免同一含义出现不同写法。
    const rows = await api("/api/query/sql", { stmt: "select name, value from attributes where name in ('custom-type','custom-status') group by name, value" })
    const lists = { "custom-type": "swp-types", "custom-status": "swp-statuses" }
    for (const id of Object.values(lists)) this.dialog.element.querySelector("#" + id).replaceChildren()
    for (const row of rows) {
      const option = document.createElement("option"); option.value = row.value
      this.dialog.element.querySelector("#" + lists[row.name]).append(option)
    }
  }

  async saveProp(name) {
    const id = this.currentId
    if (!id) return
    const field = this.propField(name)
    // 同步快照本次编辑对应的属性，再进入串行写队列，避免连续修改乱序覆盖。
    const attrs = { ["custom-" + name]: switchNames.includes(name) ? (field.checked ? "true" : "") : field.value.trim() }
    const cleared = []
    if (name === "type") {
      const type = attrs["custom-type"]
      for (const other of propNames) {
        if (propTypes[other] && !propTypes[other].includes(type)) {
          attrs["custom-" + other] = ""
          this.propField(other).value = ""
          cleared.push(other)
        }
      }
      this.syncPropsEnabled()
    }
    await this.enqueueWrite(`${id}:prop:${name}`, async () => {
      await api("/api/attr/setBlockAttrs", { id, attrs })
      for (const other of cleared) this.failedWrites?.delete(`${id}:prop:${other}`)
    })
    if (name === "featured") {
      const doc = this.documents.find(item => item.id === id)
      if (doc) { doc.featured = attrs["custom-featured"] === "true"; this.renderDocuments() }
    }
    this.status(`已保存属性 ${name}；网站尚未更新`)
    this.notice("已保存文章属性")
  }

  openPanel() {
    if (this.dialog) return
    this.currentId = getActiveEditor()?.protyle?.block?.rootID
    this.dialog = new Dialog({
      title: "网站导出", width: "680px", height: "min(720px, 92vh)",
      content: `<div class="swp-panel">
        <div class="swp-tabs" role="tablist" aria-label="网站导出功能">
          <button type="button" role="tab" id="swp-tab-export" aria-controls="swp-view-export" data-tab="export">导出</button>
          <button type="button" role="tab" id="swp-tab-articles" aria-controls="swp-view-articles" data-tab="articles">文章</button>
          <button type="button" role="tab" id="swp-tab-settings" aria-controls="swp-view-settings" data-tab="settings">设置</button>
          <button type="button" role="tab" id="swp-tab-logs" aria-controls="swp-view-logs" data-tab="logs">日志</button>
        </div>
        <div class="swp-views">
        <section class="swp-view swp-export" data-view="export" id="swp-view-export" role="tabpanel" aria-labelledby="swp-tab-export">
        <section class="swp-current">
          <div class="swp-eyebrow">当前文章</div>
          <div class="swp-current-title"></div>
          <label class="swp-permission">允许公开<input type="checkbox" class="b3-switch" aria-label="允许公开当前文章"></label>
          <div class="swp-props">
            <label class="swp-prop-wide">描述<input class="b3-text-field" name="description"></label>
            <label>类型<input class="b3-text-field" name="type" list="swp-types" placeholder="留空为普通文章"></label>
            <label>状态<input class="b3-text-field" name="status" list="swp-statuses"></label>
            <label>评分<input class="b3-text-field" name="score" type="number" step="any"></label>
            <label class="swp-prop-switch">精选<input type="checkbox" class="b3-switch" name="featured"></label>
            <label class="swp-prop-switch">附上日记引用<input type="checkbox" class="b3-switch" name="backlinks"></label>
            <datalist id="swp-types"></datalist><datalist id="swp-statuses"></datalist>
          </div>
        </section>
        <div class="swp-actions">
          <button class="b3-button b3-button--outline" data-action="preview-current">预览当前文章</button>
          <button class="b3-button" data-action="prepare">检查待导出内容</button>
        </div>
        <div class="swp-count"></div>
        <section class="swp-result" aria-label="检查与发布结果">
          <p class="swp-summary"></p><div class="swp-plan"></div>
          <details class="swp-publish-box" data-empty="true">
            <summary class="swp-publish-summary"></summary>
            <ul class="swp-publish-list"></ul>
          </details>
          <div class="swp-result-actions">
            <button class="b3-button b3-button--outline" data-action="apply">导出到本地</button>
            <button class="b3-button b3-button--outline" data-action="publish">发布上线</button>
          </div>
        </section>
        </section>
        <section class="swp-view swp-management" data-view="articles" id="swp-view-articles" role="tabpanel" aria-labelledby="swp-tab-articles" hidden>
          <div class="swp-toolbar"><input class="b3-text-field" name="search" placeholder="搜索标题或文档路径">
            <label><input type="checkbox" name="public-only">仅公开</label><label><input type="checkbox" name="featured-only">仅精选</label><button class="b3-button b3-button--outline" data-action="refresh">刷新</button></div>
          <div class="swp-head"><span>预览</span><span>公开</span><span>精选</span><span>文档</span></div>
          <div class="swp-documents"></div>
          <div class="swp-actions swp-management-actions">
            <button class="b3-button b3-button--outline" data-action="allow-visible">允许公开筛选结果</button>
            <button class="b3-button" data-action="save-public">保存设置</button>
            <button class="b3-button b3-button--outline" data-action="preview">预览所选</button>
          </div>
        </section>
        <section class="swp-view swp-settings" data-view="settings" id="swp-view-settings" role="tabpanel" aria-labelledby="swp-tab-settings" hidden>
          <label>Quartz 仓库目录<input class="b3-text-field fn__block" name="repo"></label>
          <label>Node 可执行文件<input class="b3-text-field fn__block" name="node" placeholder="node"></label>
          <label>隔离预览目录<input class="b3-text-field fn__block" name="root"></label>
          <button class="b3-button" data-action="settings">保存连接</button>
        </section>
        <section class="swp-view swp-details" data-view="logs" id="swp-view-logs" role="tabpanel" aria-labelledby="swp-tab-logs" hidden><pre class="swp-log" tabindex="0" aria-label="运行日志"></pre></section>
        </div>
        <p class="swp-notice" role="status" aria-live="polite"></p>
      </div>`,
      destroyCallback: () => { this.dialog = null },
    })
    const panel = this.dialog.element
    panel.querySelector(".b3-dialog__container").classList.add("swp-dialog")
    for (const key of Object.keys(defaults)) panel.querySelector(`[name="${key}"]`).value = this.settings[key]
    this.showTab(this.settings.repo ? "export" : "settings")
    panel.querySelector(".swp-tabs").addEventListener("click", event => {
      const tab = event.target.closest("[data-tab]")
      if (tab) this.showTab(tab.dataset.tab)
    })
    panel.querySelector(".swp-tabs").addEventListener("keydown", event => {
      const tabs = [...panel.querySelectorAll("[data-tab]")]
      const index = tabs.indexOf(event.target)
      if (index < 0 || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
      event.preventDefault()
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length
      this.showTab(tabs[next].dataset.tab, true)
    })
    panel.querySelector('.swp-props [name="type"]').addEventListener("input", () => this.syncPropsEnabled())
    for (const name of propNames) {
      this.propField(name).addEventListener("change", () => {
        this.saveProp(name).catch(error => { this.status("错误：" + error.message); this.notice(error.message, true); this.loadProps() })
      })
    }
    panel.querySelector('[name="search"]').addEventListener("input", () => this.renderDocuments())
    panel.querySelector('[name="public-only"]').addEventListener("change", () => this.renderDocuments())
    panel.querySelector('[name="featured-only"]').addEventListener("change", () => this.renderDocuments())
    panel.querySelector(".swp-current input").addEventListener("change", event => {
      const enabled = event.target.checked
      this.work(async () => { try { await this.setCurrentPublic(enabled) } finally { this.renderCurrent() } })
    })
    panel.querySelector(".swp-log").textContent = this.log
    this.notice(this.message || "", this.messageError)
    panel.addEventListener("click", event => {
      const button = event.target.closest("button[data-action]")
      if (!button || button.disabled) return
      const action = button.dataset.action
      this.work(async () => {
        if (action === "settings") await this.saveSettings()
        if (action === "refresh") {
          if (this.pending.size && !await this.ask("丢弃尚未保存的公开设置并刷新？")) return
          this.pending.clear(); this.failedWrites?.clear(); this.expectedPublic?.clear(); this.applyFailed = false
          await Promise.all([this.refreshDocuments(), this.refreshPublishStatus()])
        }
        if (action === "allow-visible") {
          for (const doc of this.visibleDocuments()) if (!doc.published) this.pending.set(doc.id, true)
          this.renderDocuments()
        }
        if (action === "save-public") await this.savePublic()
        if (action === "preview-current") {
          const doc = this.currentDocument()
          if (!doc) throw new Error("没有可预览的当前文章")
          this.selected = new Set([doc.id]); this.renderDocuments(); await this.prepare("preview")
        }
        if (action === "preview" || action === "prepare") await this.prepare(action)
        if (action === "apply") await this.apply()
        if (action === "publish") await this.publish()
      })
    })
    this.renderDocuments(); this.renderBatch(); this.renderPublishStatus()
    this.work(async () => {
      await Promise.all([this.refreshDocuments(), this.refreshPublishStatus()])
    })
    this.loadProps().catch(error => this.notice(error.message, true))
  }

  visibleDocuments() {
    const panel = this.dialog.element
    const query = panel.querySelector('[name="search"]').value.toLocaleLowerCase()
    const publicOnly = panel.querySelector('[name="public-only"]').checked
    const featuredOnly = panel.querySelector('[name="featured-only"]').checked
    return this.documents.filter(doc => (doc.title + " " + doc.hpath).toLocaleLowerCase().includes(query) && (!publicOnly || (this.pending.get(doc.id) ?? doc.published)) && (!featuredOnly || doc.featured))
  }

  async refreshDocuments() {
    await this.synchronizeSource({ ignoreWriteError: true })
    const rows = await api("/api/query/sql", { stmt: "select b.id, b.content as title, b.hpath, b.created, coalesce(a.value,'false') as published, coalesce(f.value,'') as featured from blocks b left join attributes a on a.block_id=b.id and a.name='custom-publish' left join attributes f on f.block_id=b.id and f.name='custom-featured' where b.type='d' order by b.updated desc limit 10000" })
    this.documents = rows.filter(doc => !/^\/daily note\//.test(doc.hpath)).map(doc => ({ ...doc, published: doc.published === "true", featured: doc.featured === "true" }))
    this.renderDocuments()
  }

  async refreshPublishStatus() {
    if (!this.settings?.repo) {
      this.publishStatus = null
      this.publishStatusError = ""
      this.renderPublishStatus()
      return null
    }
    try {
      const next = await this.launch("status", [], { needWorkspace: false }).promise
      this.publishStatus = next
      this.publishStatusError = ""
      this.renderPublishStatus()
      return next
    } catch (error) {
      this.publishStatus = null
      this.publishStatusError = error.message
      this.renderPublishStatus()
      return null
    }
  }

  renderDocuments() {
    if (!this.dialog) return
    const panel = this.dialog.element
    const list = panel.querySelector(".swp-documents")
    list.replaceChildren()
    this.renderCurrent()
    for (const doc of this.visibleDocuments()) {
      const row = document.createElement("div"); row.className = "swp-row"
      const preview = document.createElement("input"); preview.type = "checkbox"; preview.checked = this.selected.has(doc.id); preview.setAttribute("aria-label", "预览 " + doc.title)
      preview.addEventListener("change", () => { preview.checked ? this.selected.add(doc.id) : this.selected.delete(doc.id); this.refreshButtons() })
      const permission = document.createElement("input"); permission.type = "checkbox"; permission.checked = this.pending.get(doc.id) ?? doc.published; permission.setAttribute("aria-label", "允许公开 " + doc.title)
      permission.addEventListener("change", () => { permission.checked === doc.published ? this.pending.delete(doc.id) : this.pending.set(doc.id, permission.checked); this.refreshButtons() })
      // 精选与公开开关不同，直接保存，便于随时轮换；入串行写队列确保导出前完成。
      const featured = document.createElement("input"); featured.type = "checkbox"; featured.checked = doc.featured; featured.setAttribute("aria-label", "精选 " + doc.title)
      featured.addEventListener("change", () => {
        const checked = featured.checked
        const id = doc.id
        this.enqueueWrite(`${id}:prop:featured`, async () => {
          await api("/api/attr/setBlockAttrs", { id, attrs: { "custom-featured": checked ? "true" : "" } })
        }).then(() => {
          doc.featured = checked
          if (id === this.currentId) this.propField("featured").checked = checked
          this.status(`已${checked ? "设为" : "取消"}精选：${doc.title}；网站尚未更新`)
        }).catch(error => {
          featured.checked = doc.featured
          this.status("错误：" + error.message)
          this.notice(error.message, true)
        })
      })
      const title = document.createElement("span"); title.textContent = doc.title; title.title = doc.hpath
      row.append(preview, permission, featured, title); list.append(row)
    }
    this.refreshButtons()
  }

  ask(message) {
    return new Promise(resolve => {
      let settled = false
      const finish = value => { if (!settled) { settled = true; resolve(value) } }
      const dialog = new Dialog({ title: "确认操作", width: "520px", content: '<div class="b3-dialog__content swp-confirm"><p></p><button class="b3-button" data-yes>确认</button> <button class="b3-button b3-button--outline" data-no>取消</button></div>', destroyCallback: () => finish(false) })
      dialog.element.querySelector("p").textContent = message
      dialog.element.querySelector("[data-yes]").onclick = () => { finish(true); dialog.destroy() }
      dialog.element.querySelector("[data-no]").onclick = () => dialog.destroy()
    })
  }

  async saveSettings() {
    const settings = Object.fromEntries(Object.keys(defaults).map(key => [key, this.dialog.element.querySelector(`[name="${key}"]`).value.trim()]))
    if (Object.values(settings).some(value => !value)) throw new Error("请填写仓库、Node 与预览目录")
    const fs = window.require("node:fs"), path = window.require("node:path")
    if (!fs.existsSync(path.join(settings.repo, "scripts/publish-desktop.mjs"))) throw new Error("目录中没有网站导出器")
    const response = await this.saveData("settings.json", settings)
    if (response?.code && response.code !== 0) throw new Error(response.msg || "设置保存失败")
    this.settings = settings; this.batch = null; this.publishStatus = null; this.publishStatusError = ""; this.applyFailed = false
    this.stopChild(this.server); this.previewUrl = null; this.renderBatch(); this.renderPublishStatus()
    this.status("本地连接设置已保存"); this.notice("连接已保存")
    await this.refreshPublishStatus()
  }

  async savePublic(confirm = true) {
    if (confirm && !await this.ask(`保存 ${this.pending.size} 篇文章的公开设置？`)) return
    this.expectedPublic ??= new Map()
    const saved = new Map()
    try {
      for (const [id, enabled] of [...this.pending]) {
        await this.enqueueWrite(`${id}:public`, async () => {
          const existing = await api("/api/attr/getBlockAttrs", { id })
          const attrs = { "custom-publish": String(enabled) }
          if (enabled && !existing["custom-date"]) attrs["custom-date"] = new Date().toISOString()
          await api("/api/attr/setBlockAttrs", { id, attrs })
        })
        this.pending.delete(id); saved.set(id, enabled); this.expectedPublic.set(id, enabled)
      }
    } finally {
      this.batch = null; this.renderBatch()
      this.status(`已保存 ${saved.size} 篇公开设置；网站尚未更新`)
      this.notice(`已保存 ${saved.size} 篇公开设置`)
      await this.refreshDocuments()
      // 思源的 SQL 索引若仍滞后，以本次写入结果为准避免界面回退。
      for (const doc of this.documents) if (saved.has(doc.id)) doc.published = saved.get(doc.id)
      this.renderDocuments()
    }
  }

  launch(mode, extra = [], options = {}) {
    const { stay = false, stdin = null, deferredStdin = false, needWorkspace = true } = typeof options === "boolean" ? { stay: options } : options
    if (!this.settings.repo) throw new Error("请先填写本地连接设置")
    const args = [
      window.require("node:path").join(this.settings.repo, "scripts/publish-desktop.mjs"),
      "--mode", mode,
    ]
    if (needWorkspace) {
      const workspace = window.siyuan.config.system.workspaceDir
      if (!workspace) throw new Error("无法确认当前思源工作区，停止导出")
      args.push("--workspace", workspace, "--root", this.settings.root)
    }
    if (stdin !== null || deferredStdin) args.push("--stdin")
    args.push(...extra)
    const usePipe = stdin !== null || deferredStdin
    const child = window.require("node:child_process").spawn(this.settings.node, args, {
      cwd: this.settings.repo, shell: false, windowsHide: true, stdio: [usePipe ? "pipe" : "ignore", "pipe", "pipe"],
    })
    this.children.add(child)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    if (stdin !== null) child.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin))
    let output = "", lastResult, settled = false
    const promise = new Promise((resolve, reject) => {
      child.stdout.on("data", chunk => {
        output += chunk.toString()
        const lines = output.split("\n"); output = lines.pop()
        for (const line of lines) {
          if (line.startsWith("SWORLD_RESULT ")) {
            try { lastResult = JSON.parse(line.slice(14)); if (stay) { settled = true; resolve(lastResult) } }
            catch (error) { this.status("无法解析导出结果：" + error.message) }
          } else this.status(line)
        }
      })
      child.stderr.on("data", chunk => this.status(chunk.toString()))
      child.on("error", error => { settled = true; this.children.delete(child); reject(error) })
      child.on("close", code => {
        this.children.delete(child)
        if (!settled) {
          settled = true
          if (code === 0 && lastResult) resolve(lastResult)
          else reject(new Error(`操作未完成（退出码 ${code}），请查看日志`))
        }
      })
    })
    return { child, promise }
  }

  async prepare(mode) {
    if (this.pending.size) throw new Error("请先保存公开设置，或刷新以丢弃修改")
    if (mode === "prepare" && !this.documents.some(doc => doc.published)) throw new Error("尚未设置允许公开的文章，请打开当前文章的公开开关，或在文章管理中设置")
    this.stopChild(this.server); this.previewUrl = null; this.batch = null; this.renderBatch()
    this.log = ""; this.status(mode === "preview" ? "生成隔离预览，不修改网站目录……" : "检查公开列表差异，尚未写入网站目录……")
    this.notice(mode === "preview" ? "正在生成本机预览…" : "正在检查待导出内容…")

    const extraArgs = mode === "preview" ? [...this.selected].flatMap(id => ["--id", id]) : []
    // 启动 Node 转换进程和状态查询，与思源内核拉取并发重叠以压缩端到端耗时。
    const statusTask = mode === "prepare" ? this.refreshPublishStatus() : Promise.resolve(null)
    let operation = null
    let batch
    try {
      await this.synchronizeSource()
      if (this.collectSiyuanSnapshot) {
        operation = this.launch(mode, extraArgs, { deferredStdin: true })
        operation.promise.catch(() => {})
        const snapshot = await this.collectSiyuanSnapshot(mode === "preview" ? [...this.selected] : [])
        if (operation.child?.stdin) operation.child.stdin.end(JSON.stringify(snapshot))
        batch = await operation.promise
      } else {
        operation = this.launch(mode, extraArgs)
        batch = await operation.promise
      }
    } catch (error) {
      if (operation?.child) this.stopChild(operation.child)
      await statusTask
      throw error
    }
    await statusTask

    if (mode === "prepare" && this.expectedPublic?.size && Array.isArray(batch.published)) {
      const actual = new Set(batch.published)
      for (const [id, expected] of this.expectedPublic) {
        if (actual.has(id) !== expected) {
          throw new Error("导出器读取到的公开列表与刚刚保存的设置不一致，请稍后重试检查")
        }
      }
      this.expectedPublic.clear()
    }
    this.batch = batch
    if (mode === "preview") {
      const preview = this.launch("serve", ["--stage", this.batch.stage], { stay: true })
      this.server = preview.child
      this.previewUrl = (await preview.promise).url
      this.renderBatch()
      await this.openPreview()
      this.notice("已打开预览")
    } else {
      this.applyFailed = false
      this.renderBatch()
      this.notice(this.batch.changes.length ? "检查完成" : "没有需要导出到本地的新变更")
    }
  }

  async openPreview() {
    const page = this.selected.size === 1 ? this.batch.pages.find(page => this.selected.has(page.id)) : null
    const target = page ? "/" + page.path.split("/").map(encodeURIComponent).join("/") : "/posts"
    await window.require("electron").shell.openExternal(this.previewUrl + target)
  }

  renderBatch() {
    if (!this.dialog) return
    const panel = this.dialog.element
    const plan = panel.querySelector(".swp-plan"), summary = panel.querySelector(".swp-summary")
    plan.replaceChildren()
    if (!this.batch) {
      summary.textContent = ""
    } else if (this.batch.mode === "preview") {
      summary.textContent = "已打开隔离预览（不会修改本地网站目录）"
    } else if (this.batch.mode === "applied") {
      summary.textContent = "已导出到本地 content/"
    } else {
      const pages = this.batch.changes.filter(change => change.file.endsWith(".md"))
      const count = action => pages.filter(change => change.action === action).length
      const resourceChanges = this.batch.changes.length - pages.length
      summary.textContent = this.batch.changes.length
        ? `待导出：新增 ${count("add")}，更新 ${count("update")}，撤回 ${count("remove")}，资源变更 ${resourceChanges}`
        : "待导出：与思源已同步，无待导出差异"
      const list = document.createElement("ul")
      for (const change of pages) {
        const item = document.createElement("li")
        item.textContent = `${actionLabels[change.action] || change.action}：${change.title || change.file}`
        list.append(item)
      }
      plan.append(list)
    }
    this.refreshButtons()
  }

  renderPublishStatus() {
    if (!this.dialog) return
    const panel = this.dialog.element
    const box = panel.querySelector(".swp-publish-box")
    const summary = panel.querySelector(".swp-publish-summary")
    const list = panel.querySelector(".swp-publish-list")
    if (!box || !summary || !list) return
    list.replaceChildren()
    const st = this.publishStatus
    if (this.applyFailed) {
      box.dataset.state = "blocked"
      box.dataset.empty = "true"
      box.open = false
      summary.textContent = "待发布：上次本地导出失败，请重新检查并导出后再发布"
      this.refreshButtons()
      return
    }
    if (this.publishStatusError) {
      box.dataset.state = "unavailable"
      box.dataset.empty = "true"
      box.open = false
      summary.textContent = `待发布：无法读取 Git 状态（${this.publishStatusError}）`
      this.refreshButtons()
      return
    }
    if (!st) {
      box.dataset.state = "loading"
      box.dataset.empty = "true"
      box.open = false
      summary.textContent = this.settings?.repo ? "待发布：正在读取本地 Git 状态…" : "待发布：请先配置仓库目录"
      this.refreshButtons()
      return
    }
    box.dataset.state = st.state
    if (st.state === "clean") {
      box.dataset.empty = "true"
      box.open = false
      summary.textContent = "待发布：本地与云端已同步"
    } else if (st.state === "blocked" || st.state === "unavailable") {
      box.dataset.empty = "true"
      box.open = false
      summary.textContent = `待发布受阻：${st.message}`
    } else {
      const parts = []
      if (st.worktree?.pages?.length || st.worktree?.resourceCount) {
        parts.push(`${st.worktree.pages.length} 篇页面，${st.worktree.resourceCount} 项资源`)
      }
      if (st.ahead?.count) {
        parts.push(`${st.ahead.count} 个待推送提交`)
      }
      summary.textContent = `待发布：${parts.join("；") || st.message}`
      const items = []
      for (const page of st.worktree?.pages ?? []) {
        const suffix = page.source === "manual" ? "（仓库维护）" : ""
        items.push(`${actionLabels[page.action] || page.action}：${page.title || page.file}${suffix}`)
      }
      if (st.worktree?.resourceCount && !(st.worktree?.pages?.length)) {
        items.push(`资源文件变更 ${st.worktree.resourceCount} 项`)
      }
      for (const commit of st.ahead?.commits ?? []) {
        items.push(`待推送提交 ${commit.shortSha}：${commit.subject}`)
      }
      box.dataset.empty = items.length ? "false" : "true"
      if (!items.length) box.open = false
      for (const text of items) {
        const li = document.createElement("li")
        li.textContent = text
        list.append(li)
      }
    }
    this.refreshButtons()
  }

  async apply() {
    if (this.pending.size) throw new Error("公开设置尚未保存，请先处理并重新检查")
    if (!this.batch || this.batch.mode !== "prepare") throw new Error("请先检查公开列表")
    if (!this.batch.pages?.length) throw new Error("公开快照为空，不能导出空站点；请设置公开文章后重新检查")
    if (!await this.ask("确认导出这次检查的内容？\n清单中撤回的文章和资源将从本地网站移除")) return
    await this.synchronizeSource()
    const published = this.readCurrentPublishedIds ? await this.readCurrentPublishedIds() : null
    const extra = ["--stage", this.batch.stage]
    if (this.batch.manifestHash) extra.push("--manifest-hash", this.batch.manifestHash)
    try {
      const res = await this.launch("apply", extra, published ? { stdin: { published } } : {}).promise
      this.applyFailed = false
      this.batch.mode = "applied"
      if (res.publishStatus) this.publishStatus = res.publishStatus
      else await this.refreshPublishStatus()
      this.renderBatch(); this.renderPublishStatus()
      this.status("本地导出完成；尚未提交、推送或部署；线上站点没有变化")
      this.notice("已导出到本地")
    } catch (error) {
      this.applyFailed = true
      await this.refreshPublishStatus()
      throw error
    }
  }

  async publish() {
    if (this.applyFailed) throw new Error("上次本地导出未完成，请先重新检查并导出到本地")
    await this.synchronizeSource()
    const [latest, allowedSiyuanIds] = await Promise.all([
      this.refreshPublishStatus(),
      this.readCurrentPublishedIds ? this.readCurrentPublishedIds() : Promise.resolve(null),
    ])
    if (!latest?.canPublish) throw new Error(latest?.message || "没有可发布到云端的本地变更")

    const lines = []
    if (latest.worktree?.files?.length) {
      lines.push(`将提交并推送本地 content/ 变更（${latest.worktree.pages.length} 篇页面，${latest.worktree.resourceCount} 项资源）到 origin/main。`)
    }
    if (latest.ahead?.count) {
      lines.push(`包含 ${latest.ahead.count} 个本地已提交、待推送的内容提交。`)
    }
    const manualCount = (latest.worktree?.pages ?? []).filter(page => page.source === "manual").length
    if (manualCount) lines.push(`本次发布包含 ${manualCount} 个仓库维护页面。`)
    if (this.batch?.mode === "prepare" && this.batch.changes?.length) {
      const pendingPages = this.batch.changes.filter(change => change.file.endsWith(".md")).length
      lines.push(`注意：当前思源还有 ${pendingPages || this.batch.changes.length} 项未导出改动，本次只发布本地已有内容。`)
    }
    lines.push("推送后 Cloudflare Pages 将自动部署上线。")
    if (!await this.ask(lines.join("\n"))) return

    try {
      const res = await this.launch(
        "publish",
        latest.fingerprint ? ["--fingerprint", latest.fingerprint] : [],
        { needWorkspace: false, stdin: allowedSiyuanIds ? { allowedSiyuanIds } : {} },
      ).promise
      this.publishStatus = res.status || await this.refreshPublishStatus()
      this.renderPublishStatus()
      this.status(`已推送 ${res.commit} 到 origin/main；Cloudflare Pages 将自动部署`)
      this.notice(`已推送（${res.commit}），等待网站部署`)
    } catch (error) {
      await this.refreshPublishStatus()
      throw error
    }
  }
}
