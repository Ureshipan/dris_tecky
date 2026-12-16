import { execFile, fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFile, mkdir, mkdtemp, writeFile, readdir, rename, rm, stat } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import serve from "serve-handler"
import { slugifyFilePath } from "@quartz-community/utils/path"

const config = JSON.parse(await readFile("quillbase.json"))
const origin = process.env.WIKI_SOURCE || "https://github.com/" + config.repository + ".git"
const engine = process.env.WIKI_ENGINE || (await readFile("engine", "utf8")).trim()
const root = path.resolve(process.env.WIKI_DATA || ".wiki", engine)
const checkout = await mkdtemp(path.join(tmpdir(), "quartz-"))
const run = promisify(execFile)
const git = async (...args) => (await run("git", args, {
  cwd: checkout, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
})).stdout
await mkdir(root, {recursive: true})
await git("init", "--quiet")
await git("check-ref-format", "--branch", config.branch)
if (!/^[\w-]+$/.test(config.root)) throw Error("Invalid content directory")
const ref = "refs/heads/" + config.branch
const location = id => path.join(root, id)
const marker = path.join(root, "current.json")
const releaseFile = "_release.json"
const json = async file => JSON.parse(await readFile(file, "utf8"))
let active, worker, checking = false, lastCheck = 0, failed, retryAfter = 0
let state = "starting"
const interval = Math.max(10000, Number(process.env.WIKI_POLL_MS) || 60000)

async function validate(dir) {
  const index = await json(path.join(dir, "static/contentIndex.json"))
  if (!index.index) throw Error("Missing public homepage")
  for (const name of ["index.html", "sitemap.xml", "index.xml"]) {
    if (!(await stat(path.join(dir, name))).size) throw Error("Empty " + name)
  }
  for (const slug of Object.keys(index)) {
    if (slug.split("/").includes("..") || !(await stat(path.join(dir, slug + ".html"))).isFile())
      throw Error("Invalid page: " + slug)
  }
}

async function restore() {
  try {
    const { id } = await json(marker)
    if (!/^[a-f0-9]{40}-[a-f0-9-]+$/.test(id)) throw Error("Invalid release id")
    await validate(location(id))
    active = { id, ...await json(path.join(location(id), releaseFile)) }
    state = "ready"
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Restore failed:", error.message)
  }
}

function render(directory, output) {
  return new Promise((resolve, reject) => {
    if (!worker?.connected) {
      worker = fork(new URL("renderer.mjs", import.meta.url), [], {
        execArgv: ["--max-old-space-size=1200"], env: { PATH: process.env.PATH, HOME: tmpdir() },
      })
      worker.on("error", err => console.error("Renderer:", err.message))
    }
    const child = worker
    const timeout = setTimeout(() => child.kill("SIGKILL"), 120000)
    const exit = () => {
      clearTimeout(timeout)
      child.off("message", complete)
      reject(Error("Renderer exited before completion"))
    }
    const complete = () => {
      clearTimeout(timeout)
      child.off("exit", exit)
      resolve()
    }
    child.once("exit", exit)
    child.once("message", complete)
    child.send({directory, output})
  })
}

async function prepare(sha) {
  // Check Git objects before checkout. No submodules, links or executable input.
  const entries = (await git("ls-tree", "-r", "-z", "-l", sha)).split("\0").filter(Boolean)
  const slugs = new Set()
  let bytes = 0
  for (const entry of entries) {
    const match = /^100644 blob [a-f0-9]+ +([0-9]+)\t(.+)$/u.exec(entry)
    if (!match || !match[2].startsWith(config.root + "/")) throw Error("Unexpected file")
    const file = match[2].slice(config.root.length + 1)
    if (file === ".gitkeep") continue
    if (file.split("/").some(part => part.startsWith(".")) || /[\\\x00-\x1f]/.test(file) ||
        !/\.(md|base|canvas|png|jpe?g|gif|webp|avif|svg|pdf|mp3|ogg|mp4|webm|wav)$/i.test(file))
      throw Error("Unsupported input: " + file)
    const slug = slugifyFilePath(file).normalize("NFC").toLowerCase()
    if (slugs.has(slug) || slug.split("/").includes("..")) throw Error("Ambiguous URL: " + file)
    slugs.add(slug)
    bytes += Number(match[1])
  }
  if (!slugs.has("index") || bytes > 512 * 1024 * 1024) throw Error("Missing index or too much data")
  await git("checkout", "--quiet", "--force", "--detach", sha)
}

