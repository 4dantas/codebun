use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::Image;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::design::inline_image::decode_inline_image;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub(super) enum GitHubChoice {
    System,
    Disabled,
    Account(GitHubAccount),
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GitHubAccount {
    pub(super) login: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) author: Option<CommitAuthor>,
    pub(super) https: bool,
    pub(super) sessions: bool,
    #[serde(default)]
    pub(super) share_token: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum AccountsProblem {
    Outdated,
    Unreachable,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Permission {
    Https,
    Sessions,
    ShareToken,
}

impl GitHubAccount {
    pub(super) fn connected(login: &str) -> Self {
        Self { login: login.to_owned(), author: None, https: true, sessions: false, share_token: false }
    }

    pub(super) fn allows(&self, permission: Permission) -> bool {
        match permission {
            Permission::Https => self.https,
            Permission::Sessions => self.sessions,
            Permission::ShareToken => self.sessions && self.share_token,
        }
    }

    pub(super) fn set_permission(&mut self, permission: Permission, is_granted: bool) {
        match permission {
            Permission::Https => self.https = is_granted,
            Permission::Sessions => {
                self.sessions = is_granted;
                self.share_token &= is_granted;
            }
            Permission::ShareToken => self.share_token = is_granted,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(super) struct CommitAuthor {
    pub(super) name: String,
    pub(super) email: String,
}

#[derive(Debug, PartialEq)]
pub(super) enum AuthorProblem {
    Incomplete,
    InvalidName,
    InvalidEmail,
}

impl CommitAuthor {
    pub(super) fn from_fields(name: &str, email: &str) -> Result<Option<Self>, AuthorProblem> {
        let (name, email) = (name.trim(), email.trim());
        match (name.is_empty(), email.is_empty()) {
            (true, true) => return Ok(None),
            (false, false) => {}
            _ => return Err(AuthorProblem::Incomplete),
        }
        let is_bracket_or_control = |character: char| matches!(character, '<' | '>') || character.is_control();
        if name.contains(is_bracket_or_control) {
            return Err(AuthorProblem::InvalidName);
        }
        let has_address_parts = email.split_once('@')
            .is_some_and(|(user, domain)| !user.is_empty() && !domain.is_empty() && !domain.contains('@'));
        if !has_address_parts || email.contains(|character: char| character.is_whitespace() || is_bracket_or_control(character)) {
            return Err(AuthorProblem::InvalidEmail);
        }
        Ok(Some(Self { name: name.to_owned(), email: email.to_owned() }))
    }
}

#[derive(Clone)]
pub(super) struct AccountProfile {
    pub(super) author: CommitAuthor,
    pub(super) avatar: Option<Arc<Image>>,
}

pub(super) fn read_profiles(answer: &Value) -> HashMap<String, AccountProfile> {
    answer.as_array().into_iter().flatten().filter_map(|profile| {
        let login = profile["login"].as_str()?.to_owned();
        let author = serde_json::from_value(profile.clone()).ok()?;
        let avatar = profile["avatar"].as_str().and_then(decode_inline_image).map(Arc::new);
        Some((login, AccountProfile { author, avatar }))
    }).collect()
}
