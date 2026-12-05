import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { runInNewContext } from "node:vm"
import test from "node:test"

const repo = fileURLToPath(new URL("../", import.meta.url))
const digest = text => createHash("sha256").update(text).digest("hex")
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "publisher-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const site = join(dir, "site"), workspace = join(dir, "workspace"), root = join(dir, "previews"), stage = join(root, "batch-test")
  for (const folder of [join(site, "scripts"), join(site, "content"), join(workspace, "data"), join(stage, "content"), join(stage, "public")]) mkdirSync(folder, { recursive: true })
  cpSync(join(repo, "scripts/publish-desktop.mjs"), join(site, "scripts/publish-desktop.mjs"))
  cpSync(join(repo, "scripts/lib"), join(site, "scripts/lib"), { recursive: true })
  symlinkSync(join(repo, "node_modules"), join(site, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  const mock = join(dir, "mock.mjs")
  writeFileSync(mock, `import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';const real=cp.execFileSync;cp.execFileSync=(command,args,options)=>{if(command==='git')return real(command,args,options);if(command!=='siyuan')throw Error('Unexpected operation');if(args[0]==='workspace')return JSON.stringify({path:${JSON.stringify(workspace)}});if(args[0]==='sql')return process.env.TEST_PUBLIC||'[{"id":"public-doc"}]';if(args[0]==='attr'&&args[1]==='batch-get'){if(process.env.TEST_NATIVE_ATTRS)return process.env.TEST_NATIVE_ATTRS;const ids=(args[args.indexOf('--ids')+1]||'').split(',').filter(Boolean);return JSON.stringify(Object.fromEntries(ids.map(id=>[id,{'custom-publish':'true'}])))}throw Error('Unexpected operation')};syncBuiltinESMExports()`)
  writeFileSync(join(site, "content/old.md"), "old")
  writeFileSync(join(stage, "content/new.md"), "new")
  writeFileSync(join(stage, "public/index.html"), "preview")
  const data = { repo: resolve(site), workspace: resolve(workspace), mode: "prepare", published: ["public-doc"], pages: [{id:"public-doc",title:"new",path:"new"}], before: { "old.md": digest("old") }, after: { "new.md": digest("new") }, changes: [{file:"new.md",action:"add"},{file:"old.md",action:"remove"}] }
  const save = () => writeFileSync(join(stage, "batch.json"), JSON.stringify(data))
  save()
  const args = (mode, extra = []) => ["--import", pathToFileURL(mock).href, join(site,"scripts/publish-desktop.mjs"),"--mode",mode,"--workspace",workspace,"--root",root,"--stage",stage,...extra]
  const run = (mode, env = {}, { extra = [], input } = {}) => execFileSync(process.execPath, args(mode, extra), { encoding:"utf8",env:{...process.env,...env},input,stdio:"pipe" })
  const runJson = (mode, env = {}, opts = {}) => {
    const out = run(mode, env, opts)
    const line = out.split(/\r?\n/).find(l => l.startsWith("SWORLD_RESULT "))
    assert.ok(line, `Expected SWORLD_RESULT in output: ${out}`)
    return JSON.parse(line.slice(14))
  }
  return { site, workspace, root, stage, data, save, args, run, runJson }
}

test("only reviewed public batches can replace website files", t => {
  const f = fixture(t)
  f.data.mode = "preview"; f.save()
  assert.throws(() => f.run("apply"), /未公开文章的预览不能写入/)
  f.data.mode = "prepare"; f.save()
  assert.throws(() => f.run("apply", {TEST_PUBLIC:'[{"id":"new-permission"}]'}), /公开列表已变化/)
  writeFileSync(join(f.site,"content/old.md"),"edited")
  assert.throws(() => f.run("apply"), /网站内容已变化/)
  writeFileSync(join(f.site,"content/old.md"),"old")
  writeFileSync(join(f.stage,"content/new.md"),"edited snapshot")
  assert.throws(() => f.run("apply"), /预览文件已变化/)
  writeFileSync(join(f.stage,"content/new.md"),"new")
  writeFileSync(join(f.site,"outside.txt"),"protected")
  f.data.changes = [{file:"../outside.txt",action:"remove"}];f.save()
  assert.match(f.run("apply"), /"applied":true/)
  assert.equal(readFileSync(join(f.site,"outside.txt"),"utf8"),"protected")
  assert.equal(readFileSync(join(f.site,"content/new.md"),"utf8"),"new")
  assert.throws(() => readFileSync(join(f.site,"content/old.md")), /ENOENT/)
})

test("publishing commits only website content and pushes it to main", t => {
  const f = fixture(t)
  const remote = join(f.stage, "..", "..", "remote.git")
  const git = (...args) => execFileSync("git", ["-C", f.site, ...args], { encoding: "utf8", stdio: "pipe" }).trim()
  execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "pipe" })
  git("init", "-b", "main"); writeFileSync(join(f.site, ".gitignore"), "node_modules\n")
  writeFileSync(join(f.site, "notes.txt"), "draft")
  git("add", "."); git("commit", "-m", "init"); git("remote", "add", "origin", remote); git("push", "origin", "main")
  assert.throws(() => f.run("publish"), /已同步|没有需要发布的变更/)
  writeFileSync(join(f.site, "content/old.md"), "updated")
  writeFileSync(join(f.site, "notes.txt"), "still a draft")
  assert.match(f.run("publish"), /"published":true/)
  assert.equal(execFileSync("git", ["-C", remote, "show", "main:content/old.md"], { encoding: "utf8" }), "updated")
  assert.equal(git("show", "HEAD:notes.txt"), "draft")
  assert.equal(git("status", "--porcelain"), "M notes.txt")
})
test("empty public lists cannot prepare or apply an empty website, including old batches", t => {
  const f = fixture(t)
  assert.throws(() => f.run("prepare", {TEST_PUBLIC:"[]"}), /尚未设置允许公开的文章/)
  assert.throws(() => f.run("apply", {TEST_PUBLIC:"[]"}), /不能导出空站点/)
  f.data.published = []; f.data.pages = []; f.save()
  assert.throws(() => f.run("apply", {TEST_PUBLIC:"[]"}), /不能导出空站点/)
  assert.equal(readFileSync(join(f.site,"content/old.md"),"utf8"),"old")
})

