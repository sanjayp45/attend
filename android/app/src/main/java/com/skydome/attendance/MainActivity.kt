package com.skydome.attendance

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.io.IOException
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID

private val BLUE = Color(0xFF0B5FA5)
private val GREEN = Color(0xFF1A7F45)
private val RED = Color(0xFFC0392B)

class MainActivity : ComponentActivity() {
    private val resumeTick = mutableIntStateOf(0)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val store = Store(this)
        setContent {
            MaterialTheme(colorScheme = androidx.compose.material3.lightColorScheme(primary = BLUE)) {
                App(store, resumeTick.intValue)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        resumeTick.intValue++
        // Upload anything that was saved offline.
        if (Store(this).queueSize() > 0) SyncWorker.schedule(this)
    }
}

private fun formatTime(iso: String?): String? {
    if (iso == null) return null
    return try {
        DateTimeFormatter.ofPattern("hh:mm a", Locale.getDefault()).format(Instant.parse(iso).atZone(ZoneId.systemDefault()))
    } catch (e: Exception) { null }
}

@SuppressLint("MissingPermission")
private suspend fun getLocation(ctx: Context): Location? {
    val client = LocationServices.getFusedLocationProviderClient(ctx)
    return try {
        val fresh = withTimeoutOrNull(20_000) {
            client.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, CancellationTokenSource().token).await()
        }
        fresh ?: client.lastLocation.await()?.takeIf { System.currentTimeMillis() - it.time < 120_000 }
    } catch (e: Exception) {
        null
    }
}

