//! Read older records without moving the live reader, speech baseline or cache.
use std::sync::Arc;

use super::{
    AgentSessionCore, AgentSessionError, AgentSessionManager, TranscriptKey,
    codex_history::{PREFIX_CHUNK_BYTES, prefix_command},
    execute, execute_bytes, file_metadata_command, parse_metadata,
};
use crate::AgentChatRows;
use crate::agent_transcript::{
    AgentTranscriptState, AgentTranscriptStatus, CodexSourceIdentity, CodexTranscriptAdapter,
    MAX_TRANSCRIPT_LINE_BYTES,
};

const PAGE_BYTES: u64 = MAX_TRANSCRIPT_LINE_BYTES as u64;

#[derive(uniffi::Record)]
pub struct AgentTranscriptPage {
    /// Reopen this page after evicting it from the viewport.
    pub cursor: String,
    pub older: Option<String>,
    pub state: AgentTranscriptState,
    pub rows: Arc<AgentChatRows>,
}

#[derive(PartialEq)]
struct Source {
    identity: CodexSourceIdentity,
    epoch: u64,
    header: String,
    header_end: u64,
    live_start: u64,
}

fn stale() -> AgentSessionError {
    AgentSessionError::StaleGeneration("Codex history changed".into())
}

impl Source {
    fn cursor(&self, end: u64) -> String {
        format!("{}:{}:{end}", self.epoch, self.live_start)
    }

    fn end(&self, cursor: Option<&str>) -> Result<u64, AgentSessionError> {
        let Some(cursor) = cursor else {
            return Ok(self.live_start);
        };
        let end = cursor
            .rsplit(':')
            .next()
            .and_then(|n| n.parse().ok())
            .ok_or_else(stale)?;
        if end <= self.header_end || end > self.live_start || self.cursor(end) != cursor {
            return Err(stale());
        }
        Ok(end)
    }

    fn project(&self, start: u64, bytes: &[u8]) -> Result<AgentTranscriptPage, AgentSessionError> {
        // An extra byte disambiguates an exact boundary from a partial record.
        // Leave the crossing record for the next older page. If no line fits,
        // the crossing record exceeds the parser's physical line limit.
        let (first, records) = if start == self.header_end {
            (start, bytes)
        } else if let Some(index) = bytes.iter().position(|b| *b == b'\n')
            && index + 1 < bytes.len()
        {
            (start + index as u64 + 1, &bytes[index + 1..])
        } else {
            // No complete record. Advance by a page without ever interpreting
            // an oversized record's suffix as a standalone JSON document.
            (start + 1, &[][..])
        };
        let end = start + bytes.len() as u64;
        let mut adapter = CodexTranscriptAdapter::new(self.identity.requested_session_id.clone());
        adapter.accept(
            &serde_json::from_str(&self.header)
                .map_err(|error| AgentSessionError::ReadFailed(error.to_string()))?,
        );
        for line in records.split_inclusive(|b| *b == b'\n') {
            if line.ends_with(b"\n")
                && line.len() <= MAX_TRANSCRIPT_LINE_BYTES
                && let Ok(record) = serde_json::from_slice(line)
            {
                adapter.accept(&record);
            }
        }
        let mut state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        // One turn (and even one assistant message) may span many pages.
        // Scope row references to their slice so FlashList can keep its anchor.
        let qualify = |id: &mut String| *id = format!("history:{end}:{id}");
        for message in &mut state.messages {
            qualify(&mut message.id);
            if let Some(parent) = &mut message.parent_id {
                qualify(parent);
            }
        }
        for turn in &mut state.turns {
            qualify(&mut turn.id);
            for id in turn
                .user_message_id
                .iter_mut()
                .chain(&mut turn.assistant_message_ids)
                .chain(&mut turn.message_ids)
            {
                qualify(id);
            }
        }
        Ok(AgentTranscriptPage {
            cursor: self.cursor(end),
            older: (first > self.header_end).then(|| self.cursor(first)),
            rows: AgentChatRows::for_history(&state),
            state,
        })
    }
}

