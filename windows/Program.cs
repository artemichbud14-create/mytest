using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Management;
using System.Reflection;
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
            foreach (string a in args ?? new string[0])
            {
                if (string.Equals(a, "--smoke-test", StringComparison.OrdinalIgnoreCase)) StartupOptions.SmokeTest = true;
                else if (string.Equals(a, "--debug", StringComparison.OrdinalIgnoreCase)) StartupOptions.Debug = true;
            }
            if (StartupOptions.SmokeTest)
            {
                string stamp = Guid.NewGuid().ToString("N").Substring(0, 8);
                StartupOptions.UserDataDir = Path.Combine(Path.GetTempPath(), "LiteChatSmoke-" + stamp);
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
            if (!StartupOptions.SmokeTest && !InstanceGuard.EnsureSingleInstance()) return;
            Application.Run(new MainForm());
            if (StartupOptions.SmokeTest)
            {
                try { if (Directory.Exists(StartupOptions.UserDataDir)) Directory.Delete(StartupOptions.UserDataDir, true); } catch { }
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
                    { "rdp", SystemInformation.TerminalServerSession }, { "ts", DateTime.UtcNow.ToString("o") },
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

        public static string UserDataDir => StartupOptions.UserDataDir ?? Path.Combine(Root, "WebView2Data");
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
    }

    /** Prevents two copies fighting over WebView2Data (0x8007139F) and cleans up orphaned renderer processes. */
    internal static class InstanceGuard
    {
        public static bool EnsureSingleInstance()
        {
            int myPid = Process.GetCurrentProcess().Id;
            var others = new List<Process>();
            try
            {
                foreach (var p in Process.GetProcessesByName("LiteChat"))
                {
                    if (p.Id != myPid) others.Add(p);
                }
            }
            catch { }

            foreach (var p in others)
            {
                try
                {
                    if (p.HasExited) continue;
                    if (p.MainWindowHandle != IntPtr.Zero)
                    {
                        var choice = MessageBox.Show(
                            "Другая копия LiteChat уже запущена (возможно, предыдущая версия).\n\n" +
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
                        // Windowless leftover LiteChat process
                        p.Kill();
                    }
                }
                catch { }
            }
            KillOrphanedWebView2();
            ClearStaleLocks();
            return true;
        }

        /// <summary>Kills ONLY msedgewebview2.exe processes bound to our own user-data folder when no LiteChat host is alive.</summary>
        public static void KillOrphanedWebView2()
        {
            try
            {
                bool hostAlive = false;
                int myPid = Process.GetCurrentProcess().Id;
                foreach (var p in Process.GetProcessesByName("LiteChat"))
                {
                    if (p.Id != myPid && !p.HasExited) { hostAlive = true; break; }
                }
                if (hostAlive) return;

                string udf = AppPaths.UserDataDir;
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'msedgewebview2.exe'"))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string cmd = mo["CommandLine"] as string;
                        object pidObj = mo["ProcessId"];
                        if (string.IsNullOrEmpty(cmd) || pidObj == null) continue;
                        if (cmd.IndexOf(udf, StringComparison.OrdinalIgnoreCase) < 0) continue;
                        try { Process.GetProcessById(Convert.ToInt32(pidObj)).Kill(); } catch { }
                    }
                }
            }
            catch { }
        }

        /// <summary>Removes crash lock markers only — never touches Local Storage / IndexedDB / account.</summary>
        public static void ClearStaleLocks()
        {
            string udf = AppPaths.UserDataDir;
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

        public MainForm()
        {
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

        private async Task InitializeAsync(bool allowProfileRepair = false)
        {
            if (initInProgress) return;
            initInProgress = true;
            try
            {
                string userData = AppPaths.UserDataDir;
                Directory.CreateDirectory(userData);
                if (SystemInformation.TerminalServerSession) forceSoftwareGpu = true;

                Exception lastError = null;
                int maxAttempts = StartupOptions.SmokeTest ? 4 : 5;
                for (int attempt = 1; attempt <= maxAttempts; attempt++)
                {
                    try
                    {
                        if (webView.CoreWebView2 != null || attempt > 1)
                        {
                            CreateWebView();
                            await Task.Delay(120);
                        }
                        string baseArgs = "--no-first-run --no-default-browser-check";
                        // Session 0 (Windows service / CI runner) has no interactive desktop: Chromium sandbox & GPU
                        // cannot initialize there. Interactive user desktops always keep the sandbox enabled.
                        bool nonInteractive = StartupOptions.SmokeTest || !Environment.UserInteractive;
                        if (nonInteractive) baseArgs += " --no-sandbox --disable-gpu";
                        var opts = new CoreWebView2EnvironmentOptions(baseArgs);
                        if (forceSoftwareGpu || attempt >= 2)
                        {
                            opts.AdditionalBrowserArguments = baseArgs + " --disable-gpu";
                            forceSoftwareGpu = true;
                        }
                        var env = await CoreWebView2Environment.CreateAsync(null, userData, opts);
                        await webView.EnsureCoreWebView2Async(env);
                        ConfigureCore(webView.CoreWebView2);
                        webView.Source = new Uri(HostOrigin + "/index.html");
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
                        if (attempt == 2)
                        {
                            InstanceGuard.KillOrphanedWebView2();
                            InstanceGuard.ClearStaleLocks();
                        }
                        if (attempt < maxAttempts)
                            await Task.Delay(350 * attempt);
                    }
                }

                if (allowProfileRepair)
                {
                    MoveProfileAside(userData);
                    forceSoftwareGpu = true;
                    var opts = new CoreWebView2EnvironmentOptions("--no-first-run --no-default-browser-check --disable-gpu");
                    CreateWebView();
                    var env = await CoreWebView2Environment.CreateAsync(null, userData, opts);
                    await webView.EnsureCoreWebView2Async(env);
                    ConfigureCore(webView.CoreWebView2);
                    webView.Source = new Uri(HostOrigin + "/index.html");
                    return;
                }
                throw lastError ?? new InvalidOperationException("Unknown WebView2 initialization error");
            }
            catch (WebView2RuntimeNotFoundException)
            {
                if (StartupOptions.SmokeTest)
                {
                    Program.WriteSmokeResult(false, "WebView2RuntimeNotFoundException");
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
                    Program.WriteSmokeResult(false, ex.ToString());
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
                        InstanceGuard.KillOrphanedWebView2();
                        InstanceGuard.ClearStaleLocks();
                        await InitializeAsync();
                    }
                    else if (action == DialogResult.Yes)
                    {
                        initInProgress = false;
                        InstanceGuard.KillOrphanedWebView2();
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

        private string BuildDiagnostics(Exception ex)
        {
            string runtime;
            try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(); }
            catch (Exception rEx) { runtime = "не найден (" + rEx.Message + ")"; }
            var sb = new StringBuilder();
            sb.AppendLine("Ошибка: " + ex.Message);
            sb.AppendLine("HRESULT: 0x" + ex.HResult.ToString("X8"));
            sb.AppendLine("WebView2 Runtime: " + runtime);
            sb.AppendLine("RDP / удалённый сеанс: " + (SystemInformation.TerminalServerSession ? "да" : "нет"));
            sb.AppendLine("ОС: " + Environment.OSVersion + " (" + (Environment.Is64BitOperatingSystem ? "x64" : "x86") + ")");
            sb.AppendLine("Версия LiteChat: " + Assembly.GetExecutingAssembly().GetName().Version);
            sb.AppendLine("Папка профиля: " + AppPaths.UserDataDir);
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
                    $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] attempt={attempt} 0x{ex.HResult:X8} {ex}\r\n\r\n",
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
                        Title = "Сохранить ключ восстановления LiteChat",
                        Filter = "Текстовый файл (*.txt)|*.txt",
                        FileName = filename,
                        AddExtension = true,
                        DefaultExt = "txt",
                    })
                    {
                        if (dlg.ShowDialog(this) == DialogResult.OK)
                        {
                            File.WriteAllText(dlg.FileName, content, new UTF8Encoding(true));
                            PostJson(new { type = "toast", text = "Резервный ключ сохранён" });
                        }
                    }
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
            Text = "LiteChat — ошибка запуска";
            Width = 600;
            Height = 430;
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
