package com.audiobookshelf.app.plugins

import android.util.Log
import com.audiobookshelf.app.device.DeviceManager
import com.fasterxml.jackson.core.json.JsonReadFeature
import com.fasterxml.jackson.module.kotlin.jacksonObjectMapper
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.UUID
import java.util.concurrent.Executors

data class AbsLog(
  var id:String,
  var tag:String,
  var level:String,
  var message:String,
  var timestamp:Long
)

data class AbsLogList(val value:List<AbsLog>)

@CapacitorPlugin(name = "AbsLogger")
class AbsLogger : Plugin() {
  // Lazy: building the Jackson mapper is slow on a cold start, so it must not run on the main thread in the plugin constructor
  private val jacksonMapper by lazy { jacksonObjectMapper().enable(JsonReadFeature.ALLOW_UNESCAPED_CONTROL_CHARS.mappedFeature()) }

  override fun load() {
    onLogEmitter = { log:AbsLog ->
      notifyListeners("onLog", JSObject(jacksonMapper.writeValueAsString(log)))
    }
    info("AbsLogger", "load: AbsLogger plugin initialized")
  }

  companion object {
    var onLogEmitter:((log:AbsLog) -> Unit)? = null

    /**
     * Every log-database access runs on this one background thread, in order. The first touch of DeviceManager (its class
     * initialisation builds Jackson and reads the device data) can take seconds on a cold start, so it must never block the
     * main thread, which logs from plugin load(). A single thread keeps saves, reads and clears in call order.
     */
    private val dbExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "AbsLoggerDb").apply { isDaemon = true } }

    fun log(level:String, tag:String, message:String) {
      val absLog = AbsLog(id = UUID.randomUUID().toString(), tag, level, message, timestamp = System.currentTimeMillis())
      val emit = onLogEmitter
      dbExecutor.execute {
        try {
          DeviceManager.dbManager.saveLog(absLog)
        } catch (e: Exception) {
          Log.e("AbsLogger", "Could not save log entry (${e.message})")
        }
        emit?.invoke(absLog)
      }
    }
    fun info(tag:String, message:String) {
      Log.i("AbsLogger", message)
      log("info", tag, message)
    }
    fun error(tag:String, message:String) {
      Log.e("AbsLogger", message)
      log("error", tag, message)
    }
  }

  @PluginMethod
  fun info(call: PluginCall) {
    val msg = call.getString("message") ?: return call.reject("No message")
    val tag = call.getString("tag") ?: ""
    info(tag, msg)
    call.resolve()
  }

  @PluginMethod
  fun error(call: PluginCall) {
    val msg = call.getString("message") ?: return call.reject("No message")
    val tag = call.getString("tag") ?: ""
    error(tag, msg)
    call.resolve()
  }

  @PluginMethod
  fun getAllLogs(call: PluginCall) {
    dbExecutor.execute {
      try {
        val absLogs = DeviceManager.dbManager.getAllLogs()
        call.resolve(JSObject(jacksonMapper.writeValueAsString(AbsLogList(absLogs))))
      } catch (e: Exception) {
        call.reject("Could not read logs (${e.message})")
      }
    }
  }

  @PluginMethod
  fun clearLogs(call: PluginCall) {
    dbExecutor.execute {
      try {
        DeviceManager.dbManager.removeAllLogs()
        call.resolve()
      } catch (e: Exception) {
        call.reject("Could not clear logs (${e.message})")
      }
    }
  }
}