async function cleanup() {
  const previous = []
  for (const id of await readdir(root)) {
    if (id === active?.id || !/^[a-f0-9]{40}-[a-f0-9-]+$/.test(id)) continue
    previous.push({ id, mtime: (await stat(location(id))).mtimeMs })
  }
  // Old requests and open tabs can still reference the last few releases.
  for (const item of previous.sort((a,b) => b.mtime - a.mtime).slice(3)) {
    if (Date.now() - item.mtime > 60000) await rm(location(item.id), { recursive: true, force: true })
  }
}

async function check() {
  if (checking || Date.now() < retryAfter || Date.now() - lastCheck < 4000) return
  checking = true
  lastCheck = Date.now()
  let pending, target
  try {
    state = "checking"
    target = (await git("ls-remote", "--refs", origin, ref)).split("\t")[0]
    if (!/^[a-f0-9]{40}$/.test(target)) throw Error("Branch is missing")
    if (target === active?.sha) {
      state = "ready"
      failed = undefined
      return
    }
    state = "publishing"
    await git("fetch", "--quiet", "--no-tags", "--depth=100", origin, ref)
    target = (await git("rev-parse", "FETCH_HEAD")).trim()
    const started = Date.now()
    const id = target + "-" + randomUUID()
    pending = location(id)
    await prepare(target)
    await render(path.join(checkout, config.root), pending)
    await validate(pending)
    // A newer push can arrive while Quartz is running.
    const tip = (await git("ls-remote", "--refs", origin, ref)).split("\t")[0]
    if (tip !== target) {
      lastCheck = 0
      setTimeout(check, 50)
      return
    }
    const release = {sha: target, published: new Date().toISOString()}
    await writeFile(path.join(pending, releaseFile), JSON.stringify(release))
    const next = marker + "." + randomUUID()
    await writeFile(next, JSON.stringify({id}))
    await rename(next, marker)
    active = {id, ...release}
    pending = undefined
    failed = undefined
    state = "ready"
    console.log("Published", target, Date.now() - started, "ms")
    await cleanup().catch(e => console.warn("Cleanup:", e.message))
  } catch (error) {
    console.error("Update failed:", error.message)
    state = "failed"
    failed = target
    retryAfter = Date.now() + 30000
    worker?.kill()
    worker = undefined
  } finally {
    checking = false
    if (pending) await rm(pending, {recursive:true, force:true}).catch(console.error)
  }
}

await restore()
const server = createServer(async (req, res) => {
  const snapshot = active
  const url = req.url.split("?")[0]
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Cache-Control", "no-cache")
  if (!["GET", "HEAD"].includes(req.method)) return res.writeHead(405).end()
  if (url === "/readyz") return res.writeHead(snapshot ? 200 : 503).end(snapshot ? "ready" : "starting")
  if (url === "/" + releaseFile) {
    // A client waiting for publication can shorten the normal background interval.
    void check()
    return res.writeHead(200, {"Content-Type":"application/json","Cache-Control":"no-store"})
      .end(JSON.stringify({sha:snapshot?.sha,published:snapshot?.published,state,failed}))
  }
  if (!snapshot) return res.writeHead(503).end("Starting")
  try {
    if (url.toLowerCase().endsWith(".svg")) res.setHeader("Content-Security-Policy","sandbox; default-src 'none'; style-src 'unsafe-inline'")
    await serve(req,res,{ public: location(snapshot.id), directoryListing:false, symlinks:false })
  } catch {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})
server.listen(Number(process.env.PORT || 8080), process.env.WIKI_HOST || "0.0.0.0", () => console.log("Listening", server.address().port))
void check()
setInterval(check, interval)
for (const signal of ["SIGINT","SIGTERM"]) process.on(signal, () => {
  worker?.kill()
  server.close(async () => {
    await rm(checkout, {recursive:true, force:true})
    process.exit()
  })
})
