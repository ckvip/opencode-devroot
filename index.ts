// @ts-nocheck
/**
 * DevRoot — keep software and test environments downloaded by OpenCode
 * inside one directory.
 *
 * - Shell hook: every shell command OpenCode runs gets PATH and package
 *   manager / toolchain environment variables pointing inside the root.
 * - Tools: devroot_status, devroot_install, devroot_remove,
 *   devroot_env_create, devroot_env_run, devroot_opencode_storage.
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
import { createWriteStream, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs"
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

function resolveMiseDir(root: string, options: Record<string, unknown>): string {
  const raw = typeof options.miseDir === "string" && options.miseDir.trim() ? options.miseDir.trim() : path.join(root, "tools", "mise")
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
  const miseDir = resolveMiseDir(root, options)
  set("MISE_DATA_DIR", miseDir)
  set("MISE_CACHE_DIR", path.join(miseDir, "cache"))
  set("MISE_CONFIG_DIR", path.join(miseDir, "config"))
  set("MISE_STATE_DIR", path.join(miseDir, "state"))
  set("MISE_AUTO_INSTALL", "1")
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
    path.join(miseDir, "bin"),
    path.join(miseDir, "shims"),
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

function miseExecutable(root: string, options: Record<string, unknown>): string {
  return path.join(resolveMiseDir(root, options), "bin", IS_WIN ? "mise.exe" : "mise")
}

async function miseAction(
  root: string,
  options: Record<string, unknown>,
  args: { action?: string; specs?: string[] },
  context?: any,
) {
  const action = String(args.action || "status")
  const miseDir = resolveMiseDir(root, options)
  const exe = miseExecutable(root, options)
  if (!existsSync(exe)) throw new Error(`mise not found at ${exe}. Install mise into ${miseDir}/bin first.`)
  const env: Record<string, string | undefined> = { ...process.env }
  applyDevrootEnv(env, root, options)
  if (action === "status") {
    const ver = await runProcess(exe, ["--version"], { env, timeoutMs: 30000 })
    const ls = await runProcess(exe, ["ls", "--installed"], { env, timeoutMs: 60000 })
    const lines = [
      `miseDir: ${miseDir}`,
      `mise: ${(ver.stdout || ver.stderr || "").trim() || "(unknown)"}`,
      "installed tools:",
      (ls.stdout || ls.stderr || "").trim() || "(none)",
    ]
    return lines.join("\n")
  }
  if (action === "install") {
    const specs = (args.specs || []).map((s) => String(s || "").trim()).filter(Boolean)
    if (!specs.length) throw new Error('specs is required, e.g. ["node@lts", "python@3.12"]')
    const res = await runProcess(exe, ["use", "-g", ...specs], { env, timeoutMs: 30 * 60_000, signal: context?.signal })
    const out = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n")
    if (res.code !== 0) {
      throw new Error(`mise use -g ${specs.join(" ")} failed (exit ${res.code})${out ? `: ${out.slice(-2000)}` : ""}`)
    }
    return `已通过 mise 安装并启用: ${specs.join(", ")}\n统一目录: ${miseDir}\n${out ? out.slice(-2000) : ""}`.trim()
  }
  throw new Error('action must be "status" or "install"')
}

// ---------------------------------------------------------------- OpenCode own storage migration

function opencodeStorageEntries() {
  const home = os.homedir()
  const roaming = process.env.APPDATA || path.join(home, "AppData", "Roaming")
  const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
  return [
    { key: "config", label: "OpenCode 配置与插件 (~/.config/opencode)", original: path.join(home, ".config", "opencode"), subdir: "config" },
    { key: "data", label: "OpenCode 数据/日志/数据库 (~/.local/share/opencode)", original: path.join(home, ".local", "share", "opencode"), subdir: "data" },
    { key: "state", label: "OpenCode 状态 (~/.local/state/opencode)", original: path.join(home, ".local", "state", "opencode"), subdir: "state" },
    { key: "cache", label: "OpenCode 缓存 (~/.cache/opencode)", original: path.join(home, ".cache", "opencode"), subdir: "cache" },
    { key: "appdata", label: "OpenCode Desktop 用户数据 (%APPDATA%/rune-opencode.stable)", original: path.join(roaming, "rune-opencode.stable"), subdir: "appdata" },
    { key: "appdata-legacy", label: "旧版 Desktop 数据 (%APPDATA%/ai.opencode.desktop)", original: path.join(roaming, "ai.opencode.desktop"), subdir: "appdata-legacy" },
    { key: "localappdata", label: "Desktop 本地数据 (%LOCALAPPDATA%/rune-opencode.stable)", original: path.join(local, "rune-opencode.stable"), subdir: "localappdata" },
    { key: "chromium", label: "Desktop 渲染缓存 (%LOCALAPPDATA%/co.anomaly.opencode)", original: path.join(local, "co.anomaly.opencode"), subdir: "chromium" },
    { key: "updater", label: "更新缓存 (%LOCALAPPDATA%/@opencodedesktop-updater)", original: path.join(local, "@opencodedesktop-updater"), subdir: "updater" },
    { key: "home-bun", label: "Bun 安装缓存 (~/.bun)", original: path.join(home, ".bun"), subdir: path.join("home", ".bun") },
    { key: "home-cache", label: "用户缓存 (~/.cache)", original: path.join(home, ".cache"), subdir: path.join("home", ".cache") },
    { key: "home-codex", label: "Codex 桌面状态 (~/.codex)", original: path.join(home, ".codex"), subdir: path.join("home", ".codex") },
    { key: "home-config", label: "用户配置 (~/.config)", original: path.join(home, ".config"), subdir: path.join("home", ".config") },
    { key: "home-local", label: "用户本地数据 (~/.local)", original: path.join(home, ".local"), subdir: path.join("home", ".local") },
  ]
}

function linkInfo(p: string) {
  try {
    const st = lstatSync(p)
    if (st.isSymbolicLink()) {
      let target = ""
      try {
        target = readlinkSync(p)
      } catch {}
      target = String(target).replace(/^\\\\\?\\/, "")
      return { exists: true, linked: true, target }
    }
    return { exists: true, linked: false, target: "" }
  } catch {
    return { exists: false, linked: false, target: "" }
  }
}

function dirSizeBytes(p: string): number {
  let total = 0
  try {
    const st = lstatSync(p)
    if (st.isSymbolicLink()) return 0
    if (!st.isDirectory()) return st.size
    for (const ent of readdirSync(p, { withFileTypes: true })) {
      const child = path.join(p, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) total += dirSizeBytes(child)
      else if (ent.isFile()) {
        try {
          total += lstatSync(child).size
        } catch {}
      }
    }
  } catch {}
  return total
}

function fmtMB(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a).replace(/[\\/]+$/, "").toLowerCase() === path.resolve(b).replace(/[\\/]+$/, "").toLowerCase()
}

function opencodeMigrationPaths(root: string) {
  const dir = path.join(root, "opencode-migrate")
  return {
    dir,
    plan: path.join(dir, "plan.json"),
    script: path.join(dir, "migrate.ps1"),
    launch: path.join(dir, "launch.ps1"),
    log: path.join(dir, "migrate.log"),
    result: path.join(dir, "plan.json.result.json"),
    cancel: path.join(dir, "cancel.flag"),
  }
}

function buildMigrateScript(): string {
  return [
    "param(",
    "  [Parameter(Mandatory=$true)][string]$PlanPath,",
    "  [Parameter(Mandatory=$true)][string]$LogPath,",
    "  [string]$CliPath = '',",
    "  [string]$Restart = 'true',",
    "  [int]$TimeoutSeconds = 1800,",
    "  [switch]$SkipWait",
    ")",
    "$ErrorActionPreference = 'Continue'",
    "function Log([string]$m) {",
    "  try { Add-Content -LiteralPath $LogPath -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 } catch {}",
    "}",
    "function Get-ReparsePoints([string]$Root) {",
    "  $out = @()",
    "  $stack = New-Object System.Collections.Stack",
    "  $stack.Push($Root)",
    "  while ($stack.Count -gt 0) {",
    "    $d = [string]$stack.Pop()",
    "    try { $items = Get-ChildItem -LiteralPath $d -Force -ErrorAction Stop } catch { continue }",
    "    foreach ($it in $items) {",
    "      $isReparse = $false",
    "      try { if (($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { $isReparse = $true } } catch {}",
    "      if ($isReparse) {",
    "        $target = (($it.Target | ForEach-Object { [string]$_ }) -join '')",
    "        $out += New-Object psobject -Property @{ Path = [string]$it.FullName; Rel = ([string]$it.FullName).Substring($Root.TrimEnd('\\').Length).TrimStart('\\'); Target = $target; LinkType = [string]$it.LinkType }",
    "      } elseif ($it.PSIsContainer) { $stack.Push([string]$it.FullName) }",
    "    }",
    "  }",
    "  return $out",
    "}",
    "function Remove-ReparseLinks([object[]]$Links) {",
    "  foreach ($l in $Links) {",
    "    try { [System.IO.Directory]::Delete([string]$l.Path, $false) } catch { & cmd.exe /c rmdir $($l.Path) | Out-Null }",
    "    if (Test-Path -LiteralPath $l.Path) { throw ('failed to remove nested link ' + $l.Path) }",
    "  }",
    "}",
    "function Add-ReparseLinks([string]$Root, [object[]]$Links) {",
    "  foreach ($l in $Links) {",
    "    $newLink = Join-Path $Root ([string]$l.Rel)",
    "    $lp = Split-Path -Path $newLink -Parent",
    "    if ($lp -and -not (Test-Path -LiteralPath $lp)) { New-Item -ItemType Directory -Force -Path $lp | Out-Null }",
    "    if (Test-Path -LiteralPath $newLink) { [System.IO.Directory]::Delete($newLink, $false) }",
    "    try { New-Item -ItemType Junction -Path $newLink -Target ([string]$l.Target) -ErrorAction Stop | Out-Null } catch { & cmd.exe /c mklink /J $newLink $($l.Target) | Out-Null }",
    "    Log ('  recreated nested link ' + $l.Rel + ' -> ' + $l.Target)",
    "  }",
    "}",
    "function Move-Tree([string]$From, [string]$To) {",
    "  $links = @(Get-ReparsePoints $From)",
    "  if ($links.Count -gt 0) {",
    "    foreach ($l in $links) { Log ('  nested link ' + $l.Rel + ' -> ' + $l.Target) }",
    "    Remove-ReparseLinks $links",
    "  }",
    "  $parent = Split-Path -Path $To -Parent",
    "  if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }",
    "  if (Test-Path -LiteralPath $From) {",
    "    & robocopy $From $To /E /MOVE /XJ /R:2 /W:2 /NFL /NDL /NJH /NJS /NP | Out-Null",
    "    $rc = $LASTEXITCODE",
    "    Log ('robocopy exit code ' + $rc)",
    "    if ($rc -ge 8) { throw ('robocopy failed with exit code ' + $rc) }",
    "    if (Test-Path -LiteralPath $From) { Remove-Item -LiteralPath $From -Recurse -Force -ErrorAction SilentlyContinue }",
    "  }",
    "  if (-not (Test-Path -LiteralPath $To)) { New-Item -ItemType Directory -Force -Path $To | Out-Null }",
    "  if ($links.Count -gt 0) { Add-ReparseLinks $To $links }",
    "}",
    "try {",
    "  $plan = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json",
    "} catch { Log ('cannot read plan: ' + $_.Exception.Message); exit 1 }",
    "$cancelFile = [string]$plan.cancelFile",
    "try { Set-Content -LiteralPath ($PlanPath + '.pid') -Value $PID -Encoding ASCII } catch {}",
    "Log ('helper started; target=' + $plan.target)",
    "if (-not $SkipWait) {",
    "  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)",
    "  while ((Get-Date) -lt $deadline) {",
    "    if ($cancelFile -and (Test-Path -LiteralPath $cancelFile)) { Log 'cancel requested while waiting; exiting'; exit 0 }",
    "    $apps = Get-Process -Name 'opencode-desktop','OpenCode' -ErrorAction SilentlyContinue",
    "    if (-not $apps) { break }",
    "    Start-Sleep -Seconds 2",
    "  }",
    "  if (Get-Process -Name 'opencode-desktop','OpenCode' -ErrorAction SilentlyContinue) { Log 'timeout waiting for OpenCode Desktop to exit'; exit 0 }",
    "  Start-Sleep -Seconds 2",
    "  if ($CliPath -and (Test-Path -LiteralPath $CliPath)) {",
    "    try {",
    "      Log 'stopping background service'",
    "      $psi = New-Object System.Diagnostics.ProcessStartInfo",
    "      $psi.FileName = $CliPath",
    "      $psi.Arguments = 'service stop'",
    "      $psi.UseShellExecute = $false",
    "      $psi.CreateNoWindow = $true",
    "      $p = [System.Diagnostics.Process]::Start($psi)",
    "      if (-not $p.WaitForExit(15000)) { try { $p.Kill() } catch {} }",
    "    } catch { Log ('service stop failed: ' + $_.Exception.Message) }",
    "  }",
    "  $names = @('opencode-cli','opencode-pty','opencode-desktop','OpenCode')",
    "  for ($i = 0; $i -lt 15; $i++) {",
    "    if (-not (Get-Process -Name $names -ErrorAction SilentlyContinue)) { break }",
    "    Start-Sleep -Seconds 1",
    "  }",
    "  Get-Process -Name $names -ErrorAction SilentlyContinue | ForEach-Object {",
    "    try { Log ('stopping leftover ' + $_.ProcessName + ' pid=' + $_.Id); Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {}",
    "  }",
    "  Start-Sleep -Seconds 2",
    "}",
    "$ok = 0",
    "$fail = 0",
    "foreach ($it in $plan.entries) {",
    "  $src = [string]$it.original",
    "  $dst = [string]$it.target",
    "  Log ('processing ' + $it.key + ': ' + $src + ' -> ' + $dst)",
    "  try {",
    "    $srcExists = Test-Path -LiteralPath $src",
    "    if ($srcExists) {",
    "      $item = Get-Item -LiteralPath $src -Force",
    "      $lt = ''",
    "      try { $lt = [string]$item.LinkType } catch {}",
    "      if ($lt) {",
    "        $tgt = @()",
    "        try { $tgt = @($item.Target | ForEach-Object { [string]$_ }) } catch {}",
    "        $normTarget = $dst.TrimEnd('\\')",
    "        $matched = $false",
    "        foreach ($t in $tgt) { if ($t.TrimEnd('\\') -ieq $normTarget) { $matched = $true } }",
    "        if ($matched) { Log ('already linked: ' + $src); $ok++; continue }",
    "        $oldList = @($tgt | Where-Object { $_ })",
    "        if ($oldList.Count -gt 0) {",
    "          $old = [string]$oldList[0]",
    "          Log ('relinking: moving contents from ' + $old + ' to ' + $dst)",
    "          if (Test-Path -LiteralPath $old) { Move-Tree $old $dst }",
    "        }",
    "        try { [System.IO.Directory]::Delete($src, $false) } catch { & cmd.exe /c rmdir $src | Out-Null }",
    "        if (Test-Path -LiteralPath $src) { throw ('failed to remove old link ' + $src) }",
    "        if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Force -Path $dst | Out-Null }",
    "        try { New-Item -ItemType Junction -Path $src -Target $dst -ErrorAction Stop | Out-Null } catch { & cmd.exe /c mklink /J $src $dst | Out-Null }",
    "        $afterRelink = Get-Item -LiteralPath $src -Force",
    "        if (-not $afterRelink.LinkType) { throw 'junction was not created (relink)' }",
    "        Log ('relinked ' + $src + ' -> ' + $dst)",
    "        $ok++",
    "        continue",
    "      }",
    "    }",
    "    Log ('moving data to ' + $dst)",
    "    Move-Tree $src $dst",
    "    if (Test-Path -LiteralPath $src) { throw ('source still exists after move: ' + $src) }",
    "    try {",
    "      New-Item -ItemType Junction -Path $src -Target $dst -ErrorAction Stop | Out-Null",
    "    } catch {",
    "      & cmd.exe /c mklink /J $src $dst | Out-Null",
    "    }",
    "    $after = Get-Item -LiteralPath $src -Force",
    "    if (-not $after.LinkType) { throw 'junction was not created' }",
    "    Log ('linked ' + $src + ' -> ' + $dst)",
    "    $ok++",
    "  } catch {",
    "    Log ('ERROR ' + $it.key + ': ' + $_.Exception.Message)",
    "    $fail++",
    "  }",
    "}",
    "Log ('migration finished: ok=' + $ok + ' failed=' + $fail)",
    "$resultPath = $PlanPath + '.result.json'",
    "try { @{ ok = $ok; failed = $fail; finishedAt = (Get-Date).ToString('o'); target = $plan.target } | ConvertTo-Json | Set-Content -LiteralPath $resultPath -Encoding UTF8 } catch {}",
    "if ($Restart -eq 'true') {",
    "  Start-Sleep -Seconds 1",
    "  $candidates = @((Join-Path $env:LOCALAPPDATA 'Programs\\ai.opencode.desktop\\opencode-desktop.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\\ai.opencode.desktop\\OpenCode.exe'))",
    "  foreach ($c in $candidates) { if (Test-Path -LiteralPath $c) { try { Log ('restarting ' + $c); Start-Process -FilePath $c | Out-Null; break } catch { Log ('restart failed: ' + $_.Exception.Message) } } }",
    "}",
  ].join("\n")
}

function buildLaunchScript(): string {
  return [
    "$script = $args[0]",
    "$plan = $args[1]",
    "$log = $args[2]",
    "$cli = $args[3]",
    "$restart = $args[4]",
    "$timeout = $args[5]",
    "$parts = @('-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File', ('\"' + $script + '\"'), '-PlanPath', ('\"' + $plan + '\"'), '-LogPath', ('\"' + $log + '\"'))",
    "if ($cli) { $parts += @('-CliPath', ('\"' + $cli + '\"')) }",
    "$parts += @('-Restart', $restart, '-TimeoutSeconds', $timeout)",
    "$ps = Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'",
    "if (-not (Test-Path -LiteralPath $ps)) { $ps = 'powershell.exe' }",
    "Start-Process -FilePath $ps -ArgumentList $parts -WindowStyle Hidden | Out-Null",
  ].join("\n")
}

async function opencodeStorageAction(
  root: string,
  args: { action?: string; target?: string; keys?: string[]; restart?: boolean; timeoutSec?: number },
) {
  const action = String(args.action || "status")
  const entries = opencodeStorageEntries()
  const targetBase = args.target ? expandRootPath(String(args.target)) : path.join(root, "opencode")
  const mp = opencodeMigrationPaths(root)

  if (action === "status") {
    const lines: string[] = []
    lines.push(`DevRoot OpenCode 自身存储管理`)
    lines.push(`默认迁移目标: ${path.join(root, "opencode")}`)
    lines.push(`当前计划目标: ${targetBase}`)
    lines.push("")
    let totalReal = 0
    for (const e of entries) {
      const info = linkInfo(e.original)
      const planned = path.join(targetBase, e.subdir)
      let sizeBytes = 0
      if (info.exists) {
        if (info.linked) {
          sizeBytes = dirSizeBytes(info.target)
        } else {
          sizeBytes = dirSizeBytes(e.original)
          totalReal += sizeBytes
        }
      }
      let state: string
      if (info.linked) {
        state = samePath(info.target, planned) ? `已迁移 -> ${info.target}` : `已链接到其它位置 -> ${info.target}`
      } else if (info.exists) state = "仍在 C 盘（未迁移）"
      else state = "不存在（尚未创建）"
      lines.push(`- [${e.key}] ${e.label}`)
      lines.push(`  原路径: ${e.original}`)
      lines.push(`  状态: ${state}${info.exists ? `，大小 ${fmtMB(sizeBytes)}` : ""}`)
    }
    lines.push("")
    lines.push(`按现状可释放 C 盘约: ${fmtMB(totalReal)}（迁移后原路径变成 Junction，之后写入都落到目标目录）`)
    try {
      if (existsSync(mp.plan)) {
        const plan = JSON.parse(readFileSync(mp.plan, "utf8"))
        lines.push("")
        lines.push(`最近计划: ${plan.createdAt}，目标 ${plan.target}，${plan.entries?.length ?? 0} 项，restart=${plan.restart}`)
        if (existsSync(mp.result)) {
          lines.push(`最近结果: ${readFileSync(mp.result, "utf8").trim()}`)
        }
        if (existsSync(mp.log)) {
          const tail = readFileSync(mp.log, "utf8").trim().split(/\r?\n/).slice(-6)
          lines.push("最近日志:")
          for (const l of tail) lines.push(`  ${l}`)
        }
      }
    } catch {}
    lines.push("")
    lines.push('使用 devroot_opencode_storage 且 action: "migrate" 来安排迁移（会在 OpenCode 退出后自动移动并建立 Junction）。')
    return lines.join("\n")
  }

  if (action === "cancel") {
    await mkdir(mp.dir, { recursive: true })
    await writeFile(mp.cancel, `cancel ${new Date().toISOString()}\n`, "utf8")
    return `已写入取消标记 ${mp.cancel}。等待中的迁移脚本会在下一次检查时退出；若迁移已经开始执行则无法中断。`
  }

  if (action !== "migrate") throw new Error('action must be "status", "migrate", or "cancel"')
  if (!IS_WIN) throw new Error("OpenCode storage migration is currently implemented for Windows (NTFS junctions) only.")

  const wanted = Array.isArray(args.keys) && args.keys.length ? new Set(args.keys.map(String)) : null
  const restart = args.restart !== false
  const timeoutSec = Math.min(Math.max(Number(args.timeoutSec ?? 1800) || 1800, 30), 7200)
  const items: any[] = []
  const skipped: string[] = []
  let totalBytes = 0
  for (const e of entries) {
    if (wanted && !wanted.has(e.key)) continue
    const planned = path.join(targetBase, e.subdir)
    if (samePath(e.original, planned)) throw new Error(`迁移目标不能与原目录相同: ${e.original}`)
    if (planned.toLowerCase().startsWith(e.original.toLowerCase() + path.sep) || e.original.toLowerCase().startsWith(planned.toLowerCase() + path.sep)) {
      throw new Error(`迁移目标不能与原目录互相嵌套: ${e.original} <-> ${planned}`)
    }
    const info = linkInfo(e.original)
    if (info.linked) {
      if (samePath(info.target, planned)) {
        skipped.push(`${e.key} (已指向目标)`)
        continue
      }
      totalBytes += dirSizeBytes(info.target)
      items.push({ key: e.key, label: e.label, original: e.original, target: planned, previousTarget: info.target })
      continue
    }
    if (info.exists) totalBytes += dirSizeBytes(e.original)
    items.push({ key: e.key, label: e.label, original: e.original, target: planned })
  }
  if (!items.length) return `所选目录都已指向 ${targetBase}，无需迁移。`

  await mkdir(mp.dir, { recursive: true })
  await mkdir(targetBase, { recursive: true })

  // Stop a previously waiting helper (if any) before scheduling a new one.
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (err: any) {
      return err?.code === "EPERM"
    }
  }
  try {
    const oldPid = parseInt(readFileSync(`${mp.plan}.pid`, "utf8").trim(), 10)
    if (oldPid > 0 && isAlive(oldPid)) {
      await writeFile(mp.cancel, `replace ${new Date().toISOString()}\n`, "utf8")
      for (let i = 0; i < 20 && isAlive(oldPid); i++) await new Promise((r) => setTimeout(r, 250))
      if (isAlive(oldPid)) {
        try {
          process.kill(oldPid)
        } catch {}
        await new Promise((r) => setTimeout(r, 300))
      }
    }
  } catch {}

  const plan = {
    createdAt: new Date().toISOString(),
    target: targetBase,
    restart,
    timeoutSec,
    cancelFile: mp.cancel,
    entries: items,
  }
  await rm(mp.cancel, { force: true }).catch(() => {})
  await rm(`${mp.plan}.pid`, { force: true }).catch(() => {})
  await rm(mp.result, { force: true }).catch(() => {})
  await writeFile(mp.plan, JSON.stringify(plan, null, 2) + "\n", "utf8")
  await writeFile(mp.log, `[${new Date().toISOString()}] plan created: target=${targetBase}, entries=${items.length}\n`, "utf8")
  await writeFile(mp.script, buildMigrateScript(), "utf8")

  // Launch a short-lived PowerShell that Start-Processes the waiting helper,
  // so the helper is independent of OpenCode's server process.
  await writeFile(mp.launch, buildLaunchScript(), "utf8")
  let launched = false
  try {
    const psExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      try {
        const child = spawn(
          psExe,
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            mp.launch,
            mp.script,
            mp.plan,
            mp.log,
            process.execPath || "",
            restart ? "true" : "false",
            String(timeoutSec),
          ],
          { stdio: "ignore", windowsHide: true },
        )
        child.on("error", finish)
        child.on("exit", finish)
        const t = setTimeout(finish, 5000)
        if (t.unref) t.unref()
      } catch {
        finish()
      }
    })
    for (let i = 0; i < 32 && !launched; i++) {
      await new Promise((r) => setTimeout(r, 250))
      try {
        launched = readFileSync(mp.log, "utf8").includes("helper started")
      } catch {}
    }
  } catch {}
  if (!launched) throw new Error(`迁移助手启动失败，请查看 ${mp.log}`)

  const lines: string[] = []
  lines.push(`已安排 OpenCode 自身存储迁移 → ${targetBase}`)
  lines.push(`共 ${items.length} 个目录，预计从 C 盘移走约 ${fmtMB(totalBytes)}：`)
  for (const it of items) {
    lines.push(`- [${it.key}] ${it.original}`)
    lines.push(`      -> ${it.target}`)
  }
  if (skipped.length) lines.push(`已跳过: ${skipped.join(", ")}`)
  lines.push("")
  lines.push(`脚本已启动并在后台等待 OpenCode 退出，然后自动：停止后台服务 → 移动目录 → 在原路径建立 Junction → ${restart ? "重新启动 OpenCode Desktop" : "不自动重启"}。`)
  lines.push(`日志: ${mp.log}`)
  lines.push(`计划: ${mp.plan}`)
  lines.push("现在请完全退出 OpenCode Desktop（关闭所有窗口；迁移会在进程退出后自动开始）。若不想迁移，可调用 action: \"cancel\"。")
  return lines.join("\n")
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
        const miseDir = resolveMiseDir(root, options)
        return `[DevRoot] Downloaded software and test environments are centralized under ${root}. Shell commands run by OpenCode already have PATH prepended with ${path.join(root, "bin")} and package-manager/toolchain environment variables (NPM_CONFIG_PREFIX, PIP_CACHE_DIR, UV_TOOL_DIR, CARGO_HOME, RUSTUP_HOME, GOPATH, GOCACHE, MISE_DATA_DIR/MISE_CONFIG_DIR/MISE_CACHE_DIR, XDG_*, TEMP/TMP, ...) pointing inside this directory, so global installs and caches stay there. Use devroot_install to download/extract portable tools into tools/<name>, devroot_env_create + devroot_env_run for isolated test environments under envs/<name>, and devroot_status to inspect. Prefer these over installing into system directories or the user profile. For development runtimes/toolchains (Node.js, Python, Java, Go, Rust, etc.) mise is installed and configured to keep everything under ${miseDir}: when a task needs one, run "mise use -g <tool>@<version>" (or devroot_mise_install with specs like ["node@lts","python@3.12"]); its shims are on PATH for every OpenCode shell command, or use "mise exec -- <cmd>". Do not download separate runtime installers or install runtimes system-wide; mise data, installs, config and shims stay under ${miseDir}.`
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
      migrateOpenCodeStorage: async (input) => {
        try {
          const args = (input || {}) as { target?: string; keys?: string[]; restart?: boolean }
          const root = currentRoot()
          const text = await opencodeStorageAction(root, {
            action: "migrate",
            target: args.target,
            keys: args.keys,
            restart: args.restart !== false,
          })
          if (text.includes("无需迁移")) return { ok: true, message: text }
          const target = args.target ? expandRootPath(args.target) : path.join(root, "opencode")
          return {
            ok: true,
            message: `已安排搬迁 OpenCode 关联目录 → ${target}。请完全退出并重新打开 OpenCode，后台脚本会在退出后自动移动目录、建立 Junction 并重启 OpenCode。日志：${opencodeMigrationPaths(root).log}`,
          }
        } catch (err) {
          return { ok: false, message: message(err) }
        }
      },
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

      editor.add({
        name: "mise_install",
        description:
          "Install and activate development runtimes/toolchains through mise into the single miseDir folder (MISE_DATA_DIR/MISE_CONFIG_DIR/MISE_CACHE_DIR/MISE_STATE_DIR). Use this whenever a task needs Node.js, Python, Java, Go, Rust, etc., instead of downloading separate installers or installing runtimes system-wide. After installation the tools are available through mise shims on PATH in every OpenCode shell command.",
        input: {
          type: "object",
          properties: {
            specs: {
              type: "array",
              items: { type: "string" },
              description: 'mise tool specs, e.g. ["node@lts", "python@3.12", "go@latest"].',
            },
          },
          required: ["specs"],
          additionalProperties: false,
        },
        options: { namespace: "devroot", codemode: true },
        execute: async (input, context) => {
          try {
            return { content: await miseAction(currentRoot(), options, { action: "install", specs: (input as any)?.specs }, context) }
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "mise_status",
        description: "Show the unified miseDir, mise version and installed mise tools.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "devroot", codemode: true },
        execute: async () => {
          try {
            return { content: await miseAction(currentRoot(), options, { action: "status" }) }
          } catch (err) {
            return fail(err)
          }
        },
      })

      editor.add({
        name: "opencode_storage",
        description:
          "Manage OpenCode's own settings/cache/data directories: status shows every OpenCode user-data directory with size and whether it is already relocated; migrate moves them into a target directory (default <DevRoot>/opencode) and replaces each original path with an NTFS junction, so OpenCode keeps using them while C: drive stops growing; the actual move runs from a background helper after OpenCode exits (it can restart OpenCode automatically); cancel cancels a pending wait. Use this when the user wants to relocate OpenCode's own config/cache/data/logs/settings off the C: drive.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["status", "migrate", "cancel"], description: 'Default "status".' },
            target: {
              type: "string",
              description: 'Destination base directory for migrate (absolute or ~). Defaults to <DevRoot root>/opencode. Each OpenCode directory goes into a subfolder (config, data, state, cache, appdata, chromium, updater, ...).',
            },
            keys: {
              type: "array",
              items: { type: "string" },
              description: "Optional subset of directory keys to migrate: config, data, state, cache, appdata, appdata-legacy, localappdata, chromium, updater.",
            },
            restart: { type: "boolean", description: "Restart OpenCode Desktop automatically after migration (default true)." },
            timeoutSec: { type: "integer", minimum: 30, maximum: 7200, description: "How long the background helper waits for OpenCode to exit before giving up (default 1800)." },
          },
          additionalProperties: false,
        },
        options: { namespace: "devroot", codemode: true },
        execute: async (input) => {
          try {
            return { content: await opencodeStorageAction(currentRoot(), (input || {}) as any) }
          } catch (err) {
            return fail(err)
          }
        },
      })
    })
  },
})
