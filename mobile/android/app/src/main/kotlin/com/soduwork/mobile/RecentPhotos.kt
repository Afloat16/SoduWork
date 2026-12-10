package com.soduwork.mobile

import android.Manifest
import android.app.Activity
import android.content.ContentUris
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import android.provider.MediaStore
import android.util.Size
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

internal class RecentPhotos(private val activity: Activity, messenger: BinaryMessenger) {
    private val channel = MethodChannel(messenger, "com.soduwork.mobile/recent_photos")
    private val worker = Executors.newSingleThreadExecutor()
    private var pending: MethodChannel.Result? = null
    private var disposed = false
    private val accessState = activity.getSharedPreferences("recent-photo-access", android.content.Context.MODE_PRIVATE)
    private fun canAsk() = !accessState.getBoolean("asked", false) || permissions.any { activity.shouldShowRequestPermissionRationale(it) }
    private val images = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
    private val resolver get() = activity.contentResolver
    private val permissions get() = when {
        Build.VERSION.SDK_INT >= 34 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
        Build.VERSION.SDK_INT >= 33 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }

    init { channel.setMethodCallHandler(::handle) }

    private fun hasAccess() = permissions.any { activity.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    private fun handle(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "list" -> {
                if (hasAccess()) list(result)
                else if (pending == null && canAsk() && call.argument<Boolean>("request") == true) {
                    accessState.edit().putBoolean("asked", true).apply()
                    pending = result
                    activity.requestPermissions(permissions, REQUEST)
                } else result.success(mapOf("items" to emptyList<Any>(), "canRequest" to canAsk()))
            }
            "read" -> background(result) {
                check(hasAccess())
                val id = call.argument<String>("id")!!.toLong()
                val uri = ContentUris.withAppendedId(images, id)
                val columns = arrayOf(MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE, MediaStore.MediaColumns.SIZE)
                resolver.query(uri, columns, null, null, null)!!.use { cursor ->
                    check(cursor.moveToFirst())
                    val size = cursor.getLong(2)
                    require(size in 1..MAX_BYTES.toLong())
                    val out = ByteArrayOutputStream()
                    resolver.openInputStream(uri)!!.use { stream ->
                        val buffer = ByteArray(65536)
                        while (true) {
                            val length = stream.read(buffer)
                            if (length < 0) break
                            require(out.size() + length <= size)
                            out.write(buffer, 0, length)
                        }
                    }
                    require(out.size().toLong() == size)
                    mapOf("bytes" to out.toByteArray(), "name" to cursor.getString(0), "type" to cursor.getString(1))
                }
            }
            else -> result.notImplemented()
        }
    }

    fun onPermissionResult(code: Int) {
        if (code != REQUEST) return
        val result = pending ?: return
        pending = null
        if (hasAccess()) list(result) else result.success(mapOf("items" to emptyList<Any>(), "canRequest" to permissions.any { activity.shouldShowRequestPermissionRationale(it) }))
    }

    @Suppress("DEPRECATION")
    private fun list(result: MethodChannel.Result) = background(result) {
        val rows = mutableListOf<Map<String, Any>>()
        val columns = arrayOf(MediaStore.Images.Media._ID, MediaStore.MediaColumns.DISPLAY_NAME)
        resolver.query(images, columns, null, null, "date_added DESC, _id DESC")?.use { cursor ->
            var inspected = 0
            while (inspected++ < 8 && cursor.moveToNext()) {
                val id = cursor.getLong(0)
                val uri = ContentUris.withAppendedId(images, id)
                val bitmap = try {
                    if (Build.VERSION.SDK_INT >= 29) resolver.loadThumbnail(uri, Size(144, 144), null)
                    else MediaStore.Images.Thumbnails.getThumbnail(resolver, id, MediaStore.Images.Thumbnails.MINI_KIND, null)
                } catch (_: java.io.IOException) { null } ?: continue
                val bytes = ByteArrayOutputStream()
                try { bitmap.compress(Bitmap.CompressFormat.JPEG, 75, bytes) } finally { bitmap.recycle() }
                rows.add(mapOf("id" to id.toString(), "name" to (cursor.getString(1) ?: "Photo"), "thumbnail" to bytes.toByteArray()))
            }
        }
        mapOf("items" to rows, "canRequest" to false)
    }

    private fun background(result: MethodChannel.Result, run: () -> Any) {
        worker.execute {
            try {
                val value = run()
                activity.runOnUiThread { if (!disposed) result.success(value) }
            } catch (_: Exception) {
                activity.runOnUiThread { if (!disposed) result.error("unavailable", null, null) }
            }
        }
    }

    fun dispose() {
        pending?.success(null)
        pending = null
        disposed = true
        channel.setMethodCallHandler(null)
        worker.shutdownNow()
    }

    companion object {
        private const val REQUEST = 0x53A1
        private const val MAX_BYTES = 90 * 1024 * 1024
    }
}