test("preview server exposes only built files and rejects foreign hosts", async t => {
  const f = fixture(t)
  const child = spawn(process.execPath, f.args("serve"), {stdio:["ignore","pipe","pipe"]})
  t.after(() => child.kill())
  child.stdout.setEncoding("utf8")
  const url = await new Promise((resolve,reject) => {
    let text = ""
    child.on("error",reject);child.on("exit",code=>reject(Error(`server exited ${code}`)))
    child.stdout.on("data",chunk=>{text+=chunk;const match=text.match(/SWORLD_RESULT (.+)\n/);if(match)resolve(JSON.parse(match[1]).url)})
  })
  assert.equal(await (await fetch(url)).text(),"preview")
  assert.equal((await fetch(url+"/batch.json")).status,404)
  const {request} = await import("node:http")
  const status = await new Promise((resolve,reject)=>{const req=request(url,{headers:{host:"foreign.test"}},res=>{res.resume();resolve(res.statusCode)});req.on("error",reject);req.end()})
  assert.equal(status,403)
})

test("plugin saves permissions only after confirmation and preserves old dates", async () => {
  const writes = [], attrs = {old:{"custom-date":"2024-09-01"},fresh:{}}
  const module = {exports:{}}
  runInNewContext(readFileSync(join(repo,"siyuan-plugin/index.cjs"),"utf8"), {
    module, require: name => {assert.equal(name,"siyuan");return {Plugin:class {},fetchPost:(url,data,done)=>{
      if(url.endsWith("getBlockAttrs"))done({code:0,data:attrs[data.id]})
      else if(url.endsWith("setBlockAttrs")){writes.push(data);done({code:0})}
      else throw Error("Unexpected API")
    }}}, Date,
  })
  const plugin = new module.exports()
  plugin.pending = new Map([["old",true],["fresh",true]]);plugin.documents=[]
  plugin.ask = async () => false
  plugin.renderBatch = () => {};plugin.status=()=>{};plugin.refreshDocuments=async()=>{}
  await plugin.savePublic();assert.equal(writes.length,0)
  plugin.ask = async () => true
  await plugin.savePublic()
  assert.equal(writes.length,2)
  assert.equal(writes[0].attrs["custom-date"],undefined)
  assert.ok(!Number.isNaN(Date.parse(writes[1].attrs["custom-date"])))
  assert.equal(writes[0].attrs["custom-publish"],"true")
  assert.equal(plugin.pending.size,0)
})

