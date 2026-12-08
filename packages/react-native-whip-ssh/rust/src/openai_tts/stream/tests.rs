use super::*;
use serde_json::json;

fn audio(bytes: &[u8]) -> String {
    json!({"type":"response.output_audio.delta","delta":STANDARD.encode(bytes)}).to_string()
}

fn report() -> serde_json::Value {
    json!({"input_tokens":100,"output_tokens":200,"total_tokens":300,
        "input_token_details":{"text_tokens":100,"audio_tokens":0,"cached_tokens":20,
            "cached_tokens_details":{"text_tokens":20,"audio_tokens":0}},
        "output_token_details":{"text_tokens":10,"audio_tokens":190}})
}

fn done(usage: serde_json::Value, status: &str) -> String {
    json!({"type":"response.done","response":{"status":status,"usage":usage}}).to_string()
}

#[test]
fn realtime_stream_preserves_pcm_and_reports_cached_text_and_audio_rates_once() {
    let mut stream = SpeechStream::default();
    let mut pcm = Vec::new();
    let mut usage = Vec::new();
    for event in [
        audio(&[0]),
        audio(&[128, 255, 127]),
        json!({"type":"response.output_audio.done"}).to_string(),
        done(report(), "completed"),
    ] {
        assert!(
            stream
                .push(
                    &event,
                    &mut |samples| {
                        pcm.extend_from_slice(samples);
                        true
                    },
                    &mut |item| usage.push(item)
                )
                .unwrap()
        );
    }
    stream.finish().unwrap();
    assert_eq!(pcm, [-1.0, 32767.0 / 32768.0]);
    assert_eq!(usage.len(), 1);
    let item = &usage[0];
    let expected = (80.0 * 0.6 + 20.0 * 0.06 + 10.0 * 2.4 + 190.0 * 20.0) / 1_000_000.0;
    assert!((item.estimated_usd.unwrap() - expected).abs() < 1e-12);
    assert!(item.finalized);
    assert!(
        item.price_snapshot
            .as_ref()
            .unwrap()
            .id
            .contains(super::super::MODEL)
    );
    stream
        .push(
            &done(serde_json::Value::Null, "completed"),
            &mut |_| true,
            &mut |item| usage.push(item),
        )
        .unwrap();
    assert_eq!(usage.len(), 1);
    assert!(
        stream
            .push(&audio(&[0, 0]), &mut |_| true, &mut |_| {})
            .is_err()
    );
}

#[test]
fn absent_malformed_or_inconsistent_usage_is_unknown() {
    let mut inconsistent = report();
    inconsistent["total_tokens"] = json!(999);
    for report in [
        serde_json::Value::Null,
        json!({"input_tokens":"bad"}),
        inconsistent,
    ] {
        let mut stream = SpeechStream::default();
        stream
            .push(&audio(&[0, 0]), &mut |_| true, &mut |_| {})
            .unwrap();
        stream
            .push(
                r#"{"type":"response.output_audio.done"}"#,
                &mut |_| true,
                &mut |_| {},
            )
            .unwrap();
        let mut usage = Vec::new();
        stream
            .push(&done(report, "completed"), &mut |_| true, &mut |item| {
                usage.push(item);
            })
            .unwrap();
        assert_eq!(usage.len(), 1);
        assert!(usage[0].estimated_usd.is_none());
    }
}

#[test]
fn interrupted_failed_and_incomplete_responses_cannot_be_cached_as_success() {
    let mut stream = SpeechStream::default();
    assert!(
        !stream
            .push(&audio(&[0, 0]), &mut |_| false, &mut |_| panic!(
                "no usage yet"
            ))
            .unwrap()
    );
    assert!(stream.finish().is_err());
    for status in ["failed", "cancelled", "incomplete"] {
        let mut stream = SpeechStream::default();
        stream
            .push(&audio(&[0, 0]), &mut |_| true, &mut |_| {})
            .unwrap();
        let mut reports = Vec::new();
        assert!(
            stream
                .push(&done(report(), status), &mut |_| true, &mut |item| reports
                    .push(item))
                .is_err()
        );
        // Failed responses may still be billable.
        assert!(reports[0].estimated_usd.is_some());
    }
    for events in [
        vec![audio(&[0])],
        vec![audio(&[0, 0]), done(report(), "completed")],
    ] {
        let mut stream = SpeechStream::default();
        for event in events {
            let _ = stream.push(&event, &mut |_| true, &mut |_| {});
        }
        assert!(stream.finish().is_err());
    }
    let error = SpeechStream::default()
        .push(
            r#"{"type":"error","message":"sk-private transcript"}"#,
            &mut |_| true,
            &mut |_| {},
        )
        .unwrap_err();
    assert!(!error.contains("sk-private"));
    assert!(!error.contains("transcript"));
}
