package com.skydome.attendance

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.io.IOException

/** Uploads taps that were saved on the phone while there was no signal. */
class SyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {

    override suspend fun doWork(): Result {
        val store = Store(applicationContext)
        var item = store.peek()
        while (item != null) {
            val resp = try {
                Api.request("POST", "/api/attendance", item)
            } catch (e: IOException) {
                return Result.retry()
            }
            when {
                resp.ok -> store.remove(item.getString("clientId"))
                // Not approved yet, server busy or down: keep the tap and try again later.
                resp.code == 403 || resp.code == 429 || resp.code >= 500 -> return Result.retry()
                // The server rejected it for good (e.g. already checked in that day): drop it.
                else -> store.remove(item.getString("clientId"))
            }
            item = store.peek()
        }
        return Result.success()
    }

    companion object {
        fun schedule(context: Context) {
            val req = OneTimeWorkRequestBuilder<SyncWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(context.applicationContext)
                .enqueueUniqueWork("sync-attendance", ExistingWorkPolicy.REPLACE, req)
        }
    }
}
