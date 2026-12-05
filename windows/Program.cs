using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Management;
using System.Reflection;
using Microsoft.Win32;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace LiteChat
{
    internal static class StartupOptions
    {
        public static bool SmokeTest;
        public static bool Debug;
        public static string SmokeResultFile;
        public static string UserDataDir;
        public const string HostedFallbackUrl =
            "https://htmlpreview.github.io/?https://github.com/artemichbud14-create/mytest/blob/main/index.html";
        public const string WebView2DownloadUrl = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";
    }

    internal static class Program
    {
        private static readonly Assembly CurrentAsm = typeof(Program).Assembly;

        [STAThread]
        private static void Main(string[] args)
        {
            AppDomain.CurrentDomain.AssemblyResolve += OnAssemblyResolve;
            // MUST run before any HWND is created: WebView2 controller creation fails with 0x8007139F
            // when host process DPI awareness differs from msedgewebview2.exe (scaled displays 125%/150%).
            try { NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4)); } // PER_MONITOR_AWARE_V2
            catch { try { NativeMethods.SetProcessDPIAware(); } catch { } }

            foreach (string a in args ?? new string[0])
            {
                if (string.Equals(a, "--smoke-test", StringComparison.OrdinalIgnoreCase)) StartupOptions.SmokeTest = true;
                else if (string.Equals(a, "--debug", StringComparison.OrdinalIgnoreCase)) StartupOptions.Debug = true;
            }
            if (StartupOptions.SmokeTest)
            {
                string stamp = Guid.NewGuid().ToString("N").Substring(0, 8);
                StartupOptions.UserDataDir = Environment.GetEnvironmentVariable("LITECHAT_SMOKE_UDF");
                if (string.IsNullOrWhiteSpace(StartupOptions.UserDataDir))
                    StartupOptions.UserDataDir = Path.Combine(Path.GetTempPath(), "LiteChatSmoke-" + stamp);
                try
                {
                    Directory.CreateDirectory(StartupOptions.UserDataDir);
                    StartupOptions.UserDataDir = InstanceGuard.CanonicalizeUserDataDir(StartupOptions.UserDataDir);
                }
                catch { }
                StartupOptions.SmokeResultFile = Environment.GetEnvironmentVariable("LITECHAT_SMOKE_RESULT");
                if (string.IsNullOrWhiteSpace(StartupOptions.SmokeResultFile))
                    StartupOptions.SmokeResultFile = Path.Combine(Path.GetTempPath(), "litechat-smoke-" + stamp + ".json");
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            RunApp();
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static void RunApp()
        {
            EnsureNativeLoaderLoaded();
            if (!InstanceGuard.EnsureSingleInstance()) return;
            Application.Run(new MainForm());
            if (StartupOptions.SmokeTest)
            {
                if (Environment.GetEnvironmentVariable("LITECHAT_SMOKE_KEEP_UDF") != "1")
                {
                    try { if (Directory.Exists(StartupOptions.UserDataDir)) Directory.Delete(StartupOptions.UserDataDir, true); } catch { }
                }
                if (!File.Exists(StartupOptions.SmokeResultFile))
                {
                    WriteSmokeResult(false, "Exited before smoke check completed");
                    Environment.ExitCode = 2;
                }
            }
        }

        internal static void WriteSmokeResult(bool ok, string detail)
        {
            if (!StartupOptions.SmokeTest || string.IsNullOrEmpty(StartupOptions.SmokeResultFile)) return;
            try
            {
                string ver = "";
                try { ver = CoreWebView2Environment.GetAvailableBrowserVersionString(); } catch { }
                var payload = new Dictionary<string, object>
                {
                    { "ok", ok }, { "detail", detail }, { "runtime", ver },
                    { "rdp", SystemInformation.TerminalServerSession },
                    { "os", Environment.OSVersion.Version.ToString() },
                    { "dpiAwareness", NativeMethods.GetDpiAwarenessMode() },
                    { "udf", AppPaths.EffectiveUserDataDir },
                    { "ts", DateTime.UtcNow.ToString("o") },
                };
                File.WriteAllText(StartupOptions.SmokeResultFile, new JavaScriptSerializer().Serialize(payload), Encoding.UTF8);
            }
            catch { }
        }

        private static Assembly OnAssemblyResolve(object sender, ResolveEventArgs args)
        {
            string name = new AssemblyName(args.Name).Name;
            string resource = "LiteChat.Bin." + name + ".dll";
            using (Stream s = CurrentAsm.GetManifestResourceStream(resource))
            {
                if (s == null) return null;
                byte[] data = ReadAllBytes(s);
                return Assembly.Load(data);
            }
        }

        private static void EnsureNativeLoaderLoaded()
        {
            try
            {
                byte[] embedded;
                using (Stream s = CurrentAsm.GetManifestResourceStream("LiteChat.Bin.WebView2Loader.dll"))
                {
                    if (s == null) return;
                    embedded = ReadAllBytes(s);
                }
                // Versioned by size so updating LiteChat while an older copy runs never hits a locked DLL.
                string dir = Path.Combine(AppPaths.Root, "bin", embedded.Length.ToString());
                Directory.CreateDirectory(dir);
                string dllPath = Path.Combine(dir, "WebView2Loader.dll");
                if (!File.Exists(dllPath) || new FileInfo(dllPath).Length != embedded.Length)
                {
                    string tmp = dllPath + "." + Process.GetCurrentProcess().Id + ".tmp";
                    File.WriteAllBytes(tmp, embedded);
                    if (!File.Exists(dllPath)) File.Move(tmp, dllPath);
                    else File.Delete(tmp);
                }
                NativeMethods.LoadLibrary(dllPath);
            }
            catch
            {
                // Fall back to default loader probing if anything fails.
            }
        }

        internal static byte[] ReadAllBytes(Stream s)
        {
            using (var ms = new MemoryStream())
            {
                s.CopyTo(ms);
                return ms.ToArray();
            }
        }
    }

    internal static class AppPaths
    {
        public static readonly string Root = ResolveRoot();

        private static string ResolveRoot()
        {
            try
            {
                string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (!string.IsNullOrWhiteSpace(local))
                {
                    string root = Path.Combine(local, "LiteChat");
                    Directory.CreateDirectory(root);
                    return root;
                }
            }
            catch { }
            return Path.Combine(Path.GetTempPath(), "LiteChat");
        }

        /// <summary>
        /// The folder WebView2 actually uses: explicit env/policy overrides take effect inside WebView2Loader,
        /// so lock cleanup & orphan detection MUST inspect the effective folder, not just our default path.
        /// </summary>
        public static string EffectiveUserDataDir
        {
            get
            {
                if (!string.IsNullOrWhiteSpace(StartupOptions.UserDataDir)) return StartupOptions.UserDataDir;
                string env = Environment.GetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER");
                if (!string.IsNullOrWhiteSpace(env)) return env;
                string policy = ReadPolicyUdf(RegistryHive.CurrentUser) ?? ReadPolicyUdf(RegistryHive.LocalMachine);
                if (!string.IsNullOrWhiteSpace(policy)) return policy;
                return Path.Combine(Root, "WebView2Data");
            }
        }

        private static string ReadPolicyUdf(RegistryHive hive)
        {
            try
            {
                using (var baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Registry64))
                using (var k = baseKey.OpenSubKey(@"SOFTWARE\Policies\Microsoft\Edge\WebView2"))
                {
                    return k?.GetValue("UserDataFolder") as string;
                }
            }
            catch { return null; }
        }
    }

    internal static class NativeMethods
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr LoadLibrary(string lpFileName);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("user32.dll")]
        public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern IntPtr GetThreadDpiAwarenessContext();

        [DllImport("user32.dll")]
        public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetLongPathName(string lpszShortPath, StringBuilder lpszLongPath, uint cchBuffer);

        /// <summary>Expands 8.3 short names (e.g. RUNNER~1 / ARTEM~1) so UDF comparison matches Chromium's canonical path.</summary>
        public static string ToLongPath(string path)
        {
            if (string.IsNullOrWhiteSpace(path)) return path;
            try
            {
                var sb = new StringBuilder(1024);
                uint len = GetLongPathName(path, sb, (uint)sb.Capacity);
                if (len > 0 && len < sb.Capacity) return sb.ToString();
                if (len > 0)
                {
                    sb = new StringBuilder((int)len + 2);
                    if (GetLongPathName(path, sb, (uint)sb.Capacity) > 0) return sb.ToString();
                }
            }
            catch { }
            return path;
        }

        public static string GetDpiAwarenessMode()
        {
            try
            {
                int v = GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext());
                // -1 invalid, 0 unaware, 1 system, 2 per-monitor
                return v == 2 ? "PerMonitorV2(2)" : v.ToString();
            }
            catch { return "unknown"; }
        }
    }

    /// <summary>
    /// Finds WebView2 browser processes attached to our effective user-data folder via WMI (regardless of
    /// whether the host exe is named LiteChat.exe, "LiteChat (1).exe" or anything else) and resolves their
    /// host process through ParentProcessId. Prevents UDF/option/DPI mismatch (0x8007139F).
    /// </summary>
    internal static class InstanceGuard
    {
        private sealed class Wv2Proc
        {
            public int Pid;
            public int ParentPid;
            public string CommandLine;
            public bool IsBrowserRoot => string.IsNullOrEmpty(CommandLine) || CommandLine.IndexOf("--type=", StringComparison.OrdinalIgnoreCase) < 0;
        }

        private static string NormalizeDir(string p)
        {
            if (string.IsNullOrWhiteSpace(p)) return "";
            p = Environment.ExpandEnvironmentVariables(p.Trim().Trim('"'));
            p = p.Replace("${local_app_data}", Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData))
                 .Replace("${user_profile}", Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
            try { p = Path.GetFullPath(p); } catch { }
            p = NativeMethods.ToLongPath(p);
            if (p.StartsWith(@"\\?\", StringComparison.Ordinal)) p = p.Substring(4);
            return p.TrimEnd('\\');
        }

        /// <summary>Returns the canonical long path for a UDF (creating it first so 8.3 segments expand).</summary>
        public static string CanonicalizeUserDataDir(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return raw;
            string expanded = Environment.ExpandEnvironmentVariables(raw.Trim().Trim('"'))
                .Replace("${local_app_data}", Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData))
                .Replace("${user_profile}", Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
            string full = Path.GetFullPath(expanded);
            try { Directory.CreateDirectory(full); } catch { }
            string longPath = NativeMethods.ToLongPath(full);
            if (longPath.StartsWith(@"\\?\", StringComparison.Ordinal)) longPath = longPath.Substring(4);
            return longPath.TrimEnd('\\');
        }

        private static List<Wv2Proc> QueryOurWebView2()
        {
            var list = new List<Wv2Proc>();
            try
            {
                string target = NormalizeDir(AppPaths.EffectiveUserDataDir);
                if (string.IsNullOrEmpty(target)) return list;
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, ParentProcessId, CommandLine FROM Win32_Process WHERE Name = 'msedgewebview2.exe'"))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string cmd = mo["CommandLine"] as string;
                        object pidObj = mo["ProcessId"];
                        if (string.IsNullOrEmpty(cmd) || pidObj == null) continue;
                        int idx = cmd.IndexOf("--user-data-dir=", StringComparison.OrdinalIgnoreCase);
                        if (idx < 0) continue;
                        string rest = cmd.Substring(idx + "--user-data-dir=".Length).TrimStart();
                        string rawDir = rest.StartsWith("\"")
                            ? rest.Substring(1, Math.Max(0, rest.IndexOf('"', 1) - 1))
                            : rest.Split(' ')[0];
                        string procDir = NormalizeDir(rawDir);
                        // WebView2Loader appends "\EBWebView" to the app-supplied user-data folder.
                        if (procDir.EndsWith(@"\EBWebView", StringComparison.OrdinalIgnoreCase))
                        {
                            string parent = procDir.Substring(0, procDir.Length - @"\EBWebView".Length);
                            if (string.Equals(parent, target, StringComparison.OrdinalIgnoreCase)) procDir = parent;
                        }
                        if (!string.Equals(procDir, target, StringComparison.OrdinalIgnoreCase)) continue;
                        list.Add(new Wv2Proc
                        {
                            Pid = Convert.ToInt32(pidObj),
                            ParentPid = mo["ParentProcessId"] == null ? 0 : Convert.ToInt32(mo["ParentProcessId"]),
                            CommandLine = cmd,
                        });
                    }
                }
            }
            catch { }
            return list;
        }

        public static string DescribeHolders()
        {
            var procs = QueryOurWebView2();
            if (procs.Count == 0) return "нет (папку никто не держит)";
            var parts = new List<string>();
            foreach (var root in procs)
            {
                if (!root.IsBrowserRoot) continue;
                string hostName = "неизвестно";
                try { using (var hp = Process.GetProcessById(root.ParentPid)) hostName = hp.ProcessName + " (PID " + hp.Id + ")"; }
                catch { hostName = "хозяин завершён, осиротевший PID " + root.Pid; }
                parts.Add(hostName + " -> msedgewebview2 PID " + root.Pid);
            }
            return parts.Count == 0 ? procs.Count + " дочерних процессов" : string.Join("; ", parts.ToArray());
        }

        public static void GuardLog(string message)
        {
            if (!StartupOptions.SmokeTest && !StartupOptions.Debug) return;
            try
            {
                Directory.CreateDirectory(AppPaths.Root);
                File.AppendAllText(
                    Path.Combine(AppPaths.Root, "startup-error.log"),
                    $"[{DateTime.Now:HH:mm:ss.fff}] [guard] {message}\r\n",
                    Encoding.UTF8);
            }
            catch { }
        }

        public static bool EnsureSingleInstance()
        {
            int myPid = Process.GetCurrentProcess().Id;
            GuardLog("startup pid=" + myPid + " udf=" + AppPaths.EffectiveUserDataDir + " holders=" + DescribeHolders());
            var hostPids = new HashSet<int>();
            foreach (var w in QueryOurWebView2())
            {
                if (w.IsBrowserRoot && w.ParentPid > 0 && w.ParentPid != myPid) hostPids.Add(w.ParentPid);
            }
            // Also catch a second copy that is still between process start and browser launch (same exe path).
            try
            {
                string myPath = Process.GetCurrentProcess().MainModule.FileName;
                foreach (var p in Process.GetProcesses())
                {
                    try
                    {
                        if (p.Id == myPid || p.MainModule?.FileName == null) continue;
                        if (string.Equals(p.MainModule.FileName, myPath, StringComparison.OrdinalIgnoreCase)) hostPids.Add(p.Id);
                    }
                    catch { }
                    finally { p.Dispose(); }
                }
            }
            catch { }

            foreach (int pid in hostPids)
            {
                try
                {
                    using (var p = Process.GetProcessById(pid))
                    {
                        if (p.HasExited) continue;
                        if (StartupOptions.SmokeTest || !Environment.UserInteractive)
                        {
                            p.Kill();
                            try { p.WaitForExit(3000); } catch { }
                        }
                        else if (p.MainWindowHandle != IntPtr.Zero)
                        {
                            var choice = MessageBox.Show(
                                "Другая копия LiteChat уже запущена (" + p.ProcessName + ").\n" +
                                "Из-за неё Windows не даёт открыть второе окно на том же профиле (ошибка 0x8007139F).\n\n" +
                                "«Да» — закрыть запущенную копию и открыть эту.\n" +
                                "«Нет» — просто переключиться на уже открытое окно.",
                                "LiteChat уже запущен",
                                MessageBoxButtons.YesNo,
                                MessageBoxIcon.Question);
                            if (choice == DialogResult.No)
                            {
                                NativeMethods.ShowWindowAsync(p.MainWindowHandle, 9); // SW_RESTORE
                                NativeMethods.SetForegroundWindow(p.MainWindowHandle);
                                return false;
                            }
                            p.CloseMainWindow();
                            if (!p.WaitForExit(4000)) p.Kill();
                        }
                        else
                        {
                            p.Kill();
                        }
                    }
                }
                catch { }
            }
            GuardLog("terminating hostPids=" + string.Join(",", hostPids.ToArray()));
            StopOurWebView2Processes(force: true);
            ClearStaleLocks();
            GuardLog("after cleanup holders=" + DescribeHolders());
            return true;
        }

        private static Dictionary<int, int> SnapshotProcessParents()
        {
            var map = new Dictionary<int, int>();
            try
            {
                using (var s = new ManagementObjectSearcher("SELECT ProcessId, ParentProcessId FROM Win32_Process"))
                using (var rs = s.Get())
                {
                    foreach (ManagementObject mo in rs)
                    {
                        if (mo["ProcessId"] == null) continue;
                        map[Convert.ToInt32(mo["ProcessId"])] = mo["ParentProcessId"] == null ? 0 : Convert.ToInt32(mo["ParentProcessId"]);
                    }
                }
            }
            catch { }
            return map;
        }

        /// <summary>
        /// Terminates WebView2 browser roots on our UDF plus their entire descendant tree (renderers, GPU,
        /// utility, crashpad-handler) and waits until Windows has torn all of them down before reusing the folder.
        /// </summary>
        public static void StopOurWebView2Processes(bool force = false)
        {
            int myPid = Process.GetCurrentProcess().Id;
            var procs = QueryOurWebView2();
            if (procs.Count == 0) return;
            var tree = SnapshotProcessParents();
            if (!force && procs.Any(w => w.IsBrowserRoot && w.ParentPid > 0 && w.ParentPid != myPid && tree.ContainsKey(w.ParentPid)))
                return; // another live host still owns this UDF

            var toKill = new HashSet<int>();
            foreach (var w in procs) toKill.Add(w.Pid);
            // Expand to all descendants of our browser roots.
            bool added = true;
            while (added)
            {
                added = false;
                foreach (var kv in tree)
                {
                    if (kv.Key != myPid && toKill.Contains(kv.Value) && !toKill.Contains(kv.Key))
                    {
                        toKill.Add(kv.Key);
                        added = true;
                    }
                }
            }
            GuardLog("killing wv2 tree pids=" + string.Join(",", toKill.ToArray()));
            // Kill browser roots first so Chromium does not respawn children, then descendants.
            foreach (var w in procs)
            {
                if (!w.IsBrowserRoot) continue;
                try { Process.GetProcessById(w.Pid).Kill(); } catch { }
            }
            System.Threading.Thread.Sleep(150);
            foreach (int pid in toKill)
            {
                try { Process.GetProcessById(pid).Kill(); } catch { }
            }
            var deadline = DateTime.UtcNow.AddSeconds(6);
            while (DateTime.UtcNow < deadline)
            {
                var left = SnapshotProcessParents();
                if (!toKill.Any(p => left.ContainsKey(p))) break;
                System.Threading.Thread.Sleep(100);
            }
            System.Threading.Thread.Sleep(150);
        }

        /// <summary>Removes crash lock markers only — never touches Local Storage / IndexedDB / account.</summary>
        public static void ClearStaleLocks()
        {
            string udf = AppPaths.EffectiveUserDataDir;
            string[] locks =
            {
                Path.Combine(udf, "lockfile"),
                Path.Combine(udf, "EBWebView", "SingletonLock"),
                Path.Combine(udf, "EBWebView", "SingletonCookie"),
                Path.Combine(udf, "EBWebView", "SingletonSocket"),
            };
            foreach (string f in locks)
            {
                try { if (File.Exists(f)) File.Delete(f); } catch { }
            }
        }
    }

    public sealed class MainForm : Form
    {
        private const string HostOrigin = "https://appassets.local";
        private WebView2 webView;
        private readonly string boundsFile = Path.Combine(AppPaths.Root, "window.cfg");
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
        private FileStream activeSaveStream;
        private string activeSavePath;
        private string activeSaveReqId;
        private bool initInProgress;
        private bool appReady;
        private bool forceSoftwareGpu;
        private bool recovering;
        private string lastInitStage = "запуск";
        private string currentBrowserArgs = "";

        public MainForm()
        {
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            Text = "LiteChat";
            Width = 1080;
            Height = 720;
            MinimumSize = new Size(380, 520);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(23, 26, 36);

            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("LiteChat.app.ico"))
            {
                if (s != null) Icon = new Icon(s);
            }

            CreateWebView();
            LoadWindowBounds();
            Shown += async (s, e) =>
            {
                // Let the window finish layout/maximize before attaching WebView2 (avoids 0x8007139F on zero-size/RDP).
                await Task.Delay(180);
                await InitializeAsync();
            };
            FormClosing += (s, e) =>
            {
                CloseSaveStream(false);
                SaveWindowBounds();
            };
        }

        private void CreateWebView()
        {
            if (webView != null)
            {
                try
                {
                    Controls.Remove(webView);
                    webView.Dispose();
                }
                catch { }
                webView = null;
            }
            webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(23, 26, 36),
            };
            Controls.Add(webView);
            webView.BringToFront();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int useDark = 1;
                NativeMethods.DwmSetWindowAttribute(Handle, 20, ref useDark, sizeof(int));
            }
            catch { /* older Windows */ }
        }

        /// <summary>
        /// Browser args MUST stay identical for every attempt on the same user-data folder while any browser
        /// process may exist — changing them mid-session (e.g. adding --disable-gpu) triggers 0x8007139F.
        /// --no-sandbox is NEVER passed on an interactive user desktop (CI / Session 0 only).
        /// </summary>
        private string BuildBrowserArgs()
        {
            string args = "--no-first-run --no-default-browser-check";
            bool nonInteractive = StartupOptions.SmokeTest || !Environment.UserInteractive;
            if (nonInteractive || forceSoftwareGpu || SystemInformation.TerminalServerSession)
                args += " --disable-gpu";
            if (nonInteractive)
                args += " --no-sandbox";
            return args;
        }

        private async Task AttachWebView2Async(string userData, string browserArgs)
        {
            lastInitStage = "CreateAsync (создание окружения)";
            var opts = new CoreWebView2EnvironmentOptions(browserArgs) { ExclusiveUserDataFolderAccess = true };
            var env = await CoreWebView2Environment.CreateAsync(null, userData, opts);
            lastInitStage = "EnsureCoreWebView2Async (создание контроллера окна)";
            await webView.EnsureCoreWebView2Async(env);
            lastInitStage = "Navigate (загрузка интерфейса)";
            ConfigureCore(webView.CoreWebView2);
            webView.CoreWebView2.Navigate(HostOrigin + "/index.html");
        }

        private async Task InitializeAsync(bool allowProfileRepair = false)
        {
            if (initInProgress) return;
            initInProgress = true;
            try
            {
                string userData = InstanceGuard.CanonicalizeUserDataDir(AppPaths.EffectiveUserDataDir);
                if (!string.IsNullOrWhiteSpace(StartupOptions.UserDataDir)) StartupOptions.UserDataDir = userData;
                if (SystemInformation.TerminalServerSession) forceSoftwareGpu = true;
                currentBrowserArgs = BuildBrowserArgs();

                if (allowProfileRepair)
                {
                    CreateWebView();
                    InstanceGuard.StopOurWebView2Processes();
                    MoveProfileAside(userData);
                    await AttachWebView2Async(userData, currentBrowserArgs);
                    return;
                }

                Exception lastError = null;
                int maxAttempts = StartupOptions.SmokeTest ? 4 : 5;
                for (int attempt = 1; attempt <= maxAttempts; attempt++)
                {
                    try
                    {
                        if (attempt > 1)
                        {
                            CreateWebView();
                            InstanceGuard.StopOurWebView2Processes();
                            InstanceGuard.ClearStaleLocks();
                            await Task.Delay(200);
                        }
                        await AttachWebView2Async(userData, currentBrowserArgs);
                        return;
                    }
                    catch (WebView2RuntimeNotFoundException)
                    {
                        throw;
                    }
                    catch (Exception ex)
                    {
                        lastError = ex;
                        LogStartupError(attempt, ex);
                        if (attempt < maxAttempts)
                            await Task.Delay(300 * attempt);
                    }
                }

                throw lastError ?? new InvalidOperationException("Unknown WebView2 initialization error");
            }
            catch (WebView2RuntimeNotFoundException)
            {
                if (StartupOptions.SmokeTest)
                {
                    Program.WriteSmokeResult(false, "WebView2RuntimeNotFoundException");
                    Environment.ExitCode = 2;
                    Close();
                    return;
                }
                var res = MessageBox.Show(
                    this,
                    "Для работы LiteChat нужен компонент Microsoft Edge WebView2 Runtime.\n" +
                    "На Windows 11 и большинстве Windows 10 он уже установлен.\n\n" +
                    "Скачать и установить WebView2 Runtime?",
                    "LiteChat — требуется WebView2",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Information);
                if (res == DialogResult.Yes) OpenExternal(StartupOptions.WebView2DownloadUrl);
                Close();
            }
            catch (Exception ex)
            {
                LogStartupError(0, ex);
                if (StartupOptions.SmokeTest)
                {
                    Program.WriteSmokeResult(false, "[" + lastInitStage + "] " + ex);
                    Environment.ExitCode = 2;
                    Close();
                    return;
                }
                using (var dlg = new StartupErrorDialog(BuildDiagnostics(ex)))
                {
                    DialogResult action = dlg.ShowDialog(this);
                    if (action == DialogResult.Retry)
                    {
                        initInProgress = false;
                        forceSoftwareGpu = true;
                        CreateWebView();
                        InstanceGuard.StopOurWebView2Processes();
                        InstanceGuard.ClearStaleLocks();
                        await InitializeAsync();
                    }
                    else if (action == DialogResult.Yes)
                    {
                        initInProgress = false;
                        forceSoftwareGpu = true;
                        await InitializeAsync(allowProfileRepair: true);
                    }
                    else if (action == DialogResult.Ignore)
                    {
                        OpenExternal(StartupOptions.HostedFallbackUrl);
                        Close();
                    }
                    else if (action == DialogResult.Abort)
                    {
                        OpenExternal(StartupOptions.WebView2DownloadUrl);
                        initInProgress = false;
                    }
                    else
                    {
                        Close();
                    }
                }
            }
            finally
            {
                if (!IsDisposed) initInProgress = false;
            }
        }

        private void ConfigureCore(CoreWebView2 core)
        {
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDevToolsEnabled = StartupOptions.Debug;
            core.Settings.AreBrowserAcceleratorKeysEnabled = StartupOptions.Debug;
            core.Settings.AreDefaultContextMenusEnabled = true;

            core.AddWebResourceRequestedFilter(HostOrigin + "/*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += OnWebResourceRequested;
            core.NavigationStarting += (s, e) =>
            {
                if (!e.Uri.StartsWith(HostOrigin + "/", StringComparison.OrdinalIgnoreCase))
                {
                    e.Cancel = true;
                    OpenExternal(e.Uri);
                }
            };
            core.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                OpenExternal(e.Uri);
            };
            core.PermissionRequested += OnPermissionRequested;
            core.WebMessageReceived += OnWebMessageReceived;
            core.ProcessFailed += async (s, e) =>
            {
                if (recovering || IsDisposed) return;
                // Browser crash / RDP display change: auto-restart WebView2 in software GPU mode, keeping profile intact.
                if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                    e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                {
                    recovering = true;
                    forceSoftwareGpu = true;
                    appReady = false;
                    await Task.Delay(500);
                    CreateWebView();
                    InstanceGuard.StopOurWebView2Processes();
                    recovering = false;
                    await InitializeAsync();
                }
            };
            core.NavigationCompleted += async (s, e) => await OnNavigationCompleted(e);
        }

        private async Task OnNavigationCompleted(CoreWebView2NavigationCompletedEventArgs e)
        {
            if (!e.IsSuccess)
            {
                if (StartupOptions.SmokeTest)
                {
                    Program.WriteSmokeResult(false, "Navigation failed: " + e.WebErrorStatus);
                    Environment.ExitCode = 3;
                    Close();
                }
                return;
            }
            try
            {
                string check = await webView.CoreWebView2.ExecuteScriptAsync(
                    "(function(){var ob=document.getElementById('screen-onboarding');" +
                    "var ap=document.getElementById('screen-app');" +
                    "var cr=document.getElementById('screen-code-ready');" +
                    "var vis=function(el){return !!el && !el.classList.contains('hidden');};" +
                    "return JSON.stringify({ok:vis(ob)||vis(ap)||vis(cr),crypto:!!(window.crypto&&window.crypto.subtle)," +
                    "title:document.title});})()");
                // ExecuteScriptAsync returns the JS string JSON-encoded (escaped quotes); unwrap it first.
                string inner = !string.IsNullOrEmpty(check) && check.StartsWith("\"")
                    ? json.Deserialize<string>(check)
                    : check;
                appReady = inner != null && inner.Contains("\"ok\":true") && inner.Contains("\"crypto\":true");
                if (StartupOptions.SmokeTest)
                {
                    Program.WriteSmokeResult(appReady, inner ?? "null");
                    Environment.ExitCode = appReady ? 0 : 4;
                    int holdMs = 0;
                    int.TryParse(Environment.GetEnvironmentVariable("LITECHAT_SMOKE_HOLD_MS"), out holdMs);
                    if (holdMs > 0) await Task.Delay(Math.Min(holdMs, 60000));
                    Close();
                }
            }
            catch (Exception ex)
            {
                if (StartupOptions.SmokeTest)
                {
                    Program.WriteSmokeResult(false, ex.Message);
                    Environment.ExitCode = 5;
                    Close();
                }
            }
        }

        private static string MoveProfileAside(string userData)
        {
            string backup = userData + ".backup-" + DateTime.Now.ToString("yyyyMMdd-HHmmss");
            if (Directory.Exists(userData)) Directory.Move(userData, backup);
            return backup;
        }

        private static string ReadAppCompatLayers()
        {
            var found = new List<string>();
            foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
            {
                try
                {
                    using (var baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Registry64))
                    using (var k = baseKey.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers"))
                    {
                        if (k == null) continue;
                        foreach (string val in k.GetValueNames())
                        {
                            if (val.IndexOf("litechat", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                val.IndexOf("msedgewebview2", StringComparison.OrdinalIgnoreCase) >= 0)
                                found.Add(hive + ": " + val + " = " + k.GetValue(val));
                        }
                    }
                }
                catch { }
            }
            return found.Count == 0 ? "нет" : string.Join("; ", found.ToArray());
        }

        private string BuildDiagnostics(Exception ex)
        {
            string runtime;
            try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(); }
            catch (Exception rEx) { runtime = "не найден (" + rEx.Message + ")"; }
            var sb = new StringBuilder();
            sb.AppendLine("Ошибка: " + ex.Message);
            sb.AppendLine("HRESULT: 0x" + ex.HResult.ToString("X8"));
            sb.AppendLine("Этап сбоя: " + lastInitStage);
            sb.AppendLine("WebView2 Runtime: " + runtime);
            sb.AppendLine("RDP / удалённый сеанс: " + (SystemInformation.TerminalServerSession ? "да" : "нет"));
            sb.AppendLine("ОС: " + Environment.OSVersion + " (" + (Environment.Is64BitOperatingSystem ? "x64" : "x86") + ")");
            sb.AppendLine("DPI awareness: " + NativeMethods.GetDpiAwarenessMode());
            using (var g = CreateGraphics())
            {
                sb.AppendLine("DPI окна: " + g.DpiX.ToString("0") + " (масштаб " + (g.DpiX / 96.0 * 100).ToString("0") + "%)");
            }
            sb.AppendLine("Версия LiteChat: " + Assembly.GetExecutingAssembly().GetName().Version);
            sb.AppendLine("Папка профиля: " + AppPaths.EffectiveUserDataDir);
            sb.AppendLine("Кто держит папку: " + InstanceGuard.DescribeHolders());
            sb.AppendLine("Аргументы браузера: " + currentBrowserArgs);
            sb.AppendLine("WEBVIEW2_USER_DATA_FOLDER: " + (Environment.GetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER") ?? "—"));
            sb.AppendLine("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: " + (Environment.GetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") ?? "—"));
            sb.AppendLine("AppCompat Layers (DPI-совместимость): " + ReadAppCompatLayers());
            sb.AppendLine();
            sb.AppendLine(ex.ToString());
            return sb.ToString();
        }

        private void LogStartupError(int attempt, Exception ex)
        {
            try
            {
                Directory.CreateDirectory(AppPaths.Root);
                File.AppendAllText(
                    Path.Combine(AppPaths.Root, "startup-error.log"),
                    $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] attempt={attempt} stage={lastInitStage} dpi={NativeMethods.GetDpiAwarenessMode()} holders={InstanceGuard.DescribeHolders()} 0x{ex.HResult:X8} {ex}\r\n\r\n",
                    Encoding.UTF8);
            }
            catch { }
        }

        private void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            try
            {
                var uri = new Uri(e.Request.Uri);
                if (!uri.Host.Equals("appassets.local", StringComparison.OrdinalIgnoreCase)) return;
                string rel = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/'));
                if (string.IsNullOrEmpty(rel)) rel = "index.html";
                if (rel.Contains("..")) return;

                string resourceName = "LiteChat.Web/" + rel.Replace('\\', '/');
                Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName);
                if (stream == null)
                {
                    e.Response = webView.CoreWebView2.Environment.CreateWebResourceResponse(
                        new MemoryStream(Encoding.UTF8.GetBytes("Not found")), 404, "Not Found", "Content-Type: text/plain; charset=utf-8");
                    return;
                }
                string mime = GetMime(rel);
                e.Response = webView.CoreWebView2.Environment.CreateWebResourceResponse(
                    stream, 200, "OK", "Content-Type: " + mime + "\r\nCache-Control: no-cache");
            }
            catch
            {
                // Ignore malformed resource requests.
            }
        }

        private static string GetMime(string path)
        {
            string ext = Path.GetExtension(path).ToLowerInvariant();
            switch (ext)
            {
                case ".html": return "text/html; charset=utf-8";
                case ".js": return "text/javascript; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".png": return "image/png";
                case ".svg": return "image/svg+xml";
                case ".ico": return "image/x-icon";
                case ".webmanifest": return "application/manifest+json; charset=utf-8";
                default: return "application/octet-stream";
            }
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            if (e.Uri.StartsWith(HostOrigin + "/", StringComparison.OrdinalIgnoreCase))
            {
                if (e.PermissionKind == CoreWebView2PermissionKind.Microphone ||
                    e.PermissionKind == CoreWebView2PermissionKind.Camera)
                {
                    e.State = CoreWebView2PermissionState.Allow;
                    e.Handled = true;
                    return;
                }
                // Screen capture permission kind in newer WebView2 runtimes.
                if ((int)e.PermissionKind == 14)
                {
                    e.State = CoreWebView2PermissionState.Allow;
                    e.Handled = true;
                    return;
                }
            }
            if (e.PermissionKind == CoreWebView2PermissionKind.Microphone ||
                e.PermissionKind == CoreWebView2PermissionKind.Camera ||
                e.PermissionKind == CoreWebView2PermissionKind.Geolocation)
            {
                e.State = CoreWebView2PermissionState.Deny;
                e.Handled = true;
            }
        }

        private void PostJson(object obj)
        {
            if (webView.CoreWebView2 != null)
                webView.CoreWebView2.PostWebMessageAsJson(json.Serialize(obj));
        }

        private static string GetStr(Dictionary<string, object> msg, string key, string fallback = "")
        {
            return msg.ContainsKey(key) && msg[key] != null ? Convert.ToString(msg[key]) : fallback;
        }

        private void CloseSaveStream(bool deletePartial)
        {
            if (activeSaveStream == null) return;
            try { activeSaveStream.Flush(); } catch { }
            try { activeSaveStream.Dispose(); } catch { }
            activeSaveStream = null;
            if (deletePartial && !string.IsNullOrEmpty(activeSavePath))
            {
                try { if (File.Exists(activeSavePath)) File.Delete(activeSavePath); } catch { }
            }
            activeSavePath = null;
            activeSaveReqId = null;
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                var msg = json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
                if (msg == null || !msg.ContainsKey("type")) return;
                string type = Convert.ToString(msg["type"]);
                if (type == "saveBackup")
                {
                    string filename = SanitizeFileName(GetStr(msg, "filename", "litechat-backup.txt"));
                    string content = GetStr(msg, "content");
                    using (var dlg = new SaveFileDialog
                    {
                        Title = "Сохранить файл LiteChat",
                        Filter = "Все файлы (*.*)|*.*|Текстовый файл (*.txt)|*.txt",
                        FileName = filename,
                        AddExtension = false,
                        DefaultExt = "txt",
                    })
                    {
                        if (dlg.ShowDialog(this) == DialogResult.OK)
                        {
                            File.WriteAllText(dlg.FileName, content, new UTF8Encoding(false));
                            PostJson(new { type = "toast", text = "Файл сохранён: " + Path.GetFileName(dlg.FileName) });
                        }
                    }
                }
                else if (type == "openExternal")
                {
                    OpenExternal(GetStr(msg, "url"));
                }
                else if (type == "saveFileBegin")
                {
                    string reqId = GetStr(msg, "reqId");
                    if (activeSaveStream != null)
                    {
                        PostJson(new { type = "saveFileReady", reqId, ok = false });
                        return;
                    }
                    string filename = SanitizeFileName(GetStr(msg, "filename", "file.bin"));
                    string ext = Path.GetExtension(filename);
                    string filter = string.IsNullOrEmpty(ext)
                        ? "Все файлы (*.*)|*.*"
                        : string.Format("{0} (*{1})|*{1}|Все файлы (*.*)|*.*", ext.TrimStart('.').ToUpperInvariant(), ext);
                    using (var dlg = new SaveFileDialog
                    {
                        Title = "Сохранить файл из LiteChat",
                        Filter = filter,
                        FileName = filename,
                        AddExtension = true,
                    })
                    {
                        if (dlg.ShowDialog(this) == DialogResult.OK)
                        {
                            try
                            {
                                activeSavePath = dlg.FileName;
                                activeSaveReqId = reqId;
                                activeSaveStream = new FileStream(activeSavePath, FileMode.Create, FileAccess.Write, FileShare.None);
                                PostJson(new { type = "saveFileReady", reqId, ok = true });
                            }
                            catch (Exception openEx)
                            {
                                CloseSaveStream(true);
                                PostJson(new { type = "saveFileReady", reqId, ok = false });
                                MessageBox.Show(this, "Не удалось создать файл:\n" + openEx.Message, "LiteChat", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            }
                        }
                        else
                        {
                            PostJson(new { type = "saveFileReady", reqId, ok = false });
                        }
                    }
                }
                else if (type == "saveFileChunk")
                {
                    string reqId = GetStr(msg, "reqId");
                    if (activeSaveStream != null && reqId == activeSaveReqId)
                    {
                        byte[] bytes = Convert.FromBase64String(GetStr(msg, "d"));
                        activeSaveStream.Write(bytes, 0, bytes.Length);
                    }
                }
                else if (type == "saveFileEnd")
                {
                    string reqId = GetStr(msg, "reqId");
                    CloseSaveStream(false);
                    PostJson(new { type = "fileSaved", reqId, ok = true });
                }
                else if (type == "saveFileCancel")
                {
                    string reqId = GetStr(msg, "reqId");
                    CloseSaveStream(true);
                    PostJson(new { type = "fileSaved", reqId, ok = false, error = "Сохранение отменено" });
                }
            }
            catch (Exception ex)
            {
                CloseSaveStream(true);
                MessageBox.Show(this, "Не удалось сохранить файл:\n" + ex.Message, "LiteChat", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private static string SanitizeFileName(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return "file";
            foreach (char c in Path.GetInvalidFileNameChars()) name = name.Replace(c, '_');
            return name;
        }

        private static void OpenExternal(string url)
        {
            if (string.IsNullOrEmpty(url)) return;
            if (!url.StartsWith("https://", StringComparison.OrdinalIgnoreCase) &&
                !url.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) return;
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { /* ignore */ }
        }

        private void LoadWindowBounds()
        {
            try
            {
                if (!File.Exists(boundsFile)) return;
                string[] p = File.ReadAllText(boundsFile).Split(',');
                if (p.Length < 5) return;
                int x = int.Parse(p[0]), y = int.Parse(p[1]), w = int.Parse(p[2]), h = int.Parse(p[3]);
                bool max = p[4] == "1";
                Rectangle bounds = new Rectangle(x, y, Math.Max(380, w), Math.Max(520, h));
                foreach (Screen screen in Screen.AllScreens)
                {
                    if (screen.WorkingArea.IntersectsWith(bounds))
                    {
                        StartPosition = FormStartPosition.Manual;
                        Bounds = bounds;
                        break;
                    }
                }
                if (max) WindowState = FormWindowState.Maximized;
            }
            catch { /* ignore corrupt settings */ }
        }

        private void SaveWindowBounds()
        {
            try
            {
                Directory.CreateDirectory(AppPaths.Root);
                Rectangle r = WindowState == FormWindowState.Normal ? Bounds : base.RestoreBounds;
                File.WriteAllText(boundsFile, string.Join(",", new[]
                {
                    r.X.ToString(), r.Y.ToString(), r.Width.ToString(), r.Height.ToString(),
                    WindowState == FormWindowState.Maximized ? "1" : "0"
                }));
            }
            catch { /* ignore */ }
        }
    }

    /** Russian actionable startup error dialog (never leaves a dead blank window). */
    internal sealed class StartupErrorDialog : Form
    {
        public StartupErrorDialog(string diagnostics)
        {
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            Text = "LiteChat — ошибка запуска";
            Width = 640;
            Height = 520;
            MinimumSize = new Size(520, 380);
            StartPosition = FormStartPosition.CenterParent;
            BackColor = Color.FromArgb(23, 26, 36);
            ForeColor = Color.White;
            Font = new Font("Segoe UI", 9.5f);

            var title = new Label
            {
                Text = "Не удалось запустить окно LiteChat",
                Font = new Font("Segoe UI", 13f, FontStyle.Bold),
                ForeColor = Color.White,
                AutoSize = false,
                Height = 30,
                Dock = DockStyle.Top,
                Padding = new Padding(16, 14, 16, 0),
            };
            var hint = new Label
            {
                Text = "Обычно помогает «Повторить» (LiteChat сделает это автоматически несколько раз),\n" +
                       "закрытие других копий LiteChat или обновление Microsoft Edge WebView2 Runtime.\n" +
                       "«Открыть в браузере» позволяет продолжить общение прямо сейчас без установки.",
                AutoSize = false,
                Height = 58,
                Dock = DockStyle.Top,
                Padding = new Padding(16, 4, 16, 0),
                ForeColor = Color.FromArgb(203, 213, 225),
            };
            var details = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Dock = DockStyle.Fill,
                Text = diagnostics,
                BackColor = Color.FromArgb(14, 16, 23),
                ForeColor = Color.FromArgb(226, 232, 240),
                Font = new Font("Consolas", 8.5f),
                Margin = new Padding(16),
            };
            var detailWrap = new Panel { Dock = DockStyle.Fill, Padding = new Padding(16, 8, 16, 8) };
            detailWrap.Controls.Add(details);

            var buttons = new FlowLayoutPanel
            {
                Dock = DockStyle.Bottom,
                Height = 86,
                Padding = new Padding(12, 8, 12, 8),
                FlowDirection = FlowDirection.LeftToRight,
                WrapContents = true,
            };
            Button MakeBtn(string text, DialogResult result, bool primary)
            {
                var b = new Button
                {
                    Text = text,
                    AutoSize = true,
                    Height = 32,
                    Padding = new Padding(10, 0, 10, 0),
                    Margin = new Padding(4),
                    FlatStyle = FlatStyle.Flat,
                    BackColor = primary ? Color.FromArgb(99, 102, 241) : Color.FromArgb(39, 44, 60),
                    ForeColor = Color.White,
                    DialogResult = result,
                };
                b.FlatAppearance.BorderColor = Color.FromArgb(75, 85, 110);
                return b;
            }
            buttons.Controls.Add(MakeBtn("Повторить", DialogResult.Retry, true));
            buttons.Controls.Add(MakeBtn("Открыть в браузере", DialogResult.Ignore, false));
            buttons.Controls.Add(MakeBtn("Обновить WebView2", DialogResult.Abort, false));
            var repair = MakeBtn("Новый профиль (с копией)", DialogResult.None, false);
            repair.Click += (s, e) =>
            {
                var ok = MessageBox.Show(
                    this,
                    "Старая папка профиля будет сохранена рядом как WebView2Data.backup-<дата>.\n" +
                    "LiteChat откроется с чистым профилем: чтобы вернуть свой код друга, понадобится\n" +
                    "ключ восстановления LC1-… из «Настроек» (или регистрация нового аккаунта).\n\n" +
                    "Продолжить?",
                    "LiteChat — новый профиль",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning);
                if (ok == DialogResult.Yes)
                {
                    DialogResult = DialogResult.Yes;
                    Close();
                }
            };
            buttons.Controls.Add(repair);
            var copy = MakeBtn("Копировать диагностику", DialogResult.None, false);
            copy.Click += (s, e) =>
            {
                try { Clipboard.SetText(diagnostics); copy.Text = "Скопировано ✓"; } catch { }
            };
            buttons.Controls.Add(copy);
            buttons.Controls.Add(MakeBtn("Выйти", DialogResult.Cancel, false));

            Controls.Add(detailWrap);
            Controls.Add(buttons);
            Controls.Add(hint);
            Controls.Add(title);
            DialogResult = DialogResult.Cancel;
        }
    }
}