@Composable
private fun App(store: Store, resumeTick: Int) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    var screen by remember { mutableStateOf("loading") } // loading | register | pending | disabled | home
    var message by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var staffName by remember { mutableStateOf(store.staffName ?: "") }
    var sites by remember { mutableStateOf(store.sites) }
    var site by remember { mutableStateOf(store.lastSite.takeIf { s -> store.sites.any { it.equals(s, ignoreCase = true) } } ?: "") }
    var remarks by remember { mutableStateOf("") }
    var inTime by remember { mutableStateOf(store.todayIn()) }
    var outTime by remember { mutableStateOf(store.todayOut()) }
    var queued by remember { mutableIntStateOf(store.queueSize()) }

    suspend fun refresh() {
        if (store.staffName == null) { screen = "register"; return }
        staffName = store.staffName ?: ""
        try {
            val r = Api.request("GET", "/api/device/status?deviceId=" + Api.enc(store.deviceId))
            val j = r.json
            if (r.code == 404) {
                store.clearRegistration(); screen = "register"
            } else if (r.ok && j != null) {
                when (j.optString("status")) {
                    "approved" -> {
                        store.approved = true
                        val today = j.optJSONObject("today")
                        val i = today?.takeIf { !it.isNull("in") }?.getString("in")
                        val o = today?.takeIf { !it.isNull("out") }?.getString("out")
                        // Keep taps that are still waiting to upload.
                        val pendingIn = store.todayIn()
                        val pendingOut = store.todayOut()
                        store.setToday(i ?: pendingIn, o ?: pendingOut)
                        inTime = store.todayIn(); outTime = store.todayOut()
                        today?.takeIf { !it.isNull("site") }?.getString("site")?.let { s ->
                            if (site.isBlank() && store.sites.any { it.equals(s, ignoreCase = true) }) site = s
                        }
                        screen = "home"
                    }
                    "pending" -> { store.approved = false; screen = "pending" }
                    else -> screen = "disabled"
                }
            } else {
                screen = if (store.approved) "home" else "pending"
            }
        } catch (e: IOException) {
            // No signal: carry on from what the phone knows.
            inTime = store.todayIn(); outTime = store.todayOut()
            screen = if (store.approved) "home" else "pending"
            if (!store.approved) message = "Can't reach the server. Check your internet and try again."
        }
    }

    LaunchedEffect(resumeTick) {
        refresh()
        // Update the SITE drop-down from the server (keeps the last list when offline).
        Api.sites()?.let { list ->
            store.sites = list
            sites = list
            if (site.isNotEmpty() && list.none { it.equals(site, ignoreCase = true) }) { site = ""; store.lastSite = "" }
        }
        queued = store.queueSize()
    }
    LaunchedEffect(Unit) { while (true) { queued = store.queueSize(); delay(3000) } }

    fun tap(type: String) {
        scope.launch {
            val siteText = site.trim()
            if (siteText.isEmpty()) { message = "Please choose a SITE from the list first."; return@launch }
            val remarksText = remarks.trim()
            busy = true; message = ""
            val loc = getLocation(ctx)
            if (loc == null) {
                message = "Could not get your GPS location. Turn on Location (GPS) and try again."
                busy = false; return@launch
            }
            val now = Instant.now().toString()
            val body = JSONObject()
                .put("deviceId", store.deviceId)
                .put("clientId", UUID.randomUUID().toString())
                .put("type", type)
                .put("site", siteText)
                .put("remarks", remarksText)
                .put("lat", loc.latitude)
                .put("lng", loc.longitude)
                .put("accuracy", loc.accuracy.toDouble())
                .put("clientTime", now)
            val label = if (type == "IN") "Checked in" else "Checked out"

            fun saveOffline() {
                body.put("offline", true)
                store.enqueue(body)
                store.markTap(type, now)
                remarks = ""
                SyncWorker.schedule(ctx)
                message = "$label. No signal, so it is saved on your phone and will upload automatically."
            }

            try {
                val r = Api.request("POST", "/api/attendance", body)
                if (r.ok) {
                    store.lastSite = siteText
                    store.markTap(type, r.json?.optString("time", now) ?: now)
                    remarks = ""
                    message = "$label at ${formatTime(store.todayOut() ?: store.todayIn()) ?: ""}"
                } else if (r.code >= 500 || r.code == 429) {
                    store.lastSite = siteText
                    saveOffline()
                } else {
                    message = Api.errorOf(r)
                    if (r.code == 403 || r.code == 409 || r.code == 404) refresh()
                }
            } catch (e: IOException) {
                store.lastSite = siteText
                saveOffline()
            }
            inTime = store.todayIn(); outTime = store.todayOut()
            queued = store.queueSize()
            busy = false
        }
    }

    fun hasLocationPermission() =
        ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    var wantedType by remember { mutableStateOf<String?>(null) }
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val granted = result[Manifest.permission.ACCESS_FINE_LOCATION] == true || result[Manifest.permission.ACCESS_COARSE_LOCATION] == true
        val t = wantedType; wantedType = null
        if (granted && t != null) tap(t)
        else if (!granted) message = "Location permission is needed to record attendance. Please allow it."
    }
    fun onButton(type: String) {
        if (hasLocationPermission()) tap(type)
        else { wantedType = type; permissionLauncher.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)) }
    }

    Column(Modifier.fillMaxSize().background(Color.White)) {
        Column(
            Modifier.fillMaxWidth().background(BLUE).padding(horizontal = 20.dp, vertical = 14.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Image(
                painter = painterResource(R.drawable.logo_white),
                contentDescription = "Skydome Designs",
                modifier = Modifier.height(48.dp),
                contentScale = ContentScale.Fit
            )
            if (screen == "home" && staffName.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Text("Hello, $staffName", color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp)) {
            when (screen) {
                "loading" -> Box(Modifier.fillMaxWidth().padding(40.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }

                "register" -> RegisterScreen(store, message, onMessage = { message = it }, onDone = { scope.launch { message = ""; refresh() } })

                "pending" -> {
                    Text("Waiting for approval", fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(8.dp))
                    Text("Your phone is registered as \"$staffName\". Ask your admin to approve it, then tap the button below.")
                    if (message.isNotEmpty()) { Spacer(Modifier.height(8.dp)); Text(message, color = RED) }
                    Spacer(Modifier.height(20.dp))
                    Button(onClick = { scope.launch { message = ""; refresh() } }, Modifier.fillMaxWidth().height(52.dp)) { Text("Check again") }
                }

                "disabled" -> {
                    Text("Account disabled", fontSize = 22.sp, fontWeight = FontWeight.SemiBold, color = RED)
                    Spacer(Modifier.height(8.dp))
                    Text("Your account has been turned off. Please contact your admin.")
                }

                else -> HomeScreen(
                    site = site, sites = sites, onSite = { site = it; store.lastSite = it },
                    remarks = remarks, onRemarks = { remarks = it },
                    inTime = inTime, outTime = outTime, busy = busy, message = message, queued = queued,
                    onIn = { onButton("IN") }, onOut = { onButton("OUT") }
                )
            }
        }
    }
}

@Composable
private fun RegisterScreen(store: Store, message: String, onMessage: (String) -> Unit, onDone: () -> Unit) {
    val scope = rememberCoroutineScope()
    var name by remember { mutableStateOf("") }
    var suggestions by remember { mutableStateOf(listOf<String>()) }
    var working by remember { mutableStateOf(false) }

    LaunchedEffect(name) {
        if (name.isBlank()) { suggestions = emptyList(); return@LaunchedEffect }
        delay(250)
        suggestions = try { Api.list("/api/staff/search?q=" + Api.enc(name.trim())) } catch (e: Exception) { emptyList() }
    }

    Text("Welcome", fontSize = 24.sp, fontWeight = FontWeight.SemiBold)
    Spacer(Modifier.height(6.dp))
    Text("Enter your name once. You won't be asked again on this phone.")
    Spacer(Modifier.height(16.dp))
    OutlinedTextField(
        value = name, onValueChange = { name = it; onMessage("") },
        label = { Text("Your name") }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words)
    )
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        suggestions.filter { !it.equals(name.trim(), ignoreCase = true) }.forEach { s ->
            OutlinedButton(onClick = { name = s }) { Text(s) }
        }
    }
    if (message.isNotEmpty()) { Spacer(Modifier.height(8.dp)); Text(message, color = RED) }
    Spacer(Modifier.height(20.dp))
    Button(
        enabled = name.isNotBlank() && !working,
        onClick = {
            scope.launch {
                working = true; onMessage("")
                try {
                    val body = JSONObject().put("name", name.trim()).put("deviceId", store.deviceId).put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
                    val r = Api.request("POST", "/api/device/register", body)
                    if (r.ok) {
                        store.staffName = r.json?.optString("name", name.trim()) ?: name.trim()
                        store.approved = r.json?.optString("status") == "approved"
                        onDone()
                    } else onMessage(Api.errorOf(r))
                } catch (e: IOException) {
                    onMessage("Can't reach the server. Check your internet connection and try again.")
                }
                working = false
            }
        },
        modifier = Modifier.fillMaxWidth().height(54.dp)
    ) { Text(if (working) "Please wait…" else "Continue", fontSize = 17.sp) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SiteDropdown(site: String, sites: List<String>, onSite: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    ExposedDropdownMenuBox(expanded = expanded, onExpandedChange = { expanded = !expanded }) {
        OutlinedTextField(
            value = site, onValueChange = {}, readOnly = true,
            label = { Text("SITE") }, placeholder = { Text("Select site") },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expanded) },
            modifier = Modifier.menuAnchor().fillMaxWidth()
        )
        ExposedDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            if (sites.isEmpty()) DropdownMenuItem(text = { Text("No sites yet. Ask your admin.") }, onClick = { expanded = false })
            sites.forEach { s -> DropdownMenuItem(text = { Text(s) }, onClick = { onSite(s); expanded = false }) }
        }
    }
}

