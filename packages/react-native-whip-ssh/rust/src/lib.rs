//! Private QR-pinned bootstrap SSH connection used for WP4 pairing.

mod agent_sessions;
mod agent_transcript;
mod app_core;
mod app_database;
mod app_update;
mod audio_ingress;
mod automatic_chat_speech;
mod automatic_speech;
mod billing;
mod browser_library;
mod browser_search_history;
mod chat_capabilities;
mod chat_rows;
mod chat_search;
mod chat_speech;
mod composer_dictation;
mod credential_transactions;
mod git_review;
mod git_summary;
mod github;
mod hc_transport;
mod herdr_api;
mod herdr_codec;
mod herdr_connection;
mod herdr_events;
mod herdr_selection;
mod herdr_terminal;
mod host_profiles;
mod host_runtime;
mod host_state;
mod manual_speech;
mod markdown_images;
mod notification_crypto;
mod openai_stt;
mod openai_tts;
mod pairing;
mod phonon;
mod prepared_markdown;
mod public_keys;
mod realtime_voice;
mod remote_ops;
mod remote_preview;
mod reverse_control;
mod rich_text_html;
mod secure_id;
mod speech_backend;
mod speech_captions;
mod speech_playback;
mod ssh;
mod ssh_workflows;
mod syntax_highlighting;
mod terminal_delivery;
mod terminal_submissions;
#[cfg(test)]
mod test_allocations;
mod transcript_database;
mod usage;
mod voice_chat;
mod voice_credentials;
mod voice_handoff;
mod voice_history;
mod voice_session;

pub use agent_sessions::*;
pub use agent_transcript::*;
pub use app_core::*;
pub use app_database::*;
pub use app_update::*;
pub use automatic_chat_speech::*;
pub use billing::*;
pub use browser_library::*;
pub use browser_search_history::*;
pub use chat_rows::*;
pub use chat_search::*;
pub use chat_speech::*;
pub use composer_dictation::*;
pub use credential_transactions::*;
pub use git_review::*;
pub use git_summary::*;
pub use github::*;
pub use herdr_api::*;
pub use herdr_events::*;
pub use herdr_terminal::*;
pub use host_profiles::*;
pub use host_runtime::*;
pub use host_state::*;
pub use markdown_images::*;
pub use prepared_markdown::*;
pub use public_keys::*;
pub use remote_ops::*;
pub use reverse_control::*;
pub use rich_text_html::*;
pub use secure_id::*;
pub use speech_captions::{
    chat_speech_highlight, chat_speech_presentation, speech_caption_snapshot,
};
pub use ssh::tailcat::{
    TailcatIdentity, TailcatIdentityError, generate_tailcat_identity, tailcat_server_command,
};
pub use ssh_workflows::*;
pub use syntax_highlighting::*;
pub use terminal_delivery::*;
pub use terminal_submissions::*;
pub use transcript_database::{
    SavedAgentTranscript, agent_transcript_cache_size, clear_agent_transcript_cache,
    delete_agent_transcripts_for_host, list_saved_agent_transcripts, read_saved_agent_transcript,
};
pub use usage::*;
pub use voice_chat::*;
pub use voice_session::*;

use std::sync::OnceLock;

use tokio::runtime::Runtime;

uniffi::setup_scaffolding!();

static RUNTIME: OnceLock<Result<Runtime, String>> = OnceLock::new();

fn runtime() -> Result<&'static Runtime, String> {
    RUNTIME
        .get_or_init(|| Runtime::new().map_err(|error| error.to_string()))
        .as_ref()
        .map_err(Clone::clone)
}

fn lower_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        encoded.push(char::from(DIGITS[usize::from(byte >> 4)]));
        encoded.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    encoded
}

#[derive(Clone, Debug, thiserror::Error, uniffi::Error, PartialEq, Eq)]
pub enum PairHostError {
    #[error("pairing code has the wrong prefix or version")]
    BadPrefix,
    #[error("pairing code is not valid Base45")]
    BadEncoding,
    #[error("pairing code contains an invalid SSH profile")]
    BadPayload,
    #[error("SSH pairing connection timed out")]
    ConnectionTimeout,
    #[error("host approval timed out")]
    ApprovalTimeout,
    #[error("temporary SSH authentication failed")]
    AuthenticationFailed,
    #[error("SSH host key did not match the fingerprint pinned in the QR code")]
    HostKeyMismatch,
    #[error("SSH host certificates are not supported for pairing")]
    UnsupportedHostCertificate,
    #[error("restricted pairing command returned invalid data")]
    InvalidResponse,
    #[error("restricted pairing command failed: {0}")]
    CommandFailed(String),
    #[error("enrollment refused ({code}): {message}")]
    Refused { code: String, message: String },
    #[error("{0}")]
    SshFailure(String),
    #[error("failed to initialize pairing runtime: {0}")]
    RuntimeInitialization(String),
    #[error("pairing runtime task failed: {0}")]
    RuntimeTaskFailed(String),
    #[error("unknown SSH jump host key")]
    HostKeyUnknown(ssh::HostKeyChallenge),
    #[error("SSH jump host key changed")]
    HostKeyChanged(ssh::HostKeyChallenge),
}

