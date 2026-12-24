# DevRoot (`opencode-devroot`)

OpenCode V2 plugin that keeps software and test environments downloaded/installed by OpenCode inside one directory.

Default root: `~/.opencode-devroot` (configured to `F:\OpenCodeDev` in `~/.config/opencode/opencode.json`).

## Layout

```
<root>/
  bin/          launcher shims (on PATH for every OpenCode shell command)
  tools/        extracted portable software (tools/<name>)
  envs/         isolated test environments (envs/<name>)
  cache/        package-manager and build caches
  downloads/    downloaded archives
  tmp/          temp working files
  xdg/          XDG_DATA_HOME / XDG_CACHE_HOME / XDG_STATE_HOME targets
  registry.json installed tools and environments
```

## Shell hook

Every shell command executed by OpenCode gets `PATH` prepended with `<root>/bin` plus standard tool bin dirs, and environment variables so installs and caches land under the root: `NPM_CONFIG_PREFIX`, `NPM_CONFIG_CACHE`, `PNPM_HOME`, `YARN_CACHE_FOLDER`, `BUN_INSTALL`, `PIP_CACHE_DIR`, `PIPX_HOME`, `UV_CACHE_DIR`, `UV_TOOL_DIR`, `UV_PYTHON_INSTALL_DIR`, `PYTHONUSERBASE`, `CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`, `GOMODCACHE`, `GOCACHE`, `GOBIN`, `GRADLE_USER_HOME`, `MAVEN_OPTS`, `GEM_HOME`, `COMPOSER_HOME`, `NUGET_PACKAGES`, `DOTNET_CLI_HOME`, `DENO_DIR`, `MISE_DATA_DIR`, `ASDF_DATA_DIR`, `CONDA_ENVS_PATH`, `CONDA_PKGS_DIRS`, `XDG_*`, `TMP/TEMP/TMPDIR`.

## Tools

- `devroot_status` — show root, injected env vars, installed tools and environments.
- `devroot_install` — download a zip / tar.* archive or single executable into `tools/<name>`, auto-create shims in `bin/`, optional `sha256` verification, record in `registry.json`.
- `devroot_set_root` — change the DevRoot directory from chat (same effect as the Settings row; works on OpenCode Desktop 2.5.x where the `plugin.toml` Settings GUI is not available yet).
- `devroot_remove` — remove a tool or test environment.
- `devroot_env_create` — create a test environment under `envs/<name>` (`plain`, `python`, `node`, `bun`).
- `devroot_env_run` — run a command inside an environment with venv / `node_modules/.bin` and DevRoot variables applied.
- `devroot_mise_install` — install/activate development runtimes (Node.js, Python, Java, Go, Rust, ...) through `mise use -g <specs>` into the unified `miseDir` folder.
- `devroot_mise_status` — show `miseDir`, mise version and installed mise tools.
- `devroot_opencode_storage` — move OpenCode's own config/data/cache/appdata directories to `<root>/opencode` via NTFS junctions (the Settings **搬迁** button calls the same migration).

## Desktop setting (Settings › Plugins › DevRoot)

The plugin ships a GUI part (`gui/plugin.toml`, `gui/init.js`) that adds the **DevRoot 目录** setting under Settings › Plugins. The row lets you pick a folder with the native folder picker or type an absolute path, save it, or reset to the default from `opencode.json`.

- Saving writes `settings.json` under `<data>/opencode/devroot/` (`~/.local/share/opencode/devroot/settings.json` on Windows by default) through the `devroot.setRoot` RPC.
- The setting is read on every shell hook / tool call, so it applies immediately to all projects and existing sessions. Files in the old directory are not moved automatically.
- Resetting to the default removes that settings file, so the `root` option in `opencode.json` is used again.
- The GUI part requests the `server-write` capability to call the plugin's RPC; OpenCode Desktop may ask you to enable it.
- A second row **搬迁 OpenCode 关联目录** has a **搬迁** button. After saving the DevRoot directory, click 搬迁: OpenCode's config/data/state/cache/appdata/chromium/updater directories and the user-home tool folders `~/.bun`, `~/.cache`, `~/.codex`, `~/.config`, `~/.local` are moved to `<DevRoot>/opencode` (`home/<name>` for the home folders) and replaced by junctions. Nested junctions inside those home folders are preserved. The move runs from a background helper after OpenCode exits (it stops the background service, moves, links, and restarts OpenCode); progress is written to `<root>/opencode-migrate/migrate.log`.

