package com.litechat.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.annotation.Nullable;
import androidx.webkit.WebViewAssetLoader;

import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public class MainActivity extends Activity {
    private static final String TAG = "LiteChat";
    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String APP_ORIGIN = "https://" + APP_HOST;
    private static final String START_URL = APP_ORIGIN + "/assets/www/index.html";
    private static final int REQ_CREATE_BACKUP = 7001;
    private static final int REQ_SAVE_BINARY = 7002;
    private static final int REQ_WEBRTC_PERMISSIONS = 7003;

    private WebView webView;
    private WebViewAssetLoader assetLoader;
    private String pendingBackupContent;
    private String pendingBinaryReqId;
    private PermissionRequest pendingWebRtcRequest;
    private volatile boolean callActive = false;
    private AudioManager audioManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Map<String, OutputStream> saveStreams = new HashMap<>();

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applySystemBars(false);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);

        assetLoader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.parseColor("#171A24"));
        setContentView(webView);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.addJavascriptInterface(new JsBridge(), "LiteChatAndroid");
        webView.setWebViewClient(new WebViewClient() {
            @Nullable
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return assetLoader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if (APP_HOST.equals(uri.getHost()) && "https".equalsIgnoreCase(scheme)) return false;
                if ("https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme)) {
                    openExternal(uri);
                    return true;
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                view.evaluateJavascript(
                        "window.dispatchEvent(new Event('litechat-native-ready'));" +
                        "(document.documentElement.getAttribute('data-theme')==='dark'?" +
                        "window.LiteChatAndroid.setThemeDark(true):window.LiteChatAndroid.setThemeDark(false));",
                        null);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage msg) {
                Log.d(TAG, msg.message() + " (" + msg.sourceId() + ":" + msg.lineNumber() + ")");
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                handleWebRtcPermission(request);
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (pendingWebRtcRequest == request) pendingWebRtcRequest = null;
            }
        });

        if (savedInstanceState == null) webView.loadUrl(START_URL);
        else webView.restoreState(savedInstanceState);

        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                networkCallback = new ConnectivityManager.NetworkCallback() {
                    @Override
                    public void onAvailable(Network network) {
                        mainHandler.postDelayed(() -> {
                            if (webView != null) {
                                webView.evaluateJavascript(
                                        "window.__litechatEngine && window.__litechatEngine.heartbeat();", null);
                            }
                        }, 800);
                    }
                };
                cm.registerDefaultNetworkCallback(networkCallback);
            }
        } catch (Exception ignored) {
        }
    }

    /** Grant WebView mic/camera only for our own app origin after Android runtime consent. */
    private void handleWebRtcPermission(PermissionRequest request) {
        Uri origin = request.getOrigin();
        if (origin == null || !APP_HOST.equals(origin.getHost())) {
            request.deny();
            return;
        }
        List<String> missing = new ArrayList<>();
        List<String> grantedResources = new ArrayList<>();
        for (String res : request.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                if (checkSelfPermissionCompat(Manifest.permission.RECORD_AUDIO)) grantedResources.add(res);
                else missing.add(Manifest.permission.RECORD_AUDIO);
            } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                if (checkSelfPermissionCompat(Manifest.permission.CAMERA)) grantedResources.add(res);
                else missing.add(Manifest.permission.CAMERA);
            }
        }
        if (missing.isEmpty()) {
            if (!grantedResources.isEmpty()) request.grant(grantedResources.toArray(new String[0]));
            else request.deny();
            return;
        }
        if (pendingWebRtcRequest != null) pendingWebRtcRequest.deny();
        pendingWebRtcRequest = request;
        try {
            requestPermissions(missing.toArray(new String[0]), REQ_WEBRTC_PERMISSIONS);
        } catch (Exception e) {
            pendingWebRtcRequest = null;
            request.deny();
        }
    }

    private boolean checkSelfPermissionCompat(String perm) {
        return checkCallingOrSelfPermission(perm) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (webView != null) webView.onResume();
        if (requestCode != REQ_WEBRTC_PERMISSIONS) return;
        if (pendingWebRtcRequest == null) {
            // WebView canceled the request while system dialogs were showing; OS permission may now be granted.
            if (webView != null) {
                webView.evaluateJavascript("window.dispatchEvent(new Event('litechat-permissions-granted'));", null);
            }
            return;
        }
        PermissionRequest req = pendingWebRtcRequest;
        pendingWebRtcRequest = null;
        List<String> allowed = new ArrayList<>();
        for (String res : req.getResources()) {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res) && checkSelfPermissionCompat(Manifest.permission.RECORD_AUDIO)) {
                allowed.add(res);
            } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res) && checkSelfPermissionCompat(Manifest.permission.CAMERA)) {
                allowed.add(res);
            }
        }
        if (!allowed.isEmpty()) req.grant(allowed.toArray(new String[0]));
        else req.deny();
    }

    private void routeCallAudio(boolean inCall, boolean speaker) {
        if (audioManager == null) return;
        try {
            if (!inCall) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audioManager.clearCommunicationDevice();
                audioManager.setSpeakerphoneOn(false);
                audioManager.setMode(AudioManager.MODE_NORMAL);
                return;
            }
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                List<AudioDeviceInfo> devices = audioManager.getAvailableCommunicationDevices();
                AudioDeviceInfo chosen = null;
                if (speaker) {
                    for (AudioDeviceInfo d : devices) {
                        if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) { chosen = d; break; }
                    }
                } else {
                    for (AudioDeviceInfo d : devices) {
                        if (d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) { chosen = d; break; }
                    }
                    if (chosen == null) {
                        for (AudioDeviceInfo d : devices) {
                            if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) { chosen = d; break; }
                        }
                    }
                }
                if (chosen != null) audioManager.setCommunicationDevice(chosen);
            } else {
                audioManager.setSpeakerphoneOn(speaker);
            }
        } catch (Exception e) {
            Log.w(TAG, "Audio routing failed", e);
        }
    }

    private void openExternal(Uri uri) {
        try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); }
        catch (ActivityNotFoundException e) {
            Toast.makeText(this, "Не удалось открыть ссылку", Toast.LENGTH_SHORT).show();
        }
    }

    private void applySystemBars(boolean dark) {
        applySystemBars(dark, null);
    }

    private void applySystemBars(boolean dark, @Nullable String bgHex) {
        Window w = getWindow();
        int bg = dark ? Color.parseColor("#171A24") : Color.parseColor("#FFFFFF");
        if (bgHex != null && bgHex.matches("^#[0-9a-fA-F]{6}$")) {
            try { bg = Color.parseColor(bgHex); } catch (Exception ignored) { }
        }
        w.setStatusBarColor(bg);
        w.setNavigationBarColor(bg);
        View decor = w.getDecorView();
        int flags = decor.getSystemUiVisibility();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (dark) flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            else flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (dark) flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            else flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        decor.setSystemUiVisibility(flags);
        if (webView != null) webView.setBackgroundColor(Color.parseColor(dark ? "#0E1017" : "#EEF0F6"));
    }

    @Override
    public void onBackPressed() {
        if (webView == null) { super.onBackPressed(); return; }
        webView.evaluateJavascript(
                "(typeof window.litechatHandleBack === 'function') ? window.litechatHandleBack() : false",
                result -> {
                    if (!"true".equals(result)) moveTaskToBack(true);
                });
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) {
            webView.onResume();
            webView.evaluateJavascript("window.__litechatEngine && window.__litechatEngine.heartbeat();", null);
        }
    }

    @Override
    protected void onPause() {
        if (webView != null) {
            webView.evaluateJavascript("window.__litechatFlush && window.__litechatFlush();", null);
            // Never pause WebView media during a call or while a permission/SAF dialog is open:
            // pausing WebView freezes camera capture and video decoding on Android.
            if (!callActive && pendingWebRtcRequest == null) {
                webView.onPause();
            }
        }
        super.onPause();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        if (webView != null) webView.saveState(outState);
        super.onSaveInstanceState(outState);
    }

    @Override
    protected void onDestroy() {
        routeCallAudio(false, false);
        synchronized (saveStreams) {
            for (OutputStream os : saveStreams.values()) {
                try { os.close(); } catch (Exception ignored) { }
            }
            saveStreams.clear();
        }
        if (networkCallback != null) {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) { }
        }
        if (isFinishing() && webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, @Nullable Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_CREATE_BACKUP && resultCode == RESULT_OK && data != null && data.getData() != null) {
            try (OutputStream os = getContentResolver().openOutputStream(data.getData(), "wt")) {
                if (os != null && pendingBackupContent != null) {
                    os.write(pendingBackupContent.getBytes(StandardCharsets.UTF_8));
                    os.flush();
                    Toast.makeText(this, "Ключ восстановления сохранён", Toast.LENGTH_LONG).show();
                }
            } catch (Exception e) {
                Toast.makeText(this, "Не удалось сохранить файл: " + e.getMessage(), Toast.LENGTH_LONG).show();
            } finally {
                pendingBackupContent = null;
            }
            return;
        }
        if (requestCode == REQ_SAVE_BINARY) {
            String reqId = pendingBinaryReqId;
            pendingBinaryReqId = null;
            boolean ok = false;
            if (reqId != null && resultCode == RESULT_OK && data != null && data.getData() != null) {
                try {
                    OutputStream os = getContentResolver().openOutputStream(data.getData(), "wt");
                    if (os != null) {
                        synchronized (saveStreams) { saveStreams.put(reqId, os); }
                        ok = true;
                    }
                } catch (Exception e) {
                    Log.e(TAG, "openOutputStream failed", e);
                }
            }
            if (webView != null && reqId != null) {
                String safeId = reqId.replaceAll("[^a-zA-Z0-9]", "");
                webView.evaluateJavascript("window.__litechatOnSaveReady('" + safeId + "', " + ok + ");", null);
            }
        }
    }

    private final class JsBridge {
        @JavascriptInterface
        public void shareText(String text) {
            runOnUiThread(() -> {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("text/plain");
                send.putExtra(Intent.EXTRA_SUBJECT, "LiteChat — мой код друга");
                send.putExtra(Intent.EXTRA_TEXT, text);
                startActivity(Intent.createChooser(send, "Поделиться кодом LiteChat"));
            });
        }

        @JavascriptInterface
        public void copyText(String text) {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("LiteChat", text));
        }

        @JavascriptInterface
        public void saveTextFile(String filename, String content) {
            runOnUiThread(() -> {
                pendingBackupContent = content;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("text/plain");
                intent.putExtra(Intent.EXTRA_TITLE, filename);
                try { startActivityForResult(intent, REQ_CREATE_BACKUP); }
                catch (ActivityNotFoundException e) {
                    Toast.makeText(MainActivity.this, "На устройстве нет файлового менеджера", Toast.LENGTH_LONG).show();
                }
            });
        }

        @JavascriptInterface
        public void beginSaveFile(String reqId, String filename, String mime) {
            runOnUiThread(() -> {
                if (pendingBinaryReqId != null) {
                    String safeId = reqId.replaceAll("[^a-zA-Z0-9]", "");
                    if (webView != null) {
                        webView.evaluateJavascript("window.__litechatOnSaveReady('" + safeId + "', false);", null);
                    }
                    return;
                }
                pendingBinaryReqId = reqId;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                String safeMime = (mime == null || !mime.contains("/")) ? "application/octet-stream" : mime.split(";")[0];
                intent.setType(safeMime);
                intent.putExtra(Intent.EXTRA_TITLE, filename);
                try {
                    startActivityForResult(intent, REQ_SAVE_BINARY);
                } catch (ActivityNotFoundException e) {
                    pendingBinaryReqId = null;
                    Toast.makeText(MainActivity.this, "На устройстве нет файлового менеджера", Toast.LENGTH_LONG).show();
                    if (webView != null) {
                        String safeId = reqId.replaceAll("[^a-zA-Z0-9]", "");
                        webView.evaluateJavascript("window.__litechatOnSaveReady('" + safeId + "', false);", null);
                    }
                }
            });
        }

        /** Runs on WebView JavaBridge background thread — safe for disk I/O. */
        @JavascriptInterface
        public boolean writeFileChunk(String reqId, String base64) {
            OutputStream os;
            synchronized (saveStreams) { os = saveStreams.get(reqId); }
            if (os == null) return false;
            try {
                byte[] data = Base64.decode(base64, Base64.DEFAULT);
                os.write(data);
                return true;
            } catch (Exception e) {
                Log.e(TAG, "writeFileChunk failed", e);
                return false;
            }
        }

        @JavascriptInterface
        public boolean finishSaveFile(String reqId) {
            OutputStream os;
            synchronized (saveStreams) { os = saveStreams.remove(reqId); }
            if (os == null) return false;
            try {
                os.flush();
                os.close();
                return true;
            } catch (Exception e) {
                Log.e(TAG, "finishSaveFile failed", e);
                return false;
            }
        }

        @JavascriptInterface
        public void cancelSaveFile(String reqId) {
            OutputStream os;
            synchronized (saveStreams) { os = saveStreams.remove(reqId); }
            if (os != null) { try { os.close(); } catch (Exception ignored) { } }
        }

        @JavascriptInterface
        public void setThemeDark(boolean dark) {
            runOnUiThread(() -> applySystemBars(dark));
        }

        @JavascriptInterface
        public void setSystemBarColor(String hexColor, boolean dark) {
            runOnUiThread(() -> applySystemBars(dark, hexColor));
        }

        @JavascriptInterface
        public boolean openExternalUrl(String url) {
            if (url == null) return false;
            Uri uri = Uri.parse(url.trim());
            String scheme = uri.getScheme();
            if (scheme == null || !(scheme.equalsIgnoreCase("https") || scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("tg"))) {
                return false;
            }
            runOnUiThread(() -> openExternal(uri));
            return true;
        }

        @JavascriptInterface
        public void setKeepScreenOn(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public void setAudioCallMode(boolean inCall, boolean speaker) {
            callActive = inCall;
            runOnUiThread(() -> routeCallAudio(inCall, speaker));
        }

        @JavascriptInterface
        public void setCallActive(boolean active) {
            callActive = active;
        }

        @JavascriptInterface
        public void setInChat(boolean inChat) {
            // Reserved for native gestures.
        }
    }
}
