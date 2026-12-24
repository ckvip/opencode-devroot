using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace OpenCodeMigrate
{
    internal sealed class Entry
    {
        public string Key;
        public string Label;
        public string Source;
        public string Destination;
        public bool IsHome;
        public string BackupSub;
        public bool Missed;
        public bool Failed;
        public string Note;
    }

    internal sealed class LinkRecord
    {
        public string Path;
        public string RelativePath;
        public string Target;
        public bool IsDirectory;
    }

    internal sealed class BackupUnit
    {
        public string Key;
        public string Source;
        public string Dest;
        public long Files;
        public long Bytes;
        public int RobocopyExit;
        public bool ok;
    }

    internal sealed class MigrateOptions
    {
        public string TargetBase;
        public string BackupRoot;
        public string HomeDir;
        public string AppDataDir;
        public string LocalAppDataDir;
        public bool Clean = true;
        public bool Restart = true;
        public bool NoKill = false;
    }

    internal sealed class RestoreOptions
    {
        public string BackupDir;
        public string HomeDir;
        public string AppDataDir;
        public string LocalAppDataDir;
        public bool Restart = true;
        public bool NoKill = false;
    }

    internal sealed class RestoreMapping
    {
        public string Key;
        public string Label;
        public string BackupRel;
        public string Source;
        public bool IsHome;
    }

    internal static class Engine
    {
        private const uint FSCTL_GET_REPARSE_POINT = 0x000900A8;
        private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
        private const uint FILE_ATTRIBUTE_DIRECTORY = 0x10;
        private const uint INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
        private const uint FILE_SHARE_ALL = 7;
        private const uint OPEN_EXISTING = 3;
        private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
        private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFileAttributesW(string lpFileName);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool GetFileAttributesExW(string lpFileName, int fInfoLevelId, out WIN32_FILE_ATTRIBUTE_DATA info);

        [StructLayout(LayoutKind.Sequential)]
        private struct WIN32_FILE_ATTRIBUTE_DATA
        {
            public uint FileAttributes;
            public uint CreationTimeLow;
            public uint CreationTimeHigh;
            public uint LastAccessTimeLow;
            public uint LastAccessTimeHigh;
            public uint LastWriteTimeLow;
            public uint LastWriteTimeHigh;
            public uint FileSizeHigh;
            public uint FileSizeLow;
        }

        private static string ToLongPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return path;
            if (path.StartsWith(@"\\?\")) return path;
            if (path.StartsWith(@"\\")) return @"\\?\UNC\" + path.Substring(2);
            return @"\\?\" + path;
        }

        private static uint GetAttributesSafe(string path)
        {
            return GetFileAttributesW(ToLongPath(path));
        }

        private static long GetFileSizeSafe(string path)
        {
            WIN32_FILE_ATTRIBUTE_DATA data;
            if (GetFileAttributesExW(ToLongPath(path), 0, out data))
            {
                return ((long)data.FileSizeHigh << 32) | (long)data.FileSizeLow;
            }
            return -1;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode,
            IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DeviceIoControl(IntPtr hDevice, uint dwIoControlCode, IntPtr lpInBuffer,
            int nInBufferSize, byte[] lpOutBuffer, int nOutBufferSize, out int lpBytesReturned, IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static string homeDir;
        private static string appdataDir;
        private static string localAppdataDir;
        private static string targetBase;
        private static string backupRoot;
        private static string comspec;
        private static bool noKill;
        private static bool noRestart;
        private static bool noClean;
        private static Action<string> logSink;
        private static readonly List<string> logLines = new List<string>();
        private static long cleanFreed;
        private static int cleanFailed;

        public static string LastBackupRoot { get { return backupRoot; } }
        public static string LastTargetBase { get { return targetBase; } }

        private static void Log(string text)
        {
            if (logSink != null)
            {
                try { logSink(text); } catch { }
            }
            else
            {
                Console.WriteLine(text);
            }
            logLines.Add(DateTime.Now.ToString("HH:mm:ss") + " " + text);
        }

        private static string ExpandEnv(string value)
        {
            return Environment.ExpandEnvironmentVariables(value.Trim().Trim('"'));
        }

        private static string TrimPath(string p)
        {
            string full = Path.GetFullPath(p);
            if (full.Length > 3) full = full.TrimEnd('\\');
            return full;
        }

        private static string FormatSize(long bytes)
        {
            double v = bytes;
            string[] units = { "B", "KB", "MB", "GB", "TB" };
            int i = 0;
            while (v >= 1024 && i < units.Length - 1) { v /= 1024.0; i++; }
            if (i == 0) return bytes + " B";
            return v.ToString("0.##") + " " + units[i];
        }

        public static int Run(MigrateOptions opt, Action<string> sink)
        {
            logSink = sink;
            logLines.Clear();
            cleanFreed = 0;
            cleanFailed = 0;

            homeDir = string.IsNullOrEmpty(opt.HomeDir) ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) : TrimPath(opt.HomeDir);
            appdataDir = string.IsNullOrEmpty(opt.AppDataDir) ? Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData) : TrimPath(opt.AppDataDir);
            localAppdataDir = string.IsNullOrEmpty(opt.LocalAppDataDir) ? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) : TrimPath(opt.LocalAppDataDir);
            comspec = Environment.GetEnvironmentVariable("ComSpec");
            if (string.IsNullOrEmpty(comspec)) comspec = "cmd.exe";

            targetBase = TrimPath(Path.GetFullPath(ExpandEnv(opt.TargetBase)));
            noClean = !opt.Clean;
            noRestart = !opt.Restart;
            noKill = opt.NoKill;

            if (!string.IsNullOrEmpty(opt.BackupRoot))
            {
                backupRoot = TrimPath(Path.GetFullPath(opt.BackupRoot));
            }
            else
            {
                string parent = Path.GetDirectoryName(targetBase);
                if (string.IsNullOrEmpty(parent)) parent = targetBase;
                string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
                string candidate = Path.Combine(parent, "opencode-backups", "backup-" + stamp);
                int n = 2;
                while (Directory.Exists(candidate))
                {
                    candidate = Path.Combine(parent, "opencode-backups", "backup-" + stamp + "-" + n);
                    n++;
                }
                backupRoot = candidate;
            }

            Log("================ OpenCode 数据搬迁工具 ================");
            Log("目标目录: " + targetBase);
            Log("备份目录: " + backupRoot);
            Log("用户目录: " + homeDir);
            Log("");

            List<Entry> entries = BuildEntries();

            try
            {
                if (!noKill)
                {
                    Log("[1/5] 关闭所有 OpenCode 进程...");
                    CloseAllOpenCode();
                    Log("");
                }
                else
                {
                    Log("[1/5] 已跳过关闭进程");
                }

                Log("[2/5] 备份当前所有相关文件夹（先备份，后搬迁）...");
                List<BackupUnit> units = BackupAll(entries);
                bool backupOk = true;
                long totalFiles = 0;
                long totalBytes = 0;
                foreach (BackupUnit u in units)
                {
                    if (u.ok) { totalFiles += u.Files; totalBytes += u.Bytes; }
                    else backupOk = false;
                }
                Log("备份完成: " + units.Count + " 个单元，" + totalFiles + " 个文件，" + FormatSize(totalBytes));
                Log("备份路径: " + backupRoot);
                Log("");
                if (!backupOk)
                {
                    Log("备份校验失败，已中止搬迁，原目录未做任何修改。");
                    SaveLog();
                    return 3;
                }

                Log("[3/5] 搬迁文件并建立链接（Junction）...");
                int linkedCount = 0, skippedCount = 0, failedCount = 0;
                foreach (Entry e in entries)
                {
                    try
                    {
                        bool changed;
                        bool ok = MigrateEntry(e, out changed);
                        if (!ok)
                        {
                            failedCount++;
                            e.Failed = true;
                            Log("  [失败] " + e.Label + ": " + (e.Note ?? ""));
                        }
                        else
                        {
                            if (changed) linkedCount++;
                            else skippedCount++;
                            Log("  [完成] " + e.Label + ": " + (e.Note ?? ""));
                        }
                    }
                    catch (Exception ex)
                    {
                        failedCount++;
                        e.Failed = true;
                        e.Note = ex.Message;
                        Log("  [失败] " + e.Label + ": " + ex.Message);
                    }
                }
                Log("");

                Log("[4/5] 验证目录链接...");
                bool verifyOk = true;
                foreach (Entry e in entries)
                {
                    if (e.Missed) { Log("  [跳过] " + e.Label + "（源与目标均不存在）"); continue; }
                    bool ok = IsReparse(e.Source) && PathEquals(NormalizePathString(GetLinkTarget(e.Source)), e.Destination) && Directory.Exists(e.Destination);
                    if (!ok) { verifyOk = false; Log("  [验证失败] " + e.Label + " -> " + e.Destination); }
                    else { Log("  [验证通过] " + e.Source + " -> " + e.Destination); }
                }
                Log("");
                Log("结果: 本次新建/重连 " + linkedCount + " 项，跳过 " + skippedCount + " 项，失败 " + failedCount + " 项。");

                if (noClean)
                {
                    Log("[5/5] 已跳过无用文件清理");
                }
                else if (failedCount == 0 && verifyOk)
                {
                    Log("[5/5] 清理链接目录中的无用缓存/日志...");
                    CleanupUselessFiles();
                }
                else
                {
                    Log("[5/5] 存在搬迁或验证失败项，已跳过无用文件清理。");
                }

                Log("");
                Log("备份保留在: " + backupRoot);
                SaveLog();

                if (!noRestart)
                {
                    Log("正在重启 OpenCode Desktop...");
                    RestartOpenCode();
                }
                return (failedCount == 0 && verifyOk) ? 0 : 2;
            }
            catch (Exception ex)
            {
                Log("发生错误: " + ex.Message);
                try { SaveLog(); } catch { }
                return 1;
            }
        }

        // ------------------------------------------------------------------ restore from backup

        public static int Restore(RestoreOptions opt, Action<string> sink)
        {
            logSink = sink;
            logLines.Clear();
            cleanFreed = 0;
            cleanFailed = 0;

            homeDir = string.IsNullOrEmpty(opt.HomeDir) ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) : TrimPath(opt.HomeDir);
            appdataDir = string.IsNullOrEmpty(opt.AppDataDir) ? Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData) : TrimPath(opt.AppDataDir);
            localAppdataDir = string.IsNullOrEmpty(opt.LocalAppDataDir) ? Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) : TrimPath(opt.LocalAppDataDir);
            comspec = Environment.GetEnvironmentVariable("ComSpec");
            if (string.IsNullOrEmpty(comspec)) comspec = "cmd.exe";
            noRestart = !opt.Restart;
            noKill = opt.NoKill;
            noClean = true;

            string backupDir = Path.GetFullPath(opt.BackupDir.Trim().Trim('"'));
            if (backupDir.Length > 3) backupDir = backupDir.TrimEnd('\\');
            backupRoot = backupDir;

            Log("================ OpenCode 数据恢复工具 ================");
            Log("备份目录: " + backupDir);
            Log("用户目录: " + homeDir);
            Log("");

            if (!Directory.Exists(backupDir))
            {
                Log("备份目录不存在: " + backupDir);
                return 4;
            }
            if (!Directory.Exists(Path.Combine(backupDir, "opencode")) && !Directory.Exists(Path.Combine(backupDir, "home")))
            {
                Log("所选目录不是有效备份（缺少 opencode 或 home 子目录）。");
                return 4;
            }

            try
            {
                if (!noKill)
                {
                    Log("[1/4] 关闭所有 OpenCode 进程...");
                    CloseAllOpenCode();
                    Log("");
                }
                else
                {
                    Log("[1/4] 已跳过关闭进程");
                }

                List<RestoreMapping> mappings = BuildRestoreMappings();
                string stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");

                Log("[2/4] 移除原路径上的链接并准备恢复位置...");
                List<RestoreMapping> prep = new List<RestoreMapping>(mappings);
                prep.Sort(delegate(RestoreMapping a, RestoreMapping b) { return a.Source.Length.CompareTo(b.Source.Length); });
                foreach (RestoreMapping m in prep) PrepareRestoreTarget(m.Source, stamp);
                Log("");

                Log("[3/4] 从备份复制回原始位置...");
                int ok = 0, failed = 0, skipped = 0;
                List<RestoreMapping> ordered = new List<RestoreMapping>();
                foreach (RestoreMapping m in mappings) if (!m.IsHome) ordered.Add(m);
                foreach (RestoreMapping m in mappings) if (m.IsHome) ordered.Add(m);

                foreach (RestoreMapping m in ordered)
                {
                    string bsrc = Path.Combine(backupDir, m.BackupRel);
                    if (!Directory.Exists(bsrc))
                    {
                        Log("  跳过 " + m.Label + "（备份中不存在: " + bsrc + "）");
                        skipped++;
                        continue;
                    }
                    string parent = Path.GetDirectoryName(m.Source);
                    if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent)) Directory.CreateDirectory(parent);
                    bool copied = CopyTreeVerify(bsrc, m.Source);
                    if (copied) ok++;
                    else failed++;
                }
                Log("");

                Log("[4/4] 验证恢复结果...");
                bool verifyOk = true;
                foreach (RestoreMapping m in mappings)
                {
                    string bsrc = Path.Combine(backupDir, m.BackupRel);
                    if (!Directory.Exists(bsrc)) continue;
                    if (IsReparse(m.Source))
                    {
                        verifyOk = false;
                        Log("  [验证失败] 原位置仍是链接: " + m.Source);
                        continue;
                    }
                    long f0, b0, f1, b1;
                    CountTree(bsrc, out f0, out b0);
                    CountTree(m.Source, out f1, out b1);
                    if (!Directory.Exists(m.Source) || f0 != f1 || b0 != b1)
                    {
                        verifyOk = false;
                        Log("  [验证失败] " + m.Label + ": 备份 " + f0 + " 个文件/" + FormatSize(b0) + "，原位置 " + f1 + " 个文件/" + FormatSize(b1));
                    }
                    else
                    {
                        Log("  [验证通过] " + m.Label + " -> " + m.Source + " (" + f1 + " 个文件, " + FormatSize(b1) + ")");
                    }
                }
                Log("");
                Log("恢复完成: 成功 " + ok + " 项，跳过 " + skipped + " 项，失败 " + failed + " 项。");
                Log("已恢复到原始位置（真实目录），原 Junction 链接已移除。");
                Log("提示：OpenCodeDev 搬迁目录与备份文件夹未删除。");
                SaveRestoreLog(backupDir);
                if (!noRestart)
                {
                    Log("正在重启 OpenCode Desktop...");
                    RestartOpenCode();
                }
                return (failed == 0 && verifyOk) ? 0 : 2;
            }
            catch (Exception ex)
            {
                Log("发生错误: " + ex.Message);
                try { SaveRestoreLog(backupDir); } catch { }
                return 1;
            }
        }

        private static List<RestoreMapping> BuildRestoreMappings()
        {
            List<RestoreMapping> list = new List<RestoreMapping>();
            AddRestore(list, "config", "OpenCode 配置与插件", Path.Combine("opencode", "config"), Path.Combine(homeDir, ".config", "opencode"), false);
            AddRestore(list, "data", "OpenCode 数据/数据库", Path.Combine("opencode", "data"), Path.Combine(homeDir, ".local", "share", "opencode"), false);
            AddRestore(list, "state", "OpenCode 状态", Path.Combine("opencode", "state"), Path.Combine(homeDir, ".local", "state", "opencode"), false);
            AddRestore(list, "cache", "OpenCode 缓存", Path.Combine("opencode", "cache"), Path.Combine(homeDir, ".cache", "opencode"), false);
            AddRestore(list, "appdata", "Desktop 用户数据", Path.Combine("opencode", "appdata"), Path.Combine(appdataDir, "rune-opencode.stable"), false);
            AddRestore(list, "appdata-legacy", "旧版 Desktop 数据", Path.Combine("opencode", "appdata-legacy"), Path.Combine(appdataDir, "ai.opencode.desktop"), false);
            AddRestore(list, "localappdata", "Desktop 本地数据", Path.Combine("opencode", "localappdata"), Path.Combine(localAppdataDir, "rune-opencode.stable"), false);
            AddRestore(list, "chromium", "Desktop 渲染缓存", Path.Combine("opencode", "chromium"), Path.Combine(localAppdataDir, "co.anomaly.opencode"), false);
            AddRestore(list, "updater", "更新缓存", Path.Combine("opencode", "updater"), Path.Combine(localAppdataDir, "@opencodedesktop-updater"), false);

            AddRestore(list, "home-bun", "Bun 安装缓存 (~/.bun)", Path.Combine("home", "home-bun"), Path.Combine(homeDir, ".bun"), true);
            AddRestore(list, "home-cache", "用户缓存 (~/.cache)", Path.Combine("home", "home-cache"), Path.Combine(homeDir, ".cache"), true);
            AddRestore(list, "home-codex", "Codex 桌面状态 (~/.codex)", Path.Combine("home", "home-codex"), Path.Combine(homeDir, ".codex"), true);
            AddRestore(list, "home-config", "用户配置 (~/.config)", Path.Combine("home", "home-config"), Path.Combine(homeDir, ".config"), true);
            AddRestore(list, "home-local", "用户本地数据 (~/.local)", Path.Combine("home", "home-local"), Path.Combine(homeDir, ".local"), true);
            return list;
        }

        private static void AddRestore(List<RestoreMapping> list, string key, string label, string backupRel, string source, bool isHome)
        {
            RestoreMapping m = new RestoreMapping();
            m.Key = key;
            m.Label = label;
            m.BackupRel = backupRel;
            m.Source = TrimPath(source);
            m.IsHome = isHome;
            list.Add(m);
        }

        private static void PrepareRestoreTarget(string path, string stamp)
        {
            if (IsReparse(path))
            {
                Log("  移除链接: " + path);
                RemoveLink(path);
                return;
            }
            if (Directory.Exists(path))
            {
                string aside = path + ".before-restore-" + stamp;
                int n = 2;
                while (Directory.Exists(aside) || File.Exists(aside))
                {
                    aside = path + ".before-restore-" + stamp + "-" + n;
                    n++;
                }
                Directory.Move(path, aside);
                Log("  现有目录已改名保留: " + path + " -> " + aside);
            }
        }

        private static bool CopyTreeVerify(string src, string dst)
        {
            long f0, b0;
            CountTree(src, out f0, out b0);
            if (!Directory.Exists(dst)) Directory.CreateDirectory(dst);
            int rc = Robocopy(src, dst, "/E /COPY:DAT /DCOPY:DAT /XJ /R:2 /W:2 /NFL /NDL /NJH /NJS /NP");
            long f1, b1;
            CountTree(dst, out f1, out b1);
            for (int attempt = 0; attempt < 5 && (f1 != f0 || b1 != b0); attempt++)
            {
                Thread.Sleep(400);
                CountTree(dst, out f1, out b1);
            }
            if (rc < 8 && (f1 != f0 || b1 != b0))
            {
                int rc2 = Robocopy(src, dst, "/E /COPY:DAT /DCOPY:DAT /XJ /R:2 /W:2 /NFL /NDL /NJH /NJS /NP");
                Thread.Sleep(500);
                CountTree(dst, out f1, out b1);
                if (rc2 > rc) rc = rc2;
            }
            bool ok = rc < 8 && f0 == f1 && b0 == b1;
            Log("  恢复 " + dst + " (" + f0 + " 个文件, " + FormatSize(b0) + ") ... " + (ok ? "OK" : "失败"));
            return ok;
        }

        private static void SaveRestoreLog(string backupDir)
        {
            try
            {
                File.WriteAllLines(Path.Combine(backupDir, "restore-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".log"), logLines.ToArray(), new UTF8Encoding(false));
            }
            catch { }
        }

        private static void SaveLog()
        {
            try
            {
                Directory.CreateDirectory(backupRoot);
                File.WriteAllLines(Path.Combine(backupRoot, "migration.log"), logLines.ToArray(), new UTF8Encoding(false));
            }
            catch { }
        }

        private static void AddEntry(List<Entry> list, string key, string label, string src, string dst, bool isHome)
        {
            Entry e = new Entry();
            e.Key = key;
            e.Label = label;
            e.Source = TrimPath(src);
            e.Destination = TrimPath(dst);
            e.IsHome = isHome;
            e.BackupSub = Path.Combine(isHome ? "home" : "opencode", key);
            list.Add(e);
        }

        private static List<Entry> BuildEntries()
        {
            List<Entry> list = new List<Entry>();
            AddEntry(list, "config", "OpenCode 配置与插件 (~/.config/opencode)", Path.Combine(homeDir, ".config", "opencode"), Path.Combine(targetBase, "config"), false);
            AddEntry(list, "data", "OpenCode 数据/日志/数据库 (~/.local/share/opencode)", Path.Combine(homeDir, ".local", "share", "opencode"), Path.Combine(targetBase, "data"), false);
            AddEntry(list, "state", "OpenCode 状态 (~/.local/state/opencode)", Path.Combine(homeDir, ".local", "state", "opencode"), Path.Combine(targetBase, "state"), false);
            AddEntry(list, "cache", "OpenCode 缓存 (~/.cache/opencode)", Path.Combine(homeDir, ".cache", "opencode"), Path.Combine(targetBase, "cache"), false);
            AddEntry(list, "appdata", "OpenCode Desktop 用户数据 (%APPDATA%/rune-opencode.stable)", Path.Combine(appdataDir, "rune-opencode.stable"), Path.Combine(targetBase, "appdata"), false);
            AddEntry(list, "appdata-legacy", "旧版 Desktop 数据 (%APPDATA%/ai.opencode.desktop)", Path.Combine(appdataDir, "ai.opencode.desktop"), Path.Combine(targetBase, "appdata-legacy"), false);
            AddEntry(list, "localappdata", "Desktop 本地数据 (%LOCALAPPDATA%/rune-opencode.stable)", Path.Combine(localAppdataDir, "rune-opencode.stable"), Path.Combine(targetBase, "localappdata"), false);
            AddEntry(list, "chromium", "Desktop 渲染缓存 (%LOCALAPPDATA%/co.anomaly.opencode)", Path.Combine(localAppdataDir, "co.anomaly.opencode"), Path.Combine(targetBase, "chromium"), false);
            AddEntry(list, "updater", "更新缓存 (%LOCALAPPDATA%/@opencodedesktop-updater)", Path.Combine(localAppdataDir, "@opencodedesktop-updater"), Path.Combine(targetBase, "updater"), false);

            AddEntry(list, "home-bun", "Bun 安装缓存 (~/.bun)", Path.Combine(homeDir, ".bun"), Path.Combine(targetBase, "home", ".bun"), true);
            AddEntry(list, "home-cache", "用户缓存 (~/.cache)", Path.Combine(homeDir, ".cache"), Path.Combine(targetBase, "home", ".cache"), true);
            AddEntry(list, "home-codex", "Codex 桌面状态 (~/.codex)", Path.Combine(homeDir, ".codex"), Path.Combine(targetBase, "home", ".codex"), true);
            AddEntry(list, "home-config", "用户配置 (~/.config)", Path.Combine(homeDir, ".config"), Path.Combine(targetBase, "home", ".config"), true);
            AddEntry(list, "home-local", "用户本地数据 (~/.local)", Path.Combine(homeDir, ".local"), Path.Combine(targetBase, "home", ".local"), true);
            return list;
        }

        // ------------------------------------------------------------------ process close

        private static void CloseAllOpenCode()
        {
            for (int pass = 0; pass < 6; pass++)
            {
                List<Process> targets = new List<Process>();
                int selfPid = Process.GetCurrentProcess().Id;
                foreach (Process p in Process.GetProcesses())
                {
                    try
                    {
                        if (p.Id == selfPid) continue;
                        string name = p.ProcessName ?? "";
                        if (name.IndexOf("opencode", StringComparison.OrdinalIgnoreCase) >= 0) targets.Add(p);
                    }
                    catch { }
                }
                if (targets.Count == 0) break;

                if (pass == 0)
                {
                    foreach (Process p in targets)
                    {
                        try { if (p.MainWindowHandle != IntPtr.Zero) p.CloseMainWindow(); } catch { }
                    }
                    DateTime until = DateTime.Now.AddSeconds(4);
                    while (DateTime.Now < until)
                    {
                        bool any = false;
                        foreach (Process p in targets)
                        {
                            try { if (!p.HasExited) { any = true; break; } } catch { }
                        }
                        if (!any) break;
                        Thread.Sleep(200);
                    }
                }

                foreach (Process p in targets)
                {
                    int pid = -1;
                    try { pid = p.Id; } catch { }
                    try
                    {
                        if (!p.HasExited)
                        {
                            if (pid > 0) RunQuiet("taskkill.exe", "/F /T /PID " + pid);
                            try { if (!p.HasExited) p.Kill(); } catch { }
                            Log("  已关闭 " + p.ProcessName + " (PID " + pid + ")");
                        }
                    }
                    catch { }
                }
                Thread.Sleep(700);
            }

            string[] images = new string[] { "opencode-desktop.exe", "opencode-cli.exe", "opencode-pty.exe", "opencode.exe", "OpenCode.exe" };
            foreach (string img in images) RunQuiet("taskkill.exe", "/F /T /IM " + img);
            Thread.Sleep(700);

            int remaining = 0;
            int self = Process.GetCurrentProcess().Id;
            foreach (Process p in Process.GetProcesses())
            {
                try
                {
                    if (p.Id != self && (p.ProcessName ?? "").IndexOf("opencode", StringComparison.OrdinalIgnoreCase) >= 0) remaining++;
                }
                catch { }
            }
            Log(remaining == 0 ? "  所有 OpenCode 进程已关闭。" : ("  警告：仍有 " + remaining + " 个 OpenCode 进程存活。"));
        }

        // ------------------------------------------------------------------ backup

        private static string GetRealSourceDir(Entry e)
        {
            if (IsReparse(e.Source))
            {
                string t = NormalizePathString(GetLinkTarget(e.Source));
                if (!string.IsNullOrEmpty(t) && Directory.Exists(t)) return t;
                if (Directory.Exists(e.Source)) return e.Source;
                return null;
            }
            if (Directory.Exists(e.Source)) return e.Source;
            return null;
        }

        private static List<BackupUnit> BackupAll(List<Entry> entries)
        {
            Directory.CreateDirectory(backupRoot);
            List<BackupUnit> units = new List<BackupUnit>();

            foreach (Entry e in entries)
            {
                string srcReal = GetRealSourceDir(e);
                string dst = e.Destination;
                bool dstExists = Directory.Exists(dst);
                string live = srcReal;
                if (live == null && dstExists) live = dst;

                if (live != null)
                {
                    BackupUnit u = new BackupUnit();
                    u.Key = e.Key;
                    u.Source = live;
                    u.Dest = Path.Combine(backupRoot, e.BackupSub);
                    units.Add(u);
                }

                if (dstExists && (live == null || !PathEquals(live, dst)))
                {
                    BackupUnit extra = new BackupUnit();
                    extra.Key = e.Key + "-target";
                    extra.Source = dst;
                    extra.Dest = Path.Combine(backupRoot, e.IsHome ? "home-target" : "opencode-target", e.Key);
                    units.Add(extra);
                }
            }

            StringBuilder manifest = new StringBuilder();
            manifest.AppendLine("OpenCode migration backup manifest");
            manifest.AppendLine("Created: " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
            manifest.AppendLine("Target: " + targetBase);
            manifest.AppendLine("Backup: " + backupRoot);
            manifest.AppendLine("Home: " + homeDir);
            manifest.AppendLine();

            foreach (BackupUnit u in units)
            {
                long f0, b0;
                CountTree(u.Source, out f0, out b0);
                Directory.CreateDirectory(Path.GetDirectoryName(u.Dest));
                int rc = Robocopy(u.Source, u.Dest, "/E /COPY:DAT /DCOPY:DAT /XJ /R:2 /W:2 /NFL /NDL /NJH /NJS /NP");
                long f1, b1;
                // NTFS/AV can make freshly copied entries briefly invisible to directory enumeration; retry before failing.
                CountTree(u.Dest, out f1, out b1);
                for (int attempt = 0; attempt < 5 && (f1 != f0 || b1 != b0); attempt++)
                {
                    Thread.Sleep(400);
                    CountTree(u.Dest, out f1, out b1);
                }
                if (rc < 8 && (f1 != f0 || b1 != b0))
                {
                    int rc2 = Robocopy(u.Source, u.Dest, "/E /COPY:DAT /DCOPY:DAT /XJ /R:2 /W:2 /NFL /NDL /NJH /NJS /NP");
                    Thread.Sleep(500);
                    CountTree(u.Dest, out f1, out b1);
                    if (rc2 > rc) rc = rc2;
                }
                u.RobocopyExit = rc;
                u.Files = f0;
                u.Bytes = b0;
                u.ok = rc < 8 && f0 == f1 && b0 == b1;
                Log("  备份 " + u.Key + " (" + f0 + " 个文件, " + FormatSize(b0) + ") ... " + (u.ok ? "OK" : "失败"));
                manifest.AppendLine(string.Format("[{0}] {1} -> {2} | source={3} | backup={4} | files={5}/{6} bytes={7}/{8} robocopy={9}",
                    u.ok ? "OK" : "FAIL", u.Key, "", u.Source, u.Dest, f0, f1, b0, b1, rc));
            }
            try
            {
                File.WriteAllText(Path.Combine(backupRoot, "backup-manifest.txt"), manifest.ToString(), new UTF8Encoding(false));
            }
            catch { }
            return units;
        }

        private static void CountTree(string root, out long files, out long bytes)
        {
            files = 0;
            bytes = 0;
            if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) return;
            Stack<string> stack = new Stack<string>();
            stack.Push(root);
            while (stack.Count > 0)
            {
                string d = stack.Pop();
                string[] items;
                try { items = Directory.GetFileSystemEntries(d); } catch { continue; }
                foreach (string p in items)
                {
                    uint a = GetAttributesSafe(p);
                    if (a == INVALID_FILE_ATTRIBUTES) continue;
                    if ((a & FILE_ATTRIBUTE_REPARSE_POINT) != 0) continue;
                    if ((a & FILE_ATTRIBUTE_DIRECTORY) != 0) stack.Push(p);
                    else
                    {
                        long len = GetFileSizeSafe(p);
                        if (len >= 0) { files++; bytes += len; }
                    }
                }
            }
        }

        // ------------------------------------------------------------------ migration

        private static bool MigrateEntry(Entry e, out bool changed)
        {
            changed = false;
            e.Note = "";
            string src = e.Source;
            string dst = e.Destination;
            string parent = Path.GetDirectoryName(dst);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent)) Directory.CreateDirectory(parent);

            if (IsReparse(src))
            {
                string oldTarget = NormalizePathString(GetLinkTarget(src));
                if (PathEquals(oldTarget, dst))
                {
                    if (!Directory.Exists(dst)) Directory.CreateDirectory(dst);
                    e.Note = "已是指向目标的链接，无需搬迁";
                    return true;
                }
                Log("    现有链接 " + src + " 指向 " + oldTarget + "，改为 " + dst);
                if (!string.IsNullOrEmpty(oldTarget) && Directory.Exists(oldTarget))
                {
                    MoveTree(oldTarget, dst);
                }
                RemoveLink(src);
                CreateJunction(src, dst);
                changed = true;
                e.Note = "已重定向链接 -> " + dst;
                return VerifyEntry(e);
            }

            if (Directory.Exists(src))
            {
                MoveTree(src, dst);
                if (IsReparse(src)) RemoveLink(src);
                else if (Directory.Exists(src)) Directory.Delete(src, true);
                CreateJunction(src, dst);
                changed = true;
                e.Note = "已搬迁并建立链接 -> " + dst;
                return VerifyEntry(e);
            }

            if (Directory.Exists(dst))
            {
                CreateJunction(src, dst);
                changed = true;
                e.Note = "原目录不存在，已直接重建链接 -> " + dst;
                return VerifyEntry(e);
            }

            e.Missed = true;
            e.Note = "源目录与目标目录均不存在，跳过";
            return true;
        }

        private static bool VerifyEntry(Entry e)
        {
            if (!IsReparse(e.Source))
            {
                e.Note = "验证失败：原路径不是链接";
                return false;
            }
            string t = NormalizePathString(GetLinkTarget(e.Source));
            if (!PathEquals(t, e.Destination))
            {
                e.Note = "验证失败：链接指向 " + t;
                return false;
            }
            if (!Directory.Exists(e.Destination))
            {
                e.Note = "验证失败：目标目录不存在";
                return false;
            }
            return true;
        }

        private static void MoveTree(string from, string to)
        {
            string fromFull = TrimPath(from);
            string toFull = TrimPath(to);
            if (!Directory.Exists(fromFull)) return;
            if (!Directory.Exists(toFull)) Directory.CreateDirectory(toFull);

            List<LinkRecord> links = CollectLinks(fromFull);
            if (links.Count > 0)
            {
                Log("    发现 " + links.Count + " 个嵌套链接，先摘除再搬迁");
                foreach (LinkRecord l in links)
                {
                    Log("      嵌套链接 " + l.RelativePath + " -> " + l.Target);
                    RemoveLink(l.Path);
                }
            }

            int rc = Robocopy(fromFull, toFull, "/E /MOVE /XJ /R:2 /W:2 /NFL /NDL /NJH /NJS /NP");
            Log("    robocopy /MOVE: " + fromFull + " -> " + toFull + " ... " + (rc < 8 ? "OK" : ("失败(" + rc + ")")));
            if (rc >= 8) throw new Exception("robocopy 搬迁失败，退出码 " + rc);

            if (Directory.Exists(fromFull))
            {
                try { Directory.Delete(fromFull, true); } catch { }
            }
            if (Directory.Exists(fromFull)) throw new Exception("源目录未能移除: " + fromFull);

            foreach (LinkRecord l in links)
            {
                string newLink = Path.Combine(toFull, l.RelativePath);
                string lp = Path.GetDirectoryName(newLink);
                if (!string.IsNullOrEmpty(lp) && !Directory.Exists(lp)) Directory.CreateDirectory(lp);
                uint a = GetAttributesSafe(newLink);
                if (a != INVALID_FILE_ATTRIBUTES)
                {
                    if ((a & FILE_ATTRIBUTE_REPARSE_POINT) != 0) RemoveLink(newLink);
                    else throw new Exception("目标位置已存在同名真实文件/目录: " + newLink);
                }
                if (l.IsDirectory)
                {
                    CreateJunctionRaw(newLink, l.Target);
                }
                else
                {
                    string o, er;
                    RunProcess(comspec, "/c mklink \"" + newLink + "\" \"" + l.Target + "\"", out o, out er);
                }
            }
        }

        // ------------------------------------------------------------------ cleanup

        private static void CleanupUselessFiles()
        {
            cleanFreed = 0;
            cleanFailed = 0;

            ClearDirChildren(Path.Combine(targetBase, "updater"));
            ClearDirChildren(Path.Combine(targetBase, "data", "log"));
            ClearDirChildren(Path.Combine(targetBase, "home", ".bun", "install", "cache"));
            ClearDirChildren(Path.Combine(targetBase, "home", ".cache", "forever-launcher"));
            ClearDirChildren(Path.Combine(targetBase, "home", ".cache", "opencode-opendock", "images"));

            string legacy = Path.Combine(targetBase, "appdata-legacy");
            string[] legacyJunk = new string[]
            {
                "cli", "Cache", "Code Cache", "compile-cache", "Crashpad",
                "DawnGraphiteCache", "DawnWebGPUCache", "GPUCache", "GPUPersistentCache",
                "GrShaderCache", "logs", "Partitions", "ShaderCache"
            };
            foreach (string name in legacyJunk) DeleteDir(Path.Combine(legacy, name));

            string chromium = Path.Combine(targetBase, "chromium");
            if (Directory.Exists(chromium))
            {
                string[] profileDirs;
                try { profileDirs = Directory.GetDirectories(chromium, "browser-profile-*"); }
                catch { profileDirs = new string[0]; }
                foreach (string profile in profileDirs)
                {
                    string[] junkDirs = new string[]
                    {
                        "BrowserMetrics", "component_crx_cache", "extensions_crx_cache",
                        "GPUPersistentCache", "Safe Browsing", "segmentation_platform", "ShaderCache", "Temp"
                    };
                    foreach (string name in junkDirs) DeleteDir(Path.Combine(profile, name));
                    string[] junkFiles = new string[]
                    {
                        "BrowserMetrics-spare.pma", "debug.log", "engine-host.log", "engine-stderr.log"
                    };
                    foreach (string name in junkFiles) DeleteFile(Path.Combine(profile, name));
                }
            }

            string npmRoot = Path.Combine(targetBase, "cache", "npm");
            if (Directory.Exists(npmRoot))
            {
                string[] packages;
                try { packages = Directory.GetDirectories(npmRoot); }
                catch { packages = new string[0]; }
                foreach (string pkg in packages)
                {
                    string[] versions;
                    try { versions = Directory.GetDirectories(pkg); }
                    catch { continue; }
                    List<string> numeric = new List<string>();
                    foreach (string v in versions)
                    {
                        string name = Path.GetFileName(v);
                        bool allDigits = name.Length > 0;
                        for (int i = 0; i < name.Length; i++) { if (name[i] < '0' || name[i] > '9') { allDigits = false; break; } }
                        if (allDigits) numeric.Add(name);
                    }
                    if (numeric.Count <= 1) continue;
                    numeric.Sort(delegate(string a, string b)
                    {
                        if (a.Length != b.Length) return a.Length.CompareTo(b.Length);
                        return string.CompareOrdinal(a, b);
                    });
                    for (int i = 0; i < numeric.Count - 1; i++)
                    {
                        DeleteDir(Path.Combine(pkg, numeric[i]));
                    }
                }
            }

            Log("  清理完成: 已释放约 " + FormatSize(cleanFreed) + "，保留最新缓存。" +
                (cleanFailed > 0 ? "（" + cleanFailed + " 项未能删除，可能被占用）" : ""));
        }

        private static long DirBytes(string path)
        {
            long f, b;
            CountTree(path, out f, out b);
            return b;
        }

        private static void ClearDirChildren(string dir)
        {
            if (!Directory.Exists(dir)) return;
            string[] items;
            try { items = Directory.GetFileSystemEntries(dir); }
            catch (Exception ex) { Log("  [清理失败] " + dir + ": " + ex.Message); cleanFailed++; return; }
            foreach (string item in items)
            {
                uint a = GetAttributesSafe(item);
                if (a == INVALID_FILE_ATTRIBUTES) continue;
                if ((a & FILE_ATTRIBUTE_REPARSE_POINT) != 0) continue;
                if ((a & FILE_ATTRIBUTE_DIRECTORY) != 0) DeleteDir(item);
                else DeleteFile(item);
            }
        }

        private static void DeleteDir(string dir)
        {
            if (!Directory.Exists(dir)) return;
            long size = DirBytes(dir);
            try
            {
                Directory.Delete(dir, true);
                cleanFreed += size;
                Log("  - 删除 " + dir + " (" + FormatSize(size) + ")");
            }
            catch (Exception ex)
            {
                cleanFailed++;
                Log("  [清理失败] " + dir + ": " + ex.Message);
            }
        }

        private static void DeleteFile(string file)
        {
            if (!File.Exists(file)) return;
            long size = 0;
            try { size = new FileInfo(file).Length; } catch { }
            try
            {
                File.Delete(file);
                cleanFreed += size;
                Log("  - 删除 " + file + " (" + FormatSize(size) + ")");
            }
            catch (Exception ex)
            {
                cleanFailed++;
                Log("  [清理失败] " + file + ": " + ex.Message);
            }
        }

        // ------------------------------------------------------------------ links

        private static bool IsReparse(string path)
        {
            uint a = GetAttributesSafe(path);
            return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        }

        private static string GetLinkTarget(string path)
        {
            IntPtr h = CreateFileW(ToLongPath(path), 0, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
            if (h == new IntPtr(-1) || h == IntPtr.Zero) return "";
            try
            {
                byte[] buf = new byte[16384];
                int returned = 0;
                if (!DeviceIoControl(h, FSCTL_GET_REPARSE_POINT, IntPtr.Zero, 0, buf, buf.Length, out returned, IntPtr.Zero)) return "";
                if (returned < 16) return "";
                uint tag = BitConverter.ToUInt32(buf, 0);
                if (tag == 0xA0000003)
                {
                    int subOff = BitConverter.ToUInt16(buf, 8);
                    int subLen = BitConverter.ToUInt16(buf, 10);
                    if (subLen > 0 && 16 + subOff + subLen <= returned)
                        return CleanLinkTarget(Encoding.Unicode.GetString(buf, 16 + subOff, subLen));
                    int printOff = BitConverter.ToUInt16(buf, 12);
                    int printLen = BitConverter.ToUInt16(buf, 14);
                    if (printLen > 0 && 16 + printOff + printLen <= returned)
                        return CleanLinkTarget(Encoding.Unicode.GetString(buf, 16 + printOff, printLen));
                }
                else if (tag == 0xA000000C)
                {
                    int subOff = BitConverter.ToUInt16(buf, 8);
                    int subLen = BitConverter.ToUInt16(buf, 10);
                    if (subLen > 0 && 20 + subOff + subLen <= returned)
                        return CleanLinkTarget(Encoding.Unicode.GetString(buf, 20 + subOff, subLen));
                    int printOff = BitConverter.ToUInt16(buf, 12);
                    int printLen = BitConverter.ToUInt16(buf, 14);
                    if (printLen > 0 && 20 + printOff + printLen <= returned)
                        return CleanLinkTarget(Encoding.Unicode.GetString(buf, 20 + printOff, printLen));
                }
                return "";
            }
            finally
            {
                CloseHandle(h);
            }
        }

        private static string CleanLinkTarget(string value)
        {
            if (value == null) return "";
            string s = value;
            if (s.StartsWith(@"\??\")) s = s.Substring(4);
            else if (s.StartsWith(@"\\?\")) s = s.Substring(4);
            s = s.Replace('/', '\\');
            if (s.Length > 3) s = s.TrimEnd('\\');
            return s;
        }

        private static string NormalizePathString(string p)
        {
            if (string.IsNullOrEmpty(p)) return "";
            string s = CleanLinkTarget(p.Trim());
            try { s = Path.GetFullPath(s); } catch { }
            if (s.Length > 3) s = s.TrimEnd('\\');
            return s;
        }

        private static bool PathEquals(string a, string b)
        {
            if (a == null || b == null) return false;
            return string.Equals(NormalizePathString(a), NormalizePathString(b), StringComparison.OrdinalIgnoreCase);
        }

        private static List<LinkRecord> CollectLinks(string rootFull)
        {
            List<LinkRecord> result = new List<LinkRecord>();
            Stack<string> stack = new Stack<string>();
            stack.Push(rootFull);
            int rootLen = rootFull.Length;
            while (stack.Count > 0)
            {
                string d = stack.Pop();
                string[] items;
                try { items = Directory.GetFileSystemEntries(d); } catch { continue; }
                foreach (string p in items)
                {
                    uint a = GetAttributesSafe(p);
                    if (a == INVALID_FILE_ATTRIBUTES) continue;
                    if ((a & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                    {
                        LinkRecord rec = new LinkRecord();
                        rec.Path = p;
                        rec.RelativePath = p.Substring(rootLen).TrimStart('\\');
                        rec.Target = CleanLinkTarget(GetLinkTarget(p));
                        rec.IsDirectory = (a & FILE_ATTRIBUTE_DIRECTORY) != 0;
                        result.Add(rec);
                    }
                    else if ((a & FILE_ATTRIBUTE_DIRECTORY) != 0)
                    {
                        stack.Push(p);
                    }
                }
            }
            return result;
        }

        private static void RemoveLink(string path)
        {
            uint a = GetAttributesSafe(path);
            if (a == INVALID_FILE_ATTRIBUTES) return;
            if ((a & FILE_ATTRIBUTE_REPARSE_POINT) == 0) throw new Exception("不是链接，拒绝删除: " + path);
            if ((a & FILE_ATTRIBUTE_DIRECTORY) != 0)
            {
                string o, er;
                int rc = RunProcess(comspec, "/c rmdir \"" + path + "\"", out o, out er);
                if (rc != 0 && GetAttributesSafe(path) != INVALID_FILE_ATTRIBUTES)
                    throw new Exception("删除目录链接失败: " + path + " " + er.Trim());
            }
            else
            {
                File.Delete(path);
            }
            if (GetAttributesSafe(path) != INVALID_FILE_ATTRIBUTES) throw new Exception("链接仍然存在: " + path);
        }

        private static void CreateJunction(string link, string target)
        {
            CreateJunctionRaw(link, target);
            if (!IsReparse(link)) throw new Exception("Junction 未创建: " + link);
            string actual = NormalizePathString(GetLinkTarget(link));
            if (!PathEquals(actual, target)) throw new Exception("Junction 指向不正确: " + actual + " != " + target);
        }

        private static void CreateJunctionRaw(string link, string target)
        {
            string parent = Path.GetDirectoryName(link);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent)) Directory.CreateDirectory(parent);
            string t = NormalizePathString(target);
            if (!Directory.Exists(t)) Directory.CreateDirectory(t);
            string o, er;
            int rc = RunProcess(comspec, "/c mklink /J \"" + link + "\" \"" + t + "\"", out o, out er);
            if (rc != 0) throw new Exception("创建 Junction 失败: " + link + " -> " + t + " " + (o + er).Trim());
        }

        // ------------------------------------------------------------------ process helpers

        private static int Robocopy(string src, string dst, string options)
        {
            string args = "\"" + TrimPath(src) + "\" \"" + TrimPath(dst) + "\" " + options;
            string o, er;
            return RunProcess("robocopy.exe", args, out o, out er);
        }

        private static int RunQuiet(string file, string args)
        {
            string o, er;
            return RunProcess(file, args, out o, out er);
        }

        private static int RunProcess(string file, string args, out string stdout, out string stderr)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = file;
            psi.Arguments = args;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            using (Process p = new Process())
            {
                p.StartInfo = psi;
                p.Start();
                string outText = p.StandardOutput.ReadToEnd();
                string errText = p.StandardError.ReadToEnd();
                p.WaitForExit();
                stdout = outText;
                stderr = errText;
                return p.ExitCode;
            }
        }

        private static void RestartOpenCode()
        {
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = new string[]
            {
                Path.Combine(local, "Programs", "ai.opencode.desktop", "opencode-desktop.exe"),
                Path.Combine(local, "Programs", "ai.opencode.desktop", "OpenCode.exe")
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c))
                {
                    try
                    {
                        ProcessStartInfo psi = new ProcessStartInfo();
                        psi.FileName = c;
                        psi.WorkingDirectory = Path.GetDirectoryName(c);
                        psi.UseShellExecute = true;
                        Process.Start(psi);
                        Log("  已启动 " + c);
                        return;
                    }
                    catch (Exception ex)
                    {
                        Log("  启动失败: " + ex.Message);
                    }
                }
            }
            Log("  未找到 OpenCode Desktop，可手动打开。");
        }
    }

    internal sealed class RestoreChoice
    {
        public string Path;
        public string Display;
        public override string ToString() { return Display; }
    }

    internal sealed class RestoreDialog : Form
    {
        private ComboBox cbo;
        private Label lblPath;
        private Label lblInfo;
        private CheckBox chkRestart;
        private Button btnOk;
        private Button btnCancel;
        private Button btnBrowse;
        private string devRoot;
        public string SelectedBackup = "";
        public bool RestartAfter = true;

        public RestoreDialog(string devRootPath, bool restartDefault)
        {
            devRoot = devRootPath;
            Text = "从备份恢复（还原到原始位置）";
            Font = new Font("Microsoft YaHei UI", 9F);
            ClientSize = new Size(650, 300);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;

            Label lbl = new Label();
            lbl.Text = "选择备份文件夹：";
            lbl.Location = new Point(16, 18);
            lbl.AutoSize = true;
            Controls.Add(lbl);

            cbo = new ComboBox();
            cbo.Location = new Point(16, 44);
            cbo.Size = new Size(510, 26);
            cbo.DropDownStyle = ComboBoxStyle.DropDownList;
            cbo.SelectedIndexChanged += delegate { UpdatePathLabel(); };
            Controls.Add(cbo);

            btnBrowse = new Button();
            btnBrowse.Text = "浏览...";
            btnBrowse.Location = new Point(534, 42);
            btnBrowse.Size = new Size(100, 29);
            btnBrowse.Click += delegate { BrowseBackup(); };
            Controls.Add(btnBrowse);

            lblPath = new Label();
            lblPath.Location = new Point(16, 82);
            lblPath.Size = new Size(618, 20);
            lblPath.AutoEllipsis = true;
            lblPath.ForeColor = Color.FromArgb(100, 100, 100);
            lblPath.Text = "";
            Controls.Add(lblPath);

            lblInfo = new Label();
            lblInfo.Location = new Point(16, 108);
            lblInfo.Size = new Size(618, 62);
            lblInfo.Text = "恢复流程：关闭全部 OpenCode 进程 → 移除原路径上的 Junction 链接 → 把备份复制回原始位置（真实目录）。\r\n注意：备份时间之后的新改动不会包含在内；OpenCodeDev 内的搬迁目录与备份文件夹保持不变。";
            Controls.Add(lblInfo);

            chkRestart = new CheckBox();
            chkRestart.Text = "恢复完成后自动重启 OpenCode Desktop";
            chkRestart.Location = new Point(16, 180);
            chkRestart.AutoSize = true;
            chkRestart.Checked = restartDefault;
            Controls.Add(chkRestart);

            btnOk = new Button();
            btnOk.Text = "开始恢复";
            btnOk.Location = new Point(418, 220);
            btnOk.Size = new Size(110, 34);
            btnOk.Click += delegate { AcceptRestore(); };
            Controls.Add(btnOk);

            btnCancel = new Button();
            btnCancel.Text = "取消";
            btnCancel.Location = new Point(540, 220);
            btnCancel.Size = new Size(94, 34);
            btnCancel.DialogResult = DialogResult.Cancel;
            Controls.Add(btnCancel);

            AcceptButton = btnOk;
            CancelButton = btnCancel;

            LoadBackups();
        }

        private void LoadBackups()
        {
            cbo.Items.Clear();
            try
            {
                string root = Path.Combine(devRoot, "opencode-backups");
                if (Directory.Exists(root))
                {
                    DirectoryInfo[] dirs = new DirectoryInfo(root).GetDirectories();
                    Array.Sort(dirs, delegate(DirectoryInfo a, DirectoryInfo b) { return b.LastWriteTime.CompareTo(a.LastWriteTime); });
                    foreach (DirectoryInfo d in dirs)
                    {
                        if (Directory.Exists(Path.Combine(d.FullName, "opencode")) || Directory.Exists(Path.Combine(d.FullName, "home")))
                        {
                            RestoreChoice c = new RestoreChoice();
                            c.Path = d.FullName;
                            c.Display = d.Name + "    (" + d.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss") + ")";
                            cbo.Items.Add(c);
                        }
                    }
                }
            }
            catch { }
            if (cbo.Items.Count > 0)
            {
                cbo.SelectedIndex = 0;
            }
            else
            {
                lblPath.Text = "未找到备份，请点击“浏览...”手动选择备份文件夹。";
                btnOk.Enabled = false;
            }
        }

        private void AddChoice(string fullPath)
        {
            try
            {
                fullPath = Path.GetFullPath(fullPath);
                if (fullPath.Length > 3) fullPath = fullPath.TrimEnd('\\');
                if (!Directory.Exists(fullPath) ||
                    (!Directory.Exists(Path.Combine(fullPath, "opencode")) && !Directory.Exists(Path.Combine(fullPath, "home"))))
                {
                    MessageBox.Show(this, "所选目录不是有效备份（缺少 opencode 或 home 子目录）。", "无效备份", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                for (int i = 0; i < cbo.Items.Count; i++)
                {
                    RestoreChoice existing = cbo.Items[i] as RestoreChoice;
                    if (existing != null && string.Equals(existing.Path, fullPath, StringComparison.OrdinalIgnoreCase))
                    {
                        cbo.SelectedIndex = i;
                        return;
                    }
                }
                RestoreChoice c = new RestoreChoice();
                c.Path = fullPath;
                c.Display = Path.GetFileName(fullPath) + "    (" + Directory.GetLastWriteTime(fullPath).ToString("yyyy-MM-dd HH:mm:ss") + ")";
                int idx = cbo.Items.Add(c);
                cbo.SelectedIndex = idx;
                btnOk.Enabled = true;
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "备份目录无效：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void BrowseBackup()
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 OpenCode 备份文件夹（包含 opencode / home 子目录）";
                try
                {
                    string root = Path.Combine(devRoot, "opencode-backups");
                    if (Directory.Exists(root)) dlg.SelectedPath = root;
                    RestoreChoice cur = cbo.SelectedItem as RestoreChoice;
                    if (cur != null && Directory.Exists(cur.Path)) dlg.SelectedPath = cur.Path;
                }
                catch { }
                if (dlg.ShowDialog(this) == DialogResult.OK) AddChoice(dlg.SelectedPath);
            }
        }

        private void UpdatePathLabel()
        {
            RestoreChoice cur = cbo.SelectedItem as RestoreChoice;
            if (cur == null)
            {
                lblPath.Text = "";
                btnOk.Enabled = false;
                return;
            }
            lblPath.Text = "路径：" + cur.Path;
            btnOk.Enabled = true;
        }

        private void AcceptRestore()
        {
            RestoreChoice cur = cbo.SelectedItem as RestoreChoice;
            if (cur == null || string.IsNullOrEmpty(cur.Path))
            {
                MessageBox.Show(this, "请先选择一个备份文件夹。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            SelectedBackup = cur.Path;
            RestartAfter = chkRestart.Checked;
            DialogResult = DialogResult.OK;
            Close();
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly string iniPath;
        private TextBox txtDevRoot;
        private Label lblTarget;
        private Label lblBackup;
        private CheckBox chkClean;
        private CheckBox chkRestart;
        private Button btnStart;
        private Button btnRestore;
        private Button btnBrowse;
        private Button btnOpenBackup;
        private ProgressBar progress;
        private Label lblStatus;
        private TextBox txtLog;
        private bool busy;
        private string lastBackupRoot = "";

        public MainForm()
        {
            iniPath = Path.Combine(Path.GetDirectoryName(System.Windows.Forms.Application.ExecutablePath), "OpenCodeMigrate.ini");
            InitializeUi();
            LoadSettings();
            UpdatePreview();
        }

        private void InitializeUi()
        {
            Text = "OpenCode 数据搬迁工具";
            Font = new Font("Microsoft YaHei UI", 9F);
            ClientSize = new Size(940, 680);
            MinimumSize = new Size(780, 540);
            StartPosition = FormStartPosition.CenterScreen;
            try { Icon = Icon.ExtractAssociatedIcon(System.Windows.Forms.Application.ExecutablePath); } catch { }

            GroupBox gb = new GroupBox();
            gb.Text = "迁移设置";
            gb.Location = new Point(12, 12);
            gb.Size = new Size(916, 174);
            gb.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            Controls.Add(gb);

            Label lbl1 = new Label();
            lbl1.Text = "OpenCodeDev 目录：";
            lbl1.Location = new Point(16, 32);
            lbl1.AutoSize = true;
            gb.Controls.Add(lbl1);

            txtDevRoot = new TextBox();
            txtDevRoot.Location = new Point(150, 28);
            txtDevRoot.Size = new Size(660, 26);
            txtDevRoot.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            txtDevRoot.TextChanged += delegate { UpdatePreview(); };
            gb.Controls.Add(txtDevRoot);

            btnBrowse = new Button();
            btnBrowse.Text = "浏览...";
            btnBrowse.Location = new Point(818, 26);
            btnBrowse.Size = new Size(84, 29);
            btnBrowse.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnBrowse.Click += delegate { BrowseDevRoot(); };
            gb.Controls.Add(btnBrowse);

            lblTarget = new Label();
            lblTarget.Location = new Point(150, 63);
            lblTarget.AutoSize = true;
            lblTarget.ForeColor = Color.FromArgb(100, 100, 100);
            gb.Controls.Add(lblTarget);

            lblBackup = new Label();
            lblBackup.Location = new Point(150, 87);
            lblBackup.AutoSize = true;
            lblBackup.ForeColor = Color.FromArgb(100, 100, 100);
            gb.Controls.Add(lblBackup);

            chkClean = new CheckBox();
            chkClean.Text = "搬迁并建立链接后清理无用缓存/日志（旧安装包、旧日志、旧版缓存等，备份中会保留）";
            chkClean.Location = new Point(150, 114);
            chkClean.AutoSize = true;
            chkClean.Checked = true;
            gb.Controls.Add(chkClean);

            chkRestart = new CheckBox();
            chkRestart.Text = "完成后自动重启 OpenCode Desktop";
            chkRestart.Location = new Point(150, 140);
            chkRestart.AutoSize = true;
            chkRestart.Checked = true;
            gb.Controls.Add(chkRestart);

            Panel pnlButtons = new Panel();
            pnlButtons.Location = new Point(12, 194);
            pnlButtons.Size = new Size(916, 54);
            pnlButtons.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            Controls.Add(pnlButtons);

            btnStart = new Button();
            btnStart.Text = "开始搬迁";
            btnStart.Location = new Point(0, 6);
            btnStart.Size = new Size(128, 40);
            btnStart.Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold);
            btnStart.BackColor = Color.FromArgb(0, 120, 212);
            btnStart.ForeColor = Color.White;
            btnStart.FlatStyle = FlatStyle.Flat;
            btnStart.FlatAppearance.BorderSize = 0;
            btnStart.Click += delegate { StartMigration(); };
            pnlButtons.Controls.Add(btnStart);

            btnRestore = new Button();
            btnRestore.Text = "恢复备份";
            btnRestore.Location = new Point(136, 10);
            btnRestore.Size = new Size(112, 32);
            btnRestore.Click += delegate { StartRestore(); };
            pnlButtons.Controls.Add(btnRestore);

            btnOpenBackup = new Button();
            btnOpenBackup.Text = "打开备份目录";
            btnOpenBackup.Location = new Point(256, 10);
            btnOpenBackup.Size = new Size(120, 32);
            btnOpenBackup.Enabled = false;
            btnOpenBackup.Click += delegate
            {
                if (!string.IsNullOrEmpty(lastBackupRoot) && Directory.Exists(lastBackupRoot))
                {
                    try { Process.Start("explorer.exe", "\"" + lastBackupRoot + "\""); } catch { }
                }
            };
            pnlButtons.Controls.Add(btnOpenBackup);

            lblStatus = new Label();
            lblStatus.Text = "就绪：设置 OpenCodeDev 目录后点击“开始搬迁”。";
            lblStatus.Location = new Point(388, 8);
            lblStatus.AutoSize = true;
            pnlButtons.Controls.Add(lblStatus);

            progress = new ProgressBar();
            progress.Location = new Point(388, 30);
            progress.Size = new Size(280, 16);
            progress.Style = ProgressBarStyle.Marquee;
            progress.Visible = false;
            pnlButtons.Controls.Add(progress);

            Panel pnlLog = new Panel();
            pnlLog.Location = new Point(12, 252);
            pnlLog.Size = new Size(916, 416);
            pnlLog.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            Controls.Add(pnlLog);

            txtLog = new TextBox();
            txtLog.Dock = DockStyle.Fill;
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.ScrollBars = ScrollBars.Vertical;
            txtLog.WordWrap = true;
            txtLog.BackColor = Color.FromArgb(30, 30, 30);
            txtLog.ForeColor = Color.Gainsboro;
            txtLog.Font = new Font("Consolas", 9.5F);
            pnlLog.Controls.Add(txtLog);

            FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                if (busy)
                {
                    e.Cancel = true;
                    MessageBox.Show(this, "任务仍在执行，请等待完成后再关闭窗口。", "请稍候", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            };
        }

        private string NormalizeDevRoot(string value)
        {
            string v = (value ?? "").Trim().Trim('"');
            if (string.IsNullOrEmpty(v)) return "";
            v = Environment.ExpandEnvironmentVariables(v);
            v = Path.GetFullPath(v);
            if (v.Length > 3) v = v.TrimEnd('\\');
            return v;
        }

        private void UpdatePreview()
        {
            try
            {
                string devRoot = NormalizeDevRoot(txtDevRoot.Text);
                if (string.IsNullOrEmpty(devRoot)) { lblTarget.Text = "实际搬迁目标：<未设置>"; lblBackup.Text = ""; return; }
                string target = Path.Combine(devRoot, "opencode");
                lblTarget.Text = "实际搬迁目标：" + target;
                lblBackup.Text = "备份位置：" + Path.Combine(devRoot, "opencode-backups", "backup-时间戳");
            }
            catch
            {
                lblTarget.Text = "实际搬迁目标：路径格式无效";
                lblBackup.Text = "";
            }
        }

        private void BrowseDevRoot()
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 OpenCodeDev 目录（其下将存放 opencode 数据目录和 opencode-backups 备份目录）";
                dlg.ShowNewFolderButton = true;
                try { dlg.SelectedPath = NormalizeDevRoot(txtDevRoot.Text); } catch { }
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    txtDevRoot.Text = dlg.SelectedPath;
                }
            }
        }

        private string DefaultDevRoot()
        {
            try
            {
                if (File.Exists(iniPath))
                {
                    foreach (string line in File.ReadAllLines(iniPath, Encoding.UTF8))
                    {
                        string s = line.Trim();
                        if (s.StartsWith("OpenCodeDev=", StringComparison.OrdinalIgnoreCase))
                        {
                            string v = s.Substring("OpenCodeDev=".Length).Trim();
                            if (v.Length > 0) return v;
                        }
                    }
                }
            }
            catch { }

            try
            {
                string settings = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "share", "opencode", "devroot", "settings.json");
                if (File.Exists(settings))
                {
                    string text = File.ReadAllText(settings, Encoding.UTF8);
                    Match m = Regex.Match(text, "\"root\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
                    if (m.Success)
                    {
                        string root = Regex.Unescape(m.Groups[1].Value);
                        if (!string.IsNullOrEmpty(root)) return root;
                    }
                }
            }
            catch { }

            string env = Environment.GetEnvironmentVariable("DEVROOT");
            if (!string.IsNullOrEmpty(env)) return env;
            return @"F:\GongZuoMuLu\OpenCodeDev";
        }

        private void LoadSettings()
        {
            txtDevRoot.Text = DefaultDevRoot();
        }

        private void SaveSettings(string devRoot)
        {
            try
            {
                File.WriteAllText(iniPath, "OpenCodeDev=" + devRoot + "\r\n", new UTF8Encoding(false));
            }
            catch { }
        }

        private void AppendLogSafe(string text)
        {
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action<string>(AppendLog), text); } catch { }
            }
            else
            {
                AppendLog(text);
            }
        }

        private void AppendLog(string text)
        {
            if (txtLog.IsDisposed) return;
            txtLog.AppendText(text + Environment.NewLine);
        }

        private void StartMigration()
        {
            if (busy) return;
            string devRoot;
            try
            {
                devRoot = NormalizeDevRoot(txtDevRoot.Text);
                if (string.IsNullOrEmpty(devRoot))
                {
                    MessageBox.Show(this, "请先设置 OpenCodeDev 目录。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                Directory.CreateDirectory(devRoot);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "OpenCodeDev 目录无效：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string target = Path.Combine(devRoot, "opencode");
            string confirm = "即将执行：\r\n\r\n" +
                "1. 关闭全部 OpenCode 进程\r\n" +
                "2. 备份当前相关文件夹到：" + Path.Combine(devRoot, "opencode-backups") + "\r\n" +
                "3. 搬迁到：" + target + "，并把原目录变成 Junction 链接\r\n" +
                (chkClean.Checked ? "4. 清理链接目录中的无用缓存/日志\r\n" : "4. 不清理缓存\r\n") +
                (chkRestart.Checked ? "5. 完成后自动重启 OpenCode\r\n" : "") +
                "\r\n是否继续？";
            if (MessageBox.Show(this, confirm, "确认搬迁", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK)
                return;

            SaveSettings(devRoot);
            busy = true;
            SetBusy(true);
            txtLog.Clear();
            lastBackupRoot = "";
            btnOpenBackup.Enabled = false;
            AppendLog("开始执行，请稍候...");

            MigrateOptions opt = new MigrateOptions();
            opt.TargetBase = target;
            opt.Clean = chkClean.Checked;
            opt.Restart = chkRestart.Checked;
            opt.NoKill = false;

            Thread t = new Thread(delegate()
            {
                int code = 1;
                try
                {
                    code = Engine.Run(opt, delegate(string s) { AppendLogSafe(s); });
                }
                catch (Exception ex)
                {
                    AppendLogSafe("发生未处理异常: " + ex.Message);
                    code = 1;
                }
                try
                {
                    BeginInvoke(new Action(delegate() { OnMigrationDone(code); }));
                }
                catch { }
            });
            t.IsBackground = true;
            t.Start();
        }

        private void StartRestore()
        {
            if (busy) return;
            string devRoot;
            try
            {
                devRoot = NormalizeDevRoot(txtDevRoot.Text);
                if (string.IsNullOrEmpty(devRoot))
                {
                    MessageBox.Show(this, "请先设置 OpenCodeDev 目录（用于查找 opencode-backups 备份），或直接点击“恢复备份”后浏览选择。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                if (!Directory.Exists(devRoot))
                {
                    MessageBox.Show(this, "OpenCodeDev 目录不存在：" + devRoot, "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "OpenCodeDev 目录无效：" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            using (RestoreDialog dlg = new RestoreDialog(devRoot, chkRestart.Checked))
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                string backupDir = dlg.SelectedBackup;
                bool restart = dlg.RestartAfter;
                string confirm = "即将从以下备份恢复到原始位置：\r\n" + backupDir + "\r\n\r\n" +
                    "1. 关闭全部 OpenCode 进程\r\n" +
                    "2. 移除原路径上的 Junction 链接\r\n" +
                    "3. 将备份复制回 C 盘原始目录（真实目录）\r\n" +
                    (restart ? "4. 完成后自动重启 OpenCode\r\n" : "") +
                    "\r\n注意：备份时间之后的新改动不会包含在内；OpenCodeDev 搬迁目录和备份不会删除。\r\n是否继续？";
                if (MessageBox.Show(this, confirm, "确认恢复", MessageBoxButtons.OKCancel, MessageBoxIcon.Warning) != DialogResult.OK) return;

                busy = true;
                SetBusy(true);
                txtLog.Clear();
                lastBackupRoot = backupDir;
                btnOpenBackup.Enabled = false;
                AppendLog("开始从备份恢复，请稍候...");

                RestoreOptions opt = new RestoreOptions();
                opt.BackupDir = backupDir;
                opt.Restart = restart;
                opt.NoKill = false;

                Thread t = new Thread(delegate()
                {
                    int code = 1;
                    try
                    {
                        code = Engine.Restore(opt, delegate(string s) { AppendLogSafe(s); });
                    }
                    catch (Exception ex)
                    {
                        AppendLogSafe("发生未处理异常: " + ex.Message);
                        code = 1;
                    }
                    try { BeginInvoke(new Action(delegate() { OnRestoreDone(code, backupDir); })); } catch { }
                });
                t.IsBackground = true;
                t.Start();
            }
        }

        private void OnRestoreDone(int code, string backupDir)
        {
            busy = false;
            SetBusy(false);
            if (!string.IsNullOrEmpty(backupDir) && Directory.Exists(backupDir))
            {
                lastBackupRoot = backupDir;
                btnOpenBackup.Enabled = true;
            }
            if (code == 0)
            {
                lblStatus.Text = "恢复完成，已还原到原始位置。";
                MessageBox.Show(this,
                    "恢复完成：备份内容已复制回原始目录（真实目录），原 Junction 链接已移除。\r\n\r\n备份目录：" + backupDir +
                    "\r\n\r\nOpenCodeDev 搬迁目录与备份文件夹保持不变。",
                    "恢复完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            else if (code == 4)
            {
                lblStatus.Text = "恢复失败：备份目录无效。";
                MessageBox.Show(this, "所选备份目录不存在或不是有效备份。", "恢复失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            else
            {
                lblStatus.Text = "恢复失败，请查看日志。";
                MessageBox.Show(this, "恢复过程中出现失败项，请查看日志详情。\r\n\r\n备份目录：" + backupDir, "恢复失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void SetBusy(bool value)
        {
            txtDevRoot.Enabled = !value;
            btnBrowse.Enabled = !value;
            chkClean.Enabled = !value;
            chkRestart.Enabled = !value;
            btnStart.Enabled = !value;
            btnRestore.Enabled = !value;
            if (value) btnOpenBackup.Enabled = false;
            progress.Visible = value;
            if (value)
            {
                progress.Style = ProgressBarStyle.Marquee;
                lblStatus.Text = "正在执行，请稍候...";
            }
        }

        private void OnMigrationDone(int code)
        {
            busy = false;
            SetBusy(false);
            string backup = Engine.LastBackupRoot;
            string target = Engine.LastTargetBase;
            if (!string.IsNullOrEmpty(backup) && Directory.Exists(backup))
            {
                lastBackupRoot = backup;
                btnOpenBackup.Enabled = true;
            }
            if (code == 0)
            {
                lblStatus.Text = "搬迁完成。";
                MessageBox.Show(this,
                    "OpenCode 数据搬迁完成。\r\n\r\n目标目录：" + target +
                    "\r\n备份目录：" + backup +
                    "\r\n\r\n" + (chkRestart.Checked ? "OpenCode 已自动重启。" : "已按设置不自动重启。"),
                    "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            else if (code == 3)
            {
                lblStatus.Text = "备份失败，已中止（原目录未修改）。";
                MessageBox.Show(this,
                    "备份校验失败，已中止搬迁，原目录未做任何修改。\r\n\r\n请查看日志和备份目录：\r\n" + backup,
                    "备份失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            else
            {
                lblStatus.Text = "执行完成，但有失败项，请查看日志。";
                MessageBox.Show(this,
                    "搬迁过程中出现失败项，请查看日志详情。\r\n\r\n目标目录：" + target + "\r\n备份目录：" + backup,
                    "存在失败项", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            if (args.Length > 0 && string.Equals(args[0], "--headless", StringComparison.OrdinalIgnoreCase))
            {
                return RunHeadless(args);
            }
            if (args.Length > 0 && string.Equals(args[0], "--headless-restore", StringComparison.OrdinalIgnoreCase))
            {
                return RunHeadlessRestore(args);
            }
            System.Windows.Forms.Application.EnableVisualStyles();
            System.Windows.Forms.Application.SetCompatibleTextRenderingDefault(false);
            System.Windows.Forms.Application.Run(new MainForm());
            return 0;
        }

        private static int RunHeadless(string[] args)
        {
            string targetArg = null;
            string backupArg = null;
            string homeArg = null;
            string appArg = null;
            string localArg = null;
            string logArg = null;
            bool noKill = false, noRestart = false, noClean = false;

            for (int i = 1; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--target" && i + 1 < args.Length) { targetArg = args[++i]; continue; }
                if (a == "--backup-dir" && i + 1 < args.Length) { backupArg = args[++i]; continue; }
                if (a == "--home" && i + 1 < args.Length) { homeArg = args[++i]; continue; }
                if (a == "--appdata" && i + 1 < args.Length) { appArg = args[++i]; continue; }
                if (a == "--localappdata" && i + 1 < args.Length) { localArg = args[++i]; continue; }
                if (a == "--log" && i + 1 < args.Length) { logArg = args[++i]; continue; }
                if (a == "--no-kill") { noKill = true; continue; }
                if (a == "--no-restart") { noRestart = true; continue; }
                if (a == "--no-clean") { noClean = true; continue; }
            }

            MigrateOptions opt = new MigrateOptions();
            opt.TargetBase = targetArg ?? @"F:\GongZuoMuLu\OpenCodeDev\opencode";
            opt.BackupRoot = backupArg;
            opt.HomeDir = homeArg;
            opt.AppDataDir = appArg;
            opt.LocalAppDataDir = localArg;
            opt.NoKill = noKill;
            opt.Restart = !noRestart;
            opt.Clean = !noClean;

            Action<string> sink = null;
            if (!string.IsNullOrEmpty(logArg))
            {
                try { File.WriteAllText(logArg, "", new UTF8Encoding(false)); } catch { }
                sink = delegate(string s)
                {
                    try { File.AppendAllText(logArg, s + "\r\n", new UTF8Encoding(false)); } catch { }
                };
            }
            return Engine.Run(opt, sink);
        }

        private static int RunHeadlessRestore(string[] args)
        {
            string backupArg = null;
            string homeArg = null;
            string appArg = null;
            string localArg = null;
            string logArg = null;
            bool noKill = false, noRestart = false;

            for (int i = 1; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--backup-dir" && i + 1 < args.Length) { backupArg = args[++i]; continue; }
                if (a == "--home" && i + 1 < args.Length) { homeArg = args[++i]; continue; }
                if (a == "--appdata" && i + 1 < args.Length) { appArg = args[++i]; continue; }
                if (a == "--localappdata" && i + 1 < args.Length) { localArg = args[++i]; continue; }
                if (a == "--log" && i + 1 < args.Length) { logArg = args[++i]; continue; }
                if (a == "--no-kill") { noKill = true; continue; }
                if (a == "--no-restart") { noRestart = true; continue; }
            }

            if (string.IsNullOrEmpty(backupArg)) return 4;
            RestoreOptions opt = new RestoreOptions();
            opt.BackupDir = backupArg;
            opt.HomeDir = homeArg;
            opt.AppDataDir = appArg;
            opt.LocalAppDataDir = localArg;
            opt.NoKill = noKill;
            opt.Restart = !noRestart;

            Action<string> sink = null;
            if (!string.IsNullOrEmpty(logArg))
            {
                try { File.WriteAllText(logArg, "", new UTF8Encoding(false)); } catch { }
                sink = delegate(string s)
                {
                    try { File.AppendAllText(logArg, s + "\r\n", new UTF8Encoding(false)); } catch { }
                };
            }
            return Engine.Restore(opt, sink);
        }
    }
}