test("preview opens the article automatically but checking exports does not open a browser", async () => {
  const module = {exports:{}}, opened = [], flushes = []
  runInNewContext(readFileSync(join(repo,"siyuan-plugin/index.cjs"),"utf8"), {
    module, require: () => ({Plugin:class {},fetchPost:(url,_data,done)=>{
      if(url === "/api/sqlite/flushTransaction"){flushes.push(url);done({code:0,data:null})}
      else throw Error("Unexpected API: "+url)
    }}),
    window:{require:name=>{assert.equal(name,"electron");return {shell:{openExternal:async url=>opened.push(url)}}}},
  })
  const plugin = new module.exports()
  plugin.pending=new Map();plugin.selected=new Set(["current"]);plugin.documents=[{published:true}]
  plugin.stopChild=()=>{};plugin.renderBatch=()=>{};plugin.renderPublishStatus=()=>{};plugin.status=()=>{};plugin.notice=()=>{}
  plugin.collectSiyuanSnapshot=async()=>({workspace:"ws",docs:[],attrs:{},kramdowns:{},roots:{},backlinks:{}})
  plugin.refreshPublishStatus=async()=>null
  let serveCount = 0
  plugin.launch=mode=>{
    if(mode==="serve") serveCount++
    return {child:{},promise:Promise.resolve(mode==="serve"?{url:"http://127.0.0.1:1234"}:
      {mode,stage:"batch",published:["current"],pages:[{id:"current",path:"2026/测试文章"}],changes:[]})}
  }
  await plugin.prepare("preview")
  assert.deepEqual(opened,["http://127.0.0.1:1234/2026/"+encodeURIComponent("测试文章")])
  assert.equal(serveCount,1)
  await plugin.prepare("prepare")
  assert.equal(opened.length,1)
  assert.equal(serveCount,1)
  assert.equal(flushes.length,2)
})

test("current article permission saves immediately and withdrawal can be cancelled", async () => {
  const module = {exports:{}}, writes = [], attrs = {"custom-date":"2024-09-01"}
  runInNewContext(readFileSync(join(repo,"siyuan-plugin/index.cjs"),"utf8"), {
    module, require: () => ({Plugin:class {},fetchPost:(url,data,done)=>{
      assert.equal(data.id,"current")
      if(url.endsWith("getBlockAttrs"))done({code:0,data:attrs})
      else {writes.push(data);Object.assign(attrs,data.attrs);done({code:0})}
    }}), Date,
  })
  const plugin = new module.exports()
  plugin.currentId="current";plugin.documents=[{id:"current",published:false}];plugin.pending=new Map()
  plugin.renderBatch=()=>{};plugin.renderDocuments=()=>{};plugin.status=()=>{};plugin.notice=()=>{}
  // The SQL index lags behind attribute writes, so a refresh right after saving still sees the old value.
  plugin.refreshDocuments=async()=>{plugin.documents=[{id:"current",published:false}]}
  plugin.ask=async()=>{throw Error("enabling needs no second confirmation")}
  await plugin.setCurrentPublic(true)
  assert.equal(writes.length,1);assert.equal(writes[0].attrs["custom-date"],undefined)
  assert.equal(plugin.currentDocument().published,true)
  plugin.ask=async()=>false
  await plugin.setCurrentPublic(false)
  assert.equal(writes.length,1);assert.equal(plugin.pending.size,0)
  plugin.ask=async()=>true
  await plugin.setCurrentPublic(false)
  assert.equal(writes.length,2);assert.equal(attrs["custom-publish"],"false")
})

