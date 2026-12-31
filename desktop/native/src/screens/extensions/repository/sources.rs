use super::*;

pub(super) fn github_source(extension: &Extension) -> Option<String> {
    let source = match extension.id.as_str() {
        "agent:codex" => "openai/codex",
        "agent:claude" => "anthropics/claude-code",
        "tool:lightpanda" => "lightpanda-io/browser",
        "tool:rtk" => "rtk-ai/rtk",
        "language:typescript" => "typescript-language-server/typescript-language-server",
        "language:rust" => "rust-lang/rust-analyzer",
        "language:python" => "detachhead/basedpyright",
        "language:go" => "golang/tools",
        _ if extension.kind == Kind::Skill => &extension.publisher,
        _ => extension.homepage.as_deref()?.strip_prefix("https://github.com/")?,
    };
    let (owner, suffix) = source.split_once('/')?;
    if extension.kind == Kind::Skill && suffix.contains(['/', '?', '#']) {
        return None;
    }
    let name = suffix.split(['/', '?', '#']).next()?;
    let name = name.strip_suffix(".git").unwrap_or(name);
    let is_invalid_owner = owner.len() > 39
        || !owner.starts_with(|letter: char| letter.is_ascii_alphanumeric())
        || !owner.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if is_invalid_owner
        || matches!(name, "" | "." | "..")
        || name.len() > 100
        || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

pub(super) fn skill_slug(url: &str) -> String {
    let name = url.rsplit('/').next().unwrap_or_default().trim().to_ascii_lowercase();
    let mut slug = String::new();
    let mut separator = false;
    for letter in name.chars() {
        if letter.is_ascii_alphanumeric() || "._-".contains(letter) {
            if separator {
                slug.push('-');
            }
            separator = false;
            slug.push(letter);
        } else {
            separator = true;
        }
    }
    slug.trim_matches('-').to_owned()
}
