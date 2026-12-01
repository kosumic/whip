package io.github.kaminarios.whip

import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Exercise the real Rust session and native TTS callbacks without a JS runtime. */
class ManualSpeechTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context get() = instrumentation.targetContext
  private fun main(work: () -> Unit) = instrumentation.runOnMainSync { work() }
  private fun start(token: String): String = JSONObject().apply {
    put("action", "manual-start"); put("token", token); put("label", "Selected response")
    put("agent", "Codex"); put("hostId", "test-host"); put("paneId", "test-pane"); put("bindingToken", "test-binding")
    put("messages", JSONArray().apply {
      for (index in 1..2) put(JSONObject().apply {
        put("id", "message-$index"); put("assistant", true); put("completed", true)
        put("prose", JSONArray().put(JSONObject().put("Text", JSONObject()
          .put("id", "part-$index").put("text", "Selected response chunk $index. Hello world."))))
      })
    })
  }.toString()

  @Test fun nativeCompletionDrainsBothChunksAndPreservesSourceIdentity() {
    assumeTrue("Run with no active user speech or call", !SpeechPlayback.active && !VoiceCallService.active)
    val finished = CountDownLatch(1)
    val sources = mutableSetOf<String>()
    val outcomes = mutableListOf<String>()
    val originalStopped = SpeechPlayback.onChatStopped
    val originalCaption = SpeechPlayback.onCaption
    try {
      main {
        SpeechPlayback.onCaption = { json ->
          val event = if (json == "null") null else JSONObject(json)
          if (event?.optString("hostId") == "test-host") {
            assertEquals("test-pane", event.getString("paneId"))
            sources.add(event.getString("messageId"))
          }
        }
        SpeechPlayback.onChatStopped = { token, reason, error ->
          if (token == "manual-adapter-test") {
            assertNull(error); outcomes.add(reason); finished.countDown()
          }
        }
        SpeechPlayback.manualControl(context, start("manual-adapter-test"))
      }
      assertTrue("Native completion did not drain the selected response", finished.await(60, TimeUnit.SECONDS))
      main {
        assertEquals(listOf(SpeechPlayback.COMPLETED), outcomes)
        assertEquals(setOf("message-1", "message-2"), sources)
        assertFalse(SpeechPlayback.active)
      }
    } finally {
      main {
        SpeechPlayback.manualControl(context, JSONObject().put("action", "manual-stop").put("token", "manual-adapter-test").toString())
        SpeechPlayback.onChatStopped = originalStopped
        SpeechPlayback.onCaption = originalCaption
      }
    }
  }

  @Test fun inputTakeoverReleasesNativeAudioAndCancelsTheQueue() {
    assumeTrue("Run with no active user speech or call", !SpeechPlayback.active && !VoiceCallService.active)
    val started = CountDownLatch(1)
    val ended = CountDownLatch(1)
    val outcomes = mutableListOf<String>()
    val originalStarted = SpeechPlayback.onChatStarted
    val originalStopped = SpeechPlayback.onChatStopped
    try {
      main {
        SpeechPlayback.onChatStarted = { token -> if (token.startsWith("manual-speech:")) started.countDown() }
        SpeechPlayback.onChatStopped = { token, reason, _ ->
          if (token == "manual-input-test") { outcomes.add(reason); ended.countDown() }
        }
        SpeechPlayback.manualControl(context, start("manual-input-test"))
      }
      assertTrue("Manual speech did not start", started.await(30, TimeUnit.SECONDS))
      main {
        SpeechPlayback.manualControl(context, JSONObject().put("action", "input").put("active", true).toString())
        assertFalse("Input must wait for native playback release", SpeechPlayback.active)
      }
      assertTrue(ended.await(2, TimeUnit.SECONDS))
      instrumentation.waitForIdleSync()
      main { assertEquals(listOf("interrupted"), outcomes); assertFalse(SpeechPlayback.active) }
    } finally {
      main {
        SpeechPlayback.manualControl(context, JSONObject().put("action", "input").put("active", false).toString())
        SpeechPlayback.onChatStarted = originalStarted
        SpeechPlayback.onChatStopped = originalStopped
      }
    }
  }
}