test("public updates need no preview selection, while empty checks and exports stay disabled", async () => {
  const module = {exports:{}}
  runInNewContext(readFileSync(join(repo,"siyuan-plugin/index.cjs"),"utf8"), {
    module, require: () => ({Plugin:class {}}),
  })
  const plugin = new module.exports()
  const buttons = ["prepare","preview","apply"].map(action=>({dataset:{action}}))
  plugin.dialog = {element:{querySelectorAll: selector=>selector.startsWith("button")?buttons:[],querySelector:()=>null}}
  plugin.documents=[];plugin.selected=new Set();plugin.pending=new Map()
  plugin.batch={mode:"prepare",pages:[]}
  plugin.refreshButtons()
  assert.ok(buttons.every(button=>button.disabled))
  await assert.rejects(()=>plugin.prepare("prepare"), /尚未设置允许公开的文章/)
  await assert.rejects(()=>plugin.apply(), /不能导出空站点/)
  plugin.documents=[{published:true}]
  plugin.refreshButtons()
  assert.equal(buttons[0].disabled,false)
  assert.equal(buttons[1].disabled,true)
})

test("apply rejects stale snapshots when native custom-publish has been revoked", t => {
  const f = fixture(t)
  assert.throws(
    () => f.run("apply", { TEST_NATIVE_ATTRS: JSON.stringify({ "public-doc": { "custom-publish": "false" } }) }),
    /不能导出空站点/,
  )
  assert.equal(readFileSync(join(f.site, "content/old.md"), "utf8"), "old")
})

