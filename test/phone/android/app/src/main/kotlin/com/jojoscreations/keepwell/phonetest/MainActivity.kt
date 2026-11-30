package com.jojoscreations.keepwell.phonetest

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Bundle
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import java.io.File

/** Runs the keepwell test page in a web view and keeps its report where a script can collect it. */
class MainActivity : Activity() {
    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // An https origin served from the app's assets: a file:// page is not a secure context in this web view.
        val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        val view = WebView(this)
        view.settings.javaScriptEnabled = true
        view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = assets.shouldInterceptRequest(request.url)
        }
        view.addJavascriptInterface(Receiver(File(filesDir, "report.json")), "KeepwellTest")
        setContentView(view)
        view.loadUrl("https://appassets.androidplatform.net/assets/index.html")
    }
}

class Receiver(private val file: File) {
    @JavascriptInterface
    fun report(json: String) {
        file.writeText(json)
        // One line marks the end, so a script reading the log knows the report file is complete.
        Log.i("KeepwellPhoneTest", "KEEPWELL-PHONE-TEST report written to ${file.path}")
    }
}
