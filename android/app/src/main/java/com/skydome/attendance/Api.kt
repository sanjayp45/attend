package com.skydome.attendance

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

class Resp(val code: Int, val text: String) {
    val json: JSONObject? = try { JSONObject(text) } catch (e: Exception) { null }
    val ok get() = code in 200..299
}

object Api {
    fun enc(s: String): String = URLEncoder.encode(s, "UTF-8")

    /** Throws java.io.IOException when the server can't be reached (no signal, server down). */
    suspend fun request(method: String, path: String, body: JSONObject? = null): Resp = withContext(Dispatchers.IO) {
        val c = URL(BuildConfig.SERVER_URL + path).openConnection() as HttpURLConnection
        try {
            c.requestMethod = method
            c.connectTimeout = 10_000
            c.readTimeout = 15_000
            c.setRequestProperty("Accept", "application/json")
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                c.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = c.responseCode
            val stream = if (code >= 400) c.errorStream else c.inputStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            Resp(code, text)
        } finally {
            c.disconnect()
        }
    }

    suspend fun list(path: String): List<String> {
        val r = request("GET", path)
        if (!r.ok) return emptyList()
        val a = JSONArray(r.text)
        return (0 until a.length()).map { a.getString(it) }
    }

    /** The site drop-down list, or null if the server can't be reached. */
    suspend fun sites(): List<String>? = try {
        val r = request("GET", "/api/sites")
        if (r.ok) JSONArray(r.text).let { a -> (0 until a.length()).map { a.getString(it) } } else null
    } catch (e: Exception) {
        null
    }

    fun errorOf(r: Resp): String =
        r.json?.optString("error")?.takeIf { it.isNotBlank() } ?: "Server error (${r.code})"
}