test("plugin serializes property writes and flushes SiYuan before prepare and apply", async () => {
  const events = [], pendingResolvers = []
  const module = { exports: {} }
  runInNewContext(readFileSync(join(repo, "siyuan-plugin/index.cjs"), "utf8"), {
    module,
    require: () => ({
      Plugin: class {},
      fetchPost: (url, data, done) => {
        if (url === "/api/attr/setBlockAttrs") {
          events.push(["write:start", data.attrs])
          pendingResolvers.push(() => {
            events.push(["write:end", data.attrs])
            done({ code: 0 })
          })
        } else if (url === "/api/sqlite/flushTransaction") {
          events.push(["flush"])
          done({ code: 0, data: null })
        } else {
          throw Error("Unexpected API: " + url)
        }
      },
    }),
  })
  const plugin = new module.exports()
  const fields = {
    type: { value: "游戏", disabled: false },
    status: { value: "Demo", disabled: false },
    score: { value: "3", disabled: false },
    description: { value: "", disabled: false },
    featured: { checked: false, disabled: false },
    backlinks: { checked: false, disabled: false },
  }
  plugin.currentId = "doc-1"
  plugin.documents = [{ id: "doc-1", published: true }]
  plugin.pending = new Map()
  plugin.selected = new Set(["doc-1"])
  plugin.propField = name => fields[name]
  plugin.syncPropsEnabled = () => {}
  plugin.stopChild = () => {}
  plugin.renderBatch = () => {}
  plugin.renderPublishStatus = () => {}
  plugin.refreshPublishStatus = async () => null
  plugin.collectSiyuanSnapshot = async () => ({ workspace: "ws", docs: [], attrs: {}, kramdowns: {}, roots: {}, backlinks: {} })
  plugin.readCurrentPublishedIds = async () => ["doc-1"]
  plugin.status = () => {}
  plugin.notice = () => {}
  plugin.ask = async () => true
  let launched = []
  plugin.launch = mode => {
    launched.push(mode)
    events.push(["launch", mode])
    return {
      child: {},
      promise: Promise.resolve(
        mode === "serve"
          ? { url: "http://127.0.0.1:4321" }
          : mode === "apply"
            ? { applied: true, count: 1 }
            : { mode, stage: "batch-1", published: ["doc-1"], pages: [{ id: "doc-1", path: "2026/demo" }], changes: [{ file: "2026/demo.md", action: "add" }] },
      ),
    }
  }

  // Trigger consecutive edits and an immediate prepare before writes resolve.
  const w1 = plugin.saveProp("type")
  const w2 = plugin.saveProp("status")
  fields.score.value = "4"
  const w3 = plugin.saveProp("score")
  const prep = plugin.prepare("prepare")

  // Only the first write should be in flight; CLI must not launch yet.
  await Promise.resolve()
  assert.equal(pendingResolvers.length, 1)
  assert.deepEqual(launched, [])

  pendingResolvers.shift()()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pendingResolvers.length, 1)
  assert.deepEqual(launched, [])

  pendingResolvers.shift()()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pendingResolvers.length, 1)
  assert.deepEqual(launched, [])

  pendingResolvers.shift()()
  await Promise.all([w1, w2, w3, prep])

  const flushIdx = events.findIndex(([kind]) => kind === "flush")
  const launchIdx = events.findIndex(([kind, mode]) => kind === "launch" && mode === "prepare")
  const lastWriteEnd = events.map(([kind]) => kind).lastIndexOf("write:end")
  assert.ok(lastWriteEnd < flushIdx && flushIdx < launchIdx)
  assert.deepEqual(
    events.filter(([kind]) => kind === "write:start").map(([, attrs]) => ({ ...attrs })),
    [{ "custom-type": "游戏" }, { "custom-status": "Demo" }, { "custom-score": "4" }],
  )

  await plugin.apply()
  assert.deepEqual(
    events.slice(launchIdx + 1).filter(([kind]) => kind === "flush" || kind === "launch"),
    [["flush"], ["launch", "apply"]],
  )
})

test("plugin blocks export on failed writes, failed flush, or stale CLI public list", async () => {
  let failWrite = true, failFlush = false
  const module = { exports: {} }
  runInNewContext(readFileSync(join(repo, "siyuan-plugin/index.cjs"), "utf8"), {
    module,
    require: () => ({
      Plugin: class {},
      fetchPost: (url, data, done) => {
        if (url === "/api/attr/getBlockAttrs") done({ code: 0, data: {} })
        else if (url === "/api/attr/setBlockAttrs") {
          if (failWrite) done({ code: -1, msg: "write failed" })
          else done({ code: 0 })
        } else if (url === "/api/sqlite/flushTransaction") {
          if (failFlush) done({ code: -1, msg: "flush failed" })
          else done({ code: 0, data: null })
        } else {
          throw Error("Unexpected API: " + url)
        }
      },
    }),
    Date,
  })
  const plugin = new module.exports()
  const fields = { score: { value: "5", disabled: false } }
  plugin.currentId = "doc-1"
  plugin.documents = [{ id: "doc-1", published: true }]
  plugin.pending = new Map()
  plugin.propField = name => fields[name]
  plugin.stopChild = () => {}
  plugin.renderBatch = () => {}
  plugin.renderPublishStatus = () => {}
  plugin.refreshPublishStatus = async () => null
  plugin.collectSiyuanSnapshot = async () => ({ workspace: "ws", docs: [], attrs: {}, kramdowns: {}, roots: {}, backlinks: {} })
  plugin.renderDocuments = () => {}
  plugin.refreshDocuments = async () => {}
  plugin.status = () => {}
  plugin.notice = () => {}
  let launchCount = 0
  let cliPublished = []
  plugin.launch = mode => {
    launchCount++
    return {
      child: {},
      promise: Promise.resolve(
        mode === "serve"
          ? { url: "http://127.0.0.1:4321" }
          : { mode, stage: "batch-2", published: cliPublished, pages: [{ id: "doc-1", path: "2026/demo" }], changes: [] },
      ),
    }
  }

  await assert.rejects(() => plugin.saveProp("score"), /write failed/)
  await assert.rejects(() => plugin.prepare("prepare"), /存在未保存成功的文章属性/)
  assert.equal(launchCount, 0)

  // Retry succeeds and clears the failed write.
  failWrite = false
  await plugin.saveProp("score")

  // Flush error also blocks export without launching CLI.
  failFlush = true
  await assert.rejects(() => plugin.prepare("prepare"), /flush failed/)
  assert.equal(launchCount, 0)
  failFlush = false

  // Save public permission for doc-1, then simulate CLI still returning stale list without doc-1.
  plugin.pending = new Map([["doc-1", true]])
  await plugin.savePublic(false)
  await assert.rejects(() => plugin.prepare("prepare"), /公开列表与刚刚保存的设置不一致/)
  assert.equal(plugin.batch, null)

  // Once CLI returns the updated list, prepare succeeds and clears expectedPublic.
  cliPublished = ["doc-1"]
  await plugin.prepare("prepare")
  assert.equal(plugin.batch.stage, "batch-2")
  assert.equal(plugin.expectedPublic.size, 0)
})

