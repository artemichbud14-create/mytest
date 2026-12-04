-keepclassmembers class com.litechat.app.MainActivity$JsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
-dontwarn org.chromium.net.**
