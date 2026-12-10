package com.soduwork.mobile

import android.content.Context
import android.os.Build
import android.speech.SpeechRecognizer

internal fun androidSpeechService(context: Context): String = when {
    SpeechRecognizer.isRecognitionAvailable(context) -> "system"
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        SpeechRecognizer.isOnDeviceRecognitionAvailable(context) -> "on-device"
    else -> "unavailable"
}
