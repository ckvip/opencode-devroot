// @ts-nocheck
/**
 * DevRoot — keep software and test environments downloaded by OpenCode
 * inside one directory.
 *
 * - Shell hook: every shell command OpenCode runs gets PATH and package
 *   manager / toolchain environment variables pointing inside the root.
 * - Tools: devroot_status, devroot_install, devroot_remove,
 *   devroot_env_create, devroot_env_run.
 *
 * Options (in the plugins entry):
 *   root:          absolute directory used as the single root (default ~/.opencode-devroot)
 *   redirectTemp:  point TMP/TEMP/TMPDIR at <root>/tmp (default true)
 *   xdg:           point XDG_DATA_HOME/XDG_CACHE_HOME/XDG_STATE_HOME inside root (default true)
 *   injectInstructions: add a short note to the model instructions (default true)
 *   extraEnv:      extra environment variables, "${DEVROOT}" is replaced with root
 */
import { Plugin } from "@opencode/plugin"
import { DevrootRpc } from "./rpc.ts"
import { createHash } from "node:crypto"
import { createWriteStream, existsSync, readFileSync } from "node:fs"
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { spawn } from "node:child_process"

const VERSION = "0.1.0"
const IS_WIN = process.platform === "win32"
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function expandRootPath(raw: string): string {
  let expanded = raw
  if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(1))
  }
  return path.resolve(expanded)
}

function resolveRoot(options: Record<string, unknown>, stored?: unknown): string {
  const fromStore = typeof stored === "string" ? stored.trim() : ""
  const fromOption = typeof options.root === "string" ? options.root.trim() : ""
  const raw = fromStore || fromOption || process.env.OPENCODE_DEVROOT || path.join(os.homedir(), ".opencode-devroot")
  return expandRootPath(raw)
}

function normalizeRootInput(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("目录不能为空")
  const text = raw.trim().replace(/^"(.*)"$/, "$1").trim()
  const isTilde = text === "~" || text.startsWith("~/") || text.startsWith("~\\")
  if (!isTilde && !path.isAbsolute(text)) throw new Error("请输入绝对路径，例如 D:\\OpenCodeDev")
  return expandRootPath(text)
}

// The chosen directory is saved in a small settings file shared by every plugin
// instance (every project/location), so changing it in Settings applies to all
// existing and future sessions immediately.
function settingsFile(): string {
  if (process.env.OPENCODE_DEVROOT_SETTINGS) return path.resolve(process.env.OPENCODE_DEVROOT_SETTINGS)
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "devroot", "settings.json")
}

function readSavedRoot(): string {
  try {
    const parsed = JSON.parse(readFileSync(settingsFile(), "utf8"))
    return typeof parsed?.root === "string" ? parsed.root.trim() : ""
  } catch {
    return ""
  }
}

async function saveRootSetting(value: string) {
  const file = settingsFile()
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify({ root: value }, null, 2) + "\n", "utf8")
}

function layout(root: string) {
  const r = (...parts: string[]) => path.join(root, ...parts)
  return {
    root,
    bin: r("bin"),
    tools: r("tools"),
    envs: r("envs"),
    cache: r("cache"),
    downloads: r("downloads"),
    tmp: r("tmp"),
    xdgData: r("xdg", "data"),
    xdgCache: r("xdg", "cache"),
    xdgState: r("xdg", "state"),
    registryFile: r("registry.json"),
  }
}

async function ensureLayout(root: string) {
  const l = layout(root)
  for (const dir of [l.root, l.bin, l.tools, l.envs, l.cache, l.downloads, l.tmp, l.xdgData, l.xdgCache, l.xdgState]) {
    await mkdir(dir, { recursive: true })
  }
  return l
}

// ---------------------------------------------------------------- environment

function setPathKey(env: Record<string, string | undefined>, additions: string[]) {
  const keys = Object.keys(env).filter((k) => k.toUpperCase() === "PATH")
  const key = keys[0] ?? "PATH"
  const current = String(env[key] ?? "").split(path.delimiter).filter(Boolean)
  const merged: string[] = []
  const seen = new Set<string>()
  for (const p of [...additions, ...current]) {
    if (!p) continue
    const norm = IS_WIN ? p.toLowerCase() : p
    if (seen.has(norm)) continue
    seen.add(norm)
    merged.push(p)
  }
  for (const k of keys) if (k !== key) delete env[k]
  env[key] = merged.join(path.delimiter)
}

