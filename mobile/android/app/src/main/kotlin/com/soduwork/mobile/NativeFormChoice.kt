package com.soduwork.mobile

import android.app.Activity
import android.app.AlertDialog
import android.content.res.ColorStateList
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.ArrayAdapter
import android.widget.CheckedTextView
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

internal class NativeFormChoice(private val activity: Activity, messenger: BinaryMessenger) {
    private val channel = MethodChannel(messenger, "com.soduwork.mobile/form_choice")
    private var active: AlertDialog? = null

    init {
        channel.setMethodCallHandler { call, result ->
            when {
                call.method != "choose" -> result.notImplemented()
                activity.isFinishing || activity.isDestroyed -> result.error("unavailable", null, null)
                active != null -> result.success(null)
                else -> {
                    val labels = call.argument<List<String>>("labels").orEmpty()
                    val enabled = call.argument<List<Boolean>>("enabled").orEmpty()
                    if (labels.isEmpty() || labels.size != enabled.size) {
                        result.error("unavailable", null, null)
                    } else {
                        val dialogTheme = if (call.argument<Boolean>("dark") == true)
                            android.R.style.Theme_DeviceDefault_Dialog_Alert
                        else android.R.style.Theme_DeviceDefault_Light_Dialog_Alert
                        val builder = AlertDialog.Builder(activity, dialogTheme)
                        val accent = call.argument<Number>("accent")?.toInt()
                        val selectedIndex = call.argument<Int>("selected") ?: -1
                        val items = object : ArrayAdapter<String>(
                            builder.context, android.R.layout.select_dialog_singlechoice, android.R.id.text1, labels
                        ) {
                            override fun areAllItemsEnabled() = enabled.all { it }
                            override fun isEnabled(position: Int) = enabled[position]
                            override fun getView(position: Int, convertView: View?, parent: ViewGroup): View {
                                val row = super.getView(position, convertView, parent)
                                row.isEnabled = enabled[position]
                                val label = row.findViewById<CheckedTextView>(android.R.id.text1)
                                label.isEnabled = row.isEnabled
                                if (row.isEnabled && accent != null && position == selectedIndex) {
                                    label.checkMarkTintList = ColorStateList.valueOf(accent)
                                } else {
                                    label.checkMarkTintList = null
                                }
                                return row
                            }
                        }
                        var selected: Int? = null
                        val title = call.argument<String>("title")
                        if (!title.isNullOrBlank()) builder.setTitle(title)
                        val dialog = builder.setSingleChoiceItems(items, selectedIndex) { d, index ->
                            if (index in enabled.indices && enabled[index]) {
                                selected = index
                                d.dismiss()
                            }
                        }.setNegativeButton(call.argument<String>("cancel")) { d, _ -> d.dismiss() }.create()
                        dialog.setOnDismissListener {
                            active = null
                            result.success(selected)
                        }
                        active = dialog
                        try {
                            dialog.show()
                        } catch (_: WindowManager.BadTokenException) {
                            active = null
                            dialog.setOnDismissListener(null)
                            result.error("unavailable", null, null)
                            return@setMethodCallHandler
                        }
                        accent?.let { dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setTextColor(it) }
                    }
                }
            }
        }
    }

    fun dispose() {
        channel.setMethodCallHandler(null)
        active?.dismiss()
    }
}