@Composable
private fun HomeScreen(
    site: String, sites: List<String>, onSite: (String) -> Unit,
    remarks: String, onRemarks: (String) -> Unit,
    inTime: String?, outTime: String?, busy: Boolean, message: String, queued: Int,
    onIn: () -> Unit, onOut: () -> Unit
) {
    val today = LocalDate.now().format(DateTimeFormatter.ofPattern("EEEE, d MMMM yyyy", Locale.getDefault()))
    val canIn = inTime == null
    val canOut = inTime != null && outTime == null

    Text(today, color = Color.Gray)
    Spacer(Modifier.height(16.dp))

    SiteDropdown(site, sites, onSite)
    Spacer(Modifier.height(14.dp))
    OutlinedTextField(
        value = remarks, onValueChange = { if (it.length <= 500) onRemarks(it) },
        label = { Text("Remarks (optional)") },
        placeholder = { Text("Update, reason for being on site, or why you're leaving early") },
        minLines = 3, maxLines = 4, modifier = Modifier.fillMaxWidth(),
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences)
    )

    Spacer(Modifier.height(24.dp))
    Button(
        onClick = onIn, enabled = canIn && !busy,
        modifier = Modifier.fillMaxWidth().height(96.dp),
        colors = ButtonDefaults.buttonColors(containerColor = GREEN)
    ) { Text("CHECK IN", fontSize = 26.sp, fontWeight = FontWeight.Bold) }
    Spacer(Modifier.height(16.dp))
    Button(
        onClick = onOut, enabled = canOut && !busy,
        modifier = Modifier.fillMaxWidth().height(96.dp),
        colors = ButtonDefaults.buttonColors(containerColor = RED)
    ) { Text("CHECK OUT", fontSize = 26.sp, fontWeight = FontWeight.Bold) }

    Spacer(Modifier.height(20.dp))
    if (busy) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(Modifier.height(24.dp))
            Text("  Getting GPS location…")
        }
    }
    formatTime(inTime)?.let { Text("Checked in:  $it", fontSize = 16.sp) }
    formatTime(outTime)?.let { Text("Checked out: $it", fontSize = 16.sp) }
    if (inTime != null && outTime != null) {
        Spacer(Modifier.height(4.dp))
        Text("Done for today. See you tomorrow!", color = GREEN, fontWeight = FontWeight.SemiBold)
    } else if (inTime == null) {
        Spacer(Modifier.height(4.dp))
        Text("Check Out unlocks after you Check In.", color = Color.Gray)
    }
    if (message.isNotEmpty()) {
        Spacer(Modifier.height(10.dp))
        Text(message, color = if (message.startsWith("Checked")) GREEN else RED)
    }
    if (queued > 0) {
        Spacer(Modifier.height(10.dp))
        Text("$queued tap(s) waiting to upload (no signal)", color = Color(0xFFB7791F))
    }
}