function applyDevrootEnv(
  env: Record<string, string | undefined>,
  root: string,
  options: Record<string, unknown>,
) {
  const l = layout(root)
  const set = (key: string, value: string) => {
    env[key] = value
  }

  set("OPENCODE_DEVROOT", root)
  set("DEVROOT", root)
  set("DEVROOT_BIN", l.bin)

  // Node.js package managers
  const nodeGlobal = path.join(l.tools, "node-global")
  set("NPM_CONFIG_PREFIX", nodeGlobal)
  set("npm_config_prefix", nodeGlobal)
  const npmCache = path.join(l.cache, "npm")
  set("NPM_CONFIG_CACHE", npmCache)
  set("npm_config_cache", npmCache)
  set("PNPM_HOME", path.join(l.tools, "pnpm"))
  set("PNPM_STORE_DIR", path.join(l.cache, "pnpm-store"))
  set("YARN_CACHE_FOLDER", path.join(l.cache, "yarn"))
  set("YARN_GLOBAL_FOLDER", path.join(l.tools, "yarn-global"))
  const bunDir = path.join(l.tools, "bun")
  set("BUN_INSTALL", bunDir)
  set("BUN_INSTALL_CACHE_DIR", path.join(l.cache, "bun"))

  // Python
  set("PIP_CACHE_DIR", path.join(l.cache, "pip"))
  set("PIPX_HOME", path.join(l.tools, "pipx"))
  set("PIPX_BIN_DIR", l.bin)
  set("PYTHONUSERBASE", path.join(l.tools, "python-user"))
  set("UV_CACHE_DIR", path.join(l.cache, "uv"))
  set("UV_TOOL_DIR", path.join(l.tools, "uv"))
  set("UV_TOOL_BIN_DIR", l.bin)
  set("UV_PYTHON_INSTALL_DIR", path.join(l.tools, "python"))
  set("UV_PYTHON_BIN_DIR", l.bin)
  set("CONDA_ENVS_PATH", path.join(l.envs, "conda"))
  set("CONDA_PKGS_DIRS", path.join(l.cache, "conda"))

  // Rust / Go
  set("CARGO_HOME", path.join(l.tools, "cargo"))
  set("RUSTUP_HOME", path.join(l.tools, "rustup"))
  const goPath = path.join(l.tools, "go")
  set("GOPATH", goPath)
  set("GOMODCACHE", path.join(l.cache, "go-mod"))
  set("GOCACHE", path.join(l.cache, "go-build"))
  set("GOBIN", l.bin)

  // Java / JVM
  set("GRADLE_USER_HOME", path.join(l.cache, "gradle"))
  set("COURSIER_CACHE", path.join(l.cache, "coursier"))
  const mavenRepo = path.join(l.cache, "maven-repo")
  const mavenOpt = `-Dmaven.repo.local=${/\s/.test(mavenRepo) ? `"${mavenRepo}"` : mavenRepo}`
  const existingMavenOpts = env.MAVEN_OPTS ? String(env.MAVEN_OPTS) : ""
  if (!existingMavenOpts.includes("-Dmaven.repo.local=")) {
    set("MAVEN_OPTS", `${existingMavenOpts} ${mavenOpt}`.trim())
  }

  // Ruby / PHP / .NET / Deno / version managers
  set("GEM_HOME", path.join(l.tools, "ruby-gems"))
  set("COMPOSER_HOME", path.join(l.cache, "composer"))
  set("COMPOSER_CACHE_DIR", path.join(l.cache, "composer-cache"))
  set("NUGET_PACKAGES", path.join(l.cache, "nuget"))
  set("DOTNET_CLI_HOME", path.join(l.tools, "dotnet-home"))
  set("DOTNET_INSTALL_DIR", path.join(l.tools, "dotnet"))
  set("DENO_DIR", path.join(l.cache, "deno"))
  set("DENO_INSTALL", path.join(l.tools, "deno"))
  set("MISE_DATA_DIR", path.join(l.tools, "mise"))
  set("MISE_CACHE_DIR", path.join(l.cache, "mise"))
  set("ASDF_DATA_DIR", path.join(l.tools, "asdf"))

  if (options.xdg !== false) {
    set("XDG_DATA_HOME", l.xdgData)
    set("XDG_CACHE_HOME", l.xdgCache)
    set("XDG_STATE_HOME", l.xdgState)
  }
  if (options.redirectTemp !== false) {
    set("TMP", l.tmp)
    set("TEMP", l.tmp)
    set("TMPDIR", l.tmp)
  }
  if (options.extraEnv && typeof options.extraEnv === "object") {
    for (const [key, value] of Object.entries(options.extraEnv as Record<string, unknown>)) {
      if (typeof value !== "string") continue
      env[key] = value.replaceAll("${DEVROOT}", root).replaceAll("${ROOT}", root)
    }
  }

  setPathKey(env, [
    l.bin,
    nodeGlobal,
    path.join(nodeGlobal, "bin"),
    path.join(l.tools, "pnpm"),
    path.join(l.tools, "pnpm", "bin"),
    bunDir,
    path.join(bunDir, "bin"),
    path.join(l.tools, "cargo", "bin"),
    path.join(goPath, "bin"),
    path.join(l.tools, "mise", "shims"),
    path.join(l.tools, "dotnet"),
    path.join(l.tools, "deno"),
    path.join(l.tools, "deno", "bin"),
    path.join(l.tools, "python-user", "bin"),
    path.join(l.tools, "python-user", "Scripts"),
    path.join(l.tools, "ruby-gems", "bin"),
  ])
}

// ---------------------------------------------------------------- registry

function emptyRegistry() {
  return { version: 1, tools: {}, envs: {} }
}