test("diff-stage prepare via stdin writes only changed files and apply enforces baseline and manifest checks", t => {
  const f = fixture(t)
  writeFileSync(join(f.site, "content/keep.md"), "---\ntitle: \"Keep\"\nsource: \"manual\"\n---\n\nkeep\n")
  rmSync(join(f.site, "content/old.md"))
  const snapshot = {
    workspace: f.workspace,
    docs: [{ id: "20261205170000-abc1234", title: "新游戏 Demo", hpath: "/已产出/新游戏 Demo", created: "20261205170000", updated: "20261205170000" }],
    attrs: { "20261205170000-abc1234": { "custom-publish": "true", "custom-type": "游戏", "custom-status": "Demo", "custom-date": "2026-12-05T17:00:00+08:00" } },
    kramdowns: { "20261205170000-abc1234": "测试正文" },
    roots: {},
    backlinks: {},
  }
  const prep = f.runJson("prepare", {}, { extra: ["--stdin"], input: JSON.stringify(snapshot) })
  assert.equal(prep.mode, "prepare")
  assert.equal(prep.changes.length, 1)
  assert.equal(prep.changes[0].action, "add")
  assert.ok(prep.manifestHash)

  // Tampering with manifest hash or repo content blocks apply.
  assert.throws(
    () => f.run("apply", {}, { extra: ["--stage", prep.stage, "--manifest-hash", "0000000000000000", "--stdin"], input: JSON.stringify({ published: prep.published }) }),
    /批次清单校验失败/,
  )
  writeFileSync(join(f.site, "content/keep.md"), "modified")
  assert.throws(
    () => f.run("apply", {}, { extra: ["--stage", prep.stage, "--manifest-hash", prep.manifestHash, "--stdin"], input: JSON.stringify({ published: prep.published }) }),
    /网站内容已变化/,
  )
  writeFileSync(join(f.site, "content/keep.md"), "---\ntitle: \"Keep\"\nsource: \"manual\"\n---\n\nkeep\n")

  const applied = f.runJson("apply", {}, { extra: ["--stage", prep.stage, "--manifest-hash", prep.manifestHash, "--stdin"], input: JSON.stringify({ published: prep.published }) })
  assert.equal(applied.applied, true)
  assert.equal(applied.count, 1)
  assert.match(readFileSync(join(f.site, "content", prep.changes[0].file), "utf8"), /新游戏 Demo/)

  // Second prepare with identical snapshot produces zero diff.
  const second = f.runJson("prepare", {}, { extra: ["--stdin"], input: JSON.stringify(snapshot) })
  assert.equal(second.changes.length, 0)
})