impl AgentSessionManager {
    fn history_source(&self, key: &TranscriptKey) -> Result<Option<Source>, AgentSessionError> {
        let state = self.inner.state.lock();
        let session = state.sessions.get(key).ok_or_else(stale)?;
        if !state.connected || session.closed || session.terminals.is_empty() {
            return Err(AgentSessionError::TransportDisconnected(key.to_string()));
        }
        let AgentSessionCore::Codex(core) = &session.core else {
            return Ok(None);
        };
        let source = core
            .history_boundary()
            .map(|(identity, header, header_end, live_start)| Source {
                identity: identity.clone(),
                epoch: session.continuity_epoch,
                header: header.to_owned(),
                header_end,
                live_start,
            });
        drop(state);
        Ok(source)
    }

    pub(crate) async fn history_page(
        &self,
        key: &TranscriptKey,
        cursor: Option<String>,
    ) -> Result<Option<AgentTranscriptPage>, AgentSessionError> {
        // UniFFI can poll on a foreign thread. SSH workers and their deadlines
        // need the app's Tokio runtime from the very first remote read.
        let manager = self.clone();
        let key = key.clone();
        crate::runtime()
            .map_err(AgentSessionError::ReadFailed)?
            .spawn(async move { manager.read_history_page(&key, cursor.as_deref()).await })
            .await
            .map_err(|error| AgentSessionError::ReadFailed(error.to_string()))?
    }

    async fn read_history_page(
        &self,
        key: &TranscriptKey,
        cursor: Option<&str>,
    ) -> Result<Option<AgentTranscriptPage>, AgentSessionError> {
        let Some(source) = self.history_source(key)? else {
            return Ok(None);
        };
        let end = source.end(cursor)?;
        let start = end.saturating_sub(PAGE_BYTES + 1).max(source.header_end);
        let path = &source.identity.rollout_path;
        let connection = &self.inner.connection;
        let mut bytes = Vec::with_capacity(usize::try_from(end - start).map_err(|_| stale())?);
        let mut offset = start;
        while offset < end {
            let length = PREFIX_CHUNK_BYTES.min(end - offset);
            let chunk = execute_bytes(connection, prefix_command(path, offset, length)).await?;
            if chunk.len() as u64 != length {
                return Err(stale());
            }
            bytes.extend_from_slice(&chunk);
            offset += length;
        }
        let metadata = execute(connection, file_metadata_command(path)).await?;
        let (id, size) = parse_metadata(&metadata)?;
        if id != source.identity.file_id || size < source.live_start {
            return Err(stale());
        }
        let (source, result) = tokio::task::spawn_blocking(move || {
            let result = source.project(start, &bytes);
            (source, result)
        })
        .await
        .map_err(|error| AgentSessionError::ReadFailed(error.to_string()))?;
        if self.history_source(key)?.as_ref() != Some(&source) {
            return Err(stale());
        }
        result.map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::AgentTranscriptPart;

    fn source() -> Source {
        let header =
            r#"{"type":"session_meta","payload":{"id":"test","history_mode":"paginated"}}"#;
        Source {
            identity: CodexSourceIdentity {
                requested_session_id: "test".into(),
                rollout_path: "/test".into(),
                file_id: "1:1".into(),
            },
            header: header.into(),
            header_end: header.len() as u64 + 1,
            live_start: 1_260_000_000,
            epoch: 1,
        }
    }

    fn record(text: &str) -> String {
        format!(
            "{}\r\n",
            serde_json::json!({
                "type":"event_msg","payload":{"type":"item_completed","turn_id":"one","thread_id":"test",
                    "completed_at_ms": 100, "item":{"type":"AgentMessage","id":text,
                        "content":[{"type":"Text","text":text}]}}
            })
        )
    }

    fn texts(page: &AgentTranscriptPage) -> Vec<&str> {
        page.state
            .messages
            .iter()
            .flat_map(|message| &message.parts)
            .filter_map(|part| {
                if let AgentTranscriptPart::Text { text, .. } = part {
                    Some(text.as_str())
                } else {
                    None
                }
            })
            .collect()
    }

    #[test]
    fn paging_over_ssh_from_a_foreign_executor() -> Result<(), Box<dyn std::error::Error>> {
        use crate::agent_sessions::tests::{SESSION, test_manager};
        use crate::agent_transcript::{CodexHistoryLimit, CodexOpeningHistory};
        use crate::ssh::ReverseForwardFixture;
        use std::os::unix::fs::MetadataExt;
        use std::time::Duration;

        let fixture = crate::runtime()?.block_on(ReverseForwardFixture::with_commands(
            true,
            Duration::ZERO,
            Some(std::collections::BTreeMap::new()),
        ))?;
        let manager = test_manager("history-page");
        manager.inner.connection.install(1, fixture.ssh.clone());
        manager.inner.state.lock().connected = true;
        let key = manager
            .bind_codex("terminal".into(), SESSION.into())?
            .transcript_key;
        let file = tempfile::NamedTempFile::new()?;
        let header = format!(
            "{}\n",
            serde_json::json!({
                "type": "session_meta", "payload": {"id": SESSION, "history_mode": "legacy"}
            })
        );
        let prompt = |text: &str| {
            format!(
                "{}\n",
                serde_json::json!({
                    "type": "event_msg", "payload": {"type": "user_message", "message": text}
                })
            )
        };
        let recent = prompt("recent");
        let rollout = format!("{header}{}{recent}", prompt("earlier"));
        std::fs::write(file.path(), &rollout)?;
        let meta = file.as_file().metadata()?;
        {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("expected Codex core");
            };
            let binding = core.bind_bounded_source(
                file.path().to_str().unwrap().into(),
                format!("{}:{}", meta.dev(), meta.ino()),
                meta.len(),
                CodexOpeningHistory::Recent {
                    header: header.into_bytes(),
                },
                CodexHistoryLimit {
                    max_bytes: 4096,
                    recent_bytes: recent.len() as u64,
                },
            )?;
            core.ingest(
                binding.source_generation,
                &rollout.as_bytes()[usize::try_from(binding.start_offset)?..],
            )?;
            drop(state);
        }

        // UniFFI polls the page future on a thread without a Tokio context.
        let page = futures::executor::block_on(manager.history_page(&key, None))?.unwrap();
        assert_eq!(texts(&page), ["earlier"]);
        assert!(page.older.is_none());
        Ok(())
    }

