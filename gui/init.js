const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

function parsePayload(res) {
  if (!res) return null
  let body = res.json
  if (typeof body === "string") {
    try {
      body = JSON.parse(body)
    } catch {
      return null
    }
  }
  if (body && typeof body === "object" && body.output && typeof body.output === "object") return body.output
  return body && typeof body === "object" ? body : null
}

function responseError(res, fallback) {
  const body = parsePayload(res)
  if (body && typeof body.message === "string" && body.message) return body.message
  if (body && body.error) {
    if (typeof body.error === "string") return body.error
    if (typeof body.error.message === "string") return body.error.message
  }
  if (res && res.error) {
    if (typeof res.error === "string") return res.error
    if (typeof res.error.message === "string") return res.error.message
  }
  if (res && typeof res.status === "number") return `${fallback}（HTTP ${res.status}）`
  return fallback
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Workspace = ctx.GetService("Workspace")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const editor = ctx.CreateEditor("")

  let currentRoot = ""
  let defaultRoot = ""
  let busy = false
  let errorText = ""
  let loaded = false
  let migrateBusy = false
  let migrateMessage = ""
  let migrateOk = null

  editor.Changed.Connect(() => changed.Fire())

  async function refresh() {
    try {
      const res = await Server.RpcAsync("devroot", "getRoot", {})
      const data = parsePayload(res)
      if (res && res.ok && data && data.root) {
        currentRoot = data.root
        defaultRoot = data.defaultRoot || data.root
        errorText = ""
        if (!editor.Focused()) editor.SetText(currentRoot)
      } else if (!loaded) {
        errorText = responseError(res, "无法读取当前 DevRoot 目录")
      }
      loaded = true
    } catch (err) {
      if (!loaded) errorText = `无法读取当前 DevRoot 目录：${(err && err.message) || err}`
      loaded = true
    }
    changed.Fire()
  }

  async function applyRoot(nextPath) {
    const value = String(nextPath || "").trim()
    if (!value) {
      errorText = "目录不能为空"
      changed.Fire()
      return
    }
    if (busy) return
    busy = true
    errorText = ""
    changed.Fire()
    try {
      const res = await Server.RpcAsync("devroot", "setRoot", { root: value })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        currentRoot = data.root
        defaultRoot = data.defaultRoot || defaultRoot
        editor.SetText(currentRoot)
        Toast.Success("DevRoot 目录已更新", data.root)
      } else {
        errorText = (data && data.message) || responseError(res, "保存失败")
        Toast.Error("DevRoot 目录设置失败", errorText)
      }
    } catch (err) {
      errorText = String((err && err.message) || err)
      Toast.Error("DevRoot 目录设置失败", errorText)
    } finally {
      busy = false
      changed.Fire()
    }
  }

  async function pickDirectory() {
    if (busy) return
    try {
      const picked = await Workspace.PickDirectoryAsync({ title: "选择 DevRoot 目录" })
      if (picked) await applyRoot(picked)
    } catch (err) {
      errorText = `无法打开文件夹选择器：${(err && err.message) || err}`
      Toast.Error("DevRoot 目录设置失败", errorText)
      changed.Fire()
    }
  }

  async function migrateOpenCodeStorage() {
    if (migrateBusy) return
    migrateBusy = true
    migrateOk = null
    migrateMessage = "正在安排搬迁…"
    changed.Fire()
    try {
      const res = await Server.RpcAsync("devroot", "migrateOpenCodeStorage", { restart: true })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        const full = (data && data.message) || ""
        const noop = full.includes("无需迁移")
        migrateOk = true
        migrateMessage = noop ? "所选目录已指向目标，无需迁移" : "已安排搬迁：退出 OpenCode 后自动迁移并重启"
        Toast.Success(noop ? "无需迁移" : "OpenCode 关联目录搬迁已安排", full || "请完全退出并重新打开 OpenCode")
      } else {
        migrateOk = false
        migrateMessage = (data && data.message) || responseError(res, "搬迁安排失败")
        Toast.Error("OpenCode 关联目录搬迁失败", migrateMessage)
      }
    } catch (err) {
      migrateOk = false
      migrateMessage = String((err && err.message) || err)
      Toast.Error("OpenCode 关联目录搬迁失败", migrateMessage)
    } finally {
      migrateBusy = false
      changed.Fire()
    }
  }

  ctx.AddSetting({
    id: "devroot-directory",
    title: "DevRoot 目录",
    description: "OpenCode 下载的软件、工具链缓存和测试环境统一存放的目录",
    keywords: "devroot directory folder path 目录 路径 安装 环境 软件 缓存",
    render: (view) => {
      const version = `${changed.Version()}:${editor.Version()}`
      return view.Memo("devroot-directory-row", version, () => {
        const text = editor.Text()
        const trimmed = text.trim()
        const dirty = trimmed !== currentRoot
        const showReset = !!defaultRoot && currentRoot !== defaultRoot
        const children = [
          ui.field({
            key: "path",
            editor,
            placeholder: "例如 D:\\OpenCodeDev",
            size: "small",
            w: 260,
            mono: true,
            disabled: busy,
            invalid: !!errorText,
            clearable: text.length > 0 && !busy,
            onSubmit: view.Handler(() => applyRoot(editor.Text())),
          }),
          ui.button({
            key: "browse",
            text: "浏览…",
            size: "small",
            variant: "outline",
            disabled: busy,
            onPress: view.Handler(() => pickDirectory()),
          }),
          ui.button({
            key: "save",
            text: busy ? "保存中…" : "保存",
            size: "small",
            variant: "primary",
            loading: busy,
            disabled: busy || !dirty || !trimmed,
            onPress: view.Handler(() => applyRoot(editor.Text())),
          }),
        ]
        if (showReset) {
          children.push(
            ui.button({
              key: "reset",
              text: "恢复默认",
              size: "small",
              variant: "ghost",
              disabled: busy,
              help: `恢复为 ${defaultRoot}`,
              onPress: view.Handler(() => applyRoot(defaultRoot)),
            }),
          )
        }
        const rows = [ui.row({ gap: 8, align: "center", wrap: true }, children.flat())]
        if (errorText) {
          rows.push(ui.text(errorText, { size: 12, color: "status-danger" }))
        } else if (currentRoot) {
          rows.push(ui.text(`当前生效：${currentRoot}`, { size: 12, color: "text-weak" }))
        }
        return ui.col({ gap: 6 }, rows.flat())
      })
    },
  })

  ctx.AddSetting({
    id: "devroot-migrate-opencode",
    title: "搬迁 OpenCode 关联目录",
    description: "把 OpenCode 关联目录及 ~/.bun、~/.cache、~/.codex、~/.config、~/.local 搬到 <DevRoot>\\opencode，退出后自动执行并重启。",
    keywords: "devroot migrate move storage opencode 搬迁 迁移 目录 junction 缓存",
    render: (view) => {
      const version = `${changed.Version()}:${editor.Version()}`
      return view.Memo("devroot-migrate-row", version, () => {
        const target = currentRoot ? `${currentRoot}\\opencode` : "<DevRoot目录>\\opencode"
        const controls = [
          ui.button({
            key: "migrate",
            text: migrateBusy ? "搬迁安排中…" : "搬迁",
            size: "small",
            variant: "primary",
            loading: migrateBusy,
            disabled: migrateBusy || !currentRoot,
            onPress: view.Handler(() => migrateOpenCodeStorage()),
          }),
        ]
        let status = `目标：${target}`
        let style = { size: 12, color: "text-weak", w: 380 }
        if (migrateBusy) {
          status = "正在安排搬迁…"
        } else if (migrateOk === true) {
          status = migrateMessage || "已安排搬迁：退出 OpenCode 后自动迁移并重启"
        } else if (migrateOk === false) {
          status = migrateMessage || "搬迁安排失败"
          style = { size: 12, color: "status-danger", w: 380 }
        }
        return ui.col({ gap: 6 }, [
          ui.row({ gap: 8, align: "center", wrap: true }, controls),
          ui.text(status, style),
        ])
      })
    },
  })

  refresh()
})
