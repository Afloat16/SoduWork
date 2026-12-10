package com.soduwork.mobile

import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import android.view.MotionEvent

class MainActivity : FlutterActivity() {
    private val refreshRate by lazy { InteractiveRefreshRate(window) }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        refreshRate.onTouch(event.actionMasked)
        return super.dispatchTouchEvent(event)
    }

    override fun onPause() {
        refreshRate.reset()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus) refreshRate.reset()
    }

    private var photos: RecentPhotos? = null
    private var choices: NativeFormChoice? = null
    private var navigation: MethodChannel? = null
    private var speechServices: MethodChannel? = null
    private var launchTheme: MethodChannel? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        launchTheme = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "soduwork/launch-theme").apply {
            setMethodCallHandler { call, result ->
                if (call.method != "setAppearance") {
                    result.notImplemented()
                } else if (setAndroidLaunchAppearance(this@MainActivity, call.arguments)) {
                    result.success(null)
                } else {
                    result.error("appearance", "Unknown appearance mode", null)
                }
            }
        }
        photos = RecentPhotos(this, flutterEngine.dartExecutor.binaryMessenger)
        choices = NativeFormChoice(this, flutterEngine.dartExecutor.binaryMessenger)
        navigation = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "soduwork/navigation").apply {
            setMethodCallHandler { call, result ->
                if (call.method == "background") result.success(moveTaskToBack(true))
                else result.notImplemented()
            }
        }
        speechServices = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "soduwork/speech-services").apply {
            setMethodCallHandler { call, result ->
                if (call.method != "recognizerType") {
                    result.notImplemented()
                } else {
                    result.success(androidSpeechService(this@MainActivity))
                }
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        photos?.onPermissionResult(requestCode)
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        launchTheme?.setMethodCallHandler(null)
        launchTheme = null
        navigation?.setMethodCallHandler(null)
        navigation = null
        photos?.dispose()
        photos = null
        choices?.dispose()
        choices = null
        speechServices?.setMethodCallHandler(null)
        speechServices = null
        super.cleanUpFlutterEngine(flutterEngine)
    }
}
