package com.skydome.attendance

import android.content.Context
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.util.UUID

/** Small on-phone storage: who this phone belongs to, today's taps, and the offline upload queue. */
class Store(context: Context) {
    private val app = context.applicationContext
    private val p = app.getSharedPreferences("attendance", Context.MODE_PRIVATE)

    val deviceId: String
        get() {
            p.getString("deviceId", null)?.let { return it }
            val android = Settings.Secure.getString(app.contentResolver, Settings.Secure.ANDROID_ID)
            val id = if (!android.isNullOrBlank() && android != "9774d56d682e549c") android else UUID.randomUUID().toString()
            p.edit().putString("deviceId", id).apply()
            return id
        }

    var staffName: String?
        get() = p.getString("staffName", null)
        set(v) = p.edit().putString("staffName", v).apply()

    var approved: Boolean
        get() = p.getBoolean("approved", false)
        set(v) = p.edit().putBoolean("approved", v).apply()

    var lastSite: String
        get() = p.getString("lastSite", "") ?: ""
        set(v) = p.edit().putString("lastSite", v).apply()

    /** The site drop-down list as last downloaded, so it still works with no signal. */
    var sites: List<String>
        get() = try {
            val a = JSONArray(p.getString("sites", "[]"))
            (0 until a.length()).map { a.getString(it) }
        } catch (e: Exception) { emptyList() }
        set(v) = p.edit().putString("sites", JSONArray(v).toString()).apply()

    fun clearRegistration() {
        p.edit().remove("staffName").remove("approved").apply()
    }

    // ---- today's taps (so the buttons work correctly while offline) ----
    // Times are ISO-8601 UTC strings. The server is the source of truth whenever it can be reached.
    fun todayIn(): String? = if (p.getString("dayDate", null) == LocalDate.now().toString()) p.getString("dayIn", null) else null
    fun todayOut(): String? = if (p.getString("dayDate", null) == LocalDate.now().toString()) p.getString("dayOut", null) else null

    fun setToday(inIso: String?, outIso: String?) {
        p.edit().putString("dayDate", LocalDate.now().toString()).putString("dayIn", inIso).putString("dayOut", outIso).apply()
    }

    fun markTap(type: String, iso: String) {
        if (type == "IN") setToday(iso, todayOut()) else setToday(todayIn(), iso)
    }

    // ---- offline queue ----
    private val lock = Any()

    private fun readQueue(): JSONArray = try { JSONArray(p.getString("queue", "[]")) } catch (e: Exception) { JSONArray() }

    fun enqueue(item: JSONObject) = synchronized(lock) {
        val q = readQueue()
        q.put(item)
        p.edit().putString("queue", q.toString()).apply()
    }

    fun peek(): JSONObject? = synchronized(lock) { readQueue().optJSONObject(0) }

    fun remove(clientId: String) = synchronized(lock) {
        val q = readQueue()
        val out = JSONArray()
        for (i in 0 until q.length()) {
            val o = q.getJSONObject(i)
            if (o.optString("clientId") != clientId) out.put(o)
        }
        p.edit().putString("queue", out.toString()).apply()
    }

    fun queueSize(): Int = synchronized(lock) { readQueue().length() }
}