RPC methods: `getRoot`, `setRoot` and `migrateOpenCodeStorage` (defined in `rpc.ts`).

## Relocate OpenCode's own config / cache / data (`devroot_opencode_storage`)

`devroot_opencode_storage` (Windows) moves OpenCode's own directories off the C: drive into the DevRoot directory (default `<root>/opencode`) and puts NTFS junctions at the original paths, so OpenCode keeps working while future writes go to the new drive.

- `action: "status"`: list every managed directory with its size and whether it is already linked.
- `action: "migrate"`: schedule the move (options: `target`, `keys`, `restart`, `timeoutSec`). Managed keys: `config`, `data`, `state`, `cache`, `appdata`, `appdata-legacy`, `localappdata`, `chromium`, `updater`, `home-bun`, `home-cache`, `home-codex`, `home-config`, `home-local`.
- `action: "cancel"`: cancel a scheduled migration that is still waiting.

Because SQLite databases, logs and Electron files are locked while OpenCode runs, the move is done by a background PowerShell helper: it waits for OpenCode Desktop to exit, stops the background service, moves each directory with `robocopy /MOVE` (temporarily detaching and then recreating any nested junctions so their targets are never traversed), creates a junction at the old path, and can restart OpenCode Desktop automatically. Progress is written to `<root>/opencode-migrate/migrate.log`.

## Standalone GUI migration tool (`tools/OpenCodeMigrate`)

`tools/OpenCodeMigrate/OpenCodeMigrate.exe` is a standalone Windows Forms tool (source: `Program.cs`, docs: `README.md`) for the same 14-directory relocation, plus backup restore:

- Set the **OpenCodeDev** directory (browse or type; stored in `OpenCodeMigrate.ini`), with live preview of `<OpenCodeDev>\opencode` and `<OpenCodeDev>\opencode-backups\backup-*`.
- **开始搬迁**: closes all OpenCode processes, backs up every managed directory first (`backup-manifest.txt` + `migration.log`, with long-path safe verification), moves data into `<OpenCodeDev>\opencode`, turns the original paths into NTFS junctions (nested junctions reconstructed safely), verifies all links, optionally cleans useless caches/logs, and restarts OpenCode.
- **恢复备份**: lists backups under `<OpenCodeDev>\opencode-backups` (or browse any backup folder), closes OpenCode, removes junctions, restores the backup to the original C: locations as real directories (moving existing real directories aside as `*.before-restore-<time>`), verifies file counts/bytes, writes `restore-<time>.log`, and restarts OpenCode.
- Command-line/automation modes: `--headless` and `--headless-restore` (see `tools/OpenCodeMigrate/README.md`).

## Options (plugins entry in `opencode.json`)

```jsonc
{
  "package": "./devroot",
  "options": {
    "root": "F:\\OpenCodeDev",
    "miseDir": "F:\\GongZuoMuLu\\miseDir", // unified mise directory (default <root>/tools/mise); MISE_DATA_DIR/MISE_CONFIG_DIR/MISE_CACHE_DIR/MISE_STATE_DIR and shims live here
    "redirectTemp": true,        // TMP/TEMP/TMPDIR -> <root>/tmp
    "xdg": true,                 // XDG_DATA_HOME/XDG_CACHE_HOME/XDG_STATE_HOME -> <root>/xdg/*
    "injectInstructions": true,  // tell the model about DevRoot in every session
    "extraEnv": {}               // extra env vars, "${DEVROOT}" expands to root
  }
}
```
