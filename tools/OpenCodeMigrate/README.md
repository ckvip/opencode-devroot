# OpenCode 数据搬迁工具（OpenCodeMigrate.exe）

独立图形界面程序：`F:\GongZuoMuLu\OpenCodeMigrate.exe`（.NET Framework 4.x，Windows 10/11 自带运行时，无需安装额外依赖）。

## 界面功能

- **OpenCodeDev 目录**：可手动输入或点击“浏览...”选择目录（如 `F:\GongZuoMuLu\OpenCodeDev`），界面实时显示：
  - 实际搬迁目标：`<OpenCodeDev>\opencode`
  - 备份位置：`<OpenCodeDev>\opencode-backups\backup-时间戳`
- 勾选框：
  - “搬迁并建立链接后清理无用缓存/日志（旧安装包、旧日志、旧版缓存等，备份中会保留）”（默认勾选）
  - “完成后自动重启 OpenCode Desktop”（默认勾选）
- 按钮：
  - **开始搬迁**：确认后自动执行完整流程，日志实时显示在窗口下方
  - **恢复备份**：从备份还原到原始位置（撤销搬迁），详见下方“恢复功能”
  - **打开备份目录**：成功后可直接打开本次备份文件夹
- 选定的 OpenCodeDev 目录自动保存到 exe 同目录的 `OpenCodeMigrate.ini`，下次启动沿用；首次默认读取当前 DevRoot 设置（`%USERPROFILE%\.local\share\opencode\devroot\settings.json` 的 `root`）。

## 点击“开始搬迁”后的自动流程

1. 关闭全部 OpenCode 进程（`opencode-desktop`、`opencode-cli`、`opencode-pty`、`OpenCode` 等；先尝试正常关闭窗口，再强制结束并循环确认）。
2. **先备份**全部相关目录到 `<OpenCodeDev>\opencode-backups\backup-YYYYMMDD-HHMMSS\`，包含 `backup-manifest.txt`、`migration.log` 及所有文件；备份校验失败会中止，不改动原目录（拷贝后计数有短暂延迟会自动重试 5 次并二次同步复拷再判定）。
3. 搬迁到 `<OpenCodeDev>\opencode`，把原路径变为 NTFS Junction，并验证 14 个路径：
   - `~/.config/opencode`、`~/.local/share/opencode`、`~/.local/state/opencode`、`~/.cache/opencode`
   - `%APPDATA%/rune-opencode.stable`、`%APPDATA%/ai.opencode.desktop`
   - `%LOCALAPPDATA%/rune-opencode.stable`、`%LOCALAPPDATA%/co.anomaly.opencode`、`%LOCALAPPDATA%/@opencodedesktop-updater`
   - `~/.bun`、`~/.cache`、`~/.codex`、`~/.config`、`~/.local`
   - 支持嵌套 Junction 摘除/重建、旧链接重定向到新目标目录。
4. 验证 14 个链接都指向目标目录。
5. 清理链接目录中的无用缓存/日志（备份中已保留）：
   - `updater\` 下旧安装包/待更新包
   - `data\log\` 旧日志
   - `home\.bun\install\cache`、`home\.cache\forever-launcher`、`home\.cache\opencode-opendock\images`
   - `appdata-legacy` 中旧 CLI 与浏览器/UI 缓存（保留设置、草稿等小文件）
   - `chromium\browser-profile-*\` 指标/着色器/临时缓存
   - `cache\npm\` 每个包只保留最新版本目录，删除旧版本
6. 按勾选自动重启 OpenCode Desktop。

## 恢复功能（从备份还原到原始位置）

点击 **恢复备份** 后：
1. 弹出“从备份恢复”窗口，自动列出 `<OpenCodeDev>\opencode-backups\` 下所有有效备份（含 `opencode` 或 `home` 子目录），按时间倒序显示，也可点“浏览...”手动选择其他备份目录；
2. 点击“开始恢复”并确认后自动执行：
   - 关闭全部 OpenCode 进程；
   - 移除 C 盘原路径上的 Junction 链接；如果原路径当前是真实目录，会先改名为 `<路径>.before-restore-<时间>` 保留，不直接删除；
   - 将备份中的 `opencode\*` 与 `home\*` 复制回原始位置（`%USERPROFILE%\.config\opencode`、`.local\share\opencode`、`.local\state\opencode`、`.cache\opencode`、`%APPDATA%\rune-opencode.stable`、`%APPDATA%\ai.opencode.desktop`、`%LOCALAPPDATA%\rune-opencode.stable`、`%LOCALAPPDATA%\co.anomaly.opencode`、`%LOCALAPPDATA%\@opencodedesktop-updater`、`.bun`、`.cache`、`.codex`、`.config`、`.local`），恢复为真实目录；
   - 按文件数量与字节数校验恢复结果；
   - 按勾选自动重启 OpenCode Desktop；
   - 在备份目录写入 `restore-<时间>.log`。

注意：恢复使用备份时的快照，备份时间之后的新会话/改动不会包含在内；`<OpenCodeDev>\opencode` 搬迁目录与备份文件夹保持不变，不会自动删除。

## 命令行模式（可选，用于自动化/测试）

```cmd
OpenCodeMigrate.exe --headless --target <目标opencode目录> --backup-dir <备份目录>
                    --home <用户目录> --appdata <AppData目录> --localappdata <LocalAppData目录>
                    --no-kill --no-restart --no-clean --log <日志文件>
OpenCodeMigrate.exe --headless-restore --backup-dir <备份目录>
                    --home <用户目录> --appdata <AppData目录> --localappdata <LocalAppData目录>
                    --no-kill --no-restart --log <日志文件>
```

## 注意

- 请直接在资源管理器双击运行 exe，不要在 OpenCode 内置终端里运行（它会关闭 OpenCode）。
- `C:\Users\Administrator\.bun/.cache/.codex/.config/.local` 迁移后是指向 F 盘的 Junction，不要删除；要清理请操作 `<OpenCodeDev>\opencode` 下的真实目录。
- 每次运行都会生成新的备份目录（约 2.4 GB），确认无误后可自行删除旧备份。
