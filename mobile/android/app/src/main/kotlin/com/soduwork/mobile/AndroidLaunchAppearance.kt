package com.soduwork.mobile

import android.app.UiModeManager
import android.content.Context
import android.os.Build

internal fun setAndroidLaunchAppearance(context: Context, appearance: Any?): Boolean {
    val mode = when (appearance) {
        "dark" -> UiModeManager.MODE_NIGHT_YES
        "light" -> UiModeManager.MODE_NIGHT_NO
        // Android maps AUTO to an undefined per-app qualifier, following the system.
        "system" -> UiModeManager.MODE_NIGHT_AUTO
        else -> return false
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        context.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(mode)
    }
    return true
}
