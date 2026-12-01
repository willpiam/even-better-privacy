package com.mobile.ebpcore

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.util.Arrays
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject

object EbpNativeCoreJni {
  val loaded: Boolean = try {
    System.loadLibrary("ebp_core")
    true
  } catch (_: UnsatisfiedLinkError) {
    false
  }

  @JvmStatic external fun nativeCall(request: ByteArray): ByteArray?
}

/**
 * Bridge to libebp_core (c-core). Requests are `{"op", "args"}` JSON and responses are
 * `{"ok", "value" | "error", "message"}` JSON; identities stay in native memory behind handles.
 * Heavy operations run on a small worker pool so SLH-DSA signing does not block the JS thread.
 */
class EbpNativeCoreModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val threadIds = AtomicInteger()
  private val executor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
    Thread(runnable, "ebp-core-${threadIds.incrementAndGet()}").apply { isDaemon = true }
  }

  override fun getName(): String = "EbpNativeCore"

  private fun dispatch(op: String, argsJson: String): String {
    if (!EbpNativeCoreJni.loaded) {
      return """{"ok":false,"error":"unavailable","message":"libebp_core is not loaded"}"""
    }
    val request = "{\"op\":${JSONObject.quote(op)},\"args\":$argsJson}".toByteArray(Charsets.UTF_8)
    try {
      val response = EbpNativeCoreJni.nativeCall(request)
        ?: return """{"ok":false,"error":"operation_failed","message":"native call failed"}"""
      try {
        return String(response, Charsets.UTF_8)
      } finally {
        Arrays.fill(response, 0.toByte())
      }
    } finally {
      Arrays.fill(request, 0.toByte())
    }
  }

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun isAvailable(): Boolean = EbpNativeCoreJni.loaded

  /** For cheap parsing/encoding helpers only. */
  @ReactMethod(isBlockingSynchronousMethod = true)
  fun callSync(op: String, argsJson: String): String = dispatch(op, argsJson)

  @ReactMethod
  fun call(op: String, argsJson: String, promise: Promise) {
    try {
      executor.execute {
        try {
          promise.resolve(dispatch(op, argsJson))
        } catch (error: Throwable) {
          promise.reject("ebp_core_error", error.message, error)
        }
      }
    } catch (error: RejectedExecutionException) {
      promise.reject("ebp_core_unavailable", "native worker is shut down", error)
    }
  }

  override fun invalidate() {
    executor.shutdown()
    if (EbpNativeCoreJni.loaded) dispatch("identity.releaseAll", "{}")
    super.invalidate()
  }
}