async function readRegistry(root: string) {
  try {
    const raw = await readFile(layout(root).registryFile, "utf8")
    const parsed = JSON.parse(raw)
    return { version: 1, tools: parsed.tools ?? {}, envs: parsed.envs ?? {} }
  } catch {
    return emptyRegistry()
  }
}

let registryChain: Promise<unknown> = Promise.resolve()
function withRegistry(root: string, fn: (reg: any) => Promise<any> | any): Promise<any> {
  const run = registryChain.then(async () => {
    const reg = await readRegistry(root)
    const result = await fn(reg)
    await writeFile(layout(root).registryFile, JSON.stringify(reg, null, 2) + "\n", "utf8")
    return result
  })
  registryChain = run.catch(() => {})
  return run
}

// ---------------------------------------------------------------- processes

function runProcess(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string
    env?: Record<string, string | undefined>
    shell?: boolean | string
    timeoutMs?: number
    signal?: AbortSignal
  } = {},
): Promise<{ code: number; signal: string | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    let child: any
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        shell: opts.shell,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (err) {
      reject(err)
      return
    }
    let stdout = ""
    let stderr = ""
    let settled = false
    let timedOut = false
    let aborted = false
    let timer: any = null
    const clipBuffer = (s: string) => (s.length > 200_000 ? s.slice(-100_000) : s)
    child.stdout?.on("data", (d: any) => (stdout = clipBuffer(stdout + String(d))))
    child.stderr?.on("data", (d: any) => (stderr = clipBuffer(stderr + String(d))))

    const kill = () => {
      try {
        child.kill()
      } catch {}
    }
    const onAbort = () => {
      aborted = true
      kill()
    }
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
    }
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        stderr += `\n[timed out after ${opts.timeoutMs}ms]`
        kill()
      }, opts.timeoutMs)
      if (timer.unref) timer.unref()
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }
    child.on("error", (err: any) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })
    child.on("close", (code: number | null, sig: string | null) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code: code ?? -1, signal: sig ?? null, stdout, stderr, timedOut, aborted })
    })
  })
}

async function runChecked(cmd: string, args: string[], opts: any = {}) {
  const res = await runProcess(cmd, args, opts)
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || "").trim()
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.code})${detail ? `: ${detail.slice(-2000)}` : ""}`)
  }
  return res
}

function progress(context: any, status: string) {
  try {
    const p = context?.progress?.({ status })
    if (p && typeof p.catch === "function") p.catch(() => {})
  } catch {}
}

// ---------------------------------------------------------------- download / extract

async function downloadFile(url: string, dest: string, signal?: AbortSignal) {
  const res = await fetch(url, {
    signal,
    redirect: "follow",
    headers: { "user-agent": `opencode-devroot/${VERSION}` },
  })
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} ${res.statusText}`)
  if (!res.body) throw new Error("Download failed: response has no body")
  const reader = res.body.getReader()
  const out = createWriteStream(dest)
  const hash = createHash("sha256")
  let bytes = 0
  let streamError: any = null
  out.on("error", (err: any) => (streamError = err))
  try {
    for (;;) {
      if (signal?.aborted) throw new Error("Aborted")
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const buf = Buffer.from(value)
      hash.update(buf)
      bytes += buf.length
      if (streamError) throw streamError
      if (!out.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          out.once("drain", () => resolve())
          out.once("error", reject)
        })
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.once("error", reject)
      out.end(() => resolve())
    })
  } catch (err) {
    try {
      out.destroy()
    } catch {}
    await rm(dest, { force: true }).catch(() => {})
    throw err
  }
  return { sha256: hash.digest("hex"), bytes }
}

function safeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() || ""
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_")
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "download.bin"
}

function detectArchive(kind: string | undefined, filename: string): string {
  const k = (kind || "auto").toLowerCase()
  if (k === "auto") {
    const n = filename.toLowerCase()
    if (n.endsWith(".zip")) return "zip"
    if (n.endsWith(".tar.gz") || n.endsWith(".tgz")) return "tar.gz"
    if (n.endsWith(".tar.xz") || n.endsWith(".txz")) return "tar.xz"
    if (n.endsWith(".tar.bz2") || n.endsWith(".tbz2") || n.endsWith(".tbz")) return "tar.bz2"
    if (n.endsWith(".tar")) return "tar"
    return "file"
  }
  if (["zip", "tar.gz", "tgz", "tar.xz", "txz", "tar.bz2", "tbz2", "tar", "file", "none"].includes(k)) {
    return k === "none" ? "file" : k
  }
  throw new Error(`Unsupported archive type "${kind}". Use auto, zip, tar.gz, tar.xz, tar.bz2, tar, or file.`)
}

async function extractArchive(archivePath: string, dest: string, kind: string, signal?: AbortSignal) {
  await mkdir(dest, { recursive: true })
  if (kind === "zip") {
    if (IS_WIN || process.platform === "darwin") {
      await runChecked("tar", ["-xf", archivePath, "-C", dest], { signal })
    } else {
      try {
        await runChecked("unzip", ["-o", "-q", archivePath, "-d", dest], { signal })
      } catch (err) {
        await runChecked("tar", ["-xf", archivePath, "-C", dest], { signal })
      }
    }
  } else {
    await runChecked("tar", ["-xf", archivePath, "-C", dest], { signal })
  }
}

