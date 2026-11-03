use super::segment::{ChannelProfile, SegmentBuilderOptions};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IdentityScope {
    Channel {
        channel: ChannelProfile,
    },
    ChannelSpeaker {
        channel: ChannelProfile,
        speaker_index: i32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct IdentityAssignment {
    pub human_id: String,
    pub scope: IdentityScope,
}

pub fn channel_assignments_for_participants(
    participant_human_ids: &[String],
    self_human_id: Option<&str>,
) -> Vec<IdentityAssignment> {
    let self_id = match self_human_id {
        Some(id) if !id.is_empty() => id,
        _ => return vec![],
    };

    if unique_other_participant(participant_human_ids, self_id).is_none() {
        return vec![];
    }

    vec![IdentityAssignment {
        human_id: self_id.to_string(),
        scope: IdentityScope::Channel {
            channel: ChannelProfile::DirectMic,
        },
    }]
}

pub fn segment_options_for_participants(
    _participant_human_ids: &[String],
    _self_human_id: Option<&str>,
) -> SegmentBuilderOptions {
    // A calendar invitation cannot establish that a remote channel contains one voice.
    SegmentBuilderOptions::default()
}

fn unique_other_participant<'a>(
    participant_human_ids: &'a [String],
    self_human_id: &str,
) -> Option<&'a str> {
    let others: Vec<&str> = participant_human_ids
        .iter()
        .map(|s| s.as_str())
        .filter(|&id| !id.is_empty() && id != self_human_id)
        .collect();

    if others.len() == 1 {
        Some(others[0])
    } else {
        None
    }
}
