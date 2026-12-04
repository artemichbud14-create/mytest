using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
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
    internal static class Program
    {
        private static readonly Assembly CurrentAsm = typeof(Program).Assembly;

        [STAThread]
        private static void Main()
        {
            AppDomain.CurrentDomain.AssemblyResolve += OnAssemblyResolve;
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            RunApp();
        }

        [MethodImpl(MethodImplOptions.NoInlining)]
        private static void RunApp()
        {
            EnsureNativeLoaderLoaded();
            Application.Run(new MainForm());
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
                string dir = Path.Combine(AppPaths.Root, "bin");
                Directory.CreateDirectory(dir);
                string dllPath = Path.Combine(dir, "WebView2Loader.dll");
                byte[] embedded;
                using (Stream s = CurrentAsm.GetManifestResourceStream("LiteChat.Bin.WebView2Loader.dll"))
                {
                    if (s == null) return;
                    embedded = ReadAllBytes(s);
                }
                if (!File.Exists(dllPath) || new FileInfo(dllPath).Length != embedded.Length)
                {
                    File.WriteAllBytes(dllPath, embedded);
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
        public static readonly string Root = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LiteChat");
    }

    internal static class NativeMethods
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr LoadLibrary(string lpFileName);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);
    }

    public sealed class MainForm : Form
    {
        private const string HostOrigin = "https://appassets.local";
        private readonly WebView2 webView;
        private readonly string boundsFile = Path.Combine(AppPaths.Root, "window.cfg");
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
        private FileStream activeSaveStream;
        private string activeSavePath;
        private string activeSaveReqId;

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

            webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(23, 26, 36),
            };
            Controls.Add(webView);
            LoadWindowBounds();
            Shown += async (s, e) => await InitializeAsync();
            FormClosing += (s, e) =>
            {
                CloseSaveStream(false);
                SaveWindowBounds();
            };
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

        private async Task InitializeAsync()
        {
            try
            {
                string userData = Path.Combine(AppPaths.Root, "WebView2Data");
                Directory.CreateDirectory(userData);
                var env = await CoreWebView2Environment.CreateAsync(null, userData);
                await webView.EnsureCoreWebView2Async(env);

                var core = webView.CoreWebView2;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = false;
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

                webView.Source = new Uri(HostOrigin + "/index.html");
            }
            catch (WebView2RuntimeNotFoundException)
            {
                var res = MessageBox.Show(
                    "Для работы LiteChat нужен компонент Microsoft Edge WebView2 Runtime.\n" +
                    "На Windows 11 и большинстве Windows 10 он уже установлен.\n\n" +
                    "Открыть страницу загрузки WebView2 Runtime?",
                    "LiteChat — требуется WebView2",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Information);
                if (res == DialogResult.Yes)
                {
                    OpenExternal("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
                }
                Close();
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Не удалось запустить LiteChat:\n" + ex.Message,
                    "LiteChat — ошибка запуска",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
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
                // Kind 14 = Screen in newer WebView2 runtimes (not present in all SDK enums).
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
}
