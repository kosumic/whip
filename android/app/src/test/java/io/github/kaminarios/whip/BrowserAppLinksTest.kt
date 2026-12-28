package io.github.kaminarios.whip

import android.content.ActivityNotFoundException
import android.content.ContextWrapper
import android.content.Intent
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE, application = android.app.Application::class)
class BrowserAppLinksTest {
  private val launches = mutableListOf<Intent>()
  private val context = object : ContextWrapper(RuntimeEnvironment.getApplication()) {
    override fun startActivity(intent: Intent) { launches.add(intent) }
  }

  @Test fun opensOnlyTheBrowsableDestinationAndKeepsTheWebFallbackSeparate() {
    val link = requireNotNull(BrowserAppLinks.parseIntent(
      "intent://watch?v=a%2Fb#Intent;scheme=video;package=com.example.video;" +
        "S.browser_fallback_url=https%3A%2F%2Fvideo.example%2Fwatch%3Fv%3Da%252Fb;" +
        "launchFlags=0x10000001;S.extra=ignored;end"
    ))
    assertEquals("https://video.example/watch?v=a%2Fb", link.fallbackUrl)
    BrowserAppLinks.open(context, link.url, link.packageName)
    val request = launches.single()
    assertEquals("video://watch?v=a%2Fb", request.dataString)
    assertEquals("com.example.video", request.`package`)
    assertEquals(Intent.ACTION_VIEW, request.action)
    assertEquals(setOf(Intent.CATEGORY_BROWSABLE), request.categories)
    assertNull(request.component)
    assertNull(request.selector)
    assertNull(request.extras)
    assertEquals(0, request.flags)
  }

  @Test fun rejectsNonViewActionsExplicitComponentsSelectorsAndInvalidPackages() {
    val prefix = "intent://watch#Intent;scheme=video;"
    for (directive in listOf(
      "action=android.intent.action.SEND", "component=com.example/.Internal",
      "SEL;scheme=other", "package=invalid%20package"
    )) {
      assertNull(directive, BrowserAppLinks.parseIntent("$prefix$directive;end"))
    }
    assertNull(BrowserAppLinks.parseIntent("intent://watch"))
    assertNull(BrowserAppLinks.parseIntent("intent://watch#Intent;scheme=video;"))
  }

  @Test fun blocksLocalDataAndRecursiveWhipLinks() {
    for (url in listOf("content://files/1", "file:///local", "Whip://settings", "intent://watch")) {
      assertThrows(IllegalArgumentException::class.java) { BrowserAppLinks.open(context, url, null) }
    }
    assertThrows(IllegalArgumentException::class.java) {
      BrowserAppLinks.open(context, "video://watch", context.packageName)
    }
    assertTrue(launches.isEmpty())
  }

  @Test fun webLinksRequireAnAppWhileCustomSchemesKeepTheirOriginalData() {
    val page = "https://video.example/watch?v=1#start"
    val note = "xhsdiscover://item/123?open_url=%2Fexample"
    BrowserAppLinks.open(context, page, null)
    BrowserAppLinks.open(context, note, null)
    assertEquals(page, launches[0].dataString)
    assertTrue(launches[0].flags and Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER != 0)
    assertEquals(note, launches[1].dataString)
    assertTrue(launches[1].hasCategory(Intent.CATEGORY_BROWSABLE))
  }

  @Test @Config(sdk = [29])
  fun olderAndroidStaysInWhipWithoutADomainHandler() {
    assertThrows(ActivityNotFoundException::class.java) {
      BrowserAppLinks.open(context, "https://video.example/watch", null)
    }
    assertTrue(launches.isEmpty())
  }
}
