package com.soduwork.mobile

import android.content.Context
import android.os.PowerManager
import android.view.MotionEvent
import android.view.Window

/** Prefer a faster display cadence during touch and fling, then return control to Android. */
internal class InteractiveRefreshRate(private val window: Window) {
    private var requestedRate = 0f
    private val release = Runnable { reset() }

    fun onTouch(action: Int) {
        when (action) {
            MotionEvent.ACTION_DOWN -> {
                window.decorView.removeCallbacks(release)
                val power = window.context.getSystemService(Context.POWER_SERVICE) as PowerManager
                if (power.isPowerSaveMode) {
                    reset()
                    return
                }
                if (requestedRate != 0f || window.attributes.preferredRefreshRate != 0f) return
                val display = window.decorView.display ?: return
                val current = display.mode
                val fastest = display.supportedModes
                    .filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
                    .maxOfOrNull { it.refreshRate } ?: return
                if (fastest > 60.5f) {
                    requestedRate = fastest
                    window.attributes = window.attributes.apply { preferredRefreshRate = fastest }
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                if (requestedRate != 0f) window.decorView.postDelayed(release, 1500L)
            }
        }
    }

    fun reset() {
        window.decorView.removeCallbacks(release)
        if (requestedRate != 0f && window.attributes.preferredRefreshRate == requestedRate) {
            window.attributes = window.attributes.apply { preferredRefreshRate = 0f }
        }
        requestedRate = 0f
    }
}