test("git publish status recovers pending commits, blocks unsafe commits, and checks revocation and fingerprint", t => {
  const f = fixture(t)
  const remote = join(f.stage, "..", "..", "remote-safe.git")
  const git = (...args) => execFileSync("git", ["-C", f.site, ...args], { encoding: "utf8", stdio: "pipe" }).trim()
  execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "pipe" })
  git("init", "-b", "main")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test User")
  writeFileSync(join(f.site, ".gitignore"), "node_modules\n")
  writeFileSync(join(f.site, "code.txt"), "v1")
  git("add", "."); git("commit", "-m", "init"); git("remote", "add", "origin", remote); git("push", "origin", "main")

  // Clean repo
  const clean = f.runJson("status")
  assert.equal(clean.state, "clean")
  assert.equal(clean.canPublish, false)

  // Add one SiYuan page and one manual page
  writeFileSync(join(f.site, "content/demo.md"), "---\ntitle: \"新 Demo\"\nsource: \"siyuan\"\nsiyuan-id: \"doc-demo\"\n---\n\nhi\n")
  writeFileSync(join(f.site, "content/games.md"), "---\ntitle: \"游戏\"\n---\n\nlist\n")
  const ready = f.runJson("status")
  assert.equal(ready.state, "ready")
  assert.equal(ready.canPublish, true)
  assert.equal(ready.worktree.pages.length, 2)
  assert.equal(ready.worktree.pages.find(p => p.file === "demo.md").source, "siyuan")
  assert.equal(ready.worktree.pages.find(p => p.file === "games.md").source, "manual")

  // Revoked permission blocks publish
  assert.throws(
    () => f.run("publish", {}, { extra: ["--fingerprint", ready.fingerprint, "--stdin"], input: JSON.stringify({ allowedSiyuanIds: [] }) }),
    /已取消公开许可/,
  )

  // Stale fingerprint blocks publish
  assert.throws(
    () => f.run("publish", {}, { extra: ["--fingerprint", "deadbeef", "--stdin"], input: JSON.stringify({ allowedSiyuanIds: ["doc-demo"] }) }),
    /在确认后已发生变化/,
  )

  // Simulate commit succeeded but push failed: commit content locally without pushing.
  git("add", "-A", "--", "content")
  git("commit", "-m", "content: publish from siyuan", "--", "content")
  const pendingPush = f.runJson("status")
  assert.equal(pendingPush.state, "push-pending")
  assert.equal(pendingPush.canPublish, true)
  assert.equal(pendingPush.ahead.count, 1)

  const headBefore = git("rev-parse", "HEAD")
  const retry = f.runJson("publish", {}, { extra: ["--fingerprint", pendingPush.fingerprint, "--stdin"], input: JSON.stringify({ allowedSiyuanIds: ["doc-demo"] }) })
  assert.equal(retry.published, true)
  assert.equal(retry.committed, false)
  assert.equal(git("rev-parse", "HEAD"), headBefore)
  assert.equal(execFileSync("git", ["-C", remote, "rev-parse", "main"], { encoding: "utf8" }).trim(), headBefore)

  // Unsafe ahead history: modify non-content file and even revert it in a second commit -> still blocked!
  writeFileSync(join(f.site, "code.txt"), "v2")
  git("add", "code.txt"); git("commit", "-m", "chore: touch code")
  writeFileSync(join(f.site, "code.txt"), "v1")
  git("add", "code.txt"); git("commit", "-m", "chore: revert code")
  writeFileSync(join(f.site, "content/demo.md"), "---\ntitle: \"新 Demo 2\"\nsource: \"siyuan\"\nsiyuan-id: \"doc-demo\"\n---\n\nhi2\n")
  const blocked = f.runJson("status")
  assert.equal(blocked.state, "blocked")
  assert.equal(blocked.canPublish, false)
  assert.throws(() => f.run("publish"), /非 content\/ 文件/)
})

