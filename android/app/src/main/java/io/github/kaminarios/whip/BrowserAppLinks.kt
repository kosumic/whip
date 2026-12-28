package io.github.kaminarios.whip

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build

internal object BrowserAppLinks {
  data class Link(val url: String, val packageName: String?, val fallbackUrl: String?)

  // Read the destination only. Never dispatch a page's Intent, extras or flags.
  fun parseIntent(url: String): Link? {
    if (!url.startsWith("intent:") || !url.contains("#Intent;")) return null
    val intent = try {
      Intent.parseUri(url, Intent.URI_INTENT_SCHEME)
    } catch (_: java.net.URISyntaxException) {
      return null
    }
    if (intent.action != Intent.ACTION_VIEW || intent.component != null || intent.selector != null) return null
    val data = intent.data ?: return null
    if (data.scheme == null || data.scheme == "intent") return null
    val target = intent.`package`
    if (target != null && !packageName.matches(target)) return null
    return Link(data.toString(), target, intent.getStringExtra("browser_fallback_url"))
  }

  private val packageName = Regex("[a-zA-Z][a-zA-Z0-9_]*(?:\\.[a-zA-Z][a-zA-Z0-9_]*)+")

  fun open(context: Context, url: String, target: String?) {
    val data = Uri.parse(url).normalizeScheme()
    require(data.scheme != null && data.userInfo == null)
    require(data.scheme !in setOf("intent", "android-app", "file", "content", "whip"))
    require(target == null || (target != context.packageName && packageName.matches(target)))
    val intent = Intent(Intent.ACTION_VIEW, data)
      .addCategory(Intent.CATEGORY_BROWSABLE)
      .setPackage(target)
    if (data.scheme == "https" || data.scheme == "http") {
      require(!data.host.isNullOrBlank())
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        intent.addFlags(Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER)
      } else {
        // Before Android 11 a generic browser matches every host. Require a
        // handler with an authority in its filter before leaving Whip.
        val flags = PackageManager.MATCH_DEFAULT_ONLY or PackageManager.GET_RESOLVED_FILTER
        val handler = context.packageManager.resolveActivity(intent, flags) ?: throw ActivityNotFoundException()
        if ((handler.filter?.countDataAuthorities() ?: 0) == 0) throw ActivityNotFoundException()
        intent.setPackage(handler.activityInfo.packageName)
      }
    }
    context.startActivity(intent)
  }
}
