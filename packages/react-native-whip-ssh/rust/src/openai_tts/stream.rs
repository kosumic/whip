//! Bounded Realtime audio events; only decoded PCM goes to the native player.
use crate::app_database::VoiceUsageItem;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(tag = "type")]
enum Event {
    #[serde(rename = "response.output_audio.delta")]
    Audio { delta: String },
    #[serde(rename = "response.output_audio.done")]
    AudioDone,
    #[serde(rename = "response.done")]
    Done { response: Response },
    #[serde(rename = "error")]
    Error,
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct Response {
    status: String,
    usage: Option<serde_json::Value>,
}

#[derive(Default)]
pub(super) struct SpeechStream {
    pcm: super::PcmDecoder,
    audio_done: bool,
    pub(super) done: bool,
}

impl SpeechStream {
    pub(super) fn push(
        &mut self,
        event: &str,
        output: &mut impl FnMut(&[f32]) -> bool,
        usage: &mut impl FnMut(VoiceUsageItem),
    ) -> Result<bool, String> {
        if event.len() > voice_call_openai::MAX_WIRE {
            return Err("OpenAI speech event exceeded the stream limit.".into());
        }
        let event = serde_json::from_str::<Event>(event)
            .map_err(|_| "OpenAI returned an invalid speech event.")?;
        match event {
            Event::Audio { delta } => {
                if self.audio_done || self.done {
                    return Err("OpenAI returned audio after speech completion.".into());
                }
                let bytes = STANDARD
                    .decode(delta)
                    .map_err(|_| "OpenAI returned invalid speech audio.")?;
                self.pcm.push(&bytes, output)
            }
            Event::AudioDone => {
                self.audio_done = true;
                Ok(true)
            }
            Event::Done { response } => {
                if !self.done {
                    let model = voice_call_openai::models::selected(Some(super::MODEL))?;
                    let reported = response
                        .usage
                        .and_then(|value| serde_json::from_value::<oai_rt_rs::Usage>(value).ok());
                    usage(crate::realtime_voice::response_charge(
                        model,
                        reported.as_ref(),
                    ));
                    self.done = true;
                }
                if response.status != "completed" {
                    return Err("OpenAI could not complete speech generation.".into());
                }
                self.finish()?;
                Ok(true)
            }
            Event::Error => Err("OpenAI could not complete speech generation.".into()),
            Event::Other => Ok(true),
        }
    }

    pub(super) fn finish(&self) -> Result<(), String> {
        self.pcm.finish()?;
        if !self.done || !self.audio_done {
            return Err("OpenAI speech ended before completion.".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