impl From<pairing::PairingError> for PairHostError {
    fn from(error: pairing::PairingError) -> Self {
        match error {
            pairing::PairingError::BadPrefix => Self::BadPrefix,
            pairing::PairingError::BadEncoding => Self::BadEncoding,
            pairing::PairingError::BadPayload => Self::BadPayload,
            error @ (pairing::PairingError::TailcatJumpHost
            | pairing::PairingError::TailcatConnection) => Self::SshFailure(error.to_string()),
            pairing::PairingError::ConnectionTimeout => Self::ConnectionTimeout,
            pairing::PairingError::ApprovalTimeout => Self::ApprovalTimeout,
            pairing::PairingError::AuthenticationFailed => Self::AuthenticationFailed,
            pairing::PairingError::HostKeyMismatch => Self::HostKeyMismatch,
            pairing::PairingError::UnsupportedHostCertificate => Self::UnsupportedHostCertificate,
            pairing::PairingError::InvalidResponse => Self::InvalidResponse,
            pairing::PairingError::CommandFailed(message) => Self::CommandFailed(message),
            pairing::PairingError::Refused { code, message } => Self::Refused { code, message },
            pairing::PairingError::Ssh(error) => Self::SshFailure(error.to_string()),
            pairing::PairingError::SshKey(error) => Self::SshFailure(error.to_string()),
            pairing::PairingError::Json(error) => Self::SshFailure(error.to_string()),
            pairing::PairingError::JumpHost(error) => match error {
                ssh::SshFailure::HostKeyUnknown(challenge) => Self::HostKeyUnknown(*challenge),
                ssh::SshFailure::HostKeyChanged(challenge) => Self::HostKeyChanged(*challenge),
                error => Self::SshFailure(format!("jump host: {error}")),
            },
        }
    }
}

#[uniffi::export]
pub async fn pair_host(
    code: String,
    public_key: String,
    device_name: String,
    jump_hosts: Vec<HostSshConfig>,
) -> Result<pairing::PairHostResult, PairHostError> {
    let task = match runtime() {
        Ok(runtime) => runtime.spawn(async move {
            pairing::pair_host(&code, &public_key, &device_name, &jump_hosts)
                .await
                .map_err(PairHostError::from)
        }),
        Err(error) => return Err(PairHostError::RuntimeInitialization(error)),
    };
    match task.await {
        Ok(response) => response,
        Err(error) => Err(PairHostError::RuntimeTaskFailed(error.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::Future,
        sync::Arc,
        task::{Context, Poll, Wake, Waker},
        thread,
    };

    use super::{pair_host, ssh};

    struct ThreadWaker(thread::Thread);

    impl Wake for ThreadWaker {
        fn wake(self: Arc<Self>) {
            self.0.unpark();
        }
    }

    fn block_on_without_tokio<F: Future>(future: F) -> F::Output {
        let waker = Waker::from(Arc::new(ThreadWaker(thread::current())));
        let mut context = Context::from_waker(&waker);
        let mut future = std::pin::pin!(future);
        loop {
            match future.as_mut().poll(&mut context) {
                Poll::Ready(output) => return output,
                Poll::Pending => thread::park(),
            }
        }
    }

    fn unreachable_pairing_code() -> String {
        whipair_protocol::encode_pairing_code(&whipair_protocol::PairingPayload {
            ssh_host: "127.0.0.1".into(),
            tailcat: false,
            tailcat_no_auth: false,
            ssh_port: 1,
            ssh_user: "test".into(),
            temporary_private_key_seed: [7; whipair_protocol::ED25519_SEED_BYTES],
            ssh_host_key_sha256: [9; whipair_protocol::SHA256_BYTES],
        })
        .unwrap()
    }

    #[test]
    fn exported_pairing_future_supplies_its_own_tokio_runtime() {
        let error = block_on_without_tokio(pair_host(
            unreachable_pairing_code(),
            "ssh-ed25519 AAAA test".to_owned(),
            "test device".to_owned(),
            Vec::new(),
        ))
        .unwrap_err();
        let message = error.to_string();

        assert!(!message.contains("no reactor running"), "{message}");
        assert!(!matches!(error, super::PairHostError::RuntimeTaskFailed(_)));
    }

    #[test]
    fn exported_ssh_future_uses_the_core_tokio_runtime() {
        let error = block_on_without_tokio(ssh::connect_ssh(
            "127.0.0.1".to_owned(),
            1,
            "test".to_owned(),
            ssh::SshAuthentication::Password {
                password: "test".to_owned(),
            },
            "direct-core-test".to_owned(),
            None,
        ))
        .unwrap_err();
        let message = error.to_string();

        assert!(!message.contains("no reactor running"), "{message}");
        assert!(!message.contains("SSH runtime task failed"), "{message}");
        assert!(!message.contains("native transport"), "{message}");
    }
}