    #[test]
    fn paging_inside_one_turn_preserves_each_record_and_refetches_the_same_rows() {
        let mut source = source();
        let earlier = record("earlier 🦀");
        let latest = record("later");
        let bytes = [earlier.as_bytes(), latest.as_bytes()].concat();
        source.live_start = source.header_end + bytes.len() as u64;
        for start in [earlier.find('🦀').unwrap() + 1, earlier.len() - 1] {
            let page = source
                .project(source.header_end + start as u64, &bytes[start..])
                .unwrap();
            assert_eq!(texts(&page), ["later"]);
            let end = source.end(page.older.as_deref()).unwrap();
            let first = source
                .project(
                    source.header_end,
                    &bytes[..usize::try_from(end - source.header_end).unwrap()],
                )
                .unwrap();
            assert!(first.older.is_none());
            assert_eq!(texts(&first), ["earlier 🦀"]);
            assert_ne!(first.state.messages[0].id, page.state.messages[0].id);
            assert_ne!(first.state.turns[0].id, page.state.turns[0].id);
            assert_eq!(source.end(Some(&page.cursor)).unwrap(), source.live_start);
            let reopened = source
                .project(source.header_end + start as u64, &bytes[start..])
                .unwrap();
            assert_eq!(reopened.state, page.state);
        }
    }

    #[test]
    fn oversized_fragments_cannot_inject_an_extra_message() {
        let source = source();
        let start = source.live_start - PAGE_BYTES - 1;
        let mut bytes = vec![b' '; MAX_TRANSCRIPT_LINE_BYTES + 1];
        bytes[0] = b'x';
        let suffix = record("fragment");
        let index = bytes.len() - suffix.len();
        bytes[index..].copy_from_slice(suffix.as_bytes());
        let page = source.project(start, &bytes).unwrap();
        assert!(page.state.messages.is_empty());
        assert_eq!(source.end(page.older.as_deref()).unwrap(), start + 1);
    }

    #[test]
    fn paging_rejects_cursors_after_replacement_or_a_live_window_shift() {
        let mut source = source();
        let cursor = source.cursor(source.live_start - PAGE_BYTES);
        source.epoch += 1;
        assert!(source.end(Some(&cursor)).is_err());
        source.epoch -= 1;
        source.live_start += 1;
        assert!(source.end(Some(&cursor)).is_err());
        assert!(source.end(Some("invalid")).is_err());
    }
}