// ---------------------------------------------------------------- shims

function isExecutableName(name: string): boolean {
  const lower = name.toLowerCase()
  if (IS_WIN) return [".exe", ".cmd", ".bat", ".com"].some((ext) => lower.endsWith(ext))
  return !path.extname(name)
}

function extPriority(name: string): number {
  const lower = name.toLowerCase()
  if (lower.endsWith(".exe")) return 0
  if (lower.endsWith(".cmd")) return 1
  if (lower.endsWith(".bat")) return 2
  if (lower.endsWith(".com")) return 3
  return 4
}

async function createShims(toolDir: string, binDir: string, binList: string[] | undefined) {
  const candidates: { target: string; stem: string }[] = []
  const pushCandidate = (target: string) => {
    let stem = path.basename(target)
    if (IS_WIN) stem = stem.replace(/\.(exe|cmd|bat|com)$/i, "")
    if (!stem) return
    candidates.push({ target, stem })
  }

  if (binList && binList.length > 0) {
    for (const rel of binList) {
      if (typeof rel !== "string" || !rel.trim()) continue
      const target = path.resolve(toolDir, rel)
      if (!(target === toolDir || target.startsWith(toolDir + path.sep))) {
        throw new Error(`bin entry escapes the tool directory: ${rel}`)
      }
      const st = await stat(target).catch(() => null)
      if (!st || !st.isFile()) throw new Error(`bin entry not found in tool: ${rel}`)
      pushCandidate(target)
    }
  } else {
    const top = await readdir(toolDir, { withFileTypes: true }).catch(() => [])
    for (const entry of top) {
      if (entry.isFile() && isExecutableName(entry.name)) pushCandidate(path.join(toolDir, entry.name))
    }
    const subBin = path.join(toolDir, "bin")
    const sub = await readdir(subBin, { withFileTypes: true }).catch(() => [])
    for (const entry of sub) {
      if (entry.isFile() && isExecutableName(entry.name)) pushCandidate(path.join(subBin, entry.name))
    }
  }

  candidates.sort((a, b) => extPriority(path.basename(a.target)) - extPriority(path.basename(b.target)))
  const seenStems = new Set<string>()
  const created: { name: string; shim: string; target: string }[] = []
  await mkdir(binDir, { recursive: true })

  for (const { target, stem } of candidates) {
    const key = IS_WIN ? stem.toLowerCase() : stem
    if (seenStems.has(key)) continue
    seenStems.add(key)
    if (IS_WIN) {
      const shimPath = path.join(binDir, `${stem}.cmd`)
      const lower = target.toLowerCase()
      const body =
        lower.endsWith(".cmd") || lower.endsWith(".bat")
          ? `@echo off\r\ncall "${target}" %*\r\n`
          : `@echo off\r\n"${target}" %*\r\n`
      await writeFile(shimPath, body, "utf8")
      created.push({ name: stem, shim: shimPath, target })
    } else {
      const shimPath = path.join(binDir, stem)
      await rm(shimPath, { force: true })
      try {
        await symlink(target, shimPath)
      } catch {
        await writeFile(shimPath, `#!/bin/sh\nexec "${target.replaceAll('"', '\\"')}" "$@"\n`, "utf8")
      }
      await chmod(shimPath, 0o755).catch(() => {})
      created.push({ name: stem, shim: shimPath, target })
    }
  }
  return created
}

// ---------------------------------------------------------------- install

function validateSlug(name: unknown, label: string): string {
  if (typeof name !== "string" || !SLUG_RE.test(name.trim())) {
    throw new Error(`${label} must match ${SLUG_RE.source} (letters, digits, . _ -)`)
  }
  return name.trim()
}