test("plugin decouples publish button from batch memory and handles concurrent export/publish states", async () => {
  const asks = [], launches = []
  const module = { exports: {} }
  runInNewContext(readFileSync(join(repo, "siyuan-plugin/index.cjs"), "utf8"), {
    module,
    require: () => ({
      Plugin: class {},
      fetchPost: (url, _data, done) => {
        if (url === "/api/sqlite/flushTransaction") done({ code: 0, data: null })
        else throw Error("Unexpected API: " + url)
      },
    }),
  })
  const plugin = new module.exports()
  plugin.settings = { repo: "/repo", node: "node", root: "/tmp" }
  plugin.documents = [{ id: "doc-1", published: true }]
  plugin.pending = new Map()
  plugin.selected = new Set()
  const buttons = ["prepare", "preview", "apply", "publish"].map(action => ({ dataset: { action }, classList: { toggle() {} } }))
  plugin.dialog = { element: { querySelectorAll: s => s.startsWith("button") ? buttons : [], querySelector: () => null } }
  plugin.renderPublishStatus = () => { plugin.refreshButtons() }
  plugin.renderBatch = () => { plugin.refreshButtons() }
  plugin.status = () => {}
  plugin.notice = () => {}
  plugin.readCurrentPublishedIds = async () => ["doc-1"]

  const readyStatus = {
    state: "ready",
    canPublish: true,
    fingerprint: "fp-1",
    worktree: {
      pages: [
        { file: "2026/demo.md", title: "Demo", action: "add", source: "siyuan", siyuanId: "doc-1" },
        { file: "games.md", title: "游戏", action: "update", source: "manual" },
      ],
      resourceCount: 2,
      files: [{ file: "content/2026/demo.md", action: "add" }],
    },
    ahead: { count: 0, commits: [] },
  }
  const cleanStatus = { state: "clean", canPublish: false, fingerprint: "fp-2", worktree: { pages: [], resourceCount: 0, files: [] }, ahead: { count: 0, commits: [] } }

  // 1. Freshly opened panel with no batch, but Git has pending content -> publish enabled, apply disabled.
  plugin.batch = null
  plugin.publishStatus = readyStatus
  plugin.refreshButtons()
  assert.equal(buttons[2].disabled, true)
  assert.equal(buttons[3].disabled, false)

  // 2. Prepare found unexported changes AND local Git also has pending content -> both apply and publish enabled.
  plugin.batch = { mode: "prepare", pages: [{ id: "doc-1" }], changes: [{ file: "2026/new.md", action: "add" }] }
  plugin.refreshButtons()
  assert.equal(buttons[2].disabled, false)
  assert.equal(buttons[3].disabled, false)

  // 3. Publish confirmation warns about manual pages and unexported changes, then publishes cleanly.
  plugin.ask = async msg => { asks.push(msg); return true }
  plugin.launch = (mode, extra, opts) => {
    launches.push({ mode, extra, opts })
    return {
      child: {},
      promise: Promise.resolve(mode === "status" ? readyStatus : { published: true, commit: "abc1234", status: cleanStatus }),
    }
  }
  await plugin.publish()
  assert.match(asks[0], /仓库维护页面/)
  assert.match(asks[0], /未导出改动/)
  assert.equal(launches.some(item => item.mode === "publish" && item.extra.includes("fp-1")), true)
  assert.equal(plugin.publishStatus.state, "clean")
  assert.equal(buttons[3].disabled, true)

  // 4. Failed status refresh clears previous publish eligibility instead of leaving stale canPublish=true.
  plugin.publishStatus = readyStatus
  plugin.launch = () => ({ child: {}, promise: Promise.reject(new Error("git failed")) })
  await plugin.refreshPublishStatus()
  assert.equal(plugin.publishStatus, null)
  assert.equal(buttons[3].disabled, true)
})