async function installTool(
  root: string,
  args: {
    name: string
    url: string
    version?: string
    sha256?: string
    archive?: string
    bin?: string[]
  },
  context: any,
) {
  const name = validateSlug(args.name, "name")
  let url: URL
  try {
    url = new URL(args.url)
  } catch {
    throw new Error(`Invalid url: ${args.url}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http(s) URLs are supported")
  }

  const l = await ensureLayout(root)
  const filename = safeFilename(decodeURIComponent(url.pathname.split("/").pop() || "") || `${name}.bin`)
  const kind = detectArchive(args.archive, filename)
  const archivePath = path.join(l.downloads, `${name}-${filename}`)
  const toolDir = path.join(l.tools, name)
  const stamp = Date.now()
  const staging = path.join(l.tmp, `${name}-extract-${stamp}`)
  const backup = path.join(l.tmp, `${name}-old-${stamp}`)

  progress(context, `Downloading ${filename}`)
  const dl = await downloadFile(args.url, archivePath, context?.signal)
  if (args.sha256) {
    const expected = String(args.sha256).trim().toLowerCase().replace(/^sha256:/, "")
    if (expected !== dl.sha256) {
      await rm(archivePath, { force: true }).catch(() => {})
      throw new Error(`sha256 mismatch for ${filename}: expected ${expected}, got ${dl.sha256}`)
    }
  }

  let movedOld = false
  let installed = false
  let createdShims: { name: string; shim: string; target: string }[] = []
  try {
    progress(context, `Extracting ${filename}`)
    let payload: string
    if (kind === "file") {
      await mkdir(staging, { recursive: true })
      const targetFile = path.join(staging, filename)
      await copyFile(archivePath, targetFile)
      if (!IS_WIN) await chmod(targetFile, 0o755).catch(() => {})
      payload = staging
      if (!args.bin || args.bin.length === 0) {
        args.bin = [filename]
      }
    } else {
      await extractArchive(archivePath, staging, kind, context?.signal)
      const entries = await readdir(staging, { withFileTypes: true })
      if (entries.length === 1 && entries[0].isDirectory()) {
        payload = path.join(staging, entries[0].name)
      } else {
        payload = staging
      }
    }

    progress(context, `Installing ${name}`)
    if (existsSync(toolDir)) {
      await rename(toolDir, backup)
      movedOld = true
    }
    await rename(payload, toolDir)
    installed = true
    if (payload !== staging) await rm(staging, { recursive: true, force: true }).catch(() => {})

    createdShims = await createShims(toolDir, l.bin, args.bin)
    const record = {
      name,
      version: args.version ?? null,
      url: args.url,
      archive: archivePath,
      archiveType: kind,
      sha256: dl.sha256,
      bytes: dl.bytes,
      dir: toolDir,
      shims: createdShims,
      installedAt: new Date().toISOString(),
    }
    await withRegistry(root, (reg) => {
      reg.tools[name] = record
    })
    if (movedOld) await rm(backup, { recursive: true, force: true }).catch(() => {})

    const lines = [
      `Installed "${name}"${args.version ? ` ${args.version}` : ""} into DevRoot.`,
      `tool dir: ${toolDir}`,
      `archive:  ${archivePath} (${dl.bytes} bytes, sha256 ${dl.sha256})`,
      createdShims.length
        ? `shims in ${l.bin}: ${createdShims.map((s) => `"${s.name}" -> ${s.target}`).join("; ")}`
        : `no executables detected for shims; add them under ${l.bin} or pass "bin" with relative paths.`,
      `The new shell commands started by OpenCode already have ${l.bin} on PATH.`,
    ]
    return { content: lines.join("\n") }
  } catch (err) {
    if (installed) await rm(toolDir, { recursive: true, force: true }).catch(() => {})
    if (movedOld && existsSync(backup)) await rename(backup, toolDir).catch(() => {})
    await rm(staging, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

// ---------------------------------------------------------------- environments

async function createEnv(
  root: string,
  args: { name: string; kind?: string; python?: string; force?: boolean },
  context: any,
) {
  const name = validateSlug(args.name, "name")
  const kind = (args.kind || "plain").toLowerCase()
  if (!["plain", "python", "node", "bun"].includes(kind)) {
    throw new Error('kind must be one of "plain", "python", "node", "bun"')
  }
  const l = await ensureLayout(root)
  const envDir = path.join(l.envs, name)
  if (existsSync(envDir)) {
    if (!args.force) throw new Error(`Environment "${name}" already exists at ${envDir}. Pass force: true to recreate it.`)
    await rm(envDir, { recursive: true, force: true })
  }
  await mkdir(envDir, { recursive: true })

  const record: any = { name, kind, dir: envDir, createdAt: new Date().toISOString() }
  try {
    if (kind === "python") {
      const venvDir = path.join(envDir, ".venv")
      progress(context, `Creating Python virtual environment for ${name}`)
      const attempts = args.python
        ? [[args.python, ["-m", "venv", venvDir]]]
        : [
            ["python", ["-m", "venv", venvDir]],
            ["py", ["-3", "-m", "venv", venvDir]],
          ]
      let lastError: any = null
      let ok = false
      for (const [cmd, cmdArgs] of attempts as [string, string[]][]) {
        try {
          const res = await runProcess(cmd, cmdArgs, { signal: context?.signal, timeoutMs: 180_000 })
          if (res.code === 0) {
            ok = true
            break
          }
          lastError = new Error((res.stderr || res.stdout || "").trim() || `${cmd} exited with ${res.code}`)
        } catch (err) {
          lastError = err
        }
      }
      if (!ok) {
        throw new Error(
          `Could not create a Python venv (${message(lastError)}). Install Python first or pass python: "path/to/python.exe".`,
        )
      }
      record.venv = ".venv"
    } else if (kind === "node" || kind === "bun") {
      const pkgFile = path.join(envDir, "package.json")
      await writeFile(
        pkgFile,
        JSON.stringify(
          {
            name: `devroot-env-${name}`.toLowerCase(),
            version: "0.0.0",
            private: true,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      )
    }
  } catch (err) {
    await rm(envDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }

  await withRegistry(root, (reg) => {
    reg.envs[name] = record
  })

  const lines = [
    `Created DevRoot test environment "${name}" (${kind}).`,
    `env dir: ${envDir}`,
    record.venv ? `python venv: ${path.join(envDir, record.venv)}` : "",
    `Run commands inside it with devroot_env_run (name "${name}").`,
  ].filter(Boolean)
  return { content: lines.join("\n") }
}

async function runEnv(
  root: string,
  workspace: string,
  options: Record<string, unknown>,
  args: { name: string; command: string; cwd?: string; timeoutMs?: number },
  context: any,
) {
  const name = validateSlug(args.name, "name")
  const command = typeof args.command === "string" ? args.command.trim() : ""
  if (!command) throw new Error("command is required")
  const reg = await readRegistry(root)
  const record = reg.envs[name]
  if (!record) throw new Error(`Test environment "${name}" does not exist. Create it with devroot_env_create first.`)

  const envDir = record.dir || path.join(layout(root).envs, name)
  const env: Record<string, string | undefined> = { ...process.env }
  applyDevrootEnv(env, root, options)
  env.DEVROOT_ENV = envDir
  env.DEVROOT_ENV_NAME = name

  if (record.kind === "python" && record.venv) {
    const venvDir = path.join(envDir, record.venv)
    env.VIRTUAL_ENV = venvDir
    setPathKey(env, [IS_WIN ? path.join(venvDir, "Scripts") : path.join(venvDir, "bin")])
  } else if (record.kind === "node" || record.kind === "bun") {
    setPathKey(env, [path.join(envDir, "node_modules", ".bin")])
  }

  let cwd = envDir
  if (args.cwd === "workspace") cwd = workspace
  else if (args.cwd && args.cwd !== "env") {
    cwd = path.isAbsolute(args.cwd) ? args.cwd : path.resolve(workspace, args.cwd)
  }
  const st = await stat(cwd).catch(() => null)
  if (!st || !st.isDirectory()) throw new Error(`Working directory does not exist: ${cwd}`)

  const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 300_000) || 300_000, 1000), 3_600_000)
  progress(context, `Running in ${name}`)
  const res = await runProcess(command, [], {
    cwd,
    env,
    shell: true,
    timeoutMs,
    signal: context?.signal,
  })

  const clip = (s: string, max = 20_000) => (s.length > max ? `...[truncated]\n${s.slice(-max)}` : s)
  const lines = [
    `exit_code: ${res.code}${res.timedOut ? " (timed out)" : ""}${res.aborted ? " (aborted)" : ""}`,
    `env: ${name} (${record.kind}) at ${envDir}`,
    `cwd: ${cwd}`,
  ]
  const out = res.stdout.trim()
  const errOut = res.stderr.trim()
  if (out) lines.push(`stdout:\n${clip(out)}`)
  if (errOut) lines.push(`stderr:\n${clip(errOut)}`)
  if (!out && !errOut) lines.push("(no output)")
  return { content: lines.join("\n") }
}

// ---------------------------------------------------------------- status / remove

async function statusText(root: string, options: Record<string, unknown>) {
  const l = layout(root)
  const reg = await readRegistry(root)
  const tools = Object.values(reg.tools) as any[]
  const envs = Object.values(reg.envs) as any[]
  const lines: string[] = []
  lines.push(`DevRoot central directory: ${root}`)
  lines.push(`exists: ${existsSync(root)}`)
  lines.push(
    `layout: bin/ tools/ envs/ cache/ downloads/ tmp/ xdg/{data,cache,state} (registry: ${l.registryFile})`,
  )
  lines.push("")
  lines.push("Applied to every OpenCode shell command:")
  lines.push(`- PATH prepended with ${l.bin} and standard tool bin dirs under tools/ and cache/`)
  lines.push(
    "- env: OPENCODE_DEVROOT, DEVROOT, DEVROOT_BIN, NPM_CONFIG_PREFIX, NPM_CONFIG_CACHE, PNPM_HOME, YARN_CACHE_FOLDER, BUN_INSTALL, PIP_CACHE_DIR, PIPX_HOME, UV_CACHE_DIR, UV_TOOL_DIR, UV_PYTHON_INSTALL_DIR, PYTHONUSERBASE, CARGO_HOME, RUSTUP_HOME, GOPATH, GOMODCACHE, GOCACHE, GOBIN, GRADLE_USER_HOME, MAVEN_OPTS, GEM_HOME, COMPOSER_HOME, NUGET_PACKAGES, DOTNET_CLI_HOME, DENO_DIR, MISE_DATA_DIR, ASDF_DATA_DIR, CONDA_ENVS_PATH, CONDA_PKGS_DIRS",
  )
  if (options.xdg !== false) lines.push(`- XDG_DATA_HOME=${l.xdgData}, XDG_CACHE_HOME=${l.xdgCache}, XDG_STATE_HOME=${l.xdgState}`)
  if (options.redirectTemp !== false) lines.push(`- TMP/TEMP/TMPDIR=${l.tmp}`)
  lines.push("")
  lines.push(`Installed tools (${tools.length}):`)
  if (tools.length === 0) lines.push("- (none)")
  for (const t of tools) {
    const shims = Array.isArray(t.shims) && t.shims.length ? t.shims.map((s: any) => s.name).join(", ") : "none"
    lines.push(
      `- ${t.name}${t.version ? ` ${t.version}` : ""} -> ${t.dir} (shims: ${shims}; archive: ${t.archive}; installed: ${t.installedAt})`,
    )
  }
  lines.push("")
  lines.push(`Test environments (${envs.length}):`)
  if (envs.length === 0) lines.push("- (none)")
  for (const e of envs) {
    lines.push(`- ${e.name} (${e.kind}) -> ${e.dir}${e.venv ? ` (venv: ${e.venv})` : ""} (created: ${e.createdAt})`)
  }
  lines.push("")
  lines.push("Tools: devroot_install, devroot_remove, devroot_env_create, devroot_env_run, devroot_status")
  return lines.join("\n")
}

async function removeEntry(root: string, args: { kind: string; name: string }) {
  const name = validateSlug(args.name, "name")
  const kind = args.kind === "env" ? "env" : args.kind === "tool" ? "tool" : null
  if (!kind) throw new Error('kind must be "tool" or "env"')
  const l = layout(root)
  const reg = await readRegistry(root)
  const parent = kind === "tool" ? l.tools : l.envs
  const dir = path.join(parent, name)
  if (path.dirname(dir) !== parent) throw new Error("Invalid name")
  const record = kind === "tool" ? reg.tools[name] : reg.envs[name]
  const existed = existsSync(dir)
  if (!record && !existed) throw new Error(`${kind} "${name}" is not registered and its directory does not exist`)
  if (existed) await rm(dir, { recursive: true, force: true })
  if (kind === "tool" && record && Array.isArray(record.shims)) {
    for (const shim of record.shims) {
      if (shim?.shim && path.dirname(shim.shim) === l.bin) {
        await rm(shim.shim, { force: true }).catch(() => {})
      }
    }
  }
  await withRegistry(root, (r) => {
    if (kind === "tool") delete r.tools[name]
    else delete r.envs[name]
  })
  return { content: `Removed ${kind} "${name}" from DevRoot (${dir}).` }
}

// ---------------------------------------------------------------- plugin

export default Plugin.define({
  id: "devroot",
  async setup(ctx) {
    const options = ((ctx.options ?? {}) as Record<string, unknown>) || {}
    const defaultRoot = resolveRoot(options)
    // `currentRoot()` reads the shared settings file, so a directory chosen in
    // Settings applies to every location's plugin instance and existing sessions.
    const currentRoot = () => resolveRoot(options, readSavedRoot())
    // Older builds stored the setting in plugin storage; it is superseded by the shared file.
    await ctx.storage.remove("root").catch(() => {})
    await ensureLayout(currentRoot())

    // 1) Every shell command OpenCode starts gets the DevRoot environment.
    await ctx.shell.hook("create.before", (event) => {
      applyDevrootEnv(event.env, currentRoot(), options)
    })

    // 2) Tell the model about the central directory.
    if (options.injectInstructions !== false) {
      const buildNote = () => {
        const root = currentRoot()
        return `[DevRoot] Downloaded software and test environments are centralized under ${root}. Shell commands run by OpenCode already have PATH prepended with ${path.join(root, "bin")} and package-manager/toolchain environment variables (NPM_CONFIG_PREFIX, PIP_CACHE_DIR, UV_TOOL_DIR, CARGO_HOME, RUSTUP_HOME, GOPATH, GOCACHE, MISE_DATA_DIR, XDG_*, TEMP/TMP, ...) pointing inside this directory, so global installs and caches stay there. Use devroot_install to download/extract portable tools into tools/<name>, devroot_env_create + devroot_env_run for isolated test environments under envs/<name>, and devroot_status to inspect. Prefer these over installing into system directories or the user profile.`
      }
      await ctx.session.hook("context", (event) => {
        event.system.push({ type: "text", text: buildNote() })
      })
    }

    // Shared by the desktop Settings RPC and the devroot_set_root tool.
    const changeRoot = async (raw: unknown) => {
      try {
        const next = normalizeRootInput(raw)
        const existing = await stat(next).catch(() => null)
        if (existing && !existing.isDirectory()) throw new Error(`目标路径已存在但不是文件夹：${next}`)
        await ensureLayout(next)
        const previous = currentRoot()
        if (next === defaultRoot) await rm(settingsFile(), { force: true }).catch(() => {})
        else await saveRootSetting(next)
        return {
          ok: true,
          root: next,
          defaultRoot,
          message:
            previous === next
              ? `当前已在使用 ${next}`
              : `DevRoot 目录已从 ${previous} 切换到 ${next}，新目录立即生效；旧目录里的文件不会自动搬走。`,
        }
      } catch (err) {
        return { ok: false, root: currentRoot(), defaultRoot, message: message(err) }
      }
    }

    // 2.5) RPC used by the desktop Settings row to read and change the directory.
    await ctx.rpc.register(DevrootRpc, {
      getRoot: async () => ({ ok: true, root: currentRoot(), defaultRoot, message: "" }),
      setRoot: async (input) => changeRoot((input as { root?: unknown })?.root),
    })

    // 3) Tools.
    const fail = (err: unknown) => ({ content: `Error: ${message(err)}` })
    const workspace = ctx.location?.directory || process.cwd()

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "devroot",
        description:
          "DevRoot: one central directory for everything OpenCode downloads, installs or uses as a test environment.",
      })

      editor.add({
        name: "status",
        description:
          "Show the DevRoot central directory, the directory layout, which environment variables are injected into OpenCode shell commands, and the installed tools/test environments.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "devroot", codemode: true },
        execute: async () => {
          try {
            return { content: await statusText(currentRoot(), options) }
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "set_root",
        description:
          "Change the DevRoot directory where downloaded software, toolchains, caches and test environments are kept. The directory is created if needed and the change applies immediately to all sessions and projects; files in the old directory are not moved. Use this when the user asks to change/set the DevRoot folder from chat.",
        input: {
          type: "object",
          properties: {
            root: { type: "string", description: "Absolute directory path, e.g. D:\\OpenCodeDev (or ~/OpenCodeDev)." },
          },
          required: ["root"],
          additionalProperties: false,
        },
        options: { namespace: "devroot", codemode: true },
        execute: async (input) => {
          const result = await changeRoot((input as { root?: unknown })?.root)
          return { content: result.ok ? result.message : `Error: ${result.message}` }
        },
      })

      editor.add({
        name: "install",
        description:
          "Download a portable software archive (or single executable) and install it under the DevRoot directory: tools/<name> with launcher shims in bin/. Supports zip, tar.gz, tar.xz, tar.bz2, tar and single files. Downloads are kept in downloads/. Use this instead of installing software into system directories or the user profile.",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short slug used as tools/<name>, e.g. node, jq, ripgrep." },
            url: { type: "string", description: "http(s) URL of the archive or executable to download." },
            version: { type: "string", description: "Optional version label recorded in the registry." },
            sha256: { type: "string", description: "Optional expected SHA-256 of the downloaded file; installation fails on mismatch." },
            archive: {
              type: "string",
              enum: ["auto", "zip", "tar.gz", "tar.xz", "tar.bz2", "tar", "file"],
              description: "Archive type. Default auto detects from the URL; use file for a single executable.",
            },
            bin: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional executable paths relative to the extracted tool directory to expose as commands in bin/. When omitted, executables at the tool root and under bin/ are exposed automatically.",
            },
          },
          required: ["name", "url"],
          additionalProperties: false,
        },
        options: { namespace: "devroot", codemode: true },
        execute: async (input, context) => {
          try {
            return await installTool(currentRoot(), input as any, context)
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "remove",
        description: "Remove an installed DevRoot tool or test environment (deletes its directory and, for tools, its shims in bin/).",
        input: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["tool", "env"], description: '"tool" or "env".' },
            name: { type: "string", description: "Name used when it was installed/created." },
          },
          required: ["kind", "name"],
          additionalProperties: false,
        },
        options: { namespace: "devroot", codemode: true },
        execute: async (input) => {
          try {
            return await removeEntry(currentRoot(), input as any)
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "env_create",
        description:
          "Create an isolated test environment under DevRoot envs/<name>. Kinds: plain (empty directory), python (virtualenv in .venv), node or bun (directory with package.json; local installs go to node_modules inside it).",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Environment name (slug), becomes envs/<name>." },
            kind: { type: "string", enum: ["plain", "python", "node", "bun"], description: 'Default "plain".' },
            python: { type: "string", description: "Optional Python executable for kind=python (defaults to python or py -3)." },
            force: { type: "boolean", description: "Recreate and wipe the environment if it already exists." },
          },
          required: ["name"],
          additionalProperties: false,
        },
        options: { namespace: "devroot", codemode: true },
        execute: async (input, context) => {
          try {
            return await createEnv(currentRoot(), input as any, context)
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "env_run",
        description:
          "Run a shell command inside a DevRoot test environment with DevRoot and environment-specific variables applied (python venv activated, node_modules/.bin on PATH). Working directory defaults to the environment directory; use cwd: \"workspace\" to run in the project directory.",
        input: {
          type: "object",
          properties: {
            name: { type: "string", description: "Existing test environment name." },
            command: { type: "string", description: "Shell command to run." },
            cwd: {
              type: "string",
              description: 'Optional working directory: "env" (default, the environment directory), "workspace" (the project directory), or a path relative to the project directory.',
            },
            timeoutMs: { type: "integer", minimum: 1000, maximum: 3600000, description: "Timeout in milliseconds (default 300000)." },
          },
          required: ["name", "command"],
          additionalProperties: false,
        },
        options: { namespace: "devroot", codemode: true },
        execute: async (input, context) => {
          try {
            return await runEnv(currentRoot(), workspace, options, input as any, context)
          } catch (err) {
            return fail(err)
          }
        },
      })
    })
  },
})
